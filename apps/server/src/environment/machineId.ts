// A stable, anonymous id for the physical computer this server runs on, so a phone can tell
// that two pairings (a reinstall, a development build next to the app) are the same Mac while
// two Macs that share a name stay apart. The platform's hardware id is salted and hashed: the
// raw value never leaves the machine. Unreadable ids are omitted, never invented.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import nodePath from "node:path";

const MACHINE_ID_SALT = "qooqi-machine-id-v1:";
const READ_TIMEOUT_MS = 3_000;
const READ_MAX_BUFFER_BYTES = 256 * 1024;

/** The salted SHA-256 of a raw hardware id, 32 hex characters, or undefined for an empty one. */
export function hashMachineId(raw: string): string | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) return undefined;
  return createHash("sha256")
    .update(MACHINE_ID_SALT + normalized)
    .digest("hex")
    .slice(0, 32);
}

/** `IOPlatformUUID` out of `ioreg -rd1 -c IOPlatformExpertDevice`. */
export function parseIoregPlatformUuid(output: string): string | undefined {
  return /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/u.exec(output)?.[1];
}

/** `MachineGuid` out of `reg query HKLM\SOFTWARE\Microsoft\Cryptography /v MachineGuid`. */
export function parseWindowsMachineGuid(output: string): string | undefined {
  return /MachineGuid\s+REG_SZ\s+([0-9A-Fa-f-]{36})/u.exec(output)?.[1];
}

function run(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        encoding: "utf8",
        timeout: READ_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: READ_MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
    child.stdin?.end();
  });
}

function windowsRegExecutable(): string {
  const systemRoot = process.env.SystemRoot;
  if (systemRoot && nodePath.win32.isAbsolute(systemRoot)) {
    return nodePath.win32.join(systemRoot, "System32", "reg.exe");
  }
  return "reg";
}

async function readRawMachineId(): Promise<string | undefined> {
  switch (process.platform) {
    case "darwin":
      return parseIoregPlatformUuid(
        await run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]),
      );
    case "linux":
      for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        const value = (await readFile(path, "utf8").catch(() => "")).trim();
        if (value) return value;
      }
      return undefined;
    case "win32":
      return parseWindowsMachineGuid(
        await run(windowsRegExecutable(), [
          "query",
          "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
          "/v",
          "MachineGuid",
        ]),
      );
    default:
      return undefined;
  }
}

/** This computer's machine id, or undefined when the platform will not say. Never rejects. */
export async function readMachineId(): Promise<string | undefined> {
  try {
    const raw = await readRawMachineId();
    return raw ? hashMachineId(raw) : undefined;
  } catch {
    return undefined;
  }
}
