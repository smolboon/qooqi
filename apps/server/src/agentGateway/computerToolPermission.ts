import {
  BROWSER_TOOL_NAMES,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@qooqi/contracts";

/** Capability string required to invoke Qooqi's Computer gateway tools. */
export const COMPUTER_CONTROL_CAPABILITY = "computer:control" as const;

/** Exact tool names owned by Qooqi's capability-gated Computer gateway. */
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
  // The cua-driver CDP browser family. Deliberately inside the Computer
  // namespace: these are the same capability (computer:control), the same
  // approval gate, and the same denial-card path as the desktop tools — they
  // merely dispatch over CDP rather than OS events. They must never collide
  // with the integrated `browser_*` surface, which is a different host.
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

/**
 * Accept only the canonical gateway name or the exact provider qualifications
 * used for Qooqi's reserved MCP server. A similarly named tool from another
 * MCP server must continue through the provider's ordinary permission policy.
 */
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

/**
 * Provider callbacks must carry Qooqi's namespace themselves. Bare canonical
 * names are safe only after a separate protocol field has proved the server
 * identity (for example Codex's `serverName`).
 */
export function qualifiedQooqiComputerToolName(value: unknown): QooqiComputerToolName | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized.startsWith("mcp__qooqi__") && !normalized.startsWith("qooqi_")) {
    return undefined;
  }
  return canonicalQooqiComputerToolName(normalized);
}

/**
 * Namespace-insensitive matcher for Computer calls at the gateway boundary.
 *
 * A session that was never granted computer control must still surface the
 * denial card path when the model reaches for a Computer tool, or the attempt
 * dies as a silent tool error and the user never learns control is off.
 *
 * Gateway transport (all MCP providers): `makeAgentGatewayMcpTransport`
 * (`apps/server/src/agentGateway/mcpTransport.ts`) denies an unknown tool
 * name with `capability_denied` plus the denial hook only when
 * `isComputerToolName` matches. Wired in
 * `apps/server/src/agentGateway/Layers/AgentGateway.ts` as the catalog
 * membership test OR this family matcher, so a prefixed spelling from a
 * session that never saw the catalog —
 * `qooqi_computer_click`, `mcp__qooqi__computer_click` — still reaches
 * the denial hook and the card.
 *
 * Pi's native projection adds specialist forwarders only when its leased
 * catalog advertises Computer control. Disabled sessions carry no Computer
 * fallback schemas; stale calls reaching this boundary still receive the same
 * capability denial as other MCP clients.
 *
 * Entirely-unknown names (`computer_future_tool`, another server's
 * `mcp__other__computer_click`) must keep their current behavior — unknown
 * tools stay INVALID_PARAMS and foreign tools keep the provider's ordinary
 * permission policy — so this matcher accepts only exact owned names in any
 * of the three spellings, never prose around them.
 */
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

  // The display `title` is provider-composed text, not a tool name — a
  // request that only *renders* as a Qooqi computer call names no such tool
  // and must keep the ordinary permission path.
  return undefined;
}

/**
 * The `qooqi_*` catalog served by Qooqi's agent gateway: thread read/write,
 * project agent, automation, diagnostics, and review tools. Kept exact — a
 * look-alike MCP server (`qooqi_fs`, `qooqi_tools`) must never inherit the
 * auto-approve path the reserved `qooqi` server gets.
 */
const QOOQI_GATEWAY_OWNED_TOOL_NAMES = [
  // Thread read tools (threadReadTools.ts)
  "qooqi_context",
  "qooqi_capabilities",
  "qooqi_list_projects",
  "qooqi_list_threads",
  "qooqi_read_thread",
  "qooqi_wait_for_threads",
  // Kanban tools (kanbanTools.ts)
  "qooqi_read_kanban_board",
  "qooqi_read_kanban_card",
  "qooqi_create_kanban_task",
  "qooqi_create_kanban_draft",
  "qooqi_move_kanban_card",
  "qooqi_update_kanban_card",
  "qooqi_set_kanban_goal",
  "qooqi_delete_kanban_card",
  // To-do tools (todoTools.ts)
  "qooqi_create_todo",
  "qooqi_list_todos",
  "qooqi_update_todo",
  // Inline visuals (inlineVisualTools.ts; available in all builds)
  "qooqi_show_visual",
  // Private, thread-scoped artifacts. Publishing is exclusively an owner RPC.
  "qooqi_read_website",
  "qooqi_read_artifact",
  "qooqi_write_artifact",
  // Canvas (canvasLibraryTools.ts; Stable and Beta with Qooqi Pro)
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
  // Turn plan (turnPlanTools.ts; Claude sessions only)
  "qooqi_update_plan",
  // Thread write tools (Layers/AgentGateway.ts)
  "qooqi_create_threads",
  "qooqi_create_thread",
  "qooqi_send_message",
  "qooqi_interrupt_thread",
  "qooqi_set_thread_title",
  "qooqi_set_thread_pull_request",
  "qooqi_unlink_thread_pull_request",
  "qooqi_set_thread_archived",
  "qooqi_set_thread_goal",
  // Secret requests (secretTools.ts)
  "qooqi_request_secret",
  // Thread diagnostics (threadDiagnosticTools.ts)
  "qooqi_read_thread_activity",
  "qooqi_diagnose_thread",
  "qooqi_read_thread_events",
  "qooqi_read_thread_runtime_events",
  // Automations (automationTools.ts)
  "qooqi_create_automation",
  "qooqi_list_automations",
  "qooqi_view_automation",
  "qooqi_update_automation",
  "qooqi_update_automation_memory",
  "qooqi_cancel_automation",
  "qooqi_report_automation_result",
  // Agent tables (agentTablesTools.ts; pre-release only via BETA_ONLY_FEATURES)
  "qooqi_table_query",
  "qooqi_table_execute",
  "qooqi_table_list",
  "qooqi_table_describe",
  "qooqi_table_share",
  // Durable agent waits (agentWaitsTools.ts; pre-release only via BETA_ONLY_FEATURES)
  "qooqi_await_event",
  "qooqi_list_waits",
  "qooqi_cancel_wait",
  // Project agent tools (projectAgentTools.ts)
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
  // Hub work tools (hubWorkGateway.ts): a coordinator's own queue, scoped server-side
  "qooqi_hub_list_work",
  "qooqi_hub_update_progress",
  "qooqi_hub_cancel_work",
  // QooMate tools (mateTools.ts; Beta, mate chats only)
  "qooqi_mates_list",
  "qooqi_mate_workspace",
  "qooqi_mate_request_pr",
  "qooqi_mate_delegate",
  "qooqi_mate_delegations",
  "qooqi_mate_propose",
  "qooqi_mate_suggest",
  "qooqi_mate_add_project",
  // Browser review tool (browserTools.ts)
  "qooqi_e2e_review",
  // Capability-gated device tools (deviceTools.ts — not in contracts)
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

/** Every tool name the agent gateway serves, from the shared catalogs. */
const QOOQI_GATEWAY_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>([
  ...QOOQI_GATEWAY_OWNED_TOOL_NAMES,
  ...QOOQI_COMPUTER_TOOL_NAMES,
  ...BROWSER_TOOL_NAMES,
]);

const QOOQI_MCP_QUALIFIED_PREFIX = "mcp__qooqi__";
const QOOQI_MCP_SERVER_PREFIX = "qooqi_";

/**
 * Any tool Qooqi's agent gateway serves under its reserved MCP server name —
 * the whole gateway catalog (thread, project, automation, diagnostics,
 * computer, browser, device). The session token is what authorizes each call
 * server-side, so providers that were granted the gateway may let these names
 * skip their own interactive permission prompt when the start input opts in
 * (`ProviderSessionStartInput.autoApproveQooqiTools`).
 *
 * Providers report MCP calls two ways, and both must pin the server identity:
 * Claude-style `mcp__qooqi__<tool>` matches on the exact `mcp__qooqi__`
 * prefix (a `qooqi_fs` server produces `mcp__qooqi_fs__*`, which fails it);
 * `<server>_<tool>` reports like OpenCode's `qooqi_computer_click` match only
 * when the name — or the part after the `qooqi_` server prefix — is in the
 * served catalog. A bare `qooqi_*` catalog name (`qooqi_list_threads`) also
 * matches because the name itself carries the namespace; capability families
 * (`computer_*`, `browser_*`, `device_*`) must arrive server-qualified.
 * Everything else keeps the ordinary permission path.
 */
export function isQooqiGatewayToolName(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  if (normalized.startsWith(QOOQI_MCP_QUALIFIED_PREFIX)) {
    // The `mcp__qooqi__` prefix pins the server, not the tool — only a real
    // catalog name after the prefix may take the auto-approve path, so a
    // look-alike tool name on the same server cannot ride it.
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

/**
 * Namespace-insensitive matcher across the fields a provider permission
 * prompt may report a tool name through — the direct name, or a tool-name
 * field nested in raw input / metadata the way some adapters deliver MCP
 * calls. The display `title` is deliberately not consulted: it is
 * presentational text the provider composes, so it can look like a gateway
 * name without one ever being called.
 */
export function isQooqiGatewayToolCall(input: {
  readonly name?: unknown;
  // Accepted for call-site shape compatibility but never consulted.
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

  // Devin ACP can omit rawInput entirely on reverse permission requests and
  // carry only its stable permission rule in `_meta`. The rule is still just a
  // claimed name, so it must pass the same exact-catalog check as any other
  // field; non-MCP rules such as `Exec(python3)` fail closed here.
  const permissionRule = recordString(input.metadata, "cognition.ai/permissionRule");
  if (permissionRule !== undefined) return isQooqiGatewayToolName(permissionRule);

  return false;
}

/**
 * Provider permission prompts are redundant for an active Qooqi Computer
 * capability: the gateway performs the authoritative task-scoped approval.
 * Plan mode and requests outside an active turn remain fail-closed.
 */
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
