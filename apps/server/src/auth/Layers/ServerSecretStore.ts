import * as Crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";

import { Effect, FileSystem, Layer, Path } from "effect";

import { createFileStringExclusively, writeFileStringAtomically } from "../../atomicWrite";
import { ServerConfig } from "../../config";
import {
  SecretStoreError,
  ServerSecretStore,
  type ServerSecretStoreShape,
} from "../Services/ServerSecretStore";

const MAX_SECRET_FILE_BYTES = 1024 * 1024;
const secretFileName = (name: string): string => `${name.replace(/[^a-zA-Z0-9_.-]/g, "_")}.bin`;

async function readSecretFileNoFollow(secretPath: string): Promise<Uint8Array | null> {
  let pathStat;
  try {
    pathStat = await fs.lstat(secretPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw cause;
  }
  if (!pathStat.isFile() || pathStat.isSymbolicLink()) {
    throw new Error(`Secret path is not a regular file: ${secretPath}`);
  }
  if (pathStat.size > MAX_SECRET_FILE_BYTES) {
    throw new Error(`Secret file exceeds maximum size (${MAX_SECRET_FILE_BYTES} bytes).`);
  }
  const flags =
    process.platform === "win32"
      ? fsConstants.O_RDONLY
      : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(secretPath, flags);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw cause;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Secret path is not a regular file: ${secretPath}`);
    }
    if (process.platform !== "win32" && (stat.dev !== pathStat.dev || stat.ino !== pathStat.ino)) {
      throw new Error(`Secret file identity changed while opening: ${secretPath}`);
    }
    if (stat.size > MAX_SECRET_FILE_BYTES) {
      throw new Error(`Secret file exceeds maximum size (${MAX_SECRET_FILE_BYTES} bytes).`);
    }
    const buffer = await handle.readFile();
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } finally {
    await handle.close();
  }
}

export const makeServerSecretStore = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig;

  yield* fileSystem.makeDirectory(serverConfig.secretsDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new SecretStoreError({
          message: `Failed to create secrets directory ${serverConfig.secretsDir}.`,
          cause,
        }),
    ),
  );
  yield* fileSystem
    .chmod(serverConfig.secretsDir, 0o700)
    .pipe(Effect.orElseSucceed(() => undefined));

  const resolveSecretPath = (name: string) =>
    path.join(serverConfig.secretsDir, secretFileName(name));

  const get: ServerSecretStoreShape["get"] = (name) =>
    Effect.tryPromise({
      try: () => readSecretFileNoFollow(resolveSecretPath(name)),
      catch: (cause) =>
        new SecretStoreError({
          message: `Failed to read secret ${name}.`,
          cause,
        }),
    });

  const set: ServerSecretStoreShape["set"] = (name, value) =>
    writeFileStringAtomically({
      filePath: resolveSecretPath(name),
      contents: value,
      mode: 0o600,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreError({
            message: `Failed to persist secret ${name}.`,
            cause,
          }),
      ),
    );

  const getOrCreateRandom: ServerSecretStoreShape["getOrCreateRandom"] = (name, bytes) =>
    get(name).pipe(
      Effect.flatMap((existing) => {
        if (existing) return Effect.succeed(existing);
        const generated = Uint8Array.from(Crypto.randomBytes(bytes));
        return createFileStringExclusively({
          filePath: resolveSecretPath(name),
          contents: generated,
          mode: 0o600,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new SecretStoreError({
                message: `Failed to persist secret ${name}.`,
                cause,
              }),
          ),
          Effect.flatMap((created) =>
            created
              ? Effect.succeed(generated)
              : get(name).pipe(
                  Effect.flatMap((winner) =>
                    winner !== null
                      ? Effect.succeed(winner)
                      : set(name, generated).pipe(Effect.as(generated)),
                  ),
                ),
          ),
        );
      }),
    );

  const remove: ServerSecretStoreShape["remove"] = (name) =>
    fileSystem.remove(resolveSecretPath(name), { force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreError({
            message: `Failed to remove secret ${name}.`,
            cause,
          }),
      ),
    );

  return { get, set, getOrCreateRandom, remove } satisfies ServerSecretStoreShape;
});

export const ServerSecretStoreLive = Layer.effect(ServerSecretStore, makeServerSecretStore);
