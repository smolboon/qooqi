// FILE: install-vps.test.ts
// Purpose: Validates the hardened Linux VPS systemd installer script without mutating the host.
// Layer: Repository packaging tests
// Depends on: scripts/install-vps.sh and bash.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const scriptPath = fileURLToPath(new URL("./install-vps.sh", import.meta.url));

function runInstaller(args: readonly string[], input?: string) {
  return spawnSync("bash", [scriptPath, ...args], {
    encoding: "utf8",
    ...(input !== undefined ? { input } : {}),
  });
}

describe("scripts/install-vps.sh", () => {
  it("passes bash syntax validation (bash -n)", () => {
    const result = spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("prints usage and exits cleanly on --help", () => {
    const result = runInstaller(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--dry-run");
    expect(result.stdout).toContain("--uninstall");
    expect(result.stdout).toContain("--status");
    expect(result.stdout).toContain("--claim-token-stdin");
  });

  it("renders a hardened systemd unit and private permissions in --dry-run", () => {
    const result = runInstaller(["--dry-run"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");

    const output = result.stdout;
    expect(output).toContain("user/group:   qooqi:qooqi");
    expect(output).toContain("home dir:     /var/lib/qooqi (mode 0700)");
    expect(output).toContain("env file:     /etc/qooqi/env (mode 0600, owner root:root)");
    expect(output).toContain("QOOQI_HOST=127.0.0.1");
    expect(output).toContain("QOOQI_PORT=3773");
    expect(output).toContain("QOOQI_HOME=/var/lib/qooqi");
    expect(output).toContain("QOOQI_NO_BROWSER=true");
    expect(output).toContain("QOOQI_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=false");

    // Required systemd sandboxing and lifecycle directives
    expect(output).toContain("User=qooqi");
    expect(output).toContain("Group=qooqi");
    expect(output).toContain("EnvironmentFile=/etc/qooqi/env");
    expect(output).toContain("NoNewPrivileges=yes");
    expect(output).toContain("ProtectSystem=strict");
    expect(output).toContain("ProtectHome=yes");
    expect(output).toContain("PrivateTmp=yes");
    expect(output).toContain("ReadWritePaths=/var/lib/qooqi");
    expect(output).toContain("Restart=on-failure");
    expect(output).toContain("RestartSec=5");
    expect(output).toContain("UMask=0077");
  });

  it("reads the auth token strictly from stdin and never echoes it in --dry-run output", () => {
    const secretToken = "super-secret-claim-token-9f8e7d6c5b4a";
    const result = runInstaller(["--dry-run", "--claim-token-stdin"], `${secretToken}\n`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("auth token:   provided via stdin (redacted)");
    expect(result.stdout).toContain("QOOQI_AUTH_TOKEN=<redacted: received via stdin>");
    expect(result.stdout).not.toContain(secretToken);
    expect(result.stderr).not.toContain(secretToken);
  });

  it("rejects auth/claim tokens passed as CLI arguments without echoing the secret", () => {
    const secretToken = "leaked-argv-secret-123456";
    for (const args of [
      ["--dry-run", "--auth-token", secretToken],
      ["--dry-run", `--auth-token=${secretToken}`],
      ["--dry-run", "--claim-token", secretToken],
      ["--dry-run", `--claim-token=${secretToken}`],
      ["--dry-run", "--token", secretToken],
    ]) {
      const result = runInstaller(args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("--claim-token-stdin");
      expect(result.stdout).not.toContain(secretToken);
      expect(result.stderr).not.toContain(secretToken);
    }
  });

  it("rejects empty or multi-line stdin tokens to prevent env-file injection", () => {
    const empty = runInstaller(["--dry-run", "--claim-token-stdin"], "\n");
    expect(empty.status).toBe(2);
    expect(empty.stderr).toContain("must not be empty");

    const injected = runInstaller(
      ["--dry-run", "--claim-token-stdin"],
      "first-line-token\nLD_PRELOAD=/tmp/evil.so\n",
    );
    expect(injected.status).toBe(2);
    expect(injected.stderr).toContain("must be a single line");
    expect(injected.stderr).not.toContain("first-line-token");
    expect(injected.stderr).not.toContain("LD_PRELOAD");
  });

  it("propagates custom --home-dir, --port, --version, --remote-connections, and --public-url", () => {
    const secretToken = "proxy-auth-secret-abcdef";
    const result = runInstaller(
      [
        "--dry-run",
        "--home-dir",
        "/srv/qooqi-data",
        "--port",
        "4773",
        "--version",
        "2.1.0",
        "--remote-connections",
        "--public-url",
        "https://qooqi.example.com",
        "--claim-token-stdin",
      ],
      `${secretToken}\n`,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("package:      @qooqi/cli@2.1.0");
    expect(result.stdout).toContain("home dir:     /srv/qooqi-data (mode 0700)");
    expect(result.stdout).toContain("QOOQI_HOME=/srv/qooqi-data");
    expect(result.stdout).toContain("QOOQI_PORT=4773");
    expect(result.stdout).toContain("QOOQI_REMOTE_CONNECTIONS=1");
    expect(result.stdout).toContain("QOOQI_PUBLIC_URL=https://qooqi.example.com");
    expect(result.stdout).toContain("WorkingDirectory=/srv/qooqi-data");
    expect(result.stdout).toContain("ReadWritePaths=/srv/qooqi-data");
    expect(result.stdout).not.toContain(secretToken);
  });

  it("enforces Qooqi's remote exposure policy for non-loopback hosts", () => {
    const unauthenticated = runInstaller(["--dry-run", "--host", "0.0.0.0"]);
    expect(unauthenticated.status).toBe(2);
    expect(unauthenticated.stderr).toContain("--claim-token-stdin");

    const plaintext = runInstaller(
      ["--dry-run", "--host", "0.0.0.0", "--claim-token-stdin"],
      "remote-secret\n",
    );
    expect(plaintext.status).toBe(2);
    expect(plaintext.stderr).toContain("--public-url");

    const withHttps = runInstaller(
      [
        "--dry-run",
        "--host",
        "0.0.0.0",
        "--public-url",
        "https://qooqi.example.com",
        "--claim-token-stdin",
      ],
      "remote-secret\n",
    );
    expect(withHttps.status).toBe(0);
    expect(withHttps.stdout).toContain("QOOQI_HOST=0.0.0.0");
    expect(withHttps.stdout).not.toContain("remote-secret");
  });

  it("validates --port, --version, --home-dir, and --public-url strictly", () => {
    for (const args of [
      ["--dry-run", "--port", "0"],
      ["--dry-run", "--port", "70000"],
      ["--dry-run", "--port", "abc"],
      ["--dry-run", "--version", "2.1.0;id"],
      ["--dry-run", "--home-dir", "relative/path"],
      ["--dry-run", "--home-dir", "/"],
      ["--dry-run", "--public-url", "http://insecure.example.com"],
      ["--dry-run", "--public-url", "https://qooqi.example.com/path"],
      ["--dry-run", "--service-user", "Bad User"],
    ]) {
      const result = runInstaller(args);
      expect(result.status).toBe(2);
    }
  });

  it("supports --uninstall and --status in --dry-run mode", () => {
    const uninstall = runInstaller(["--uninstall", "--dry-run"]);
    expect(uninstall.status).toBe(0);
    expect(uninstall.stdout).toContain("action:       uninstall");
    expect(uninstall.stdout).toContain("preserving /var/lib/qooqi and /etc/qooqi/env");

    const uninstallPurge = runInstaller(["--uninstall", "--purge", "--dry-run"]);
    expect(uninstallPurge.status).toBe(0);
    expect(uninstallPurge.stdout).toContain("purge data:   yes (/var/lib/qooqi, /etc/qooqi/env)");

    const invalidPurge = runInstaller(["--purge", "--dry-run"]);
    expect(invalidPurge.status).toBe(2);

    const status = runInstaller(["--status", "--dry-run", "--port", "4001"]);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("health check: http://127.0.0.1:4001/health");
  });

  it("enforces private 0600 env file and 0700 data directory permissions in script source", () => {
    const source = readFileSync(scriptPath, "utf8");
    expect(source).toContain("umask 077");
    expect(source).toContain("chmod 0600");
    expect(source).toContain("install -d -m 0700");
    expect(source).toContain("useradd");
    expect(source).toContain("--system");
  });
});
