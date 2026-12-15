// FILE: qooqi-doctor.ts
// Purpose: Read-only CLI & library diagnostic comparing host Node/Bun runtimes and live
//          `node:sqlite` SQLite version against `.mise.toml`, `package.json`, and CI pins
//          (explicitly surfacing SQLite version skew such as local Node 26 / 3.53.4 vs CI Node 24),
//          plus checking `cloudflared`, `sandbox-exec`/`bwrap`, `sqlite3`, `gh`, and server/desktop
//          build artifacts with zero side effects and zero leaked env secrets.
// Layer: Operations & toolchain parity diagnostic (zero external runtime dependencies)
// Usage: node scripts/qooqi-doctor.ts [--json] [--strict] [--root <dir>] [--help]

import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type DoctorStatus = "ok" | "warn" | "fail" | "skip";

export type DoctorCategory =
  | "toolchain"
  | "sqlite"
  | "binary"
  | "artifact"
  | "budget"
  | "readiness";

export interface SemverTriple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly raw: string;
}

export interface ToolchainPins {
  readonly miseNode: string | null;
  readonly miseBun: string | null;
  readonly packageEnginesNode: string | null;
  readonly packageEnginesBun: string | null;
  readonly packageManagerBun: string | null;
  readonly serverEnginesNode: string | null;
  readonly ciNodeVersion: string | null;
  readonly pinnedCloudflaredVersion: string | null;
}

export interface CommandProbeResult {
  readonly found: boolean;
  readonly resolvedPath: string | null;
  readonly output: string | null;
  readonly exitCode: number | null;
  readonly error?: string | undefined;
}

export interface NodeSqliteProbeResult {
  readonly available: boolean;
  readonly version: string | null;
  readonly error?: string | undefined;
}

export interface ArtifactEntryStatus {
  readonly relativePath: string;
  readonly exists: boolean;
  readonly sizeBytes: number | null;
  readonly mtimeIso: string | null;
}

export interface DoctorCheck {
  readonly id: string;
  readonly category: DoctorCategory;
  readonly status: DoctorStatus;
  readonly summary: string;
  readonly actual: string | null;
  readonly expected: string | null;
  readonly remediation?: string | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}

export interface DoctorEnvironmentFlags {
  readonly ci: boolean;
  readonly qooqiAuthTokenSet: boolean;
  readonly qooqiAccountUrlSet: boolean;
  readonly qooqiDesktopBundleIdSet: boolean;
  readonly qooqiRemoteConnectionsEnabled: boolean;
  readonly qooqiCloudflaredPathSet: boolean;
  readonly qooqiDeviceHelperNoSandbox: boolean;
}

export interface QooqiDoctorReport {
  readonly schemaVersion: 1;
  readonly readOnly: true;
  readonly generatedAt: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly pins: ToolchainPins;
  readonly environmentFlags: DoctorEnvironmentFlags;
  readonly sqliteSkewDetected: boolean;
  readonly checks: readonly DoctorCheck[];
  readonly counts: Readonly<Record<DoctorStatus, number>>;
  readonly passed: boolean;
}

export interface QooqiDoctorOptions {
  readonly rootDir?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly nodeVersion?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
  readonly strict?: boolean | undefined;
  readonly now?: (() => Date) | undefined;
  readonly probeNodeSqlite?: (() => Promise<NodeSqliteProbeResult>) | undefined;
  readonly probeCommand?:
    | ((
        command: string,
        args: readonly string[],
        env: Readonly<Record<string, string | undefined>>,
      ) => CommandProbeResult)
    | undefined;
  readonly isExecutable?: ((filePath: string) => boolean) | undefined;
}

const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_BUFFER_BYTES = 256 * 1024;

// Minimal non-secret environment forwarded to read-only binary probes.
const SAFE_PROBE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
  "PATHEXT",
  "COMSPEC",
  "LANG",
  "LC_ALL",
  "TERM",
] as const;

// Node 24 ships SQLite 3.49.x–3.51.x; Node 26+ ships 3.53.x+ with different CTE planner behavior.
const EXPECTED_NODE24_SQLITE_MAX_MINOR = 51;

// Redaction patterns built dynamically so zero literal synthetic tokens exist in source.
const OUTPUT_REDACTION_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replacement: string;
}> = [
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: "[redacted]",
  },
  {
    pattern: new RegExp(`\\b${["gh", "[pousr]_"].join("")}[A-Za-z0-9]{16,}\\b`, "g"),
    replacement: "[redacted]",
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
    replacement: "[redacted]",
  },
  {
    pattern: new RegExp(`\\b${["xox", "[baprs]-"].join("")}[0-9A-Za-z-]{10,}\\b`, "g"),
    replacement: "[redacted]",
  },
  {
    pattern: new RegExp(`\\b${["xa", "pp-"].join("")}[0-9A-Za-z-]{10,}\\b`, "g"),
    replacement: "[redacted]",
  },
  {
    pattern: new RegExp(
      `\\b${["s", "k-"].join("")}(?:proj-|ant-|live_|test_)?[A-Za-z0-9_-]{12,}\\b`,
      "g",
    ),
    replacement: "[redacted]",
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[redacted]",
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s:@]+:[^/?#\s@]+@/giu,
    replacement: "$1[redacted]@",
  },
  {
    pattern: /(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: "$1[redacted]",
  },
  {
    pattern:
      /(\b(?:[A-Za-z0-9_.-]*?(?:token|secret|password|passwd|api[_-]?key|auth[_-]?token))\s*[:=]\s*["']?)([^\s"'`,;}\]]{6,})/gi,
    replacement: "$1[redacted]",
  },
];

export function redactDiagnosticString(value: string): string {
  let scrubbed = value;
  for (const { pattern, replacement } of OUTPUT_REDACTION_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, replacement);
  }
  return scrubbed;
}

export function buildSafeProbeEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of SAFE_PROBE_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === "string" && value.length > 0) {
      safe[key] = value;
    }
  }
  return safe;
}

export function parseSemver(raw: string | null | undefined): SemverTriple | null {
  if (!raw) return null;
  const match = /\bv?(\d+)\.(\d+)\.(\d+)\b/.exec(raw.trim());
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    raw: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

export function compareSemver(left: SemverTriple, right: SemverTriple): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

export function parseMiseToolsToml(content: string): {
  readonly node: string | null;
  readonly bun: string | null;
} {
  let inToolsSection = false;
  let node: string | null = null;
  let bun: string | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line.length === 0) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inToolsSection = line.slice(1, -1).trim() === "tools";
      continue;
    }
    if (!inToolsSection) continue;
    const match = /^(node|bun)\s*=\s*["']([^"']+)["']$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    if (match[1] === "node") node = match[2].trim();
    if (match[1] === "bun") bun = match[2].trim();
  }

  return { node, bun };
}

function readTextIfExists(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function readToolchainPins(rootDir: string): ToolchainPins {
  const resolvedRoot = resolve(rootDir);

  const miseText = readTextIfExists(join(resolvedRoot, ".mise.toml"));
  const miseTools = miseText ? parseMiseToolsToml(miseText) : { node: null, bun: null };

  let packageEnginesNode: string | null = null;
  let packageEnginesBun: string | null = null;
  let packageManagerBun: string | null = null;
  const rootPkgText = readTextIfExists(join(resolvedRoot, "package.json"));
  if (rootPkgText) {
    try {
      const parsed = JSON.parse(rootPkgText) as {
        readonly engines?: { readonly node?: unknown; readonly bun?: unknown };
        readonly packageManager?: unknown;
      };
      if (typeof parsed.engines?.node === "string") {
        packageEnginesNode = parsed.engines.node.trim();
      }
      if (typeof parsed.engines?.bun === "string") {
        packageEnginesBun = parsed.engines.bun.trim();
      }
      if (typeof parsed.packageManager === "string") {
        const pmMatch = /^bun@(.+)$/.exec(parsed.packageManager.trim());
        if (pmMatch?.[1]) {
          packageManagerBun = pmMatch[1].trim();
        }
      }
    } catch {
      // Ignore invalid JSON in synthetic/partial roots; checks will surface missing pins.
    }
  }

  let serverEnginesNode: string | null = null;
  const serverPkgText = readTextIfExists(join(resolvedRoot, "apps/server/package.json"));
  if (serverPkgText) {
    try {
      const parsed = JSON.parse(serverPkgText) as {
        readonly engines?: { readonly node?: unknown };
      };
      if (typeof parsed.engines?.node === "string") {
        serverEnginesNode = parsed.engines.node.trim();
      }
    } catch {
      // Ignore parse failure.
    }
  }

  let ciNodeVersion: string | null = null;
  const ciWorkflowText = readTextIfExists(join(resolvedRoot, ".github/workflows/ci.yml"));
  if (ciWorkflowText) {
    const ciMatch = /QOOQI_CI_NODE_VERSION\s*:\s*["']?(\d+\.\d+\.\d+)["']?/.exec(ciWorkflowText);
    if (ciMatch?.[1]) {
      ciNodeVersion = ciMatch[1];
    }
  }

  let pinnedCloudflaredVersion: string | null = null;
  const cloudflaredSource = readTextIfExists(
    join(resolvedRoot, "packages/shared/src/cloudflared.ts"),
  );
  if (cloudflaredSource) {
    const cfMatch = /CLOUDFLARED_VERSION\s*=\s*["']([^"']+)["']/.exec(cloudflaredSource);
    if (cfMatch?.[1]) {
      pinnedCloudflaredVersion = cfMatch[1].trim();
    }
  }
  if (!pinnedCloudflaredVersion) {
    const dockerfileText = readTextIfExists(join(resolvedRoot, "Dockerfile"));
    if (dockerfileText) {
      const dfMatch = /ARG\s+CLOUDFLARED_VERSION\s*=\s*([^\s]+)/.exec(dockerfileText);
      if (dfMatch?.[1]) {
        pinnedCloudflaredVersion = dfMatch[1].trim();
      }
    }
  }

  return {
    miseNode: miseTools.node,
    miseBun: miseTools.bun,
    packageEnginesNode,
    packageEnginesBun,
    packageManagerBun,
    serverEnginesNode,
    ciNodeVersion,
    pinnedCloudflaredVersion,
  };
}

export async function defaultProbeNodeSqlite(): Promise<NodeSqliteProbeResult> {
  let db: { prepare: (sql: string) => { get: () => unknown }; close?: () => void } | undefined;
  try {
    const sqliteMod = (await import("node:sqlite")) as {
      readonly DatabaseSync?: new (location: string) => {
        prepare: (sql: string) => { get: () => unknown };
        close?: () => void;
      };
    };
    if (typeof sqliteMod.DatabaseSync !== "function") {
      return { available: false, version: null, error: "node:sqlite DatabaseSync export missing" };
    }
    db = new sqliteMod.DatabaseSync(":memory:");
    const row = db.prepare("SELECT sqlite_version() AS version").get() as
      | { readonly version?: unknown }
      | undefined;
    const version = typeof row?.version === "string" ? row.version.trim() : null;
    if (!version) {
      return { available: false, version: null, error: "SELECT sqlite_version() returned empty" };
    }
    return { available: true, version };
  } catch (error) {
    return {
      available: false,
      version: null,
      error: redactDiagnosticString(error instanceof Error ? error.message : String(error)),
    };
  } finally {
    try {
      db?.close?.();
    } catch {
      // Best-effort close on in-memory DB.
    }
  }
}

export function defaultIsExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findBinaryOnPath(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  isExecutable: (filePath: string) => boolean,
): string | null {
  if (command.includes("/") || command.includes("\\")) {
    return isExecutable(command) ? command : null;
  }
  const pathValue = env.PATH ?? "";
  const separator = platform === "win32" ? ";" : ":";
  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter((ext) => ext.length > 0)
      : [""];
  for (const dir of pathValue.split(separator)) {
    if (dir.length === 0) continue;
    for (const ext of extensions) {
      const candidate = join(dir, `${command}${ext}`);
      if (isExecutable(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function defaultProbeCommand(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  isExecutable: (filePath: string) => boolean = defaultIsExecutable,
): CommandProbeResult {
  const safeEnv = buildSafeProbeEnv(env);
  const resolvedPath = findBinaryOnPath(command, safeEnv, platform, isExecutable);
  try {
    const stdout = execFileSync(resolvedPath ?? command, [...args], {
      encoding: "utf8",
      env: safeEnv,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const firstLine = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return {
      found: true,
      resolvedPath,
      output: firstLine ? redactDiagnosticString(firstLine) : "",
      exitCode: 0,
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      readonly status?: number | null;
      readonly stdout?: string | Buffer;
      readonly stderr?: string | Buffer;
    };
    if (err.code === "ENOENT") {
      return { found: false, resolvedPath: null, output: null, exitCode: null };
    }
    const combined = [err.stdout, err.stderr]
      .map((part) =>
        typeof part === "string" ? part : Buffer.isBuffer(part) ? part.toString("utf8") : "",
      )
      .join("\n")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return {
      found: resolvedPath !== null,
      resolvedPath,
      output: combined ? redactDiagnosticString(combined) : null,
      exitCode: typeof err.status === "number" ? err.status : null,
      error: redactDiagnosticString(err.message),
    };
  }
}

function parseBoolEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "0" && normalized !== "false";
}

function collectEnvironmentFlags(
  env: Readonly<Record<string, string | undefined>>,
): DoctorEnvironmentFlags {
  return {
    ci: parseBoolEnv(env.CI),
    qooqiAuthTokenSet: Boolean(env.QOOQI_AUTH_TOKEN?.trim()),
    qooqiAccountUrlSet: Boolean(env.QOOQI_ACCOUNT_URL?.trim()),
    qooqiDesktopBundleIdSet: Boolean(env.QOOQI_DESKTOP_BUNDLE_ID?.trim()),
    qooqiRemoteConnectionsEnabled: parseBoolEnv(env.QOOQI_REMOTE_CONNECTIONS),
    qooqiCloudflaredPathSet: Boolean(env.QOOQI_CLOUDFLARED_PATH?.trim()),
    qooqiDeviceHelperNoSandbox: parseBoolEnv(env.QOOQI_DEVICE_HELPER_NO_SANDBOX),
  };
}

function evaluateNodeCheck(hostNodeRaw: string, pins: ToolchainPins): DoctorCheck {
  const host = parseSemver(hostNodeRaw);
  const misePin = parseSemver(pins.miseNode);
  const pkgPin = parseSemver(pins.packageEnginesNode);
  const ciPin = parseSemver(pins.ciNodeVersion);
  const expectedPin = ciPin ?? misePin ?? pkgPin;
  const minPin = misePin ?? pkgPin ?? ciPin;

  const expectedLabel = [
    pins.ciNodeVersion ? `CI ${pins.ciNodeVersion}` : null,
    pins.miseNode ? `.mise.toml ${pins.miseNode}` : null,
    pins.packageEnginesNode ? `package.json ${pins.packageEnginesNode}` : null,
  ]
    .filter((item): item is string => item !== null)
    .join(" / ");

  if (!host) {
    return {
      id: "node-runtime",
      category: "toolchain",
      status: "fail",
      summary: `Unable to parse host Node.js version (${hostNodeRaw}).`,
      actual: hostNodeRaw,
      expected: expectedLabel || null,
    };
  }

  if (!expectedPin || !minPin) {
    return {
      id: "node-runtime",
      category: "toolchain",
      status: "warn",
      summary: `Node.js ${host.raw} detected, but repository Node pins were not found.`,
      actual: host.raw,
      expected: null,
    };
  }

  if (
    host.major < minPin.major ||
    (host.major === minPin.major && compareSemver(host, minPin) < 0)
  ) {
    return {
      id: "node-runtime",
      category: "toolchain",
      status: "fail",
      summary: `Host Node.js ${host.raw} is older than pinned minimum ${minPin.raw}.`,
      actual: host.raw,
      expected: expectedLabel,
      remediation: "Install the pinned Node.js toolchain via `mise install` (or Node 24.x).",
    };
  }

  if (host.major !== expectedPin.major) {
    return {
      id: "node-runtime",
      category: "toolchain",
      status: "warn",
      summary: `Host Node.js major skew: local Node ${host.raw} (v${host.major}) differs from pinned Node v${expectedPin.major} (${expectedLabel}).`,
      actual: host.raw,
      expected: expectedLabel,
      remediation:
        "Run CI-parity checks under Node 24 (`mise exec -- ...`) to match `.mise.toml` and GitHub Actions.",
    };
  }

  return {
    id: "node-runtime",
    category: "toolchain",
    status: "ok",
    summary: `Host Node.js ${host.raw} matches pinned Node v${expectedPin.major} (${expectedLabel}).`,
    actual: host.raw,
    expected: expectedLabel,
  };
}

function evaluateNodeSqliteCheck(input: {
  readonly hostNodeRaw: string;
  readonly sqliteProbe: NodeSqliteProbeResult;
  readonly pins: ToolchainPins;
}): { readonly check: DoctorCheck; readonly skewDetected: boolean } {
  const hostNode = parseSemver(input.hostNodeRaw);
  const ciNode = parseSemver(
    input.pins.ciNodeVersion ?? input.pins.miseNode ?? input.pins.packageEnginesNode,
  );
  const sqliteSemver = parseSemver(input.sqliteProbe.version);

  if (!input.sqliteProbe.available || !input.sqliteProbe.version) {
    return {
      skewDetected: false,
      check: {
        id: "node-sqlite-parity",
        category: "sqlite",
        status: "fail",
        summary: `Built-in node:sqlite probe failed: ${input.sqliteProbe.error ?? "unavailable"}.`,
        actual: null,
        expected: ciNode ? `Node ${ciNode.major} built-in node:sqlite` : "built-in node:sqlite",
        remediation: "Use Node.js >= 24.13.1 with built-in `node:sqlite` support.",
      },
    };
  }

  const nodeMajorSkew = Boolean(hostNode && ciNode && hostNode.major !== ciNode.major);
  const sqliteNewerThanNode24Baseline = Boolean(
    ciNode &&
    ciNode.major === 24 &&
    sqliteSemver &&
    (sqliteSemver.major > 3 ||
      (sqliteSemver.major === 3 && sqliteSemver.minor > EXPECTED_NODE24_SQLITE_MAX_MINOR)),
  );
  const skewDetected = nodeMajorSkew || sqliteNewerThanNode24Baseline;

  const actualLabel = `node:sqlite ${input.sqliteProbe.version} (Node ${hostNode?.raw ?? input.hostNodeRaw})`;
  const expectedLabel = ciNode
    ? `CI Node ${ciNode.raw}${input.pins.miseNode ? ` / .mise.toml Node ${input.pins.miseNode}` : ""} (SQLite 3.50.x–3.51.x)`
    : "Node 24 built-in SQLite";

  if (skewDetected) {
    return {
      skewDetected: true,
      check: {
        id: "node-sqlite-parity",
        category: "sqlite",
        status: "warn",
        summary: `SQLite version skew detected: local Node ${hostNode?.raw ?? input.hostNodeRaw} ships node:sqlite ${input.sqliteProbe.version} vs ${expectedLabel}. Query plans and CTE limits can diverge on CI Node 24.`,
        actual: actualLabel,
        expected: expectedLabel,
        remediation:
          "Validate SQL-heavy suites under Node 24 (`mise exec -- bun run --cwd apps/server test`) before assuming local SQLite query plans match CI.",
        details: {
          hostNodeVersion: hostNode?.raw ?? input.hostNodeRaw,
          hostSqliteVersion: input.sqliteProbe.version,
          ciNodeVersion: input.pins.ciNodeVersion,
          miseNodeVersion: input.pins.miseNode,
          nodeMajorSkew,
          sqliteNewerThanNode24Baseline,
        },
      },
    };
  }

  return {
    skewDetected: false,
    check: {
      id: "node-sqlite-parity",
      category: "sqlite",
      status: "ok",
      summary: `Live node:sqlite ${input.sqliteProbe.version} aligns with pinned Node ${ciNode?.major ?? "runtime"}.`,
      actual: actualLabel,
      expected: expectedLabel,
      details: {
        hostNodeVersion: hostNode?.raw ?? input.hostNodeRaw,
        hostSqliteVersion: input.sqliteProbe.version,
      },
    },
  };
}

function evaluateBunCheck(probe: CommandProbeResult, pins: ToolchainPins): DoctorCheck {
  const expectedRaw = pins.miseBun ?? pins.packageManagerBun ?? pins.packageEnginesBun;
  const expected = parseSemver(expectedRaw);
  const actual = parseSemver(probe.output);

  const expectedLabel = [
    pins.miseBun ? `.mise.toml ${pins.miseBun}` : null,
    pins.packageManagerBun ? `packageManager bun@${pins.packageManagerBun}` : null,
    pins.packageEnginesBun ? `engines ${pins.packageEnginesBun}` : null,
  ]
    .filter((item): item is string => item !== null)
    .join(" / ");

  if (!probe.found || !actual) {
    return {
      id: "bun-runtime",
      category: "toolchain",
      status: "fail",
      summary: "Bun executable was not found on PATH.",
      actual: null,
      expected: expectedLabel || null,
      remediation: "Install Bun matching `.mise.toml` (`mise install` or https://bun.sh).",
    };
  }

  if (!expected) {
    return {
      id: "bun-runtime",
      category: "toolchain",
      status: "ok",
      summary: `Bun ${actual.raw} detected.`,
      actual: actual.raw,
      expected: null,
    };
  }

  if (actual.major < expected.major) {
    return {
      id: "bun-runtime",
      category: "toolchain",
      status: "fail",
      summary: `Host Bun ${actual.raw} is below pinned major ${expected.major} (${expectedLabel}).`,
      actual: actual.raw,
      expected: expectedLabel,
      remediation: `Upgrade Bun to ${expected.raw} via \`mise install\`.`,
    };
  }

  if (actual.major !== expected.major || compareSemver(actual, expected) < 0) {
    return {
      id: "bun-runtime",
      category: "toolchain",
      status: "warn",
      summary: `Host Bun ${actual.raw} drifts from pinned Bun ${expected.raw} (${expectedLabel}).`,
      actual: actual.raw,
      expected: expectedLabel,
      remediation: `Align Bun to ${expected.raw} (\`mise install\` or \`bun upgrade\`).`,
    };
  }

  return {
    id: "bun-runtime",
    category: "toolchain",
    status: "ok",
    summary: `Host Bun ${actual.raw} satisfies pinned Bun ${expected.raw}.`,
    actual: actual.raw,
    expected: expectedLabel,
  };
}

function evaluateCloudflaredCheck(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly pins: ToolchainPins;
  readonly probeCommand: (
    command: string,
    args: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => CommandProbeResult;
  readonly isExecutable: (filePath: string) => boolean;
}): DoctorCheck {
  const binaryName = input.platform === "win32" ? "cloudflared.exe" : "cloudflared";
  const envPath = input.env.QOOQI_CLOUDFLARED_PATH?.trim();
  const qooqiBinPath = join(input.homeDir, ".qooqi", "bin", binaryName);

  let targetCommand = binaryName;
  let sourceLabel = "PATH";
  if (envPath && input.isExecutable(envPath)) {
    targetCommand = envPath;
    sourceLabel = "QOOQI_CLOUDFLARED_PATH";
  } else if (input.isExecutable(qooqiBinPath)) {
    targetCommand = qooqiBinPath;
    sourceLabel = "~/.qooqi/bin";
  }

  const probe = input.probeCommand(targetCommand, ["--version"], input.env);
  const pinned = input.pins.pinnedCloudflaredVersion;

  if (!probe.found) {
    return {
      id: "tool-cloudflared",
      category: "binary",
      status: "warn",
      summary:
        "cloudflared not found (optional locally; required for Managed Remote / Cloudflare tunnels).",
      actual: null,
      expected: pinned ? `cloudflared ${pinned}` : "cloudflared",
      remediation:
        "Install cloudflared or let Qooqi install its pinned connector when enabling Remote.",
    };
  }

  const versionMatch = /\b(\d{4}\.\d+\.\d+)\b/.exec(probe.output ?? "");
  const actualVersion = versionMatch?.[1] ?? probe.output ?? "present";

  if (pinned && versionMatch?.[1] && versionMatch[1] !== pinned) {
    return {
      id: "tool-cloudflared",
      category: "binary",
      status: "warn",
      summary: `cloudflared ${actualVersion} (${sourceLabel}) differs from pinned ${pinned}.`,
      actual: actualVersion,
      expected: pinned,
      details: { source: sourceLabel },
    };
  }

  return {
    id: "tool-cloudflared",
    category: "binary",
    status: "ok",
    summary: `cloudflared ${actualVersion} available (${sourceLabel}).`,
    actual: actualVersion,
    expected: pinned ?? "cloudflared",
    details: { source: sourceLabel },
  };
}

function evaluateSandboxChecks(input: {
  readonly rootDir: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly probeCommand: (
    command: string,
    args: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => CommandProbeResult;
  readonly isExecutable: (filePath: string) => boolean;
}): readonly DoctorCheck[] {
  const noSandboxOptOut = parseBoolEnv(input.env.QOOQI_DEVICE_HELPER_NO_SANDBOX);
  const checks: DoctorCheck[] = [];

  if (input.platform === "darwin") {
    const seatbeltBinary = "/usr/bin/sandbox-exec";
    const hasSeatbelt = input.isExecutable(seatbeltBinary);
    const profilePath = join(
      resolve(input.rootDir),
      "apps/server/native/device-helper/device-helper.sb",
    );
    const hasProfile = existsSync(profilePath);
    if (!hasSeatbelt) {
      checks.push({
        id: "tool-sandbox-exec",
        category: "binary",
        status: "warn",
        summary: "macOS Seatbelt `/usr/bin/sandbox-exec` was not found or is not executable.",
        actual: null,
        expected: "/usr/bin/sandbox-exec",
      });
    } else if (noSandboxOptOut) {
      checks.push({
        id: "tool-sandbox-exec",
        category: "binary",
        status: "warn",
        summary:
          "macOS `/usr/bin/sandbox-exec` is available, but QOOQI_DEVICE_HELPER_NO_SANDBOX is active.",
        actual: "disabled-by-env",
        expected: "enabled",
        details: { profilePresent: hasProfile },
      });
    } else {
      checks.push({
        id: "tool-sandbox-exec",
        category: "binary",
        status: "ok",
        summary: `macOS Seatbelt sandbox-exec available (device-helper profile ${hasProfile ? "present" : "absent"}).`,
        actual: seatbeltBinary,
        expected: seatbeltBinary,
        details: { profilePresent: hasProfile },
      });
    }
    checks.push({
      id: "tool-bwrap",
      category: "binary",
      status: "skip",
      summary: "bwrap (bubblewrap) is Linux-only; skipped on darwin.",
      actual: null,
      expected: "n/a on darwin",
    });
    return checks;
  }

  if (input.platform === "linux") {
    checks.push({
      id: "tool-sandbox-exec",
      category: "binary",
      status: "skip",
      summary: "sandbox-exec (Seatbelt) is macOS-only; skipped on linux.",
      actual: null,
      expected: "n/a on linux",
    });
    const bwrapProbe = input.probeCommand("bwrap", ["--version"], input.env);
    checks.push(
      bwrapProbe.found
        ? {
            id: "tool-bwrap",
            category: "binary",
            status: "ok",
            summary: `Linux bubblewrap (bwrap) available (${bwrapProbe.output ?? "present"}).`,
            actual: bwrapProbe.output ?? "present",
            expected: "bwrap",
          }
        : {
            id: "tool-bwrap",
            category: "binary",
            status: "warn",
            summary: "Linux bubblewrap (`bwrap`) not found on PATH.",
            actual: null,
            expected: "bwrap",
            remediation:
              "Install `bubblewrap` via your Linux package manager for sandboxed execution.",
          },
    );
    return checks;
  }

  checks.push(
    {
      id: "tool-sandbox-exec",
      category: "binary",
      status: "skip",
      summary: `sandbox-exec is macOS-only; skipped on ${input.platform}.`,
      actual: null,
      expected: `n/a on ${input.platform}`,
    },
    {
      id: "tool-bwrap",
      category: "binary",
      status: "skip",
      summary: `bwrap is Linux-only; skipped on ${input.platform}.`,
      actual: null,
      expected: `n/a on ${input.platform}`,
    },
  );
  return checks;
}

function evaluateSqliteCliCheck(
  probe: CommandProbeResult,
  nodeSqliteVersion: string | null,
): DoctorCheck {
  if (!probe.found) {
    return {
      id: "tool-sqlite3",
      category: "binary",
      status: "warn",
      summary: "sqlite3 CLI not found on PATH (helpful for offline DB inspection and `.backup`).",
      actual: null,
      expected: "sqlite3",
    };
  }
  const version = parseSemver(probe.output)?.raw ?? probe.output ?? "present";
  const differsFromNode = Boolean(nodeSqliteVersion && version !== nodeSqliteVersion);
  return {
    id: "tool-sqlite3",
    category: "binary",
    status: "ok",
    summary: differsFromNode
      ? `sqlite3 CLI ${version} available (differs from live node:sqlite ${nodeSqliteVersion}).`
      : `sqlite3 CLI ${version} available.`,
    actual: version,
    expected: nodeSqliteVersion ?? "sqlite3",
    details: { differsFromNodeSqlite: differsFromNode },
  };
}

function evaluateGhCheck(probe: CommandProbeResult): DoctorCheck {
  if (!probe.found) {
    return {
      id: "tool-gh",
      category: "binary",
      status: "warn",
      summary: "GitHub CLI (`gh`) not found on PATH.",
      actual: null,
      expected: "gh",
    };
  }
  const version = parseSemver(probe.output)?.raw ?? probe.output ?? "present";
  return {
    id: "tool-gh",
    category: "binary",
    status: "ok",
    summary: `GitHub CLI (gh) ${version} available.`,
    actual: version,
    expected: "gh",
  };
}

function inspectArtifacts(
  rootDir: string,
  relativePaths: readonly string[],
): readonly ArtifactEntryStatus[] {
  const resolvedRoot = resolve(rootDir);
  return relativePaths.map((relativePath) => {
    const fullPath = join(resolvedRoot, relativePath);
    if (!existsSync(fullPath)) {
      return { relativePath, exists: false, sizeBytes: null, mtimeIso: null };
    }
    try {
      const stat = statSync(fullPath);
      if (!stat.isFile()) {
        return { relativePath, exists: false, sizeBytes: null, mtimeIso: null };
      }
      return {
        relativePath,
        exists: true,
        sizeBytes: stat.size,
        mtimeIso: stat.mtime.toISOString(),
      };
    } catch {
      return { relativePath, exists: false, sizeBytes: null, mtimeIso: null };
    }
  });
}

function sumMjsBytesInDir(dirPath: string): number | null {
  if (!existsSync(dirPath)) return null;
  try {
    let total = 0;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".mjs")) {
        total += statSync(join(dirPath, entry.name)).size;
      }
    }
    return total;
  } catch {
    return null;
  }
}

function evaluateArtifactChecks(rootDir: string): readonly DoctorCheck[] {
  const serverEntries = inspectArtifacts(rootDir, [
    "apps/server/dist/index.mjs",
    "apps/server/dist/compactDatabase.mjs",
    "apps/server/dist/restoreMigrationBackup.mjs",
    "apps/server/dist/client/index.html",
  ]);
  const serverCorePresent = serverEntries.slice(0, 3).every((entry) => entry.exists);
  const serverWebEmbedded = serverEntries[3]?.exists ?? false;
  const serverTotalMjsBytes = sumMjsBytesInDir(join(resolve(rootDir), "apps/server/dist"));

  const serverCheck: DoctorCheck = serverCorePresent
    ? {
        id: "artifacts-server",
        category: "artifact",
        status: "ok",
        summary: `Server dist artifacts present (${serverWebEmbedded ? "including embedded web client" : "without embedded dist/client"}).`,
        actual: `${serverEntries.filter((e) => e.exists).length}/${serverEntries.length} files`,
        expected: "apps/server/dist/{index,compactDatabase,restoreMigrationBackup}.mjs",
        details: {
          totalMjsBytes: serverTotalMjsBytes,
          entries: serverEntries,
        },
      }
    : {
        id: "artifacts-server",
        category: "artifact",
        status: "warn",
        summary: "Server build artifacts (`apps/server/dist`) are not built in this checkout.",
        actual: `${serverEntries.filter((e) => e.exists).length}/${serverEntries.length} files`,
        expected: "apps/server/dist/{index,compactDatabase,restoreMigrationBackup}.mjs",
        remediation: "Run `bun run --cwd apps/server build` to build server artifacts.",
        details: {
          totalMjsBytes: serverTotalMjsBytes,
          entries: serverEntries,
        },
      };

  const desktopEntries = inspectArtifacts(rootDir, [
    "apps/desktop/dist-electron/main.js",
    "apps/desktop/dist-electron/preload.js",
    "apps/desktop/dist-electron/guestPreload.js",
    "apps/desktop/dist-electron/cuaDriverHostStandalone.js",
  ]);
  const desktopPresent = desktopEntries.every((entry) => entry.exists);

  const desktopCheck: DoctorCheck = desktopPresent
    ? {
        id: "artifacts-desktop",
        category: "artifact",
        status: "ok",
        summary: "Desktop Electron build artifacts (`apps/desktop/dist-electron`) are present.",
        actual: `${desktopEntries.length}/${desktopEntries.length} files`,
        expected:
          "apps/desktop/dist-electron/{main,preload,guestPreload,cuaDriverHostStandalone}.js",
        details: { entries: desktopEntries },
      }
    : {
        id: "artifacts-desktop",
        category: "artifact",
        status: "warn",
        summary:
          "Desktop build artifacts (`apps/desktop/dist-electron`) are not built in this checkout.",
        actual: `${desktopEntries.filter((e) => e.exists).length}/${desktopEntries.length} files`,
        expected:
          "apps/desktop/dist-electron/{main,preload,guestPreload,cuaDriverHostStandalone}.js",
        remediation: "Run `bun run --cwd apps/desktop build` to build Electron artifacts.",
        details: { entries: desktopEntries },
      };

  return [serverCheck, desktopCheck];
}

// Server bundle budgets mirror scripts/check-server-perf-budgets.ts so the doctor can flag drift
// from an existing build without spawning a server.
const SERVER_ENTRY_MAX_BYTES = Math.round(5.5 * 1024 * 1024);
const SERVER_TOTAL_MJS_MAX_BYTES = Math.round(8 * 1024 * 1024);
const SERVER_BOOT_MAX_EXTERNAL_IMPORTS = 1;
const FORBIDDEN_BOOT_STATIC_IMPORTS = [
  "undici",
  "jose",
  "mdast-util-from-markdown",
  "yaml",
  "@pierre/diffs",
  "shiki",
] as const;
const MAX_BOOT_GRAPH_FILES = 400;
const BOOT_STATIC_IMPORT_RE =
  /(?:^|[;\n])\s*import(?:\s*(?:[A-Za-z0-9_$,*\s{}]+?)\s*from\s*|\s*)["']([^"'\s$]+)["']\s*(?=[;\n]|$)/g;

function collectBootExternalImports(entryPath: string): readonly string[] | null {
  const visited = new Set<string>();
  const external = new Set<string>();
  const queue = [resolve(entryPath)];
  try {
    while (queue.length > 0 && visited.size < MAX_BOOT_GRAPH_FILES) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const source = readFileSync(current, "utf8");
      for (const match of source.matchAll(BOOT_STATIC_IMPORT_RE)) {
        const spec = match[1];
        if (!spec) continue;
        if (spec.startsWith("./") || spec.startsWith("../")) {
          queue.push(resolve(dirname(current), spec));
        } else if (!spec.startsWith("node:")) {
          external.add(spec);
        }
      }
    }
  } catch {
    return null;
  }
  return [...external].toSorted();
}

function evaluateServerBudgetChecks(rootDir: string): readonly DoctorCheck[] {
  const distDir = join(resolve(rootDir), "apps/server/dist");
  const entryPath = join(distDir, "index.mjs");
  if (!existsSync(entryPath)) {
    const remediation = "Run `bun run --cwd apps/server build`, then `bun run perf:budget`.";
    return [
      {
        id: "budget-server-boot-imports",
        category: "budget",
        status: "skip",
        summary: "Server boot import budget not evaluated (no built apps/server/dist/index.mjs).",
        actual: null,
        expected: `<= ${SERVER_BOOT_MAX_EXTERNAL_IMPORTS} external static boot import (ws)`,
        remediation,
      },
      {
        id: "budget-server-bundle-size",
        category: "budget",
        status: "skip",
        summary: "Server bundle size budget not evaluated (no built apps/server/dist/index.mjs).",
        actual: null,
        expected: `entry <= ${SERVER_ENTRY_MAX_BYTES} bytes, dist/*.mjs <= ${SERVER_TOTAL_MJS_MAX_BYTES} bytes`,
        remediation,
      },
    ];
  }

  const external = collectBootExternalImports(entryPath);
  const forbidden = (external ?? []).filter((spec) =>
    (FORBIDDEN_BOOT_STATIC_IMPORTS as readonly string[]).includes(spec),
  );
  const importsCheck: DoctorCheck =
    external === null
      ? {
          id: "budget-server-boot-imports",
          category: "budget",
          status: "warn",
          summary: "Server boot import graph could not be read.",
          actual: null,
          expected: `<= ${SERVER_BOOT_MAX_EXTERNAL_IMPORTS} external static boot import (ws)`,
          remediation: "Rebuild the server with `bun run --cwd apps/server build`.",
        }
      : forbidden.length > 0 || external.length > SERVER_BOOT_MAX_EXTERNAL_IMPORTS
        ? {
            id: "budget-server-boot-imports",
            category: "budget",
            status: "warn",
            summary: `Server boot eagerly imports ${external.length} external package(s)${forbidden.length > 0 ? ` including lazy-only ${forbidden.join(", ")}` : ""}.`,
            actual: `${external.length} (${external.join(", ")})`,
            expected: `<= ${SERVER_BOOT_MAX_EXTERNAL_IMPORTS} external static boot import (ws)`,
            remediation:
              "Move heavy packages behind dynamic import() on cold paths, rebuild, then run `bun run perf:budget`.",
            details: { external, forbidden },
          }
        : {
            id: "budget-server-boot-imports",
            category: "budget",
            status: "ok",
            summary: `Server boot keeps ${external.length} external static import(s) (${external.join(", ") || "none"}).`,
            actual: String(external.length),
            expected: `<= ${SERVER_BOOT_MAX_EXTERNAL_IMPORTS} external static boot import (ws)`,
            details: { external, forbidden },
          };

  let entryBytes: number | null = null;
  try {
    entryBytes = statSync(entryPath).size;
  } catch {
    entryBytes = null;
  }
  const totalBytes = sumMjsBytesInDir(distDir);
  const overEntry = entryBytes !== null && entryBytes > SERVER_ENTRY_MAX_BYTES;
  const overTotal = totalBytes !== null && totalBytes > SERVER_TOTAL_MJS_MAX_BYTES;
  const sizeCheck: DoctorCheck = {
    id: "budget-server-bundle-size",
    category: "budget",
    status: entryBytes === null ? "warn" : overEntry || overTotal ? "warn" : "ok",
    summary:
      entryBytes === null
        ? "Server entry bundle size could not be read."
        : overEntry || overTotal
          ? "Server bundle exceeds its size budget."
          : "Server bundle is within its size budget.",
    actual: `entry ${entryBytes ?? "?"} bytes, dist/*.mjs ${totalBytes ?? "?"} bytes`,
    expected: `entry <= ${SERVER_ENTRY_MAX_BYTES} bytes, dist/*.mjs <= ${SERVER_TOTAL_MJS_MAX_BYTES} bytes`,
    ...(overEntry || overTotal || entryBytes === null
      ? {
          remediation:
            "Lazy-load the new heavy dependency, rebuild, and run `bun run perf:budget`.",
        }
      : {}),
    details: { entryBytes, totalMjsBytes: totalBytes },
  };
  return [importsCheck, sizeCheck];
}

/**
 * Confirms the source still declares Stable (`production`) refusal for beta-only features. The
 * doctor only reads the declaration; it never evaluates or bypasses a gate.
 */
function evaluateFeatureGateCheck(rootDir: string, flags: DoctorEnvironmentFlags): DoctorCheck {
  const content = readTextIfExists(join(resolve(rootDir), "packages/shared/src/betaFeatures.ts"));
  const expected = "BETA_ONLY_FEATURES gated off the `production` flavor";
  if (content === null) {
    return {
      id: "readiness-feature-gates",
      category: "readiness",
      status: "skip",
      summary: "Feature-gate declaration not found in this checkout.",
      actual: null,
      expected,
    };
  }
  const listMatch = /BETA_ONLY_FEATURES[^=]*=\s*\[([^\]]*)\]/u.exec(content);
  const gatedFeatureCount = listMatch
    ? (listMatch[1] ?? "").split(",").filter((entry) => entry.trim().length > 0).length
    : 0;
  const refusesProduction =
    /!BETA_ONLY_FEATURES\.includes\([^)]*\)\s*\|\|\s*\w+\s*!==\s*"production"/u.test(content);
  const intact = gatedFeatureCount > 0 && refusesProduction;
  return {
    id: "readiness-feature-gates",
    category: "readiness",
    status: intact ? "ok" : "warn",
    summary: intact
      ? `Stable refuses ${gatedFeatureCount} beta-only feature(s); other flavors keep them.`
      : "Stable feature-gate declaration is missing or no longer refuses `production`.",
    actual: `${gatedFeatureCount} gated feature(s), production refusal ${refusesProduction ? "present" : "absent"}`,
    expected,
    ...(intact
      ? {}
      : {
          remediation:
            'Restore the `flavor !== "production"` predicate in packages/shared/src/betaFeatures.ts; hiding UI alone is not a gate.',
        }),
    details: {
      gatedFeatureCount,
      refusesProduction,
      desktopBundleIdSet: flags.qooqiDesktopBundleIdSet,
    },
  };
}

/** Flags contradictory or weak runtime configuration without ever echoing a value. */
function evaluateRuntimeEnvReadiness(
  env: Readonly<Record<string, string | undefined>>,
  flags: DoctorEnvironmentFlags,
): DoctorCheck {
  const issues: string[] = [];
  const token = env.QOOQI_AUTH_TOKEN?.trim();
  if (token && token.length < 16) {
    issues.push("QOOQI_AUTH_TOKEN is shorter than 16 characters; use a longer random value.");
  }
  const accountUrl = env.QOOQI_ACCOUNT_URL?.trim();
  if (accountUrl) {
    try {
      const url = new URL(accountUrl);
      const loopback =
        url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
      if (url.protocol !== "https:" && !loopback) {
        issues.push("QOOQI_ACCOUNT_URL must use https:// unless it targets loopback.");
      }
      if (url.username || url.password) {
        issues.push("QOOQI_ACCOUNT_URL must not embed credentials.");
      }
    } catch {
      issues.push("QOOQI_ACCOUNT_URL is not a valid URL.");
    }
  }
  if (flags.qooqiDeviceHelperNoSandbox && flags.ci === false) {
    issues.push("QOOQI_DEVICE_HELPER_NO_SANDBOX disables the device-helper sandbox outside CI.");
  }
  const anySet =
    Boolean(token) ||
    Boolean(accountUrl) ||
    flags.qooqiRemoteConnectionsEnabled ||
    flags.qooqiDeviceHelperNoSandbox;
  return {
    id: "readiness-runtime-env",
    category: "readiness",
    status: issues.length > 0 ? "warn" : anySet ? "ok" : "skip",
    summary:
      issues.length > 0
        ? `Runtime environment has ${issues.length} readiness issue(s).`
        : anySet
          ? "Runtime environment settings are consistent."
          : "No Qooqi runtime environment overrides set.",
    actual: issues.length > 0 ? issues.join(" ") : null,
    expected: "https account URL, strong auth token, sandbox enabled",
    ...(issues.length > 0
      ? { remediation: "Fix the listed settings; values are never printed by the doctor." }
      : {}),
    details: { issueCount: issues.length },
  };
}

/**
 * Runs the full read-only Qooqi toolchain, SQLite parity, host tooling, and artifact doctor.
 * Never mutates disk or environment, and never leaks secret env values.
 */
export async function runQooqiDoctor(options: QooqiDoctorOptions = {}): Promise<QooqiDoctorReport> {
  const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const rootDir = resolve(options.rootDir ?? defaultRoot);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const probeCommand =
    options.probeCommand ??
    ((
      command: string,
      args: readonly string[],
      probeEnv: Readonly<Record<string, string | undefined>>,
    ) => defaultProbeCommand(command, args, probeEnv, platform, isExecutable));
  const probeNodeSqlite = options.probeNodeSqlite ?? defaultProbeNodeSqlite;

  const pins = readToolchainPins(rootDir);
  const environmentFlags = collectEnvironmentFlags(env);
  const sqliteProbe = await probeNodeSqlite();

  const nodeCheck = evaluateNodeCheck(nodeVersion, pins);
  const sqliteEval = evaluateNodeSqliteCheck({
    hostNodeRaw: nodeVersion,
    sqliteProbe,
    pins,
  });
  const bunCheck = evaluateBunCheck(probeCommand("bun", ["--version"], env), pins);
  const cloudflaredCheck = evaluateCloudflaredCheck({
    env,
    homeDir: home,
    platform,
    pins,
    probeCommand,
    isExecutable,
  });
  const sandboxChecks = evaluateSandboxChecks({
    rootDir,
    platform,
    env,
    probeCommand,
    isExecutable,
  });
  const sqliteCliCheck = evaluateSqliteCliCheck(
    probeCommand("sqlite3", ["--version"], env),
    sqliteProbe.version,
  );
  const ghCheck = evaluateGhCheck(probeCommand("gh", ["--version"], env));
  const artifactChecks = evaluateArtifactChecks(rootDir);
  const budgetChecks = evaluateServerBudgetChecks(rootDir);
  const readinessChecks = [
    evaluateFeatureGateCheck(rootDir, environmentFlags),
    evaluateRuntimeEnvReadiness(env, environmentFlags),
  ];

  const checks: readonly DoctorCheck[] = [
    nodeCheck,
    sqliteEval.check,
    bunCheck,
    cloudflaredCheck,
    ...sandboxChecks,
    sqliteCliCheck,
    ghCheck,
    ...artifactChecks,
    ...budgetChecks,
    ...readinessChecks,
  ];

  const counts: Record<DoctorStatus, number> = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) {
    counts[check.status] += 1;
  }

  const passed = options.strict ? counts.fail === 0 && counts.warn === 0 : counts.fail === 0;

  return {
    schemaVersion: 1,
    readOnly: true,
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    platform,
    arch,
    pins,
    environmentFlags,
    sqliteSkewDetected: sqliteEval.skewDetected,
    checks,
    counts,
    passed,
  };
}

export function formatDoctorReport(report: QooqiDoctorReport): string {
  const statusLabel: Record<DoctorStatus, string> = {
    ok: "OK  ",
    warn: "WARN",
    fail: "FAIL",
    skip: "SKIP",
  };
  const lines: string[] = [
    `Qooqi Doctor (${report.platform}/${report.arch}, read-only) — ok:${report.counts.ok} warn:${report.counts.warn} fail:${report.counts.fail} skip:${report.counts.skip}`,
  ];
  for (const check of report.checks) {
    lines.push(`${statusLabel[check.status]}  [${check.id}] ${check.summary}`);
    if (check.remediation) {
      lines.push(`      -> ${check.remediation}`);
    }
  }
  return lines.join("\n");
}

interface ParsedCliArgs {
  readonly rootDir: string;
  readonly json: boolean;
  readonly strict: boolean;
  readonly help: boolean;
}

function parseCliArgs(argv: readonly string[], defaultRootDir: string): ParsedCliArgs {
  let rootDir = defaultRootDir;
  let json = false;
  let strict = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--strict") {
      strict = true;
      continue;
    }
    if (arg === "--root") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("Missing value for --root.");
      }
      rootDir = resolve(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--root=")) {
      rootDir = resolve(arg.slice("--root=".length));
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { rootDir, json, strict, help };
}

async function main(argv: readonly string[]): Promise<void> {
  const defaultRootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const parsed = parseCliArgs(argv, defaultRootDir);

  if (parsed.help) {
    console.log(
      [
        "Usage: node scripts/qooqi-doctor.ts [options]",
        "",
        "Read-only diagnostic checking host Node/Bun/node:sqlite parity against .mise.toml,",
        "package.json, and CI pins, plus host tooling and server/desktop build artifacts.",
        "",
        "Options:",
        "  --json          Emit machine-readable JSON output",
        "  --strict        Exit non-zero on warnings as well as failures",
        "  --root <dir>    Repository root directory",
        "  --help, -h      Show this help message",
      ].join("\n"),
    );
    return;
  }

  const report = await runQooqiDoctor({
    rootDir: parsed.rootDir,
    strict: parsed.strict,
  });

  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }

  if (!report.passed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(redactDiagnosticString(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
