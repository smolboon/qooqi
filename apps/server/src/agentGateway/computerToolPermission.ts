import {
  BROWSER_TOOL_NAMES,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@qooqi/contracts";

export const COMPUTER_CONTROL_CAPABILITY = "computer:control" as const;

export const QOOQI_COMPUTER_TOOL_NAMES = [
  "computer_activate_window",
  "computer_click",
  "computer_drag",
  "computer_get_accessibility_tree",
  "computer_get_cursor_position",
  "computer_get_screen_size",
  "computer_get_state",
  "computer_help",
  "computer_inspect",
  "computer_spaces",
  "computer_invoke_menu",
  "computer_kill_app",
  "computer_launch_app",
  "computer_list_apps",
  "computer_list_windows",
  "computer_move_cursor",
  "computer_paste",
  "computer_perform_action",
  "computer_press_key",
  "computer_read_clipboard",
  "computer_run",
  "computer_screenshot",
  "computer_scroll",
  "computer_select_text",
  "computer_set_app_visibility",
  "computer_set_value",
  "computer_set_window_frame",
  "computer_set_window_minimized",
  "computer_type_text",
  "computer_verify_state",
  "computer_wait",
  "computer_write_clipboard",
  "computer_zoom",
  "computer_browser_state",
  "computer_browser_prepare",
  "computer_browser_navigate",
  "computer_browser_click",
  "computer_browser_type",
  "computer_browser_dialog",
  "computer_browser_upload",
  "computer_browser_download",
  "computer_browser_pointer",
  "computer_browser_press",
] as const;

export type QooqiComputerToolName = (typeof QOOQI_COMPUTER_TOOL_NAMES)[number];

const QOOQI_COMPUTER_TOOL_NAME_SET = new Set<string>(QOOQI_COMPUTER_TOOL_NAMES);

function recordString(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = Reflect.get(value, key);
  return typeof candidate === "string" ? candidate : undefined;
}

export function canonicalQooqiComputerToolName(value: unknown): QooqiComputerToolName | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  const canonical = normalized.startsWith("mcp__qooqi__")
    ? normalized.slice("mcp__qooqi__".length)
    : normalized.startsWith("qooqi_")
      ? normalized.slice("qooqi_".length)
      : normalized;
  return QOOQI_COMPUTER_TOOL_NAME_SET.has(canonical)
    ? (canonical as QooqiComputerToolName)
    : undefined;
}

export function qualifiedQooqiComputerToolName(value: unknown): QooqiComputerToolName | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized.startsWith("mcp__qooqi__") && !normalized.startsWith("qooqi_")) {
    return undefined;
  }
  return canonicalQooqiComputerToolName(normalized);
}

export function isQooqiComputerToolFamilyName(value: unknown): boolean {
  return canonicalQooqiComputerToolName(value) !== undefined;
}

function firstRecordString(value: unknown, keys: ReadonlyArray<string>): string | undefined {
  for (const key of keys) {
    const candidate = recordString(value, key);
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

export function computerToolNameFromProviderPermission(input: {
  readonly name?: unknown;
  readonly title?: unknown;
  readonly rawInput?: unknown;
  readonly metadata?: unknown;
}): QooqiComputerToolName | undefined {
  const explicitName = typeof input.name === "string" ? input.name : undefined;
  if (explicitName !== undefined) return qualifiedQooqiComputerToolName(explicitName);

  const rawToolName = firstRecordString(input.rawInput, ["_toolName", "toolName", "tool_name"]);
  if (rawToolName !== undefined) return qualifiedQooqiComputerToolName(rawToolName);

  const metadataToolName = firstRecordString(input.metadata, [
    "_toolName",
    "toolName",
    "tool_name",
  ]);
  if (metadataToolName !== undefined) return qualifiedQooqiComputerToolName(metadataToolName);

  return undefined;
}

const QOOQI_GATEWAY_OWNED_TOOL_NAMES = [
  "qooqi_context",
  "qooqi_capabilities",
  "qooqi_list_projects",
  "qooqi_list_threads",
  "qooqi_read_thread",
  "qooqi_wait_for_threads",
  "qooqi_read_kanban_board",
  "qooqi_read_kanban_card",
  "qooqi_create_kanban_task",
  "qooqi_create_kanban_draft",
  "qooqi_move_kanban_card",
  "qooqi_update_kanban_card",
  "qooqi_set_kanban_goal",
  "qooqi_delete_kanban_card",
  "qooqi_create_todo",
  "qooqi_list_todos",
  "qooqi_update_todo",
  "qooqi_show_visual",
  "qooqi_read_website",
  "qooqi_read_artifact",
  "qooqi_write_artifact",
  "qooqi_canvas_guide",
  "qooqi_list_canvases",
  "qooqi_create_canvas",
  "qooqi_open_canvas",
  "qooqi_read_canvas",
  "qooqi_create_canvas_folder",
  "qooqi_update_canvas",
  "qooqi_duplicate_canvas",
  "qooqi_update_canvas_pages",
  "qooqi_put_canvas_view",
  "qooqi_read_design_layers",
  "qooqi_find_design_layers",
  "qooqi_read_design_code",
  "qooqi_read_design_styles",
  "qooqi_read_canvas_selection",
  "qooqi_edit_design_layers",
  "qooqi_update_canvas_layout",
  "qooqi_screenshot_canvas",
  "qooqi_add_canvas_font",
  "qooqi_import_canvas_asset",
  "qooqi_list_canvas_comments",
  "qooqi_reply_canvas_comment",
  "qooqi_update_plan",
  "qooqi_create_threads",
  "qooqi_create_thread",
  "qooqi_send_message",
  "qooqi_interrupt_thread",
  "qooqi_set_thread_title",
  "qooqi_set_thread_pull_request",
  "qooqi_unlink_thread_pull_request",
  "qooqi_set_thread_archived",
  "qooqi_set_thread_goal",
  "qooqi_request_secret",
  "qooqi_read_thread_activity",
  "qooqi_diagnose_thread",
  "qooqi_read_thread_events",
  "qooqi_read_thread_runtime_events",
  "qooqi_create_automation",
  "qooqi_list_automations",
  "qooqi_view_automation",
  "qooqi_update_automation",
  "qooqi_update_automation_memory",
  "qooqi_cancel_automation",
  "qooqi_report_automation_result",
  "qooqi_table_query",
  "qooqi_table_execute",
  "qooqi_table_list",
  "qooqi_table_describe",
  "qooqi_table_share",
  "qooqi_await_event",
  "qooqi_list_waits",
  "qooqi_cancel_wait",
  "qooqi_project_context",
  "qooqi_project_forget",
  "qooqi_project_get_overview",
  "qooqi_project_library_add",
  "qooqi_project_library_list",
  "qooqi_project_link_repository",
  "qooqi_project_list_tasks",
  "qooqi_project_list_threads",
  "qooqi_project_read_document",
  "qooqi_project_remember",
  "qooqi_project_report_result",
  "qooqi_project_write_document",
  "qooqi_hub_list_work",
  "qooqi_hub_update_progress",
  "qooqi_hub_cancel_work",
  "qooqi_swarm_propose",
  "qooqi_swarm_status",
  "qooqi_swarm_control",
  "qooqi_swarm_report",
  "qooqi_mates_list",
  "qooqi_mate_workspace",
  "qooqi_mate_request_pr",
  "qooqi_mate_delegate",
  "qooqi_mate_delegations",
  "qooqi_mate_propose",
  "qooqi_mate_suggest",
  "qooqi_mate_add_project",
  "qooqi_e2e_review",
  "device_boot",
  "device_configure",
  "device_describe_ui",
  "device_install",
  "device_launch",
  "device_list",
  "device_logs",
  "device_open_url",
  "device_press_button",
  "device_screenshot",
  "device_scroll_to_element",
  "device_swipe",
  "device_tap",
  "device_type",
  "device_wait",
] as const;

const QOOQI_GATEWAY_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>([
  ...QOOQI_GATEWAY_OWNED_TOOL_NAMES,
  ...QOOQI_COMPUTER_TOOL_NAMES,
  ...BROWSER_TOOL_NAMES,
]);

const QOOQI_MCP_QUALIFIED_PREFIX = "mcp__qooqi__";
const QOOQI_MCP_SERVER_PREFIX = "qooqi_";

export function isQooqiGatewayToolName(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  if (normalized.startsWith(QOOQI_MCP_QUALIFIED_PREFIX)) {
    return QOOQI_GATEWAY_TOOL_NAME_SET.has(normalized.slice(QOOQI_MCP_QUALIFIED_PREFIX.length));
  }
  if (QOOQI_GATEWAY_TOOL_NAME_SET.has(normalized)) {
    return normalized.startsWith(QOOQI_MCP_SERVER_PREFIX);
  }
  return (
    normalized.startsWith(QOOQI_MCP_SERVER_PREFIX) &&
    QOOQI_GATEWAY_TOOL_NAME_SET.has(normalized.slice(QOOQI_MCP_SERVER_PREFIX.length))
  );
}

export function isQooqiGatewayToolCall(input: {
  readonly name?: unknown;
  readonly title?: unknown;
  readonly rawInput?: unknown;
  readonly metadata?: unknown;
}): boolean {
  const explicitName = typeof input.name === "string" ? input.name : undefined;
  if (explicitName !== undefined) return isQooqiGatewayToolName(explicitName);

  const rawToolName = firstRecordString(input.rawInput, ["_toolName", "toolName", "tool_name"]);
  if (rawToolName !== undefined) return isQooqiGatewayToolName(rawToolName);

  const metadataToolName = firstRecordString(input.metadata, [
    "_toolName",
    "toolName",
    "tool_name",
  ]);
  if (metadataToolName !== undefined) return isQooqiGatewayToolName(metadataToolName);

  // Devin ACP can omit rawInput and carry only its permission rule in `_meta`; it is still a claimed name, so check it exactly.
  const permissionRule = recordString(input.metadata, "cognition.ai/permissionRule");
  if (permissionRule !== undefined) return isQooqiGatewayToolName(permissionRule);

  return false;
}

export function shouldAllowQooqiComputerProviderTool(input: {
  readonly computerControlEnabled: boolean;
  readonly activeTurn: boolean;
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly permission: Parameters<typeof computerToolNameFromProviderPermission>[0];
}): boolean {
  return (
    input.computerControlEnabled &&
    input.activeTurn &&
    input.runtimeMode === "approval-required" &&
    input.interactionMode === "default" &&
    computerToolNameFromProviderPermission(input.permission) !== undefined
  );
}
