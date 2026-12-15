// FILE: sanitizeChildEnv.test.ts
// Purpose: Verifies AppImage-injected ARGV0 and OWD stripping for child-process environments.

import { describe, expect, it } from "vitest";

import { APPIMAGE_CHILD_STRIPPED_ENV_KEYS, sanitizeChildProcessEnv } from "./sanitizeChildEnv";

describe("sanitizeChildProcessEnv", () => {
  it("strips ARGV0 and OWD on Linux without mutating the source environment", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      APPIMAGE: "/home/user/Downloads/Qooqi.AppImage",
      APPDIR: "/tmp/.mount_Qooqi123456",
      ARGV0: "/home/user/Downloads/Qooqi.AppImage",
      OWD: "/home/user/projects",
      HOME: "/home/user",
    };

    const sanitized = sanitizeChildProcessEnv(source, "linux");

    expect(APPIMAGE_CHILD_STRIPPED_ENV_KEYS).toEqual(["ARGV0", "OWD"]);
    expect(sanitized.ARGV0).toBeUndefined();
    expect(sanitized.OWD).toBeUndefined();
    expect("ARGV0" in sanitized).toBe(false);
    expect("OWD" in sanitized).toBe(false);
    expect(sanitized.APPIMAGE).toBe(source.APPIMAGE);
    expect(sanitized.APPDIR).toBe(source.APPDIR);
    expect(sanitized.PATH).toBe(source.PATH);
    expect(sanitized.HOME).toBe(source.HOME);
    // Source env on the parent Electron process must remain untouched.
    expect(source.ARGV0).toBe("/home/user/Downloads/Qooqi.AppImage");
    expect(source.OWD).toBe("/home/user/projects");
  });

  it("leaves non-Linux environments untouched while still returning a fresh copy", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      ARGV0: "custom",
      OWD: "/tmp",
    };

    for (const platform of ["darwin", "win32"] as const) {
      const sanitized = sanitizeChildProcessEnv(source, platform);
      expect(sanitized).toEqual(source);
      expect(sanitized).not.toBe(source);
    }
  });
});
