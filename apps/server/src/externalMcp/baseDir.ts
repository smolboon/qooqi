import os from "node:os";
import path from "node:path";

export function resolveExternalMcpBaseDir(homeDir?: string): string {
  const configured = homeDir?.trim() || process.env.QOOQI_HOME?.trim();
  if (!configured) return path.join(os.homedir(), ".qooqi");
  if (configured === "~") return os.homedir();
  if (configured.startsWith(`~${path.sep}`) || configured.startsWith("~/")) {
    return path.resolve(os.homedir(), configured.slice(2));
  }
  return path.resolve(configured);
}
