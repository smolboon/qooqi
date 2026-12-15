import { access } from "node:fs/promises";
import { join } from "node:path";

/** Same answer as a `.git` existence check, without blocking the event loop. */
export function isGitRepository(cwd: string): Promise<boolean> {
  return access(join(cwd, ".git")).then(
    () => true,
    () => false,
  );
}
