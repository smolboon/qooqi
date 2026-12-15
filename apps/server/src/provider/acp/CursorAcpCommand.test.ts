/**
 * CursorAcpCommand tests - regression coverage for Cursor CLI executable/env resolution.
 *
 * Protects the Cursor/Grok collision where the bare `agent` name can belong to
 * Grok while Cursor's current ACP-capable executable is `cursor-agent`, and
 * keeps auth/status subprocesses browserless.
 *
 * @module CursorAcpCommand.test
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const virtualWindowsFiles = vi.hoisted(() => new Map<string, "file" | "directory">());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    access: async (filePath: string, mode?: number) => {
      if (virtualWindowsFiles.has(filePath.replaceAll("/", "\\"))) return;
      return await actual.access(filePath, mode);
    },
    stat: async (filePath: string) => {
      const kind = virtualWindowsFiles.get(filePath.replaceAll("/", "\\"));
      return kind ? { isFile: () => kind === "file" } : await actual.stat(filePath);
    },
  };
});
afterEach(() => virtualWindowsFiles.clear());

import {
  buildCursorAgentCommand,
  buildCursorAgentHeadlessEnv,
  resolveCursorAgentBinaryPath,
} from "./CursorAcpCommand.ts";

describe("resolveCursorAgentBinaryPath", () => {
  it("defaults to cursor-agent when no binary is configured", async () => {
    expect(await resolveCursorAgentBinaryPath(undefined)).toBe("cursor-agent");
    expect(await resolveCursorAgentBinaryPath(null)).toBe("cursor-agent");
    expect(await resolveCursorAgentBinaryPath("   ")).toBe("cursor-agent");
  });

  it("maps the old ambiguous agent default to cursor-agent", async () => {
    expect(await resolveCursorAgentBinaryPath("agent")).toBe("cursor-agent");
    expect(await resolveCursorAgentBinaryPath("  agent  ")).toBe("cursor-agent");
  });

  it("honors explicit custom Cursor binary paths", async () => {
    expect(await resolveCursorAgentBinaryPath("cursor-agent")).toBe("cursor-agent");
    expect(await resolveCursorAgentBinaryPath("/usr/local/bin/agent")).toBe("/usr/local/bin/agent");
  });

  it("discovers native Windows Cursor Agent installs outside PATH", async () => {
    const installedPath = "C:\\Users\\me\\AppData\\Local\\cursor-agent\\agent.exe";
    expect(
      await resolveCursorAgentBinaryPath(undefined, {
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", PATH: "C:\\Windows" },
        pathExists: (path) => path === installedPath,
      }),
    ).toBe(installedPath);
  });

  it("keeps PATH precedence over the native Windows fallback", async () => {
    expect(
      await resolveCursorAgentBinaryPath(undefined, {
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", PATH: "C:\\Tools" },
        pathExists: (path) =>
          path.replaceAll("/", "\\") === "C:\\Tools\\cursor-agent.CMD" ||
          path === "C:\\Users\\me\\AppData\\Local\\cursor-agent\\agent.exe",
      }),
    ).toBe("cursor-agent");
  });
});

describe("buildCursorAgentCommand", () => {
  it("ignores a PATH directory when choosing a native Windows install", async () => {
    const installedPath = "C:\\Users\\tester\\AppData\\Local\\cursor-agent\\agent.exe";
    virtualWindowsFiles.set("C:\\Tools\\cursor-agent.EXE", "directory");
    virtualWindowsFiles.set(installedPath, "file");
    expect(
      await buildCursorAgentCommand(undefined, ["acp"], {
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local", PATH: "C:\\Tools" },
      }),
    ).toEqual({ command: installedPath, args: ["acp"] });
  });

  it("wraps a native PowerShell-only install even when PS1 is absent from PATHEXT", async () => {
    const installedPath = "C:\\Users\\tester\\AppData\\Local\\cursor-agent\\agent.ps1";
    virtualWindowsFiles.set(installedPath, "file");
    const options = {
      platform: "win32" as const,
      env: {
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
        PATH: "",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
    };
    expect(await resolveCursorAgentBinaryPath(undefined, options)).toBe(installedPath);
    expect(await buildCursorAgentCommand(undefined, ["acp"], options)).toEqual({
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installedPath, "acp"],
    });
  });

  it("runs default Cursor Agent commands directly", async () => {
    expect(await buildCursorAgentCommand(undefined, ["acp"])).toEqual({
      command: "cursor-agent",
      args: ["acp"],
    });
    expect(await buildCursorAgentCommand("agent", ["models"])).toEqual({
      command: "cursor-agent",
      args: ["models"],
    });
  });

  it("normalizes Cursor editor launchers before appending agent args", async () => {
    expect(
      await buildCursorAgentCommand("cursor", ["acp"], {
        env: { PATH: "/tools" },
        pathExists: (path) => path === "/tools/cursor-agent",
      }),
    ).toEqual({
      command: "cursor-agent",
      args: ["acp"],
    });
    expect(
      await buildCursorAgentCommand(
        "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
        ["models"],
        { pathExists: () => false },
      ),
    ).toEqual({
      command: "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
      args: ["agent", "models"],
    });
    expect(
      await buildCursorAgentCommand(
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor.cmd",
        ["--version"],
        { pathExists: () => false },
      ),
    ).toEqual({
      command: "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor.cmd",
      args: ["agent", "--version"],
    });
    expect(
      await buildCursorAgentCommand(
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor.cmd",
        ["--version"],
        {
          pathExists: (path) =>
            path === "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor-agent.exe",
        },
      ),
    ).toEqual({
      command: "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor-agent.exe",
      args: ["--version"],
    });
  });

  it("does not use adjacent generic agent commands for bare cursor launchers", async () => {
    expect(
      await buildCursorAgentCommand("cursor", ["acp"], {
        env: { PATH: "/tools" },
        pathExists: (path) => path === "/tools/cursor" || path === "/tools/agent",
      }),
    ).toEqual({
      command: "cursor",
      args: ["agent", "acp"],
    });
  });

  it("falls back through Cursor editor launchers when no agent command can be resolved", async () => {
    expect(
      await buildCursorAgentCommand("cursor", ["acp"], {
        env: { PATH: "/tools" },
        pathExists: (path) => path === "/tools/cursor",
      }),
    ).toEqual({
      command: "cursor",
      args: ["agent", "acp"],
    });
  });

  it("falls back to PATH cursor-agent before inventing an agent sibling", async () => {
    expect(
      await buildCursorAgentCommand("/missing/bin/cursor", ["acp"], {
        env: { PATH: "/tools" },
        pathExists: (path) => path === "/tools/cursor-agent",
      }),
    ).toEqual({
      command: "cursor-agent",
      args: ["acp"],
    });
  });

  it("prefers PATH cursor-agent over sibling legacy agent commands", async () => {
    expect(
      await buildCursorAgentCommand("/usr/local/bin/cursor", ["acp"], {
        env: { PATH: "/tools" },
        pathExists: (path) => path === "/usr/local/bin/agent" || path === "/tools/cursor-agent",
      }),
    ).toEqual({
      command: "cursor-agent",
      args: ["acp"],
    });
  });

  it("uses bundled sibling agent commands for Cursor-owned editor paths", async () => {
    const cursorPath = "/Applications/Cursor.app/Contents/Resources/app/bin/cursor";
    const agentPath = "/Applications/Cursor.app/Contents/Resources/app/bin/agent";
    const cursorSymlinkPath = "/usr/local/bin/cursor";
    expect(
      await buildCursorAgentCommand("cursor", ["acp"], {
        env: { PATH: "/Applications/Cursor.app/Contents/Resources/app/bin" },
        pathExists: (path) => path === cursorPath || path === agentPath,
      }),
    ).toEqual({
      command: agentPath,
      args: ["acp"],
    });

    expect(
      await buildCursorAgentCommand("cursor", ["models"], {
        env: { PATH: "/usr/local/bin" },
        pathExists: (path) => path === cursorSymlinkPath || path === agentPath,
        realpath: (path) => (path === cursorSymlinkPath ? cursorPath : path),
      }),
    ).toEqual({
      command: agentPath,
      args: ["models"],
    });

    expect(
      await buildCursorAgentCommand(cursorPath, ["acp"], {
        env: { PATH: "" },
        pathExists: (path) => path === agentPath,
      }),
    ).toEqual({
      command: agentPath,
      args: ["acp"],
    });

    expect(
      await buildCursorAgentCommand(
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor.cmd",
        ["status"],
        {
          env: { PATH: "" },
          pathExists: (path) =>
            path === "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\agent.cmd",
        },
      ),
    ).toEqual({
      command: "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\agent.cmd",
      args: ["status"],
    });
  });

  it("ignores adjacent generic agent commands for configured Cursor editor paths", async () => {
    expect(
      await buildCursorAgentCommand("/usr/local/bin/cursor", ["acp"], {
        env: { PATH: "" },
        pathExists: (path) => path === "/usr/local/bin/agent",
      }),
    ).toEqual({
      command: "/usr/local/bin/cursor",
      args: ["agent", "acp"],
    });
  });

  it("prefers safer Windows shims but accepts PowerShell-only Cursor agent siblings", async () => {
    expect(
      await buildCursorAgentCommand(
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor.ps1",
        ["acp"],
        {
          pathExists: (path) =>
            path === "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor-agent.ps1" ||
            path === "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor-agent.cmd",
        },
      ),
    ).toEqual({
      command: "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor-agent.cmd",
      args: ["acp"],
    });
    expect(
      await buildCursorAgentCommand(
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor.ps1",
        ["status"],
        {
          pathExists: (path) =>
            path === "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor-agent.ps1",
        },
      ),
    ).toEqual({
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor-agent.ps1",
        "status",
      ],
    });
    expect(
      await buildCursorAgentCommand(
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor.ps1",
        ["models"],
        {
          env: { PATH: "" },
          pathExists: (path) =>
            path === "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\agent.ps1",
        },
      ),
    ).toEqual({
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\agent.ps1",
        "models",
      ],
    });
    expect(
      await buildCursorAgentCommand(
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor.ps1",
        ["status"],
        { pathExists: () => false },
      ),
    ).toEqual({
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        "C:\\Users\\me\\AppData\\Local\\Programs\\Cursor\\bin\\cursor.ps1",
        "agent",
        "status",
      ],
    });
  });

  it("prefers a sibling cursor-agent when a Cursor shim path is configured", async () => {
    expect(
      await buildCursorAgentCommand("/Users/me/.local/bin/cursor", ["acp"], {
        pathExists: (path) => path === "/Users/me/.local/bin/cursor-agent",
      }),
    ).toEqual({
      command: "/Users/me/.local/bin/cursor-agent",
      args: ["acp"],
    });
  });

  it("honors explicit agent paths without adding another subcommand", async () => {
    expect(await buildCursorAgentCommand("/Users/me/.local/bin/agent", ["acp"])).toEqual({
      command: "/Users/me/.local/bin/agent",
      args: ["acp"],
    });
    expect(await buildCursorAgentCommand("/Users/me/.local/bin/cursor-agent", ["acp"])).toEqual({
      command: "/Users/me/.local/bin/cursor-agent",
      args: ["acp"],
    });
  });
});

describe("buildCursorAgentHeadlessEnv", () => {
  it("forces Cursor probe subprocesses into headless mode while preserving the base env", async () => {
    expect(buildCursorAgentHeadlessEnv({ PATH: "/bin", BROWSER: "open" })).toMatchObject({
      PATH: "/bin",
      NO_BROWSER: "true",
      BROWSER: "www-browser",
      CI: "true",
      DEBIAN_FRONTEND: "noninteractive",
    });
  });
});
