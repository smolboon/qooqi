import type { ThreadId } from "@qooqi/contracts";
import { dockTerminalScopeId } from "@qooqi/shared/terminalThreads";

// Right-dock terminals are a separate session set; the synthetic scope keeps xterm instances from colliding with drawer terminals.
export { DOCK_TERMINAL_SCOPE_PREFIX } from "@qooqi/shared/terminalThreads";

export function dockTerminalThreadId(hostThreadId: ThreadId): ThreadId {
  return dockTerminalScopeId(hostThreadId) as ThreadId;
}
