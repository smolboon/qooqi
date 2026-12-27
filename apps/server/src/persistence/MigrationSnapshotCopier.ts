import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { runProcess } from "../processRunner.ts";
import type { MigrationSnapshotCopier } from "./MigrationBackup.ts";

const UNSUPPORTED_REFLINK_ERROR_CODES: ReadonlySet<string> = new Set([
  "EXDEV",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EINVAL",
]);

export function isUnsupportedReflinkError(cause: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = (current as { readonly code?: unknown }).code;
    if (typeof code === "string" && UNSUPPORTED_REFLINK_ERROR_CODES.has(code)) {
      return true;
    }
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
}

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

/** Confirms same-volume APFS so `/bin/cp -c --` calls `clonefile(2)` instead of falling back to a full byte copy. */
async function defaultIsSameApfsVolume(
  sourcePath: string,
  destinationDirectory: string,
): Promise<boolean> {
  try {
    const [sourceStat, destinationStat] = await Promise.all([
      fs.lstat(sourcePath),
      fs.lstat(destinationDirectory),
    ]);
    if (
      !sourceStat.isFile() ||
      sourceStat.isSymbolicLink() ||
      !destinationStat.isDirectory() ||
      destinationStat.isSymbolicLink() ||
      sourceStat.dev !== destinationStat.dev
    ) {
      return false;
    }
    const { code } = await runProcess("/bin/df", ["-T", "apfs", "--", destinationDirectory], {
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

/** macOS Node/libuv returns `ENOSYS` for `COPYFILE_FICLONE_FORCE`, so invoke `/bin/cp -c --` by absolute path after verifying APFS. */
async function defaultCloneWithMacOsCp(sourcePath: string, destinationPath: string): Promise<void> {
  const { code, signal } = await runProcess("/bin/cp", ["-c", "--", sourcePath, destinationPath], {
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

export async function copyFileWithOpportunisticReflink(
  sourcePath: string,
  destinationPath: string,
  options: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly deps?: ReflinkSnapshotCopierDeps | undefined;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const copyFile = options.deps?.copyFile ?? defaultCopyFile;

  if (platform === "darwin" || platform === "linux") {
    const reflinkCopier = createReflinkMigrationSnapshotCopier(platform, options.deps);
    try {
      await reflinkCopier(sourcePath, destinationPath);
      return;
    } catch (cause) {
      if (!isUnsupportedReflinkError(cause)) {
        throw cause;
      }
    }
  }

  await copyFile(sourcePath, destinationPath, fsConstants.COPYFILE_EXCL);
}

const darwinReflinkCopier = createReflinkMigrationSnapshotCopier("darwin");
const linuxReflinkCopier = createReflinkMigrationSnapshotCopier("linux");
export const platformMigrationSnapshotCopier = (
  platform: NodeJS.Platform = process.platform,
): MigrationSnapshotCopier | undefined => {
  if (platform === "darwin") return darwinReflinkCopier;
  if (platform === "linux") return linuxReflinkCopier;
  return undefined;
};
