import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CARGO_TARGET_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_SCCACHE_CACHE_SIZE = "2G";

export interface ResolveCargoTargetOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly homeDir?: string | undefined;
  readonly tmpDir?: string | undefined;
}

export function resolveSharedCargoTargetDir(options: ResolveCargoTargetOptions = {}): string {
  const env = options.env ?? process.env;
  const configured = env.CARGO_TARGET_DIR?.trim();
  if (configured) return resolve(configured);

  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const temp = options.tmpDir ?? tmpdir();

  if (platform === "darwin") {
    return join(home, "Library", "Caches", "qooqi-cargo-target");
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    return join(localAppData || temp, "qooqi-cargo-target");
  }
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  return join(xdgCache || join(home, ".cache"), "qooqi-cargo-target");
}

export interface LowStorageCargoEnvOptions extends ResolveCargoTargetOptions {
  readonly targetDir?: string | undefined;
  readonly hasSccache?: boolean | undefined;
  readonly sccacheCacheSize?: string | undefined;
}

export function detectSccacheOnPath(platform: NodeJS.Platform = process.platform): boolean {
  const probe = spawnSync(platform === "win32" ? "where" : "which", ["sccache"], {
    stdio: "ignore",
  });
  return probe.status === 0;
}

export function buildLowStorageCargoEnv(
  options: LowStorageCargoEnvOptions = {},
): Readonly<Record<string, string>> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const targetDir = options.targetDir
    ? resolve(options.targetDir)
    : resolveSharedCargoTargetDir({
        env,
        platform,
        homeDir: options.homeDir,
        tmpDir: options.tmpDir,
      });

  const result: Record<string, string> = {
    CARGO_TARGET_DIR: targetDir,
    CARGO_INCREMENTAL: "0",
    CARGO_PROFILE_DEV_DEBUG: "line-tables-only",
    CARGO_PROFILE_TEST_DEBUG: "line-tables-only",
    CARGO_PROFILE_RELEASE_STRIP: "debuginfo",
  };

  if (platform === "darwin") {
    result.CARGO_PROFILE_DEV_SPLIT_DEBUGINFO = "unpacked";
    result.CARGO_PROFILE_TEST_SPLIT_DEBUGINFO = "unpacked";
  }

  const hasSccache = options.hasSccache ?? false;
  if (hasSccache && !env.RUSTC_WRAPPER?.trim()) {
    result.RUSTC_WRAPPER = "sccache";
    result.SCCACHE_CACHE_SIZE =
      env.SCCACHE_CACHE_SIZE?.trim() || options.sccacheCacheSize || DEFAULT_SCCACHE_CACHE_SIZE;
  }

  return result;
}

function measureTreeStats(targetPath: string): {
  readonly bytes: number;
  readonly mtimeMs: number;
} {
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    return { bytes: 0, mtimeMs: stat.mtimeMs };
  }
  if (!stat.isDirectory()) {
    return { bytes: stat.size, mtimeMs: stat.mtimeMs };
  }
  let bytes = 0;
  let newestMtimeMs = stat.mtimeMs;
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const child = measureTreeStats(join(targetPath, entry.name));
    bytes += child.bytes;
    if (child.mtimeMs > newestMtimeMs) newestMtimeMs = child.mtimeMs;
  }
  return { bytes, mtimeMs: newestMtimeMs };
}

function isStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

export interface CargoTargetPruneOptions {
  readonly maxBytes?: number;
  readonly dryRun?: boolean;
}

export interface CargoTargetPruneResult {
  readonly targetDir: string;
  readonly existed: boolean;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly reclaimedBytes: number;
  readonly removedPaths: readonly string[];
  readonly dryRun: boolean;
}

const PRUNABLE_PROFILE_SUBDIRS = ["incremental", "build", "deps", ".fingerprint"] as const;

export function pruneCargoTargetDir(
  targetDir: string,
  options: CargoTargetPruneOptions = {},
): CargoTargetPruneResult {
  const resolvedTarget = resolve(targetDir);
  if (resolvedTarget === dirname(resolvedTarget)) {
    throw new Error(`Refusing to prune filesystem root: ${resolvedTarget}`);
  }
  const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? DEFAULT_CARGO_TARGET_MAX_BYTES));
  const dryRun = options.dryRun ?? false;

  if (!existsSync(resolvedTarget)) {
    return {
      targetDir: resolvedTarget,
      existed: false,
      beforeBytes: 0,
      afterBytes: 0,
      reclaimedBytes: 0,
      removedPaths: [],
      dryRun,
    };
  }

  const rootStat = lstatSync(resolvedTarget);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Cargo target directory must be a real directory: ${resolvedTarget}`);
  }

  const beforeBytes = measureTreeStats(resolvedTarget).bytes;
  if (beforeBytes <= maxBytes) {
    return {
      targetDir: resolvedTarget,
      existed: true,
      beforeBytes,
      afterBytes: beforeBytes,
      reclaimedBytes: 0,
      removedPaths: [],
      dryRun,
    };
  }

  const candidates: Array<{
    readonly path: string;
    readonly bytes: number;
    readonly mtimeMs: number;
    readonly priority: number;
  }> = [];

  for (const topEntry of readdirSync(resolvedTarget, { withFileTypes: true })) {
    if (topEntry.isSymbolicLink() || !topEntry.isDirectory()) continue;
    const topPath = join(resolvedTarget, topEntry.name);
    if (topEntry.name === "incremental") {
      const stats = measureTreeStats(topPath);
      candidates.push({ path: topPath, bytes: stats.bytes, mtimeMs: stats.mtimeMs, priority: 0 });
      continue;
    }

    let collectedNested = false;
    for (const sub of PRUNABLE_PROFILE_SUBDIRS) {
      const subPath = join(topPath, sub);
      if (!existsSync(subPath)) continue;
      const subStat = lstatSync(subPath);
      if (subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
      collectedNested = true;
      for (const leaf of readdirSync(subPath, { withFileTypes: true })) {
        const leafPath = join(subPath, leaf.name);
        const stats = measureTreeStats(leafPath);
        candidates.push({
          path: leafPath,
          bytes: stats.bytes,
          mtimeMs: stats.mtimeMs,
          priority: sub === "incremental" ? 0 : 1,
        });
      }
    }

    if (!collectedNested) {
      const stats = measureTreeStats(topPath);
      candidates.push({ path: topPath, bytes: stats.bytes, mtimeMs: stats.mtimeMs, priority: 2 });
    }
  }

  candidates.sort(
    (left, right) =>
      left.priority - right.priority ||
      left.mtimeMs - right.mtimeMs ||
      left.path.localeCompare(right.path),
  );

  let remainingBytes = beforeBytes;
  const removedPaths: string[] = [];

  for (const candidate of candidates) {
    if (remainingBytes <= maxBytes) break;
    if (!isStrictlyInside(resolvedTarget, candidate.path)) continue;
    if (!dryRun) {
      rmSync(candidate.path, { recursive: true, force: true });
    }
    removedPaths.push(candidate.path);
    remainingBytes = Math.max(0, remainingBytes - candidate.bytes);
  }

  const afterBytes = dryRun ? remainingBytes : measureTreeStats(resolvedTarget).bytes;
  return {
    targetDir: resolvedTarget,
    existed: true,
    beforeBytes,
    afterBytes,
    reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
    removedPaths,
    dryRun,
  };
}

function shellQuoteValue(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function main(argv: readonly string[]): void {
  const execSeparator = argv.indexOf("--");
  const flagArgs = execSeparator === -1 ? argv : argv.slice(0, execSeparator);
  const execArgs = execSeparator === -1 ? [] : argv.slice(execSeparator + 1);

  let mode: "print-env" | "prune" | "exec" = "print-env";
  let json = false;
  let dryRun = false;
  let targetDir: string | undefined;
  let maxBytes = DEFAULT_CARGO_TARGET_MAX_BYTES;

  for (let index = 0; index < flagArgs.length; index += 1) {
    const arg = flagArgs[index] ?? "";
    if (arg === "--print-env") {
      mode = "print-env";
      continue;
    }
    if (arg === "--prune") {
      mode = "prune";
      continue;
    }
    if (arg === "--exec") {
      mode = "exec";
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--target-dir") {
      const value = flagArgs[index + 1];
      if (!value) throw new Error("Missing value for --target-dir.");
      targetDir = value;
      index += 1;
      continue;
    }
    if (arg === "--max-mb") {
      const raw = Number(flagArgs[index + 1]);
      if (!Number.isFinite(raw) || raw < 0) throw new Error("Invalid value for --max-mb.");
      maxBytes = Math.floor(raw * 1024 * 1024);
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  const cargoEnv = buildLowStorageCargoEnv({
    targetDir,
    hasSccache: detectSccacheOnPath(),
  });

  if (mode === "print-env") {
    if (json) {
      console.log(JSON.stringify(cargoEnv, null, 2));
      return;
    }
    for (const [key, value] of Object.entries(cargoEnv)) {
      console.log(`export ${key}=${shellQuoteValue(value)}`);
    }
    return;
  }

  if (mode === "prune") {
    const result = pruneCargoTargetDir(cargoEnv.CARGO_TARGET_DIR!, { maxBytes, dryRun });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `${dryRun ? "[dry-run] " : ""}Cargo target ${result.targetDir}: ${(result.beforeBytes / (1024 * 1024)).toFixed(1)} MiB -> ${(result.afterBytes / (1024 * 1024)).toFixed(1)} MiB (${result.removedPaths.length} entries removed).`,
      );
    }
    return;
  }

  if (execArgs.length === 0) {
    throw new Error("Pass cargo arguments after '--' when using --exec.");
  }
  const run = spawnSync("cargo", execArgs, {
    stdio: "inherit",
    env: { ...process.env, ...cargoEnv },
  });
  process.exitCode = run.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
