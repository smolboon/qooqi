// FILE: linuxPasswordStore.test.ts
// Purpose: Guards Linux Keyring Guard detection for tiling WMs, GNOME/KDE preservation,
//          CLI override precedence, and non-blocking Secret Service probing.

import * as FS from "node:fs";
import * as Path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  LINUX_SECRET_SERVICE_PASSWORD_STORE,
  configureLinuxPasswordStore,
  detectLinuxSecretService,
  hasExplicitPasswordStoreSwitch,
  usesNativeChromiumKeyringDesktop,
  type LinuxPasswordStoreCommandLine,
} from "./linuxPasswordStore";

function createCommandLine(switches: ReadonlyArray<string> = []) {
  const existing = new Set(switches);
  const appended: Array<readonly [string, string | undefined]> = [];
  const commandLine: LinuxPasswordStoreCommandLine = {
    hasSwitch: (name) => existing.has(name),
    appendSwitch: (name, value) => {
      appended.push([name, value]);
    },
  };
  return { commandLine, appended };
}

describe("linuxPasswordStore", () => {
  it("throws if called after app.ready", () => {
    const { commandLine } = createCommandLine();
    expect(() =>
      configureLinuxPasswordStore({
        commandLine,
        isReady: true,
        platform: "linux",
        env: { XDG_CURRENT_DESKTOP: "Hyprland" },
      }),
    ).toThrow("Configure the Linux password store before app.ready.");
  });

  it("is a no-op on macOS and Windows", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const { commandLine, appended } = createCommandLine();
      const probe = vi.fn(() => true);
      const decision = configureLinuxPasswordStore({
        commandLine,
        isReady: false,
        platform,
        env: { GNOME_KEYRING_CONTROL: "/run/user/1000/keyring" },
        pathExists: () => true,
        probeDbusSecretService: probe,
      });
      expect(decision).toEqual({ applied: false, reason: "unsupported-platform" });
      expect(appended).toEqual([]);
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it("respects explicit --password-store switches via commandLine or argv", () => {
    const cli = createCommandLine(["password-store"]);
    expect(
      configureLinuxPasswordStore({
        commandLine: cli.commandLine,
        isReady: false,
        platform: "linux",
        env: { XDG_CURRENT_DESKTOP: "Hyprland", GNOME_KEYRING_CONTROL: "/run/user/1000/keyring" },
        pathExists: () => true,
      }),
    ).toEqual({ applied: false, reason: "explicit-override" });
    expect(cli.appended).toEqual([]);

    for (const argv of [
      ["qooqi", "--password-store=kwallet6"],
      ["qooqi", "--password-store=basic"],
      ["qooqi", "--password-store", "gnome-libsecret"],
    ]) {
      const fromArgv = createCommandLine();
      expect(hasExplicitPasswordStoreSwitch(fromArgv.commandLine, argv)).toBe(true);
      expect(
        configureLinuxPasswordStore({
          commandLine: fromArgv.commandLine,
          isReady: false,
          platform: "linux",
          argv,
          env: { XDG_CURRENT_DESKTOP: "sway", GNOME_KEYRING_CONTROL: "/run/user/1000/keyring" },
          pathExists: () => true,
        }),
      ).toEqual({ applied: false, reason: "explicit-override" });
      expect(fromArgv.appended).toEqual([]);
    }
  });

  it("respects native GNOME and KDE desktop sessions without overriding password-store", () => {
    const nativeEnvs: ReadonlyArray<NodeJS.ProcessEnv> = [
      { XDG_CURRENT_DESKTOP: "GNOME" },
      { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
      { XDG_CURRENT_DESKTOP: "pop:GNOME" },
      { XDG_CURRENT_DESKTOP: "KDE" },
      { XDG_CURRENT_DESKTOP: "KDE:plasma" },
      { XDG_CURRENT_DESKTOP: "X-Cinnamon:Cinnamon" },
      { XDG_CURRENT_DESKTOP: "XFCE" },
      { GNOME_DESKTOP_SESSION_ID: "this-is-deprecated" },
      { KDE_FULL_SESSION: "true" },
      { DESKTOP_SESSION: "plasmawayland" },
      { DESKTOP_SESSION: "gnome-wayland" },
    ];

    for (const env of nativeEnvs) {
      expect(usesNativeChromiumKeyringDesktop(env), JSON.stringify(env)).toBe(true);
      const { commandLine, appended } = createCommandLine();
      const probe = vi.fn(() => true);
      const decision = configureLinuxPasswordStore({
        commandLine,
        isReady: false,
        platform: "linux",
        env: { ...env, GNOME_KEYRING_CONTROL: "/run/user/1000/keyring" },
        pathExists: () => true,
        probeDbusSecretService: probe,
      });
      expect(decision).toEqual({ applied: false, reason: "native-desktop-keyring" });
      expect(appended).toEqual([]);
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it("appends gnome-libsecret on non-GNOME/KDE tiling WMs when gnome-keyring or runtime socket exists", () => {
    const tilingDesktops = [
      "Hyprland",
      "sway",
      "i3",
      "Wayfire",
      "river",
      "niri",
      "bspwm",
      "awesome",
      "wlroots",
      "",
    ];

    for (const desktop of tilingDesktops) {
      const env: NodeJS.ProcessEnv = desktop
        ? { XDG_CURRENT_DESKTOP: desktop, GNOME_KEYRING_CONTROL: "/run/user/1000/keyring" }
        : { GNOME_KEYRING_CONTROL: "/run/user/1000/keyring" };
      expect(usesNativeChromiumKeyringDesktop(env), desktop).toBe(false);

      const { commandLine, appended } = createCommandLine();
      const probe = vi.fn(() => false);
      const decision = configureLinuxPasswordStore({
        commandLine,
        isReady: false,
        platform: "linux",
        env,
        pathExists: (target) => target === "/run/user/1000/keyring",
        probeDbusSecretService: probe,
      });
      expect(decision).toEqual({
        applied: true,
        store: LINUX_SECRET_SERVICE_PASSWORD_STORE,
        detectedVia: "gnome-keyring-env",
      });
      expect(appended).toEqual([["password-store", "gnome-libsecret"]]);
      // Fast env path avoids spawning a D-Bus probe subprocess.
      expect(probe).not.toHaveBeenCalled();
    }

    // systemd user unit socket without GNOME_KEYRING_CONTROL exported
    const runtimeSocket = createCommandLine();
    const probe = vi.fn(() => false);
    expect(
      configureLinuxPasswordStore({
        commandLine: runtimeSocket.commandLine,
        isReady: false,
        platform: "linux",
        env: { XDG_CURRENT_DESKTOP: "Hyprland", XDG_RUNTIME_DIR: "/run/user/1000" },
        pathExists: (target) => target === "/run/user/1000/keyring/control",
        probeDbusSecretService: probe,
      }),
    ).toEqual({
      applied: true,
      store: "gnome-libsecret",
      detectedVia: "runtime-keyring-socket",
    });
    expect(runtimeSocket.appended).toEqual([["password-store", "gnome-libsecret"]]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("falls back to bounded D-Bus org.freedesktop.secrets probe for KeePassXC and other providers", () => {
    const { commandLine, appended } = createCommandLine();
    const probe = vi.fn(() => true);
    const decision = configureLinuxPasswordStore({
      commandLine,
      isReady: false,
      platform: "linux",
      env: {
        XDG_CURRENT_DESKTOP: "niri",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      },
      pathExists: () => false,
      probeDbusSecretService: probe,
    });
    expect(decision).toEqual({
      applied: true,
      store: "gnome-libsecret",
      detectedVia: "dbus-secret-service",
    });
    expect(appended).toEqual([["password-store", "gnome-libsecret"]]);
    expect(probe).toHaveBeenCalledOnce();
  });

  it("leaves Chromium defaults alone when no Secret Service is available or D-Bus probe fails", () => {
    // No bus address and no runtime socket: does not spawn a probe at all.
    const noBus = createCommandLine();
    const probeNotCalled = vi.fn(() => true);
    expect(
      configureLinuxPasswordStore({
        commandLine: noBus.commandLine,
        isReady: false,
        platform: "linux",
        env: { XDG_CURRENT_DESKTOP: "i3" },
        pathExists: () => false,
        probeDbusSecretService: probeNotCalled,
      }),
    ).toEqual({ applied: false, reason: "no-secret-service" });
    expect(probeNotCalled).not.toHaveBeenCalled();
    expect(noBus.appended).toEqual([]);

    // Stale GNOME_KEYRING_CONTROL path that does not exist on disk + negative D-Bus probe.
    const stale = createCommandLine();
    expect(
      configureLinuxPasswordStore({
        commandLine: stale.commandLine,
        isReady: false,
        platform: "linux",
        env: {
          XDG_CURRENT_DESKTOP: "sway",
          GNOME_KEYRING_CONTROL: "/run/user/1000/stale-keyring",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        },
        pathExists: () => false,
        probeDbusSecretService: () => false,
      }),
    ).toEqual({ applied: false, reason: "no-secret-service" });
    expect(stale.appended).toEqual([]);

    // Throwing D-Bus probe must never throw out of startup.
    expect(
      detectLinuxSecretService({
        env: {
          XDG_CURRENT_DESKTOP: "Hyprland",
          XDG_RUNTIME_DIR: "/run/user/1000",
        },
        pathExists: (target) => target === "/run/user/1000/bus",
        probeDbusSecretService: () => {
          throw new Error("dbus unavailable");
        },
      }),
    ).toBeNull();
  });

  it("is wired in main.ts before app.whenReady()", () => {
    const mainSource = FS.readFileSync(
      Path.join(Path.dirname(fileURLToPath(import.meta.url)), "main.ts"),
      "utf8",
    );
    const guardCallIndex = mainSource.indexOf("configureLinuxPasswordStore({");
    const readyCallIndex = mainSource.indexOf("app\n    .whenReady()");
    expect(guardCallIndex).toBeGreaterThan(0);
    expect(readyCallIndex).toBeGreaterThan(guardCallIndex);
  });
});
