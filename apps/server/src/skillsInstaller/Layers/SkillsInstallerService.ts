// FILE: SkillsInstallerService.ts
// Purpose: Effect Layer implementing safe skill archive installation, tamper verification,
//          enable/disable toggling, uninstallation, and atomic `0600` skills-lock.json persistence.
// Layer: Server skills installer service implementation

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Effect, Layer, Semaphore } from "effect";

import { ServerConfig } from "../../config.ts";
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  supportsPosixPermissions,
  syncDirectoryEntry,
} from "../../privatePathPermissions.ts";
import {
  validateSkillDirectory,
  validateSkillId,
  validateSkillZipArchive,
} from "../skillArchiveValidator.ts";
import {
  SKILLS_INSTALL_DIR_NAME,
  SkillsInstallerError,
  type InstallSkillFromArchiveInput,
  type InstalledSkillResult,
  type SkillArchiveValidationOptions,
  type SkillVerificationResult,
  type SkillsLockEntry,
  type UninstallSkillResult,
  type ValidatedSkillTree,
} from "../skillsInstallerSchema.ts";
import {
  readSkillsLockfile,
  resolveSkillsLockfilePath,
  writeSkillsLockfile,
} from "../skillsLockfile.ts";
import {
  SkillsInstallerService,
  type SkillsInstallerServiceShape,
} from "../Services/SkillsInstallerService.ts";

export interface MakeSkillsInstallerServiceOptions {
  /** Override Qooqi home directory (defaults to `ServerConfig.baseDir`). */
  readonly qooqiHome?: string | undefined;
  /** Override installed skills directory (defaults to `<qooqiHome>/skills`). */
  readonly skillsDir?: string | undefined;
  /** Default archive/directory validation limits. */
  readonly validationOptions?: SkillArchiveValidationOptions | undefined;
  /** Injectable clock for deterministic tests. */
  readonly now?: (() => Date) | undefined;
}

function toInstallerError(cause: unknown, fallbackMessage: string): SkillsInstallerError {
  if (cause instanceof SkillsInstallerError) return cause;
  return new SkillsInstallerError({
    code: "IO_ERROR",
    message: cause instanceof Error ? `${fallbackMessage}: ${cause.message}` : fallbackMessage,
    cause,
  });
}

function assertContainedDirectory(parentDir: string, childDir: string): void {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childDir);
  const relative = path.relative(resolvedParent, resolvedChild);
  if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new SkillsInstallerError({
      code: "UNSAFE_PATH",
      message: `Target skill directory escapes skills root: ${resolvedChild}`,
    });
  }
}

async function ensurePrivateDir(directoryPath: string): Promise<void> {
  const resolved = path.resolve(directoryPath);
  await fs.mkdir(resolved, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const stat = await fs.lstat(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SkillsInstallerError({
      code: "SYMLINK_REJECTED",
      message: `Expected real directory at ${resolved}.`,
    });
  }
  if (supportsPosixPermissions()) {
    await fs.chmod(resolved, PRIVATE_DIRECTORY_MODE);
  }
}

async function writeValidatedTreeToStagingDir(
  stagingDir: string,
  tree: ValidatedSkillTree,
): Promise<void> {
  await ensurePrivateDir(stagingDir);
  const noFollowFlag = supportsPosixPermissions() ? fsConstants.O_NOFOLLOW : 0;

  for (const file of tree.files) {
    const relativeSegments = file.path.split("/");
    const targetFilePath = path.join(stagingDir, ...relativeSegments);
    assertContainedDirectory(stagingDir, targetFilePath);

    const parentDir = path.dirname(targetFilePath);
    if (parentDir !== stagingDir) {
      await ensurePrivateDir(parentDir);
    }

    const handle = await fs.open(
      targetFilePath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag,
      PRIVATE_FILE_MODE,
    );
    try {
      if (supportsPosixPermissions()) {
        await handle.chmod(PRIVATE_FILE_MODE);
      }
      await handle.writeFile(file.bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  await syncDirectoryEntry(stagingDir);
}

async function pathExistsLstat(targetPath: string): Promise<import("node:fs").Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw cause;
  }
}

async function assertRealDirectoryIfPresent(directoryPath: string): Promise<void> {
  const stat = await pathExistsLstat(directoryPath);
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
    throw new SkillsInstallerError({
      code: "SYMLINK_REJECTED",
      message: `Refusing to operate through non-directory or symlinked skills root: ${directoryPath}`,
    });
  }
}

const buildSkillsInstallerService = (
  qooqiHome: string,
  options: MakeSkillsInstallerServiceOptions,
) =>
  Effect.gen(function* () {
    const resolvedHome = path.resolve(qooqiHome);
    const skillsDir =
      options.skillsDir !== undefined
        ? path.resolve(options.skillsDir)
        : path.join(resolvedHome, SKILLS_INSTALL_DIR_NAME);
    const lockfilePath = resolveSkillsLockfilePath(resolvedHome);
    const now = options.now ?? (() => new Date());
    const mutex = yield* Semaphore.make(1);

    const withLock = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      mutex.withPermits(1)(effect);

    const installSkillFromArchive = (
      input: InstallSkillFromArchiveInput,
    ): Effect.Effect<InstalledSkillResult, SkillsInstallerError> =>
      withLock(
        Effect.gen(function* () {
          const source = input.source.trim();
          if (source.length === 0) {
            return yield* Effect.fail(
              new SkillsInstallerError({
                code: "INVALID_SKILL_MANIFEST",
                message: "Skill install source must be non-empty.",
              }),
            );
          }

          const mergedValidationOptions: SkillArchiveValidationOptions = {
            ...options.validationOptions,
            ...input.validationOptions,
          };

          const validatedTree = yield* Effect.tryPromise({
            try: () => validateSkillZipArchive(input.archiveBytes, mergedValidationOptions),
            catch: (cause) => toInstallerError(cause, "Skill archive validation failed"),
          });

          const skillId = yield* Effect.try({
            try: () => validateSkillId(input.skillId ?? validatedTree.manifest.name),
            catch: (cause) => toInstallerError(cause, "Invalid skill ID"),
          });

          const installDir = path.join(skillsDir, skillId);
          yield* Effect.try({
            try: () => assertContainedDirectory(skillsDir, installDir),
            catch: (cause) => toInstallerError(cause, "Unsafe skill install path"),
          });

          const lockfile = yield* Effect.tryPromise({
            try: () => readSkillsLockfile(lockfilePath),
            catch: (cause) => toInstallerError(cause, "Failed to read skills-lock.json"),
          });

          const existingLockEntry = lockfile.skills[skillId];
          yield* Effect.tryPromise({
            try: () => assertRealDirectoryIfPresent(skillsDir),
            catch: (cause) => toInstallerError(cause, "Failed to inspect skills root directory"),
          });
          const existingDirStat = yield* Effect.tryPromise({
            try: () => pathExistsLstat(installDir),
            catch: (cause) => toInstallerError(cause, "Failed to inspect target skill directory"),
          });
          if (existingDirStat?.isSymbolicLink()) {
            return yield* Effect.fail(
              new SkillsInstallerError({
                code: "SYMLINK_REJECTED",
                message: `Refusing to install over symlinked path: ${installDir}`,
              }),
            );
          }
          if ((existingLockEntry || existingDirStat) && !input.overwrite) {
            return yield* Effect.fail(
              new SkillsInstallerError({
                code: "ALREADY_INSTALLED",
                message: `Skill "${skillId}" is already installed. Pass overwrite: true to replace it.`,
              }),
            );
          }

          const stagingDir = path.join(skillsDir, `.staging-${skillId}-${randomUUID()}`);
          const backupDir = path.join(skillsDir, `.backup-${skillId}-${randomUUID()}`);
          let movedExistingToBackup = false;
          let promotedStaging = false;

          const installEffect = Effect.gen(function* () {
            yield* Effect.tryPromise({
              try: async () => {
                await ensurePrivateDir(resolvedHome);
                await ensurePrivateDir(skillsDir);
                await writeValidatedTreeToStagingDir(stagingDir, validatedTree);
                if (existingDirStat) {
                  await fs.rename(installDir, backupDir);
                  movedExistingToBackup = true;
                }
                await fs.rename(stagingDir, installDir);
                promotedStaging = true;
                await syncDirectoryEntry(skillsDir);
              },
              catch: (cause) => toInstallerError(cause, "Failed to install skill files"),
            });

            const entry: SkillsLockEntry = {
              skillId,
              source,
              sha256: validatedTree.sha256,
              enabled: input.enabled ?? true,
              installedAt: now().toISOString(),
              fileCount: validatedTree.fileCount,
              totalBytes: validatedTree.totalBytes,
            };

            yield* writeSkillsLockfile(lockfilePath, {
              version: lockfile.version,
              skills: {
                ...lockfile.skills,
                [skillId]: entry,
              },
            });

            if (movedExistingToBackup) {
              yield* Effect.tryPromise(() =>
                fs.rm(backupDir, { recursive: true, force: true }),
              ).pipe(Effect.ignore);
            }

            return {
              entry,
              installDir,
              manifest: validatedTree.manifest,
            } satisfies InstalledSkillResult;
          });

          return yield* installEffect.pipe(
            Effect.onError(() =>
              Effect.tryPromise(async () => {
                await fs.rm(stagingDir, { recursive: true, force: true });
                if (promotedStaging) {
                  await fs.rm(installDir, { recursive: true, force: true });
                }
                if (movedExistingToBackup) {
                  const backupStat = await pathExistsLstat(backupDir);
                  if (backupStat) {
                    await fs.rename(backupDir, installDir);
                  }
                }
              }).pipe(Effect.ignore),
            ),
          );
        }),
      );

    const verifyInstalledSkill = (
      rawSkillId: string,
    ): Effect.Effect<SkillVerificationResult, SkillsInstallerError> =>
      Effect.gen(function* () {
        const skillId = yield* Effect.try({
          try: () => validateSkillId(rawSkillId),
          catch: (cause) => toInstallerError(cause, "Invalid skill ID"),
        });

        const lockfile = yield* Effect.tryPromise({
          try: () => readSkillsLockfile(lockfilePath),
          catch: (cause) => toInstallerError(cause, "Failed to read skills-lock.json"),
        });
        const entry = lockfile.skills[skillId];
        if (!entry) {
          return {
            valid: false,
            skillId,
            reason: "NOT_IN_LOCKFILE",
            code: "SKILL_NOT_FOUND",
            message: `Skill "${skillId}" is not recorded in skills-lock.json.`,
          } satisfies SkillVerificationResult;
        }

        const installDir = path.join(skillsDir, skillId);
        yield* Effect.try({
          try: () => assertContainedDirectory(skillsDir, installDir),
          catch: (cause) => toInstallerError(cause, "Unsafe skill install path"),
        });

        const skillsDirCheck = yield* Effect.result(
          Effect.tryPromise({
            try: () => assertRealDirectoryIfPresent(skillsDir),
            catch: (cause) => toInstallerError(cause, "Failed to inspect skills root directory"),
          }),
        );
        if (skillsDirCheck._tag === "Failure") {
          return {
            valid: false,
            skillId,
            reason: "VALIDATION_FAILED",
            code: skillsDirCheck.failure.code,
            message: skillsDirCheck.failure.message,
            expectedSha256: entry.sha256,
          } satisfies SkillVerificationResult;
        }

        const dirStat = yield* Effect.tryPromise({
          try: () => pathExistsLstat(installDir),
          catch: (cause) => toInstallerError(cause, "Failed to inspect installed skill directory"),
        });
        if (!dirStat) {
          return {
            valid: false,
            skillId,
            reason: "DIRECTORY_MISSING",
            code: "TAMPER_DETECTED",
            message: `Installed skill directory is missing for "${skillId}".`,
            expectedSha256: entry.sha256,
          } satisfies SkillVerificationResult;
        }

        const validatedOutcome = yield* Effect.result(
          Effect.tryPromise({
            try: () => validateSkillDirectory(installDir, options.validationOptions),
            catch: (cause) => toInstallerError(cause, "Skill directory failed validation"),
          }),
        );

        if (validatedOutcome._tag === "Failure") {
          const failure = validatedOutcome.failure;
          return {
            valid: false,
            skillId,
            reason: "VALIDATION_FAILED",
            code: failure.code,
            message: failure.message,
            expectedSha256: entry.sha256,
          } satisfies SkillVerificationResult;
        }

        const validated = validatedOutcome.success;
        if (validated.sha256 !== entry.sha256) {
          return {
            valid: false,
            skillId,
            reason: "HASH_MISMATCH",
            code: "TAMPER_DETECTED",
            message: `Skill "${skillId}" checksum mismatch: expected ${entry.sha256}, computed ${validated.sha256}.`,
            expectedSha256: entry.sha256,
            actualSha256: validated.sha256,
          } satisfies SkillVerificationResult;
        }
        if (validated.fileCount !== entry.fileCount || validated.totalBytes !== entry.totalBytes) {
          return {
            valid: false,
            skillId,
            reason: "METADATA_MISMATCH",
            code: "TAMPER_DETECTED",
            message: `Skill "${skillId}" file count or byte total differs from skills-lock.json.`,
            expectedSha256: entry.sha256,
            actualSha256: validated.sha256,
          } satisfies SkillVerificationResult;
        }

        return {
          valid: true,
          skillId,
          entry,
          computedSha256: validated.sha256,
          fileCount: validated.fileCount,
          totalBytes: validated.totalBytes,
        } satisfies SkillVerificationResult;
      });

    const setSkillEnabled = (
      rawSkillId: string,
      enabled: boolean,
    ): Effect.Effect<SkillsLockEntry, SkillsInstallerError> =>
      withLock(
        Effect.gen(function* () {
          const skillId = yield* Effect.try({
            try: () => validateSkillId(rawSkillId),
            catch: (cause) => toInstallerError(cause, "Invalid skill ID"),
          });
          const lockfile = yield* Effect.tryPromise({
            try: () => readSkillsLockfile(lockfilePath),
            catch: (cause) => toInstallerError(cause, "Failed to read skills-lock.json"),
          });
          const existing = lockfile.skills[skillId];
          if (!existing) {
            return yield* Effect.fail(
              new SkillsInstallerError({
                code: "SKILL_NOT_FOUND",
                message: `Skill "${skillId}" is not installed.`,
              }),
            );
          }
          const updated: SkillsLockEntry = {
            ...existing,
            enabled,
          };
          yield* writeSkillsLockfile(lockfilePath, {
            version: lockfile.version,
            skills: {
              ...lockfile.skills,
              [skillId]: updated,
            },
          });
          return updated;
        }),
      );

    const uninstallSkill = (
      rawSkillId: string,
    ): Effect.Effect<UninstallSkillResult, SkillsInstallerError> =>
      withLock(
        Effect.gen(function* () {
          const skillId = yield* Effect.try({
            try: () => validateSkillId(rawSkillId),
            catch: (cause) => toInstallerError(cause, "Invalid skill ID"),
          });
          const installDir = path.join(skillsDir, skillId);
          yield* Effect.try({
            try: () => assertContainedDirectory(skillsDir, installDir),
            catch: (cause) => toInstallerError(cause, "Unsafe skill uninstall path"),
          });

          const lockfile = yield* Effect.tryPromise({
            try: () => readSkillsLockfile(lockfilePath),
            catch: (cause) => toInstallerError(cause, "Failed to read skills-lock.json"),
          });
          const hadEntry = Object.hasOwn(lockfile.skills, skillId);
          yield* Effect.tryPromise({
            try: () => assertRealDirectoryIfPresent(skillsDir),
            catch: (cause) => toInstallerError(cause, "Failed to inspect skills root directory"),
          });
          const dirStat = yield* Effect.tryPromise({
            try: () => pathExistsLstat(installDir),
            catch: (cause) =>
              toInstallerError(cause, "Failed to inspect installed skill directory"),
          });
          if (dirStat?.isSymbolicLink()) {
            return yield* Effect.fail(
              new SkillsInstallerError({
                code: "SYMLINK_REJECTED",
                message: `Refusing to uninstall symlinked skill path: ${installDir}`,
              }),
            );
          }

          if (!hadEntry && !dirStat) {
            return { skillId, removed: false } satisfies UninstallSkillResult;
          }

          if (hadEntry) {
            const nextSkills: Record<string, SkillsLockEntry> = {};
            for (const [key, value] of Object.entries(lockfile.skills)) {
              if (key !== skillId) {
                nextSkills[key] = value;
              }
            }
            yield* writeSkillsLockfile(lockfilePath, {
              version: lockfile.version,
              skills: nextSkills,
            });
          }

          if (dirStat) {
            yield* Effect.tryPromise({
              try: () => fs.rm(installDir, { recursive: true, force: true }),
              catch: (cause) => toInstallerError(cause, "Failed to remove installed skill files"),
            });
          }

          return { skillId, removed: true } satisfies UninstallSkillResult;
        }),
      );

    const listInstalledSkills = (): Effect.Effect<
      readonly SkillsLockEntry[],
      SkillsInstallerError
    > =>
      Effect.tryPromise({
        try: async () => {
          const lockfile = await readSkillsLockfile(lockfilePath);
          return Object.values(lockfile.skills).toSorted((left, right) =>
            left.skillId < right.skillId ? -1 : left.skillId > right.skillId ? 1 : 0,
          );
        },
        catch: (cause) => toInstallerError(cause, "Failed to list installed skills"),
      });

    return {
      qooqiHome: resolvedHome,
      skillsDir,
      lockfilePath,
      installSkillFromArchive,
      verifyInstalledSkill,
      setSkillEnabled,
      uninstallSkill,
      listInstalledSkills,
    } satisfies SkillsInstallerServiceShape;
  });

export const makeSkillsInstallerService = (options: MakeSkillsInstallerServiceOptions = {}) =>
  Effect.gen(function* () {
    const qooqiHome =
      options.qooqiHome !== undefined ? options.qooqiHome : (yield* ServerConfig).baseDir;
    return yield* buildSkillsInstallerService(qooqiHome, options);
  });

/** Standalone Effect Layer when `qooqiHome` is supplied explicitly (no `ServerConfig` required). */
export const makeSkillsInstallerServiceLayer = (
  options: MakeSkillsInstallerServiceOptions & { readonly qooqiHome: string },
): Layer.Layer<SkillsInstallerService> =>
  Layer.effect(SkillsInstallerService, buildSkillsInstallerService(options.qooqiHome, options));

/** Live Effect Layer wired to `ServerConfig.baseDir` (`<qooqiHome>/skills-lock.json`). */
export const SkillsInstallerServiceLive = Layer.effect(
  SkillsInstallerService,
  makeSkillsInstallerService(),
);
