import { afterEach, describe, expect, it, vi } from "vitest";

import {
  QOOQI_PROVIDER_CONFINEMENT_ENV,
  SEATBELT_EXECUTABLE_PATH,
} from "../../platform/providerProcessConfinement.ts";
import { prepareConfinedAcpSpawn, shouldConfineProviderDriver } from "./AcpProcessConfinement.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("AcpProcessConfinement", () => {
  it("never double-sandboxes Claude or Codex drivers", async () => {
    expect(shouldConfineProviderDriver("claude")).toBe(false);
    expect(shouldConfineProviderDriver("claudeAgent")).toBe(false);
    expect(shouldConfineProviderDriver("codex")).toBe(false);
    expect(shouldConfineProviderDriver("cursor")).toBe(true);
    expect(shouldConfineProviderDriver("grok")).toBe(true);
    expect(shouldConfineProviderDriver("opencode")).toBe(true);

    for (const driver of ["claude", "claudeAgent", "codex"]) {
      const prepared = await prepareConfinedAcpSpawn({
        driver,
        command: "/usr/bin/agent",
        args: ["--acp"],
        workspacePath: "/Users/dev/repo",
        workspaceConfined: true,
        platform: "darwin",
        supportOverride: {
          supported: true,
          backend: "seatbelt",
          executablePath: SEATBELT_EXECUTABLE_PATH,
        },
      });
      expect(prepared.confined).toBe(false);
      expect(prepared.backend).toBe("none");
      expect(prepared.reason).toContain("double-sandboxing");
      await prepared.cleanup();
    }
  });

  it("stays opt-in by default and activates via QOOQI_PROVIDER_CONFINEMENT or workspaceConfined", async () => {
    const defaultLaunch = await prepareConfinedAcpSpawn({
      driver: "cursor",
      command: "/usr/bin/cursor-agent",
      args: ["acp"],
      workspacePath: "/Users/dev/repo",
      hostEnv: {},
      platform: "linux",
      supportOverride: {
        supported: true,
        backend: "bwrap",
        executablePath: "/usr/bin/bwrap",
      },
    });
    expect(defaultLaunch.confined).toBe(false);

    const envEnabled = await prepareConfinedAcpSpawn({
      driver: "cursor",
      command: "/usr/bin/cursor-agent",
      args: ["acp"],
      workspacePath: "/home/dev/repo",
      homeDir: "/home/dev",
      hostEnv: { [QOOQI_PROVIDER_CONFINEMENT_ENV]: "1" },
      env: {
        HOME: "/home/dev/.qooqi/userdata/provider-homes/cursor/instance-1",
        XDG_CACHE_HOME: "/home/dev/.qooqi/userdata/provider-homes/cursor/instance-1/.cache",
        CURSOR_CONFIG_DIR: "/home/dev/.qooqi/userdata/provider-homes/cursor/instance-1/.cursor",
      },
      platform: "linux",
      supportOverride: {
        supported: true,
        backend: "bwrap",
        executablePath: "/usr/bin/bwrap",
      },
      resolvePath: async (p) => p,
      inspectPath: async () => "dir",
    });
    expect(envEnabled.confined).toBe(true);
    expect(envEnabled.backend).toBe("bwrap");
    const joined = envEnabled.args.join(" ");
    expect(joined).toContain(
      "--bind /home/dev/.qooqi/userdata/provider-homes/cursor/instance-1 /home/dev/.qooqi/userdata/provider-homes/cursor/instance-1",
    );
    expect(joined).toContain(
      "--bind /home/dev/.qooqi/userdata/provider-homes/cursor/instance-1/.cursor /home/dev/.qooqi/userdata/provider-homes/cursor/instance-1/.cursor",
    );
    await envEnabled.cleanup();
  });

  it("does not grant write access to the real host home when env.HOME is not isolated", async () => {
    const prepared = await prepareConfinedAcpSpawn({
      driver: "grok",
      command: "/usr/bin/grok",
      args: ["--acp"],
      workspacePath: "/Users/dev/repo",
      homeDir: "/Users/dev",
      env: {
        HOME: "/Users/dev",
        GROK_HOME: "/Users/dev/.grok",
        GROK_AUTH_PATH: "/Users/dev/.grok/auth.json",
      },
      workspaceConfined: true,
      platform: "darwin",
      supportOverride: {
        supported: true,
        backend: "seatbelt",
        executablePath: SEATBELT_EXECUTABLE_PATH,
      },
      resolvePath: async (p) => p,
    });
    try {
      expect(prepared.confined).toBe(true);
      expect(prepared.profile).toContain('(subpath "/Users/dev/.grok")');
      expect(prepared.profile).not.toMatch(
        /\(allow file-write\*[\s\S]*?\(subpath "\/Users\/dev"\)/,
      );
    } finally {
      await prepared.cleanup();
    }
  });
});
