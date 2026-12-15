// FILE: linuxPasswordStore.ts
// Purpose: Prevents Chromium from silently degrading safeStorage to plaintext `basic_text`
//          on non-GNOME/KDE Linux desktops and tiling window managers when a freedesktop
//          Secret Service is available.
// Layer: Desktop startup helper (must run synchronously before app.whenReady())
// Exports: configureLinuxPasswordStore, detectLinuxSecretService,
//          hasExplicitPasswordStoreSwitch, usesNativeChromiumKeyringDesktop

import * as FS from "node:fs";
import * as Path from "node:path";

import type { App } from "electron";
import { spawnProcessSync } from "@qooqi/shared/processRuntime";

import { sanitizeChildProcessEnv } from "./sanitizeChildEnv";

export const LINUX_SECRET_SERVICE_PASSWORD_STORE = "gnome-libsecret";
export const LINUX_SECRET_SERVICE_PROBE_TIMEOUT_MS = 250;
const DBUS_PROBE_MAX_BUFFER_BYTES = 4 * 1024;

/**
 * Desktop environments for which Chromium's `base::nix::GetDesktopEnvironment`
 * already selects an encrypted OS keyring (`gnome-libsecret` or `kwallet`) without
 * needing an explicit `--password-store` override.
 */
const NATIVE_KEYRING_DESKTOP_TOKENS: ReadonlySet<string> = new Set([
  "gnome",
  "kde",
  "plasma",
  "unity",
  "cinnamon",
  "xfce",
  "pantheon",
  "lxqt",
  "ukui",
  "deepin",
]);

const NATIVE_KEYRING_SESSION_PREFIXES = ["gnome-", "kde-", "plasma"] as const;

export type LinuxPasswordStoreCommandLine = Pick<App["commandLine"], "hasSwitch" | "appendSwitch">;

export type LinuxSecretServiceDetectionSource =
  | "gnome-keyring-env"
  | "runtime-keyring-socket"
  | "dbus-secret-service";

export type LinuxPasswordStoreDecision =
  | {
      readonly applied: true;
      readonly store: typeof LINUX_SECRET_SERVICE_PASSWORD_STORE;
      readonly detectedVia: LinuxSecretServiceDetectionSource;
    }
  | {
      readonly applied: false;
      readonly reason:
        | "unsupported-platform"
        | "explicit-override"
        | "native-desktop-keyring"
        | "no-secret-service";
    };

export interface ConfigureLinuxPasswordStoreInput {
  readonly commandLine: LinuxPasswordStoreCommandLine;
  readonly isReady: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: ReadonlyArray<string>;
  readonly pathExists?: (targetPath: string) => boolean;
  readonly probeDbusSecretService?: (env: NodeJS.ProcessEnv) => boolean;
}

/**
 * Returns true if the operator explicitly passed `--password-store` on the command line,
 * either parsed by Electron's `app.commandLine` or present in raw `argv`.
 */
export function hasExplicitPasswordStoreSwitch(
  commandLine: Pick<App["commandLine"], "hasSwitch">,
  argv: ReadonlyArray<string> = [],
): boolean {
  if (commandLine.hasSwitch("password-store")) {
    return true;
  }
  return argv.some((arg) => arg === "--password-store" || arg.startsWith("--password-store="));
}

/**
 * Returns true for GNOME/KDE-family desktop sessions where Chromium natively selects
 * an encrypted keyring (`gnome-libsecret` or `kwallet`), so Qooqi should defer to
 * Chromium's own session selection.
 */
export function usesNativeChromiumKeyringDesktop(env: NodeJS.ProcessEnv): boolean {
  if (env.GNOME_DESKTOP_SESSION_ID?.trim() || env.KDE_FULL_SESSION?.trim()) {
    return true;
  }

  const currentDesktop = env.XDG_CURRENT_DESKTOP?.trim();
  if (currentDesktop) {
    const tokens = currentDesktop
      .split(":")
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.some((token) => NATIVE_KEYRING_DESKTOP_TOKENS.has(token))) {
      return true;
    }
  }

  const desktopSession = env.DESKTOP_SESSION?.trim().toLowerCase();
  if (desktopSession) {
    if (NATIVE_KEYRING_DESKTOP_TOKENS.has(desktopSession)) {
      return true;
    }
    if (NATIVE_KEYRING_SESSION_PREFIXES.some((prefix) => desktopSession.startsWith(prefix))) {
      return true;
    }
  }

  return false;
}

/**
 * Lightweight, bounded D-Bus probe checking whether an active provider (such as
 * `gnome-keyring-daemon`, `keepassxc`, or `oo7-daemon`) currently owns
 * `org.freedesktop.secrets` on the user's session bus.
 */
export function probeLinuxDbusSecretService(
  env: NodeJS.ProcessEnv,
  timeoutMs: number = LINUX_SECRET_SERVICE_PROBE_TIMEOUT_MS,
): boolean {
  const probeEnv = sanitizeChildProcessEnv(env, "linux");
  const dbusSend = spawnProcessSync(
    "dbus-send",
    [
      "--session",
      "--dest=org.freedesktop.DBus",
      "--type=method_call",
      "--print-reply",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus.NameHasOwner",
      "string:org.freedesktop.secrets",
    ],
    {
      encoding: "utf8",
      env: probeEnv,
      timeout: timeoutMs,
      maxBuffer: DBUS_PROBE_MAX_BUFFER_BYTES,
    },
  );
  if (!dbusSend.error && dbusSend.status === 0) {
    return /\bboolean\s+true\b/.test(dbusSend.stdout ?? "");
  }
  const errorCode =
    dbusSend.error && "code" in dbusSend.error
      ? (dbusSend.error as NodeJS.ErrnoException).code
      : "";
  if (errorCode !== "ENOENT") {
    return false;
  }

  const gdbus = spawnProcessSync(
    "gdbus",
    [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.DBus",
      "--object-path",
      "/org/freedesktop/DBus",
      "--method",
      "org.freedesktop.DBus.NameHasOwner",
      "org.freedesktop.secrets",
    ],
    {
      encoding: "utf8",
      env: probeEnv,
      timeout: timeoutMs,
      maxBuffer: DBUS_PROBE_MAX_BUFFER_BYTES,
    },
  );
  if (!gdbus.error && gdbus.status === 0) {
    return /\(\s*true\s*,\s*\)/.test(gdbus.stdout ?? "");
  }
  return false;
}

function defaultPathExists(targetPath: string): boolean {
  try {
    return FS.existsSync(targetPath);
  } catch {
    return false;
  }
}

/**
 * Detects whether a freedesktop Secret Service provider is active in this Linux
 * session, checking zero-cost environment/socket signals before running a bounded
 * D-Bus `NameHasOwner("org.freedesktop.secrets")` probe.
 */
export function detectLinuxSecretService(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly pathExists?: (targetPath: string) => boolean;
  readonly probeDbusSecretService?: (env: NodeJS.ProcessEnv) => boolean;
}): LinuxSecretServiceDetectionSource | null {
  const pathExists = input.pathExists ?? defaultPathExists;
  const controlDir = input.env.GNOME_KEYRING_CONTROL?.trim();
  if (controlDir && Path.posix.isAbsolute(controlDir) && pathExists(controlDir)) {
    return "gnome-keyring-env";
  }

  const runtimeDir = input.env.XDG_RUNTIME_DIR?.trim();
  const hasAbsoluteRuntimeDir = Boolean(runtimeDir && Path.posix.isAbsolute(runtimeDir));
  if (hasAbsoluteRuntimeDir && pathExists(Path.posix.join(runtimeDir!, "keyring", "control"))) {
    return "runtime-keyring-socket";
  }

  const hasSessionBus =
    Boolean(input.env.DBUS_SESSION_BUS_ADDRESS?.trim()) ||
    (hasAbsoluteRuntimeDir && pathExists(Path.posix.join(runtimeDir!, "bus")));
  if (!hasSessionBus) {
    return null;
  }

  try {
    const probe = input.probeDbusSecretService ?? probeLinuxDbusSecretService;
    if (probe(input.env)) {
      return "dbus-secret-service";
    }
  } catch {
    // A failing probe must never interrupt desktop startup.
  }

  return null;
}

/**
 * Must be called synchronously before `app.whenReady()`. On non-GNOME/KDE Linux
 * desktops and tiling window managers (Hyprland, Sway, i3, Wayfire, River, Niri,
 * bspwm, Awesome, etc.), appends `--password-store=gnome-libsecret` when an active
 * freedesktop Secret Service is detected and the user did not pass `--password-store`.
 */
export function configureLinuxPasswordStore(
  input: ConfigureLinuxPasswordStoreInput,
): LinuxPasswordStoreDecision {
  if (input.isReady) {
    throw new Error("Configure the Linux password store before app.ready.");
  }
  const platform = input.platform ?? process.platform;
  if (platform !== "linux") {
    return { applied: false, reason: "unsupported-platform" };
  }

  const env = input.env ?? process.env;
  const argv = input.argv ?? [];
  if (hasExplicitPasswordStoreSwitch(input.commandLine, argv)) {
    return { applied: false, reason: "explicit-override" };
  }
  if (usesNativeChromiumKeyringDesktop(env)) {
    return { applied: false, reason: "native-desktop-keyring" };
  }

  const detectedVia = detectLinuxSecretService({
    env,
    ...(input.pathExists ? { pathExists: input.pathExists } : {}),
    ...(input.probeDbusSecretService
      ? { probeDbusSecretService: input.probeDbusSecretService }
      : {}),
  });
  if (detectedVia === null) {
    return { applied: false, reason: "no-secret-service" };
  }

  input.commandLine.appendSwitch("password-store", LINUX_SECRET_SERVICE_PASSWORD_STORE);
  return {
    applied: true,
    store: LINUX_SECRET_SERVICE_PASSWORD_STORE,
    detectedVia,
  };
}
