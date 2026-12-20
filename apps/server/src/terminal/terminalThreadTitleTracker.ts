// FILE: terminalThreadTitleTracker.ts
// Purpose: Tracks per-terminal input buffers and emits safe one-shot thread title updates.
// Layer: Server terminal metadata helper
// Exports: TerminalThreadTitleTracker

import {
  consumeTerminalThreadTitleInput,
  isGenericTerminalThreadTitle,
} from "./terminalThreadTitle";

const MAX_TRACKED_TITLE_SESSIONS = 512;

function terminalTitleSessionKey(threadId: string, terminalId: string): string {
  return `${threadId}\u0000${terminalId}`;
}

export class TerminalThreadTitleTracker {
  private readonly bufferBySession = new Map<string, string>();

  reset(threadId: string, terminalId?: string | null): void {
    if (terminalId && terminalId.length > 0) {
      this.bufferBySession.delete(terminalTitleSessionKey(threadId, terminalId));
      return;
    }
    const prefix = `${threadId}\u0000`;
    for (const key of this.bufferBySession.keys()) {
      if (key.startsWith(prefix)) {
        this.bufferBySession.delete(key);
      }
    }
  }

  // Returns a safe title only when a submitted command should rename a generic thread.
  consumeWrite(input: {
    currentTitle: string | null | undefined;
    data: string;
    terminalId: string;
    threadId: string;
  }): string | null {
    const sessionKey = terminalTitleSessionKey(input.threadId, input.terminalId);
    const nextInputState = consumeTerminalThreadTitleInput(
      this.bufferBySession.get(sessionKey) ?? "",
      input.data,
    );

    if (nextInputState.buffer.length > 0) {
      this.bufferBySession.delete(sessionKey);
      this.bufferBySession.set(sessionKey, nextInputState.buffer);
      while (this.bufferBySession.size > MAX_TRACKED_TITLE_SESSIONS) {
        const oldest = this.bufferBySession.keys().next().value;
        if (oldest === undefined) break;
        this.bufferBySession.delete(oldest);
      }
    } else {
      this.bufferBySession.delete(sessionKey);
    }

    if (!nextInputState.title || !isGenericTerminalThreadTitle(input.currentTitle)) {
      return null;
    }
    return nextInputState.title;
  }
}
