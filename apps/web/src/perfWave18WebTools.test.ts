import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PINNED_MESSAGE_LABEL_MAX_CHARS,
  ProviderInstanceId,
  ProviderKind,
  UNASSIGNED_KEYBINDING_KEY,
  type ProjectId,
  type ResolvedKeybindingsConfig,
  type ThreadId,
} from "@qooqi/contracts";
import { QueryClient } from "@tanstack/react-query";
import * as Schema from "effect/Schema";
import { t } from "~/i18n";
import {
  deriveCommandReadTargets,
  deriveLiteralCommand,
  deriveQooqiMcpToolTitle,
  deriveReadableCommandDisplay,
  deriveReadableToolTitle,
  isQooqiBrowserToolCall,
  resolveCommandVisualKind,
} from "./lib/toolCallLabel";
import { computerToolName, describeComputerToolCall } from "./lib/computerToolPresentation";
import {
  DEFAULT_SHORTCUT_FALLBACKS,
  resolveKeybindingForCommand,
  resolveShortcutCommand,
  shouldShowThreadJumpHints,
  shortcutLabelForCommand,
  splitShortcutLabel,
} from "./keybindings";
import {
  DEFAULT_THEME_STATE,
  buildResolvedThemeTokens,
  buildThemeCssVariables,
  getAvailableCodeThemes,
  isCodeThemeAvailable,
  normalizeThemeState,
  resolveThemePack,
} from "./theme/theme.logic";
import {
  COMPOSER_DRAFT_PREVIEW_MAX_CHARS,
  composerDraftHasUnsentContent,
  composerDraftsMatchForCleanup,
  composerThreadDraftPreviewText,
  createEmptyThreadDraft,
  selectComposerThreadDraft,
  selectThreadIdsWithPendingDraft,
  shouldRemoveDraft,
  withThreadDraft,
  type ComposerThreadDraftState,
} from "./composerDraftDomain";
import {
  deriveEffectiveComposerModelState,
  normalizeModelSelection,
  normalizeProviderInstanceId,
  normalizeProviderKind,
  normalizeProviderModelOptions,
} from "./composerDraftModels";
import {
  groupProviderModelOptionsWithFavorites,
  mergeDynamicModelOptions,
} from "./providerModelOptions";
import {
  filterComposerSlashCommands,
  getAvailableComposerSlashCommands,
  hasProviderNativeSlashCommand,
  parseSideSlashCommandArgs,
} from "./composerSlashCommands";
import {
  parseChatAutomationIntent,
  parsePlainChatAutomationInvocation,
} from "./lib/automationIntent";
import {
  canSubdividePane,
  collectLeaves,
  removeLeafByPaneId,
  removeLeafByThreadId,
  resolveDefaultFocusLeafId,
} from "./splitView.logic";
import {
  resolveSplitViewFocusedThreadId,
  resolveSplitViewPaneIdForThread,
  resolveSplitViewThreadIds,
  useSplitViewStore,
  type SplitView,
} from "./splitViewStore";
import { derivePinLabel } from "./pinnedMessages";
import { gitQueryKeys, invalidateGitQueries } from "./lib/gitReactQuery";
import {
  ACTIVITY_REFRESH_MIN_INTERVAL_MS,
  MAX_ACTIVITY_REFRESH_THROTTLERS_PER_CLIENT,
  createActivityRefreshThrottle,
} from "./lib/activityRefreshThrottle";

const enT: typeof t = (key, opts) => t(key, { ...opts, lng: "en" });

function measureMedianMs(warmup: number, iters: number, fn: () => unknown): number {
  let sink: unknown;
  for (let i = 0; i < warmup; i += 1) sink = fn();
  const samples: number[] = [];
  for (let r = 0; r < 5; r += 1) {
    const start = performance.now();
    for (let i = 0; i < iters; i += 1) sink = fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  if (sink === Symbol.for("__never__")) throw new Error("unreachable");
  return samples[2]!;
}

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  } as Storage;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Wave 18 web toolCallLabel & computerToolPresentation parity", () => {
  it("resolves Qooqi MCP titles across all statuses and resists prototype keys", () => {
    expect(deriveQooqiMcpToolTitle({ toolName: "qooqi_read_thread", status: "running" }, enT)).toBe(
      "Qooqi is reading a thread",
    );
    expect(
      deriveQooqiMcpToolTitle({ toolName: "qooqi_read_thread", status: "completed" }, enT),
    ).toBe("Qooqi read a thread");
    expect(deriveQooqiMcpToolTitle({ toolName: "qooqi_read_thread", status: "failed" }, enT)).toBe(
      "Qooqi couldn't read a thread",
    );
    expect(
      deriveQooqiMcpToolTitle({ toolName: "qooqi_read_thread", status: "cancelled" }, enT),
    ).toBe("Qooqi stopped reading a thread");
    expect(deriveQooqiMcpToolTitle({ title: "Qooqi read a thread", status: "failed" }, enT)).toBe(
      "Qooqi couldn't read a thread",
    );
    expect(deriveQooqiMcpToolTitle({ toolName: "toString", title: "constructor" }, enT)).toBeNull();
    expect(isQooqiBrowserToolCall({ toolName: "toString", title: "__proto__" })).toBe(false);
    expect(isQooqiBrowserToolCall({ toolName: "mcp__qooqi__browser_open" })).toBe(true);
  });

  it("matches computerToolName across exact, wrapped, case-mixed, and non-computer inputs", () => {
    expect(computerToolName("computer_click")).toBe("computer_click");
    expect(computerToolName("mcp__qooqi__computer_browser_navigate")).toBe(
      "computer_browser_navigate",
    );
    expect(computerToolName("MCP-Qooqi-Computer-Drag")).toBe("computer_drag");
    expect(computerToolName("computer_click_extra")).toBeNull();
    expect(computerToolName("Bash")).toBeNull();
    expect(computerToolName("Read")).toBeNull();
    const desc = describeComputerToolCall(
      { toolName: "computer_spaces", args: { operation: "reserve", space_id: 2 } },
      enT,
    );
    expect(desc?.tool).toBe("computer_spaces");
    expect(desc?.params.length).toBe(1);
  });

  it("preserves command parsing, read-target detection, and descriptor caps", () => {
    expect(resolveCommandVisualKind("cat|head")).toBe("terminal");
    expect(resolveCommandVisualKind("rg;echo")).toBe("search");
    expect(resolveCommandVisualKind("rg&echo")).toBe("terminal");
    expect(resolveCommandVisualKind("git status")).toBe("git");
    expect(resolveCommandVisualKind("gh pr list")).toBe("github");
    expect(resolveCommandVisualKind(`python3 -c "${"x = 1\n".repeat(400)}"`)).toBe("terminal");
    expect(
      deriveReadableCommandDisplay(`python3 -c "${"x = 1\n".repeat(400)}"`, false, enT),
    ).toEqual({
      verb: "Ran",
      target: "python script",
      fullCommand: `python3 -c "${"x = 1\n".repeat(400)}"`,
    });
    expect(deriveCommandReadTargets(`cat "my \\"quoted\\" file.ts"`)).toEqual([
      'my "quoted" file.ts',
    ]);
    expect(deriveCommandReadTargets("sed -n '1,10p' src/a.ts")).toEqual(["src/a.ts"]);
    expect(deriveCommandReadTargets("sed -i 's/a/b/' src/a.ts")).toBeNull();
    expect(deriveLiteralCommand(`/bin/zsh -lc "cd /tmp && cat src/index.ts"`)).toBe(
      "cat src/index.ts",
    );

    // Payload with >24 generic strings followed by a real tool name stays capped at 24.
    const genericArray = [...Array.from({ length: 25 }, () => "Tool"), "custom_action"];
    expect(
      deriveReadableToolTitle(
        {
          title: "Tool",
          fallbackLabel: "Fallback",
          payload: { item: genericArray },
        },
        enT,
      ),
    ).toBe("Fallback");
  });
});

describe("Wave 18 web keybindings parity", () => {
  it("preserves explicit precedence, unassigned shadowing, fallback alias priority, and hints", () => {
    const bindings: ResolvedKeybindingsConfig = [
      {
        command: "chat.new",
        shortcut: {
          key: UNASSIGNED_KEYBINDING_KEY,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: false,
        },
      },
      {
        command: "thread.jump.1",
        shortcut: {
          key: "k",
          metaKey: false,
          ctrlKey: false,
          shiftKey: true,
          altKey: true,
          modKey: false,
        },
      },
    ];
    // Unassigned chat.new must suppress the default Cmd+N fallback.
    expect(
      resolveShortcutCommand(
        { key: "n", code: "KeyN", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        bindings,
        { platform: "MacIntel" },
      ),
    ).toBeNull();
    expect(shortcutLabelForCommand(bindings, "chat.new", "MacIntel")).toBeNull();
    expect(resolveKeybindingForCommand(bindings, "chat.new", { platform: "MacIntel" })).toBeNull();

    // Custom Shift+Alt thread.jump.1 triggers jump hints even without Cmd.
    expect(
      shouldShowThreadJumpHints(
        { key: "Shift", metaKey: false, ctrlKey: false, shiftKey: true, altKey: true },
        bindings,
        { platform: "MacIntel" },
      ),
    ).toBe(true);
    // Bare Cmd still triggers default thread.jump.2..9 fallbacks.
    expect(
      shouldShowThreadJumpHints(
        { key: "Meta", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        bindings,
        { platform: "MacIntel" },
      ),
    ).toBe(true);
    // Plain typing never triggers hints.
    expect(
      shouldShowThreadJumpHints(
        { key: "a", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
        [],
        { platform: "MacIntel" },
      ),
    ).toBe(false);
    // Option+S on macOS produces "ß" with code "KeyS" -> matches sidechat.toggle fallback.
    expect(
      resolveShortcutCommand(
        { key: "ß", code: "KeyS", metaKey: true, ctrlKey: false, shiftKey: false, altKey: true },
        [],
        { platform: "MacIntel" },
      ),
    ).toBe("sidechat.toggle");
  });

  it("splits macOS symbol and plus-delimited shortcut labels identically", () => {
    expect(splitShortcutLabel("⇧⌘K")).toEqual(["⇧", "⌘", "K"]);
    expect(splitShortcutLabel("⌃⌥⌘P")).toEqual(["⌃", "⌥", "⌘", "P"]);
    expect(splitShortcutLabel("⌘+")).toEqual(["⌘", "+"]);
    expect(splitShortcutLabel("Ctrl+Shift+K")).toEqual(["Ctrl", "Shift", "K"]);
    expect(splitShortcutLabel("Ctrl++")).toEqual(["Ctrl", "+"]);
    expect(splitShortcutLabel("+")).toEqual(["+"]);
    expect(splitShortcutLabel("Enter")).toEqual(["Enter"]);
  });
});

describe("Wave 18 web theme.logic parity", () => {
  it("produces fresh isolated CSS variable objects and evicts bounded token cache safely", () => {
    const darkPack = resolveThemePack(DEFAULT_THEME_STATE, "dark");
    const first = buildThemeCssVariables(darkPack, "dark", {
      windowTranslucency: "native",
      translucency: { opacity: 80, blur: 64, sidebarOnly: false },
    });
    first.variables["--background"] = "mutated";
    const second = buildThemeCssVariables(darkPack, "dark", {
      windowTranslucency: "native",
      translucency: { opacity: 60, blur: 64, sidebarOnly: false },
    });
    expect(second.variables["--background"]).not.toBe("mutated");
    expect(second.variables["--app-window-background"]).toContain("60%");

    // Populate >16 distinct palettes to exercise LRU eviction cleanly.
    for (let i = 0; i < 24; i += 1) {
      const hex = `#${(0x101010 + i * 0x050505).toString(16).padStart(6, "0")}`;
      const built = buildThemeCssVariables(
        { ...darkPack, theme: { ...darkPack.theme, surface: hex } },
        "dark",
      );
      expect(built.variables["--color-background-surface"]).toBe(hex);
    }

    expect(isCodeThemeAvailable("QOOQI", "dark")).toBe(true);
    expect(isCodeThemeAvailable("proof", "dark")).toBe(false);
    expect(isCodeThemeAvailable("proof", "light")).toBe(true);
    expect(getAvailableCodeThemes("light").length).toBeGreaterThan(0);
  });
});

describe("Wave 18 web composer draft, models, options & slash commands parity", () => {
  it("preserves preview truncation edge cases, frozen empty draft, and cleanup matching", () => {
    const empty = createEmptyThreadDraft();
    expect(
      Object.isFrozen(
        selectComposerThreadDraft({ draftsByThreadId: {} }, "t-1" as ThreadId).assistantSelections,
      ),
    ).toBe(true);
    expect(
      Object.isFrozen(
        selectComposerThreadDraft({ draftsByThreadId: {} }, "t-1" as ThreadId).fileComments,
      ),
    ).toBe(true);

    // Exact 280 chars + trailing whitespace -> no ellipsis
    const exact280 = "a".repeat(COMPOSER_DRAFT_PREVIEW_MAX_CHARS);
    expect(composerThreadDraftPreviewText({ ...empty, prompt: `  ${exact280}  \n\t ` })).toBe(
      exact280,
    );
    // 279 chars + space + more -> trims trailing space before ellipsis
    const at279 = "a".repeat(COMPOSER_DRAFT_PREVIEW_MAX_CHARS - 1);
    expect(composerThreadDraftPreviewText({ ...empty, prompt: `${at279} xyz` })).toBe(`${at279}…`);
    // 280 chars + non-whitespace -> ellipsis
    expect(composerThreadDraftPreviewText({ ...empty, prompt: `${exact280} x` })).toBe(
      `${exact280}…`,
    );
    // Unicode whitespace counts as empty
    expect(composerDraftHasUnsentContent({ ...empty, prompt: "\u00a0\u2003\u3000" })).toBe(false);

    // Removing a missing empty draft preserves draftsByThreadId identity.
    const existingMap: Record<ThreadId, ComposerThreadDraftState> = {};
    const next = withThreadDraft({ draftsByThreadId: existingMap }, "missing" as ThreadId, empty);
    expect(next.draftsByThreadId).toBe(existingMap);

    // Cleanup comparison ignores bookkeeping churn while catching real edits.
    const captured = { ...empty, prompt: "hello", nonPersistedImageIds: ["img-1"] };
    const current = { ...captured, nonPersistedImageIds: [] };
    expect(composerDraftsMatchForCleanup(current, captured)).toBe(true);
    expect(composerDraftsMatchForCleanup({ ...current, prompt: "edited" }, captured)).toBe(false);
  });

  it("matches Schema.is(ProviderInstanceId) & ProviderKind across edge inputs", () => {
    const isInstanceSchema = Schema.is(ProviderInstanceId);
    const samples = [
      "",
      " ",
      "codex",
      " claude-work_1 ",
      "1leading-digit",
      "bad space",
      "bad.dot",
      "a".repeat(64),
      "a".repeat(65),
      "A_Valid-09",
    ];
    for (const sample of samples) {
      const trimmed = sample.trim();
      const expected = trimmed.length > 0 && isInstanceSchema(trimmed) ? trimmed : undefined;
      expect(normalizeProviderInstanceId(sample)).toBe(expected);
    }
    for (const kind of ProviderKind.literals) {
      expect(normalizeProviderKind(kind)).toBe(kind);
    }
    expect(normalizeProviderKind("gemini")).toBe("antigravity");
    expect(normalizeProviderKind("kilo")).toBe("opencode");
    expect(normalizeProviderKind("unknown")).toBeNull();
    expect(normalizeProviderModelOptions(null)).toBeNull();
    expect(
      normalizeModelSelection({
        provider: "codex",
        model: "gpt-5.3-codex",
        options: { reasoningEffort: "high" },
      }),
    ).toMatchObject({ provider: "codex", options: { reasoningEffort: "high" } });
  });

  it("keeps slash command filtering, native collision checks, and side provider parsing exact", () => {
    const ranked = filterComposerSlashCommands("review");
    expect(ranked[0]?.command).toBe("review");
    expect(hasProviderNativeSlashCommand("claudeAgent", ["resume"], "continue")).toBe(true);
    expect(hasProviderNativeSlashCommand("codex", ["resume"], "continue")).toBe(false);
    expect(
      parseSideSlashCommandArgs("Claude check the diff", {
        currentProvider: "codex",
        availableTargetProviders: ["claudeAgent", "cursor"],
      }),
    ).toEqual({
      targetProvider: "claudeAgent",
      prompt: "check the diff",
      unavailableProvider: null,
    });
  });
});

describe("Wave 18 web automation, splitView, throttle & pinnedMessages parity", () => {
  it("parses English and Italian schedules while rejecting approximate times and questions", () => {
    const nowIso = "2026-01-01T00:00:00.000Z";
    expect(
      parsePlainChatAutomationInvocation("Check CI every 15 minutes until green", { nowIso }),
    ).toMatchObject({
      schedule: { type: "interval", everySeconds: 900 },
      completionPolicy: { type: "ai-evaluated" },
    });
    expect(
      parsePlainChatAutomationInvocation("Controlla i log ogni lunedi alle 10", { nowIso }),
    ).toMatchObject({
      schedule: { type: "weekly", dayOfWeek: 1, timeOfDay: "10:00" },
    });
    expect(parseChatAutomationIntent("/automation check build around 9am", { nowIso })).toBeNull();
    expect(
      parsePlainChatAutomationInvocation("Can you explain what every 5 minutes means?", { nowIso }),
    ).toBeNull();
  });

  it("bounds activity refresh throttlers per QueryClient and cancels evicted timers", () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const throttle = createActivityRefreshThrottle((_qc, cwd) => {
      calls.push(cwd);
    });
    const qc = new QueryClient();

    // Trigger leading + queue trailing for cwd-0, then evict cwd-0 past the 256 cap.
    throttle(qc, ["/repo/cwd-0"]);
    throttle(qc, ["/repo/cwd-0"]);
    expect(calls).toEqual(["/repo/cwd-0"]);
    for (let i = 1; i <= MAX_ACTIVITY_REFRESH_THROTTLERS_PER_CLIENT + 5; i += 1) {
      throttle(qc, [`/repo/cwd-${i}`]);
    }
    const callsBeforeTimers = calls.length;
    vi.advanceTimersByTime(ACTIVITY_REFRESH_MIN_INTERVAL_MS * 2);
    // cwd-0's pending trailing timer was cancelled upon LRU eviction.
    expect(calls.slice(callsBeforeTimers)).not.toContain("/repo/cwd-0");
  });

  it("keeps splitView tree operations zero-clone on no-op and pinned label parity on CRLF", () => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    useSplitViewStore.setState(useSplitViewStore.getInitialState(), true);
    try {
      const store = useSplitViewStore.getState();
      const svId = store.createFromThread({
        sourceThreadId: "t-a" as ThreadId,
        ownerProjectId: "p-1" as ProjectId,
      });
      const beforeMap = useSplitViewStore.getState().splitViewsById;
      useSplitViewStore.getState().removeThreadFromSplitViews("t-unrelated" as ThreadId);
      expect(useSplitViewStore.getState().splitViewsById).toBe(beforeMap);

      const sv = useSplitViewStore.getState().splitViewsById[svId]!;
      const leaves = collectLeaves(sv.root);
      expect(resolveDefaultFocusLeafId(sv.root)).toBe(leaves[0]!.id);
      expect(canSubdividePane(sv.root, leaves[0]!.id, "vertical")).toBe(true);
      expect(canSubdividePane(sv.root, leaves[0]!.id, "horizontal")).toBe(false);
      expect(removeLeafByPaneId(sv.root, leaves[1]!.id).removedLeafIds).toEqual([leaves[1]!.id]);
      expect(removeLeafByThreadId(sv.root, "t-a" as ThreadId).removedLeafIds).toEqual([
        leaves[0]!.id,
      ]);
    } finally {
      useSplitViewStore.setState(useSplitViewStore.getInitialState(), true);
    }

    expect(derivePinLabel("\r\n\r\n## **First** _line_\r\nSecond line")).toBe("First line");
    const longLine = `${"x".repeat(PINNED_MESSAGE_LABEL_MAX_CHARS + 20)}\nnext`;
    const label = derivePinLabel(longLine);
    expect(label).toHaveLength(PINNED_MESSAGE_LABEL_MAX_CHARS);
    expect(label.endsWith("…")).toBe(true);
  });
});

describe("Wave 18 web tools perf benchmark", () => {
  it("runs benchmarks when PERF_W18_BENCH=1", { timeout: 60_000 }, () => {
    if (process.env.PERF_W18_BENCH !== "1") {
      expect(true).toBe(true);
      return;
    }
    const results: Array<[string, number, number]> = [];
    const run = (name: string, warmup: number, iters: number, fn: () => unknown) => {
      results.push([name, measureMedianMs(warmup, iters, fn), iters]);
    };

    const toolRows = [
      {
        toolName: "mcp__codex_apps__github_fetch_pr",
        title: "Fetch PR",
        fallbackLabel: "Tool",
        status: "completed" as const,
      },
      {
        toolName: "Bash",
        title: "Ran command",
        fallbackLabel: "Ran command",
        status: "completed" as const,
      },
      {
        toolName: "qooqi_read_thread",
        title: "Qooqi read a thread",
        fallbackLabel: "Tool",
        status: "completed" as const,
      },
      {
        toolName: "mcp__qooqi__computer_click",
        title: "Qooqi clicked the desktop",
        fallbackLabel: "Tool",
        status: "running" as const,
      },
      {
        toolName: "mcp__qooqi__browser_open",
        title: "Open browser tab",
        fallbackLabel: "Tool",
        status: "completed" as const,
      },
      {
        toolName: "Read",
        title: "Read File",
        fallbackLabel: "Read File",
        status: "completed" as const,
      },
    ];
    const readableInputs = [
      {
        title: "Bash",
        fallbackLabel: "Ran command",
        itemType: "command_execution" as const,
        command: `/bin/zsh -lc "cd '/tmp/my app' && sed -n '1,260p' src/pages/overview.tsx"`,
        isRunning: false,
      },
      {
        title: "Ran command",
        fallbackLabel: "Ran command",
        itemType: "command_execution" as const,
        command: `/bin/zsh -lc 'rg -n "tool call" apps/web/src/components/ChatView.tsx'`,
        isRunning: true,
      },
      {
        title: "Ran command",
        fallbackLabel: "Ran command",
        itemType: "command_execution" as const,
        command: `env NODE_ENV=test timeout 30 git -C /repo/app status --short`,
        isRunning: false,
      },
      {
        title: "Tool",
        fallbackLabel: "Tool",
        itemType: "mcp_tool_call" as const,
        payload: {
          data: { item: { type: "mcpToolCall", server: "stripe", tool: "list_customers" } },
        },
      },
      {
        title: "Tool",
        fallbackLabel: "Tool",
        itemType: "dynamic_tool_call" as const,
        payload: { data: { item: { name: "computer_click" } } },
      },
      {
        title: "Find",
        fallbackLabel: "Find",
        itemType: "dynamic_tool_call" as const,
        payload: { data: { kind: "search" } },
      },
    ];
    const commands = [
      `/bin/zsh -lc "cd '/tmp/my app' && sed -n '1,260p' src/pages/overview.tsx"`,
      `/bin/zsh -lc 'rg -n "tool call" apps/web/src'`,
      `env FOO=1 timeout 30 git -C /repo diff --stat`,
      `cat apps/web/src/lib/toolCallLabel.ts`,
      `bun run --cwd apps/web test -- src/lib/toolCallLabel.test.ts`,
      `python3 -c "${"x = 1\n".repeat(400)}"`,
    ];

    run("toolCallLabel.deriveQooqiMcpToolTitle", 200, 3000, () => {
      let last: string | null = null;
      for (const row of toolRows) last = deriveQooqiMcpToolTitle(row, enT);
      return last;
    });
    run("toolCallLabel.deriveReadableToolTitle", 200, 3000, () => {
      let last: string | null = null;
      for (const input of readableInputs) last = deriveReadableToolTitle(input, enT);
      return last;
    });
    run("toolCallLabel.cmdDisplay+visualKind", 200, 1500, () => {
      let last: unknown;
      for (const cmd of commands) {
        last = deriveReadableCommandDisplay(cmd, false, enT);
        last = resolveCommandVisualKind(cmd);
        last = deriveCommandReadTargets(cmd);
      }
      return last;
    });
    run("computerToolPresentation.computerToolName", 500, 10000, () => {
      let last: unknown;
      for (const s of [
        "Read",
        "Bash",
        "get_app_state",
        "mcp__stripe__list",
        "mcp__qooqi__computer_click",
        "computer_browser_navigate",
      ]) {
        last = computerToolName(s);
      }
      return last;
    });

    const sampleBindings: ResolvedKeybindingsConfig = DEFAULT_SHORTCUT_FALLBACKS.slice(0, 35);
    const typingEvents = [
      { key: "a", code: "KeyA", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
      { key: "e", code: "KeyE", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
      { key: " ", code: "Space", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
      {
        key: "Backspace",
        code: "Backspace",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      },
      {
        key: "Enter",
        code: "Enter",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      },
      { key: "s", code: "KeyS", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
      { key: "1", code: "Digit1", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
    ];
    const kbOpts = { platform: "MacIntel", context: { terminalFocus: false, terminalOpen: false } };

    run("keybindings.resolveShortcutCommand (typing)", 500, 5000, () => {
      let last: string | null = null;
      for (const ev of typingEvents) last = resolveShortcutCommand(ev, sampleBindings, kbOpts);
      return last;
    });
    run("keybindings.shouldShowThreadJumpHints", 200, 1000, () => {
      let count = 0;
      for (const ev of typingEvents) {
        if (shouldShowThreadJumpHints(ev, sampleBindings, kbOpts)) count += 1;
      }
      return count;
    });
    run("keybindings.shortcutLabelForCommand", 200, 2000, () => {
      let last: string | null = null;
      for (const cmd of [
        "sidebar.toggle",
        "thread.jump.1",
        "editor.file.save",
        "chat.new",
        "git.commitAndPush",
      ] as const) {
        last = shortcutLabelForCommand(sampleBindings, cmd, "MacIntel");
      }
      return last;
    });
    run("keybindings.splitShortcutLabel", 500, 10000, () => {
      let last: string[] = [];
      for (const l of ["⇧⌘K", "⌃⌥⌘P", "Ctrl+Shift+K", "⌘+"]) last = splitShortcutLabel(l);
      return last;
    });

    const darkPack = resolveThemePack(DEFAULT_THEME_STATE, "dark");
    const lightPack = resolveThemePack(DEFAULT_THEME_STATE, "light");
    run("theme.buildResolvedThemeTokens", 100, 1000, () => {
      buildResolvedThemeTokens(darkPack, "dark");
      return buildResolvedThemeTokens(lightPack, "light");
    });
    run("theme.buildThemeCssVariables (slider)", 100, 500, () => {
      let last: unknown;
      for (let op = 50; op < 60; op += 1) {
        last = buildThemeCssVariables(darkPack, "dark", {
          windowTranslucency: "native",
          translucency: { opacity: op, blur: 64, sidebarOnly: false },
        });
      }
      return last;
    });
    run("theme.normalizeThemeState", 100, 2000, () => normalizeThemeState(DEFAULT_THEME_STATE));

    const draftWithText: ComposerThreadDraftState = {
      ...createEmptyThreadDraft(),
      prompt: "Hello world ".repeat(2000),
    };
    const emptyDraft = createEmptyThreadDraft();
    const draftsMap: Record<ThreadId, ComposerThreadDraftState> = {};
    for (let i = 0; i < 100; i += 1) {
      draftsMap[`thread-${i}` as ThreadId] =
        i % 3 === 0
          ? { ...createEmptyThreadDraft(), prompt: `Draft ${i}` }
          : createEmptyThreadDraft();
    }
    run("composerDraftDomain.shouldRemoveDraft", 500, 20000, () => {
      return shouldRemoveDraft(draftWithText) || shouldRemoveDraft(emptyDraft);
    });
    run("composerDraftDomain.selectPendingIds (100)", 200, 2000, () =>
      selectThreadIdsWithPendingDraft({ draftsByThreadId: draftsMap }),
    );
    run("composerDraftDomain.previewText (24KB)", 200, 2000, () =>
      composerThreadDraftPreviewText(draftWithText),
    );
    run("composerDraftDomain.draftsMatchForCleanup", 500, 10000, () =>
      composerDraftsMatchForCleanup(draftWithText, { ...draftWithText }),
    );

    const sampleModels = Array.from({ length: 40 }, (_, i) => ({
      slug: `model-${i}`,
      name: `Model ${i}`,
    }));
    const sampleDraftForModels = {
      activeProvider: "codex" as const,
      modelSelectionByProvider: {
        codex: {
          provider: "codex" as const,
          model: "model-5",
          options: { reasoningEffort: "high" as const },
        },
      },
    };
    run("composerDraftModels.normalizeProvider/Inst", 500, 10000, () => {
      normalizeProviderKind("codex");
      normalizeProviderKind("claudeAgent");
      normalizeProviderInstanceId("codex");
      return normalizeProviderInstanceId("claude-work-1");
    });
    run("composerDraftModels.deriveEffectiveModel", 200, 5000, () =>
      deriveEffectiveComposerModelState({
        draft: sampleDraftForModels,
        selectedProvider: "codex",
        threadModelSelection: { provider: "codex", model: "model-1" },
        projectModelSelection: { provider: "codex", model: "model-0" },
        customModelsByProvider: {
          codex: [],
          claudeAgent: [],
          cursor: [],
          antigravity: [],
          grok: [],
          droid: [],
          opencode: [],
          pi: [],
          devin: [],
          omp: [],
        },
        availableModelOptionsByProvider: { codex: sampleModels },
      }),
    );
    run("composerDraftModels.normalizeModelSelection", 200, 5000, () =>
      normalizeModelSelection({
        provider: "codex",
        model: "gpt-5.3-codex",
        options: { reasoningEffort: "high" },
      }),
    );

    const staticOpts = Array.from({ length: 30 }, (_, i) => ({
      slug: `claude-opus-${i}`,
      name: `Claude Opus ${i}`,
      isCustom: i >= 25,
    }));
    const dynOpts = Array.from({ length: 50 }, (_, i) => ({
      slug: i < 20 ? `claude-opus-${i}` : `claude-sonnet-${i}`,
      name: `Model ${i}`,
      description: "2x fast model",
      upstreamProviderId: `prov-${i % 5}`,
      upstreamProviderName: `Provider ${i % 5}`,
    }));
    const favSet = new Set(["claude-opus-1", "claude-opus-5", "claude-sonnet-22"]);
    run("providerModelOptions.mergeDynamic (claude)", 100, 1000, () =>
      mergeDynamicModelOptions({
        provider: "claudeAgent",
        staticOptions: staticOpts,
        dynamicModels: dynOpts,
      }),
    );
    const mergedOpts = mergeDynamicModelOptions({
      provider: "opencode",
      staticOptions: staticOpts,
      dynamicModels: dynOpts,
    });
    run("providerModelOptions.groupWithFavorites", 200, 5000, () =>
      groupProviderModelOptionsWithFavorites({ options: mergedOpts, favoriteSlugs: favSet }),
    );

    const nativeCmds = [
      "clear",
      "config",
      "exit",
      "feedback",
      "permissions",
      "resume",
      "review",
      "custom-1",
      "custom-2",
    ];
    run("composerSlashCommands.getAvailable+hasNative", 200, 5000, () => {
      hasProviderNativeSlashCommand("claudeAgent", nativeCmds, "continue");
      parseSideSlashCommandArgs("claude fix tests", {
        currentProvider: "codex",
        availableTargetProviders: ["claudeAgent", "cursor"],
      });
      return getAvailableComposerSlashCommands({
        provider: "codex",
        supportsFastSlashCommand: true,
        canOfferCompactCommand: true,
        canOfferReviewCommand: true,
        canOfferForkCommand: true,
        canOfferSideCommand: true,
        canOfferExportCommand: true,
        canOfferDesignCommand: true,
        providerNativeCommandNames: nativeCmds,
      });
    });
    run("composerSlashCommands.filterSlashCommands", 200, 5000, () =>
      filterComposerSlashCommands("rev"),
    );

    const plainPrompts = [
      "Can you explain how the authentication middleware works?",
      "Fix the failing unit test in auth.test.ts and check all edge cases",
      "Check deployment status every 15 minutes until green",
      "Could you remind me every weekday at 9am to review open PRs in a new worktree?",
      "/automation every 30 minutes check build status for 5 times total",
    ];
    run("automationIntent.parsePlain+Intent", 100, 2000, () => {
      let last: unknown;
      for (const p of plainPrompts) {
        last = parsePlainChatAutomationInvocation(p, { nowIso: "2026-01-01T00:00:00.000Z" });
        last = parseChatAutomationIntent(p, { nowIso: "2026-01-01T00:00:00.000Z" });
      }
      return last;
    });

    const leaf = (id: string, threadId: string | null) => ({
      kind: "leaf" as const,
      id,
      threadId: threadId as ThreadId | null,
      panel: {
        panel: null,
        diffTurnId: null,
        diffFilePath: null,
        hasOpenedPanel: false,
        lastOpenPanel: "browser" as const,
      },
    });
    const splitView: SplitView = {
      id: "sv-1",
      sourceThreadId: "t-1" as ThreadId,
      ownerProjectId: "p-1" as ProjectId,
      focusedPaneId: "p-3",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      root: {
        kind: "split",
        id: "s-root",
        direction: "horizontal",
        ratio: 0.5,
        first: {
          kind: "split",
          id: "s-l",
          direction: "vertical",
          ratio: 0.5,
          first: leaf("p-1", "t-1"),
          second: leaf("p-2", "t-2"),
        },
        second: {
          kind: "split",
          id: "s-r",
          direction: "vertical",
          ratio: 0.5,
          first: leaf("p-3", null),
          second: leaf("p-4", "t-4"),
        },
      },
    };
    run("splitView.selectors+canSubdivide", 500, 20000, () => {
      canSubdividePane(splitView.root, "p-4", "horizontal");
      resolveDefaultFocusLeafId(splitView.root);
      resolveSplitViewFocusedThreadId(splitView);
      resolveSplitViewPaneIdForThread(splitView, "t-4" as ThreadId);
      return resolveSplitViewThreadIds(splitView);
    });

    const bigMessage =
      "\n\n### Summary of changes\n" +
      "Detailed explanation line with lots of text.\n".repeat(1000);
    run("pinnedMessages.derivePinLabel (45KB msg)", 200, 3000, () => derivePinLabel(bigMessage));

    const qc = new QueryClient();
    for (let i = 0; i < 40; i += 1) {
      const cwd = `/repo/proj-${i}`;
      qc.setQueryData(gitQueryKeys.status(cwd), { branch: "main" });
      qc.setQueryData(gitQueryKeys.branches(cwd), []);
      qc.setQueryData(gitQueryKeys.workingTreeDiff(cwd), "");
    }
    const excludeAll = Array.from({ length: 40 }, (_, i) => `/repo/proj-${i}`);
    run("gitReactQuery.invalidateGitQueries (40 repos)", 100, 1000, () =>
      invalidateGitQueries(qc, { excludeCwds: excludeAll }),
    );

    console.log("\n=== BENCHMARK RESULTS ===");
    for (const [name, ms, iters] of results) {
      console.log(`${name.padEnd(46)} ${ms.toFixed(2).padStart(8)} ms  (${iters} iters)`);
    }
    expect(results.length).toBeGreaterThan(0);
  });
});
