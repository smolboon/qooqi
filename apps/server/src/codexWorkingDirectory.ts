import { stat } from "node:fs/promises";

/** A missing project cwd surfaces as spawn ENOENT (Node checks cwd before the binary); do not mistake it for a missing Codex install. */
export function formatMissingCodexWorkingDirectoryError(cwd: string): string {
  return `Project working directory no longer exists: ${cwd}. Relocate or reconnect the project in Qooqi.`;
}

export async function assertCodexWorkingDirectoryExists(cwd: string): Promise<void> {
  try {
    const stats = await stat(cwd);
    if (!stats.isDirectory()) {
      throw new Error(
        `Project working directory is not a directory: ${cwd}. Relocate or reconnect the project in Qooqi.`,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(formatMissingCodexWorkingDirectoryError(cwd), { cause: error });
    }
    throw error;
  }
}
