import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import {
  EXTERNAL_MCP_CREATE_TIMEOUT_MS,
  EXTERNAL_MCP_DEFAULT_WAIT_MS,
  EXTERNAL_MCP_MAX_WAIT_MS,
  type ExternalMcpPairResult,
} from "@qooqi/contracts";

import { discardResponseBody } from "../httpResponseBounds.ts";
import type { PersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { ensurePrivateDirectory } from "../privatePathPermissions.ts";
import {
  computeExternalMcpRuntimeProof,
  EXTERNAL_MCP_RUNTIME_CHALLENGE_HEADER,
  runtimeProofsMatch,
} from "./runtimeProof.ts";

const CLIENT_STORE_VERSION = 1;
const CLIENT_STORE_DIRECTORY = path.join("mcp", "credentials");
const PENDING_PAIRING_DIRECTORY = path.join("mcp", "pending-pairing");
const RUNTIME_CHALLENGE_TIMEOUT_MS = 2_000;
const REQUEST_TIMEOUT_MS = 15_000;
const RECONNECT_TIMEOUT_MS = 10_000;
const MAX_IN_FLIGHT = 8;
const EXTERNAL_MCP_MAX_LOCAL_FILE_BYTES = 64 * 1024;
export const EXTERNAL_MCP_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const EXTERNAL_MCP_CONTROL_RESPONSE_MAX_BYTES = 64 * 1024;
const RUNTIME_STATE_RELATIVE_PATHS = [
  path.join("userdata", "server-runtime.json"),
  path.join("dev", "server-runtime.json"),
] as const;
const WINDOWS_TRUSTED_RUNTIME_ACL_SIDS = new Set([
  "S-1-5-18", // LocalSystem
  "S-1-5-32-544", // Builtin Administrators
]);
const WINDOWS_RUNTIME_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$target = $env:QOOQI_RUNTIME_ACL_TARGET",
  "$item = Get-Item -LiteralPath $target -Force",
  "$acl = Get-Acl -LiteralPath $target",
  "$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$ownerAccount = New-Object System.Security.Principal.NTAccount($acl.Owner)",
  "$ownerSid = $ownerAccount.Translate([System.Security.Principal.SecurityIdentifier]).Value",
  "$sddl = $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::All)",
  "$rawDescriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($sddl)",
  "$hasDacl = $null -ne $rawDescriptor.DiscretionaryAcl",
  "$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { [pscustomobject]@{ sid = $_.IdentityReference.Value; type = $_.AccessControlType.ToString() } })",
  "[pscustomobject]@{ currentSid = $currentSid; ownerSid = $ownerSid; hasDacl = $hasDacl; isReparsePoint = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint); rules = $rules } | ConvertTo-Json -Compress -Depth 4",
].join("; ");
const WINDOWS_RUNTIME_ACL_ENCODED_COMMAND = Buffer.from(
  WINDOWS_RUNTIME_ACL_SCRIPT,
  "utf16le",
).toString("base64");

export function makeWindowsRuntimeAclPowerShellInvocation(targetPath: string) {
  return {
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", WINDOWS_RUNTIME_ACL_ENCODED_COMMAND],
    options: {
      encoding: "utf8" as const,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      timeout: 5_000,
      env: { ...process.env, QOOQI_RUNTIME_ACL_TARGET: targetPath },
    },
  };
}

export interface WindowsRuntimeAclSnapshot {
  readonly currentSid: string;
  readonly ownerSid: string;
  readonly hasDacl: boolean;
  readonly isReparsePoint: boolean;
  readonly rules: ReadonlyArray<{
    readonly sid: string;
    readonly type: string;
  }>;
}

export function isOwnerPrivateWindowsRuntimeAcl(snapshot: WindowsRuntimeAclSnapshot): boolean {
  if (!snapshot.hasDacl || snapshot.isReparsePoint || snapshot.ownerSid !== snapshot.currentSid) {
    return false;
  }
  return snapshot.rules.every(
    (rule) =>
      rule.type !== "Allow" ||
      rule.sid === snapshot.currentSid ||
      WINDOWS_TRUSTED_RUNTIME_ACL_SIDS.has(rule.sid),
  );
}

export class ExternalMcpBridgeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExternalMcpBridgeError";
  }
}

class ExternalMcpRequestCancelledError extends Error {
  constructor() {
    super("External MCP request cancelled by the client.");
    this.name = "ExternalMcpRequestCancelledError";
  }
}

class ExternalMcpRequestTimeoutError extends ExternalMcpBridgeError {
  constructor(timeoutMs: number) {
    super(`Qooqi did not respond within ${timeoutMs} ms.`);
    this.name = "ExternalMcpRequestTimeoutError";
  }
}

export interface ExternalMcpClientCredentialStore {
  readonly version: 1;
  readonly integrationId: string;
  readonly name: string;
  readonly credential: string;
  readonly expiresAt: string;
  readonly pairedAt: string;
}

interface PendingPairingStore {
  readonly version: 1;
  readonly credential: string;
  readonly createdAt: string;
}

export type ExternalMcpFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export { resolveExternalMcpBaseDir } from "./baseDir";

function safeIntegrationId(integrationId: string): string {
  if (!/^[a-zA-Z0-9_-]+$/u.test(integrationId)) {
    throw new ExternalMcpBridgeError("Invalid external MCP integration id.");
  }
  return integrationId;
}

export function externalMcpClientStorePath(baseDir: string, integrationId: string): string {
  return path.join(baseDir, CLIENT_STORE_DIRECTORY, `${safeIntegrationId(integrationId)}.json`);
}

function parseRuntimeState(
  raw: string,
  sourcePath: string,
  options: { readonly requireLoopback: boolean },
): PersistedServerRuntimeState {
  try {
    const state = JSON.parse(raw) as Partial<PersistedServerRuntimeState>;
    if (
      state.version !== 1 ||
      !Number.isInteger(state.pid) ||
      !Number.isInteger(state.port) ||
      typeof state.origin !== "string" ||
      typeof state.startedAt !== "string" ||
      typeof state.externalMcpRuntimeSecret !== "string" ||
      state.externalMcpRuntimeSecret.length < 32
    ) {
      throw new Error("invalid runtime-state shape");
    }
    const origin = new URL(state.origin);
    if (origin.protocol !== "http:") {
      throw new Error("runtime origin is not HTTP");
    }
    if (
      options.requireLoopback &&
      !["127.0.0.1", "localhost", "[::1]", "::1"].includes(origin.hostname)
    ) {
      throw new Error("runtime origin is not loopback HTTP");
    }
    return state as PersistedServerRuntimeState;
  } catch (cause) {
    throw new ExternalMcpBridgeError(`Invalid Qooqi runtime-state file: ${sourcePath}`, { cause });
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
}

function assertPrivateRuntimeStat(
  stat: fs.Stats,
  targetPath: string,
  kind: "file" | "directory",
): void {
  const expectedType = kind === "file" ? stat.isFile() : stat.isDirectory();
  if (!expectedType || stat.isSymbolicLink()) {
    throw new ExternalMcpBridgeError(`Refusing unsafe runtime-state ${kind}: ${targetPath}`);
  }
  if (process.platform === "win32") return;
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUid !== undefined && stat.uid !== currentUid) {
    throw new ExternalMcpBridgeError(
      `Runtime-state ${kind} ${targetPath} is not owned by the current user.`,
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new ExternalMcpBridgeError(
      `Runtime-state ${kind} ${targetPath} is accessible by other users.`,
    );
  }
}

function sameFile(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function assertPrivateWindowsRuntimePath(targetPath: string, kind: "file" | "directory"): void {
  let snapshot: WindowsRuntimeAclSnapshot;
  try {
    const invocation = makeWindowsRuntimeAclPowerShellInvocation(targetPath);
    const raw = execFileSync("powershell.exe", invocation.args, invocation.options);
    const parsed = JSON.parse(raw) as Partial<WindowsRuntimeAclSnapshot>;
    if (
      typeof parsed.currentSid !== "string" ||
      typeof parsed.ownerSid !== "string" ||
      typeof parsed.hasDacl !== "boolean" ||
      typeof parsed.isReparsePoint !== "boolean" ||
      !Array.isArray(parsed.rules) ||
      parsed.rules.some(
        (rule) =>
          typeof rule !== "object" ||
          rule === null ||
          typeof rule.sid !== "string" ||
          typeof rule.type !== "string",
      )
    ) {
      throw new Error("invalid Windows ACL response");
    }
    snapshot = parsed as WindowsRuntimeAclSnapshot;
  } catch (cause) {
    throw new ExternalMcpBridgeError(
      `Could not verify private Windows runtime-state ${kind}: ${targetPath}`,
      { cause },
    );
  }
  if (!isOwnerPrivateWindowsRuntimeAcl(snapshot)) {
    throw new ExternalMcpBridgeError(
      `Runtime-state ${kind} ${targetPath} is not owned by the current user, is accessible by other users, or is a reparse point.`,
    );
  }
}

async function readPrivateRuntimeState(sourcePath: string): Promise<string> {
  const directoryPath = path.dirname(sourcePath);
  const directoryStat = await fs.promises.lstat(directoryPath);
  assertPrivateRuntimeStat(directoryStat, directoryPath, "directory");
  if (process.platform === "win32") {
    assertPrivateWindowsRuntimePath(directoryPath, "directory");
  }

  const pathStat = await fs.promises.lstat(sourcePath);
  assertPrivateRuntimeStat(pathStat, sourcePath, "file");
  if (process.platform === "win32") {
    assertPrivateWindowsRuntimePath(sourcePath, "file");
  }
  const flags =
    process.platform === "win32"
      ? fs.constants.O_RDONLY
      : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
  // Validate and read through one descriptor so a path swap after lstat cannot
  // substitute different content between the identity check and the read.
  const descriptor = await fs.promises.open(sourcePath, flags);
  try {
    const descriptorStat = await descriptor.stat();
    assertPrivateRuntimeStat(descriptorStat, sourcePath, "file");
    if (!sameFile(pathStat, descriptorStat)) {
      throw new ExternalMcpBridgeError(
        `Runtime-state file changed while it was being validated: ${sourcePath}`,
      );
    }
    if (descriptorStat.size > EXTERNAL_MCP_MAX_LOCAL_FILE_BYTES) {
      throw new ExternalMcpBridgeError(
        `Runtime-state file exceeds maximum allowed size: ${sourcePath}`,
      );
    }
    const raw = await descriptor.readFile("utf8");
    const directoryAfterRead = await fs.promises.lstat(directoryPath);
    assertPrivateRuntimeStat(directoryAfterRead, directoryPath, "directory");
    if (!sameFile(directoryStat, directoryAfterRead)) {
      throw new ExternalMcpBridgeError(
        `Runtime-state directory changed while it was being validated: ${directoryPath}`,
      );
    }
    return raw;
  } finally {
    await descriptor.close();
  }
}

export interface DiscoveredServerRuntime {
  readonly state: PersistedServerRuntimeState;
  readonly sourcePath: string;
}

async function discoverRunningRuntime(
  baseDir: string,
  options: { readonly requireLoopback: boolean },
): Promise<DiscoveredServerRuntime> {
  const candidates: DiscoveredServerRuntime[] = [];
  // Sequential on purpose: candidate order and first-failure semantics match
  // the previous synchronous scan.
  for (const relativePath of RUNTIME_STATE_RELATIVE_PATHS) {
    const sourcePath = path.join(baseDir, relativePath);
    if (!(await pathExists(sourcePath))) continue;
    const state = parseRuntimeState(await readPrivateRuntimeState(sourcePath), sourcePath, options);
    if (processIsAlive(state.pid)) candidates.push({ state, sourcePath });
  }
  if (candidates.length === 0) {
    throw new ExternalMcpBridgeError(
      `No running Qooqi instance was found under ${baseDir}. Start Qooqi first or pass --home-dir for the intended instance.`,
    );
  }
  if (candidates.length > 1) {
    throw new ExternalMcpBridgeError(
      `Multiple running Qooqi instances were found under ${baseDir}: ${candidates.map((candidate) => candidate.state.origin).join(", ")}. Stop one instance or pass a distinct --home-dir.`,
    );
  }
  return candidates[0]!;
}

export function discoverServerRuntime(baseDir: string): Promise<DiscoveredServerRuntime> {
  return discoverRunningRuntime(baseDir, { requireLoopback: false });
}

export function discoverExternalMcpRuntime(baseDir: string): Promise<DiscoveredServerRuntime> {
  return discoverRunningRuntime(baseDir, { requireLoopback: true });
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readPrivateFileUtf8(filePath: string): Promise<string> {
  const flags =
    process.platform === "win32"
      ? fs.constants.O_RDONLY
      : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
  let descriptor: fs.promises.FileHandle;
  try {
    descriptor = await fs.promises.open(filePath, flags);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ELOOP") {
      throw new ExternalMcpBridgeError(`Refusing unsafe credential path: ${filePath}`, { cause });
    }
    throw cause;
  }
  try {
    const stat = await descriptor.stat();
    if (!stat.isFile()) {
      throw new ExternalMcpBridgeError(`Refusing unsafe credential path: ${filePath}`);
    }
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      throw new ExternalMcpBridgeError(
        `Credential file ${filePath} is accessible by other users. Run: chmod 600 ${JSON.stringify(filePath)}`,
      );
    }
    if (stat.size > EXTERNAL_MCP_MAX_LOCAL_FILE_BYTES) {
      throw new ExternalMcpBridgeError(`Credential file exceeds maximum allowed size: ${filePath}`);
    }
    return await descriptor.readFile("utf8");
  } finally {
    await descriptor.close();
  }
}

async function writePrivateJson(filePath: string, value: unknown): Promise<void> {
  const directory = path.dirname(filePath);
  // Validate both private directory levels with O_NOFOLLOW before writing.
  // A pre-existing baseDir/mcp or leaf symlink must never redirect secrets.
  await ensurePrivateDirectory(path.dirname(directory));
  await ensurePrivateDirectory(directory);
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    if (process.platform !== "win32") await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.promises.rename(tempPath, filePath);
    if (process.platform !== "win32") await fs.promises.chmod(filePath, 0o600);
    if (process.platform !== "win32") {
      const directoryHandle = await fs.promises.open(
        directory,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
      );
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    }
  } catch (cause) {
    if (handle !== null) await handle.close();
    try {
      await fs.promises.unlink(tempPath);
    } catch (cleanupCause) {
      if ((cleanupCause as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupCause;
    }
    throw cause;
  }
}

export async function writeExternalMcpClientCredential(
  baseDir: string,
  paired: ExternalMcpPairResult,
): Promise<string> {
  const filePath = externalMcpClientStorePath(baseDir, paired.integrationId);
  if (await pathExists(filePath)) {
    const existing = await readExternalMcpClientCredential(baseDir, paired.integrationId);
    if (existing.credential !== paired.credential) {
      throw new ExternalMcpBridgeError(
        `Integration ${paired.integrationId} already has a different stored credential. Revoke it in Qooqi before replacing the local secret.`,
      );
    }
    return filePath;
  }
  await writePrivateJson(filePath, {
    version: CLIENT_STORE_VERSION,
    integrationId: paired.integrationId,
    name: paired.name,
    credential: paired.credential,
    expiresAt: paired.expiresAt,
    pairedAt: new Date().toISOString(),
  } satisfies ExternalMcpClientCredentialStore);
  return filePath;
}

export async function readExternalMcpClientCredential(
  baseDir: string,
  integrationId?: string,
): Promise<ExternalMcpClientCredentialStore> {
  const directory = path.join(baseDir, CLIENT_STORE_DIRECTORY);
  const candidates = integrationId
    ? [externalMcpClientStorePath(baseDir, integrationId)]
    : (await pathExists(directory))
      ? (await fs.promises.readdir(directory, { withFileTypes: true }))
          .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
          .map((entry) => path.join(directory, entry.name))
          .toSorted()
      : [];
  if (candidates.length === 0 || !(await pathExists(candidates[0]!))) {
    throw new ExternalMcpBridgeError(
      integrationId
        ? `No paired external MCP credential was found for integration ${integrationId}. Run its pairing command from Qooqi Settings.`
        : `No paired external MCP credential was found under ${directory}. Create an integration in Qooqi Settings, then run its pairing command.`,
    );
  }
  if (candidates.length > 1) {
    const ids = candidates.map((candidate) => path.basename(candidate, ".json"));
    throw new ExternalMcpBridgeError(
      `Multiple paired external MCP integrations were found (${ids.join(", ")}). Pass --integration with the intended id.`,
    );
  }
  const filePath = candidates[0]!;
  const raw = await readPrivateFileUtf8(filePath);
  try {
    const parsed = JSON.parse(raw) as Partial<ExternalMcpClientCredentialStore>;
    if (
      parsed.version !== CLIENT_STORE_VERSION ||
      typeof parsed.integrationId !== "string" ||
      typeof parsed.name !== "string" ||
      typeof parsed.credential !== "string" ||
      typeof parsed.expiresAt !== "string" ||
      typeof parsed.pairedAt !== "string"
    ) {
      throw new Error("invalid credential-store shape");
    }
    return parsed as ExternalMcpClientCredentialStore;
  } catch (cause) {
    throw new ExternalMcpBridgeError(`Invalid external MCP credential store: ${filePath}`, {
      cause,
    });
  }
}

function pendingPairingPath(baseDir: string, pairingCode: string): string {
  const digest = createHash("sha256").update(pairingCode).digest("hex");
  return path.join(baseDir, PENDING_PAIRING_DIRECTORY, `${digest}.json`);
}

async function loadOrCreatePendingPairing(
  baseDir: string,
  pairingCode: string,
): Promise<{
  readonly path: string;
  readonly value: PendingPairingStore;
}> {
  const filePath = pendingPairingPath(baseDir, pairingCode);
  if (await pathExists(filePath)) {
    const raw = await readPrivateFileUtf8(filePath);
    const value = JSON.parse(raw) as Partial<PendingPairingStore>;
    if (
      value.version !== 1 ||
      typeof value.credential !== "string" ||
      typeof value.createdAt !== "string"
    ) {
      throw new ExternalMcpBridgeError(`Invalid pending external MCP pairing store: ${filePath}`);
    }
    return { path: filePath, value: value as PendingPairingStore };
  }
  const value: PendingPairingStore = {
    version: 1,
    credential: `syn_mcp_v1_${randomBytes(32).toString("base64url")}`,
    createdAt: new Date().toISOString(),
  };
  await writePrivateJson(filePath, value);
  return { path: filePath, value };
}

function sleepWithCancellation(ms: number, cancellationSignal?: AbortSignal): Promise<void> {
  if (cancellationSignal?.aborted) {
    return Promise.reject(new ExternalMcpRequestCancelledError());
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ExternalMcpRequestCancelledError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cancellationSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    cancellationSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function fetchExternalMcpWithTimeout(
  fetchImpl: ExternalMcpFetch,
  url: URL,
  init: RequestInit,
  timeoutMs: number,
  cancellationSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  if (cancellationSignal?.aborted) throw new ExternalMcpRequestCancelledError();
  let settled = false;
  let rejectCancellation: ((cause: ExternalMcpRequestCancelledError) => void) | null = null;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  void cancellation.catch(() => undefined);
  const cancel = () => {
    controller.abort();
    rejectCancellation?.(new ExternalMcpRequestCancelledError());
  };
  cancellationSignal?.addEventListener("abort", cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ExternalMcpRequestTimeoutError(timeoutMs));
    }, timeoutMs);
    timer.unref?.();
  });
  void timeout.catch(() => undefined);
  const fetchPromise = Promise.resolve().then(() =>
    fetchImpl(url, { ...init, signal: controller.signal }),
  );
  void fetchPromise.then(
    (response) => {
      if (settled) {
        void discardResponseBody(response);
      }
    },
    () => undefined,
  );
  try {
    const response = await Promise.race([fetchPromise, timeout, cancellation]);
    settled = true;
    return response;
  } catch (cause) {
    settled = true;
    if (cancellationSignal?.aborted) throw new ExternalMcpRequestCancelledError();
    throw cause;
  } finally {
    if (timer) clearTimeout(timer);
    cancellationSignal?.removeEventListener("abort", cancel);
  }
}

export async function readExternalMcpResponseText(
  response: Response,
  timeoutMs = RUNTIME_CHALLENGE_TIMEOUT_MS,
  options: {
    readonly maxBytes?: number;
    readonly cancellationSignal?: AbortSignal;
  } = {},
): Promise<string> {
  const maxBytes = options.maxBytes ?? EXTERNAL_MCP_MAX_RESPONSE_BYTES;
  const cancellationSignal = options.cancellationSignal;
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardResponseBody(response);
    throw new ExternalMcpBridgeError(`Qooqi response body exceeded the ${maxBytes}-byte limit.`);
  }
  if (cancellationSignal?.aborted) {
    await discardResponseBody(response);
    throw new ExternalMcpRequestCancelledError();
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  const readAll = async () => {
    let result = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return result + decoder.decode();
      if (chunk.value && chunk.value.byteLength > 0) {
        totalBytes += chunk.value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ExternalMcpBridgeError(
            `Qooqi response body exceeded the ${maxBytes}-byte limit.`,
          );
        }
        result += decoder.decode(chunk.value, { stream: true });
      }
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCancel: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      void reader.cancel().catch(() => undefined);
      reject(new ExternalMcpBridgeError(`Qooqi response body stalled for ${timeoutMs} ms.`));
    }, timeoutMs);
    timer.unref?.();
  });
  void timeout.catch(() => undefined);
  const racers: Array<Promise<string>> = [readAll(), timeout];
  void racers[0]!.catch(() => undefined);
  if (cancellationSignal) {
    const cancellation = new Promise<never>((_resolve, reject) => {
      onCancel = () => {
        void reader.cancel().catch(() => undefined);
        reject(new ExternalMcpRequestCancelledError());
      };
      cancellationSignal.addEventListener("abort", onCancel, { once: true });
    });
    void cancellation.catch(() => undefined);
    racers.push(cancellation);
  }
  try {
    return await Promise.race(racers);
  } finally {
    if (timer) clearTimeout(timer);
    if (onCancel) cancellationSignal?.removeEventListener("abort", onCancel);
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors when the stream was already cancelled or closed.
    }
  }
}

async function verifyPersistedServerRuntime(
  runtime: DiscoveredServerRuntime,
  fetchImpl: ExternalMcpFetch,
  cancellationSignal?: AbortSignal,
): Promise<void> {
  const nonce = randomBytes(24).toString("base64url");
  const response = await fetchExternalMcpWithTimeout(
    fetchImpl,
    new URL("/api/mcp/external/runtime-challenge", runtime.state.origin),
    {
      method: "POST",
      redirect: "error",
      headers: {
        [EXTERNAL_MCP_RUNTIME_CHALLENGE_HEADER]: nonce,
        Accept: "application/json",
      },
    },
    RUNTIME_CHALLENGE_TIMEOUT_MS,
    cancellationSignal,
  );
  if (!response.ok) {
    await discardResponseBody(response);
    throw new ExternalMcpBridgeError(
      "The server endpoint did not prove it is the Qooqi process named by the private runtime-state file.",
    );
  }
  let body: { readonly proof?: unknown } | null;
  try {
    body = JSON.parse(
      await readExternalMcpResponseText(response, RUNTIME_CHALLENGE_TIMEOUT_MS, {
        maxBytes: EXTERNAL_MCP_CONTROL_RESPONSE_MAX_BYTES,
        ...(cancellationSignal ? { cancellationSignal } : {}),
      }),
    ) as {
      readonly proof?: unknown;
    };
  } catch (cause) {
    if (cause instanceof ExternalMcpRequestCancelledError) throw cause;
    body = null;
  }
  const expected = computeExternalMcpRuntimeProof(runtime.state.externalMcpRuntimeSecret, nonce);
  if (typeof body?.proof !== "string" || !runtimeProofsMatch(expected, body.proof)) {
    throw new ExternalMcpBridgeError(
      "The server endpoint did not prove it is the Qooqi process named by the private runtime-state file.",
    );
  }
}

export async function verifyServerRuntime(
  runtime: DiscoveredServerRuntime,
  fetchImpl: ExternalMcpFetch,
  cancellationSignal?: AbortSignal,
): Promise<void> {
  await verifyPersistedServerRuntime(runtime, fetchImpl, cancellationSignal);
}

export async function verifyExternalMcpRuntime(
  runtime: DiscoveredServerRuntime,
  fetchImpl: ExternalMcpFetch,
  cancellationSignal?: AbortSignal,
): Promise<void> {
  await verifyPersistedServerRuntime(runtime, fetchImpl, cancellationSignal);
}

function requestTimeoutForParsed(parsed: unknown): number {
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  let serverWorkMs = 0;
  for (const value of messages) {
    if (!value || typeof value !== "object") continue;
    const request = value as {
      method?: unknown;
      params?: { name?: unknown; arguments?: { timeoutMs?: unknown } };
    };
    if (request.method !== "tools/call") continue;
    if (request.params?.name === "qooqi_create_task") {
      serverWorkMs += EXTERNAL_MCP_CREATE_TIMEOUT_MS;
      continue;
    }
    if (request.params?.name !== "qooqi_wait_for_task") continue;
    const requestedWaitMs = request.params.arguments?.timeoutMs;
    const waitMs =
      typeof requestedWaitMs === "number" && Number.isFinite(requestedWaitMs)
        ? Math.min(EXTERNAL_MCP_MAX_WAIT_MS, Math.max(0, requestedWaitMs))
        : EXTERNAL_MCP_DEFAULT_WAIT_MS;
    // The HTTP gateway processes batch entries sequentially, so each wait
    // contributes to the request's total server-side duration.
    serverWorkMs += waitMs;
  }
  return Math.max(REQUEST_TIMEOUT_MS, serverWorkMs + 5_000);
}

export function requestTimeoutForBody(body: string): number {
  try {
    return requestTimeoutForParsed(JSON.parse(body) as unknown);
  } catch {
    return REQUEST_TIMEOUT_MS;
  }
}

async function fetchWithRestartRecovery(input: {
  readonly baseDir: string;
  readonly credential: string;
  readonly body: string;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: ExternalMcpFetch;
  readonly recoveryTimeoutMs?: number;
  readonly cancellationSignal?: AbortSignal;
}): Promise<Response> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const deadline = Date.now() + (input.recoveryTimeoutMs ?? RECONNECT_TIMEOUT_MS);
  const requestTimeoutMs = input.requestTimeoutMs ?? requestTimeoutForBody(input.body);
  let lastCause: unknown;
  do {
    try {
      const runtime = await discoverExternalMcpRuntime(input.baseDir);
      await verifyExternalMcpRuntime(runtime, fetchImpl, input.cancellationSignal);
      return await fetchExternalMcpWithTimeout(
        fetchImpl,
        new URL("/mcp/external", runtime.state.origin),
        {
          method: "POST",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${input.credential}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: input.body,
        },
        requestTimeoutMs,
        input.cancellationSignal,
      );
    } catch (cause) {
      if (input.cancellationSignal?.aborted || cause instanceof ExternalMcpRequestCancelledError) {
        throw new ExternalMcpRequestCancelledError();
      }
      if (cause instanceof ExternalMcpRequestTimeoutError) throw cause;
      lastCause = cause;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepWithCancellation(Math.min(250, remaining), input.cancellationSignal);
    }
  } while (Date.now() < deadline);
  throw new ExternalMcpBridgeError(
    "Could not authenticate and reconnect to Qooqi. Ensure exactly one intended instance is running.",
    { cause: lastCause },
  );
}

export async function pairExternalMcpClient(input: {
  readonly baseDir: string;
  readonly pairingCode: string;
  readonly fetchImpl?: ExternalMcpFetch;
}): Promise<{ readonly paired: ExternalMcpPairResult; readonly storePath: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const pending = await loadOrCreatePendingPairing(input.baseDir, input.pairingCode);
  const requestBody = JSON.stringify({
    pairingCode: input.pairingCode,
    credential: pending.value.credential,
  });
  const deadline = Date.now() + RECONNECT_TIMEOUT_MS;
  let response: Response | null = null;
  let lastCause: unknown;
  do {
    try {
      const runtime = await discoverExternalMcpRuntime(input.baseDir);
      await verifyExternalMcpRuntime(runtime, fetchImpl);
      response = await fetchExternalMcpWithTimeout(
        fetchImpl,
        new URL("/api/mcp/external/pair", runtime.state.origin),
        {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: requestBody,
        },
        REQUEST_TIMEOUT_MS,
      );
      break;
    } catch (cause) {
      lastCause = cause;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepWithCancellation(Math.min(250, remaining));
    }
  } while (Date.now() < deadline);
  if (!response) {
    throw new ExternalMcpBridgeError(
      "Could not reconnect to Qooqi to complete pairing. The private pending credential was preserved for a safe retry.",
      { cause: lastCause },
    );
  }
  let body: ExternalMcpPairResult | { readonly error?: string } | null;
  try {
    body = JSON.parse(
      await readExternalMcpResponseText(response, RUNTIME_CHALLENGE_TIMEOUT_MS, {
        maxBytes: EXTERNAL_MCP_CONTROL_RESPONSE_MAX_BYTES,
      }),
    ) as ExternalMcpPairResult | { readonly error?: string };
  } catch {
    body = null;
  }
  if (!response.ok || !body || !("credential" in body)) {
    throw new ExternalMcpBridgeError(
      (body && "error" in body && body.error) ||
        `Qooqi rejected external MCP pairing with HTTP ${response.status}.`,
    );
  }
  if (body.credential !== pending.value.credential) {
    throw new ExternalMcpBridgeError("Qooqi returned a different pairing credential; refusing it.");
  }
  const storePath = await writeExternalMcpClientCredential(input.baseDir, body);
  await fs.promises.rm(pending.path, { force: true });
  return { paired: body, storePath };
}

type JsonRpcId = string | number | null;

function localErrorResponse(line: string, code: number, message: string): string | null {
  const error = (id: JsonRpcId) => ({ jsonrpc: "2.0", id, error: { code, message } });
  try {
    const parsed = JSON.parse(line) as unknown;
    const values = Array.isArray(parsed) ? parsed : [parsed];
    if (values.length === 0) return JSON.stringify(error(null));
    const responses: Array<ReturnType<typeof error>> = [];
    for (const value of values) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        responses.push(error(null));
        continue;
      }
      const record = value as Record<string, unknown>;
      const validId =
        typeof record.id === "string" || typeof record.id === "number" || record.id === null
          ? (record.id as JsonRpcId)
          : null;
      const validMessage = record.jsonrpc === "2.0" && typeof record.method === "string";
      if (validMessage && !("id" in record)) continue;
      responses.push(error(validId));
    }
    if (responses.length === 0) return null;
    return JSON.stringify(Array.isArray(parsed) ? responses : responses[0]);
  } catch {
    return JSON.stringify(error(null));
  }
}

const jsonRpcRequestKey = (id: string | number) => `${typeof id}:${String(id)}`;

function firstRequestKeyForParsed(parsed: unknown): string | null {
  const values = Array.isArray(parsed) ? parsed : [parsed];
  for (const value of values) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (
      record.jsonrpc === "2.0" &&
      typeof record.method === "string" &&
      (typeof record.id === "string" || typeof record.id === "number")
    ) {
      return jsonRpcRequestKey(record.id);
    }
  }
  return null;
}

function cancelledRequestKeyForParsed(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    record.jsonrpc !== "2.0" ||
    "id" in record ||
    record.method !== "notifications/cancelled" ||
    !record.params ||
    typeof record.params !== "object" ||
    Array.isArray(record.params)
  ) {
    return null;
  }
  const requestId = (record.params as Record<string, unknown>).requestId;
  return typeof requestId === "string" || typeof requestId === "number"
    ? jsonRpcRequestKey(requestId)
    : null;
}

function writeStream(stream: NodeJS.WritableStream, value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(value, (error?: Error | null) => (error ? reject(error) : resolve()));
  });
}

export async function serveExternalMcpStdio(input: {
  readonly baseDir: string;
  readonly integrationId?: string;
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
  readonly fetchImpl?: ExternalMcpFetch;
}): Promise<void> {
  const stdin = input.stdin ?? process.stdin;
  const stdout = input.stdout ?? process.stdout;
  const stderr = input.stderr ?? process.stderr;
  const credential = await readExternalMcpClientCredential(input.baseDir, input.integrationId);
  const lines = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();
  const activeRequests = new Map<string, AbortController>();
  let outputQueue = Promise.resolve();
  const emit = (stream: NodeJS.WritableStream, value: string) => {
    outputQueue = outputQueue.then(() => writeStream(stream, value));
    return outputQueue;
  };
  const handleMessage = async (
    line: string,
    cancellationSignal: AbortSignal,
    requestTimeoutMs: number,
  ): Promise<string | null> => {
    let response: Response;
    try {
      response = await fetchWithRestartRecovery({
        baseDir: input.baseDir,
        credential: credential.credential,
        body: line,
        requestTimeoutMs,
        cancellationSignal,
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      });
    } catch (cause) {
      if (cause instanceof ExternalMcpRequestCancelledError) return null;
      const message = cause instanceof Error ? cause.message : String(cause);
      await emit(stderr, `[qooqi mcp] ${message}\n`);
      return localErrorResponse(line, -32603, message);
    }
    if (response.status === 202 || response.status === 204) {
      await discardResponseBody(response);
      return null;
    }
    let responseText: string;
    try {
      responseText = await readExternalMcpResponseText(response, RUNTIME_CHALLENGE_TIMEOUT_MS, {
        maxBytes: EXTERNAL_MCP_MAX_RESPONSE_BYTES,
        cancellationSignal,
      });
    } catch (cause) {
      if (cause instanceof ExternalMcpRequestCancelledError) return null;
      const message = cause instanceof Error ? cause.message : String(cause);
      await emit(stderr, `[qooqi mcp] ${message}\n`);
      return localErrorResponse(line, -32603, message);
    }
    if (response.status === 401) {
      const message =
        "Qooqi rejected the stored external MCP credential because it was revoked, expired, or replaced. Pair the integration again from Settings.";
      await emit(stderr, `[qooqi mcp] ${message}\n`);
      return localErrorResponse(line, -32001, message);
    }
    if (!response.ok) {
      if (responseText.trim()) {
        try {
          JSON.parse(responseText);
          return responseText.trim();
        } catch {
          // Fall through to a transport error that preserves request ids.
        }
      }
      const message = `Qooqi external MCP request failed with HTTP ${response.status}.`;
      await emit(stderr, `[qooqi mcp] ${message}\n`);
      return localErrorResponse(line, -32603, message);
    }
    return responseText.trim() || null;
  };

  const executeMessage = async (
    line: string,
    requestKey: string | null,
    requestTimeoutMs: number,
    cancellation = new AbortController(),
  ): Promise<string | null> => {
    if (requestKey) activeRequests.set(requestKey, cancellation);
    try {
      return await handleMessage(line, cancellation.signal, requestTimeoutMs);
    } finally {
      if (requestKey && activeRequests.get(requestKey) === cancellation) {
        activeRequests.delete(requestKey);
      }
    }
  };

  const handleLine = async (
    line: string,
    parsedOutcome: { readonly ok: true; readonly value: unknown } | { readonly ok: false },
  ): Promise<void> => {
    if (!parsedOutcome.ok) {
      const response = await executeMessage(line, null, REQUEST_TIMEOUT_MS);
      if (response) await emit(stdout, `${response}\n`);
      return;
    }
    const parsed = parsedOutcome.value;
    if (!Array.isArray(parsed)) {
      const response = await executeMessage(
        line,
        firstRequestKeyForParsed(parsed),
        requestTimeoutForParsed(parsed),
      );
      if (response) await emit(stdout, `${response}\n`);
      return;
    }
    if (parsed.length === 0) {
      const response = localErrorResponse(line, -32600, "Invalid Request");
      if (response) await emit(stdout, `${response}\n`);
      return;
    }
    const entries = parsed.map((message) => {
      const serialized = JSON.stringify(message);
      const requestKey = firstRequestKeyForParsed(message);
      const requestTimeoutMs = requestTimeoutForParsed(message);
      const cancellation = new AbortController();
      if (requestKey) activeRequests.set(requestKey, cancellation);
      return { line: serialized, requestKey, requestTimeoutMs, cancellation };
    });
    try {
      const responses: Array<unknown> = [];
      for (const entry of entries) {
        const response = await executeMessage(
          entry.line,
          entry.requestKey,
          entry.requestTimeoutMs,
          entry.cancellation,
        );
        if (!response) continue;
        try {
          const decoded = JSON.parse(response) as unknown;
          if (Array.isArray(decoded)) responses.push(...decoded);
          else responses.push(decoded);
        } catch {
          const fallback = localErrorResponse(entry.line, -32603, "Invalid Qooqi response");
          if (fallback) responses.push(JSON.parse(fallback) as unknown);
        }
      }
      if (responses.length > 0) await emit(stdout, `${JSON.stringify(responses)}\n`);
    } finally {
      for (const entry of entries) {
        if (entry.requestKey && activeRequests.get(entry.requestKey) === entry.cancellation) {
          activeRequests.delete(entry.requestKey);
        }
      }
    }
  };

  try {
    for await (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsedOutcome: { readonly ok: true; readonly value: unknown } | { readonly ok: false };
      try {
        parsedOutcome = { ok: true, value: JSON.parse(line) as unknown };
      } catch {
        parsedOutcome = { ok: false };
      }
      if (parsedOutcome.ok) {
        const cancelledRequestKey = cancelledRequestKeyForParsed(parsedOutcome.value);
        if (cancelledRequestKey !== null) {
          activeRequests.get(cancelledRequestKey)?.abort();
          continue;
        }
      }
      while (inFlight.size >= MAX_IN_FLIGHT) await Promise.race(inFlight);
      let task: Promise<void>;
      task = handleLine(line, parsedOutcome).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
    }
    await Promise.all(inFlight);
    await outputQueue;
  } finally {
    lines.close();
  }
}
