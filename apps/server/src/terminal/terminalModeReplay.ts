// FILE: terminalModeReplay.ts
// Purpose: Tracks live terminal modes so a fresh renderer can reattach with matching input state.
// Layer: Terminal infrastructure

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } =
  require("@xterm/headless") as typeof import("@xterm/headless");

export interface TerminalModeReplayTracker {
  feed(data: string): void;
  resize(cols: number, rows: number): void;
  buildPreamble(): string;
  dispose(): void;
}

type HeadlessTerminalInternals = {
  _core?: {
    _writeBuffer?: { writeSync(data: string | Uint8Array): void };
    coreService?: { isCursorHidden?: boolean };
    optionsService?: {
      rawOptions: { vtExtensions?: { kittyKeyboard?: boolean } };
    };
  };
};

const MAX_KITTY_KEYBOARD_STACK_DEPTH = 256;
const MAX_KITTY_PENDING_LENGTH = 128;

interface KittyKeyboardReplayState {
  flags: number;
  pendingSequence: string;
  stackRing: Int32Array;
  stackTop: number;
  stackSize: number;
}

function createKittyKeyboardReplayState(): KittyKeyboardReplayState {
  return {
    flags: 0,
    pendingSequence: "",
    stackRing: new Int32Array(MAX_KITTY_KEYBOARD_STACK_DEPTH),
    stackTop: 0,
    stackSize: 0,
  };
}

function pushKittyKeyboardFlags(state: KittyKeyboardReplayState, flags: number): void {
  state.stackRing[state.stackTop] = flags;
  state.stackTop = (state.stackTop + 1) & (MAX_KITTY_KEYBOARD_STACK_DEPTH - 1);
  if (state.stackSize < MAX_KITTY_KEYBOARD_STACK_DEPTH) {
    state.stackSize += 1;
  }
}

function popKittyKeyboardFlags(state: KittyKeyboardReplayState): number {
  if (state.stackSize === 0) return 0;
  state.stackSize -= 1;
  state.stackTop = (state.stackTop - 1) & (MAX_KITTY_KEYBOARD_STACK_DEPTH - 1);
  return state.stackRing[state.stackTop]!;
}

function clearKittyKeyboardStack(state: KittyKeyboardReplayState): void {
  state.stackTop = 0;
  state.stackSize = 0;
}

function parseKittyFlagsSlice(input: string, start: number, end: number): number {
  let value = 0;
  let hasDigit = false;
  for (let index = start; index < end; index += 1) {
    const code = input.charCodeAt(index);
    if (code === 0x3b) break; // ';'
    const digit = code - 0x30;
    if (digit < 0 || digit > 9) return 0;
    value = value * 10 + digit;
    hasDigit = true;
    if (!Number.isSafeInteger(value)) return 0;
  }
  return hasDigit && value > 0 ? value : 0;
}

function feedKittyKeyboardReplayState(state: KittyKeyboardReplayState, data: string): void {
  if (state.pendingSequence.length === 0 && !data.includes("\u001b") && !data.includes("\u009b")) {
    return;
  }
  const input = state.pendingSequence.length === 0 ? data : `${state.pendingSequence}${data}`;
  const len = input.length;
  const hasC1 = input.includes("\u009b");
  let pos = 0;

  while (pos < len) {
    let csiStart: number;
    if (!hasC1) {
      csiStart = input.indexOf("\u001b", pos);
      if (csiStart === -1) break;
    } else {
      const escIndex = input.indexOf("\u001b", pos);
      const c1Index = input.indexOf("\u009b", pos);
      if (escIndex === -1 && c1Index === -1) break;
      csiStart =
        escIndex === -1 ? c1Index : c1Index === -1 ? escIndex : Math.min(escIndex, c1Index);
    }

    let bodyStart: number;
    if (input.charCodeAt(csiStart) === 0x1b) {
      if (csiStart + 1 === len) {
        state.pendingSequence = "\u001b";
        return;
      }
      if (input.charCodeAt(csiStart + 1) !== 0x5b) {
        pos = csiStart + 1;
        continue;
      }
      bodyStart = csiStart + 2;
    } else {
      bodyStart = csiStart + 1;
    }

    if (bodyStart === len) {
      state.pendingSequence = input.slice(csiStart);
      return;
    }

    const command = input.charCodeAt(bodyStart);
    if (command !== 0x3e && command !== 0x3c && command !== 0x3d) {
      // Ordinary CSI sequence (e.g. SGR color codes) — never retain as Kitty tail.
      pos = bodyStart;
      continue;
    }

    let cursor = bodyStart + 1;
    while (cursor < len) {
      const code = input.charCodeAt(cursor);
      if ((code >= 0x30 && code <= 0x39) || code === 0x3b) {
        cursor += 1;
        continue;
      }
      break;
    }

    if (cursor === len) {
      state.pendingSequence = input.slice(csiStart, csiStart + MAX_KITTY_PENDING_LENGTH);
      return;
    }

    if (input.charCodeAt(cursor) === 0x75) {
      // Complete Kitty keyboard sequence ending in 'u'.
      if (command === 0x3e) {
        pushKittyKeyboardFlags(state, state.flags);
        state.flags = parseKittyFlagsSlice(input, bodyStart + 1, cursor);
      } else if (command === 0x3c) {
        state.flags = popKittyKeyboardFlags(state);
      } else {
        state.flags = parseKittyFlagsSlice(input, bodyStart + 1, cursor);
        clearKittyKeyboardStack(state);
      }
      pos = cursor + 1;
      continue;
    }

    pos = cursor;
  }

  state.pendingSequence = "";
}

export const __terminalModeReplayTesting = {
  createKittyKeyboardReplayState,
  feedKittyKeyboardReplayState,
  maxKittyStackDepth: MAX_KITTY_KEYBOARD_STACK_DEPTH,
};

export function createTerminalModeReplayTracker(
  cols: number,
  rows: number,
): TerminalModeReplayTracker {
  const terminal = new HeadlessTerminal({
    cols,
    rows,
    scrollback: 1,
    allowProposedApi: true,
  });
  const internals = terminal as unknown as HeadlessTerminalInternals;
  const rawOptions = internals._core?.optionsService?.rawOptions;
  const writeBuffer = internals._core?._writeBuffer;

  if (!rawOptions || typeof writeBuffer?.writeSync !== "function") {
    terminal.dispose();
    throw new Error("@xterm/headless internals unavailable for terminal mode replay");
  }

  rawOptions.vtExtensions = { kittyKeyboard: true };
  const kittyKeyboardState = createKittyKeyboardReplayState();

  return {
    feed(data) {
      feedKittyKeyboardReplayState(kittyKeyboardState, data);
      writeBuffer.writeSync(data);
    },
    resize(cols, rows) {
      if (terminal.cols === cols && terminal.rows === rows) return;
      terminal.resize(cols, rows);
    },
    buildPreamble() {
      const modes = terminal.modes;
      const parts: string[] = [];

      if (modes.applicationCursorKeysMode) parts.push("\u001b[?1h");
      if (modes.applicationKeypadMode) parts.push("\u001b[?66h");
      if (modes.bracketedPasteMode) parts.push("\u001b[?2004h");
      if (modes.insertMode) parts.push("\u001b[4h");
      if (modes.originMode) parts.push("\u001b[?6h");
      if (modes.reverseWraparoundMode) parts.push("\u001b[?45h");
      if (modes.sendFocusMode) parts.push("\u001b[?1004h");
      if (!modes.wraparoundMode) parts.push("\u001b[?7l");
      if (internals._core?.coreService?.isCursorHidden === true) parts.push("\u001b[?25l");

      // Do not replay mouse tracking modes. After app restart the TUI that
      // enabled mouse reporting may be gone, and reasserting it makes ordinary
      // mouse movement print raw escape sequences into the shell.

      if (kittyKeyboardState.flags > 0) {
        parts.push(`\u001b[=${kittyKeyboardState.flags};1u`);
      }

      return parts.join("");
    },
    dispose() {
      terminal.dispose();
    },
  };
}
