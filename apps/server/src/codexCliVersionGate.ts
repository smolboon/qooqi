import type { ChildProcess } from "node:child_process";

import { spawnProcess } from "@qooqi/shared/processRuntime";

import {
  codexProcessEnvInputForOptions,
  hashCacheComponent,
  normalizeCodexDiscoveryOptions,
  normalizeProviderEnvironment,
} from "./codexAppServerHelpers.ts";
import { buildCodexProcessEnv } from "./codexProcessEnv.ts";
import { assertCodexWorkingDirectoryExists } from "./codexWorkingDirectory.ts";
import { executableIdentity, resolveExecutable } from "./executableLookup.ts";
import {
  CODEX_CLI_UNPARSEABLE_VERSION_MESSAGE,
  compareCodexCliVersions,
  formatCodexCliUpgradeMessage,
  isCodexCliVersionSupported,
  parseCodexCliVersion,
} from "./provider/codexCliVersion.ts";

const CODEX_VERSION_CHECK_TIMEOUT_MS = 4_000;
const CODEX_VERSION_CHECK_MAX_OUTPUT_BYTES = 1024 * 1024;
const CODEX_VERSION_CHECK_CACHE_TTL_MS = 10 * 60 * 1000;

function isMissingExecutableSpawnError(error: Error): boolean {
  const lower = error.message.toLowerCase();
  return (
    lower.includes("enoent") ||
    lower.includes("command not found") ||
    lower.includes("not found") ||
    lower.includes("filesystem.access")
  );
}

interface CodexVersionCommandResult {
  readonly error?: Error;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Async mirror of spawnSync's result shape; a sync spawn froze WebSocket fanout, PTY drains and all provider stdio (80-97 ms, up to 4 s). */
function runCodexVersionCommand(input: {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<CodexVersionCommandResult> {
  return new Promise<CodexVersionCommandResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(input.binaryPath, ["--version"], {
        requireExecutable: true,
        cwd: input.cwd,
        env: input.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        error: error instanceof Error ? error : new Error(String(error)),
        status: null,
        stdout: "",
        stderr: "",
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: CodexVersionCommandResult) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolve(result);
    };
    const append = (buffer: string, chunk: string) =>
      buffer.length >= CODEX_VERSION_CHECK_MAX_OUTPUT_BYTES
        ? buffer
        : (buffer + chunk).slice(0, CODEX_VERSION_CHECK_MAX_OUTPUT_BYTES);

    timer = setTimeout(() => {
      // SIGKILL, not spawnSync's SIGTERM, because the promise settles here regardless: a binary ignoring SIGTERM would linger forever.
      child.kill("SIGKILL");
      finish({
        error: new Error(
          `Codex CLI version check timed out after ${CODEX_VERSION_CHECK_TIMEOUT_MS}ms.`,
        ),
        status: null,
        stdout,
        stderr,
      });
    }, CODEX_VERSION_CHECK_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (error) => {
      finish({ error, status: null, stdout, stderr });
    });
    child.on("close", (code, signal) => {
      finish({ status: code ?? (signal ? -1 : 0), stdout, stderr });
    });
  });
}

interface CodexCliBinaryFingerprint {
  readonly path: string;
  readonly identity: string;
}

async function runCodexCliVersionGate(input: {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly accountId?: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly minimumVersion?: string;
  readonly minimumVersionRequirement?: string;
  readonly expectedSharedContinuationGeneration?: string;
  readonly codexImportHome?: string;
}): Promise<{ fingerprint: CodexCliBinaryFingerprint | null; version: string }> {
  const codexOptions = normalizeCodexDiscoveryOptions({
    ...(input.homePath ? { homePath: input.homePath } : {}),
    ...(input.shadowHomePath ? { shadowHomePath: input.shadowHomePath } : {}),
    ...(input.accountId ? { accountId: input.accountId } : {}),
    ...(input.environment ? { environment: input.environment } : {}),
    ...(input.codexImportHome ? { codexImportHome: input.codexImportHome } : {}),
  });
  const env = await buildCodexProcessEnv({
    ...codexProcessEnvInputForOptions(codexOptions),
    ...(input.expectedSharedContinuationGeneration
      ? { expectedSharedContinuationGeneration: input.expectedSharedContinuationGeneration }
      : {}),
  });
  // Resolve against the spawn env, not process.env: buildCodexProcessEnv can swap PATH for the login shell's and fingerprint another codex.
  const resolvedPath = resolveExecutable(input.binaryPath, { env });
  const identity = resolvedPath ? executableIdentity(resolvedPath) : null;
  const result = await runCodexVersionCommand({
    binaryPath: input.binaryPath,
    cwd: input.cwd,
    env,
  });

  if (result.error) {
    if (isMissingExecutableSpawnError(result.error)) {
      // Race: cwd may have disappeared between the pre-check and spawn.
      await assertCodexWorkingDirectoryExists(input.cwd);
      throw new Error(`Codex CLI (${input.binaryPath}) is not installed or not executable.`);
    }
    throw new Error(
      `Failed to execute Codex CLI version check: ${result.error.message || String(result.error)}`,
    );
  }

  const { stdout, stderr } = result;
  if (result.status !== 0) {
    const detail = stderr.trim() || stdout.trim() || `Command exited with code ${result.status}.`;
    throw new Error(`Codex CLI version check failed. ${detail}`);
  }

  const parsedVersion = parseCodexCliVersion(`${stdout}\n${stderr}`);
  const minimumVersion = input.minimumVersion;
  if (!parsedVersion) {
    throw new Error(
      minimumVersion
        ? `Could not determine the installed Codex CLI version. ${input.minimumVersionRequirement ?? "Auto mode"} requires v${minimumVersion} or newer.`
        : CODEX_CLI_UNPARSEABLE_VERSION_MESSAGE,
    );
  }
  if (
    minimumVersion
      ? compareCodexCliVersions(parsedVersion, minimumVersion) < 0
      : !isCodexCliVersionSupported(parsedVersion)
  ) {
    throw new Error(formatCodexCliUpgradeMessage(parsedVersion, minimumVersion));
  }

  return {
    fingerprint: resolvedPath && identity ? { path: resolvedPath, identity } : null,
    version: parsedVersion,
  };
}

interface CodexCliVersionGateEntry {
  promise: Promise<string>;
  expiresAt: number;
  /** npm i -g, a downgrade or a rebuild leave the path untouched, so a path-keyed cache would serve a stale verdict; fingerprint the exact file. */
  fingerprint: CodexCliBinaryFingerprint | null;
}

const codexCliVersionGates = new Map<string, CodexCliVersionGateEntry>();

function codexCliVersionGateKey(
  binaryPath: string,
  homePath: string | undefined,
  shadowHomePath: string | undefined,
  accountId: string | undefined,
  environment: Readonly<Record<string, string>> | undefined,
  minimumVersion: string | undefined,
  expectedSharedContinuationGeneration: string | undefined,
  codexImportHome: string | undefined,
): string {
  // Hash environment values so credentials never live in the cache key; the required floor is part of the verdict, cwd is not.
  return JSON.stringify([
    binaryPath,
    homePath ?? "",
    shadowHomePath ?? "",
    accountId ?? "",
    environment
      ? JSON.stringify(
          Object.fromEntries(
            Object.entries(normalizeProviderEnvironment(environment) ?? {})
              .toSorted(([left], [right]) => left.localeCompare(right))
              .map(([name, value]) => [name, hashCacheComponent(value)]),
          ),
        )
      : "",
    minimumVersion ?? "",
    expectedSharedContinuationGeneration ?? "",
    codexImportHome ?? "",
  ]);
}

function isCodexCliVersionGateStale(entry: CodexCliVersionGateEntry): boolean {
  if (!entry.fingerprint) {
    return false;
  }
  return executableIdentity(entry.fingerprint.path) !== entry.fingerprint.identity;
}

export async function assertSupportedCodexCliVersion(input: {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly accountId?: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly minimumVersion?: string;
  readonly minimumVersionRequirement?: string;
  readonly expectedSharedContinuationGeneration?: string;
  readonly codexImportHome?: string;
}): Promise<string> {
  // A missing working directory gives an ENOENT misreported as a missing Codex binary; this is per-call, so it runs even on a cached verdict.
  await assertCodexWorkingDirectoryExists(input.cwd);

  const key = codexCliVersionGateKey(
    input.binaryPath,
    input.homePath,
    input.shadowHomePath,
    input.accountId,
    input.environment,
    input.minimumVersion,
    input.expectedSharedContinuationGeneration,
    input.codexImportHome,
  );
  const now = Date.now();
  const existing = codexCliVersionGates.get(key);
  if (existing) {
    if (existing.expiresAt === 0) {
      return existing.promise;
    }
    if (existing.expiresAt > now && !isCodexCliVersionGateStale(existing)) {
      return existing.promise;
    }
    codexCliVersionGates.delete(key);
  }

  for (const [otherKey, entry] of codexCliVersionGates) {
    if (entry.expiresAt !== 0 && entry.expiresAt <= now) {
      codexCliVersionGates.delete(otherKey);
    }
  }

  const entry: CodexCliVersionGateEntry = {
    promise: Promise.resolve(""),
    expiresAt: 0,
    fingerprint: null,
  };
  entry.promise = runCodexCliVersionGate(input).then(
    ({ fingerprint, version }) => {
      entry.fingerprint = fingerprint;
      entry.expiresAt = Date.now() + CODEX_VERSION_CHECK_CACHE_TTL_MS;
      return version;
    },
    (error: unknown) => {
      if (codexCliVersionGates.get(key) === entry) {
        codexCliVersionGates.delete(key);
      }
      throw error;
    },
  );
  codexCliVersionGates.set(key, entry);
  return entry.promise;
}

export const __codexCliVersionGateTesting = {
  assertSupportedCodexCliVersion,
  reset: () => codexCliVersionGates.clear(),
  cacheTtlMs: CODEX_VERSION_CHECK_CACHE_TTL_MS,
};
