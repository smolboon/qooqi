import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  BACKEND_COMPILE_CACHE_DISABLE_ENV,
  BACKEND_COMPILE_CACHE_ENV,
  backendCompileCacheEnv,
  pruneBackendCompileCaches,
  resolveBackendCompileCacheDir,
} from "./backendCompileCache";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("backend compile cache", () => {
  it("keeps one directory per app version under the data home's state dir", () => {
    expect(resolveBackendCompileCacheDir("/home/.qooqi-remote/userdata", "2.7.1-remote.1")).toBe(
      "/home/.qooqi-remote/userdata/cache/backend-compile/2.7.1-remote.1",
    );
    expect(resolveBackendCompileCacheDir("/home/.qooqi/userdata", "1.5.4 / dev")).toBe(
      "/home/.qooqi/userdata/cache/backend-compile/1.5.4-dev",
    );
  });

  it("enables the cache unless opted out or configured by the operator", () => {
    expect(backendCompileCacheEnv({}, "/cache/1.5.4")).toEqual({
      NODE_COMPILE_CACHE: "/cache/1.5.4",
      [BACKEND_COMPILE_CACHE_ENV]: "/cache/1.5.4",
    });
    expect(
      backendCompileCacheEnv(
        { NODE_COMPILE_CACHE: "/users/own", [BACKEND_COMPILE_CACHE_ENV]: "/users/own" },
        "/cache/1.5.4",
      ),
    ).toEqual({ [BACKEND_COMPILE_CACHE_ENV]: undefined });
    expect(
      backendCompileCacheEnv({ [BACKEND_COMPILE_CACHE_DISABLE_ENV]: "1" }, "/cache/1.5.4"),
    ).toEqual({
      NODE_COMPILE_CACHE: undefined,
      [BACKEND_COMPILE_CACHE_ENV]: undefined,
    });
    expect(
      backendCompileCacheEnv(
        { [BACKEND_COMPILE_CACHE_DISABLE_ENV]: "true", NODE_COMPILE_CACHE: "/users/own" },
        "/cache/1.5.4",
      ),
    ).toEqual({
      NODE_COMPILE_CACHE: undefined,
      [BACKEND_COMPILE_CACHE_ENV]: undefined,
    });
  });

  it("removes other versions' caches, bounds active cache bytes, and tolerates missing dirs", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "qooqi-compile-cache-"));
    tempDirs.push(stateDir);
    const current = resolveBackendCompileCacheDir(stateDir, "1.5.4");
    const previous = resolveBackendCompileCacheDir(stateDir, "1.5.3");
    await mkdir(join(current, "v24"), { recursive: true });
    await mkdir(join(previous, "v24"), { recursive: true });
    await writeFile(join(previous, "v24", "entry"), "cache");

    const oldEntry = join(current, "v24", "old.cache");
    const newEntry = join(current, "v24", "new.cache");
    await writeFile(oldEntry, Buffer.alloc(4096, 1));
    await writeFile(newEntry, Buffer.alloc(4096, 2));
    await utimes(oldEntry, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    await utimes(newEntry, new Date(1_800_000_000_000), new Date(1_800_000_000_000));

    await pruneBackendCompileCaches(current, { maxBytes: 5000 });

    expect(await readdir(join(stateDir, "cache", "backend-compile"))).toEqual(["1.5.4"]);
    expect(await readdir(join(current, "v24"))).toEqual(["new.cache"]);
    await expect(pruneBackendCompileCaches(join(stateDir, "missing", "1.5.4"))).resolves.toBe(
      undefined,
    );
  });
});
