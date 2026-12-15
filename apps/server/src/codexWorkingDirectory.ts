import { stat } from "node:fs/promises";

/**
 * Missing project CWDs often surface as spawn ENOENT (Node/Effect access the
 * working directory before the binary). Callers must distinguish that from a
 * missing Codex installation so the UI can prompt relocate/reconnect.
 */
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
