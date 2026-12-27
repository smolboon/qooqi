import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellQuote } from "@qooqi/shared/shell";

export interface NodeExecutableLauncher {
  createInstance(directory: string, name: string, config: unknown): Promise<string>;
  dispose(): Promise<void>;
}

// POSIX shebangs split on spaces in process.execPath, and per-test executables trigger repeated macOS syspolicyd scans.
export async function createNodeExecutableLauncher(
  prefix: string,
  scriptSource: string,
): Promise<NodeExecutableLauncher> {
  const sharedDir = await mkdtemp(join(tmpdir(), prefix));
  const scriptPath = join(sharedDir, "entry.cjs");
  const launcherPath = join(sharedDir, "launcher");
  await writeFile(scriptPath, scriptSource);
  await writeFile(
    launcherPath,
    `#!/bin/sh\nFIXTURE_BIN="$0" exec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`,
  );
  await chmod(launcherPath, 0o755);
  return {
    async createInstance(directory, name, config) {
      await writeFile(join(directory, "config.json"), JSON.stringify(config));
      const linkPath = join(directory, name);
      await symlink(launcherPath, linkPath);
      return linkPath;
    },
    async dispose() {
      await rm(sharedDir, { recursive: true, force: true });
    },
  };
}
