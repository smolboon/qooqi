import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildLowStorageCargoEnv,
  pruneCargoTargetDir,
  resolveSharedCargoTargetDir,
} from "./cargo-low-storage.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("cargo-low-storage", () => {
  it("resolves shared Cargo target dirs per OS while honoring explicit CARGO_TARGET_DIR", () => {
    expect(
      resolveSharedCargoTargetDir({
        env: {},
        platform: "darwin",
        homeDir: "/Users/dev",
      }),
    ).toBe("/Users/dev/Library/Caches/qooqi-cargo-target");

    expect(
      resolveSharedCargoTargetDir({
        env: { XDG_CACHE_HOME: "/var/cache/dev" },
        platform: "linux",
        homeDir: "/home/dev",
      }),
    ).toBe("/var/cache/dev/qooqi-cargo-target");

    expect(
      resolveSharedCargoTargetDir({
        env: { CARGO_TARGET_DIR: "/custom/cargo-target" },
        platform: "darwin",
        homeDir: "/Users/dev",
      }),
    ).toBe(resolve("/custom/cargo-target"));
  });

  it("emits low-storage Cargo profile settings, macOS split-debuginfo, and optional sccache", () => {
    const macEnv = buildLowStorageCargoEnv({
      env: {},
      platform: "darwin",
      homeDir: "/Users/dev",
      hasSccache: true,
    });
    expect(macEnv).toEqual({
      CARGO_TARGET_DIR: "/Users/dev/Library/Caches/qooqi-cargo-target",
      CARGO_INCREMENTAL: "0",
      CARGO_PROFILE_DEV_DEBUG: "line-tables-only",
      CARGO_PROFILE_TEST_DEBUG: "line-tables-only",
      CARGO_PROFILE_RELEASE_STRIP: "debuginfo",
      CARGO_PROFILE_DEV_SPLIT_DEBUGINFO: "unpacked",
      CARGO_PROFILE_TEST_SPLIT_DEBUGINFO: "unpacked",
      RUSTC_WRAPPER: "sccache",
      SCCACHE_CACHE_SIZE: "2G",
    });

    const linuxWithCustomWrapper = buildLowStorageCargoEnv({
      env: { RUSTC_WRAPPER: "/usr/local/bin/custom-wrapper" },
      platform: "linux",
      homeDir: "/home/dev",
      hasSccache: true,
    });
    expect(linuxWithCustomWrapper.CARGO_PROFILE_DEV_SPLIT_DEBUGINFO).toBeUndefined();
    expect(linuxWithCustomWrapper.RUSTC_WRAPPER).toBeUndefined();
  });

  it("prunes incremental and oldest build artifacts first to stay under maxBytes", () => {
    const root = createTempDir("qooqi-cargo-prune-");
    const target = join(root, "cargo-target");
    mkdirSync(join(target, "debug", "incremental", "session-old"), { recursive: true });
    mkdirSync(join(target, "debug", "deps"), { recursive: true });

    const incFile = join(target, "debug", "incremental", "session-old", "blob.bin");
    const oldDep = join(target, "debug", "deps", "old_dep.rlib");
    const freshDep = join(target, "debug", "deps", "fresh_dep.rlib");
    writeFileSync(incFile, Buffer.alloc(4096, 1));
    writeFileSync(oldDep, Buffer.alloc(4096, 2));
    writeFileSync(freshDep, Buffer.alloc(4096, 3));

    utimesSync(oldDep, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    utimesSync(freshDep, new Date(1_800_000_000_000), new Date(1_800_000_000_000));

    const dry = pruneCargoTargetDir(target, { maxBytes: 5000, dryRun: true });
    expect(dry.beforeBytes).toBe(12288);
    expect(dry.afterBytes).toBe(4096);
    expect(dry.removedPaths).toEqual([join(target, "debug", "incremental", "session-old"), oldDep]);

    const real = pruneCargoTargetDir(target, { maxBytes: 5000, dryRun: false });
    expect(real.afterBytes).toBe(4096);
    expect(real.reclaimedBytes).toBe(8192);
    expect(real.removedPaths).toEqual([
      join(target, "debug", "incremental", "session-old"),
      oldDep,
    ]);
  });

  it("handles missing target directories cleanly and refuses filesystem root", () => {
    const missing = join(createTempDir("qooqi-cargo-missing-"), "absent");
    const result = pruneCargoTargetDir(missing, { maxBytes: 1024 });
    expect(result.existed).toBe(false);
    expect(result.reclaimedBytes).toBe(0);

    expect(() => pruneCargoTargetDir("/", { maxBytes: 1024 })).toThrow(/filesystem root/);
  });
});
