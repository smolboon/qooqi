// Chooses how a pre-migration snapshot clones the database file on this platform.
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { runProcess } from "../processRunner.ts";
import { isUnsupportedReflinkError, type MigrationSnapshotCopier } from "./MigrationBackup.ts";

export interface ReflinkSnapshotCopierDeps {
  readonly copyFile?:
    | ((sourcePath: string, destinationPath: string, mode: number) => Promise<void>)
    | undefined;
  readonly cloneWithMacOsCp?:
    | ((sourcePath: string, destinationPath: string) => Promise<void>)
    | undefined;
  readonly isSameApfsVolume?:
    | ((sourcePath: string, destinationDirectory: string) => Promise<boolean>)
    | undefined;
}

const defaultCopyFile = (sourcePath: string, destinationPath: string, mode: number) =>
  fs.copyFile(sourcePath, destinationPath, mode);

/**
 * Confirms both paths reside on the same APFS volume so `/bin/cp -c` invokes
 * kernel `clonefile(2)` (near-zero extra disk blocks) instead of silently
 * falling back to full-size `copyfile(2)` on HFS+/exFAT or across volumes.
 */
async function defaultIsSameApfsVolume(
  sourcePath: string,
  destinationDirectory: string,
): Promise<boolean> {
  try {
    const [sourceStat, destinationStat] = await Promise.all([
      fs.lstat(sourcePath),
      fs.lstat(destinationDirectory),
    ]);
    if (sourceStat.dev !== destinationStat.dev) {
      return false;
    }
    const { code } = await runProcess("/bin/df", ["-T", "apfs", destinationDirectory], {
      timeoutMs: 5_000,
      maxBufferBytes: 4096,
      outputMode: "truncate",
      allowNonZeroExit: true,
    });
    return code === 0;
  } catch {
    return false;
  }
}

/**
 * macOS Node/libuv returns `ENOSYS` for `COPYFILE_FICLONE_FORCE`, so after
 * confirming same-volume APFS we ask `/bin/cp -c` to call `clonefile(2)`.
 * The absolute path prevents any shadowed `cp` on PATH from running.
 */
async function defaultCloneWithMacOsCp(sourcePath: string, destinationPath: string): Promise<void> {
  const { code, signal } = await runProcess("/bin/cp", ["-c", sourcePath, destinationPath], {
    timeoutMs: 120_000,
    maxBufferBytes: 8192,
    outputMode: "truncate",
  });
  // The runner resolves when a signal it did not send ends the process.
  if (code !== 0) throw new Error(`cp did not finish the copy (signal=${signal ?? "none"}).`);
}

function makeUnsupportedReflinkError(message: string, code: "ENOTSUP" | "EXDEV" = "ENOTSUP") {
  return Object.assign(new Error(message), { code });
}

/**
 * Builds an opportunistic copy-on-write reflink snapshot copier for macOS APFS
 * and Linux Btrfs/XFS.
 *
 * Always attempts atomic kernel CoW first via `fs.copyFile(..., COPYFILE_EXCL | COPYFILE_FICLONE_FORCE)`.
 * - On Linux Btrfs/XFS (Node & Bun) and macOS APFS (Bun), `COPYFILE_FICLONE_FORCE`
 *   clones directly without allocating data blocks or spawning a subprocess.
 * - On macOS under Node where libuv returns `ENOSYS`, falls back to `/bin/cp -c`
 *   ONLY after confirming both paths sit on the same APFS volume so tight disks
 *   never absorb an unexpected full byte copy.
 * - On unsupported filesystems (ext4, tmpfs, HFS+, cross-device), rejects with
 *   an unsupported-reflink errno so `MigrationBackup` falls back cleanly to the
 *   compressed SQLite `VACUUM INTO` snapshot.
 */
export function createReflinkMigrationSnapshotCopier(
  platform: "darwin" | "linux",
  deps: ReflinkSnapshotCopierDeps = {},
): MigrationSnapshotCopier {
  const copyFile = deps.copyFile ?? defaultCopyFile;
  const cloneWithMacOsCp = deps.cloneWithMacOsCp ?? defaultCloneWithMacOsCp;
  const isSameApfsVolume = deps.isSameApfsVolume ?? defaultIsSameApfsVolume;

  const copier = async (sourcePath: string, destinationPath: string): Promise<void> => {
    const mode = fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE;
    try {
      await copyFile(sourcePath, destinationPath, mode);
      return;
    } catch (cause) {
      if (platform !== "darwin" || !isUnsupportedReflinkError(cause)) {
        throw cause;
      }
      const sameApfs = await isSameApfsVolume(sourcePath, path.dirname(destinationPath));
      if (!sameApfs) {
        throw makeUnsupportedReflinkError(
          "APFS copy-on-write cloning is unavailable for this volume.",
          "ENOTSUP",
        );
      }
      await cloneWithMacOsCp(sourcePath, destinationPath);
    }
  };

  return Object.assign(copier, { cowReflink: true as const });
}

const darwinReflinkCopier = createReflinkMigrationSnapshotCopier("darwin");
const linuxReflinkCopier = createReflinkMigrationSnapshotCopier("linux");

/**
 * Returns the copy-on-write reflink snapshot copier for platforms that support
 * instant CoW reflinks (macOS APFS, Linux Btrfs/XFS), or `undefined` on Windows
 * where `VACUUM INTO` remains the snapshot path.
 */
export const platformMigrationSnapshotCopier = (
  platform: NodeJS.Platform = process.platform,
): MigrationSnapshotCopier | undefined => {
  if (platform === "darwin") return darwinReflinkCopier;
  if (platform === "linux") return linuxReflinkCopier;
  return undefined;
};
