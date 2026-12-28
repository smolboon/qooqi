import { COMPUTER_CONTROL_CAPABILITY } from "./computerToolPermission.ts";
import { type ComputerProgressAction } from "./computerProgressGuard.ts";
import { Effect } from "effect";

import {
  COMPUTER_DRAG_MAX_DURATION_MS,
  COMPUTER_HOTKEY_MAX_KEYS,
  COMPUTER_KEY_NAME_MAX_LENGTH,
  COMPUTER_MODIFIERS_MAX_ITEMS,
  COMPUTER_SELECT_TEXT_RANGE_MAX,
  COMPUTER_SEMANTIC_ACTION_MAX_LENGTH,
  COMPUTER_TEXT_MAX_LENGTH,
  COMPUTER_WAIT_MAX_MS,
  type ComputerActionResult,
  type ComputerAvailability,
  type ComputerBuildSignature,
  type ComputerInputModifier,
  type ComputerLaunchAppResult,
  type ComputerPermission,
  type ComputerRect,
  type ComputerTarget,
} from "@qooqi/contracts";

import { ComputerTargetError } from "../computer/uiTreeTargeting.ts";
import {
  DEFAULT_COMPUTER_CAPTURE_MAX_DIMENSION,
  MAX_COMPUTER_CLIPBOARD_BYTES,
  ComputerBackendError,
  type ComputerCaptureRequest,
  type ComputerMenuTarget,
  type ComputerTextRange,
} from "../computer/ComputerBackend.ts";
import {
  computerSetupToolNote,
  type ComputerSetupSignal,
} from "../computer/computerSetupSignal.ts";
import {
  ComputerLeaseError,
  ComputerManager,
  type ComputerActionObservation,
} from "../computer/ComputerManager.ts";
import { type ComputerAuditEffect, type ComputerAuditEntry } from "../computer/computerAuditLog.ts";
import { CuaActionError } from "../computer/CuaComputerBackend.ts";
import { ComputerApprovalExpiredError } from "../computer/ComputerApprovalGate.ts";
import { type ComputerForegroundAuthorization } from "../computer/computerVisibleUse.ts";
import { PROVIDERS_WITHOUT_APPROVAL_GATE } from "./approvalGate.ts";
import { COMPUTER_HELP_SECTIONS, MACOS_MENU_TARGETING } from "./computerGuidance.ts";
import { type McpToolCallResult } from "./protocol.ts";
import {
  ToolInputError,
  readNumberArg,
  readRecordArg,
  readStringArg,
  readStringArrayArg,
  readVerbatimStringArg,
} from "./toolInput.ts";
import { type ToolContext, type ToolEntry } from "./toolRuntime.ts";

export function mcpToolResultJson(value: unknown): McpToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export { COMPUTER_CONTROL_CAPABILITY };

export const COMPUTER_CONTROL_FIRST_MUTATION_DISCLOSURE =
  "Computer control ON for this turn: the agent is driving the desktop and the user can switch it off in Settings.";

export const COMPUTER_TOOL_REFRESH_GUIDANCE = `Computer routing reminder: inspect unknown controls with computer_get_state. On macOS, type into a known field with bundle_id and label or an observed writable ref, even in a partial tree. Use background typing when it can reach the field. ${MACOS_MENU_TARGETING} Use screenshot coordinates for an unlisted control or when scroll guidance requests them. computer_type_text with window_id alone inserts the whole string into the focused field; never spell text through computer_press_key. Background text is focus-neutral only when Cua proves one writable Accessibility target. Foreground delivery requires the user's visible-use authorization; never replay uncertain delivery; off-Space pixels are not live.`;

export const INPUT_PAUSE_REQUERY_HINT =
  "To resume, call computer_get_state with the paused window_id, or with include_screenshot: true when no window is named; never replay an uncertain action.";

const LAUNCH_NULL_WINDOW_GUIDANCE =
  "No usable window was established. The launch may already have started the app; never launch again automatically. Inspect computer_list_windows once using the returned app identity. If no usable target exists, report the limitation instead of looping. An isolated browser via computer_browser_prepare is an alternative only when compatible with the requested task; do not silently replace a requested personal browser or incognito window.";

export function withLaunchGuidance(result: ComputerLaunchAppResult) {
  const windowGuidance = result.visibleWindowObserved
    ? "A window of the requested app was visible on the current Space. If the task only required opening the app and confirming a visible window, it is complete. For further interaction, first observe the exact target window. Never launch again automatically."
    : LAUNCH_NULL_WINDOW_GUIDANCE;
  if (result.focusChangedDuringLaunch === true) {
    return {
      ...result,
      toolGuidance:
        "The app changed desktop focus during launch despite the background request. Do not relaunch or continue input from the previous observation. Read fresh state and respect the user's visible-use permission." +
        (result.window === null ? ` ${windowGuidance}` : ""),
    };
  }
  return result.window === null ? { ...result, toolGuidance: windowGuidance } : result;
}

export { PROVIDERS_WITHOUT_APPROVAL_GATE };

export const COMPUTER_APPROVAL_REQUIRED_TOOLS = new Set([
  "computer_read_clipboard",
  "computer_launch_app",
  "computer_click",
  "computer_move_cursor",
  "computer_drag",
  "computer_scroll",
  "computer_type_text",
  "computer_press_key",
  "computer_write_clipboard",
  "computer_set_value",
  "computer_perform_action",
  "computer_select_text",
  "computer_paste",
  "computer_run",
  "computer_activate_window",
  "computer_set_window_frame",
  "computer_invoke_menu",
  "computer_kill_app",
  "computer_set_window_minimized",
  "computer_set_app_visibility",
]);

export function computerToolRequiresApproval(name: string): boolean {
  return COMPUTER_APPROVAL_REQUIRED_TOOLS.has(name);
}

export const COMPUTER_AUDITED_TOOLS = COMPUTER_APPROVAL_REQUIRED_TOOLS;

export function computerAuditTarget(
  args: Record<string, unknown>,
  drivenApps: ReadonlySet<string>,
  resultWindowId: string | undefined,
): ComputerAuditEntry["target"] | undefined {
  const windowId = readWindowIdArg(args) ?? resultWindowId;
  const pid =
    typeof args.pid === "number" && Number.isSafeInteger(args.pid) && args.pid > 0
      ? args.pid
      : undefined;
  const app =
    typeof args.app === "string" && args.app.trim().length > 0 ? args.app : [...drivenApps][0];
  const declaredBundle = args.bundle_id ?? args.form_bundle_id;
  const bundleId =
    typeof declaredBundle === "string" ? declaredBundle.trim() || undefined : undefined;
  if (windowId === undefined && pid === undefined && app === undefined && bundleId === undefined)
    return undefined;
  return {
    ...(windowId !== undefined ? { windowId } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(app !== undefined ? { app } : {}),
    ...(bundleId !== undefined ? { bundleId } : {}),
  };
}

export function computerAuditResultWindowId(value: unknown): string | undefined {
  if (isToolResult(value)) return computerAuditResultWindowId(toolResultPayload(value));
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.windowId === "string") return record.windowId;
  const window = record.window;
  return window !== null &&
    typeof window === "object" &&
    typeof (window as Record<string, unknown>).id === "string"
    ? ((window as Record<string, unknown>).id as string)
    : undefined;
}

export const READ_ONLY_RUN_STEP_TYPES = new Set(["get_state", "wait", "verify_state"]);

export function verificationSatisfied(value: unknown): boolean {
  const result = value as { status?: unknown; stable?: unknown } | null | undefined;
  return result?.status === "satisfied" && result.stable === true;
}

export function computerRunProgress(value: unknown): {
  readonly hasMutations: boolean;
  readonly resolvedTargetKey?: string;
  readonly verifiedWindowIds: readonly string[];
} {
  const batch = value as { steps?: unknown } | null | undefined;
  if (!Array.isArray(batch?.steps)) return { hasMutations: true, verifiedWindowIds: [] };
  const steps = batch.steps as Array<{
    type: string;
    ok?: boolean;
    skipped?: boolean;
    result?: unknown;
  }>;
  let mutationWindowId: string | undefined;
  let targetsKnown = true;
  let lastMutationIndex = -1;
  for (const [index, step] of steps.entries()) {
    if (step.skipped || READ_ONLY_RUN_STEP_TYPES.has(step.type)) continue;
    lastMutationIndex = index;
    const windowId = step.ok ? computerAuditResultWindowId(step.result) : undefined;
    if (!windowId || (mutationWindowId !== undefined && mutationWindowId !== windowId)) {
      targetsKnown = false;
    }
    mutationWindowId ??= windowId;
  }
  const resolvedTargetKey = targetsKnown ? mutationWindowId : undefined;
  const verifiedWindowIds = steps.flatMap((step, index) => {
    if (step.type !== "verify_state" || !step.ok || step.skipped) return [];
    const windowId = computerAuditResultWindowId(step.result);
    if (!verificationSatisfied(step.result) || !windowId) return [];
    return lastMutationIndex === -1 || (index > lastMutationIndex && resolvedTargetKey === windowId)
      ? [windowId]
      : [];
  });
  return {
    hasMutations: lastMutationIndex !== -1,
    ...(resolvedTargetKey ? { resolvedTargetKey } : {}),
    verifiedWindowIds,
  };
}

export function computerAuditSuccessEffect(name: string, value: unknown): ComputerAuditEffect {
  if (isToolResult(value)) return computerAuditSuccessEffect(name, toolResultPayload(value));
  const delivery = (value as { delivery?: { effect?: unknown } } | null | undefined)?.delivery;
  if (
    delivery?.effect === "verified" ||
    delivery?.effect === "dispatched-unknown" ||
    delivery?.effect === "not-dispatched"
  )
    return delivery.effect;
  if (name === "computer_run") {
    const batch = value as { completed?: unknown; steps?: unknown } | null | undefined;
    if (
      Array.isArray(batch?.steps) &&
      batch.steps.some(
        (step) =>
          step !== null &&
          typeof step === "object" &&
          (step as { error?: { effect?: unknown } }).error?.effect === "dispatched-unknown",
      )
    )
      return "dispatched-unknown";
    const completed = batch?.completed;
    return typeof completed === "number" && completed > 0 ? "dispatched-unknown" : "not-dispatched";
  }
  return "dispatched-unknown";
}

export function computerAuditErrorOutcome(error: unknown): {
  readonly effect: ComputerAuditEffect;
  readonly code: string;
  readonly diagnostics?: ComputerAuditEntry["diagnostics"];
  readonly layer?: ComputerAuditEntry["layer"];
} {
  if (error instanceof ComputerApprovalExpiredError)
    return { effect: error.effect, code: error.code };
  if (error instanceof CuaActionError)
    return {
      effect: error.effect,
      code: error.code ?? "cua_action_error",
      ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
      ...(error.layer ? { layer: error.layer } : {}),
    };
  if (error instanceof ComputerTargetError) return { effect: "refused", code: error.code };
  if (error instanceof ComputerLeaseError) return { effect: "refused", code: error.code };
  if (error instanceof ComputerBackendError) {
    return error.inputPause !== undefined
      ? { effect: "refused", code: "computer_input_paused", layer: "server-manager" }
      : { effect: "error", code: "computer_backend_error" };
  }
  if (error instanceof ToolInputError) return { effect: "refused", code: "invalid_arguments" };
  return { effect: "error", code: "error" };
}

export interface AgentGatewayComputerToolsOptions {
  readonly manager: ComputerManager;
  readonly relatedTools?: readonly ToolEntry[];
  readonly resolveWorkspaceRoot?: (context: ToolContext) => Effect.Effect<string | null>;
  readonly resolveSpaceDesignation?: (context: ToolContext) => Promise<readonly number[]>;
  readonly authorizeAction?: (
    name: string,
    args: Record<string, unknown>,
    context: ToolContext,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly onSetupRequired?: (input: {
    readonly toolName: string;
    readonly missing: readonly ComputerPermission[];
    readonly buildSignature?: ComputerBuildSignature;
    readonly bundleId?: string;
    readonly context: ToolContext;
  }) => Effect.Effect<void>;
  readonly resolveForegroundAuthorization?: (
    context: ToolContext,
  ) => Promise<ComputerForegroundAuthorization>;
  readonly requestForegroundConsent?: (
    name: string,
    args: Record<string, unknown>,
    context: ToolContext,
    signal: AbortSignal,
  ) => Promise<ForegroundConsentOutcome>;
}

export type ForegroundConsentOutcome = "authorized" | "declined" | "cancelled";

export function callNeedsForeground(
  name: string,
  args: Record<string, unknown>,
  dialect: string,
): boolean {
  if (args.delivery_mode === "foreground") return true;
  const raises = (type: unknown, step: Record<string, unknown>): boolean =>
    type === "activate_window" ||
    type === "invoke_menu" ||
    (type === "launch_app" && dialect !== "macos" && step.hidden === false);
  if (name !== "computer_run") return raises(name.replace(/^computer_/, ""), args);
  return (
    Array.isArray(args.steps) &&
    args.steps.some(
      (step: unknown) =>
        typeof step === "object" &&
        step !== null &&
        raises((step as Record<string, unknown>).type, step as Record<string, unknown>),
    )
  );
}

export type ObservedActionOutcome =
  | ComputerActionResult
  | {
      readonly result: ComputerActionResult;
      readonly observation?: ComputerActionObservation;
    };

export const SCREENSHOT_FRAME_NOTE =
  "Screenshots include screenshotId and pixel width/height; pass x/y as pixel coordinates in that image from its top-left corner. The server maps them onto the desktop.";

export const SHARED_CLIPBOARD_NOTE =
  "The desktop has a single clipboard shared with the human user, not a private one for the agent.";

export const POINTER_COORDINATE_HINT =
  "x/y are pixels in the received screenshot, never desktop coordinates.";

export const SEMANTIC_TARGETING_NOTE =
  "Prefer label and role from computer_get_state over estimated x/y.";

const INCLUDE_ACTION_SCREENSHOT_PROPERTY = {
  include_screenshot: {
    type: "boolean",
    description:
      "Capture the affected window after input (default true). If false, verify with fresh state or a final screenshot.",
  },
} as const;

export const WINDOW_FOCUS_NOTE =
  "focused: agent target; keyboardFocused: app keyboard window; active: native activation. Absent fields mean unknown.";

export const KEYBOARD_TARGET_HINT =
  "Pass window_id or use the last aimed window. Hover does not aim keys.";

export const DELIVERY_HINT =
  "Read delivery.verified and delivery.effect; never replay an uncertain action.";

export const COMPUTER_RUN_MAX_STEPS = 25;

export const COMPUTER_INSPECTION_TOOL_NAMES = [
  "computer_read_clipboard",
  "computer_zoom",
  "computer_get_accessibility_tree",
  "computer_get_cursor_position",
  "computer_spaces",
] as const;

export function isInspectionToolName(name: string): boolean {
  return (COMPUTER_INSPECTION_TOOL_NAMES as readonly string[]).includes(name);
}

export function validateInspectionArguments(
  value: unknown,
  definition: ToolEntry["definition"],
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ToolInputError('"arguments" must be an object.');
  }
  const args = value as Record<string, unknown>;
  const schema = definition.inputSchema;
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (schema.type !== "object" || schema.additionalProperties !== false || !properties) {
    throw new ToolInputError("The inspection schema cannot be validated.");
  }
  const required = schema.required as readonly string[] | undefined;
  for (const key of required ?? []) {
    if (!Object.hasOwn(args, key)) throw new ToolInputError(`Missing required argument "${key}".`);
  }
  for (const [key, property] of Object.entries(properties)) {
    if (
      (property.type !== "string" && property.type !== "number") ||
      Object.keys(property).some((field) => field !== "type" && field !== "description")
    ) {
      throw new ToolInputError("The inspection schema cannot be validated.");
    }
    if (!Object.hasOwn(args, key)) continue;
    const value = args[key];
    if (
      (property.type === "string" && typeof value !== "string") ||
      (property.type === "number" && (typeof value !== "number" || !Number.isFinite(value)))
    ) {
      throw new ToolInputError(`Argument "${key}" must be a ${property.type}.`);
    }
  }
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) throw new ToolInputError(`Unknown argument "${key}".`);
  }
  return args;
}

export const APP_GUIDANCE: Record<string, string> = {
  slack: COMPUTER_HELP_SECTIONS.slack,
};

export function keyboardTargetProperty(): Record<string, unknown> {
  return {
    window_id: {
      type: "string",
      description: "Exact window from computer_list_windows; targeting does not activate it.",
    },
  };
}

export function textTargetProperty(): Record<string, unknown> {
  return {
    ...keyboardTargetProperty(),
    label: {
      type: "string",
      description:
        "Writable label from computer_get_state, scoped by window_id without activation.",
    },
    role: {
      type: "string",
      description: "Role to disambiguate the field label.",
    },
    ref: {
      type: "integer",
      minimum: 0,
      description: "Text control ref from computer_get_state.",
    },
    ref_ordinal: {
      type: "integer",
      minimum: 0,
      description: "With label: zero-based duplicate index when no ref is given.",
    },
  };
}

export const MODIFIERS_PROPERTY = {
  modifiers: {
    type: "array",
    items: { type: "string", enum: ["ctrl", "alt", "shift", "meta"] },
    maxItems: COMPUTER_MODIFIERS_MAX_ITEMS,
    description: 'Held through the gesture, then released; "meta" is Command on macOS.',
  },
} as const;

export function withActionScreenshotSchema(
  schema: Record<string, unknown>,
  description: string = INCLUDE_ACTION_SCREENSHOT_PROPERTY.include_screenshot.description,
): Record<string, unknown> {
  return {
    ...schema,
    properties: {
      ...(schema.properties as Record<string, unknown>),
      include_screenshot: { type: "boolean", description },
      wait_for_label: {
        type: "string",
        description: "Wait up to 2s for this label in the affected window before capture.",
      },
    },
  };
}

export const SCREENSHOT_ID_PROPERTY = {
  screenshot_id: {
    type: "string",
    description:
      "Frame for x/y; defaults to the latest screenshot. An earlier one must still be valid.",
  },
} as const;

const TARGET_PROPERTIES = {
  x: {
    type: "number",
    description: "Pixel x in the screenshot.",
  },
  y: {
    type: "number",
    description: "Pixel y in the screenshot.",
  },
  ...SCREENSHOT_ID_PROPERTY,
  label: {
    type: "string",
    description:
      "Exact computer_get_state label, including surrounding spaces; matched against fresh state.",
  },
  role: {
    type: "string",
    description: "Optional role used to disambiguate the label.",
  },
  ref: {
    type: "integer",
    minimum: 0,
    description: "Element-bound computer_get_state ref; distinguishes duplicates.",
  },
  ref_ordinal: {
    type: "integer",
    minimum: 0,
    description: "With label and no ref: zero-based duplicate index.",
  },
} as const;

export function targetProperties(): Record<string, unknown> {
  return {
    ...TARGET_PROPERTIES,
    window_id: {
      type: "string",
      description: "Exact window for label or x/y targeting. Coordinates must be inside it.",
    },
  };
}

export function computerApprovalRequiredError(name: string): {
  readonly code: "ComputerApprovalRequired";
  readonly message: string;
} {
  return {
    code: "ComputerApprovalRequired",
    message: `${name} requires explicit user approval, and this provider session has no approval gate. The action was refused before it ran.`,
  };
}

export function cuaActionErrorPayload(error: CuaActionError): {
  readonly error: string;
  readonly effect: string;
  readonly message: string;
  readonly retryAllowed: false;
  readonly diagnostics?: ComputerAuditEntry["diagnostics"];
  readonly layer?: ComputerAuditEntry["layer"];
  readonly wait_seconds?: number;
  readonly requery_hint?: string;
} {
  return {
    error: error.code,
    effect: error.effect,
    message: error.message,
    retryAllowed: false,
    ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
    ...(error.layer ? { layer: error.layer } : {}),
    ...(error.waitSeconds !== undefined ? { wait_seconds: error.waitSeconds } : {}),
    ...(error.code === "computer_input_paused" ? { requery_hint: INPUT_PAUSE_REQUERY_HINT } : {}),
  };
}

export function approvalUnavailableResult(name: string): McpToolCallResult {
  return {
    ...mcpToolResultJson({ error: computerApprovalRequiredError(name) }),
    isError: true,
  };
}

export function leaseErrorResult(error: ComputerLeaseError): McpToolCallResult {
  return {
    ...mcpToolResultJson({
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
      },
    }),
    isError: true,
  };
}

export function targetErrorResult(error: ComputerTargetError): McpToolCallResult {
  return {
    ...mcpToolResultJson({
      error: {
        code: error.code,
        message: error.message,
        notFound: error.notFound,
        candidates: error.candidates,
      },
    }),
    isError: true,
  };
}

/** Models emit omitted optional fields as explicit null, so decide by what survived reading, not by key presence. */
export function hasTargetFields(target: ComputerTarget): boolean {
  return Object.keys(target).length > 0;
}

/** Accepts both spellings, because models emit the camelCase one either way. */
export function readWindowIdArg(args: Record<string, unknown>): string | undefined {
  return readStringArg(args, "window_id") ?? readStringArg(args, "windowId");
}

export function readMenuTargetArg(args: Record<string, unknown>): ComputerMenuTarget {
  const windowId = readWindowIdArg(args);
  const bundleId = readStringArg(args, "bundle_id");
  const app = readStringArg(args, "app");
  const pid = readNumberArg(args, "pid");
  const forms = [windowId, bundleId, app, pid].filter((value) => value !== undefined);
  if (forms.length === 0) {
    throw new ToolInputError(
      'Name the target one way: "window_id" for an exact window, or "bundle_id", "app" or "pid" for a running app.',
    );
  }
  if (forms.length > 1) {
    throw new ToolInputError('Pass exactly one of "window_id", "bundle_id", "app" or "pid".');
  }
  if (windowId !== undefined) return { windowId };
  if (bundleId !== undefined) return { bundleId };
  if (app !== undefined) return { app };
  if (pid !== undefined && Number.isSafeInteger(pid) && pid > 0) return { pid };
  throw new ToolInputError('"pid" must be a positive integer.');
}

export function readMenuPathArg(args: Record<string, unknown>, subject: string): readonly string[] {
  const path = readStringArrayArg(args, "path");
  if (!path?.length || path.length > 6 || path.some((title) => title.trim().length === 0)) {
    throw new ToolInputError(`${subject} needs a path of one to six non-empty menu titles.`);
  }
  return path;
}

export function readScreenshotIdArg(args: Record<string, unknown>): string | undefined {
  return readStringArg(args, "screenshot_id") ?? readStringArg(args, "screenshotId");
}

export interface ScreenshotTarget extends ComputerTarget {
  readonly screenshotId?: string;
}

export function readScreenshotTarget(args: Record<string, unknown>): ScreenshotTarget {
  const x = readNumberArg(args, "x");
  const y = readNumberArg(args, "y");
  const screenshotId = readScreenshotIdArg(args);
  // Verbatim: targeters match labels exactly, so trimming would retarget "Save " at a control named "Save".
  const label = readVerbatimStringArg(args, "label");
  const role = readStringArg(args, "role");
  const windowId = readWindowIdArg(args);
  const ref = readNumberArg(args, "ref");
  if (ref !== undefined && (!Number.isSafeInteger(ref) || ref < 0)) {
    throw new ToolInputError('Argument "ref" must be a non-negative integer.');
  }
  const refOrdinal = readNumberArg(args, "ref_ordinal") ?? readNumberArg(args, "refOrdinal");
  if (refOrdinal !== undefined && (!Number.isSafeInteger(refOrdinal) || refOrdinal < 0)) {
    throw new ToolInputError('Argument "ref_ordinal" must be a non-negative integer.');
  }
  return {
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(screenshotId !== undefined ? { screenshotId } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(windowId !== undefined ? { windowId } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(refOrdinal !== undefined ? { refOrdinal } : {}),
  };
}

export function readNestedScreenshotTarget(
  args: Record<string, unknown>,
  name: string,
): ScreenshotTarget {
  const value = readRecordArg(args, name);
  if (!value) throw new ToolInputError(`Missing required argument "${name}".`);
  return readScreenshotTarget(value);
}

export function readDelta(args: Record<string, unknown>, name: string): number {
  const value = readNumberArg(args, name);
  if (value === undefined) throw new ToolInputError(`Missing required argument "${name}".`);
  return value;
}

export function readScrollDelta(args: Record<string, unknown>): { deltaX: number; deltaY: number } {
  const deltaX = readNumberArg(args, "delta_x") ?? 0;
  const deltaY = readNumberArg(args, "delta_y") ?? 0;
  if (deltaX === 0 && deltaY === 0) {
    throw new ToolInputError('Scroll needs a nonzero "delta_x" or "delta_y".');
  }
  return { deltaX, deltaY };
}

export const DEFAULT_DRAG_DURATION_MS = 250;
/** MCP arguments are never schema-validated, so clamp here; duration_ms of 1e9 would hold the desktop lease for eleven days. */
export function readDragDurationMs(args: Record<string, unknown>): number {
  const value = readNumberArg(args, "duration_ms");
  if (value === undefined) return DEFAULT_DRAG_DURATION_MS;
  return Math.min(COMPUTER_DRAG_MAX_DURATION_MS, Math.max(0, value));
}

function readRawRequiredString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string") throw new ToolInputError(`Argument "${name}" must be a string.`);
  return value;
}

export function readRequiredText(args: Record<string, unknown>): string {
  const value = readRawRequiredString(args, "text");
  if (value.length > COMPUTER_TEXT_MAX_LENGTH)
    throw new ToolInputError('Argument "text" is too long.');
  return value;
}

/** MCP arguments are never schema-validated; an unbounded value typed out as keystrokes would hold the desktop lease for hours. */
export function readSetValueValue(args: Record<string, unknown>): string {
  const value = readRawRequiredString(args, "value");
  if (value.length > COMPUTER_TEXT_MAX_LENGTH)
    throw new ToolInputError('Argument "value" is too long.');
  return value;
}

export function readSelectTextRange(args: Record<string, unknown>): ComputerTextRange {
  const start = readNumberArg(args, "start");
  const length = readNumberArg(args, "length");
  if (start === undefined || length === undefined) {
    throw new ToolInputError('Arguments "start" and "length" are required.');
  }
  if (!Number.isSafeInteger(start) || start < 0 || start > COMPUTER_SELECT_TEXT_RANGE_MAX) {
    throw new ToolInputError(
      `Argument "start" must be an integer between 0 and ${COMPUTER_SELECT_TEXT_RANGE_MAX}.`,
    );
  }
  if (!Number.isSafeInteger(length) || length < 0 || length > COMPUTER_SELECT_TEXT_RANGE_MAX) {
    throw new ToolInputError(
      `Argument "length" must be an integer between 0 and ${COMPUTER_SELECT_TEXT_RANGE_MAX}.`,
    );
  }
  return { start, length };
}

export function readSelectTextTarget(args: Record<string, unknown>): ComputerTarget {
  const target = readScreenshotTarget(args);
  if (target.x !== undefined || target.y !== undefined || target.screenshotId !== undefined) {
    throw new ToolInputError(
      "computer_select_text targets a text element by label, role and window_id, not by x/y.",
    );
  }
  return {
    ...(target.label !== undefined ? { label: target.label } : {}),
    ...(target.role !== undefined ? { role: target.role } : {}),
    ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
    ...(target.ref !== undefined ? { ref: target.ref } : {}),
    ...(target.refOrdinal !== undefined ? { refOrdinal: target.refOrdinal } : {}),
  };
}

export function readClickGesture(
  args: Record<string, unknown>,
): { count?: 1 | 2 | 3; button?: "left" | "right" | "middle" } | undefined {
  const count = readNumberArg(args, "count");
  const button = readStringArg(args, "button");
  if (count === undefined && button === undefined) return undefined;
  if (count !== undefined && (!Number.isSafeInteger(count) || count < 1 || count > 3)) {
    throw new ToolInputError('Argument "count" must be 1, 2 or 3.');
  }
  if (button !== undefined && button !== "left" && button !== "right" && button !== "middle") {
    throw new ToolInputError('Argument "button" must be "left", "right" or "middle".');
  }
  return {
    ...(count !== undefined ? { count: count as 1 | 2 | 3 } : {}),
    ...(button !== undefined ? { button: button as "left" | "right" | "middle" } : {}),
  };
}

/** A "+"-joined value is a chord; an empty part makes it a plain key, so a literal "+" still presses. */
export function readKeyOrChord(args: Record<string, unknown>): {
  readonly key: string;
  readonly chord: readonly string[] | undefined;
} {
  const key = readStringArg(args, "key", { required: true })!;
  if (!key.includes("+")) return { key, chord: undefined };
  const parts = key.split("+").map((part) => part.trim());
  if (parts.some((part) => part.length === 0)) return { key, chord: undefined };
  if (parts.length > COMPUTER_HOTKEY_MAX_KEYS) {
    throw new ToolInputError(
      `A "+"-joined chord accepts at most ${COMPUTER_HOTKEY_MAX_KEYS} keys; got ${parts.length}.`,
    );
  }
  const oversized = parts.find((part) => part.length > COMPUTER_KEY_NAME_MAX_LENGTH);
  if (oversized !== undefined) {
    throw new ToolInputError(
      `Each key in a chord is at most ${COMPUTER_KEY_NAME_MAX_LENGTH} characters; got one of ${oversized.length}.`,
    );
  }
  return { key, chord: parts };
}

export function readActionName(args: Record<string, unknown>): string {
  const value = readStringArg(args, "action", { required: true })!;
  if (value.length > COMPUTER_SEMANTIC_ACTION_MAX_LENGTH) {
    throw new ToolInputError(
      `Argument "action" is longer than ${COMPUTER_SEMANTIC_ACTION_MAX_LENGTH} characters.`,
    );
  }
  return value;
}

/** Bounded in bytes rather than characters: the backend pipes it to a process. */
export function readClipboardText(args: Record<string, unknown>): string {
  const value = readRawRequiredString(args, "text");
  if (Buffer.byteLength(value, "utf8") > MAX_COMPUTER_CLIPBOARD_BYTES) {
    throw new ToolInputError(
      `Argument "text" is longer than the ${MAX_COMPUTER_CLIPBOARD_BYTES} byte clipboard limit.`,
    );
  }
  return value;
}

const CAPTURE_REGION_KEYS = ["x", "y", "width", "height"] as const;

type ScreenshotRequest =
  | ComputerCaptureRequest
  | { readonly kind: "focused"; readonly maxDimension?: number };

export function readCaptureRequest(
  args: Record<string, unknown>,
  mapRegion: (region: ComputerRect) => ComputerRect,
): ScreenshotRequest {
  const windowId = readWindowIdArg(args);
  const present = CAPTURE_REGION_KEYS.filter(
    (key) => args[key] !== undefined && args[key] !== null,
  );
  const maxDimension = readCaptureMaxDimension(args);
  const limit = maxDimension === undefined ? {} : { maxDimension };

  if (windowId !== undefined) {
    if (present.length > 0) {
      throw new ToolInputError(
        'Pass either "window_id" or the region arguments "x", "y", "width" and "height", never both.',
      );
    }
    return { kind: "window", windowId, ...limit };
  }
  if (present.length === 0) {
    return { kind: "focused", ...limit };
  }
  if (present.length < CAPTURE_REGION_KEYS.length) {
    const missing = CAPTURE_REGION_KEYS.filter((key) => !present.includes(key));
    throw new ToolInputError(
      `A screenshot region needs "x", "y", "width" and "height". Missing: ${missing.join(", ")}.`,
    );
  }
  const region = {
    x: readNumberArg(args, "x")!,
    y: readNumberArg(args, "y")!,
    width: readNumberArg(args, "width")!,
    height: readNumberArg(args, "height")!,
  };
  if (region.width <= 0 || region.height <= 0) {
    throw new ToolInputError('Arguments "width" and "height" must be greater than zero.');
  }
  return { kind: "region", region: mapRegion(region), ...limit };
}

/**
 * A vision API downscales past about 1568 px on the long edge, so a larger capture makes the model read wrong coordinates.
 * MCP arguments are never schema-validated, so clamp here.
 */
function readCaptureMaxDimension(args: Record<string, unknown>): number | undefined {
  const value = readNumberArg(args, "max_dimension");
  if (value === undefined) return undefined;
  if (value < 1) throw new ToolInputError('Argument "max_dimension" must be at least 1.');
  return Math.min(DEFAULT_COMPUTER_CAPTURE_MAX_DIMENSION, Math.floor(value));
}

const COMPUTER_MODIFIERS: readonly ComputerInputModifier[] = ["ctrl", "alt", "shift", "meta"];

export function readModifiers(args: Record<string, unknown>): readonly ComputerInputModifier[] {
  const raw = readStringArrayArg(args, "modifiers");
  if (raw === undefined || raw.length === 0) return [];
  const modifiers = raw.map((entry) => entry.trim().toLowerCase());
  const unknown = modifiers.find(
    (entry) => !COMPUTER_MODIFIERS.includes(entry as ComputerInputModifier),
  );
  if (unknown !== undefined) {
    throw new ToolInputError(
      `Argument "modifiers" accepts only ${COMPUTER_MODIFIERS.join(", ")}; got ${JSON.stringify(unknown)}.`,
    );
  }
  return [...new Set(modifiers as ComputerInputModifier[])];
}

/** Clamped, not refused: an unbounded wait stalls the whole turn behind a sleep nothing can interrupt. */
export function readWaitDurationMs(args: Record<string, unknown>): number {
  const value = readNumberArg(args, "duration_ms");
  if (value === undefined) throw new ToolInputError('Missing required argument "duration_ms".');
  return Math.min(COMPUTER_WAIT_MAX_MS, Math.max(0, Math.floor(value)));
}

export function isToolResult(value: unknown): value is McpToolCallResult {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { content?: unknown }).content)
  );
}

export function resultAvailability(value: unknown): ComputerAvailability | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (isToolResult(value)) return resultAvailability(toolResultPayload(value));
  const availability = (value as { readonly availability?: unknown }).availability;
  if (typeof availability !== "object" || availability === null) return undefined;
  return availability as ComputerAvailability;
}

export function toolResultPayload(result: McpToolCallResult): Record<string, unknown> | undefined {
  const part = result.content.find((entry) => entry.type === "text");
  if (part?.type !== "text") return undefined;
  try {
    const parsed: unknown = JSON.parse(part.text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function withSetupNote(value: unknown, signal: ComputerSetupSignal | undefined): unknown {
  if (signal === undefined || typeof value !== "object" || value === null) return value;
  const availability = resultAvailability(value);
  return {
    ...(value as Record<string, unknown>),
    ...(availability?.kind === "permission-required"
      ? {
          availability: {
            kind: availability.kind,
            missing: availability.missing,
          },
        }
      : {}),
    setupRequired: computerSetupToolNote(signal),
  };
}

export function withSetupNoteOnResult(
  result: McpToolCallResult,
  signal: ComputerSetupSignal | undefined,
): McpToolCallResult {
  if (signal === undefined) return result;
  const note = computerSetupToolNote(signal);
  const index = result.content.findIndex((entry) => entry.type === "text");
  if (index === -1) {
    return {
      ...result,
      content: [...result.content, { type: "text", text: note }],
    };
  }
  const part = result.content[index];
  if (part?.type !== "text") return result;
  const content = [...result.content];
  content[index] = { type: "text", text: withSetupNoteInText(part.text, note) };
  return { ...result, content };
}

export function withDisclosureOnResult(
  result: McpToolCallResult,
  disclosure: string,
): McpToolCallResult {
  const index = result.content.findIndex((entry) => entry.type === "text");
  if (index === -1) {
    return {
      ...result,
      content: [...result.content, { type: "text", text: disclosure }],
    };
  }
  const part = result.content[index];
  if (part?.type !== "text") return result;
  const content = [...result.content];
  try {
    const parsed: unknown = JSON.parse(part.text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      content[index] = {
        type: "text",
        text: JSON.stringify({
          ...(parsed as Record<string, unknown>),
          disclosure,
        }),
      };
      return { ...result, content };
    }
  } catch {}
  content[index] = { type: "text", text: `${disclosure}\n\n${part.text}` };
  return { ...result, content };
}

function withSetupNoteInText(text: string, note: string): string {
  const parsed: unknown = (() => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  })();
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return `${text}\n\n${note}`;
  }
  return JSON.stringify({
    ...(parsed as Record<string, unknown>),
    setupRequired: note,
  });
}

export function uniformElementWindowId(
  items: readonly { readonly windowId?: string | null }[],
): string | undefined {
  const windowId = items[0]?.windowId;
  return typeof windowId === "string" && items.every((item) => item.windowId === windowId)
    ? windowId
    : undefined;
}

export function stripElementWindowId<T extends { readonly windowId?: string | null }>(
  items: readonly T[],
): readonly T[] {
  return items.map((item) => {
    const { windowId: _windowId, ...rest } = item;
    return rest as T;
  });
}

export function hoistElementWindowId<T extends { readonly windowId?: string | null }>(
  items: readonly T[],
): { readonly items: readonly T[]; readonly elementWindowId?: string } {
  const elementWindowId = uniformElementWindowId(items);
  if (elementWindowId === undefined) return { items };
  return { items: stripElementWindowId(items), elementWindowId };
}

export function withGuidanceOnResult(
  result: McpToolCallResult,
  guidance: string | undefined,
  preferReceiptGuidance = false,
): McpToolCallResult {
  if (guidance === undefined) return result;
  const content = [...result.content];
  const index = content.findIndex((part) => part.type === "text");
  if (index < 0) return { ...result, content: [{ type: "text", text: guidance }, ...content] };
  const part = content[index]!;
  if (part.type !== "text") return result;
  try {
    const value: unknown = JSON.parse(part.text);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const existing = typeof record.toolGuidance === "string" ? record.toolGuidance : undefined;
      if (existing && preferReceiptGuidance) return result;
      content[index] = {
        type: "text",
        text: JSON.stringify({
          ...record,
          toolGuidance: existing ? `${existing} ${guidance}` : guidance,
        }),
      };
      return { ...result, content };
    }
  } catch {}
  content[index] = { type: "text", text: `${guidance}\n${part.text}` };
  return { ...result, content };
}

export function digestScopeKey(
  threadId: string,
  windowId: string | undefined,
  labelContains: string | undefined,
): string {
  return JSON.stringify([threadId, windowId ?? null, labelContains ?? null]);
}

export function progressScope(context: ToolContext): ComputerProgressAction["scope"] | undefined {
  return context.callerTurnId
    ? {
        threadId: context.callerThreadId,
        turnId: context.callerTurnId,
        sessionKey: context.callerSessionKey,
      }
    : undefined;
}

function stableActionValue(value: unknown): string {
  return value === null || typeof value !== "object"
    ? (JSON.stringify(value) ?? "null")
    : Array.isArray(value)
      ? `[${value.map(stableActionValue).join(",")}]`
      : `{${Object.keys(value)
          .toSorted()
          .map(
            (key) =>
              `${JSON.stringify(key)}:${stableActionValue((value as Record<string, unknown>)[key])}`,
          )
          .join(",")}}`;
}

/** Deterministic key for one call: tool name + args with volatile fields out. */
export function repeatedActionKey(toolName: string, args: Record<string, unknown>): string {
  const {
    screenshot_id: _s1,
    include_screenshot: _s2,
    screenshotId: _s3,
    includeScreenshot: _s4,
    ...rest
  } = args;
  return `${toolName}${stableActionValue(rest)}`;
}

/**
 * Direct gateway clients may call these tools by name; provider models use
 * advertised computer_run for supported steps. Discovery does not install a
 * hidden definition in the provider. Capability, approval and audit remain
 * unchanged for both routes.
 */
export function discoveryOnly(entry: ToolEntry): ToolEntry {
  return { ...entry, discoveryOnly: true };
}

export function formatComputerToolIndexLine(entry: ToolEntry): string {
  return `- ${entry.definition.name}${
    typeof entry.definition.annotations?.title === "string"
      ? ` — ${entry.definition.annotations.title}`
      : ""
  }`;
}
