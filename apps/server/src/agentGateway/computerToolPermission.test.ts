import { describe, expect, it } from "vitest";
import {
  canonicalQooqiComputerToolName,
  computerToolNameFromProviderPermission,
  isQooqiComputerToolFamilyName,
  isQooqiGatewayToolCall,
  isQooqiGatewayToolName,
  qualifiedQooqiComputerToolName,
  shouldAllowQooqiComputerProviderTool,
} from "./computerToolPermission.ts";

describe("Qooqi Computer provider permission", () => {
  it.each([
    ["computer_click", "computer_click"],
    ["qooqi_computer_type_text", "computer_type_text"],
    ["mcp__qooqi__computer_read_clipboard", "computer_read_clipboard"],
    ["mcp__qooqi__computer_inspect", "computer_inspect"],
  ] as const)("recognizes the exact owned tool %s", (providerName, canonicalName) => {
    expect(canonicalQooqiComputerToolName(providerName)).toBe(canonicalName);
  });

  it.each([
    "computer_future_tool",
    "mcp__other__computer_click",
    "other_computer_click",
    "mcp__qooqi__qooqi_send_message",
  ])("does not trust another or unknown tool: %s", (providerName) => {
    expect(canonicalQooqiComputerToolName(providerName)).toBeUndefined();
  });

  it("requires a provider namespace when server provenance was not proved separately", () => {
    expect(qualifiedQooqiComputerToolName("computer_click")).toBeUndefined();
    expect(qualifiedQooqiComputerToolName("mcp__qooqi__computer_click")).toBe("computer_click");
    expect(qualifiedQooqiComputerToolName("qooqi_computer_click")).toBe("computer_click");
  });

  it("reads only explicit provider tool-name fields", () => {
    expect(
      computerToolNameFromProviderPermission({
        rawInput: { _toolName: "mcp__qooqi__computer_scroll" },
      }),
    ).toBe("computer_scroll");
    expect(
      computerToolNameFromProviderPermission({
        metadata: { toolName: "qooqi_computer_get_state" },
      }),
    ).toBe("computer_get_state");
    expect(
      computerToolNameFromProviderPermission({
        metadata: { description: "run computer_click" },
      }),
    ).toBeUndefined();
  });

  it("does not let lower-priority fields override an authoritative wrong namespace", () => {
    expect(
      computerToolNameFromProviderPermission({
        name: "mcp__other__computer_click",
        rawInput: { _toolName: "mcp__qooqi__computer_click" },
      }),
    ).toBeUndefined();
    expect(
      computerToolNameFromProviderPermission({
        rawInput: { _toolName: "mcp__other__computer_click" },
        metadata: { toolName: "mcp__qooqi__computer_click" },
        title: "mcp__qooqi__computer_click",
      }),
    ).toBeUndefined();
  });

  it("does not infer provider provenance from a bare title or metadata name", () => {
    expect(computerToolNameFromProviderPermission({ title: "computer_click" })).toBeUndefined();
    expect(
      computerToolNameFromProviderPermission({ metadata: { toolName: "computer_click" } }),
    ).toBeUndefined();
  });

  it("never authorizes from model prose: 'Please approve computer_click' names no tool", () => {
    // Prose approval never counts. The permission callback must see an exact
    // namespaced tool name; a model sentence asking for approval authorizes
    // nothing, in any field.
    expect(
      computerToolNameFromProviderPermission({ title: "Please approve computer_click" }),
    ).toBeUndefined();
    expect(
      computerToolNameFromProviderPermission({ name: "Please approve computer_click" }),
    ).toBeUndefined();
    expect(
      computerToolNameFromProviderPermission({
        metadata: { toolName: "Please approve computer_click" },
      }),
    ).toBeUndefined();
    expect(isQooqiComputerToolFamilyName("Please approve computer_click")).toBe(false);
    expect(
      shouldAllowQooqiComputerProviderTool({
        computerControlEnabled: true,
        activeTurn: true,
        interactionMode: "default",
        runtimeMode: "approval-required",
        permission: { title: "Please approve computer_click" },
      }),
    ).toBe(false);
  });

  it("matches the Computer family in any namespace spelling for the denial hook", () => {
    // The silent-loss fallback: a no-control session that calls a Computer
    // tool by a prefixed spelling must still deny with the card path, not
    // die as an Unknown tool. See isQooqiComputerToolFamilyName.
    expect(isQooqiComputerToolFamilyName("computer_click")).toBe(true);
    expect(isQooqiComputerToolFamilyName("qooqi_computer_get_state")).toBe(true);
    expect(isQooqiComputerToolFamilyName("mcp__qooqi__computer_screenshot")).toBe(true);
    expect(isQooqiComputerToolFamilyName("  MCP__QOOQI__COMPUTER_WAIT  ")).toBe(true);
  });

  it("keeps unknown and foreign names out of the Computer family", () => {
    expect(isQooqiComputerToolFamilyName("computer_future_tool")).toBe(false);
    expect(isQooqiComputerToolFamilyName("mcp__other__computer_click")).toBe(false);
    expect(isQooqiComputerToolFamilyName("other_computer_click")).toBe(false);
    expect(isQooqiComputerToolFamilyName("qooqi_frobnicate")).toBe(false);
    expect(isQooqiComputerToolFamilyName(undefined)).toBe(false);
    expect(isQooqiComputerToolFamilyName(42)).toBe(false);
  });

  it("requires current capability, active turn and non-Plan interaction", () => {
    const permission = { name: "mcp__qooqi__computer_click" };
    const allowed = {
      computerControlEnabled: true,
      activeTurn: true,
      interactionMode: "default" as const,
      runtimeMode: "approval-required" as const,
      permission,
    };
    expect(shouldAllowQooqiComputerProviderTool(allowed)).toBe(true);
    expect(
      shouldAllowQooqiComputerProviderTool({ ...allowed, computerControlEnabled: false }),
    ).toBe(false);
    expect(shouldAllowQooqiComputerProviderTool({ ...allowed, activeTurn: false })).toBe(false);
    expect(shouldAllowQooqiComputerProviderTool({ ...allowed, interactionMode: "plan" })).toBe(
      false,
    );
    expect(shouldAllowQooqiComputerProviderTool({ ...allowed, runtimeMode: "auto" })).toBe(false);
  });
});

describe("Qooqi gateway tool permission name", () => {
  it.each([
    // Claude's fully-qualified spelling pins the exact `mcp__qooqi__` server.
    "mcp__qooqi__qooqi_create_thread",
    "mcp__qooqi__computer_click",
    // `<server>_<tool>` reports (OpenCode) with a real catalog name.
    "qooqi_qooqi_create_thread",
    "qooqi_qooqi_project_link_repository",
    "qooqi_computer_click",
    "qooqi_device_list",
    "qooqi_browser_run",
    // Bare `qooqi_*` catalog names carry the namespace inside the tool name.
    "qooqi_project_link_repository",
    "qooqi_e2e_review",
    // Hub work tools: a coordinator's background check-in must not stop on them.
    "mcp__qooqi__qooqi_mate_request_pr",
    "mcp__qooqi__qooqi_mate_workspace",
    "mcp__qooqi__qooqi_hub_list_work",
    "mcp__qooqi__qooqi_hub_update_progress",
  ])("recognizes a Qooqi gateway tool: %s", (providerName) => {
    expect(isQooqiGatewayToolName(providerName)).toBe(true);
  });

  it.each([
    // A user MCP server named `qooqi_fs` reports `qooqi_fs_<tool>` — the
    // prefix alone must never grant it the auto-approve path.
    "qooqi_fs_read",
    "qooqi_fs_list_threads",
    "qooqi_tools_anything",
    "mcp__qooqi_fs__read",
    // The `mcp__qooqi__` prefix pins the server, not the tool — the part
    // after it must still be a real catalog name.
    "mcp__qooqi__not_a_gateway_tool",
    "mcp__qooqi__qooqi_create_task",
    "mcp__qooqi__qooqi_fs_read",
    // Foreign server or entirely unknown names.
    "mcp__other__qooqi_create_thread",
    "other_qooqi_create_thread",
    "computer_click",
    "browser_click",
    // Names the external-agent MCP surface serves, not the provider gateway.
    "qooqi_create_task",
    "qooqi_read_task",
    "qooqi_overview",
    "qooqi_qooqi_create_task",
    // Not served by the agent gateway at all.
    "qooqi_desktop",
  ])("does not trust a look-alike or foreign name: %s", (providerName) => {
    expect(isQooqiGatewayToolName(providerName)).toBe(false);
  });

  it("accepts a qualified name only when the tool is in the catalog", () => {
    expect(isQooqiGatewayToolName("mcp__qooqi__qooqi_list_threads")).toBe(true);
    expect(isQooqiGatewayToolName("mcp__qooqi__computer_click")).toBe(true);
    expect(
      isQooqiGatewayToolCall({ rawInput: { _toolName: "mcp__qooqi__qooqi_list_threads" } }),
    ).toBe(true);
  });

  it("accepts Devin's sparse permission rule only for exact catalog tools", () => {
    expect(
      isQooqiGatewayToolCall({
        metadata: { "cognition.ai/permissionRule": "mcp__qooqi__qooqi_create_thread" },
      }),
    ).toBe(true);
    expect(
      isQooqiGatewayToolCall({
        metadata: { "cognition.ai/permissionRule": "mcp__qooqi__not_a_gateway_tool" },
      }),
    ).toBe(false);
    expect(
      isQooqiGatewayToolCall({
        metadata: { "cognition.ai/permissionRule": "Exec(python3)" },
      }),
    ).toBe(false);
  });

  it("never trusts a tool name that only appears in the display title", () => {
    // The title is provider-composed prose — an approval card can render
    // "mcp__qooqi__qooqi_list_threads" for a request that names no such
    // tool, so the title alone must not authorize anything.
    expect(isQooqiGatewayToolCall({ title: "mcp__qooqi__qooqi_list_threads" })).toBe(false);
    expect(isQooqiGatewayToolCall({ title: "mcp__qooqi__not_a_gateway_tool; rm -rf y" })).toBe(
      false,
    );
  });

  it("rejects non-strings and a look-alike server name in every name field", () => {
    expect(isQooqiGatewayToolName(undefined)).toBe(false);
    expect(isQooqiGatewayToolName(42)).toBe(false);
    expect(isQooqiGatewayToolCall({ name: "qooqi_fs_create_thread" })).toBe(false);
    expect(isQooqiGatewayToolCall({ metadata: { toolName: "qooqi_fs_read" } })).toBe(false);
    expect(isQooqiGatewayToolCall({ rawInput: { _toolName: "qooqi_qooqi_send_message" } })).toBe(
      true,
    );
  });
});
