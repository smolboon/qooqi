import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildProviderBwrapArgs,
  buildProviderSeatbeltProfile,
  DEFAULT_DENIED_CREDENTIAL_SUBPATHS,
  DEFAULT_PROTECTED_WORKSPACE_SUBPATHS,
  detectProviderConfinementSupport,
  QOOQI_PROVIDER_CONFINEMENT_ENV,
  resolveProviderConfinementPolicy,
  SEATBELT_EXECUTABLE_PATH,
  wrapProviderCommandWithConfinement,
  type ConfinementPathKind,
} from "./providerProcessConfinement.ts";

const execFileAsync = promisify(execFile);

const tempRoots: string[] = [];

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return await realpath(dir);
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("providerProcessConfinement", () => {
  describe("resolveProviderConfinementPolicy", () => {
    it("defaults to disabled and parses explicit enable/auto/disable values", () => {
      expect(resolveProviderConfinementPolicy({})).toBe("disabled");
      expect(resolveProviderConfinementPolicy({ [QOOQI_PROVIDER_CONFINEMENT_ENV]: "" })).toBe(
        "disabled",
      );
      expect(resolveProviderConfinementPolicy({ [QOOQI_PROVIDER_CONFINEMENT_ENV]: "0" })).toBe(
        "disabled",
      );
      expect(resolveProviderConfinementPolicy({ [QOOQI_PROVIDER_CONFINEMENT_ENV]: "false" })).toBe(
        "disabled",
      );
      expect(resolveProviderConfinementPolicy({ [QOOQI_PROVIDER_CONFINEMENT_ENV]: "auto" })).toBe(
        "auto",
      );
      expect(resolveProviderConfinementPolicy({ [QOOQI_PROVIDER_CONFINEMENT_ENV]: "1" })).toBe(
        "enabled",
      );
      expect(resolveProviderConfinementPolicy({ [QOOQI_PROVIDER_CONFINEMENT_ENV]: "true" })).toBe(
        "enabled",
      );
      expect(
        resolveProviderConfinementPolicy({ [QOOQI_PROVIDER_CONFINEMENT_ENV]: "ENABLED" }),
      ).toBe("enabled");
      expect(
        resolveProviderConfinementPolicy({ [QOOQI_PROVIDER_CONFINEMENT_ENV]: "invalid" }),
      ).toBe("disabled");
    });
  });

  describe("detectProviderConfinementSupport", () => {
    it("detects Seatbelt on macOS when /usr/bin/sandbox-exec is executable", async () => {
      const supported = await detectProviderConfinementSupport({
        platform: "darwin",
        checkExecutable: async (candidate) => candidate === SEATBELT_EXECUTABLE_PATH,
      });
      expect(supported).toEqual({
        supported: true,
        backend: "seatbelt",
        executablePath: SEATBELT_EXECUTABLE_PATH,
      });

      const missing = await detectProviderConfinementSupport({
        platform: "darwin",
        checkExecutable: async () => false,
      });
      expect(missing.supported).toBe(false);
      expect(missing.backend).toBe("none");
      expect(missing.executablePath).toBeNull();
    });

    it("detects bwrap on Linux via PATH and degrades cleanly when missing", async () => {
      const supported = await detectProviderConfinementSupport({
        platform: "linux",
        env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        checkExecutable: async (candidate) => candidate === "/usr/bin/bwrap",
      });
      expect(supported).toEqual({
        supported: true,
        backend: "bwrap",
        executablePath: "/usr/bin/bwrap",
      });

      const missing = await detectProviderConfinementSupport({
        platform: "linux",
        env: { PATH: "/usr/bin:/bin" },
        checkExecutable: async () => false,
      });
      expect(missing.supported).toBe(false);
      expect(missing.backend).toBe("none");
      expect(missing.reason).toContain("bwrap");
    });

    it("reports unsupported cleanly on Windows without throwing", async () => {
      const support = await detectProviderConfinementSupport({
        platform: "win32",
        checkExecutable: async () => true,
      });
      expect(support.supported).toBe(false);
      expect(support.backend).toBe("none");
      expect(support.executablePath).toBeNull();
      expect(support.reason).toContain("win32");
    });
  });

  describe("buildProviderSeatbeltProfile", () => {
    it("allows workspace and explicit write dirs while denying protected workspace subpaths last", () => {
      const profile = buildProviderSeatbeltProfile({
        workspacePath: "/Users/alice/repo",
        homeDir: "/Users/alice",
        allowedWritePaths: ["/Users/alice/.qooqi/userdata/provider-homes/cursor/instance-1"],
        tempDirs: ["/private/tmp"],
      });

      expect(profile).toContain("(version 1)");
      expect(profile).toContain("(deny default)");
      expect(profile).toContain('(subpath "/Users/alice/repo")');
      expect(profile).toContain(
        '(subpath "/Users/alice/.qooqi/userdata/provider-homes/cursor/instance-1")',
      );
      expect(profile).toContain('(subpath "/private/tmp")');

      for (const subpath of DEFAULT_PROTECTED_WORKSPACE_SUBPATHS) {
        expect(profile).toContain(`(subpath "/Users/alice/repo/${subpath}")`);
      }
      for (const credentialSubpath of DEFAULT_DENIED_CREDENTIAL_SUBPATHS) {
        expect(profile).toContain(`(subpath "/Users/alice/${credentialSubpath}")`);
      }

      // Last-match-wins: protected workspace deny block must appear AFTER workspace write allow.
      const allowWriteIdx = profile.indexOf("(allow file-write*");
      const denyProtectedIdx = profile.indexOf("(deny file-write*");
      expect(allowWriteIdx).toBeGreaterThan(-1);
      expect(denyProtectedIdx).toBeGreaterThan(allowWriteIdx);
    });

    it("supports explicit allowedReadPaths carve-outs and ignores path-traversal subpaths", () => {
      const profile = buildProviderSeatbeltProfile({
        workspacePath: "/Users/alice/repo",
        homeDir: "/Users/alice",
        protectedWorkspaceSubpaths: [".git/hooks", "../escape", ".", ".custom-lock"],
        allowedReadPaths: ["/Users/alice/.config/gh"],
        allowNetwork: false,
      });

      expect(profile).toContain('(subpath "/Users/alice/repo/.git/hooks")');
      expect(profile).toContain('(subpath "/Users/alice/repo/.custom-lock")');
      expect(profile).not.toContain("/Users/alice/escape");
      expect(profile).toContain("(deny network-bind network-outbound (remote ip))");

      const denyReadIdx = profile.indexOf("(deny file-read-data file-read-xattr");
      const reallowReadIdx = profile.indexOf("(allow file-read-data file-read-xattr");
      expect(denyReadIdx).toBeGreaterThan(-1);
      expect(reallowReadIdx).toBeGreaterThan(denyReadIdx);
      expect(profile.slice(reallowReadIdx)).toContain('(subpath "/Users/alice/.config/gh")');
    });

    it("rejects control characters and escapes quotes/backslashes safely", () => {
      const profile = buildProviderSeatbeltProfile({
        workspacePath: '/Users/alice/repo "quoted"\\dir',
        homeDir: "/Users/alice",
        tempDirs: ["/private/tmp"],
      });
      expect(profile).toContain('(subpath "/Users/alice/repo \\"quoted\\"\\\\dir")');

      expect(() =>
        buildProviderSeatbeltProfile({
          workspacePath: "/Users/alice/repo\n(allow default)",
        }),
      ).toThrow(/absolute POSIX workspacePath/);
    });
  });

  describe("buildProviderBwrapArgs", () => {
    it("binds system ro, workspace rw, overlays existing protected dot-folders ro, and masks credentials", async () => {
      const present = new Map<string, ConfinementPathKind>([
        ["/usr", "dir"],
        ["/bin", "dir"],
        ["/lib", "dir"],
        ["/etc", "dir"],
        ["/home/alice", "dir"],
        ["/home/alice/.ssh", "dir"],
        ["/home/alice/.aws", "dir"],
        ["/home/alice/.npmrc", "file"],
        ["/home/alice/.config/gh", "dir"],
        ["/home/alice/repo", "dir"],
        ["/home/alice/repo/.git/hooks", "dir"],
        ["/home/alice/repo/.git/config", "file"],
        ["/home/alice/repo/.vscode", "dir"],
        ["/home/alice/.cache/provider", "dir"],
      ]);

      const args = await buildProviderBwrapArgs({
        command: "/usr/bin/node",
        args: ["cli.mjs", "--flag"],
        workspacePath: "/home/alice/repo",
        homeDir: "/home/alice",
        allowedWritePaths: ["/home/alice/.cache/provider", "/home/alice/.missing-dir"],
        allowedReadPaths: ["/home/alice/.config/gh"],
        inspectPath: async (target) => present.get(target) ?? null,
      });

      expect(args).toContain("--die-with-parent");
      expect(args).toContain("--new-session");
      expect(args).toContain("--unshare-ipc");
      expect(args).toContain("--tmpfs");
      expect(args.slice(-4)).toEqual(["--", "/usr/bin/node", "cli.mjs", "--flag"]);

      const joined = args.join(" ");
      expect(joined).toContain("--ro-bind /usr /usr");
      expect(joined).toContain("--ro-bind /home/alice /home/alice");
      expect(joined).toContain("--tmpfs /home/alice/.ssh");
      expect(joined).toContain("--tmpfs /home/alice/.aws");
      expect(joined).toContain("--ro-bind /dev/null /home/alice/.npmrc");
      // Explicitly allowed credential dir is NOT masked with tmpfs.
      expect(joined).not.toContain("--tmpfs /home/alice/.config/gh");
      expect(joined).toContain("--bind /home/alice/repo /home/alice/repo");
      expect(joined).toContain("--bind /home/alice/.cache/provider /home/alice/.cache/provider");
      // Missing paths are omitted cleanly.
      expect(joined).not.toContain(".missing-dir");
      expect(joined).not.toContain(".qooqi");

      // Protected workspace overlays must come AFTER the workspace rw --bind.
      const workspaceBindIdx = joined.indexOf("--bind /home/alice/repo /home/alice/repo");
      const hooksRoIdx = joined.indexOf(
        "--ro-bind /home/alice/repo/.git/hooks /home/alice/repo/.git/hooks",
      );
      const gitConfigRoIdx = joined.indexOf(
        "--ro-bind /home/alice/repo/.git/config /home/alice/repo/.git/config",
      );
      const vscodeRoIdx = joined.indexOf(
        "--ro-bind /home/alice/repo/.vscode /home/alice/repo/.vscode",
      );
      expect(workspaceBindIdx).toBeGreaterThan(-1);
      expect(hooksRoIdx).toBeGreaterThan(workspaceBindIdx);
      expect(gitConfigRoIdx).toBeGreaterThan(workspaceBindIdx);
      expect(vscodeRoIdx).toBeGreaterThan(workspaceBindIdx);
    });
  });

  describe("wrapProviderCommandWithConfinement", () => {
    it("falls back cleanly without breaking command on Windows or disabled policy", async () => {
      const winResult = await wrapProviderCommandWithConfinement({
        command: "cursor-agent",
        args: ["acp"],
        workspacePath: "C:\\repo",
        platform: "win32",
      });
      expect(winResult.confined).toBe(false);
      expect(winResult.backend).toBe("none");
      expect(winResult.command).toBe("cursor-agent");
      expect(winResult.args).toEqual(["acp"]);
      await expect(winResult.cleanup()).resolves.toBeUndefined();

      const disabled = await wrapProviderCommandWithConfinement({
        command: "cursor-agent",
        args: ["acp"],
        workspacePath: "/tmp/repo",
        policy: "disabled",
      });
      expect(disabled.confined).toBe(false);
      expect(disabled.backend).toBe("none");
    });

    it("wraps Linux commands with bwrap when bwrap support is reported", async () => {
      const wrapped = await wrapProviderCommandWithConfinement({
        command: "/usr/bin/my-agent",
        args: ["--stdio"],
        workspacePath: "/workspace/app",
        homeDir: "/home/dev",
        platform: "linux",
        supportOverride: {
          supported: true,
          backend: "bwrap",
          executablePath: "/usr/bin/bwrap",
        },
        resolvePath: async (p) => p,
        inspectPath: async (p) =>
          p === "/usr" || p === "/workspace/app" || p === "/workspace/app/.git/hooks"
            ? "dir"
            : null,
      });

      expect(wrapped.confined).toBe(true);
      expect(wrapped.backend).toBe("bwrap");
      expect(wrapped.command).toBe("/usr/bin/bwrap");
      expect(wrapped.args.slice(-3)).toEqual(["--", "/usr/bin/my-agent", "--stdio"]);
      await wrapped.cleanup();
    });

    it("enforces Seatbelt workspace write isolation, dot-folder protection, and credential read denial on macOS", async () => {
      const support = await detectProviderConfinementSupport();
      if (process.platform !== "darwin" || !support.supported) {
        return;
      }

      // Guard against nested sandboxes where macOS disallows sandbox-exec inside another Seatbelt sandbox.
      const nestedProbe = await execFileAsync(SEATBELT_EXECUTABLE_PATH, [
        "-p",
        "(version 1)(allow default)",
        "/bin/echo",
        "ok",
      ]).then(
        () => true,
        () => false,
      );
      if (!nestedProbe) {
        return;
      }

      const root = await makeTempRoot("qooqi-confinement-smoke-");
      const workspace = path.join(root, "workspace");
      const outside = path.join(root, "outside");
      const stateDir = path.join(root, "provider-state");
      const scratchTmp = path.join(root, "scratch-tmp");
      const fakeHome = path.join(root, "fake-home");
      const sshDir = path.join(fakeHome, ".ssh");
      const allowedCredDir = path.join(fakeHome, ".config", "gh");

      await mkdir(path.join(workspace, ".git", "hooks"), { recursive: true });
      await mkdir(path.join(workspace, ".vscode"), { recursive: true });
      await mkdir(outside, { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await mkdir(scratchTmp, { recursive: true });
      await mkdir(sshDir, { recursive: true });
      await mkdir(allowedCredDir, { recursive: true });
      await writeFile(path.join(workspace, ".git", "config"), "[core]\n", "utf8");
      await writeFile(path.join(sshDir, "id_ed25519"), "TOP_SECRET_SSH_KEY", "utf8");
      await writeFile(path.join(allowedCredDir, "hosts.yml"), "ALLOWED_GH_CONFIG", "utf8");

      const runConfinedShell = async (script: string) => {
        const wrapped = await wrapProviderCommandWithConfinement({
          command: "/bin/sh",
          args: ["-c", script],
          workspacePath: workspace,
          homeDir: fakeHome,
          allowedWritePaths: [stateDir],
          tempDirs: [scratchTmp],
          allowedReadPaths: [allowedCredDir],
          profileTempParentDir: root,
        });
        expect(wrapped.confined).toBe(true);
        expect(wrapped.backend).toBe("seatbelt");
        expect(wrapped.profilePath).toBeDefined();

        try {
          const result = await execFileAsync(wrapped.command, [...wrapped.args], {
            cwd: workspace,
            env: { PATH: "/usr/bin:/bin", HOME: fakeHome, TMPDIR: scratchTmp },
          });
          return { ok: true as const, stdout: result.stdout, profilePath: wrapped.profilePath! };
        } catch (error) {
          return { ok: false as const, error, profilePath: wrapped.profilePath! };
        } finally {
          await wrapped.cleanup();
        }
      };

      // 1. Workspace write succeeds.
      const workspaceWrite = await runConfinedShell(
        `echo "allowed" > "${path.join(workspace, "ok.txt")}"`,
      );
      expect(workspaceWrite.ok).toBe(true);
      expect((await readFile(path.join(workspace, "ok.txt"), "utf8")).trim()).toBe("allowed");
      // Cleanup deleted the temporary Seatbelt profile file.
      await expect(access(workspaceWrite.profilePath)).rejects.toThrow();

      // 2. Explicit allowed state dir write succeeds.
      const stateWrite = await runConfinedShell(
        `echo "state" > "${path.join(stateDir, "cache.json")}"`,
      );
      expect(stateWrite.ok).toBe(true);

      // 3. Write outside workspace is denied.
      const outsideWrite = await runConfinedShell(
        `echo "escape" > "${path.join(outside, "evil.txt")}"`,
      );
      expect(outsideWrite.ok).toBe(false);
      await expect(access(path.join(outside, "evil.txt"))).rejects.toThrow();

      // 4. Write to protected .git/hooks and .git/config is denied.
      const hooksWrite = await runConfinedShell(
        `echo "#!/bin/sh" > "${path.join(workspace, ".git", "hooks", "pre-commit")}"`,
      );
      expect(hooksWrite.ok).toBe(false);
      await expect(access(path.join(workspace, ".git", "hooks", "pre-commit"))).rejects.toThrow();

      const gitConfigWrite = await runConfinedShell(
        `echo "evil" >> "${path.join(workspace, ".git", "config")}"`,
      );
      expect(gitConfigWrite.ok).toBe(false);
      expect(await readFile(path.join(workspace, ".git", "config"), "utf8")).toBe("[core]\n");

      // 5. Reading unrelated host credentials (~/.ssh) is denied.
      const sshRead = await runConfinedShell(`cat "${path.join(sshDir, "id_ed25519")}"`);
      expect(sshRead.ok).toBe(false);

      // 6. Explicitly allowed read carve-out succeeds.
      const ghRead = await runConfinedShell(`cat "${path.join(allowedCredDir, "hosts.yml")}"`);
      expect(ghRead.ok).toBe(true);
      if (ghRead.ok) {
        expect(ghRead.stdout.trim()).toBe("ALLOWED_GH_CONFIG");
      }
    });
  });
});
