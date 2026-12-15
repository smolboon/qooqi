import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { verifyDocLinks } from "./check-doc-links.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UMBREL_DIR = resolve(REPO_ROOT, "deploy/umbrel");
const UMBREL_APP_PATH = resolve(UMBREL_DIR, "umbrel-app.yml");
const UMBREL_COMPOSE_PATH = resolve(UMBREL_DIR, "docker-compose.yml");
const UMBREL_EXPORTS_PATH = resolve(UMBREL_DIR, "exports.sh");
const UMBREL_README_PATH = resolve(UMBREL_DIR, "README.md");

interface UmbrelComposeService {
  readonly image?: unknown;
  readonly user?: unknown;
  readonly restart?: unknown;
  readonly privileged?: unknown;
  readonly network_mode?: unknown;
  readonly read_only?: unknown;
  readonly ports?: unknown;
  readonly security_opt?: unknown;
  readonly cap_drop?: unknown;
  readonly cap_add?: unknown;
  readonly volumes?: unknown;
  readonly tmpfs?: unknown;
  readonly environment?: unknown;
  readonly healthcheck?: {
    readonly test?: unknown;
    readonly interval?: unknown;
    readonly timeout?: unknown;
    readonly retries?: unknown;
  };
}

function readServerPackageVersion(): string {
  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "apps/server/package.json"), "utf8")) as {
    readonly version?: string;
  };
  if (!pkg.version) {
    throw new Error("apps/server/package.json is missing version.");
  }
  return pkg.version;
}

function normalizeEnvMap(raw: unknown): Record<string, string> {
  if (Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const idx = item.indexOf("=");
      if (idx > 0) {
        out[item.slice(0, idx)] = item.slice(idx + 1);
      }
    }
    return out;
  }
  if (typeof raw === "object" && raw !== null) {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      out[key] = String(value ?? "");
    }
    return out;
  }
  return {};
}

// Secret patterns constructed dynamically without literal synthetic tokens.
const HARDCODED_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  new RegExp(`\\b${["gh", "[pousr]_"].join("")}[A-Za-z0-9]{16,}\\b`),
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/,
  new RegExp(`\\b${["xox", "[baprs]-"].join("")}[0-9A-Za-z-]{10,}\\b`),
  new RegExp(`\\b${["xa", "pp-"].join("")}[0-9A-Za-z-]{10,}\\b`),
  new RegExp(`\\b${["s", "k-"].join("")}(?:proj-|ant-|live_|test_)?[A-Za-z0-9_-]{12,}\\b`),
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];

describe("Umbrel 1-click app packaging (deploy/umbrel)", () => {
  it("contains all required Umbrel packaging files", () => {
    expect(existsSync(UMBREL_APP_PATH)).toBe(true);
    expect(existsSync(UMBREL_COMPOSE_PATH)).toBe(true);
    expect(existsSync(UMBREL_EXPORTS_PATH)).toBe(true);
    expect(existsSync(UMBREL_README_PATH)).toBe(true);
  });

  it("validates umbrel-app.yml syntax, required v1 schema fields, and MIT metadata", () => {
    const raw = readFileSync(UMBREL_APP_PATH, "utf8");
    const parsed = parseYaml(raw, { uniqueKeys: true, logLevel: "error" }) as Record<
      string,
      unknown
    >;

    expect(parsed).toBeTypeOf("object");
    expect(parsed).not.toBeNull();
    expect(parsed.manifestVersion).toBe(1);
    expect(parsed.id).toBe("qooqi");
    expect(parsed.name).toBe("Qooqi");
    expect(parsed.version).toBe(readServerPackageVersion());
    expect(typeof parsed.category).toBe("string");
    expect(String(parsed.category).trim().length).toBeGreaterThan(0);
    expect(typeof parsed.tagline).toBe("string");
    expect(String(parsed.tagline).trim().length).toBeGreaterThan(0);
    expect(typeof parsed.description).toBe("string");
    expect(String(parsed.description).trim().length).toBeGreaterThan(40);
    expect(parsed.developer).toBe("Qooqi");
    expect(parsed.website).toBe("https://qooqi.si");
    expect(parsed.repo).toBe("https://github.com/smolboon/qooqi");
    expect(parsed.support).toBe("https://github.com/smolboon/qooqi/issues");
    expect(parsed.license).toBe("MIT");
    expect(parsed.port).toBe(3773);
    expect(Array.isArray(parsed.dependencies)).toBe(true);
    expect(parsed.path).toBe("");
    // Zero hardcoded credentials in manifest defaults.
    expect(parsed.defaultUsername).toBe("");
    expect(parsed.defaultPassword).toBe("");
    expect(parsed.deterministicPassword).toBe(false);
  });

  it("validates docker-compose.yml image, app_proxy, non-root security, volumes, env defaults, and healthcheck", () => {
    const raw = readFileSync(UMBREL_COMPOSE_PATH, "utf8");
    const parsed = parseYaml(raw, { uniqueKeys: true, logLevel: "error" }) as {
      readonly version?: unknown;
      readonly services?: Record<string, UmbrelComposeService>;
    };

    expect(parsed.version).toBe("3.7");
    expect(parsed.services).toBeDefined();
    const services = parsed.services!;

    // app_proxy routing matches Qooqi server service and port.
    expect(services.app_proxy).toBeDefined();
    const proxyEnv = normalizeEnvMap(services.app_proxy?.environment);
    expect(proxyEnv.APP_HOST).toBe("qooqi_server_1");
    expect(proxyEnv.APP_PORT).toBe("3773");

    // Server container uses Qooqi's official pinned release image (never floating :latest).
    const server = services.server;
    expect(server).toBeDefined();
    const expectedTag = `v${readServerPackageVersion()}`;
    expect(server?.image).toBe(`ghcr.io/smolboon/qooqi-server:${expectedTag}`);

    // Non-root user matching Dockerfile UID/GID 10001 and strict container hardening.
    expect(server?.user).toBe("10001:10001");
    expect(server?.read_only).toBe(true);
    expect(server?.privileged).not.toBe(true);
    expect(server?.network_mode).not.toBe("host");
    expect(server?.ports).toBeUndefined();
    expect(server?.cap_add).toBeUndefined();
    expect(Array.isArray(server?.cap_drop)).toBe(true);
    expect(server?.cap_drop).toContain("ALL");
    expect(Array.isArray(server?.security_opt)).toBe(true);
    expect(server?.security_opt).toContain("no-new-privileges:true");

    // Volumes & tmpfs invariants.
    expect(Array.isArray(server?.volumes)).toBe(true);
    const volumes = (server?.volumes as readonly string[]) ?? [];
    expect(volumes).toContain("${APP_DATA_DIR}/data:/data");
    expect(volumes).toContain("${APP_DATA_DIR}/home:/home/qooqi");
    for (const mount of volumes) {
      expect(mount).not.toContain("/var/run/docker.sock");
      expect(mount).not.toMatch(/^\/(?:etc|root|proc|sys)?:/);
    }

    expect(Array.isArray(server?.tmpfs)).toBe(true);
    const tmpfs = (server?.tmpfs as readonly string[]) ?? [];
    expect(
      tmpfs.some(
        (entry) => entry.startsWith("/tmp:") && entry.includes("nosuid") && entry.includes("nodev"),
      ),
    ).toBe(true);

    // Safe environment defaults & zero hardcoded auth tokens.
    const env = normalizeEnvMap(server?.environment);
    expect(env.QOOQI_HOME).toBe("/data");
    expect(env.QOOQI_PORT).toBe("3773");
    expect(env.QOOQI_NO_BROWSER).toBe("true");
    expect(env.QOOQI_AUTO_BOOTSTRAP_PROJECT_FROM_CWD).toBe("false");
    expect(env.QOOQI_ALLOW_INSECURE_REMOTE).toBe("${APP_QOOQI_ALLOW_INSECURE_REMOTE:-false}");
    expect(env.QOOQI_REMOTE_CONNECTIONS).toBe("${APP_QOOQI_REMOTE_CONNECTIONS:-0}");
    expect(env.QOOQI_CLOUDFLARED_PATH).toBe("/usr/local/bin/cloudflared");
    expect(env.QOOQI_AUTH_TOKEN).toMatch(/^\$\{.*APP_PASSWORD.*\}$/);

    // Healthcheck probes /health on loopback port 3773.
    expect(server?.healthcheck).toBeDefined();
    const healthTest = Array.isArray(server?.healthcheck?.test)
      ? server.healthcheck.test.join(" ")
      : String(server?.healthcheck?.test ?? "");
    expect(healthTest).toContain("http://127.0.0.1:3773/health");
  });

  it("validates exports.sh syntax, service-discovery variables, and safety", () => {
    const raw = readFileSync(UMBREL_EXPORTS_PATH, "utf8");
    const nonCommentLines = raw
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(raw).toContain("MIT License");
    expect(raw).toContain('export APP_QOOQI_PORT="${APP_QOOQI_PORT:-3773}"');
    expect(raw).toContain('export APP_QOOQI_HOST="${APP_QOOQI_HOST:-qooqi_server_1}"');
    expect(raw).toContain("/health");
    expect(nonCommentLines).not.toMatch(/\b(?:eval|curl|wget)\b/);
    expect(nonCommentLines).not.toMatch(/PASSWORD|SECRET|TOKEN/i);

    if (process.platform !== "win32") {
      execFileSync("/bin/sh", ["-n", UMBREL_EXPORTS_PATH], { encoding: "utf8", timeout: 5_000 });
    }
  });

  it("contains zero hardcoded secrets across all Umbrel packaging files and passes doc-link verification", () => {
    const files = [UMBREL_APP_PATH, UMBREL_COMPOSE_PATH, UMBREL_EXPORTS_PATH, UMBREL_README_PATH];
    for (const filePath of files) {
      const content = readFileSync(filePath, "utf8");
      for (const pattern of HARDCODED_SECRET_PATTERNS) {
        expect(pattern.test(content), `Unexpected secret match in ${filePath}`).toBe(false);
      }
      expect(content).toContain("MIT");
    }

    const docCheck = verifyDocLinks({
      rootDir: REPO_ROOT,
      markdownFiles: ["deploy/umbrel/README.md"],
    });
    expect(docCheck.scannedFiles).toBe(1);
    expect(docCheck.checkedLinks).toBeGreaterThanOrEqual(6);
    expect(docCheck.brokenLinks).toEqual([]);
    expect(docCheck.passed).toBe(true);
  });
});
