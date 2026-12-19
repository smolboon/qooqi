import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildSafeProbeEnv,
  formatDoctorReport,
  parseMiseToolsToml,
  parseSemver,
  readToolchainPins,
  redactDiagnosticString,
  runQooqiDoctor,
  type CommandProbeResult,
} from "./qooqi-doctor.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCTOR_SCRIPT = path.resolve(REPO_ROOT, "scripts/qooqi-doctor.ts");

const tempDirs: string[] = [];

function makeTempFixtureRoot(options?: {
  readonly miseToml?: string;
  readonly packageJson?: object;
  readonly ciWorkflow?: string;
  readonly buildServer?: boolean;
  readonly buildDesktop?: boolean;
}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qooqi-doctor-test-"));
  tempDirs.push(dir);

  fs.writeFileSync(
    path.join(dir, ".mise.toml"),
    options?.miseToml ?? '[tools]\nnode = "24.13.1"\nbun = "1.4.5"\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      options?.packageJson ?? {
        engines: { node: "^24.13.1", bun: "^1.4.5" },
        packageManager: "bun@1.4.5",
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".github/workflows/ci.yml"),
    options?.ciWorkflow ?? 'env:\n  QOOQI_CI_NODE_VERSION: "24.22.3"\n',
    "utf8",
  );
  fs.mkdirSync(path.join(dir, "packages/shared/src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "packages/shared/src/cloudflared.ts"),
    'export const CLOUDFLARED_VERSION = "2026.10.3";\n',
    "utf8",
  );

  if (options?.buildServer) {
    fs.mkdirSync(path.join(dir, "apps/server/dist/client"), { recursive: true });
    fs.writeFileSync(path.join(dir, "apps/server/dist/index.mjs"), "// server\n", "utf8");
    fs.writeFileSync(
      path.join(dir, "apps/server/dist/compactDatabase.mjs"),
      "// compact\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "apps/server/dist/restoreMigrationBackup.mjs"),
      "// restore\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "apps/server/dist/client/index.html"), "<html></html>", "utf8");
  }

  if (options?.buildDesktop) {
    fs.mkdirSync(path.join(dir, "apps/desktop/dist-electron"), { recursive: true });
    fs.writeFileSync(path.join(dir, "apps/desktop/dist-electron/main.js"), "// main\n", "utf8");
    fs.writeFileSync(
      path.join(dir, "apps/desktop/dist-electron/preload.js"),
      "// preload\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/dist-electron/guestPreload.js"),
      "// guest\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/dist-electron/cuaDriverHostStandalone.js"),
      "// cua\n",
      "utf8",
    );
  }

  return dir;
}

function makeFakeProbeCommand(
  responses: Readonly<Record<string, CommandProbeResult>>,
): (
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
) => CommandProbeResult {
  return (command) => {
    const key = path.basename(command);
    return (
      responses[command] ??
      responses[key] ?? { found: false, resolvedPath: null, output: null, exitCode: null }
    );
  };
}

function syntheticSecretToken(): string {
  return ["sk", "live", "qooqiDoctorSecretValue987654321"].join("-");
}

function syntheticGitHubPat(): string {
  return ["ghp", "abcdef0123456789abcdef0123456789abcd"].join("_");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("qooqi-doctor toolchain, SQLite parity, and security invariants", () => {
  it("parses .mise.toml, package.json, CI Node version, and cloudflared pins from the real repository", () => {
    expect(parseMiseToolsToml('[tools]\nnode = "24.13.1"\nbun = "1.4.5"\n')).toEqual({
      node: "24.13.1",
      bun: "1.4.5",
    });
    expect(parseSemver("v26.7.0")).toEqual({ major: 26, minor: 7, patch: 0, raw: "26.7.0" });

    const pins = readToolchainPins(REPO_ROOT);
    expect(pins.miseNode).toBe("24.13.1");
    expect(pins.miseBun).toBe("1.4.5");
    expect(pins.packageEnginesNode).toBe("^24.13.1");
    expect(pins.packageEnginesBun).toBe("^1.4.5");
    expect(pins.packageManagerBun).toBe("1.4.5");
    expect(pins.ciNodeVersion).toBe("24.22.3");
    expect(pins.pinnedCloudflaredVersion).toBe("2026.10.3");
  });

  it("explicitly surfaces SQLite version skew (e.g., local Node 26 / 3.53.4 vs CI Node 24)", async () => {
    const rootDir = makeTempFixtureRoot({ buildServer: true, buildDesktop: true });
    const report = await runQooqiDoctor({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      nodeVersion: "26.7.0",
      homeDir: rootDir,
      env: { PATH: "/usr/bin:/bin" },
      probeNodeSqlite: async () => ({ available: true, version: "3.53.4" }),
      probeCommand: makeFakeProbeCommand({
        bun: { found: true, resolvedPath: "/usr/local/bin/bun", output: "1.4.5", exitCode: 0 },
        cloudflared: {
          found: true,
          resolvedPath: "/usr/local/bin/cloudflared",
          output: "cloudflared version 2026.10.3 (built 2026-10-26)",
          exitCode: 0,
        },
        sqlite3: {
          found: true,
          resolvedPath: "/usr/bin/sqlite3",
          output: "3.51.0 2026-01-01",
          exitCode: 0,
        },
        gh: {
          found: true,
          resolvedPath: "/usr/local/bin/gh",
          output: "gh version 2.65.0",
          exitCode: 0,
        },
      }),
      isExecutable: (target) => target === "/usr/bin/sandbox-exec",
    });

    expect(report.readOnly).toBe(true);
    expect(report.sqliteSkewDetected).toBe(true);
    expect(report.passed).toBe(true); // Warnings do not fail non-strict runs.

    const nodeCheck = report.checks.find((c) => c.id === "node-runtime");
    const sqliteCheck = report.checks.find((c) => c.id === "node-sqlite-parity");
    expect(nodeCheck?.status).toBe("warn");
    expect(nodeCheck?.summary).toContain("26.7.0");
    expect(nodeCheck?.summary).toContain("24");
    expect(sqliteCheck?.status).toBe("warn");
    expect(sqliteCheck?.summary).toContain("SQLite version skew");
    expect(sqliteCheck?.summary).toContain("3.53.4");
    expect(sqliteCheck?.summary).toContain("Node 24.22.3");

    const formatted = formatDoctorReport(report);
    expect(formatted).toContain("SQLite version skew");
  });

  it("passes cleanly in --strict mode when host matches CI Node 24, SQLite 3.51.0, Bun, binaries, and build artifacts", async () => {
    const rootDir = makeTempFixtureRoot({ buildServer: true, buildDesktop: true });
    const report = await runQooqiDoctor({
      rootDir,
      platform: "linux",
      arch: "x64",
      nodeVersion: "24.22.3",
      homeDir: rootDir,
      strict: true,
      env: { PATH: "/usr/bin:/bin" },
      probeNodeSqlite: async () => ({ available: true, version: "3.51.0" }),
      probeCommand: makeFakeProbeCommand({
        bun: { found: true, resolvedPath: "/usr/local/bin/bun", output: "1.4.5", exitCode: 0 },
        cloudflared: {
          found: true,
          resolvedPath: "/usr/local/bin/cloudflared",
          output: "cloudflared version 2026.10.3",
          exitCode: 0,
        },
        bwrap: {
          found: true,
          resolvedPath: "/usr/bin/bwrap",
          output: "bubblewrap 0.11.0",
          exitCode: 0,
        },
        sqlite3: {
          found: true,
          resolvedPath: "/usr/bin/sqlite3",
          output: "3.51.0 2026-01-01",
          exitCode: 0,
        },
        gh: {
          found: true,
          resolvedPath: "/usr/bin/gh",
          output: "gh version 2.65.0",
          exitCode: 0,
        },
      }),
      isExecutable: () => false,
    });

    expect(report.sqliteSkewDetected).toBe(false);
    expect(report.counts.fail).toBe(0);
    expect(report.counts.warn).toBe(0);
    expect(report.passed).toBe(true);
    expect(report.checks.find((c) => c.id === "tool-bwrap")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "tool-sandbox-exec")?.status).toBe("skip");
    expect(report.checks.find((c) => c.id === "artifacts-server")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "artifacts-desktop")?.status).toBe("ok");
  });

  it("never leaks environment secrets into probe env, JSON report, or formatted output, and has zero filesystem side effects", async () => {
    const rootDir = makeTempFixtureRoot({ buildServer: false, buildDesktop: false });
    const beforeSnapshot = fs.readdirSync(rootDir).toSorted();

    const authSecret = "qooqi-super-secret-control-plane-token-9999";
    const apiSecret = syntheticSecretToken();
    const ghSecret = syntheticGitHubPat();
    const dbDsn = "postgres://qooqi_admin:ultraSecretPass123@db.internal:5432/qooqi";

    const toxicEnv: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      QOOQI_AUTH_TOKEN: authSecret,
      QOOQI_ACCOUNT_URL: "https://account.internal.example",
      OPENAI_API_KEY: apiSecret,
      GH_TOKEN: ghSecret,
      DATABASE_URL: dbDsn,
    };

    const safeEnv = buildSafeProbeEnv(toxicEnv);
    expect(safeEnv.QOOQI_AUTH_TOKEN).toBeUndefined();
    expect(safeEnv.OPENAI_API_KEY).toBeUndefined();
    expect(safeEnv.GH_TOKEN).toBeUndefined();
    expect(safeEnv.DATABASE_URL).toBeUndefined();
    expect(safeEnv.PATH).toBe("/usr/bin:/bin");

    // Verify diagnostic redaction scrubs secrets even if a failing probe echoes one.
    expect(redactDiagnosticString(`Auth failed with ${apiSecret} and ${dbDsn}`)).not.toContain(
      apiSecret,
    );
    expect(redactDiagnosticString(`Auth failed with ${apiSecret} and ${dbDsn}`)).not.toContain(
      "ultraSecretPass123",
    );

    const report = await runQooqiDoctor({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      nodeVersion: "24.13.1",
      homeDir: rootDir,
      env: toxicEnv,
      probeNodeSqlite: async () => ({ available: true, version: "3.50.4" }),
      probeCommand: makeFakeProbeCommand({
        bun: { found: true, resolvedPath: "/usr/local/bin/bun", output: "1.4.2", exitCode: 0 },
      }),
      isExecutable: () => false,
    });

    const serialized = JSON.stringify(report);
    const formatted = formatDoctorReport(report);
    for (const secret of [
      authSecret,
      apiSecret,
      ghSecret,
      "ultraSecretPass123",
      "account.internal.example",
    ]) {
      expect(serialized).not.toContain(secret);
      expect(formatted).not.toContain(secret);
    }
    expect(report.environmentFlags.qooqiAuthTokenSet).toBe(true);
    expect(report.environmentFlags.qooqiAccountUrlSet).toBe(true);
    expect(report.checks.find((c) => c.id === "artifacts-server")?.status).toBe("warn");
    expect(report.checks.find((c) => c.id === "artifacts-desktop")?.status).toBe("warn");
    expect(report.checks.find((c) => c.id === "bun-runtime")?.status).toBe("warn");

    // Zero side effects in the inspected directory.
    const afterSnapshot = fs.readdirSync(rootDir).toSorted();
    expect(afterSnapshot).toEqual(beforeSnapshot);
  });

  it("fails when Node is below minimum pin, Bun is missing, or node:sqlite is unavailable, and flags sandbox opt-out / missing bwrap", async () => {
    const rootDir = makeTempFixtureRoot({ buildServer: false, buildDesktop: false });

    const failingReport = await runQooqiDoctor({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      nodeVersion: "22.18.0",
      homeDir: rootDir,
      env: { PATH: "/usr/bin:/bin", QOOQI_DEVICE_HELPER_NO_SANDBOX: "1" },
      probeNodeSqlite: async () => ({
        available: false,
        version: null,
        error: "ERR_UNKNOWN_BUILTIN_MODULE",
      }),
      probeCommand: makeFakeProbeCommand({}),
      isExecutable: (target) => target === "/usr/bin/sandbox-exec",
    });

    expect(failingReport.passed).toBe(false);
    expect(failingReport.counts.fail).toBe(3);
    expect(failingReport.checks.find((c) => c.id === "node-runtime")?.status).toBe("fail");
    expect(failingReport.checks.find((c) => c.id === "node-sqlite-parity")?.status).toBe("fail");
    expect(failingReport.checks.find((c) => c.id === "bun-runtime")?.status).toBe("fail");
    expect(failingReport.checks.find((c) => c.id === "tool-sandbox-exec")?.status).toBe("warn");
    expect(failingReport.environmentFlags.qooqiDeviceHelperNoSandbox).toBe(true);

    const linuxMissingBwrap = await runQooqiDoctor({
      rootDir,
      platform: "linux",
      arch: "x64",
      nodeVersion: "24.22.3",
      homeDir: rootDir,
      env: { PATH: "/usr/bin:/bin" },
      probeNodeSqlite: async () => ({ available: true, version: "3.51.0" }),
      probeCommand: makeFakeProbeCommand({
        bun: { found: true, resolvedPath: "/usr/local/bin/bun", output: "1.4.5", exitCode: 0 },
      }),
      isExecutable: () => false,
    });
    expect(linuxMissingBwrap.checks.find((c) => c.id === "tool-bwrap")?.status).toBe("warn");
  });

  it("executes cleanly as a standalone Node CLI (`node scripts/qooqi-doctor.ts --json`)", () => {
    const stdout = execFileSync(process.execPath, [DOCTOR_SCRIPT, "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 15_000,
    });
    const parsed = JSON.parse(stdout) as {
      readonly schemaVersion: number;
      readonly readOnly: boolean;
      readonly checks: readonly { readonly id: string; readonly status: string }[];
      readonly pins: { readonly miseNode: string | null; readonly ciNodeVersion: string | null };
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.readOnly).toBe(true);
    expect(parsed.pins.miseNode).toBe("24.13.1");
    expect(parsed.pins.ciNodeVersion).toBe("24.22.3");
    const ids = new Set(parsed.checks.map((c) => c.id));
    expect(ids.has("node-runtime")).toBe(true);
    expect(ids.has("node-sqlite-parity")).toBe(true);
    expect(ids.has("bun-runtime")).toBe(true);
    expect(ids.has("tool-cloudflared")).toBe(true);
    expect(ids.has("tool-sandbox-exec")).toBe(true);
    expect(ids.has("tool-bwrap")).toBe(true);
    expect(ids.has("tool-sqlite3")).toBe(true);
    expect(ids.has("tool-gh")).toBe(true);
    expect(ids.has("artifacts-server")).toBe(true);
    expect(ids.has("artifacts-desktop")).toBe(true);
  });
});

describe("qooqi doctor budget and readiness checks", () => {
  const baseOptions = (rootDir: string, env: Record<string, string | undefined> = {}) => ({
    rootDir,
    env,
    nodeVersion: "24.13.1",
    probeNodeSqlite: async () => ({ available: true, version: "3.50.4" }),
    probeCommand: makeFakeProbeCommand({}),
    isExecutable: () => false,
  });

  it("skips budget checks when the server is not built and never adds failures", async () => {
    const report = await runQooqiDoctor(baseOptions(makeTempFixtureRoot()));
    for (const id of ["budget-server-boot-imports", "budget-server-bundle-size"]) {
      expect(report.checks.find((c) => c.id === id)?.status).toBe("skip");
    }
    expect(report.checks.find((c) => c.id === "readiness-feature-gates")?.status).toBe("skip");
    expect(report.checks.find((c) => c.id === "readiness-runtime-env")?.status).toBe("skip");
  });

  it("accepts a boot graph with only ws and flags lazy-only packages imported eagerly", async () => {
    const okRoot = makeTempFixtureRoot({ buildServer: true });
    fs.writeFileSync(
      path.join(okRoot, "apps/server/dist/index.mjs"),
      'import{WebSocket as a}from"ws";import fs from"node:fs";\nimport"./chunk.mjs";\n',
      "utf8",
    );
    fs.writeFileSync(path.join(okRoot, "apps/server/dist/chunk.mjs"), 'import os from"node:os";\n');
    const ok = await runQooqiDoctor(baseOptions(okRoot));
    expect(ok.checks.find((c) => c.id === "budget-server-boot-imports")).toMatchObject({
      status: "ok",
      actual: "1",
    });
    expect(ok.checks.find((c) => c.id === "budget-server-bundle-size")?.status).toBe("ok");

    const badRoot = makeTempFixtureRoot({ buildServer: true });
    fs.writeFileSync(
      path.join(badRoot, "apps/server/dist/index.mjs"),
      'import{a}from"ws";\nimport"./chunk.mjs";\n',
      "utf8",
    );
    fs.writeFileSync(path.join(badRoot, "apps/server/dist/chunk.mjs"), 'import"jose";\n');
    const bad = await runQooqiDoctor(baseOptions(badRoot));
    const check = bad.checks.find((c) => c.id === "budget-server-boot-imports");
    expect(check?.status).toBe("warn");
    expect(check?.summary).toContain("jose");
    expect(bad.checks.filter((c) => c.category === "budget" && c.status === "fail")).toEqual([]);
  });

  it("verifies the Stable feature-gate declaration without evaluating or bypassing it", async () => {
    const root = makeTempFixtureRoot();
    fs.mkdirSync(path.join(root, "packages/shared/src"), { recursive: true });
    const gateFile = path.join(root, "packages/shared/src/betaFeatures.ts");
    fs.writeFileSync(
      gateFile,
      [
        "export const BETA_ONLY_FEATURES: readonly string[] = [A_FEATURE, B_FEATURE];",
        "export function isAvailable(feature: string, flavor: string) {",
        '  return !BETA_ONLY_FEATURES.includes(feature) || flavor !== "production";',
        "}",
      ].join("\n"),
    );
    const intact = await runQooqiDoctor(baseOptions(root));
    expect(intact.checks.find((c) => c.id === "readiness-feature-gates")).toMatchObject({
      status: "ok",
      actual: "2 gated feature(s), production refusal present",
    });

    fs.writeFileSync(gateFile, "export const BETA_ONLY_FEATURES: readonly string[] = [A];\n");
    const broken = await runQooqiDoctor(baseOptions(root));
    expect(broken.checks.find((c) => c.id === "readiness-feature-gates")?.status).toBe("warn");
  });

  it("flags weak runtime configuration without echoing any value", async () => {
    const weakToken = "short-tok";
    const report = await runQooqiDoctor(
      baseOptions(makeTempFixtureRoot(), {
        QOOQI_AUTH_TOKEN: weakToken,
        QOOQI_ACCOUNT_URL: "http://user:hunter2hunter2@account.example.com/path",
      }),
    );
    const check = report.checks.find((c) => c.id === "readiness-runtime-env");
    expect(check?.status).toBe("warn");
    const serialized = JSON.stringify(report) + formatDoctorReport(report);
    expect(serialized).not.toContain(weakToken);
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("account.example.com");
    expect(check?.actual).toContain("https://");
  });
});
