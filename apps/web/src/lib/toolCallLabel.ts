// FILE: toolCallLabel.ts
// Purpose: Normalizes generic tool-call titles and humanizes command executions for timeline rows.
// Layer: UI utility
// Exports: deriveReadableToolTitle, deriveReadableCommandDisplay, deriveFriendlyCommandTarget, command icon classifiers, deriveInlineCommandCall, deriveLiteralCommand, deriveCommandReadTargets, normalizeCompactToolLabel, isGenericToolTitle, extractWebFetchUrl
// Depends on: @qooqi/contracts tool lifecycle item types

import type { ToolLifecycleItemType } from "@qooqi/contracts";
import { t } from "~/i18n";
import { BROWSER_TOOL_TITLES } from "@qooqi/shared/browserAutomationPresentation";
import {
  COMPUTER_TOOL_TITLE_KEYS,
  computerToolName,
  type ComputerToolName,
} from "./computerToolPresentation";
import { basenameOfPath } from "../file-icons";
import { extractToolArgumentField } from "./toolArgumentSummary";

export function normalizeCompactToolLabel(value: string): string {
  return value
    .trimEnd()
    .replace(/\s(?:complete|completed|done|finished|success|succeeded|started|running)$/i, "")
    .trim();
}

// Canonical form for comparing tool display strings (heading vs preview vs
// label): ignores case, whitespace runs, and trailing status words so dedup
// decisions behave identically in the work-log builder and the timeline rows.
export function normalizeToolTextForComparison(value: string | undefined): string {
  return normalizeCompactToolLabel(value ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// Web-fetch tool calls (e.g. Claude's `WebFetch`) arrive as generic dynamic tool
// calls whose detail is the raw `ToolName: {json}` argument summary. Recognizing
// them lets the timeline surface the target site (favicon + URL) instead of the
// raw JSON arguments.
const WEB_FETCH_TOOL_NAMES = new Set(["webfetch", "fetch", "urlfetch", "fetchurl", "httpfetch"]);

function isWebFetchToolName(toolName: string | null | undefined): boolean {
  if (!toolName) {
    return false;
  }
  const normalized = toolName.toLowerCase().replace(/[^a-z]/g, "");
  if (WEB_FETCH_TOOL_NAMES.has(normalized)) {
    return true;
  }
  return (
    normalized.includes("fetch") &&
    (normalized.includes("web") || normalized.includes("url") || normalized.includes("http"))
  );
}

// Pulls the first http(s) URL out of a web-fetch tool call's argument summary.
// Prefers the JSON `url`/`uri` field (the actual shape) and falls back to a bare
// URL token so a slightly different summary still resolves. Returns null for
// non-fetch tools or when no usable URL is present, so callers fall back to the
// generic tool-call rendering.
export function extractWebFetchUrl(input: {
  readonly toolName?: string | null | undefined;
  readonly detail?: string | null | undefined;
}): string | null {
  if (!isWebFetchToolName(input.toolName)) {
    return null;
  }
  const detail = input.detail;
  if (!detail) {
    return null;
  }
  const candidate =
    extractToolArgumentField(detail, ["url", "uri"]) ??
    /https?:\/\/[^\s"'<>)\]}]+/i.exec(detail)?.[0]?.replace(/[.,;:!?]+$/, "");
  if (candidate && /^https?:\/\//i.test(candidate)) {
    return candidate;
  }
  return null;
}

// Turns internal MCP identifiers into readable inline labels for timeline rows.
function humanizeMcpToolIdentifier(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith("mcp__")) {
    return null;
  }

  const [, server, tool, ...rest] = trimmed.split("__");
  const normalizedServer = humanizeMcpToken(server);
  const normalizedTool = [tool, ...rest]
    .map((part) => humanizeMcpToken(part))
    .filter((part) => part.length > 0)
    .join(" ");

  if (!normalizedServer || !normalizedTool) {
    return null;
  }
  return `${normalizedServer}: ${normalizedTool}`;
}

function humanizeMcpServerTool(server: string, tool: string): string | null {
  const normalizedServer = humanizeMcpToken(server);
  const normalizedTool = humanizeMcpToken(tool);
  if (!normalizedServer || !normalizedTool) {
    return null;
  }
  return `${normalizedServer}: ${normalizedTool}`;
}

/**
 * Splits an MCP tool identifier into its server and tool halves.
 *
 * Claude names tools `mcp__<server>__<tool>`; Code Mode metadata names them
 * `<server>.<tool>` (for example `searxng.web_url_read`). Paths and URLs are
 * rejected so a filesystem path can never be misread as a server call.
 */
export function parseMcpToolPair(
  value: string,
): { readonly server: string; readonly tool: string } | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("://")) {
    return null;
  }
  if (trimmed.startsWith("mcp__")) {
    const [, server, tool, ...rest] = trimmed.split("__");
    if (!server || !tool) {
      return null;
    }
    return { server, tool: [tool, ...rest].join("__") };
  }
  const separator = trimmed.indexOf(".");
  if (separator <= 0 || separator === trimmed.length - 1) {
    return null;
  }
  return { server: trimmed.slice(0, separator), tool: trimmed.slice(separator + 1) };
}

/** Humanized `server: tool` label for an MCP tool identifier, or null. */
export function humanizeMcpToolPair(value: string): string | null {
  const pair = parseMcpToolPair(value);
  return pair ? humanizeMcpServerTool(pair.server, pair.tool) : null;
}

const CODE_MODE_TOOL_NAMES = new Set(["execute", "executecode", "codemode", "codemodeexecute"]);

/** Whether a provider tool name is a Code Mode script wrapper such as `execute`. */
export function isCodeModeToolName(value: string | null | undefined): boolean {
  return CODE_MODE_TOOL_NAMES.has(value?.toLowerCase().replace(/[^a-z]/g, "") ?? "");
}

export interface ReadableToolTitleInput {
  readonly title?: string | null;
  readonly fallbackLabel: string;
  readonly itemType?: ToolLifecycleItemType | undefined;
  readonly requestKind?:
    | "command"
    | "file-read"
    | "file-change"
    | "permissions"
    | "tool"
    | undefined;
  readonly command?: string | null;
  readonly payload?: Record<string, unknown> | null;
  readonly isRunning?: boolean;
}

interface QooqiMcpToolSourcePresentation {
  readonly running: string;
  readonly completed: string;
  readonly failed: string;
}

// Historical messages still contain retired tools; presentation does not expose them to agents.
const BROWSER_HISTORY_TITLES = {
  ...BROWSER_TOOL_TITLES,
  browser_snapshot: "Snapshot browser page",
  browser_webmcp_tools: "Discover page WebMCP tools",
  browser_webmcp_call: "Call page WebMCP tool",
  browser_click: "Click browser target",
  browser_hover: "Hover browser target",
  browser_drag: "Drag between browser targets",
  browser_type: "Type into browser target",
  browser_select: "Select browser options",
  browser_press: "Press browser keys",
  browser_scroll: "Scroll browser page",
  browser_wait: "Wait for browser condition",
  browser_evaluate: "Evaluate browser expression",
} as const;
type BrowserHistoryToolName = keyof typeof BROWSER_HISTORY_TITLES;
type QooqiBrowserToolName = `qooqi_${BrowserHistoryToolName}`;
const BROWSER_HISTORY_TOOL_NAMES = Object.keys(BROWSER_HISTORY_TITLES) as BrowserHistoryToolName[];
const BROWSER_TOOL_NAME_SET = new Set<string>(BROWSER_HISTORY_TOOL_NAMES);

const QOOQI_BROWSER_TOOL_PRESENTATIONS = Object.fromEntries(
  BROWSER_HISTORY_TOOL_NAMES.map((toolName) => {
    const title = BROWSER_HISTORY_TITLES[toolName];
    return [`qooqi_${toolName}`, { running: title, completed: title, failed: title }];
  }),
) as Record<QooqiBrowserToolName, QooqiMcpToolSourcePresentation>;

/**
 * The desktop tools, spoken. Every browser tool had a curated presentation and
 * every computer tool had none, so the most consequential rows in the
 * transcript — an agent moving a pointer on the user's own machine — fell
 * through to the invented "Qooqi is handling computer click" fallback.
 *
 * The wording deliberately keeps the machine in the sentence ("this computer's
 * desktop") rather than saying "the desktop", because on the backends that
 * matter it is the user's own.
 */
const QOOQI_COMPUTER_TOOL_PRESENTATIONS = {
  qooqi_computer_screenshot: presentComputerTool("taking a screenshot", "took a screenshot"),
  qooqi_computer_get_state: presentComputerTool("reading the screen", "read the screen"),
  qooqi_computer_get_screen_size: presentComputerTool(
    "measuring the screen",
    "measured the screen",
  ),
  qooqi_computer_list_windows: presentComputerTool("listing windows", "listed the windows"),
  qooqi_computer_list_apps: presentComputerTool("listing apps", "listed the apps"),
  qooqi_computer_verify_state: presentComputerTool(
    "checking desktop state",
    "checked desktop state",
  ),
  qooqi_computer_zoom: presentComputerTool("zooming into a window", "zoomed into a window"),
  qooqi_computer_get_accessibility_tree: presentComputerTool(
    "listing apps and windows",
    "listed apps and windows",
  ),
  qooqi_computer_get_cursor_position: presentComputerTool(
    "reading the cursor position",
    "read the cursor position",
  ),
  qooqi_computer_help: presentComputerTool(
    "reading the Computer playbook",
    "read the Computer playbook",
  ),
  qooqi_computer_click: presentComputerTool("clicking the desktop", "clicked the desktop"),
  qooqi_computer_move_cursor: presentComputerTool("moving the cursor", "moved the cursor"),
  qooqi_computer_drag: presentComputerTool("dragging on the desktop", "dragged on the desktop"),
  qooqi_computer_scroll: presentComputerTool("scrolling the desktop", "scrolled the desktop"),
  qooqi_computer_type_text: presentComputerTool("typing on the desktop", "typed on the desktop"),
  qooqi_computer_press_key: presentComputerTool("pressing a key", "pressed a key"),
  qooqi_computer_set_value: presentComputerTool("setting a field", "set a field"),
  qooqi_computer_select_text: presentComputerTool("selecting text", "selected text"),
  qooqi_computer_perform_action: presentComputerTool("activating a control", "activated a control"),
  qooqi_computer_launch_app: presentComputerTool("opening an app", "opened an app"),
  qooqi_computer_activate_window: presentComputerTool("activating a window", "activated a window"),
  qooqi_computer_set_window_frame: presentComputerTool(
    "moving or resizing a window",
    "moved or resized a window",
  ),
  qooqi_computer_invoke_menu: presentComputerTool("invoking a menu item", "invoked a menu item"),
  qooqi_computer_kill_app: presentComputerTool("force-quitting an app", "force-quit an app"),
  qooqi_computer_set_window_minimized: presentComputerTool(
    "changing a window's visibility",
    "changed a window's visibility",
  ),
  qooqi_computer_set_app_visibility: presentComputerTool(
    "changing an app's visibility",
    "changed an app's visibility",
  ),
  qooqi_computer_wait: presentComputerTool("waiting for the desktop", "waited for the desktop"),
  qooqi_computer_read_clipboard: presentComputerTool("reading the clipboard", "read the clipboard"),
  qooqi_computer_write_clipboard: presentComputerTool(
    "writing to the clipboard",
    "wrote to the clipboard",
  ),
  qooqi_computer_paste: presentComputerTool("pasting text", "pasted text"),
  qooqi_computer_run: presentComputerTool("running a desktop sequence", "ran a desktop sequence"),
  qooqi_computer_inspect: presentComputerTool("inspecting the computer", "inspected the computer"),
  qooqi_computer_spaces: presentComputerTool(
    "inspecting desktop Spaces",
    "inspected desktop Spaces",
  ),
  qooqi_computer_browser_state: presentComputerTool(
    "reading the browser page",
    "read the browser page",
  ),
  qooqi_computer_browser_prepare: presentComputerTool("preparing a browser", "prepared a browser"),
  qooqi_computer_browser_navigate: presentComputerTool(
    "opening a browser page",
    "opened a browser page",
  ),
  qooqi_computer_browser_click: presentComputerTool(
    "clicking in the browser",
    "clicked in the browser",
  ),
  qooqi_computer_browser_type: presentComputerTool(
    "typing in a browser field",
    "typed in a browser field",
  ),
  qooqi_computer_browser_dialog: presentComputerTool(
    "handling a browser dialog",
    "handled a browser dialog",
  ),
  qooqi_computer_browser_upload: presentComputerTool(
    "attaching files in the browser",
    "attached files in the browser",
  ),
  qooqi_computer_browser_download: presentComputerTool("downloading a file", "downloaded a file"),
  qooqi_computer_browser_pointer: presentComputerTool(
    "using the pointer in the browser",
    "used the pointer in the browser",
  ),
  qooqi_computer_browser_press: presentComputerTool(
    "pressing Enter in the browser",
    "pressed Enter in the browser",
  ),
} as const satisfies Record<`qooqi_${ComputerToolName}`, QooqiMcpToolSourcePresentation>;

function presentComputerTool(present: string, past: string): QooqiMcpToolSourcePresentation {
  return {
    running: `Qooqi is ${present}`,
    completed: `Qooqi ${past}`,
    failed: `Qooqi couldn't finish ${present}`,
  };
}

const QOOQI_MCP_TOOL_PRESENTATIONS = {
  qooqi_context: {
    running: "Qooqi is checking its context",
    completed: "Qooqi checked its context",
    failed: "Qooqi couldn't check its context",
  },
  qooqi_capabilities: {
    running: "Qooqi is checking available agents",
    completed: "Qooqi checked available agents",
    failed: "Qooqi couldn't check available agents",
  },
  qooqi_overview: {
    running: "Qooqi is gathering an overview",
    completed: "Qooqi gathered an overview",
    failed: "Qooqi couldn't gather an overview",
  },
  qooqi_list_allowed_projects: {
    running: "Qooqi is listing allowed projects",
    completed: "Qooqi listed allowed projects",
    failed: "Qooqi couldn't list allowed projects",
  },
  qooqi_create_task: {
    running: "Qooqi is creating a task",
    completed: "Qooqi created a task",
    failed: "Qooqi couldn't create a task",
  },
  qooqi_wait_for_task: {
    running: "Qooqi is waiting for a task",
    completed: "Qooqi finished waiting for a task",
    failed: "Qooqi couldn't wait for a task",
  },
  qooqi_read_task: {
    running: "Qooqi is reading a task",
    completed: "Qooqi read a task",
    failed: "Qooqi couldn't read a task",
  },
  qooqi_list_projects: {
    running: "Qooqi is listing projects",
    completed: "Qooqi listed projects",
    failed: "Qooqi couldn't list projects",
  },
  qooqi_list_threads: {
    running: "Qooqi is listing threads",
    completed: "Qooqi listed threads",
    failed: "Qooqi couldn't list threads",
  },
  qooqi_read_thread: {
    running: "Qooqi is reading a thread",
    completed: "Qooqi read a thread",
    failed: "Qooqi couldn't read a thread",
  },
  qooqi_read_thread_activity: {
    running: "Qooqi is reading thread activity",
    completed: "Qooqi read thread activity",
    failed: "Qooqi couldn't read thread activity",
  },
  qooqi_read_thread_events: {
    running: "Qooqi is reading thread events",
    completed: "Qooqi read thread events",
    failed: "Qooqi couldn't read thread events",
  },
  qooqi_read_thread_runtime_events: {
    running: "Qooqi is reading thread runtime events",
    completed: "Qooqi read thread runtime events",
    failed: "Qooqi couldn't read thread runtime events",
  },
  qooqi_diagnose_thread: {
    running: "Qooqi is diagnosing a thread",
    completed: "Qooqi diagnosed a thread",
    failed: "Qooqi couldn't diagnose a thread",
  },
  qooqi_create_thread: {
    running: "Qooqi is creating a thread",
    completed: "Qooqi created a thread",
    failed: "Qooqi couldn't create a thread",
  },
  qooqi_create_threads: {
    running: "Qooqi is creating threads",
    completed: "Qooqi created threads",
    failed: "Qooqi couldn't create threads",
  },
  qooqi_wait_for_threads: {
    running: "Qooqi is waiting for threads",
    completed: "Qooqi finished waiting for threads",
    failed: "Qooqi couldn't wait for threads",
  },
  qooqi_send_message: {
    running: "Qooqi is sending a message",
    completed: "Qooqi sent a message",
    failed: "Qooqi couldn't send a message",
  },
  qooqi_read_kanban_board: {
    running: "Qooqi is reading the board",
    completed: "Qooqi read the board",
    failed: "Qooqi couldn't read the board",
  },
  qooqi_read_kanban_card: {
    running: "Qooqi is reading a board card",
    completed: "Qooqi read a board card",
    failed: "Qooqi couldn't read a board card",
  },
  qooqi_create_kanban_task: {
    running: "Qooqi is creating a board task",
    completed: "Qooqi created a board task",
    failed: "Qooqi couldn't create a board task",
  },
  qooqi_move_kanban_card: {
    running: "Qooqi is moving a board card",
    completed: "Qooqi moved a board card",
    failed: "Qooqi couldn't move a board card",
  },
  qooqi_show_visual: {
    running: "Qooqi is showing a visual",
    completed: "Qooqi showed a visual",
    failed: "Qooqi couldn't show a visual",
  },
  qooqi_create_todo: {
    running: "Qooqi is adding a to-do",
    completed: "Qooqi added a to-do",
    failed: "Qooqi couldn't add a to-do",
  },
  qooqi_list_todos: {
    running: "Qooqi is reading your to-dos",
    completed: "Qooqi read your to-dos",
    failed: "Qooqi couldn't read your to-dos",
  },
  qooqi_update_todo: {
    running: "Qooqi is updating a to-do",
    completed: "Qooqi updated a to-do",
    failed: "Qooqi couldn't update a to-do",
  },
  qooqi_interrupt_thread: {
    running: "Qooqi is interrupting a thread",
    completed: "Qooqi interrupted a thread",
    failed: "Qooqi couldn't interrupt a thread",
  },
  qooqi_set_thread_title: {
    running: "Qooqi is renaming a thread",
    completed: "Qooqi renamed a thread",
    failed: "Qooqi couldn't rename a thread",
  },
  qooqi_set_thread_archived: {
    running: "Qooqi is updating a thread",
    completed: "Qooqi updated a thread",
    failed: "Qooqi couldn't update a thread",
  },
  qooqi_create_automation: {
    running: "Qooqi is creating an automation",
    completed: "Qooqi created an automation",
    failed: "Qooqi couldn't create an automation",
  },
  qooqi_list_automations: {
    running: "Qooqi is listing automations",
    completed: "Qooqi listed automations",
    failed: "Qooqi couldn't list automations",
  },
  qooqi_view_automation: {
    running: "Qooqi is viewing an automation",
    completed: "Qooqi viewed an automation",
    failed: "Qooqi couldn't view an automation",
  },
  qooqi_update_automation: {
    running: "Qooqi is updating an automation",
    completed: "Qooqi updated an automation",
    failed: "Qooqi couldn't update an automation",
  },
  qooqi_update_automation_memory: {
    running: "Qooqi is updating automation memory",
    completed: "Qooqi updated automation memory",
    failed: "Qooqi couldn't update automation memory",
  },
  qooqi_report_automation_result: {
    running: "Qooqi is reporting an automation result",
    completed: "Qooqi reported an automation result",
    failed: "Qooqi couldn't report an automation result",
  },
  qooqi_cancel_automation: {
    running: "Qooqi is stopping an automation",
    completed: "Qooqi stopped an automation",
    failed: "Qooqi couldn't stop an automation",
  },
  qooqi_mates_list: {
    running: "Qooqi is checking your mates",
    completed: "Qooqi checked your mates",
    failed: "Qooqi couldn't check your mates",
  },
  qooqi_mate_delegate: {
    running: "Qooqi is handing this off to a mate",
    completed: "Qooqi handed this off to a mate",
    failed: "Qooqi couldn't hand this off to a mate",
  },
  qooqi_mate_delegations: {
    running: "Qooqi is checking hand-offs",
    completed: "Qooqi checked hand-offs",
    failed: "Qooqi couldn't check hand-offs",
  },
  qooqi_mate_propose: {
    running: "Qooqi is proposing a mate",
    completed: "Qooqi proposed a mate",
    failed: "Qooqi couldn't propose a mate",
  },
  qooqi_mate_suggest: {
    running: "Qooqi is suggesting mates",
    completed: "Qooqi suggested mates",
    failed: "Qooqi couldn't suggest mates",
  },
  qooqi_mate_add_project: {
    running: "Qooqi is adding a project",
    completed: "Qooqi added a project",
    failed: "Qooqi couldn't add a project",
  },
  ...QOOQI_BROWSER_TOOL_PRESENTATIONS,
  ...QOOQI_COMPUTER_TOOL_PRESENTATIONS,
} as const satisfies Record<string, QooqiMcpToolSourcePresentation>;

// Semantic presentation IDs are separate from the source titles used to classify historical events.
const QOOQI_MCP_TOOL_PRESENTATION_KEYS = {
  qooqi_computer_screenshot: {
    running: "common:qooqiIsTakingAScreenshot",
    completed: "common:qooqiTookAScreenshot",
    failed: "common:qooqiCouldnTFinishTakingAScreenshot",
    cancelled: "common:qooqiStoppedTakingAScreenshot",
  },
  qooqi_computer_get_state: {
    running: "common:qooqiIsReadingTheScreen",
    completed: "common:qooqiReadTheScreen",
    failed: "common:qooqiCouldnTFinishReadingTheScreen",
    cancelled: "common:qooqiStoppedReadingTheScreen",
  },
  qooqi_computer_get_screen_size: {
    running: "common:qooqiIsMeasuringTheScreen",
    completed: "common:qooqiMeasuredTheScreen",
    failed: "common:qooqiCouldnTFinishMeasuringTheScreen",
    cancelled: "common:qooqiStoppedMeasuringTheScreen",
  },
  qooqi_computer_list_windows: {
    running: "common:qooqiIsListingWindows",
    completed: "common:qooqiListedTheWindows",
    failed: "common:qooqiCouldnTFinishListingWindows",
    cancelled: "common:qooqiStoppedListingWindows",
  },
  qooqi_computer_list_apps: {
    running: "common:qooqiIsListingApps",
    completed: "common:qooqiListedTheApps",
    failed: "common:qooqiCouldnTFinishListingApps",
    cancelled: "common:qooqiStoppedListingApps",
  },
  qooqi_computer_verify_state: {
    running: "common:qooqiIsCheckingDesktopState",
    completed: "common:qooqiCheckedDesktopState",
    failed: "common:qooqiCouldnTFinishCheckingDesktopState",
    cancelled: "common:qooqiStoppedCheckingDesktopState",
  },
  qooqi_computer_zoom: {
    running: "common:qooqiIsZoomingIntoAWindow",
    completed: "common:qooqiZoomedIntoAWindow",
    failed: "common:qooqiCouldnTFinishZoomingIntoAWindow",
    cancelled: "common:qooqiStoppedZoomingIntoAWindow",
  },
  qooqi_computer_get_accessibility_tree: {
    running: "common:qooqiIsListingAppsAndWindows",
    completed: "common:qooqiListedAppsAndWindows",
    failed: "common:qooqiCouldnTFinishListingAppsAndWindows",
    cancelled: "common:qooqiStoppedListingAppsAndWindows",
  },
  qooqi_computer_get_cursor_position: {
    running: "common:qooqiIsReadingTheCursorPosition",
    completed: "common:qooqiReadTheCursorPosition",
    failed: "common:qooqiCouldnTFinishReadingTheCursorPosition",
    cancelled: "common:qooqiStoppedReadingTheCursorPosition",
  },
  qooqi_computer_help: {
    running: "common:qooqiIsReadingTheComputerPlaybook",
    completed: "common:qooqiReadTheComputerPlaybook",
    failed: "common:qooqiCouldnTFinishReadingTheComputerPlaybook",
    cancelled: "common:qooqiStoppedReadingTheComputerPlaybook",
  },
  qooqi_computer_click: {
    running: "common:qooqiIsClickingTheDesktop",
    completed: "common:qooqiClickedTheDesktop",
    failed: "common:qooqiCouldnTFinishClickingTheDesktop",
    cancelled: "common:qooqiStoppedClickingTheDesktop",
  },
  qooqi_computer_move_cursor: {
    running: "common:qooqiIsMovingTheCursor",
    completed: "common:qooqiMovedTheCursor",
    failed: "common:qooqiCouldnTFinishMovingTheCursor",
    cancelled: "common:qooqiStoppedMovingTheCursor",
  },
  qooqi_computer_drag: {
    running: "common:qooqiIsDraggingOnTheDesktop",
    completed: "common:qooqiDraggedOnTheDesktop",
    failed: "common:qooqiCouldnTFinishDraggingOnTheDesktop",
    cancelled: "common:qooqiStoppedDraggingOnTheDesktop",
  },
  qooqi_computer_scroll: {
    running: "common:qooqiIsScrollingTheDesktop",
    completed: "common:qooqiScrolledTheDesktop",
    failed: "common:qooqiCouldnTFinishScrollingTheDesktop",
    cancelled: "common:qooqiStoppedScrollingTheDesktop",
  },
  qooqi_computer_type_text: {
    running: "common:qooqiIsTypingOnTheDesktop",
    completed: "common:qooqiTypedOnTheDesktop",
    failed: "common:qooqiCouldnTFinishTypingOnTheDesktop",
    cancelled: "common:qooqiStoppedTypingOnTheDesktop",
  },
  qooqi_computer_press_key: {
    running: "common:qooqiIsPressingAKey",
    completed: "common:qooqiPressedAKey",
    failed: "common:qooqiCouldnTFinishPressingAKey",
    cancelled: "common:qooqiStoppedPressingAKey",
  },
  qooqi_computer_set_value: {
    running: "common:qooqiIsSettingAField",
    completed: "common:qooqiSetAField",
    failed: "common:qooqiCouldnTFinishSettingAField",
    cancelled: "common:qooqiStoppedSettingAField",
  },
  qooqi_computer_select_text: {
    running: "common:qooqiIsSelectingText",
    completed: "common:qooqiSelectedText",
    failed: "common:qooqiCouldnTFinishSelectingText",
    cancelled: "common:qooqiStoppedSelectingText",
  },
  qooqi_computer_perform_action: {
    running: "common:qooqiIsActivatingAControl",
    completed: "common:qooqiActivatedAControl",
    failed: "common:qooqiCouldnTFinishActivatingAControl",
    cancelled: "common:qooqiStoppedActivatingAControl",
  },
  qooqi_computer_launch_app: {
    running: "common:qooqiIsOpeningAnApp",
    completed: "common:qooqiOpenedAnApp",
    failed: "common:qooqiCouldnTFinishOpeningAnApp",
    cancelled: "common:qooqiStoppedOpeningAnApp",
  },
  qooqi_computer_activate_window: {
    running: "common:qooqiIsActivatingAWindow",
    completed: "common:qooqiActivatedAWindow",
    failed: "common:qooqiCouldnTFinishActivatingAWindow",
    cancelled: "common:qooqiStoppedActivatingAWindow",
  },
  qooqi_computer_set_window_frame: {
    running: "common:qooqiIsMovingOrResizingAWindow",
    completed: "common:qooqiMovedOrResizedAWindow",
    failed: "common:qooqiCouldnTFinishMovingOrResizingAWindow",
    cancelled: "common:qooqiStoppedMovingOrResizingAWindow",
  },
  qooqi_computer_invoke_menu: {
    running: "common:qooqiIsInvokingAMenuItem",
    completed: "common:qooqiInvokedAMenuItem",
    failed: "common:qooqiCouldnTFinishInvokingAMenuItem",
    cancelled: "common:qooqiStoppedInvokingAMenuItem",
  },
  qooqi_computer_kill_app: {
    running: "common:qooqiIsForceQuittingAnApp",
    completed: "common:qooqiForceQuitAnApp",
    failed: "common:qooqiCouldnTFinishForceQuittingAnApp",
    cancelled: "common:qooqiStoppedForceQuittingAnApp",
  },
  qooqi_computer_set_window_minimized: {
    running: "common:qooqiIsChangingAWindowSVisibility",
    completed: "common:qooqiChangedAWindowSVisibility",
    failed: "common:qooqiCouldnTFinishChangingAWindowSVisibility",
    cancelled: "common:qooqiStoppedChangingAWindowSVisibility",
  },
  qooqi_computer_set_app_visibility: {
    running: "common:qooqiIsChangingAnAppSVisibility",
    completed: "common:qooqiChangedAnAppSVisibility",
    failed: "common:qooqiCouldnTFinishChangingAnAppSVisibility",
    cancelled: "common:qooqiStoppedChangingAnAppSVisibility",
  },
  qooqi_computer_wait: {
    running: "common:qooqiIsWaitingForTheDesktop",
    completed: "common:qooqiWaitedForTheDesktop",
    failed: "common:qooqiCouldnTFinishWaitingForTheDesktop",
    cancelled: "common:qooqiStoppedWaitingForTheDesktop",
  },
  qooqi_computer_read_clipboard: {
    running: "common:qooqiIsReadingTheClipboard",
    completed: "common:qooqiReadTheClipboard",
    failed: "common:qooqiCouldnTFinishReadingTheClipboard",
    cancelled: "common:qooqiStoppedReadingTheClipboard",
  },
  qooqi_computer_write_clipboard: {
    running: "common:qooqiIsWritingToTheClipboard",
    completed: "common:qooqiWroteToTheClipboard",
    failed: "common:qooqiCouldnTFinishWritingToTheClipboard",
    cancelled: "common:qooqiStoppedWritingToTheClipboard",
  },
  qooqi_computer_paste: {
    running: "common:qooqiIsPastingText",
    completed: "common:qooqiPastedText",
    failed: "common:qooqiCouldnTFinishPastingText",
    cancelled: "common:qooqiStoppedPastingText",
  },
  qooqi_computer_run: {
    running: "common:qooqiIsRunningADesktopSequence",
    completed: "common:qooqiRanADesktopSequence",
    failed: "common:qooqiCouldnTFinishRunningADesktopSequence",
    cancelled: "common:qooqiStoppedRunningADesktopSequence",
  },
  qooqi_computer_inspect: {
    running: "common:qooqiIsInspectingTheComputer",
    completed: "common:qooqiInspectedTheComputer",
    failed: "common:qooqiCouldnTFinishInspectingTheComputer",
    cancelled: "common:qooqiStoppedInspectingTheComputer",
  },
  qooqi_computer_spaces: {
    running: "common:qooqiIsInspectingDesktopSpaces",
    completed: "common:qooqiInspectedDesktopSpaces",
    failed: "common:qooqiCouldnTFinishInspectingDesktopSpaces",
    cancelled: "common:qooqiStoppedInspectingDesktopSpaces",
  },
  qooqi_computer_browser_state: {
    running: "common:qooqiIsReadingTheBrowserPage",
    completed: "common:qooqiReadTheBrowserPage",
    failed: "common:qooqiCouldnTFinishReadingTheBrowserPage",
    cancelled: "common:qooqiStoppedReadingTheBrowserPage",
  },
  qooqi_computer_browser_prepare: {
    running: "common:qooqiIsPreparingABrowser",
    completed: "common:qooqiPreparedABrowser",
    failed: "common:qooqiCouldnTFinishPreparingABrowser",
    cancelled: "common:qooqiStoppedPreparingABrowser",
  },
  qooqi_computer_browser_navigate: {
    running: "common:qooqiIsOpeningABrowserPage",
    completed: "common:qooqiOpenedABrowserPage",
    failed: "common:qooqiCouldnTFinishOpeningABrowserPage",
    cancelled: "common:qooqiStoppedOpeningABrowserPage",
  },
  qooqi_computer_browser_click: {
    running: "common:qooqiIsClickingInTheBrowser",
    completed: "common:qooqiClickedInTheBrowser",
    failed: "common:qooqiCouldnTFinishClickingInTheBrowser",
    cancelled: "common:qooqiStoppedClickingInTheBrowser",
  },
  qooqi_computer_browser_type: {
    running: "common:qooqiIsTypingInABrowserField",
    completed: "common:qooqiTypedInABrowserField",
    failed: "common:qooqiCouldnTFinishTypingInABrowserField",
    cancelled: "common:qooqiStoppedTypingInABrowserField",
  },
  qooqi_computer_browser_dialog: {
    running: "common:qooqiIsHandlingABrowserDialog",
    completed: "common:qooqiHandledABrowserDialog",
    failed: "common:qooqiCouldnTFinishHandlingABrowserDialog",
    cancelled: "common:qooqiStoppedHandlingABrowserDialog",
  },
  qooqi_computer_browser_upload: {
    running: "common:qooqiIsAttachingFilesInTheBrowser",
    completed: "common:qooqiAttachedFilesInTheBrowser",
    failed: "common:qooqiCouldnTFinishAttachingFilesInTheBrowser",
    cancelled: "common:qooqiStoppedAttachingFilesInTheBrowser",
  },
  qooqi_computer_browser_download: {
    running: "common:qooqiIsDownloadingAFile",
    completed: "common:qooqiDownloadedAFile",
    failed: "common:qooqiCouldnTFinishDownloadingAFile",
    cancelled: "common:qooqiStoppedDownloadingAFile",
  },
  qooqi_computer_browser_pointer: {
    running: "common:qooqiIsUsingThePointerInTheBrowser",
    completed: "common:qooqiUsedThePointerInTheBrowser",
    failed: "common:qooqiCouldnTFinishUsingThePointerInThe",
    cancelled: "common:qooqiStoppedUsingThePointerInTheBrowser",
  },
  qooqi_computer_browser_press: {
    running: "common:qooqiIsPressingEnterInTheBrowser",
    completed: "common:qooqiPressedEnterInTheBrowser",
    failed: "common:qooqiCouldnTFinishPressingEnterInTheBrowser",
    cancelled: "common:qooqiStoppedPressingEnterInTheBrowser",
  },
  qooqi_context: {
    running: "chat:qooqiIsCheckingItsContext",
    completed: "chat:qooqiCheckedItsContext",
    failed: "chat:qooqiCouldnTCheckItsContext",
    cancelled: "common:qooqiStoppedCheckingItsContext",
  },
  qooqi_capabilities: {
    running: "chat:qooqiIsCheckingAvailableAgents",
    completed: "chat:qooqiCheckedAvailableAgents",
    failed: "chat:qooqiCouldnTCheckAvailableAgents",
    cancelled: "common:qooqiStoppedCheckingAvailableAgents",
  },
  qooqi_overview: {
    running: "chat:qooqiIsGatheringAnOverview",
    completed: "chat:qooqiGatheredAnOverview",
    failed: "chat:qooqiCouldnTGatherAnOverview",
    cancelled: "common:qooqiStoppedGatheringAnOverview",
  },
  qooqi_list_allowed_projects: {
    running: "chat:qooqiIsListingAllowedProjects",
    completed: "chat:qooqiListedAllowedProjects",
    failed: "chat:qooqiCouldnTListAllowedProjects",
    cancelled: "common:qooqiStoppedListingAllowedProjects",
  },
  qooqi_create_task: {
    running: "chat:qooqiIsCreatingATask",
    completed: "chat:qooqiCreatedATask",
    failed: "chat:qooqiCouldnTCreateATask",
    cancelled: "common:qooqiStoppedCreatingATask",
  },
  qooqi_wait_for_task: {
    running: "chat:qooqiIsWaitingForATask",
    completed: "chat:qooqiFinishedWaitingForATask",
    failed: "chat:qooqiCouldnTWaitForATask",
    cancelled: "common:qooqiStoppedWaitingForATask",
  },
  qooqi_read_task: {
    running: "chat:qooqiIsReadingATask",
    completed: "chat:qooqiReadATask",
    failed: "chat:qooqiCouldnTReadATask",
    cancelled: "common:qooqiStoppedReadingATask",
  },
  qooqi_list_projects: {
    running: "chat:qooqiIsListingProjects",
    completed: "chat:qooqiListedProjects",
    failed: "chat:qooqiCouldnTListProjects",
    cancelled: "common:qooqiStoppedListingProjects",
  },
  qooqi_list_threads: {
    running: "chat:qooqiIsListingThreads",
    completed: "chat:qooqiListedThreads",
    failed: "chat:qooqiCouldnTListThreads",
    cancelled: "common:qooqiStoppedListingThreads",
  },
  qooqi_read_thread: {
    running: "chat:qooqiIsReadingAThread",
    completed: "chat:qooqiReadAThread",
    failed: "chat:qooqiCouldnTReadAThread",
    cancelled: "common:qooqiStoppedReadingAThread",
  },
  qooqi_read_thread_activity: {
    running: "chat:qooqiIsReadingThreadActivity",
    completed: "chat:qooqiReadThreadActivity",
    failed: "chat:qooqiCouldnTReadThreadActivity",
    cancelled: "common:qooqiStoppedReadingThreadActivity",
  },
  qooqi_read_thread_events: {
    running: "chat:qooqiIsReadingThreadEvents",
    completed: "chat:qooqiReadThreadEvents",
    failed: "chat:qooqiCouldnTReadThreadEvents",
    cancelled: "common:qooqiStoppedReadingThreadEvents",
  },
  qooqi_read_thread_runtime_events: {
    running: "chat:qooqiIsReadingThreadRuntimeEvents",
    completed: "chat:qooqiReadThreadRuntimeEvents",
    failed: "chat:qooqiCouldnTReadThreadRuntimeEvents",
    cancelled: "common:qooqiStoppedReadingThreadRuntimeEvents",
  },
  qooqi_diagnose_thread: {
    running: "chat:qooqiIsDiagnosingAThread",
    completed: "chat:qooqiDiagnosedAThread",
    failed: "chat:qooqiCouldnTDiagnoseAThread",
    cancelled: "common:qooqiStoppedDiagnosingAThread",
  },
  qooqi_create_thread: {
    running: "chat:qooqiIsCreatingAThread",
    completed: "chat:qooqiCreatedAThread",
    failed: "chat:qooqiCouldnTCreateAThread",
    cancelled: "common:qooqiStoppedCreatingAThread",
  },
  qooqi_create_threads: {
    running: "chat:qooqiIsCreatingThreads",
    completed: "chat:qooqiCreatedThreads",
    failed: "chat:qooqiCouldnTCreateThreads",
    cancelled: "common:qooqiStoppedCreatingThreads",
  },
  qooqi_wait_for_threads: {
    running: "chat:qooqiIsWaitingForThreads",
    completed: "chat:qooqiFinishedWaitingForThreads",
    failed: "chat:qooqiCouldnTWaitForThreads",
    cancelled: "common:qooqiStoppedWaitingForThreads",
  },
  qooqi_send_message: {
    running: "chat:qooqiIsSendingAMessage",
    completed: "chat:qooqiSentAMessage",
    failed: "chat:qooqiCouldnTSendAMessage",
    cancelled: "common:qooqiStoppedSendingAMessage",
  },
  qooqi_read_kanban_board: {
    running: "chat:qooqiIsReadingTheBoard",
    completed: "chat:qooqiReadTheBoard",
    failed: "chat:qooqiCouldnTReadTheBoard",
    cancelled: "common:qooqiStoppedReadingTheBoard",
  },
  qooqi_read_kanban_card: {
    running: "chat:qooqiIsReadingABoardCard",
    completed: "chat:qooqiReadABoardCard",
    failed: "chat:qooqiCouldnTReadABoardCard",
    cancelled: "common:qooqiStoppedReadingABoardCard",
  },
  qooqi_create_kanban_task: {
    running: "chat:qooqiIsCreatingABoardTask",
    completed: "chat:qooqiCreatedABoardTask",
    failed: "chat:qooqiCouldnTCreateABoardTask",
    cancelled: "common:qooqiStoppedCreatingABoardTask",
  },
  qooqi_move_kanban_card: {
    running: "chat:qooqiIsMovingABoardCard",
    completed: "chat:qooqiMovedABoardCard",
    failed: "chat:qooqiCouldnTMoveABoardCard",
    cancelled: "common:qooqiStoppedMovingABoardCard",
  },
  qooqi_show_visual: {
    running: "chat:qooqiIsShowingAVisual",
    completed: "chat:qooqiShowedAVisual",
    failed: "chat:qooqiCouldnTShowAVisual",
    cancelled: "common:qooqiStoppedShowingAVisual",
  },
  qooqi_create_todo: {
    running: "chat:qooqiIsAddingAToDo",
    completed: "chat:qooqiAddedAToDo",
    failed: "chat:qooqiCouldnTAddAToDo",
    cancelled: "common:qooqiStoppedAddingAToDo",
  },
  qooqi_list_todos: {
    running: "chat:qooqiIsReadingYourToDos",
    completed: "chat:qooqiReadYourToDos",
    failed: "chat:qooqiCouldnTReadYourToDos",
    cancelled: "common:qooqiStoppedReadingYourToDos",
  },
  qooqi_update_todo: {
    running: "chat:qooqiIsUpdatingAToDo",
    completed: "chat:qooqiUpdatedAToDo",
    failed: "chat:qooqiCouldnTUpdateAToDo",
    cancelled: "common:qooqiStoppedUpdatingAToDo",
  },
  qooqi_interrupt_thread: {
    running: "chat:qooqiIsInterruptingAThread",
    completed: "chat:qooqiInterruptedAThread",
    failed: "chat:qooqiCouldnTInterruptAThread",
    cancelled: "common:qooqiStoppedInterruptingAThread",
  },
  qooqi_set_thread_title: {
    running: "chat:qooqiIsRenamingAThread",
    completed: "chat:qooqiRenamedAThread",
    failed: "chat:qooqiCouldnTRenameAThread",
    cancelled: "common:qooqiStoppedRenamingAThread",
  },
  qooqi_set_thread_archived: {
    running: "chat:qooqiIsUpdatingAThread",
    completed: "chat:qooqiUpdatedAThread",
    failed: "chat:qooqiCouldnTUpdateAThread",
    cancelled: "common:qooqiStoppedUpdatingAThread",
  },
  qooqi_create_automation: {
    running: "chat:qooqiIsCreatingAnAutomation",
    completed: "chat:qooqiCreatedAnAutomation",
    failed: "chat:qooqiCouldnTCreateAnAutomation",
    cancelled: "common:qooqiStoppedCreatingAnAutomation",
  },
  qooqi_list_automations: {
    running: "chat:qooqiIsListingAutomations",
    completed: "chat:qooqiListedAutomations",
    failed: "chat:qooqiCouldnTListAutomations",
    cancelled: "common:qooqiStoppedListingAutomations",
  },
  qooqi_view_automation: {
    running: "chat:qooqiIsViewingAnAutomation",
    completed: "chat:qooqiViewedAnAutomation",
    failed: "chat:qooqiCouldnTViewAnAutomation",
    cancelled: "common:qooqiStoppedViewingAnAutomation",
  },
  qooqi_update_automation: {
    running: "chat:qooqiIsUpdatingAnAutomation",
    completed: "chat:qooqiUpdatedAnAutomation",
    failed: "chat:qooqiCouldnTUpdateAnAutomation",
    cancelled: "common:qooqiStoppedUpdatingAnAutomation",
  },
  qooqi_update_automation_memory: {
    running: "chat:qooqiIsUpdatingAutomationMemory",
    completed: "chat:qooqiUpdatedAutomationMemory",
    failed: "chat:qooqiCouldnTUpdateAutomationMemory",
    cancelled: "common:qooqiStoppedUpdatingAutomationMemory",
  },
  qooqi_report_automation_result: {
    running: "chat:qooqiIsReportingAnAutomationResult",
    completed: "chat:qooqiReportedAnAutomationResult",
    failed: "chat:qooqiCouldnTReportAnAutomationResult",
    cancelled: "common:qooqiStoppedReportingAnAutomationResult",
  },
  qooqi_cancel_automation: {
    running: "chat:qooqiIsStoppingAnAutomation",
    completed: "chat:qooqiStoppedAnAutomation",
    failed: "chat:qooqiCouldnTStopAnAutomation",
    cancelled: "common:qooqiStoppedStoppingAnAutomation",
  },
  qooqi_mates_list: {
    running: "chat:qooqiIsCheckingYourMates",
    completed: "chat:qooqiCheckedYourMates",
    failed: "chat:qooqiCouldnTCheckYourMates",
    cancelled: "common:qooqiStoppedCheckingYourMates",
  },
  qooqi_mate_delegate: {
    running: "chat:qooqiIsHandingThisOffToABot",
    completed: "chat:qooqiHandedThisOffToABot",
    failed: "chat:qooqiCouldnTHandThisOffToABot",
    cancelled: "common:qooqiStoppedHandingThisOffToABot",
  },
  qooqi_mate_delegations: {
    running: "chat:qooqiIsCheckingHandOffs",
    completed: "chat:qooqiCheckedHandOffs",
    failed: "chat:qooqiCouldnTCheckHandOffs",
    cancelled: "common:qooqiStoppedCheckingHandOffs",
  },
  qooqi_mate_propose: {
    running: "chat:qooqiIsProposingABot",
    completed: "chat:qooqiProposedABot",
    failed: "chat:qooqiCouldnTProposeABot",
    cancelled: "common:qooqiStoppedProposingABot",
  },
  qooqi_mate_suggest: {
    running: "chat:qooqiIsSuggestingMates",
    completed: "chat:qooqiSuggestedMates",
    failed: "chat:qooqiCouldnTSuggestMates",
    cancelled: "common:qooqiStoppedSuggestingMates",
  },
  qooqi_mate_add_project: {
    running: "chat:qooqiIsAddingAProject",
    completed: "chat:qooqiAddedAProject",
    failed: "chat:qooqiCouldnTAddAProject",
    cancelled: "common:qooqiStoppedAddingAProject",
  },
  qooqi_browser_status: {
    running: "common:checkBrowserStatus",
    completed: "common:checkBrowserStatus",
    failed: "common:checkBrowserStatus",
    cancelled: "common:cancelledCheckBrowserStatus",
  },
  qooqi_browser_tabs: {
    running: "common:listBrowserTabs",
    completed: "common:listBrowserTabs",
    failed: "common:listBrowserTabs",
    cancelled: "common:cancelledListBrowserTabs",
  },
  qooqi_browser_open: {
    running: "common:openBrowserTab",
    completed: "common:openBrowserTab",
    failed: "common:openBrowserTab",
    cancelled: "common:cancelledOpenBrowserTab",
  },
  qooqi_browser_navigate: {
    running: "common:navigateBrowserTab",
    completed: "common:navigateBrowserTab",
    failed: "common:navigateBrowserTab",
    cancelled: "common:cancelledNavigateBrowserTab",
  },
  qooqi_browser_back: {
    running: "common:goBackInBrowserHistory",
    completed: "common:goBackInBrowserHistory",
    failed: "common:goBackInBrowserHistory",
    cancelled: "common:cancelledGoBackInBrowserHistory",
  },
  qooqi_browser_forward: {
    running: "common:goForwardInBrowserHistory",
    completed: "common:goForwardInBrowserHistory",
    failed: "common:goForwardInBrowserHistory",
    cancelled: "common:cancelledGoForwardInBrowserHistory",
  },
  qooqi_browser_reload: {
    running: "common:reloadBrowserPage",
    completed: "common:reloadBrowserPage",
    failed: "common:reloadBrowserPage",
    cancelled: "common:cancelledReloadBrowserPage",
  },
  qooqi_browser_resize: {
    running: "common:resizeBrowserViewport",
    completed: "common:resizeBrowserViewport",
    failed: "common:resizeBrowserViewport",
    cancelled: "common:cancelledResizeBrowserViewport",
  },
  qooqi_browser_screenshot: {
    running: "common:captureBrowserScreenshot",
    completed: "common:captureBrowserScreenshot",
    failed: "common:captureBrowserScreenshot",
    cancelled: "common:cancelledCaptureBrowserScreenshot",
  },
  qooqi_browser_logs: {
    running: "common:readBrowserDiagnostics",
    completed: "common:readBrowserDiagnostics",
    failed: "common:readBrowserDiagnostics",
    cancelled: "common:cancelledReadBrowserDiagnostics",
  },
  qooqi_browser_upload: {
    running: "common:uploadWorkspaceFiles",
    completed: "common:uploadWorkspaceFiles",
    failed: "common:uploadWorkspaceFiles",
    cancelled: "common:cancelledUploadWorkspaceFiles",
  },
  qooqi_browser_run: {
    running: "common:runBrowserActions",
    completed: "common:runBrowserActions",
    failed: "common:runBrowserActions",
    cancelled: "common:cancelledRunBrowserActions",
  },
  qooqi_browser_close: {
    running: "common:closeBrowserTab",
    completed: "common:closeBrowserTab",
    failed: "common:closeBrowserTab",
    cancelled: "common:cancelledCloseBrowserTab",
  },
  qooqi_browser_snapshot: {
    running: "chat:snapshotBrowserPage",
    completed: "chat:snapshotBrowserPage",
    failed: "chat:snapshotBrowserPage",
    cancelled: "common:cancelledSnapshotBrowserPage",
  },
  qooqi_browser_webmcp_tools: {
    running: "chat:discoverPageWebMCPTools",
    completed: "chat:discoverPageWebMCPTools",
    failed: "chat:discoverPageWebMCPTools",
    cancelled: "common:cancelledDiscoverPageWebMCPTools",
  },
  qooqi_browser_webmcp_call: {
    running: "chat:callPageWebMCPTool",
    completed: "chat:callPageWebMCPTool",
    failed: "chat:callPageWebMCPTool",
    cancelled: "common:cancelledCallPageWebMCPTool",
  },
  qooqi_browser_click: {
    running: "chat:clickBrowserTarget",
    completed: "chat:clickBrowserTarget",
    failed: "chat:clickBrowserTarget",
    cancelled: "common:cancelledClickBrowserTarget",
  },
  qooqi_browser_hover: {
    running: "chat:hoverBrowserTarget",
    completed: "chat:hoverBrowserTarget",
    failed: "chat:hoverBrowserTarget",
    cancelled: "common:cancelledHoverBrowserTarget",
  },
  qooqi_browser_drag: {
    running: "chat:dragBetweenBrowserTargets",
    completed: "chat:dragBetweenBrowserTargets",
    failed: "chat:dragBetweenBrowserTargets",
    cancelled: "common:cancelledDragBetweenBrowserTargets",
  },
  qooqi_browser_type: {
    running: "chat:typeIntoBrowserTarget",
    completed: "chat:typeIntoBrowserTarget",
    failed: "chat:typeIntoBrowserTarget",
    cancelled: "common:cancelledTypeIntoBrowserTarget",
  },
  qooqi_browser_select: {
    running: "chat:selectBrowserOptions",
    completed: "chat:selectBrowserOptions",
    failed: "chat:selectBrowserOptions",
    cancelled: "common:cancelledSelectBrowserOptions",
  },
  qooqi_browser_press: {
    running: "chat:pressBrowserKeys",
    completed: "chat:pressBrowserKeys",
    failed: "chat:pressBrowserKeys",
    cancelled: "common:cancelledPressBrowserKeys",
  },
  qooqi_browser_scroll: {
    running: "chat:scrollBrowserPage",
    completed: "chat:scrollBrowserPage",
    failed: "chat:scrollBrowserPage",
    cancelled: "common:cancelledScrollBrowserPage",
  },
  qooqi_browser_wait: {
    running: "chat:waitForBrowserCondition",
    completed: "chat:waitForBrowserCondition",
    failed: "chat:waitForBrowserCondition",
    cancelled: "common:cancelledWaitForBrowserCondition",
  },
  qooqi_browser_evaluate: {
    running: "chat:evaluateBrowserExpression",
    completed: "chat:evaluateBrowserExpression",
    failed: "chat:evaluateBrowserExpression",
    cancelled: "common:cancelledEvaluateBrowserExpression",
  },
} as const satisfies Record<
  keyof typeof QOOQI_MCP_TOOL_PRESENTATIONS,
  Record<QooqiMcpToolStatus, string>
>;

type QooqiMcpToolKey = keyof typeof QOOQI_MCP_TOOL_PRESENTATIONS;

const NON_ALNUM_RUN_RE = /[^a-z0-9]+/g;
const EDGE_UNDERSCORES_RE = /^_+|_+$/g;
const WHITESPACE_CHAR_RE = /\s/;
const WHITESPACE_RUN_RE = /\s+/g;
const UNDERSCORE_OR_HYPHEN_RE = /[_-]/;
const HEREDOC_RE = /(^|\s)<<-?\s*['"]?[A-Za-z0-9_]+/;

function normalizeQooqiMcpIdentifier(value: string): string {
  const len = value.length;
  if (len === 0) return "";
  // Fast ASCII single-pass: avoids regex & allocation for already-normalized identifiers
  // while falling back to standard JS lowercase/regex when any non-ASCII char is present.
  let cleanAscii = true;
  let prevUnderscore = true;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x7f) {
      return value.toLowerCase().replace(NON_ALNUM_RUN_RE, "_").replace(EDGE_UNDERSCORES_RE, "");
    }
    const isLowerAlnum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isLowerAlnum) {
      prevUnderscore = false;
    } else if (code === 95 && !prevUnderscore && i < len - 1) {
      prevUnderscore = true;
    } else {
      cleanAscii = false;
    }
  }
  if (cleanAscii && !prevUnderscore) {
    return value;
  }

  let out = "";
  let inSep = false;
  let hasContent = false;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      if (inSep && hasContent) out += "_";
      inSep = false;
      hasContent = true;
      out += value[i]!;
    } else if (code >= 65 && code <= 90) {
      if (inSep && hasContent) out += "_";
      inSep = false;
      hasContent = true;
      out += String.fromCharCode(code + 32);
    } else {
      inSep = true;
    }
  }
  return out;
}

const QOOQI_BROWSER_TOOL_NAME_BY_PRESENTATION = new Map<string, QooqiBrowserToolName>(
  BROWSER_HISTORY_TOOL_NAMES.map((toolName) => [
    normalizeQooqiMcpIdentifier(BROWSER_HISTORY_TITLES[toolName]),
    `qooqi_${toolName}`,
  ]),
);

const QOOQI_MCP_TOOL_NAME_BY_NORMALIZED_PRESENTATION = (() => {
  const map = new Map<string, QooqiMcpToolKey>();
  for (const [toolName, presentation] of Object.entries(QOOQI_MCP_TOOL_PRESENTATIONS)) {
    const key = toolName as QooqiMcpToolKey;
    const running = normalizeQooqiMcpIdentifier(presentation.running);
    if (!map.has(running)) map.set(running, key);
    const completed = normalizeQooqiMcpIdentifier(presentation.completed);
    if (!map.has(completed)) map.set(completed, key);
    const failed = normalizeQooqiMcpIdentifier(presentation.failed);
    if (!map.has(failed)) map.set(failed, key);
  }
  return map;
})();

function extractQooqiMcpToolName(normalizedCandidate: string): string | null {
  if (BROWSER_TOOL_NAME_SET.has(normalizedCandidate)) {
    return `qooqi_${normalizedCandidate}`;
  }
  if (normalizedCandidate.startsWith("mcp_qooqi_qooqi_")) {
    return normalizedCandidate.slice("mcp_qooqi_".length);
  }
  if (normalizedCandidate.startsWith("mcp_qooqi_")) {
    return `qooqi_${normalizedCandidate.slice("mcp_qooqi_".length)}`;
  }
  if (normalizedCandidate.startsWith("qooqi_qooqi_")) {
    return normalizedCandidate.slice("qooqi_".length);
  }
  if (normalizedCandidate.startsWith("qooqi_")) {
    return normalizedCandidate;
  }
  return null;
}

function resolveQooqiBrowserToolNameFromCandidate(
  candidate: string | null | undefined,
): QooqiBrowserToolName | null {
  if (!candidate) return null;
  const normalizedCandidate = normalizeQooqiMcpIdentifier(candidate);
  const extractedToolName = extractQooqiMcpToolName(normalizedCandidate);
  const candidateToolName =
    extractedToolName ??
    QOOQI_BROWSER_TOOL_NAME_BY_PRESENTATION.get(normalizedCandidate) ??
    normalizedCandidate;
  return Object.hasOwn(QOOQI_BROWSER_TOOL_PRESENTATIONS, candidateToolName)
    ? (candidateToolName as QooqiBrowserToolName)
    : null;
}

const FALLBACK_QOOQI_STATUS_KEYS: Readonly<Record<QooqiMcpToolStatus, string>> = {
  running: "chat:qooqiIsHandling",
  completed: "chat:qooqiHandled",
  failed: "chat:qooqiCouldnTHandle",
  cancelled: "chat:qooqiStoppedHandling",
};

function fallbackQooqiMcpToolTitle(
  toolName: string,
  status: QooqiMcpToolStatus,
  translate: typeof t,
): string {
  const action =
    toolName
      .replace(/^qooqi_/, "")
      .replace(/_+/g, " ")
      .trim() || translate("chat:anAction");
  return translate(FALLBACK_QOOQI_STATUS_KEYS[status], { action });
}

function resolveQooqiMcpToolTitleFromCandidate(
  candidate: string | null | undefined,
  status: QooqiMcpToolStatus,
  translate: typeof t,
): string | null {
  if (!candidate) {
    return null;
  }
  const normalizedCandidate = normalizeQooqiMcpIdentifier(candidate);
  const matchedToolKey = QOOQI_MCP_TOOL_NAME_BY_NORMALIZED_PRESENTATION.get(normalizedCandidate);
  if (matchedToolKey) {
    return translate(QOOQI_MCP_TOOL_PRESENTATION_KEYS[matchedToolKey][status]);
  }
  const toolName = extractQooqiMcpToolName(normalizedCandidate);
  if (toolName && Object.hasOwn(QOOQI_MCP_TOOL_PRESENTATIONS, toolName)) {
    return translate(QOOQI_MCP_TOOL_PRESENTATION_KEYS[toolName as QooqiMcpToolKey][status]);
  }
  // Free-text summaries (e.g. reconciler activity lines) can begin with the
  // word "Qooqi" and normalize into a fake tool identifier; only
  // identifier-shaped candidates may take an invented fallback presentation.
  if (WHITESPACE_CHAR_RE.test(candidate.trim())) {
    return null;
  }
  if (normalizedCandidate.startsWith("qooqi_is_handling_")) {
    return fallbackQooqiMcpToolTitle(
      `qooqi_${normalizedCandidate.slice("qooqi_is_handling_".length)}`,
      status,
      translate,
    );
  }
  if (normalizedCandidate.startsWith("qooqi_handled_")) {
    return fallbackQooqiMcpToolTitle(
      `qooqi_${normalizedCandidate.slice("qooqi_handled_".length)}`,
      status,
      translate,
    );
  }
  if (normalizedCandidate.startsWith("qooqi_couldn_t_handle_")) {
    return fallbackQooqiMcpToolTitle(
      `qooqi_${normalizedCandidate.slice("qooqi_couldn_t_handle_".length)}`,
      status,
      translate,
    );
  }
  if (!toolName) {
    return null;
  }
  return fallbackQooqiMcpToolTitle(toolName, status, translate);
}

export type QooqiMcpToolStatus = "running" | "completed" | "failed" | "cancelled";

export interface QooqiMcpToolTitleInput {
  readonly toolName?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly fallbackLabel?: string | null | undefined;
  readonly status?: QooqiMcpToolStatus | undefined;
}

export function isQooqiBrowserToolCall(input: QooqiMcpToolTitleInput): boolean {
  return (
    resolveQooqiBrowserToolNameFromCandidate(input.toolName) !== null ||
    resolveQooqiBrowserToolNameFromCandidate(input.title) !== null ||
    resolveQooqiBrowserToolNameFromCandidate(input.fallbackLabel) !== null
  );
}

// Every provider exposes Qooqi's MCP tools differently: MCP, dynamic, and even
// file-change rows can all represent the same gateway action. Normalize by tool
// identity instead of provider item type so transport details never reach the UI.
export function deriveQooqiMcpToolTitle(
  input: QooqiMcpToolTitleInput,
  translate: typeof t = t,
): string | null {
  const status = input.status ?? "completed";
  return (
    resolveQooqiMcpToolTitleFromCandidate(input.toolName, status, translate) ??
    resolveQooqiMcpToolTitleFromCandidate(input.title, status, translate) ??
    resolveQooqiMcpToolTitleFromCandidate(input.fallbackLabel, status, translate)
  );
}

export function sanitizeQooqiMcpToolPreview(
  input: {
    readonly preview?: string | null | undefined;
    readonly heading: string;
    readonly status?: QooqiMcpToolStatus | undefined;
  },
  translate: typeof t = t,
): string | null {
  const preview = input.preview?.trim();
  if (!preview) return null;
  const previewTitle = deriveQooqiMcpToolTitle({ title: preview, status: input.status }, translate);
  if (
    previewTitle &&
    normalizeToolTextForComparison(previewTitle) === normalizeToolTextForComparison(input.heading)
  ) {
    return null;
  }
  return preview;
}

export function deriveReadableToolTitle(
  input: ReadableToolTitleInput,
  translate: typeof t = t,
): string | null {
  const normalizedTitle = input.title ? normalizeCompactToolLabel(input.title) : "";

  if (normalizedTitle.length > 0 && !isGenericToolTitle(normalizedTitle)) {
    return (input.itemType === "mcp_tool_call" || input.itemType === "dynamic_tool_call") &&
      UNDERSCORE_OR_HYPHEN_RE.test(normalizedTitle)
      ? (normalizeToolDescriptor(normalizedTitle, translate) ?? normalizedTitle)
      : normalizedTitle;
  }

  const commandLike = input.itemType === "command_execution" || input.requestKind === "command";
  if (commandLike && input.command) {
    const commandLabel = deriveReadableCommandVerb(
      input.command,
      input.isRunning ?? false,
      translate,
    );
    if (commandLabel) {
      return commandLabel;
    }
  }

  const descriptor = normalizeToolDescriptor(
    extractToolDescriptorFromPayload(input.payload),
    translate,
  );
  if (descriptor && !isGenericToolTitle(descriptor)) {
    return descriptor;
  }

  // A generic request kind describes the transport, while the payload can name
  // the actual tool. Only use it after the provider metadata has been checked.
  const requestKindLabel = humanizeRequestKind(input.requestKind, input.itemType, translate);
  if (requestKindLabel) {
    return requestKindLabel;
  }

  const normalizedFallback = normalizeCompactToolLabel(input.fallbackLabel);
  if (normalizedFallback.length > 0 && !isGenericToolTitle(normalizedFallback)) {
    return normalizedFallback;
  }
  if (normalizedTitle.length > 0) {
    return normalizedTitle;
  }
  if (normalizedFallback.length > 0) {
    return normalizedFallback;
  }
  return null;
}

export interface ReadableCommandDisplay {
  readonly verb: string;
  readonly target: string;
  readonly fullCommand: string;
}

// "read" and "search" split the read-only inspections so a file read and a
// pattern search wear different glyphs; listings (`ls`) are plain commands.
export type CommandVisualKind = "read" | "search" | "git" | "github" | "terminal";

function humanizeRequestKind(
  requestKind: ReadableToolTitleInput["requestKind"],
  itemType: ReadableToolTitleInput["itemType"],
  translate: typeof t,
): string | null {
  if (requestKind === "file-read") return translate("chat:detail_read", { context: "command" });
  if (requestKind === "file-change" || itemType === "file_change")
    return translate("chat:timeline_edited");
  if (requestKind === "tool") return translate("chat:tool");
  // Don't handle command types here — let humanizeCommandToolLabel produce more specific labels
  if (itemType === "web_search") return translate("chat:searchedTheWeb");
  if (itemType === "image_generation") return translate("chat:generatedImage_generatedImage");
  if (itemType === "image_view") return translate("chat:viewedImage");
  if (itemType === "collab_agent_tool_call") return translate("chat:agentTask");
  return null;
}

const GENERIC_TOOL_TITLES = new Set([
  "tool",
  "tool call",
  "dynamic tool call",
  "mcp tool call",
  "agent task",
  "subagent task",
  "task",
  "command run",
  "ran command",
  "running command",
  "command execution",
  "file change",
  "find",
  "read file",
]);

export function isGenericToolTitle(value: string): boolean {
  const normalized = value.toLowerCase().replace(NON_ALNUM_RUN_RE, " ").trim();
  return GENERIC_TOOL_TITLES.has(normalized);
}

function normalizeToolDescriptor(value: string | null, translate: typeof t): string | null {
  if (!value) {
    return null;
  }
  const computerTool = computerToolName(value);
  if (computerTool) {
    return translate(COMPUTER_TOOL_TITLE_KEYS[computerTool], { context: "computerTool" });
  }
  const mcpIdentifier = humanizeMcpToolIdentifier(value);
  if (mcpIdentifier) {
    return mcpIdentifier;
  }
  const normalized = value.replace(/[_-]/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }
  const dedupedTokens: string[] = [];
  for (const token of normalized.split(" ")) {
    if (dedupedTokens.at(-1)?.toLowerCase() === token.toLowerCase()) {
      continue;
    }
    dedupedTokens.push(token);
  }
  const collapsed = dedupedTokens.join(" ").trim();
  if (!collapsed) {
    return null;
  }
  const lowerCollapsed = collapsed.toLowerCase();
  if (lowerCollapsed === "read") {
    return translate("chat:detail_read", { context: "command" });
  }
  if (lowerCollapsed === "search" || lowerCollapsed === "find" || lowerCollapsed === "searched") {
    return translate("workspace:primaryActions_search");
  }
  const readable = /[_-]/.test(value) ? humanizeMcpToken(collapsed) : collapsed;
  return readable.length > 64 ? `${readable.slice(0, 61).trimEnd()}...` : readable;
}

function humanizeMcpToken(value: string | undefined): string {
  if (!value) {
    return "";
  }
  const normalized = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    return "";
  }

  return normalized
    .split(" ")
    .map((token) => {
      const lower = token.toLowerCase();
      if (lower === "mcp") return "MCP";
      if (token.toUpperCase() === token && token.length <= 5) return token;
      return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join(" ");
}

const DESCRIPTOR_KEYS = ["kind", "name", "tool", "tool_name", "toolName", "title"] as const;
const MCP_SERVER_TOOL_NESTED_KEYS = [
  "item",
  "data",
  "event",
  "payload",
  "result",
  "input",
  "call",
  "invocation",
  "source",
] as const;
const DESCRIPTOR_NESTED_KEYS = [
  "item",
  "data",
  "event",
  "payload",
  "result",
  "input",
  "tool",
  "call",
] as const;

function extractToolDescriptorFromPayload(
  payload: Record<string, unknown> | null | undefined,
): string | null {
  if (!payload) {
    return null;
  }
  const mcpServerTool = extractMcpServerToolDescriptor(payload, 0);
  if (mcpServerTool) {
    return mcpServerTool;
  }
  return findFirstNonGenericDescriptor(payload, 0, { seen: 0 });
}

function extractMcpServerToolDescriptor(value: unknown, depth: number): string | null {
  const pair = findMcpServerToolPair(value, depth);
  return pair ? humanizeMcpServerTool(pair.server, pair.tool) : null;
}

// Codex reports MCP calls as `{ server, tool }` somewhere inside the payload.
function findMcpServerToolPair(
  value: unknown,
  depth: number,
): { readonly server: string; readonly tool: string } | null {
  if (depth > 4 || !value || typeof value !== "object") {
    return null;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const nested = findMcpServerToolPair(entry, depth + 1);
      if (nested) {
        return nested;
      }
    }
    return null;
  }

  const record = value as Record<string, unknown>;
  if (typeof record.server === "string" && typeof record.tool === "string") {
    return { server: record.server, tool: record.tool };
  }
  for (let i = 0; i < MCP_SERVER_TOOL_NESTED_KEYS.length; i += 1) {
    const nested = findMcpServerToolPair(record[MCP_SERVER_TOOL_NESTED_KEYS[i]!], depth + 1);
    if (nested) {
      return nested;
    }
  }
  return null;
}

/**
 * The MCP server behind a tool call: Claude names tools `mcp__<server>__<tool>`,
 * Codex reports a `{ server, tool }` pair in the payload. Null for other tools.
 */
export function extractMcpServerName(
  toolName: string | null | undefined,
  payload: unknown,
): string | null {
  const trimmed = toolName?.trim() ?? "";
  if (trimmed.startsWith("mcp__")) {
    const server = trimmed.split("__")[1]?.trim();
    if (server) return server;
  }
  const server = findMcpServerToolPair(payload, 0)?.server.trim();
  return server ? server : null;
}

function findFirstNonGenericDescriptor(
  value: unknown,
  depth: number,
  state: { seen: number },
): string | null {
  if (depth > 4 || state.seen >= 24) {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) {
      state.seen += 1;
      if (!isGenericToolTitle(normalizeCompactToolLabel(trimmed))) {
        return trimmed;
      }
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findFirstNonGenericDescriptor(value[i], depth + 1, state);
      if (found) {
        return found;
      }
      if (state.seen >= 24) {
        return null;
      }
    }
    return null;
  }
  if (!value || typeof value !== "object") {
    return null;
  }

  const record = value as Record<string, unknown>;
  for (let i = 0; i < DESCRIPTOR_KEYS.length; i += 1) {
    const raw = record[DESCRIPTOR_KEYS[i]!];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) {
        state.seen += 1;
        if (!isGenericToolTitle(normalizeCompactToolLabel(trimmed))) {
          return trimmed;
        }
        if (state.seen >= 24) {
          return null;
        }
      }
    }
  }
  for (let i = 0; i < DESCRIPTOR_NESTED_KEYS.length; i += 1) {
    const nestedKey = DESCRIPTOR_NESTED_KEYS[i]!;
    if (nestedKey in record) {
      const found = findFirstNonGenericDescriptor(record[nestedKey], depth + 1, state);
      if (found) {
        return found;
      }
      if (state.seen >= 24) {
        return null;
      }
    }
  }
  return null;
}

// Read-only inspection commands: file reads wear the file glyph, searches and
// finds the magnifier; listings and everything else keep the terminal icon.
// These sets are the single source of truth for both the command labels below
// and the icon decision.
const READ_FILE_COMMAND_TOOLS = new Set(["cat", "nl", "head", "tail", "sed", "less", "more"]);
const SEARCH_COMMAND_TOOLS = new Set(["rg", "grep", "ag", "ack"]);
const FIND_COMMAND_TOOLS = new Set(["find", "fd"]);
const LIST_COMMAND_TOOLS = new Set(["ls"]);

const COMMAND_DISPLAY_WRAPPER_TOOLS = new Set([
  "env",
  "timeout",
  "gtimeout",
  "nice",
  "arch",
  "command",
]);
const READ_TARGET_PREFIX_TOOLS = new Set([
  ...READ_FILE_COMMAND_TOOLS,
  ...COMMAND_DISPLAY_WRAPPER_TOOLS,
  "builtin",
  "cd",
  "source",
  ".",
  "set",
  "export",
  "bash",
  "zsh",
  "sh",
]);
const SHELL_WRAPPER_BASENAMES = new Set(["bash", "zsh", "sh"]);

function deriveReadableCommandVerb(
  rawCommand: string,
  isRunning: boolean,
  translate: typeof t,
): string {
  const command = stripCommandDisplayWrappers(unwrapShellCommandIfPresent(rawCommand));
  const primaryCommand = firstShellCommandSegment(command);
  const [tool, args] = splitNormalizedToolAndArgs(primaryCommand);

  if (READ_FILE_COMMAND_TOOLS.has(tool)) {
    return translate(isRunning ? "chat:reading" : "chat:detail_read", { context: "command" });
  }
  if (SEARCH_COMMAND_TOOLS.has(tool)) {
    return translate(isRunning ? "chat:searching" : "chat:searched", { context: "command" });
  }
  if (LIST_COMMAND_TOOLS.has(tool)) {
    return translate(isRunning ? "chat:listing" : "chat:listed", { context: "command" });
  }
  if (FIND_COMMAND_TOOLS.has(tool)) {
    return translate(isRunning ? "chat:finding" : "chat:found", { context: "command" });
  }
  switch (tool) {
    case "mkdir":
      return translate(isRunning ? "chat:creating" : "settings:created", { context: "command" });
    case "rm":
      return translate(isRunning ? "chat:removing" : "chat:removed", { context: "command" });
    case "cp":
      return translate(isRunning ? "chat:copying" : "chat:theme_copied", { context: "command" });
    case "mv":
      return translate(isRunning ? "chat:moving" : "chat:moved", { context: "command" });
    case "git":
      return humanizeGitVerb(extractGitSubcommand(args), isRunning, translate);
    default:
      return translate(isRunning ? "chat:runStatus_running" : "chat:ran", { context: "command" });
  }
}

// Derives the compact command sentence shown inline while preserving the full command for hover/detail UI.
export function deriveReadableCommandDisplay(
  rawCommand: string,
  isRunning = false,
  translate: typeof t = t,
): ReadableCommandDisplay {
  const command = stripCommandDisplayWrappers(unwrapShellCommandIfPresent(rawCommand));
  const primaryCommand = firstShellCommandSegment(command);
  const [tool, args] = splitNormalizedToolAndArgs(primaryCommand);

  if (READ_FILE_COMMAND_TOOLS.has(tool)) {
    return {
      verb: translate(isRunning ? "chat:reading" : "chat:detail_read", { context: "command" }),
      target: lastPathComponents(args, translate("common:file"), translate),
      fullCommand: rawCommand,
    };
  }
  if (SEARCH_COMMAND_TOOLS.has(tool)) {
    return {
      verb: translate(isRunning ? "chat:searching" : "chat:searched", { context: "command" }),
      target: searchSummary(args, translate),
      fullCommand: rawCommand,
    };
  }
  if (LIST_COMMAND_TOOLS.has(tool)) {
    return {
      verb: translate(isRunning ? "chat:listing" : "chat:listed", { context: "command" }),
      target: lastPathComponents(args, translate("workspace:directory"), translate),
      fullCommand: rawCommand,
    };
  }
  if (FIND_COMMAND_TOOLS.has(tool)) {
    return {
      verb: translate(isRunning ? "chat:finding" : "chat:found", { context: "command" }),
      target: findTarget(args, translate("chat:files"), translate),
      fullCommand: rawCommand,
    };
  }

  switch (tool) {
    case "mkdir":
      return {
        verb: translate(isRunning ? "chat:creating" : "settings:created", { context: "command" }),
        target: lastPathComponents(args, translate("workspace:directory"), translate),
        fullCommand: rawCommand,
      };
    case "rm":
      return {
        verb: translate(isRunning ? "chat:removing" : "chat:removed", { context: "command" }),
        target: lastPathComponents(args, translate("common:file"), translate),
        fullCommand: rawCommand,
      };
    case "cp":
    case "mv":
      return {
        verb: translate(
          isRunning
            ? tool === "cp"
              ? "chat:copying"
              : "chat:moving"
            : tool === "cp"
              ? "chat:theme_copied"
              : "chat:moved",
          { context: "command" },
        ),
        target: lastPathComponents(args, translate("common:file"), translate),
        fullCommand: rawCommand,
      };
    case "git":
      return humanizeGitCommand(args, rawCommand, isRunning, translate);
    case "node":
    case "bun":
    case "deno":
    case "python":
    case "python3":
    case "ruby":
    case "perl":
      return {
        verb: translate(isRunning ? "chat:runStatus_running" : "chat:ran", { context: "command" }),
        target: inlineScriptTarget(tool, command, args, translate) ?? compactInlineCommand(command),
        fullCommand: rawCommand,
      };
    case "osascript":
      return {
        verb: translate(isRunning ? "chat:runStatus_running" : "chat:ran", { context: "command" }),
        target: "AppleScript",
        fullCommand: rawCommand,
      };
    default:
      return {
        verb: translate(isRunning ? "chat:runStatus_running" : "chat:ran", { context: "command" }),
        target: compactInlineCommand(command),
        fullCommand: rawCommand,
      };
  }
}

function firstCommandExecutable(rawCommand: string): string {
  const trimmed = rawCommand.trim();
  const match = /^(?:"([^"]+)"|'([^']+)'|(\S+))/u.exec(trimmed);
  const executable = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
  return executable.split(/[\\/]/u).at(-1)?.toLowerCase() ?? "";
}

// The object half of a command row's sentence ("Searched <for foo in src>"),
// kept short enough to read inline. Shell wrappers that carry no meaning for a
// human (a full pwsh.exe path) collapse to the shell's friendly name.
export function deriveFriendlyCommandTarget(rawCommand: string): string {
  const executable = firstCommandExecutable(rawCommand);
  if (
    executable === "pwsh" ||
    executable === "pwsh.exe" ||
    executable === "powershell" ||
    executable === "powershell.exe"
  ) {
    return "PowerShell";
  }
  if (executable === "cmd" || executable === "cmd.exe") {
    return t("chat:commandPrompt");
  }

  const target = deriveReadableCommandDisplay(rawCommand).target.trim();
  return target.length <= 72 ? target : `${target.slice(0, 69).trimEnd()}…`;
}

// Extracts the leading command token when it contains no quotes/escapes and is
// not a shell or display wrapper, avoiding full-string normalization on huge commands.
function fastLeadingToolBasename(trimmed: string): string | null {
  const len = trimmed.length;
  if (len === 0) return null;
  let end = 0;
  while (end < len) {
    const code = trimmed.charCodeAt(end);
    if (
      code <= 32 ||
      code === 124 /* | */ ||
      code === 59 /* ; */ ||
      (code === 38 /* & */ && trimmed.charCodeAt(end + 1) === 38)
    ) {
      break;
    }
    if (code === 34 /* " */ || code === 39 /* ' */ || code === 92 /* \ */ || code > 0x7f) {
      return null;
    }
    end += 1;
  }
  if (end === 0) return null;
  const token = end === len ? trimmed : trimmed.slice(0, end);
  const tool = basenameOfPath(token).toLowerCase();
  if (SHELL_WRAPPER_BASENAMES.has(tool) || COMMAND_DISPLAY_WRAPPER_TOOLS.has(tool)) {
    return null;
  }
  return tool;
}

// Classifies command rows for transcript glyphs after peeling away shell/env wrappers.
// This keeps `git -C`, `env ... gh`, and `/bin/zsh -lc "cd ... && git ..."` visually branded.
export function resolveCommandVisualKind(rawCommand: string): CommandVisualKind {
  if (deriveCommandReadTargets(rawCommand) !== null) {
    return "read";
  }
  const trimmed = rawCommand.trim();
  const fastTool = fastLeadingToolBasename(trimmed);
  const tool =
    fastTool ??
    splitNormalizedToolAndArgs(
      firstShellCommandSegment(
        stripCommandDisplayWrappers(unwrapShellCommandIfPresent(rawCommand)),
      ),
    )[0];
  if (SEARCH_COMMAND_TOOLS.has(tool) || FIND_COMMAND_TOOLS.has(tool)) {
    return "search";
  }
  if (tool === "git") {
    return "git";
  }
  if (tool === "gh" || tool === "hub") {
    return "github";
  }
  return "terminal";
}

export function deriveInlineCommandCall(rawCommand: string): string {
  return stripCommandDisplayWrappers(unwrapShellCommandIfPresent(rawCommand));
}

// The command a row shows: what actually ran, minus the shell wrapper
// (`/bin/zsh -lc "…"`) and leading `cd <dir> &&` preambles. Pipes, chains and
// quoting stay verbatim, unlike `deriveInlineCommandCall`, which keeps only the
// first pipeline stage for classification.
export function deriveLiteralCommand(rawCommand: string): string {
  let value = rawCommand.trim();
  const unwrapped = stripShellWrapperPrefix(value);
  if (unwrapped !== null) {
    value = unwrapped;
  }
  return collapseWhitespaceTrim(stripLeadingShellPreambles(value));
}

// Files a command only reads, or null when the command does anything else.
// A row may say "Read <file>" instead of the literal command only when that
// is the whole story: no pipes, chains, redirects or substitutions, and no
// in-place edit (`sed -i`).
export function deriveCommandReadTargets(rawCommand: string): string[] | null {
  const trimmed = rawCommand.trim();
  if (trimmed.length === 0) {
    return null;
  }
  // Fast exit: unless the command starts with a read tool, shell wrapper, display
  // wrapper, shell setup preamble, or env assignment, it can never resolve to a read target.
  let firstEnd = 0;
  while (firstEnd < trimmed.length) {
    const code = trimmed.charCodeAt(firstEnd);
    if (code <= 32 || code > 0x7f) break;
    firstEnd += 1;
  }
  if (firstEnd > 0 && (firstEnd === trimmed.length || trimmed.charCodeAt(firstEnd) <= 32)) {
    const firstToken = firstEnd === trimmed.length ? trimmed : trimmed.slice(0, firstEnd);
    if (
      !firstToken.includes("=") &&
      !READ_TARGET_PREFIX_TOOLS.has(basenameOfPath(firstToken).toLowerCase())
    ) {
      return null;
    }
  }
  const literal = deriveLiteralCommand(rawCommand);
  if (literal.length === 0 || hasUnquotedShellOperator(literal)) {
    return null;
  }
  const [tool, args] = splitNormalizedToolAndArgs(stripCommandDisplayWrappers(literal));
  if (!READ_FILE_COMMAND_TOOLS.has(tool)) {
    return null;
  }
  const tokens = tokenizeCommandArgs(args);
  const files: string[] = [];
  let skipNext = false;
  let sedScriptPending = tool === "sed";
  let sedPrintOnly = false;
  for (const token of tokens) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      if (tool === "sed") {
        if (token === "-i" || token.startsWith("-i") || token.startsWith("--in-place")) {
          return null;
        }
        if (token === "-n" || token === "--quiet" || token === "--silent") {
          sedPrintOnly = true;
        }
        if (token === "-e" || token === "--expression") {
          sedScriptPending = false;
          skipNext = true;
        }
      }
      if ((tool === "head" || tool === "tail") && (token === "-n" || token === "-c")) {
        skipNext = true;
      }
      continue;
    }
    if (sedScriptPending) {
      sedScriptPending = false;
      continue;
    }
    files.push(compactPath(token));
  }
  if (tool === "sed" && !sedPrintOnly) {
    return null;
  }
  return files.length > 0 ? files : null;
}

const SHELL_WRAPPER_PREFIXES = [
  "/usr/bin/bash -lc ",
  "/usr/bin/bash -c ",
  "/bin/bash -lc ",
  "/bin/bash -c ",
  "/usr/bin/zsh -lc ",
  "/usr/bin/zsh -c ",
  "/bin/zsh -lc ",
  "/bin/zsh -c ",
  "/bin/sh -lc ",
  "/bin/sh -c ",
  "bash -lc ",
  "bash -c ",
  "zsh -lc ",
  "zsh -c ",
  "sh -lc ",
  "sh -c ",
];
const MAX_SHELL_WRAPPER_PREFIX_LEN = 18;

function stripShellWrapperPrefix(value: string): string | null {
  if (value.length < 6) {
    return null;
  }
  const firstCode = value.charCodeAt(0);
  if (
    firstCode !== 47 /* / */ &&
    firstCode !== 98 /* b */ &&
    firstCode !== 66 /* B */ &&
    firstCode !== 122 /* z */ &&
    firstCode !== 90 /* Z */ &&
    firstCode !== 115 /* s */ &&
    firstCode !== 83 /* S */
  ) {
    return null;
  }
  const headLower = value.slice(0, MAX_SHELL_WRAPPER_PREFIX_LEN).toLowerCase();
  for (let i = 0; i < SHELL_WRAPPER_PREFIXES.length; i += 1) {
    const prefix = SHELL_WRAPPER_PREFIXES[i]!;
    if (!headLower.startsWith(prefix)) {
      continue;
    }
    let unwrapped = value.slice(prefix.length).trim();
    if (
      unwrapped.length >= 2 &&
      ((unwrapped.startsWith('"') && unwrapped.endsWith('"')) ||
        (unwrapped.startsWith("'") && unwrapped.endsWith("'")))
    ) {
      unwrapped = unwrapped.slice(1, -1).trim();
    }
    return unwrapped;
  }
  return null;
}

function collapseWhitespaceTrim(value: string): string {
  const len = value.length;
  if (len === 0) return "";
  let prevSpace = true;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 32) {
      if (prevSpace || i === len - 1) {
        return value.replace(WHITESPACE_RUN_RE, " ").trim();
      }
      prevSpace = true;
    } else if (code < 32 || code > 0x7f) {
      return value.replace(WHITESPACE_RUN_RE, " ").trim();
    } else {
      prevSpace = false;
    }
  }
  return value;
}

// Pipes, chains, redirects, background jobs and substitutions outside quotes.
function hasUnquotedShellOperator(value: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (
      char === "|" ||
      char === "&" ||
      char === ";" ||
      char === ">" ||
      char === "<" ||
      char === "`" ||
      (char === "$" && value[index + 1] === "(")
    ) {
      return true;
    }
  }
  return false;
}

function humanizeGitVerb(subcommand: string, isRunning: boolean, translate: typeof t): string {
  switch (subcommand) {
    case "status":
      return translate(isRunning ? "chat:providerModelPicker_checking" : "chat:checked", {
        context: "command",
      });
    case "diff":
      return translate(isRunning ? "chat:comparing" : "chat:compared", { context: "command" });
    case "show":
      return translate(isRunning ? "chat:inspecting" : "chat:inspected", { context: "command" });
    case "log":
      return translate(isRunning ? "chat:reviewing" : "chat:reviewed", { context: "command" });
    case "add":
      return translate(isRunning ? "chat:staging" : "git:gitPanel_staged", { context: "command" });
    case "commit":
      return translate(isRunning ? "chat:committing" : "chat:committed", { context: "command" });
    case "push":
      return translate(isRunning ? "chat:pushing" : "workspace:pushed", { context: "command" });
    case "pull":
      return translate(isRunning ? "chat:pulling" : "chat:pulled", { context: "command" });
    case "checkout":
    case "switch":
      return translate(isRunning ? "chat:switchingTo" : "chat:switchedTo", { context: "command" });
    default:
      return translate(isRunning ? "chat:runStatus_running" : "chat:ran", { context: "command" });
  }
}

function extractGitSubcommand(args: string): string {
  const normalizedArgs = stripGitGlobalOptions(args);
  const sep = normalizedArgs.indexOf(" ");
  return (sep === -1 ? normalizedArgs : normalizedArgs.slice(0, sep)).toLowerCase();
}

function humanizeGitCommand(
  args: string,
  rawCommand: string,
  isRunning: boolean,
  translate: typeof t,
): ReadableCommandDisplay {
  const normalizedArgs = stripGitGlobalOptions(args);
  const sep = normalizedArgs.indexOf(" ");
  const subcommand = (sep === -1 ? normalizedArgs : normalizedArgs.slice(0, sep)).toLowerCase();
  const verb = humanizeGitVerb(subcommand, isRunning, translate);
  switch (subcommand) {
    case "status":
      return { verb, target: "git status", fullCommand: rawCommand };
    case "diff":
      return { verb, target: translate("chat:changes"), fullCommand: rawCommand };
    case "show":
      return { verb, target: "commit", fullCommand: rawCommand };
    case "log":
      return { verb, target: translate("chat:gitHistory"), fullCommand: rawCommand };
    case "add":
    case "commit":
      return { verb, target: translate("chat:changes"), fullCommand: rawCommand };
    case "push":
      return { verb, target: translate("chat:toRemote"), fullCommand: rawCommand };
    case "pull":
      return { verb, target: translate("chat:fromRemote"), fullCommand: rawCommand };
    case "checkout":
    case "switch":
      return { verb, target: checkoutTarget(args, translate), fullCommand: rawCommand };
    default:
      return {
        verb,
        target: compactInlineCommand(`git ${normalizedArgs}`.trim()),
        fullCommand: rawCommand,
      };
  }
}

function stripGitGlobalOptions(args: string): string {
  const tokens = tokenizeCommandArgs(args);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === "-C" || token === "-c" || token === "--git-dir" || token === "--work-tree") {
      index += 2;
      continue;
    }
    if (
      token.startsWith("-C") ||
      token.startsWith("-c") ||
      token.startsWith("--git-dir=") ||
      token.startsWith("--work-tree=")
    ) {
      index += 1;
      continue;
    }
    if (token.startsWith("--")) {
      index += 1;
      continue;
    }
    break;
  }
  return tokens.slice(index).join(" ");
}

function checkoutTarget(args: string, translate: typeof t): string {
  const branch = tokenizeCommandArgs(args).at(-1)?.trim();
  return branch ? branch : translate("common:branch");
}

function lastPathComponents(args: string, fallback: string, translate: typeof t): string {
  const tokens = tokenizeCommandArgs(args);
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index]!.replace(/^['"]|['"]$/g, "");
    if (!token || token.startsWith("-")) {
      continue;
    }
    return compactPath(token, true, translate);
  }
  return fallback;
}

function findTarget(args: string, fallback: string, translate: typeof t): string {
  const tokens = tokenizeCommandArgs(args);
  let skipNext = false;
  for (const token of tokens) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token.startsWith("-")) {
      if (
        token === "-maxdepth" ||
        token === "-mindepth" ||
        token === "-name" ||
        token === "-type" ||
        token === "-path"
      ) {
        skipNext = true;
      }
      continue;
    }
    return compactPath(token, true, translate);
  }
  return fallback;
}

function compactPath(path: string, localized = false, translate: typeof t = t): string {
  if (path === ".") {
    return localized ? translate("chat:currentDirectory") : "current directory";
  }
  if (path === "..") {
    return localized ? translate("chat:parentDirectory") : "parent directory";
  }
  const parts = path.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) {
    return path;
  }
  return parts.slice(-2).join("/");
}

function compactInlineCommand(command: string): string {
  const normalized = command.replace(/\s+/g, " ").trim();
  if (normalized.length <= 140) {
    return normalized;
  }
  return `${normalized.slice(0, 137).trimEnd()}...`;
}

function firstShellCommandSegment(command: string): string {
  const chain = findShellChain(command);
  return chain ? command.slice(0, chain.operatorStart).trim() : command;
}

function inlineScriptTarget(
  tool: string,
  command: string,
  args: string,
  translate: typeof t,
): string | null {
  const normalizedTool = tool === "python3" ? "python" : tool;
  if (hasInlineScriptFlag(args) || containsHeredoc(command)) {
    return translate("chat:script", { tool: normalizedTool });
  }
  return null;
}

function containsHeredoc(command: string): boolean {
  return command.includes("<<") && HEREDOC_RE.test(command);
}

function hasInlineScriptFlag(args: string): boolean {
  const len = args.length;
  let index = 0;
  while (index < len) {
    while (index < len && args.charCodeAt(index) === 32) {
      index += 1;
    }
    if (index >= len) {
      break;
    }
    const quote = args.charCodeAt(index);
    if (quote === 34 || quote === 39) {
      index += 1;
      const start = index;
      let hasEscape = false;
      while (index < len && args.charCodeAt(index) !== quote) {
        if (args.charCodeAt(index) === 92 && index + 1 < len) {
          hasEscape = true;
          index += 2;
          continue;
        }
        index += 1;
      }
      const token = hasEscape ? unescapeQuotedSlice(args, start, index) : args.slice(start, index);
      if (index < len && args.charCodeAt(index) === quote) {
        index += 1;
      }
      if (token === "-e" || token === "-c" || token.startsWith("-e=")) {
        return true;
      }
      continue;
    }
    const start = index;
    while (index < len && args.charCodeAt(index) !== 32) {
      index += 1;
    }
    const tokenLen = index - start;
    if (
      (tokenLen === 2 &&
        args.charCodeAt(start) === 45 &&
        (args.charCodeAt(start + 1) === 101 || args.charCodeAt(start + 1) === 99)) ||
      (tokenLen >= 3 &&
        args.charCodeAt(start) === 45 &&
        args.charCodeAt(start + 1) === 101 &&
        args.charCodeAt(start + 2) === 61)
    ) {
      return true;
    }
  }
  return false;
}

function searchSummary(args: string, translate: typeof t): string {
  const { pattern, path, directoryReference } = extractSearchPatternAndPath(args);
  const displayPath = directoryReference
    ? translate(path === "parent directory" ? "chat:parentDirectory" : "chat:currentDirectory")
    : path;
  if (pattern && path) {
    return translate("chat:forIn", { pattern, path: displayPath });
  }
  if (pattern) {
    return translate("chat:for", { pattern });
  }
  if (path) {
    return translate("chat:in", { path: displayPath });
  }
  return translate("chat:files");
}

function extractSearchPatternAndPath(args: string): {
  pattern: string | null;
  path: string | null;
  directoryReference: boolean;
} {
  const tokens = tokenizeCommandArgs(args);
  let pattern: string | null = null;
  let path: string | null = null;
  let directoryReference = false;
  let skipNext = false;

  for (const token of tokens) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token.startsWith("-")) {
      if (
        token === "-t" ||
        token === "-g" ||
        token === "--type" ||
        token === "--glob" ||
        token === "--max-count"
      ) {
        skipNext = true;
      }
      continue;
    }
    if (!pattern) {
      const normalizedPattern = normalizeSearchPatternToken(token);
      if (!normalizedPattern) {
        const normalizedPath = normalizeSearchPathToken(token);
        if (normalizedPath && (!path || path === "current directory")) {
          path = normalizedPath;
          directoryReference = token.trim() === "." || token.trim() === "..";
        }
        continue;
      }
      pattern = normalizedPattern;
      continue;
    }
    if (!path || path === "current directory") {
      const normalizedPath = normalizeSearchPathToken(token);
      if (normalizedPath) {
        path = normalizedPath;
        directoryReference = token.trim() === "." || token.trim() === "..";
      }
      continue;
    }
  }

  if (pattern && path === "current directory" && looksLikeSearchPath(pattern)) {
    path = normalizeSearchPathToken(pattern);
    directoryReference = false;
    pattern = null;
  }

  return { pattern, path, directoryReference };
}

function normalizeSearchPatternToken(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    return null;
  }
  if (!/[a-z0-9]/i.test(trimmed)) {
    return null;
  }
  return trimmed.length > 30 ? `${trimmed.slice(0, 27)}...` : trimmed;
}

function normalizeSearchPathToken(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed) {
    return null;
  }
  return compactPath(trimmed);
}

function looksLikeSearchPath(token: string): boolean {
  return token.includes("/") || token.startsWith(".") || token.includes("\\");
}

function unescapeQuotedSlice(args: string, start: number, end: number): string {
  let token = "";
  let segmentStart = start;
  let index = start;
  while (index < end) {
    if (args.charCodeAt(index) === 92 && index + 1 < end) {
      if (index > segmentStart) {
        token += args.slice(segmentStart, index);
      }
      token += args[index + 1]!;
      index += 2;
      segmentStart = index;
      continue;
    }
    index += 1;
  }
  return segmentStart < end ? token + args.slice(segmentStart, end) : token;
}

function tokenizeCommandArgs(args: string): string[] {
  const tokens: string[] = [];
  const len = args.length;
  let index = 0;

  while (index < len) {
    while (index < len && args.charCodeAt(index) === 32) {
      index += 1;
    }
    if (index >= len) {
      break;
    }

    const quote = args.charCodeAt(index);
    if (quote === 34 || quote === 39) {
      index += 1;
      const start = index;
      let hasEscape = false;
      while (index < len && args.charCodeAt(index) !== quote) {
        if (args.charCodeAt(index) === 92 && index + 1 < len) {
          hasEscape = true;
          index += 2;
          continue;
        }
        index += 1;
      }
      tokens.push(hasEscape ? unescapeQuotedSlice(args, start, index) : args.slice(start, index));
      if (index < len && args.charCodeAt(index) === quote) {
        index += 1;
      }
      continue;
    }

    const start = index;
    while (index < len && args.charCodeAt(index) !== 32) {
      index += 1;
    }
    if (index > start) {
      tokens.push(args.slice(start, index));
    }
  }

  return tokens;
}

function splitNormalizedToolAndArgs(normalized: string): [tool: string, args: string] {
  if (!normalized) {
    return ["", ""];
  }
  const separator = normalized.indexOf(" ");
  if (separator === -1) {
    return [basenameOfPath(normalized).toLowerCase(), ""];
  }
  const tool = basenameOfPath(normalized.slice(0, separator)).toLowerCase();
  const args = normalized.slice(separator + 1).trim();
  return [tool, args];
}

function unwrapShellCommandIfPresent(rawCommand: string): string {
  let value = rawCommand.trim();
  if (!value) {
    return value;
  }

  const unwrapped = stripShellWrapperPrefix(value);
  if (unwrapped !== null) {
    value = stripLeadingShellPreambles(unwrapped);
  }

  const pipeIndex = value.indexOf("|");
  if (pipeIndex > 0) {
    value = value.slice(0, pipeIndex).trim();
  }

  return value;
}

function stripLeadingShellPreambles(value: string): string {
  let current = value.trim();
  for (let attempts = 0; attempts < 4; attempts += 1) {
    const chain = findShellChain(current);
    if (!chain) {
      return current;
    }
    const head = current.slice(0, chain.operatorStart).trim();
    if (!isShellSetupPreamble(head)) {
      return current;
    }
    current = current.slice(chain.commandStart).trim();
  }
  return current;
}

function isShellSetupPreamble(value: string): boolean {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return false;
  }
  if (/^(?:builtin\s+)?cd\s+/.test(normalized)) {
    return true;
  }
  if (/^(?:source|\.)\s+/.test(normalized)) {
    return true;
  }
  if (/^set\s+[-+][A-Za-z]/.test(normalized)) {
    return true;
  }
  if (
    /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=[^\s]+(?:\s+[A-Za-z_][A-Za-z0-9_]*=[^\s]+)*$/.test(
      normalized,
    )
  ) {
    return true;
  }
  return false;
}

function findShellChain(value: string): { operatorStart: number; commandStart: number } | null {
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < value.length - 1; index += 1) {
    const char = value[index];
    if (char === "\\" && index + 1 < value.length) {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    const next = value[index + 1];
    if (char === "&" && next === "&") {
      return { operatorStart: index, commandStart: index + 2 };
    }
    if (char === ";") {
      return { operatorStart: index, commandStart: index + 1 };
    }
  }

  return null;
}

function stripCommandDisplayWrappers(command: string): string {
  let current = collapseWhitespaceTrim(command);
  for (let attempts = 0; attempts < 4; attempts += 1) {
    if (!current) {
      return current;
    }
    const separator = current.indexOf(" ");
    const firstToken = separator === -1 ? current : current.slice(0, separator);
    const tool = basenameOfPath(firstToken).toLowerCase();
    if (!COMMAND_DISPLAY_WRAPPER_TOOLS.has(tool)) {
      return current;
    }
    const args = separator === -1 ? "" : current.slice(separator + 1).trim();
    const next =
      tool === "env"
        ? stripEnvCommand(args)
        : tool === "timeout" || tool === "gtimeout"
          ? stripTimeoutCommand(args)
          : tool === "nice"
            ? stripNiceCommand(args)
            : tool === "arch"
              ? stripArchCommand(args)
              : args;
    if (!next || next === current) {
      return current;
    }
    current = next.trim();
  }
  return current;
}

function stripEnvCommand(args: string): string | null {
  const tokens = tokenizeCommandArgs(args);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === "--") {
      index += 1;
      break;
    }
    if (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir") {
      index += 2;
      continue;
    }
    if (token.startsWith("--unset=") || token.startsWith("--chdir=")) {
      index += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  return index < tokens.length ? tokens.slice(index).join(" ") : null;
}

function stripTimeoutCommand(args: string): string | null {
  const tokens = tokenizeCommandArgs(args);
  let index = 0;
  while (index < tokens.length && tokens[index]?.startsWith("-")) {
    index += tokens[index] === "-s" || tokens[index] === "-k" ? 2 : 1;
  }
  if (index < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[index]!)) {
    index += 1;
  }
  return index < tokens.length ? tokens.slice(index).join(" ") : null;
}

function stripNiceCommand(args: string): string | null {
  const tokens = tokenizeCommandArgs(args);
  let index = 0;
  if (tokens[index] === "-n") {
    index += 2;
  } else {
    while (tokens[index]?.startsWith("-")) {
      index += 1;
    }
  }
  return index < tokens.length ? tokens.slice(index).join(" ") : null;
}

function stripArchCommand(args: string): string | null {
  const tokens = tokenizeCommandArgs(args);
  let index = 0;
  while (tokens[index]?.startsWith("-")) {
    index += 1;
  }
  return index < tokens.length ? tokens.slice(index).join(" ") : null;
}
