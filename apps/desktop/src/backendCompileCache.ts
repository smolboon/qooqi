import * as FS from "node:fs";
import * as Path from "node:path";

export const BACKEND_COMPILE_CACHE_ENV = "QOOQI_BACKEND_COMPILE_CACHE";
export const BACKEND_COMPILE_CACHE_DISABLE_ENV = "QOOQI_DISABLE_COMPILE_CACHE";
export const DEFAULT_BACKEND_COMPILE_CACHE_MAX_BYTES = 128 * 1024 * 1024;

const CACHE_PARENT = Path.join("cache", "backend-compile");

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function resolveBackendCompileCacheDir(stateDir: string, appVersion: string): string {
  const version = appVersion.trim().replace(/[^A-Za-z0-9._-]+/g, "-") || "unknown";
  return Path.join(stateDir, CACHE_PARENT, version);
}

export function backendCompileCacheEnv(
  inherited: NodeJS.ProcessEnv,
  cacheDir: string,
): NodeJS.ProcessEnv {
  if (isTruthyFlag(inherited[BACKEND_COMPILE_CACHE_DISABLE_ENV])) {
    return { NODE_COMPILE_CACHE: undefined, [BACKEND_COMPILE_CACHE_ENV]: undefined };
  }
  if (inherited.NODE_COMPILE_CACHE?.trim()) {
    return { [BACKEND_COMPILE_CACHE_ENV]: undefined };
  }
  return { NODE_COMPILE_CACHE: cacheDir, [BACKEND_COMPILE_CACHE_ENV]: cacheDir };
}

interface CacheFileEntry {
  readonly path: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

async function collectCacheFiles(directory: string, out: CacheFileEntry[]): Promise<void> {
  let entries: FS.Dirent[];
  try {
    entries = await FS.promises.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = Path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectCacheFiles(fullPath, out);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const stat = await FS.promises.stat(fullPath);
      out.push({ path: fullPath, bytes: stat.size, mtimeMs: stat.mtimeMs });
    } catch {}
  }
}

export async function pruneBackendCompileCaches(
  cacheDir: string,
  options: { readonly maxBytes?: number } = {},
): Promise<void> {
  const parent = Path.dirname(cacheDir);
  const current = Path.basename(cacheDir);
  let entries: FS.Dirent[];
  try {
    entries = await FS.promises.readdir(parent, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && entry.name !== current)
      .map((entry) =>
        FS.promises
          .rm(Path.join(parent, entry.name), { recursive: true, force: true })
          .catch(() => undefined),
      ),
  );

  const maxBytes = options.maxBytes ?? DEFAULT_BACKEND_COMPILE_CACHE_MAX_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return;

  const files: CacheFileEntry[] = [];
  await collectCacheFiles(cacheDir, files);
  let totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  if (totalBytes <= maxBytes) return;

  files.sort((left, right) => left.mtimeMs - right.mtimeMs || left.path.localeCompare(right.path));
  for (const file of files) {
    if (totalBytes <= maxBytes) break;
    await FS.promises.rm(file.path, { force: true }).catch(() => undefined);
    totalBytes -= file.bytes;
  }
}
