import {
  type KeybindingCommand,
  type ResolvedKeybindingRule,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingsConfig,
  SPACE_JUMP_KEYBINDING_COMMANDS,
  type SpaceJumpKeybindingCommand,
  THREAD_JUMP_KEYBINDING_COMMANDS,
  type ThreadJumpKeybindingCommand,
  THREAD_TAB_JUMP_KEYBINDING_COMMANDS,
} from "@qooqi/contracts";
import { isKeyboardShortcutsHelpChord } from "@qooqi/shared/browserShortcuts";
import { isUnassignedKeybindingShortcut } from "@qooqi/shared/keybindingRules";
import { trackShortcutCommand } from "./lib/productAnalytics";
import { isMacPlatform, isWindowsPlatform } from "./lib/utils";

export interface ShortcutEventLike {
  type?: string;
  code?: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat?: boolean;
}

export interface ShortcutMatchContext {
  terminalFocus: boolean;
  terminalOpen: boolean;
  [key: string]: boolean;
}

interface ShortcutMatchOptions {
  platform?: string;
  context?: Partial<ShortcutMatchContext>;
}

interface ResolvedShortcutLabelOptions extends ShortcutMatchOptions {
  platform?: string;
}

function commandShortcut(
  key: string,
  overrides: Partial<Omit<KeybindingShortcut, "key">> = {},
): KeybindingShortcut {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    modKey: true,
    ...overrides,
  };
}

function whenIdentifier(name: string): KeybindingWhenNode {
  return { type: "identifier", name };
}

function whenNot(node: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "not", node };
}

function whenAnd(left: KeybindingWhenNode, right: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "and", left, right };
}

function whenOr(left: KeybindingWhenNode, right: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "or", left, right };
}

const whenNotTerminalFocus = whenNot(whenIdentifier("terminalFocus"));
// Cmd+1…9 is app navigation on macOS, including from a focused/full-width terminal.
// On Linux/Windows `mod` is Ctrl, so keep yielding the chord to the shell and to the
// terminal workspace's Ctrl+1/Ctrl+2 tabs while that surface is open.
const whenThreadJumpAvailable = whenOr(
  whenAnd(whenNotTerminalFocus, whenNot(whenIdentifier("terminalWorkspaceOpen"))),
  whenIdentifier("isMac"),
);
// App-level `mod` chords (new chat/terminal/provider chat/split, copy thread id) bind to
// `mod`, which is Cmd on macOS. xterm never forwards a Cmd-chord to the PTY, so a bare
// `!terminalFocus` guard silently dropped these chords whenever the terminal had focus
// — the chord did nothing instead of running the command. `|| isMac` lets them fire from
// the terminal on macOS while still yielding the chord to the shell on Linux/Windows,
// where `mod` is Ctrl and keys like Ctrl+N are real shell input that must pass through.
const whenModChordAllowed = whenOr(whenNotTerminalFocus, whenIdentifier("isMac"));

export const DEFAULT_SHORTCUT_FALLBACKS: ResolvedKeybindingsConfig = [
  {
    command: "thread.archive",
    shortcut: commandShortcut("a", { altKey: true, shiftKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "thread.snooze",
    shortcut: commandShortcut("s", { altKey: true, shiftKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "thread.markUnread",
    shortcut: commandShortcut("u", { altKey: true, shiftKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "sidechat.toggle",
    shortcut: commandShortcut("s", { altKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "rightDock.terminal",
    shortcut: commandShortcut("j", { altKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "sidebar.activity",
    shortcut: commandShortcut("u", { altKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "chat.attention.next",
    shortcut: commandShortcut("a", { altKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "sidebar.addProject",
    shortcut: commandShortcut("o", { shiftKey: true }),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "sidebar.importThread",
    shortcut: commandShortcut("i"),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "chat.new",
    shortcut: commandShortcut("n"),
    whenAst: whenModChordAllowed,
  },
  {
    command: "chat.newLatestProject",
    shortcut: commandShortcut("n", { shiftKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "chat.newClaude",
    shortcut: commandShortcut("c", { altKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "chat.newChat",
    shortcut: commandShortcut("n", { altKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "chat.newTerminal",
    shortcut: commandShortcut("t", { shiftKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "chat.newCodex",
    shortcut: commandShortcut("x", { altKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "chat.newCursor",
    shortcut: commandShortcut("r", { altKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "chat.split",
    shortcut: commandShortcut("\\"),
    whenAst: whenModChordAllowed,
  },
  // Installed-app only (Electron / standalone PWA). Browsers reserve Ctrl+Tab and
  // Ctrl+Shift+Tab for tab switching and won't deliver them to the page, so the
  // recent-view switcher does not open in a normal browser tab. Uses literal Ctrl
  // (not mod) on purpose so it stays Ctrl+Tab on macOS too, matching Arc/Helium.
  // This intentionally ignores terminal focus; the chat route captures the chord
  // before xterm can pass it through to the shell.
  {
    command: "view.recent.next",
    shortcut: commandShortcut("tab", { ctrlKey: true, modKey: false }),
  },
  {
    command: "view.recent.previous",
    shortcut: commandShortcut("tab", { ctrlKey: true, shiftKey: true, modKey: false }),
  },
  {
    command: "modelPicker.toggle",
    shortcut: commandShortcut("m", { shiftKey: true }),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "model.next",
    shortcut: commandShortcut("]", { altKey: true, modKey: false }),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "model.previous",
    shortcut: commandShortcut("[", { altKey: true, modKey: false }),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "model.effort.next",
    shortcut: commandShortcut("tab", { shiftKey: true, modKey: false }),
    whenAst: whenIdentifier("composerFocus"),
  },
  {
    command: "traitsPicker.toggle",
    shortcut: commandShortcut("e", { shiftKey: true }),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "diff.change.next",
    shortcut: commandShortcut("arrowdown", { altKey: true, modKey: false }),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "diff.change.previous",
    shortcut: commandShortcut("arrowup", { altKey: true, modKey: false }),
    whenAst: whenNotTerminalFocus,
  },
  // Cmd-only instead of mod so Ctrl+L remains available to shells on non-macOS.
  {
    command: "composer.focus.toggle",
    shortcut: commandShortcut("l", { metaKey: true, modKey: false }),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "chat.find",
    shortcut: commandShortcut("f"),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "search.files",
    shortcut: commandShortcut("p"),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "search.content",
    shortcut: commandShortcut("f", { shiftKey: true }),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "settings.usage",
    shortcut: commandShortcut("u", { shiftKey: true }),
    whenAst: whenNotTerminalFocus,
  },
  // Cmd+Ctrl+P on macOS. On Windows/Linux the literal chord would require the
  // Super/Windows key, which window managers routinely swallow before it reaches
  // the app, so those platforms get Ctrl+Alt+P instead (see the sibling entry below).
  {
    command: "git.commitAndPush",
    shortcut: commandShortcut("p", { metaKey: true, ctrlKey: true, modKey: false }),
    whenAst: whenAnd(whenNotTerminalFocus, whenIdentifier("isMac")),
  },
  {
    command: "git.commitAndPush",
    shortcut: commandShortcut("p", { ctrlKey: true, altKey: true, modKey: false }),
    whenAst: whenAnd(whenNotTerminalFocus, whenNot(whenIdentifier("isMac"))),
  },
  // Open thread tabs, browser-style; see the server defaults for why the chords differ.
  {
    command: "threadTab.next",
    shortcut: commandShortcut("arrowright", { ctrlKey: true }),
    whenAst: whenIdentifier("isMac"),
  },
  {
    command: "threadTab.previous",
    shortcut: commandShortcut("arrowleft", { ctrlKey: true }),
    whenAst: whenIdentifier("isMac"),
  },
  {
    command: "threadTab.next",
    shortcut: commandShortcut("pagedown", { ctrlKey: true, modKey: false }),
    whenAst: whenAnd(whenNotTerminalFocus, whenNot(whenIdentifier("isMac"))),
  },
  {
    command: "threadTab.previous",
    shortcut: commandShortcut("pageup", { ctrlKey: true, modKey: false }),
    whenAst: whenAnd(whenNotTerminalFocus, whenNot(whenIdentifier("isMac"))),
  },
  // Terminal focus keeps mod+w for terminal.close and the workspace keeps it for
  // closeActive; everywhere else it closes the active open-thread tab.
  {
    command: "threadTab.close",
    shortcut: commandShortcut("w"),
    whenAst: whenAnd(whenNotTerminalFocus, whenNot(whenIdentifier("terminalWorkspaceOpen"))),
  },
  // Numbered space jumps target the switcher's visual tab order (mod+alt+1 = Void).
  // Same guard as the creation chords: Cmd+Alt never reaches the PTY on macOS, while
  // Ctrl+Alt+digit doubles as AltGr input on Linux/Windows and must yield to terminals.
  ...SPACE_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
    command,
    shortcut: commandShortcut(String(index + 1), { altKey: true }),
    whenAst: whenModChordAllowed,
  })),
  {
    command: "thread.jump.1",
    shortcut: commandShortcut("1"),
    whenAst: whenThreadJumpAvailable,
  },
  {
    command: "thread.jump.2",
    shortcut: commandShortcut("2"),
    whenAst: whenThreadJumpAvailable,
  },
  {
    command: "thread.jump.3",
    shortcut: commandShortcut("3"),
    whenAst: whenThreadJumpAvailable,
  },
  {
    command: "thread.jump.4",
    shortcut: commandShortcut("4"),
    whenAst: whenThreadJumpAvailable,
  },
  {
    command: "thread.jump.5",
    shortcut: commandShortcut("5"),
    whenAst: whenThreadJumpAvailable,
  },
  {
    command: "thread.jump.6",
    shortcut: commandShortcut("6"),
    whenAst: whenThreadJumpAvailable,
  },
  {
    command: "thread.jump.7",
    shortcut: commandShortcut("7"),
    whenAst: whenThreadJumpAvailable,
  },
  {
    command: "thread.jump.8",
    shortcut: commandShortcut("8"),
    whenAst: whenThreadJumpAvailable,
  },
  {
    command: "thread.jump.9",
    shortcut: commandShortcut("9"),
    whenAst: whenThreadJumpAvailable,
  },
  {
    command: "thread.copyId",
    shortcut: commandShortcut("c", { shiftKey: true }),
    whenAst: whenModChordAllowed,
  },
  {
    command: "terminal.workspace.newFullWidth",
    shortcut: commandShortcut("j", { shiftKey: true }),
  },
  {
    command: "terminal.workspace.closeActive",
    shortcut: commandShortcut("w"),
    whenAst: whenIdentifier("terminalWorkspaceOpen"),
  },
  {
    command: "terminal.workspace.terminal",
    shortcut: commandShortcut("1", { ctrlKey: true, modKey: false }),
    whenAst: whenIdentifier("terminalWorkspaceOpen"),
  },
  {
    command: "terminal.workspace.chat",
    shortcut: commandShortcut("2", { ctrlKey: true, modKey: false }),
    whenAst: whenIdentifier("terminalWorkspaceOpen"),
  },
  // Mirrors the server defaults: Mod+S toggles the sidebar, except inside the code
  // editor (where it saves) and inside a terminal on Windows/Linux (Ctrl+S is shell
  // input; macOS keeps the chord since Cmd never reaches the PTY).
  {
    command: "sidebar.toggle",
    shortcut: commandShortcut("b"),
    whenAst: whenNotTerminalFocus,
  },
  {
    command: "sidebar.toggle",
    shortcut: commandShortcut("s"),
    whenAst: whenAnd(
      whenNot(whenIdentifier("editorFocus")),
      whenOr(whenNotTerminalFocus, whenIdentifier("isMac")),
    ),
  },
  {
    command: "editor.file.save",
    shortcut: commandShortcut("s"),
    whenAst: whenIdentifier("editorFocus"),
  },
  // In-app code editor; mirrors the server defaults. F-keys take no `mod`, so they are
  // the same chord on every platform. Go to symbol, Go to line and Show problems ship
  // unassigned.
  ...(
    [
      ["editor.commands", "f1", false],
      ["editor.rename", "f2", false],
      ["editor.goToDefinition", "f12", false],
      ["editor.findReferences", "f12", true],
      ["editor.debug.start", "f5", false],
      ["editor.debug.stop", "f5", true],
      ["editor.debug.toggleBreakpoint", "f9", false],
      ["editor.debug.stepOver", "f10", false],
      ["editor.debug.stepInto", "f11", false],
      ["editor.debug.stepOut", "f11", true],
    ] as const
  ).map(([command, key, shiftKey]) => ({
    command,
    shortcut: commandShortcut(key, { shiftKey, modKey: false }),
    whenAst: whenNotTerminalFocus,
  })),
  {
    command: "editor.quickFix",
    shortcut: commandShortcut("."),
    whenAst: whenNotTerminalFocus,
  },
];

const TERMINAL_WORD_BACKWARD = "\u001bb";
const TERMINAL_WORD_FORWARD = "\u001bf";
const TERMINAL_LINE_START = "\u0001";
const TERMINAL_LINE_END = "\u0005";
const EVENT_CODE_KEY_ALIAS: Readonly<Record<string, string>> = {
  // Option+Space reports a non-breaking space on macOS, so match it by physical key.
  Space: " ",
  BracketLeft: "[",
  BracketRight: "]",
  Digit0: "0",
  Digit1: "1",
  Digit2: "2",
  Digit3: "3",
  Digit4: "4",
  Digit5: "5",
  Digit6: "6",
  Digit7: "7",
  Digit8: "8",
  Digit9: "9",
  KeyA: "a",
  KeyB: "b",
  KeyC: "c",
  KeyD: "d",
  KeyE: "e",
  KeyF: "f",
  KeyG: "g",
  KeyH: "h",
  KeyI: "i",
  KeyJ: "j",
  KeyK: "k",
  KeyL: "l",
  KeyM: "m",
  KeyN: "n",
  KeyO: "o",
  KeyP: "p",
  KeyQ: "q",
  KeyR: "r",
  KeyS: "s",
  KeyT: "t",
  KeyU: "u",
  KeyV: "v",
  KeyW: "w",
  KeyX: "x",
  KeyY: "y",
  KeyZ: "z",
};

interface IndexedFallbackBinding {
  readonly index: number;
  readonly binding: ResolvedKeybindingRule;
}

const DEFAULT_FALLBACK_COMMANDS = new Set<KeybindingCommand>();
const DEFAULT_FALLBACK_FIRST_BY_COMMAND = new Map<KeybindingCommand, ResolvedKeybindingRule>();
// Stored in descending original-index order to mirror reverse-scan precedence.
const DEFAULT_FALLBACKS_BY_KEY = new Map<string, IndexedFallbackBinding[]>();

for (let index = 0; index < DEFAULT_SHORTCUT_FALLBACKS.length; index += 1) {
  const binding = DEFAULT_SHORTCUT_FALLBACKS[index]!;
  DEFAULT_FALLBACK_COMMANDS.add(binding.command);
  if (!DEFAULT_FALLBACK_FIRST_BY_COMMAND.has(binding.command)) {
    DEFAULT_FALLBACK_FIRST_BY_COMMAND.set(binding.command, binding);
  }
}
for (let index = DEFAULT_SHORTCUT_FALLBACKS.length - 1; index >= 0; index -= 1) {
  const binding = DEFAULT_SHORTCUT_FALLBACKS[index]!;
  if (
    isUnassignedKeybindingShortcut(binding.shortcut) ||
    binding.command.startsWith("terminal.split")
  ) {
    continue;
  }
  let bucket = DEFAULT_FALLBACKS_BY_KEY.get(binding.shortcut.key);
  if (!bucket) {
    bucket = [];
    DEFAULT_FALLBACKS_BY_KEY.set(binding.shortcut.key, bucket);
  }
  bucket.push({ index, binding });
}

const THREAD_JUMP_COMMAND_SET = new Set<string>(THREAD_JUMP_KEYBINDING_COMMANDS);
const THREAD_JUMP_INDEX_BY_COMMAND = new Map<string, number>(
  THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => [command, index]),
);
const SPACE_JUMP_INDEX_BY_COMMAND = new Map<string, number>(
  SPACE_JUMP_KEYBINDING_COMMANDS.map((command, index) => [command, index]),
);
const THREAD_TAB_JUMP_INDEX_BY_COMMAND = new Map<string, number>(
  THREAD_TAB_JUMP_KEYBINDING_COMMANDS.map((command, index) => [command, index]),
);

/**
 * The layout-independent key a physical key matches as, or null for keys that are
 * only matched by the character they produce.
 */
export function shortcutKeyFromEventCode(code: string | undefined): string | null {
  return (code ? EVENT_CODE_KEY_ALIAS[code] : undefined) ?? null;
}

/**
 * A rule that only records that its command was left without a shortcut. It keeps the
 * command "configured" so the fallback table below does not bring a default back, and
 * it is never a binding itself.
 */
export function isUnassignedKeybinding(binding: Pick<ResolvedKeybindingRule, "shortcut">): boolean {
  return isUnassignedKeybindingShortcut(binding.shortcut);
}

let dispatchSuspensions = 0;

/**
 * Stops every shortcut from resolving until the returned function is called. The
 * shortcut recorder holds this while open, so the keys being recorded reach it instead
 * of running the command they are currently bound to.
 */
export function suspendShortcutDispatch(): () => void {
  dispatchSuspensions += 1;
  let resumed = false;
  return () => {
    if (resumed) return;
    resumed = true;
    dispatchSuspensions -= 1;
  };
}

/** True while a shortcut recorder holds the keyboard. */
export function isShortcutDispatchSuspended(): boolean {
  return dispatchSuspensions > 0;
}

/** Decides whether a surface owns one key press (its target, its chord). */
export type ShortcutClaim = (event: KeyboardEvent) => boolean;
const shortcutClaims = new Set<ShortcutClaim>();

/**
 * Lets a focused surface keep the chords it handles itself from the app's shortcuts, which
 * listen on the window and see every key first. While the claim says yes for a press, no
 * binding or fixed shortcut resolves for it, so the press reaches the surface (the canvas
 * editor's ⌘B bolds text instead of toggling the sidebar). Returns the release.
 */
export function claimShortcuts(claim: ShortcutClaim): () => void {
  shortcutClaims.add(claim);
  return () => {
    shortcutClaims.delete(claim);
  };
}

/** True when a surface claimed this key press (see {@link claimShortcuts}). */
export function isShortcutClaimed(event: ShortcutEventLike): boolean {
  if (shortcutClaims.size === 0 || typeof KeyboardEvent === "undefined") return false;
  if (!(event instanceof KeyboardEvent)) return false;
  for (const claim of shortcutClaims) if (claim(event)) return true;
  return false;
}

function normalizeEventKey(key: string): string {
  const normalized = key.toLowerCase();
  if (normalized === "esc") return "escape";
  if (normalized === "{") return "[";
  if (normalized === "}") return "]";
  return normalized;
}

function isAsciiLowerAlnumChar(value: string): boolean {
  if (value.length !== 1) return false;
  const code = value.charCodeAt(0);
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

/**
 * Secondary layout-independent key a press can match as, or null. A typed letter or digit
 * matches only as itself (so AZERTY's Q typing "a" never fires two bindings); anything else,
 * such as "ß" from Option+S or "!" from Shift+1, also matches as its physical key alias.
 */
function resolveEventAliasKey(event: ShortcutEventLike, primaryKey: string): string | null {
  if (isAsciiLowerAlnumChar(primaryKey)) return null;
  return (event.code ? EVENT_CODE_KEY_ALIAS[event.code] : undefined) ?? null;
}

function matchesShortcutModifiersForPlatform(
  event: ShortcutEventLike,
  shortcut: KeybindingShortcut,
  useMetaForMod: boolean,
): boolean {
  const expectedMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const expectedCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  return (
    event.metaKey === expectedMeta &&
    event.ctrlKey === expectedCtrl &&
    event.shiftKey === shortcut.shiftKey &&
    event.altKey === shortcut.altKey
  );
}

let cachedMacPlatformInput: string | undefined;
let cachedMacPlatformResult = false;

function isMacPlatformCached(platform: string): boolean {
  if (platform === cachedMacPlatformInput) {
    return cachedMacPlatformResult;
  }
  const result = isMacPlatform(platform);
  cachedMacPlatformInput = platform;
  cachedMacPlatformResult = result;
  return result;
}

/** Whether a key press is exactly `shortcut`, with the same rules as every binding. */
export function matchesShortcut(
  event: ShortcutEventLike,
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): boolean {
  if (!matchesShortcutModifiersForPlatform(event, shortcut, isMacPlatformCached(platform)))
    return false;
  const primaryKey = normalizeEventKey(event.key);
  if (shortcut.key === primaryKey) return true;
  const aliasKey = resolveEventAliasKey(event, primaryKey);
  return aliasKey !== null && shortcut.key === aliasKey;
}

function resolvePlatform(options: ShortcutMatchOptions | undefined): string {
  return options?.platform ?? navigator.platform;
}

function resolveContextForPlatform(
  options: ShortcutMatchOptions | undefined,
  useMetaForMod: boolean,
): ShortcutMatchContext {
  // `isMac` is derived from the resolved platform so `when` clauses can gate on it
  // (e.g. `whenModChordAllowed`) without every dispatch site having to thread the flag
  // through `context`. An explicit `context.isMac` still wins via the spread below.
  return {
    terminalFocus: false,
    terminalOpen: false,
    isMac: useMetaForMod,
    ...options?.context,
  };
}

export function evaluateWhenNode(
  node: KeybindingWhenNode,
  context: Readonly<Record<string, boolean>>,
): boolean {
  switch (node.type) {
    case "identifier":
      if (node.name === "true") return true;
      if (node.name === "false") return false;
      return Boolean(context[node.name]);
    case "not":
      return !evaluateWhenNode(node.node, context);
    case "and":
      return evaluateWhenNode(node.left, context) && evaluateWhenNode(node.right, context);
    case "or":
      return evaluateWhenNode(node.left, context) || evaluateWhenNode(node.right, context);
  }
}

function matchesWhenClause(
  whenAst: KeybindingWhenNode | undefined,
  context: ShortcutMatchContext,
): boolean {
  if (!whenAst) return true;
  return evaluateWhenNode(whenAst, context);
}

function shortcutConflictKeyForPlatform(
  shortcut: KeybindingShortcut,
  useMetaForMod: boolean,
): string {
  const metaKey = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const ctrlKey = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  return `${shortcut.key}|${metaKey ? "meta" : ""}|${ctrlKey ? "ctrl" : ""}|${shortcut.shiftKey ? "shift" : ""}|${shortcut.altKey ? "alt" : ""}`;
}

/** Identity of the physical chord a shortcut resolves to on `platform`. */
export function shortcutConflictKey(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): string {
  return shortcutConflictKeyForPlatform(shortcut, isMacPlatformCached(platform));
}

function isCommandConfigured(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
): boolean {
  for (let i = 0; i < keybindings.length; i += 1) {
    if (keybindings[i]?.command === command) {
      return true;
    }
  }
  return false;
}

function findEffectiveShortcutForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): KeybindingShortcut | null {
  return findEffectiveKeybindingForCommand(keybindings, command, options)?.shortcut ?? null;
}

export function findEffectiveKeybindingForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): ResolvedKeybindingRule | null {
  if (command.startsWith("terminal.split")) {
    return null;
  }
  let hasTarget = false;
  for (let i = 0; i < keybindings.length; i += 1) {
    const binding = keybindings[i];
    if (binding && binding.command === command && !isUnassignedKeybinding(binding)) {
      hasTarget = true;
      break;
    }
  }
  if (!hasTarget) {
    return null;
  }

  const useMetaForMod = isMacPlatformCached(resolvePlatform(options));
  const context = resolveContextForPlatform(options, useMetaForMod);
  const claimedShortcuts = new Set<string>();

  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const binding = keybindings[index];
    // Retired split bindings must not consume shell shortcuts from older configs.
    if (!binding || isUnassignedKeybinding(binding) || binding.command.startsWith("terminal.split"))
      continue;
    if (!matchesWhenClause(binding.whenAst, context)) continue;

    const conflictKey = shortcutConflictKeyForPlatform(binding.shortcut, useMetaForMod);
    if (claimedShortcuts.has(conflictKey)) {
      continue;
    }

    claimedShortcuts.add(conflictKey);
    if (binding.command === command) {
      return binding;
    }
  }

  return null;
}

function findEffectiveFallbackKeybindingForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): ResolvedKeybindingRule | null {
  if (
    command.startsWith("terminal.split") ||
    !DEFAULT_FALLBACK_COMMANDS.has(command) ||
    isCommandConfigured(keybindings, command)
  ) {
    return null;
  }
  const configuredCommands = new Set<KeybindingCommand>();
  for (let i = 0; i < keybindings.length; i += 1) {
    const binding = keybindings[i];
    if (binding) configuredCommands.add(binding.command);
  }
  const useMetaForMod = isMacPlatformCached(resolvePlatform(options));
  const context = resolveContextForPlatform(options, useMetaForMod);
  const claimedShortcuts = new Set<string>();

  for (let index = DEFAULT_SHORTCUT_FALLBACKS.length - 1; index >= 0; index -= 1) {
    const binding = DEFAULT_SHORTCUT_FALLBACKS[index];
    if (
      !binding ||
      configuredCommands.has(binding.command) ||
      isUnassignedKeybinding(binding) ||
      binding.command.startsWith("terminal.split")
    ) {
      continue;
    }
    if (!matchesWhenClause(binding.whenAst, context)) continue;

    const conflictKey = shortcutConflictKeyForPlatform(binding.shortcut, useMetaForMod);
    if (claimedShortcuts.has(conflictKey)) {
      continue;
    }

    claimedShortcuts.add(conflictKey);
    if (binding.command === command) {
      return binding;
    }
  }

  return null;
}

export function resolveKeybindingForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): ResolvedKeybindingRule | null {
  return (
    findEffectiveKeybindingForCommand(keybindings, command, options) ??
    findEffectiveFallbackKeybindingForCommand(keybindings, command, options)
  );
}

export function formatKeybindingWhenExpression(node: KeybindingWhenNode | undefined): string {
  if (!node) return "";
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!(${formatKeybindingWhenExpression(node.node)})`;
    case "and":
      return `(${formatKeybindingWhenExpression(node.left)} && ${formatKeybindingWhenExpression(node.right)})`;
    case "or":
      return `(${formatKeybindingWhenExpression(node.left)} || ${formatKeybindingWhenExpression(node.right)})`;
  }
}

function matchesCommandShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): boolean {
  // Probing whether a key matches one command is not a use of it.
  return (
    dispatchSuspensions === 0 &&
    resolveShortcutCommandUntracked(event, keybindings, options) === command
  );
}

export function resolveShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): string | null {
  if (dispatchSuspensions > 0 || isShortcutClaimed(event)) return null;
  const command = resolveShortcutCommandUntracked(event, keybindings, options);
  if (command !== null && typeof event === "object" && event !== null) {
    trackShortcutCommand(event, command);
  }
  return command;
}

function resolveShortcutCommandUntracked(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): string | null {
  const useMetaForMod = isMacPlatformCached(resolvePlatform(options));
  const primaryKey = normalizeEventKey(event.key);
  const aliasKey = resolveEventAliasKey(event, primaryKey);
  let context: ShortcutMatchContext | null = null;
  const getContext = (): ShortcutMatchContext =>
    (context ??= resolveContextForPlatform(options, useMetaForMod));

  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const binding = keybindings[index];
    if (!binding) continue;
    const shortcut = binding.shortcut;
    if (shortcut.key !== primaryKey && shortcut.key !== aliasKey) continue;
    // Retired split bindings must not consume shell shortcuts from older configs.
    if (isUnassignedKeybinding(binding) || binding.command.startsWith("terminal.split")) continue;
    if (!matchesShortcutModifiersForPlatform(event, shortcut, useMetaForMod)) continue;
    if (binding.whenAst && !evaluateWhenNode(binding.whenAst, getContext())) continue;
    return binding.command;
  }

  const primaryBucket = DEFAULT_FALLBACKS_BY_KEY.get(primaryKey);
  const aliasBucket =
    aliasKey !== null && aliasKey !== primaryKey
      ? DEFAULT_FALLBACKS_BY_KEY.get(aliasKey)
      : undefined;
  if (!primaryBucket && !aliasBucket) {
    return null;
  }

  const findBestInBucket = (
    bucket: readonly IndexedFallbackBinding[],
    minIndex: number,
  ): IndexedFallbackBinding | null => {
    for (let i = 0; i < bucket.length; i += 1) {
      const entry = bucket[i]!;
      if (entry.index <= minIndex) break;
      const binding = entry.binding;
      if (!matchesShortcutModifiersForPlatform(event, binding.shortcut, useMetaForMod)) continue;
      if (isCommandConfigured(keybindings, binding.command)) continue;
      if (binding.whenAst && !evaluateWhenNode(binding.whenAst, getContext())) continue;
      return entry;
    }
    return null;
  };

  const bestPrimary = primaryBucket ? findBestInBucket(primaryBucket, -1) : null;
  const bestAlias = aliasBucket
    ? findBestInBucket(aliasBucket, bestPrimary ? bestPrimary.index : -1)
    : null;
  return (bestAlias ?? bestPrimary)?.binding.command ?? null;
}

function formatShortcutKeyLabel(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1) return key.toUpperCase();
  if (key === "escape") return "Esc";
  if (key === "arrowup") return "Up";
  if (key === "arrowdown") return "Down";
  if (key === "arrowleft") return "Left";
  if (key === "arrowright") return "Right";
  if (key === "pageup") return "PgUp";
  if (key === "pagedown") return "PgDn";
  return key.slice(0, 1).toUpperCase() + key.slice(1);
}

export function formatShortcutLabel(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): string {
  const keyLabel = formatShortcutKeyLabel(shortcut.key);
  const useMetaForMod = isMacPlatformCached(platform);
  const showMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const showCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  const showAlt = shortcut.altKey;
  const showShift = shortcut.shiftKey;

  if (useMetaForMod) {
    return `${showCtrl ? "\u2303" : ""}${showAlt ? "\u2325" : ""}${showShift ? "\u21e7" : ""}${showMeta ? "\u2318" : ""}${keyLabel}`;
  }

  const parts: string[] = [];
  if (showCtrl) parts.push("Ctrl");
  if (showAlt) parts.push("Alt");
  if (showShift) parts.push("Shift");
  if (showMeta) parts.push("Meta");
  parts.push(keyLabel);
  return parts.join("+");
}

function isModifierSymbolCode(code: number): boolean {
  return (
    code === 0x2318 /* ⌘ */ ||
    code === 0x2325 /* ⌥ */ ||
    code === 0x2303 /* ⌃ */ ||
    code === 0x21e7 /* ⇧ */
  );
}

export function splitShortcutLabel(shortcutLabel: string): string[] {
  // macOS labels are symbols with the key last ("⇧⌘K", "⌘+"); the rest are joined with
  // "+" ("Ctrl+Shift+K"), where a trailing "++" is the plus key itself.
  const len = shortcutLabel.length;
  let firstModifierIndex = -1;
  for (let i = 0; i < len; i += 1) {
    if (isModifierSymbolCode(shortcutLabel.charCodeAt(i))) {
      firstModifierIndex = i;
      break;
    }
  }
  if (firstModifierIndex === -1) {
    if (!shortcutLabel.includes("+")) {
      return [shortcutLabel];
    }
    const plusKey = shortcutLabel === "+" || shortcutLabel.endsWith("++");
    const raw = plusKey ? shortcutLabel.slice(0, -1) : shortcutLabel;
    const parts: string[] = [];
    let segmentStart = 0;
    while (segmentStart <= raw.length) {
      const plusIndex = raw.indexOf("+", segmentStart);
      const segmentEnd = plusIndex === -1 ? raw.length : plusIndex;
      const trimmed = raw.slice(segmentStart, segmentEnd).trim();
      if (trimmed.length > 0) parts.push(trimmed);
      if (plusIndex === -1) break;
      segmentStart = plusIndex + 1;
    }
    if (plusKey) parts.push("+");
    return parts;
  }

  const modifiers: string[] = [];
  let keyStart = -1;
  let keyEnd = -1;
  let fragmentedKey: string | null = null;
  for (let i = 0; i < len; i += 1) {
    const code = shortcutLabel.charCodeAt(i);
    if (isModifierSymbolCode(code)) {
      modifiers.push(shortcutLabel[i]!);
      if (keyStart !== -1 && fragmentedKey === null) {
        fragmentedKey = shortcutLabel.slice(keyStart, keyEnd);
        keyStart = -1;
      }
    } else if (fragmentedKey !== null) {
      fragmentedKey += shortcutLabel[i]!;
    } else {
      if (keyStart === -1) keyStart = i;
      keyEnd = i + 1;
    }
  }
  const key = (
    fragmentedKey !== null
      ? fragmentedKey
      : keyStart === -1
        ? ""
        : shortcutLabel.slice(keyStart, keyEnd)
  ).trim();
  if (key.length > 0) modifiers.push(key);
  return modifiers;
}

export function shortcutLabelForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: string | ResolvedShortcutLabelOptions,
): string | null {
  const resolvedOptions =
    typeof options === "string"
      ? ({ platform: options } satisfies ResolvedShortcutLabelOptions)
      : options;
  const platform = resolvePlatform(resolvedOptions);
  const contextProvided = resolvedOptions?.context !== undefined;

  if (!contextProvided) {
    // Honor platform-gated `when` clauses (e.g. `isMac` / `!isMac`) using default
    // focus flags so labels stay correct without a full UI context.
    const platformAware = findEffectiveShortcutForCommand(keybindings, command, { platform });
    if (platformAware) {
      return formatShortcutLabel(platformAware, platform);
    }
    // Fall back to the last binding ignoring `when` so focus-gated chords
    // (e.g. terminal-only) still surface a label in chrome affordances.
    let commandConfigured = false;
    for (let index = keybindings.length - 1; index >= 0; index -= 1) {
      const binding = keybindings[index];
      if (!binding || binding.command !== command) continue;
      commandConfigured = true;
      if (isUnassignedKeybinding(binding)) continue;
      return formatShortcutLabel(binding.shortcut, platform);
    }
    if (commandConfigured) {
      return null;
    }
    const fallback = DEFAULT_FALLBACK_FIRST_BY_COMMAND.get(command);
    return fallback ? formatShortcutLabel(fallback.shortcut, platform) : null;
  }

  const shortcut = findEffectiveShortcutForCommand(keybindings, command, resolvedOptions);
  if (shortcut) {
    return formatShortcutLabel(shortcut, platform);
  }

  const fallbackShortcut = findEffectiveFallbackKeybindingForCommand(
    keybindings,
    command,
    resolvedOptions,
  )?.shortcut;
  return fallbackShortcut ? formatShortcutLabel(fallbackShortcut, platform) : null;
}

export function threadJumpCommandForIndex(index: number): ThreadJumpKeybindingCommand | null {
  return THREAD_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function threadJumpIndexFromCommand(command: string): number | null {
  return THREAD_JUMP_INDEX_BY_COMMAND.get(command) ?? null;
}

export function spaceJumpCommandForIndex(index: number): SpaceJumpKeybindingCommand | null {
  return SPACE_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function spaceJumpIndexFromCommand(command: string): number | null {
  return SPACE_JUMP_INDEX_BY_COMMAND.get(command) ?? null;
}

export function threadTabJumpIndexFromCommand(command: string): number | null {
  return THREAD_TAB_JUMP_INDEX_BY_COMMAND.get(command) ?? null;
}

export function shouldShowThreadJumpHints(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  if (dispatchSuspensions > 0) return false;
  const useMetaForMod = isMacPlatformCached(resolvePlatform(options));
  const matchesDefaultMod =
    event.metaKey === useMetaForMod &&
    event.ctrlKey === !useMetaForMod &&
    !event.shiftKey &&
    !event.altKey;

  let hasExplicitThreadJump = false;
  for (let i = 0; i < keybindings.length; i += 1) {
    const binding = keybindings[i];
    if (
      binding &&
      THREAD_JUMP_COMMAND_SET.has(binding.command) &&
      !isUnassignedKeybinding(binding)
    ) {
      hasExplicitThreadJump = true;
      break;
    }
  }
  // When no explicit thread-jump bindings exist, only bare `mod` can match the defaults.
  if (!hasExplicitThreadJump && !matchesDefaultMod) {
    return false;
  }

  const context = resolveContextForPlatform(options, useMetaForMod);
  const configuredCommands = new Set<KeybindingCommand>();
  const resolvedExplicit = new Set<KeybindingCommand>();

  if (hasExplicitThreadJump) {
    const claimedShortcuts = new Set<string>();
    for (let index = keybindings.length - 1; index >= 0; index -= 1) {
      const binding = keybindings[index];
      if (!binding) continue;
      configuredCommands.add(binding.command);
      if (isUnassignedKeybinding(binding) || binding.command.startsWith("terminal.split")) continue;
      if (!matchesWhenClause(binding.whenAst, context)) continue;

      const conflictKey = shortcutConflictKeyForPlatform(binding.shortcut, useMetaForMod);
      if (claimedShortcuts.has(conflictKey)) continue;
      claimedShortcuts.add(conflictKey);

      if (THREAD_JUMP_COMMAND_SET.has(binding.command) && !resolvedExplicit.has(binding.command)) {
        resolvedExplicit.add(binding.command);
        if (matchesShortcutModifiersForPlatform(event, binding.shortcut, useMetaForMod)) {
          return true;
        }
      }
    }
  } else {
    for (let index = 0; index < keybindings.length; index += 1) {
      const binding = keybindings[index];
      if (binding) configuredCommands.add(binding.command);
    }
  }

  if (!matchesDefaultMod || resolvedExplicit.size === THREAD_JUMP_KEYBINDING_COMMANDS.length) {
    return false;
  }

  const fallbackClaimedShortcuts = new Set<string>();
  const resolvedFallback = new Set<KeybindingCommand>();
  for (let index = DEFAULT_SHORTCUT_FALLBACKS.length - 1; index >= 0; index -= 1) {
    const binding = DEFAULT_SHORTCUT_FALLBACKS[index];
    if (
      !binding ||
      configuredCommands.has(binding.command) ||
      isUnassignedKeybinding(binding) ||
      binding.command.startsWith("terminal.split")
    ) {
      continue;
    }
    if (!matchesWhenClause(binding.whenAst, context)) continue;

    const conflictKey = shortcutConflictKeyForPlatform(binding.shortcut, useMetaForMod);
    if (fallbackClaimedShortcuts.has(conflictKey)) continue;
    fallbackClaimedShortcuts.add(conflictKey);

    if (
      THREAD_JUMP_COMMAND_SET.has(binding.command) &&
      !resolvedExplicit.has(binding.command) &&
      !resolvedFallback.has(binding.command)
    ) {
      resolvedFallback.add(binding.command);
      if (matchesShortcutModifiersForPlatform(event, binding.shortcut, useMetaForMod)) {
        return true;
      }
    }
  }

  return false;
}

export function isOpenFavoriteEditorShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "editor.openFavorite", options);
}

export function isEditorFileSaveShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "editor.file.save", options);
}

/**
 * Shortcut context for a key press handled by the in-app code editor itself. The editor
 * resolves the save chord from its own capture handler, so it names the focused surface
 * rather than leaving a caller to guess whether `editorFocus` is implied.
 */
export const CODE_EDITOR_SHORTCUT_CONTEXT: ShortcutMatchOptions = {
  context: { editorFocus: true, terminalFocus: false },
};

/** The built-in commands the in-app code editor runs from its own keydown handler. */
export const EDITOR_SHORTCUT_COMMANDS = [
  "editor.commands",
  "editor.rename",
  "editor.goToDefinition",
  "editor.findReferences",
  "editor.goToSymbol",
  "editor.goToLine",
  "editor.problems",
  "editor.quickFix",
  "editor.debug.start",
  "editor.debug.stop",
  "editor.debug.toggleBreakpoint",
  "editor.debug.stepOver",
  "editor.debug.stepInto",
  "editor.debug.stepOut",
] as const satisfies readonly KeybindingCommand[];
export type EditorShortcutCommand = (typeof EDITOR_SHORTCUT_COMMANDS)[number];

const EDITOR_SHORTCUT_COMMAND_SET: ReadonlySet<string> = new Set(EDITOR_SHORTCUT_COMMANDS);

/**
 * The code-editor command a key press runs, or null when it runs nothing or a command
 * outside the editor. Resolves across every binding, so a chord another command holds
 * stays with that command.
 */
export function resolveEditorShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): EditorShortcutCommand | null {
  const command = resolveShortcutCommand(event, keybindings, options);
  return command !== null && EDITOR_SHORTCUT_COMMAND_SET.has(command)
    ? (command as EditorShortcutCommand)
    : null;
}

export function isTerminalClearShortcut(event: ShortcutEventLike): boolean {
  if (event.type !== undefined && event.type !== "keydown") {
    return false;
  }

  const key = event.key.toLowerCase();

  return key === "l" && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
}

export function isKeyboardShortcutsHelpShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  if (dispatchSuspensions > 0) return false;
  return isKeyboardShortcutsHelpChord(
    {
      key: event.key,
      meta: event.metaKey,
      ctrl: event.ctrlKey,
      shift: event.shiftKey,
      alt: event.altKey,
      ...(event.type !== undefined ? { type: event.type } : {}),
      ...(event.code !== undefined ? { code: event.code } : {}),
      ...(event.repeat !== undefined ? { repeat: event.repeat } : {}),
    },
    {
      isMac: isMacPlatform(platform),
      isWindows: isWindowsPlatform(platform),
    },
  );
}

export function terminalNavigationShortcutData(
  event: ShortcutEventLike,
  platform = navigator.platform,
): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  if (event.shiftKey) return null;

  const key = normalizeEventKey(event.key);
  if (key !== "arrowleft" && key !== "arrowright") {
    return null;
  }

  const moveWord = key === "arrowleft" ? TERMINAL_WORD_BACKWARD : TERMINAL_WORD_FORWARD;
  const moveLine = key === "arrowleft" ? TERMINAL_LINE_START : TERMINAL_LINE_END;

  if (isMacPlatform(platform)) {
    if (event.altKey && !event.metaKey && !event.ctrlKey) {
      return moveWord;
    }
    if (event.metaKey && !event.altKey && !event.ctrlKey) {
      return moveLine;
    }
    return null;
  }

  if (event.ctrlKey && !event.metaKey && !event.altKey) {
    return moveWord;
  }

  if (event.altKey && !event.metaKey && !event.ctrlKey) {
    return moveWord;
  }

  return null;
}
