import type { OrchestrationEvent, ThreadId } from "@qooqi/contracts";
import { makeCanvasLibraryStore } from "../canvasLibraryStore";
import { settleTurnStateFromSession } from "../orchestration/turnLifecycle";

/** The thread whose turn this orchestration event ends, if it ends one. */
export function canvasTurnEndedThread(event: OrchestrationEvent): ThreadId | null {
  if (event.type !== "thread.session-set") return null;
  return settleTurnStateFromSession(event.payload.session, "running") === null
    ? null
    : event.payload.threadId;
}

/** Clears the activity a thread's agent left on canvases once its turn has ended. */
export const endCanvasAgentTurn = (stateDir: string, threadId: ThreadId): number =>
  makeCanvasLibraryStore(stateDir).endAgentActivity(threadId);
