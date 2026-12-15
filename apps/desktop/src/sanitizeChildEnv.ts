// FILE: sanitizeChildEnv.ts
// Purpose: Strips AppImage runtime-injected variables before spawning child processes.
// Layer: Desktop process startup helper
// Exports: APPIMAGE_CHILD_STRIPPED_ENV_KEYS, sanitizeChildProcessEnv

/**
 * Environment variables injected by the AppImage runtime (`runtime.c`) for `AppRun`
 * itself. Passing them through to child shells, backend servers, provider CLIs, or
 * helper binaries can confuse multicall binaries (`ARGV0`) and working-directory
 * heuristics (`OWD`). `APPIMAGE` and `APPDIR` remain untouched on the Electron parent
 * process because `electron-updater` and AppImage desktop-entry sync read them.
 */
export const APPIMAGE_CHILD_STRIPPED_ENV_KEYS = ["ARGV0", "OWD"] as const;

/**
 * Returns a shallow copy of `env` with AppImage-injected `ARGV0` and `OWD` removed
 * on Linux. Never mutates the input environment object.
 */
export function sanitizeChildProcessEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env };
  if (platform === "linux") {
    for (const key of APPIMAGE_CHILD_STRIPPED_ENV_KEYS) {
      delete sanitized[key];
    }
  }
  return sanitized;
}
