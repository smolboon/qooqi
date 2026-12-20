// FILE: providerProcessConfinement.ts
// Purpose: OS-level filesystem/process confinement for provider CLI subprocesses (Seatbelt on macOS, bubblewrap on Linux).
// Layer: Server platform runtime
// Exports: detectProviderConfinementSupport, buildProviderSeatbeltProfile, buildProviderBwrapArgs, wrapProviderCommandWithConfinement, resolveProviderConfinementPolicy

import { constants as fsConstants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";

/** Environment variable controlling opt-in OS-level confinement for provider CLIs. */
export const QOOQI_PROVIDER_CONFINEMENT_ENV = "QOOQI_PROVIDER_CONFINEMENT";

export const SEATBELT_EXECUTABLE_PATH = "/usr/bin/sandbox-exec";

/**
 * Workspace-relative sensitive directories and files protected from modification
 * even when the workspace itself is writable.
 */
export const DEFAULT_PROTECTED_WORKSPACE_SUBPATHS = [
  ".git/hooks",
  ".git/config",
  ".vscode",
  ".qooqi",
  ".claude",
  ".codex",
  ".cursor",
  ".opencode",
  ".factory",
  ".gemini",
  ".windsurf",
] as const;

/**
 * Home-relative credential locations denied for content reads by default unless
 * explicitly allowed by the caller.
 */
export const DEFAULT_DENIED_CREDENTIAL_SUBPATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  ".config/gh",
  ".config/gcloud",
  ".azure",
  ".vault-token",
] as const;

const LINUX_SYSTEM_RO_DIRS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/lib32",
  "/etc",
  "/opt",
  "/nix",
] as const;

export type ProviderConfinementBackend = "seatbelt" | "bwrap" | "none";
export type ProviderConfinementPolicy = "disabled" | "auto" | "enabled";
export type ConfinementPathKind = "dir" | "file" | null;

export interface ProviderConfinementSupport {
  readonly supported: boolean;
  readonly backend: ProviderConfinementBackend;
  readonly executablePath: string | null;
  readonly reason?: string | undefined;
}

export interface DetectProviderConfinementOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<NodeJS.ProcessEnv> | undefined;
  readonly checkExecutable?: ((candidatePath: string) => Promise<boolean>) | undefined;
}

export interface ProviderSeatbeltProfileOptions {
  readonly workspacePath: string;
  readonly homeDir?: string | undefined;
  readonly allowedWritePaths?: ReadonlyArray<string> | undefined;
  readonly tempDirs?: ReadonlyArray<string> | undefined;
  readonly protectedWorkspaceSubpaths?: ReadonlyArray<string> | undefined;
  readonly extraProtectedWorkspaceSubpaths?: ReadonlyArray<string> | undefined;
  readonly deniedReadPaths?: ReadonlyArray<string> | undefined;
  readonly allowedReadPaths?: ReadonlyArray<string> | undefined;
  readonly allowNetwork?: boolean | undefined;
}

export interface ProviderBwrapArgsOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly workspacePath: string;
  readonly homeDir?: string | undefined;
  readonly allowedWritePaths?: ReadonlyArray<string> | undefined;
  readonly tempDirs?: ReadonlyArray<string> | undefined;
  readonly protectedWorkspaceSubpaths?: ReadonlyArray<string> | undefined;
  readonly extraProtectedWorkspaceSubpaths?: ReadonlyArray<string> | undefined;
  readonly deniedReadPaths?: ReadonlyArray<string> | undefined;
  readonly allowedReadPaths?: ReadonlyArray<string> | undefined;
  readonly allowNetwork?: boolean | undefined;
  readonly inspectPath?: ((target: string) => Promise<ConfinementPathKind>) | undefined;
}

export interface ProviderConfinementOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly workspacePath: string;
  readonly env?: Readonly<NodeJS.ProcessEnv> | undefined;
  readonly homeDir?: string | undefined;
  readonly allowedWritePaths?: ReadonlyArray<string> | undefined;
  readonly tempDirs?: ReadonlyArray<string> | undefined;
  readonly protectedWorkspaceSubpaths?: ReadonlyArray<string> | undefined;
  readonly extraProtectedWorkspaceSubpaths?: ReadonlyArray<string> | undefined;
  readonly deniedReadPaths?: ReadonlyArray<string> | undefined;
  readonly allowedReadPaths?: ReadonlyArray<string> | undefined;
  readonly allowNetwork?: boolean | undefined;
  /**
   * Explicit confinement policy. Defaults to `"auto"` when calling
   * `wrapProviderCommandWithConfinement` directly (applies OS confinement when
   * available, falls back cleanly when unsupported).
   */
  readonly policy?: ProviderConfinementPolicy | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly supportOverride?: ProviderConfinementSupport | undefined;
  readonly inspectPath?: ((target: string) => Promise<ConfinementPathKind>) | undefined;
  readonly resolvePath?: ((target: string) => Promise<string>) | undefined;
  readonly profileTempParentDir?: string | undefined;
}

export interface ConfinedProviderCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly confined: boolean;
  readonly backend: ProviderConfinementBackend;
  readonly profile?: string | undefined;
  readonly profilePath?: string | undefined;
  readonly reason?: string | undefined;
  readonly cleanup: () => Promise<void>;
}

const NOOP_CLEANUP = async (): Promise<void> => undefined;

function assertSafeToken(value: string, label: string): string {
  if (value.includes("\0") || value.includes("\r") || value.includes("\n")) {
    throw new Error(`Invalid ${label}: contains control characters.`);
  }
  return value;
}

function normalizePosixAbsolutePath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\r") || trimmed.includes("\n")) {
    return null;
  }
  if (!path.posix.isAbsolute(trimmed)) return null;
  const normalized = path.posix.normalize(trimmed);
  if (normalized.length > 1 && normalized.endsWith("/")) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function uniquePosixPaths(paths: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of paths) {
    const normalized = normalizePosixAbsolutePath(candidate);
    if (normalized !== null && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function isSameOrDescendantPosix(target: string, ancestor: string): boolean {
  if (target === ancestor) return true;
  if (ancestor === "/") return target.startsWith("/");
  return target.startsWith(`${ancestor}/`);
}

function escapeSeatbeltString(value: string): string {
  return assertSafeToken(value, "Seatbelt path").replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function resolveProtectedWorkspacePaths(
  workspacePath: string,
  subpaths: ReadonlyArray<string>,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const rawSubpath of subpaths) {
    const trimmed = rawSubpath.trim();
    if (!trimmed || trimmed.includes("\0") || trimmed.includes("\r") || trimmed.includes("\n")) {
      continue;
    }
    const candidate = path.posix.resolve(workspacePath, trimmed);
    // Only allow strict descendants inside the workspace; never let `..` or `.`
    // escape the workspace or block the workspace root itself.
    if (candidate === workspacePath || !candidate.startsWith(`${workspacePath}/`)) {
      continue;
    }
    if (!seen.has(candidate)) {
      seen.add(candidate);
      result.push(candidate);
    }
  }
  return result;
}

function resolveDeniedReadPaths(input: {
  readonly homeDir: string | null;
  readonly workspacePath: string;
  readonly deniedReadPaths?: ReadonlyArray<string> | undefined;
}): string[] {
  const rawDenied =
    input.deniedReadPaths !== undefined
      ? input.deniedReadPaths
      : input.homeDir !== null
        ? DEFAULT_DENIED_CREDENTIAL_SUBPATHS.map((entry) => path.posix.join(input.homeDir!, entry))
        : [];
  return uniquePosixPaths(rawDenied).filter(
    // Never deny the workspace itself or an ancestor containing the workspace.
    (deniedPath) => !isSameOrDescendantPosix(input.workspacePath, deniedPath),
  );
}

async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    await access(candidatePath, fsConstants.X_OK);
    const info = await stat(candidatePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function defaultInspectPath(target: string): Promise<ConfinementPathKind> {
  try {
    const info = await stat(target);
    if (info.isDirectory()) return "dir";
    if (info.isFile()) return "file";
    return null;
  } catch {
    return null;
  }
}

async function defaultResolvePath(target: string): Promise<string> {
  return await realpath(target).catch(() => target);
}

/**
 * Parse `QOOQI_PROVIDER_CONFINEMENT` into an explicit policy.
 * Defaults to `"disabled"` so confinement remains opt-in until enabled by policy.
 */
export function resolveProviderConfinementPolicy(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): ProviderConfinementPolicy {
  const raw = env[QOOQI_PROVIDER_CONFINEMENT_ENV]?.trim().toLowerCase();
  if (!raw) return "disabled";
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off" || raw === "disabled") {
    return "disabled";
  }
  if (raw === "auto") return "auto";
  if (
    raw === "1" ||
    raw === "true" ||
    raw === "yes" ||
    raw === "on" ||
    raw === "enabled" ||
    raw === "enforce"
  ) {
    return "enabled";
  }
  return "disabled";
}

/**
 * Detect whether OS-level process confinement is available on the current host.
 *
 * - macOS: checks `/usr/bin/sandbox-exec` (Seatbelt).
 * - Linux: searches `PATH` for `bwrap` (bubblewrap).
 * - Windows and other platforms: returns an unsupported capability descriptor
 *   so callers can fall back cleanly without breaking execution.
 */
export async function detectProviderConfinementSupport(
  options: DetectProviderConfinementOptions = {},
): Promise<ProviderConfinementSupport> {
  const platform = options.platform ?? process.platform;
  const checkExecutable = options.checkExecutable ?? isExecutableFile;

  if (platform === "darwin") {
    if (await checkExecutable(SEATBELT_EXECUTABLE_PATH)) {
      return {
        supported: true,
        backend: "seatbelt",
        executablePath: SEATBELT_EXECUTABLE_PATH,
      };
    }
    return {
      supported: false,
      backend: "none",
      executablePath: null,
      reason: `macOS Seatbelt binary was not found at ${SEATBELT_EXECUTABLE_PATH}.`,
    };
  }

  if (platform === "linux") {
    const env = options.env ?? process.env;
    const pathEntries = (env.PATH ?? "")
      .split(":")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const seen = new Set<string>();
    for (const dir of pathEntries) {
      const candidate = path.posix.join(dir, "bwrap");
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (await checkExecutable(candidate)) {
        return {
          supported: true,
          backend: "bwrap",
          executablePath: candidate,
        };
      }
    }
    return {
      supported: false,
      backend: "none",
      executablePath: null,
      reason: "bubblewrap (bwrap) was not found on PATH.",
    };
  }

  return {
    supported: false,
    backend: "none",
    executablePath: null,
    reason: `OS-level provider process confinement is not supported on ${platform}.`,
  };
}

/**
 * Generate a macOS Seatbelt (SBPL v1) profile for a provider CLI process.
 *
 * Seatbelt evaluates rules last-match-wins:
 * 1. Deny by default; permit process execution, system reads, and optional network.
 * 2. Deny content/xattr reads of sensitive host credential dirs, with optional
 *    explicit allow-list carve-outs afterward.
 * 3. Allow writes strictly inside the workspace, temp dirs, and explicit
 *    provider state/cache paths.
 * 4. Re-deny writes to protected workspace dot-folders/files (`.git/hooks`,
 *    `.git/config`, `.vscode`, `.qooqi`, provider config dirs) last so they win
 *    over the workspace write allow rule.
 */
export function buildProviderSeatbeltProfile(options: ProviderSeatbeltProfileOptions): string {
  const workspacePath = normalizePosixAbsolutePath(options.workspacePath);
  if (workspacePath === null) {
    throw new Error("buildProviderSeatbeltProfile requires an absolute POSIX workspacePath.");
  }
  const homeDir =
    options.homeDir !== undefined
      ? normalizePosixAbsolutePath(options.homeDir)
      : normalizePosixAbsolutePath(homedir());
  const protectedSubpaths = [
    ...(options.protectedWorkspaceSubpaths ?? DEFAULT_PROTECTED_WORKSPACE_SUBPATHS),
    ...(options.extraProtectedWorkspaceSubpaths ?? []),
  ];
  const protectedPaths = resolveProtectedWorkspacePaths(workspacePath, protectedSubpaths);
  const deniedReadPaths = resolveDeniedReadPaths({
    homeDir,
    workspacePath,
    deniedReadPaths: options.deniedReadPaths,
  });
  const allowedReadPaths = uniquePosixPaths(options.allowedReadPaths ?? []);
  const tempDirs = uniquePosixPaths(
    options.tempDirs ?? [tmpdir(), "/private/tmp", "/private/var/tmp"],
  );
  const writablePaths = uniquePosixPaths([
    workspacePath,
    ...(options.allowedWritePaths ?? []),
    ...tempDirs,
  ]);
  const allowNetwork = options.allowNetwork ?? true;

  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    "",
    ";; Process execution and self-scoped signalling",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow ipc-posix-shm)",
    "(allow pseudo-tty)",
    '(allow file-ioctl (literal "/dev/tty") (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))',
    "",
    ";; Network policy",
    allowNetwork
      ? "(allow network*)"
      : "(allow network-bind network-outbound)\n(deny network-bind network-outbound (remote ip))",
    "",
    ";; Filesystem reads (system + workspace allowed, host credential stores denied)",
    "(allow file-read*)",
  ];

  if (deniedReadPaths.length > 0) {
    lines.push("(deny file-read-data file-read-xattr");
    for (const deniedPath of deniedReadPaths) {
      lines.push(`  (subpath "${escapeSeatbeltString(deniedPath)}")`);
    }
    lines.push(")");
  }

  if (allowedReadPaths.length > 0) {
    lines.push("(allow file-read-data file-read-xattr");
    for (const allowedPath of allowedReadPaths) {
      lines.push(`  (subpath "${escapeSeatbeltString(allowedPath)}")`);
    }
    lines.push(")");
  }

  lines.push("");
  lines.push(";; Filesystem writes (workspace, explicit state dirs, and temp scratch only)");
  lines.push("(allow file-write*");
  for (const writablePath of writablePaths) {
    lines.push(`  (subpath "${escapeSeatbeltString(writablePath)}")`);
  }
  lines.push(")");
  lines.push(
    '(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty") (literal "/dev/dtracehelper"))',
  );

  if (protectedPaths.length > 0) {
    lines.push("");
    lines.push(";; Protected workspace metadata/configuration paths (last-match-wins)");
    lines.push("(deny file-write*");
    for (const protectedPath of protectedPaths) {
      lines.push(`  (subpath "${escapeSeatbeltString(protectedPath)}")`);
    }
    lines.push(")");
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Build Linux bubblewrap (`bwrap`) argv wrapping a provider CLI command.
 *
 * Binds system roots read-only, masks sensitive credential paths in `$HOME`
 * (when present), isolates IPC and `/tmp`, binds the workspace and explicit
 * provider state paths read-write, and overlays existing protected workspace
 * dot-folders read-only.
 */
export async function buildProviderBwrapArgs(
  options: ProviderBwrapArgsOptions,
): Promise<ReadonlyArray<string>> {
  const workspacePath = normalizePosixAbsolutePath(options.workspacePath);
  if (workspacePath === null) {
    throw new Error("buildProviderBwrapArgs requires an absolute POSIX workspacePath.");
  }
  const command = assertSafeToken(options.command, "provider command");
  const commandArgs = options.args.map((arg) => assertSafeToken(arg, "provider arg"));
  const inspectPath = options.inspectPath ?? defaultInspectPath;
  const homeDir =
    options.homeDir !== undefined
      ? normalizePosixAbsolutePath(options.homeDir)
      : normalizePosixAbsolutePath(homedir());
  const allowNetwork = options.allowNetwork ?? true;

  const args: string[] = [
    "--die-with-parent",
    "--new-session",
    "--unshare-ipc",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];
  if (!allowNetwork) {
    args.push("--unshare-net");
  }

  for (const systemDir of LINUX_SYSTEM_RO_DIRS) {
    if ((await inspectPath(systemDir)) !== null) {
      args.push("--ro-bind", systemDir, systemDir);
    }
  }

  const allowedReadPaths = uniquePosixPaths(options.allowedReadPaths ?? []);
  const deniedReadPaths = resolveDeniedReadPaths({
    homeDir,
    workspacePath,
    deniedReadPaths: options.deniedReadPaths,
  });

  if (homeDir !== null && (await inspectPath(homeDir)) === "dir") {
    args.push("--ro-bind", homeDir, homeDir);
    for (const deniedPath of deniedReadPaths) {
      if (!isSameOrDescendantPosix(deniedPath, homeDir)) continue;
      if (allowedReadPaths.some((allowed) => isSameOrDescendantPosix(deniedPath, allowed))) {
        continue;
      }
      const kind = await inspectPath(deniedPath);
      if (kind === "dir") {
        args.push("--tmpfs", deniedPath);
      } else if (kind === "file") {
        args.push("--ro-bind", "/dev/null", deniedPath);
      }
    }
  }

  for (const allowedReadPath of allowedReadPaths) {
    if ((await inspectPath(allowedReadPath)) !== null) {
      args.push("--ro-bind", allowedReadPath, allowedReadPath);
    }
  }

  // Ensure an absolute executable outside system/home dirs remains readable.
  const normalizedCommand = normalizePosixAbsolutePath(command);
  if (normalizedCommand !== null) {
    const commandDir = path.posix.dirname(normalizedCommand);
    const alreadyCovered =
      LINUX_SYSTEM_RO_DIRS.some((root) => isSameOrDescendantPosix(commandDir, root)) ||
      (homeDir !== null && isSameOrDescendantPosix(commandDir, homeDir)) ||
      isSameOrDescendantPosix(commandDir, workspacePath);
    if (!alreadyCovered && (await inspectPath(commandDir)) === "dir") {
      args.push("--ro-bind", commandDir, commandDir);
    }
  }

  // Bind workspace read-write.
  args.push("--bind", workspacePath, workspacePath);

  // Bind explicit writable state/cache/temp dirs read-write when present.
  const extraWritablePaths = uniquePosixPaths([
    ...(options.allowedWritePaths ?? []),
    ...(options.tempDirs ?? []),
  ]).filter((candidate) => candidate !== "/tmp" && candidate !== workspacePath);
  for (const writablePath of extraWritablePaths) {
    if ((await inspectPath(writablePath)) !== null) {
      args.push("--bind", writablePath, writablePath);
    }
  }

  // Overlay existing protected workspace dot-folders/files read-only.
  const protectedSubpaths = [
    ...(options.protectedWorkspaceSubpaths ?? DEFAULT_PROTECTED_WORKSPACE_SUBPATHS),
    ...(options.extraProtectedWorkspaceSubpaths ?? []),
  ];
  const protectedPaths = resolveProtectedWorkspacePaths(workspacePath, protectedSubpaths);
  for (const protectedPath of protectedPaths) {
    if ((await inspectPath(protectedPath)) !== null) {
      args.push("--ro-bind", protectedPath, protectedPath);
    }
  }

  args.push("--chdir", workspacePath, "--", command, ...commandArgs);
  return args;
}

/**
 * Wrap a provider CLI command with OS-level process confinement when supported
 * and permitted by policy, or return the original command untouched with a
 * non-breaking fallback descriptor.
 */
export async function wrapProviderCommandWithConfinement(
  options: ProviderConfinementOptions,
): Promise<ConfinedProviderCommand> {
  const plain = (reason: string): ConfinedProviderCommand => ({
    command: options.command,
    args: [...options.args],
    confined: false,
    backend: "none",
    reason,
    cleanup: NOOP_CLEANUP,
  });

  const policy = options.policy ?? "auto";
  if (policy === "disabled") {
    return plain("Provider process confinement is disabled by policy.");
  }

  const platform = options.platform ?? process.platform;
  const support =
    options.supportOverride ??
    (await detectProviderConfinementSupport({
      platform,
      env: options.env,
    }));
  if (!support.supported || support.executablePath === null || support.backend === "none") {
    return plain(support.reason ?? "OS-level provider process confinement is unavailable.");
  }

  const resolvePath = options.resolvePath ?? defaultResolvePath;
  const resolvedWorkspace = await resolvePath(options.workspacePath);
  const resolvedHome =
    options.homeDir !== undefined
      ? await resolvePath(options.homeDir)
      : await resolvePath(homedir());
  const resolvedAllowedWritePaths = await Promise.all(
    (options.allowedWritePaths ?? []).map((entry) => resolvePath(entry)),
  );
  const resolvedAllowedReadPaths = await Promise.all(
    (options.allowedReadPaths ?? []).map((entry) => resolvePath(entry)),
  );
  const resolvedDeniedReadPaths =
    options.deniedReadPaths !== undefined
      ? await Promise.all(options.deniedReadPaths.map((entry) => resolvePath(entry)))
      : undefined;
  const resolvedTempDirs =
    options.tempDirs !== undefined
      ? await Promise.all(options.tempDirs.map((entry) => resolvePath(entry)))
      : undefined;

  if (support.backend === "seatbelt") {
    const defaultTempDirs =
      resolvedTempDirs ??
      (await Promise.all([resolvePath(tmpdir()), resolvePath("/tmp"), resolvePath("/var/tmp")]));
    const profile = buildProviderSeatbeltProfile({
      workspacePath: resolvedWorkspace,
      homeDir: resolvedHome,
      allowedWritePaths: resolvedAllowedWritePaths,
      tempDirs: defaultTempDirs,
      protectedWorkspaceSubpaths: options.protectedWorkspaceSubpaths,
      extraProtectedWorkspaceSubpaths: options.extraProtectedWorkspaceSubpaths,
      deniedReadPaths: resolvedDeniedReadPaths,
      allowedReadPaths: resolvedAllowedReadPaths,
      allowNetwork: options.allowNetwork,
    });
    const tempParent = options.profileTempParentDir ?? tmpdir();
    const profileDir = await mkdtemp(path.join(tempParent, "qooqi-provider-sb-"));
    const profilePath = path.join(profileDir, "provider.sb");
    try {
      await writeFile(profilePath, profile, { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    };

    return {
      command: support.executablePath,
      args: ["-f", profilePath, options.command, ...options.args],
      confined: true,
      backend: "seatbelt",
      profile,
      profilePath,
      cleanup,
    };
  }

  const bwrapArgs = await buildProviderBwrapArgs({
    command: options.command,
    args: options.args,
    workspacePath: resolvedWorkspace,
    homeDir: resolvedHome,
    allowedWritePaths: resolvedAllowedWritePaths,
    tempDirs: resolvedTempDirs,
    protectedWorkspaceSubpaths: options.protectedWorkspaceSubpaths,
    extraProtectedWorkspaceSubpaths: options.extraProtectedWorkspaceSubpaths,
    deniedReadPaths: resolvedDeniedReadPaths,
    allowedReadPaths: resolvedAllowedReadPaths,
    allowNetwork: options.allowNetwork,
    inspectPath: options.inspectPath,
  });

  return {
    command: support.executablePath,
    args: bwrapArgs,
    confined: true,
    backend: "bwrap",
    cleanup: NOOP_CLEANUP,
  };
}
