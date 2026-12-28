import { boundComputerPastePayload, readComputerPastePayload } from "./computerPasteInput.ts";
import { cursorToolActivity } from "../computer/cursorActivity.ts";
import { waitForControl } from "../computer/waitForControl.ts";
import {
  assertDesktopOperationActive,
  desktopOperationSignal,
} from "../computer/DesktopOperationQueue.ts";
import { setTimeout as waitForComputer } from "node:timers/promises";
import { Effect } from "effect";

import {
  COMPUTER_LABEL_MAX_LENGTH,
  type ComputerLaunchAppResult,
  type ComputerScreenshot,
  type ComputerTarget,
} from "@qooqi/contracts";

import {
  actionableElements,
  normalizeLabelSpaces,
  resolveComputerSemanticTarget,
  ComputerTargetError,
  type ComputerActionableElements,
} from "../computer/uiTreeTargeting.ts";
import {
  COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
  ComputerBackendError,
} from "../computer/ComputerBackend.ts";
import { ComputerLeaseError } from "../computer/ComputerManager.ts";
import {
  ScreenshotFrameRegistry,
  type ScreenshotFrame,
  screenshotDeltaToDesktop,
} from "../computer/screenshotFrames.ts";
import { withDesktopDeliveryMode } from "../computer/DesktopOperationQueue.ts";
import { CuaActionError } from "../computer/CuaComputerBackend.ts";
import {
  COMPUTER_FOREGROUND_NOT_REQUESTED_CODE,
  type ComputerForegroundAuthorization,
} from "../computer/computerVisibleUse.ts";
import { type McpToolCallResult } from "./protocol.ts";
import {
  ToolInputError,
  errorText,
  readBooleanArg,
  readNumberArg,
  readRecordArg,
  readStringArg,
  readStringArrayArg,
  readVerbatimStringArg,
} from "./toolInput.ts";
import { type ToolContext } from "./toolRuntime.ts";

import {
  INPUT_PAUSE_REQUERY_HINT,
  withLaunchGuidance,
  verificationSatisfied,
  type AgentGatewayComputerToolsOptions,
  COMPUTER_RUN_MAX_STEPS,
  hasTargetFields,
  readWindowIdArg,
  readMenuTargetArg,
  readMenuPathArg,
  type ScreenshotTarget,
  readScreenshotTarget,
  readDelta,
  readScrollDelta,
  readDragDurationMs,
  readRequiredText,
  readSetValueValue,
  readSelectTextRange,
  readSelectTextTarget,
  readClickGesture,
  readKeyOrChord,
  readActionName,
  readClipboardText,
  readModifiers,
  readWaitDurationMs,
  hoistElementWindowId,
  digestScopeKey,
} from "./computerToolHelpers.ts";

export function createComputerBatchRunner(deps: {
  readonly options: AgentGatewayComputerToolsOptions;
  readonly manager: AgentGatewayComputerToolsOptions["manager"];
  readonly frames: ScreenshotFrameRegistry;
  readonly elementDigests: Map<string, ComputerActionableElements>;
  readonly rememberDigest: (
    threadId: string,
    key: string,
    elements: ComputerActionableElements,
  ) => ComputerActionableElements;
  readonly elementChangeFields: (
    before: ComputerActionableElements | undefined,
    stable: ComputerActionableElements,
    limit?: number,
  ) => Record<string, unknown>;
  readonly deliverScreenshot: (
    threadId: string,
    payload: Record<string, unknown>,
    screenshot: ComputerScreenshot,
    windowId?: string,
  ) => McpToolCallResult;
  readonly resolveTarget: (target: ScreenshotTarget, threadId: string) => ComputerTarget;
  readonly resolveScrollTarget: (
    raw: ScreenshotTarget,
    threadId: string,
    frame: ScreenshotFrame,
  ) => ComputerTarget;
  readonly readTarget: (args: Record<string, unknown>, context: ToolContext) => ComputerTarget;
  readonly readNestedTarget: (
    args: Record<string, unknown>,
    name: string,
    context: ToolContext,
  ) => ComputerTarget;
  readonly foregroundAuthorization: (
    context: ToolContext,
  ) => Promise<ComputerForegroundAuthorization>;
  readonly verifyState: (
    windowId: string,
    predicates: readonly Record<string, unknown>[],
    context: ToolContext,
    recordProgress?: boolean,
  ) => ReturnType<AgentGatewayComputerToolsOptions["manager"]["verifyState"]>;
  readonly dialect: AgentGatewayComputerToolsOptions["manager"]["agentDialect"];
}) {
  const {
    options,
    manager,
    frames,
    elementDigests,
    rememberDigest,
    elementChangeFields,
    deliverScreenshot,
    resolveTarget,
    resolveScrollTarget,
    readTarget,
    readNestedTarget,
    foregroundAuthorization,
    verifyState,
    dialect,
  } = deps;

  const RUN_TARGET_FIELDS = [
    "x",
    "y",
    "screenshot_id",
    "screenshotId",
    "label",
    "role",
    "ref",
    "ref_ordinal",
    "refOrdinal",
    "window_id",
    "windowId",
  ] as const;
  const RUN_STEP_FIELDS: Record<string, readonly string[]> = {
    click: [...RUN_TARGET_FIELDS, "modifiers", "count", "button"],
    move_cursor: RUN_TARGET_FIELDS,
    drag: ["from", "to", "duration_ms"],
    scroll: [...RUN_TARGET_FIELDS, "delta_x", "delta_y", "modifiers"],
    type_text: [
      "text",
      "label",
      "role",
      "ref",
      "ref_ordinal",
      "refOrdinal",
      "window_id",
      "windowId",
    ],
    press_key: [
      "key",
      "window_id",
      "windowId",
      "label",
      "role",
      "ref",
      "ref_ordinal",
      "refOrdinal",
    ],
    set_value: [...RUN_TARGET_FIELDS, "value"],
    perform_action: [...RUN_TARGET_FIELDS, "action"],
    select_text: [
      "label",
      "role",
      "ref",
      "ref_ordinal",
      "refOrdinal",
      "window_id",
      "windowId",
      "start",
      "length",
    ],
    wait: [
      "duration_ms",
      "label",
      "role",
      "ref",
      "ref_ordinal",
      "refOrdinal",
      "window_id",
      "windowId",
      "absent",
    ],
    activate_window: ["window_id", "windowId"],
    launch_app: ["app", "arguments", "wait_for_window", "hidden"],
    write_clipboard: ["text"],
    paste: ["text", "image_path", "file_path", "window_id", "windowId"],
    set_window_frame: ["window_id", "windowId", "x", "y", "width", "height"],
    invoke_menu: ["window_id", "windowId", "bundle_id", "app", "pid", "path"],
    kill_app: ["window_id", "windowId"],
    set_window_minimized: ["window_id", "windowId", "minimized"],
    set_app_visibility: ["pid", "hidden"],
    get_state: ["window_id", "windowId", "bundle_id", "label_contains", "labelContains"],
    verify_state: ["window_id", "windowId", "expect", "require_satisfied"],
  };

  const RUN_CONDITION_FIELDS = ["if_element", "unless_element", "continue_on_error"] as const;

  interface PreparedRunStep {
    readonly type: string;
    readonly step: Record<string, unknown>;
    readonly ifElement: ComputerTarget | undefined;
    readonly unlessElement: ComputerTarget | undefined;
    readonly continueOnError: boolean;
    readonly requireSatisfied: boolean;
    readonly run: () => Promise<unknown>;
  }

  const prepareRunStep = async (
    type: string,
    step: Record<string, unknown>,
    context: ToolContext,
    exactLabel = false,
  ): Promise<() => Promise<unknown>> => {
    const threadId = context.callerThreadId;
    switch (type) {
      case "click": {
        const target = readTarget(step, context);
        const modifiers = readModifiers(step);
        const gesture = readClickGesture(step);
        return () => manager.click(threadId, target, modifiers, gesture);
      }
      case "move_cursor": {
        const target = readTarget(step, context);
        return () => manager.moveCursor(threadId, target);
      }
      case "drag": {
        const from = readNestedTarget(step, "from", context);
        const to = readNestedTarget(step, "to", context);
        const durationMs = readDragDurationMs(step);
        return () => manager.drag(threadId, from, to, durationMs);
      }
      case "scroll": {
        const raw = readScreenshotTarget(step);
        const frame = frames.resolve(threadId, raw.screenshotId);
        const target = resolveScrollTarget(raw, threadId, frame);
        const requestedDelta = readScrollDelta(step);
        const delta = screenshotDeltaToDesktop(frame, requestedDelta.deltaX, requestedDelta.deltaY);
        const limited = {
          deltaX:
            Math.sign(delta.deltaX) * Math.min(Math.abs(delta.deltaX), frame.region.width / 2),
          deltaY:
            Math.sign(delta.deltaY) * Math.min(Math.abs(delta.deltaY), frame.region.height / 2),
        };
        const modifiers = readModifiers(step);
        return async () => {
          const outcome = await manager.scrollCalibrated(
            threadId,
            hasTargetFields(target) ? target : null,
            limited.deltaX,
            limited.deltaY,
            { observe: false, ...(modifiers.length > 0 ? { modifiers } : {}) },
          );
          if (
            outcome.result.scroll &&
            (limited.deltaX !== delta.deltaX || limited.deltaY !== delta.deltaY)
          ) {
            return {
              ...outcome.result,
              scroll: {
                ...outcome.result.scroll,
                requested: delta,
                limitedTo: limited,
              },
            };
          }
          return outcome.result;
        };
      }
      case "type_text": {
        const text = readRequiredText(step);
        const target = readTarget(step, context);
        return () =>
          target.label !== undefined || target.role !== undefined
            ? manager.typeTextAt(threadId, text, target)
            : manager.typeText(threadId, text, target.windowId);
      }
      case "press_key": {
        const { key, chord } = readKeyOrChord(step);
        const target = readTarget(step, context);
        const exact = target.label !== undefined || target.role !== undefined ? target : undefined;
        return () =>
          chord === undefined
            ? manager.pressKey(threadId, key, target.windowId, exact)
            : manager.hotkey(threadId, chord, target.windowId, exact);
      }
      case "set_value": {
        const target = readTarget(step, context);
        const value = readSetValueValue(step);
        return () => manager.setValue(threadId, target, value, { exactLabel });
      }
      case "perform_action": {
        const target = readTarget(step, context);
        const action = readActionName(step);
        return () => manager.performAction(threadId, target, action, { exactLabel });
      }
      case "select_text": {
        const target = resolveTarget(readSelectTextTarget(step), threadId);
        const range = readSelectTextRange(step);
        return () => manager.selectText(threadId, target, range);
      }
      case "wait": {
        const durationMs = readWaitDurationMs(step);
        const absent = readBooleanArg(step, "absent") === true;
        const raw = readScreenshotTarget(step);
        const target =
          raw.ref !== undefined ||
          raw.label !== undefined ||
          raw.role !== undefined ||
          raw.refOrdinal !== undefined
            ? resolveTarget(raw, threadId)
            : undefined;
        if (target !== undefined) {
          if (target.label === undefined || !target.label.trim()) {
            throw new ToolInputError(
              'A "wait" step with an element target requires a nonempty label or a ref.',
            );
          }
          return () =>
            waitForControl(
              () =>
                manager.getState({
                  includeTree: true,
                  ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
                }),
              target,
              durationMs,
              desktopOperationSignal(),
              { absent },
            );
        }
        if (absent) {
          throw new ToolInputError('A "wait" step with "absent" requires an element target.');
        }
        return async () => {
          if (durationMs > 0)
            await waitForComputer(durationMs, undefined, {
              signal: desktopOperationSignal(),
            });
          return { waitedMs: durationMs };
        };
      }
      case "activate_window": {
        const windowId = readWindowIdArg(step);
        if (windowId === undefined) {
          throw new ToolInputError('Step "activate_window" requires "window_id".');
        }
        return async () => {
          const authorization = await foregroundAuthorization(context);
          return withDesktopDeliveryMode("foreground", () =>
            manager.foregroundWithRestore(threadId, windowId, undefined, authorization),
          );
        };
      }
      case "launch_app": {
        const app = readStringArg(step, "app", { required: true })!;
        const appArgs = readStringArrayArg(step, "arguments") ?? [];
        const waitMs = readBooleanArg(step, "wait_for_window") === false ? 0 : 2_000;
        // On macOS a normal launch uses activates=false; hiding the app is independent of foreground delivery and often disables its UI.
        const hidden = readBooleanArg(step, "hidden");
        return async () => {
          if (dialect !== "macos" && hidden === false) {
            const authorization = await foregroundAuthorization(context);
            if (!authorization.userRequestedVisibleUse) {
              throw new CuaActionError(
                "The user's task did not ask for this app to be shown; launching it visibly " +
                  "would take their screen. Keep the launch in the background, or ask " +
                  "the user to confirm they want to watch.",
                "not-dispatched",
                COMPUTER_FOREGROUND_NOT_REQUESTED_CODE,
              );
            }
          }
          return withLaunchGuidance(
            await manager.launchApp(
              threadId,
              app,
              appArgs,
              waitMs,
              hidden !== undefined ? { hidden } : undefined,
            ),
          );
        };
      }
      case "write_clipboard": {
        const text = readClipboardText(step);
        return () => manager.writeClipboard(threadId, text);
      }
      case "paste": {
        const payload = await boundComputerPastePayload(
          readComputerPastePayload(step),
          context,
          desktopOperationSignal(),
          options.resolveWorkspaceRoot,
        );
        const windowId = readWindowIdArg(step);
        return () => manager.paste(threadId, payload, windowId);
      }
      case "set_window_frame": {
        const windowId = readWindowIdArg(step);
        if (!windowId) throw new ToolInputError('Step "set_window_frame" requires "window_id".');
        const frame = {
          x: readDelta(step, "x"),
          y: readDelta(step, "y"),
          width: readDelta(step, "width"),
          height: readDelta(step, "height"),
        };
        if (!Object.values(frame).every(Number.isFinite) || frame.width <= 0 || frame.height <= 0)
          throw new ToolInputError(
            'Step "set_window_frame" needs finite geometry and positive width/height.',
          );
        return () => manager.setWindowFrame(threadId, windowId, frame);
      }
      case "invoke_menu": {
        const target = readMenuTargetArg(step);
        const path = readMenuPathArg(step, 'Step "invoke_menu"');
        return async () =>
          manager.invokeMenu(threadId, target, path, await foregroundAuthorization(context));
      }
      case "kill_app": {
        const windowId = readWindowIdArg(step);
        if (!windowId) throw new ToolInputError('Step "kill_app" requires "window_id".');
        return () => manager.killApp(threadId, windowId);
      }
      case "set_window_minimized": {
        const windowId = readWindowIdArg(step);
        if (!windowId) {
          throw new ToolInputError('Step "set_window_minimized" requires "window_id".');
        }
        const minimized = readBooleanArg(step, "minimized");
        if (minimized === undefined) {
          throw new ToolInputError('Step "set_window_minimized" requires a boolean "minimized".');
        }
        return () => manager.setWindowMinimized(threadId, windowId, minimized);
      }
      case "set_app_visibility": {
        const pid = readNumberArg(step, "pid");
        if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) {
          throw new ToolInputError('Step "set_app_visibility" requires a positive integer "pid".');
        }
        const hidden = readBooleanArg(step, "hidden");
        if (hidden === undefined) {
          throw new ToolInputError('Step "set_app_visibility" requires a boolean "hidden".');
        }
        return () => manager.setAppVisibility(threadId, pid, hidden);
      }
      case "get_state": {
        const explicitWindowId = readWindowIdArg(step);
        const bundleId = readStringArg(step, "bundle_id");
        if (bundleId !== undefined && (dialect !== "macos" || explicitWindowId !== undefined)) {
          throw new ToolInputError("bundle_id selects a macOS window. Omit window_id.");
        }
        const labelContains =
          readVerbatimStringArg(step, "label_contains") ??
          readVerbatimStringArg(step, "labelContains");
        return async () => {
          const windowId =
            bundleId === undefined
              ? explicitWindowId
              : await manager.resolveBundleWindow(bundleId, undefined, true);
          const state = await manager.getState({
            includeTree: true,
            ...(windowId ? { windowId } : {}),
          });
          const elements = state.root
            ? actionableElements(state.root, {
                ...(windowId === undefined ? {} : { windowId }),
                ...(labelContains === undefined ? {} : { labelContains }),
              })
            : undefined;
          const stable =
            elements === undefined
              ? undefined
              : rememberDigest(
                  threadId,
                  digestScopeKey(threadId, windowId, labelContains),
                  elements,
                );
          const wire = stable === undefined ? undefined : hoistElementWindowId(stable.items);
          return {
            ...(windowId !== undefined ? { windowId } : {}),
            elements: wire?.items ?? [],
            ...(windowId !== undefined && labelContains === undefined && state.readOnlyText
              ? { readOnlyText: state.readOnlyText }
              : {}),
            ...(wire?.elementWindowId === undefined
              ? {}
              : { elementWindowId: wire.elementWindowId }),
            ...(state.accessibility !== undefined ? { accessibility: state.accessibility } : {}),
            ...(stable?.sourceIncomplete ? { elementsSourceIncomplete: true } : {}),
            ...(stable !== undefined && !stable.complete
              ? { elementsTruncated: true, elementsOmitted: stable.omitted }
              : {}),
          };
        };
      }
      case "verify_state": {
        const windowId = readWindowIdArg(step);
        if (!windowId) throw new ToolInputError('Step "verify_state" requires "window_id".');
        const raw = step.expect;
        if (
          !Array.isArray(raw) ||
          raw.length === 0 ||
          raw.length > 8 ||
          !raw.every(
            (entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry),
          )
        ) {
          throw new ToolInputError(
            'Step "verify_state" needs "expect" as an array of one to eight predicates.',
          );
        }
        const expect = raw as Record<string, unknown>[];
        return async () => ({ ...(await verifyState(windowId, expect, context, false)), windowId });
      }
      default:
        throw new ToolInputError(`Unknown run step type ${JSON.stringify(type)}.`);
    }
  };

  const readStepElementCondition = (
    step: Record<string, unknown>,
    name: string,
    threadId: string,
  ): ComputerTarget | undefined => {
    const value = readRecordArg(step, name);
    if (value === undefined) return undefined;
    const target = resolveTarget(readScreenshotTarget(value), threadId);
    if (target.label === undefined) {
      throw new ToolInputError(`"${name}" needs a label, or a ref whose element has one.`);
    }
    return target;
  };

  const elementConditionPresent = async (target: ComputerTarget): Promise<boolean> => {
    const state = await manager.getState({
      includeTree: true,
      ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
    });
    if (
      !state.root ||
      state.accessibility?.status === "unavailable" ||
      (target.windowId !== undefined &&
        state.accessibility?.unavailableWindowIds?.includes(target.windowId))
    ) {
      return false;
    }
    try {
      resolveComputerSemanticTarget(state.root, target);
      return true;
    } catch (error) {
      if (!(error instanceof ComputerTargetError)) throw error;
      return error.code === "computer_target_ambiguous";
    }
  };

  const runStepError = (error: unknown): Record<string, unknown> =>
    error instanceof ComputerBackendError && error.inputPause
      ? {
          code: "computer_input_paused",
          ...error.inputPause,
          layer: error instanceof CuaActionError ? error.layer : "server-manager",
          ...(error instanceof CuaActionError ? { effect: error.effect } : {}),
          requery_hint: INPUT_PAUSE_REQUERY_HINT,
          ...(error instanceof CuaActionError
            ? { cause: error.code, diagnostics: error.diagnostics }
            : {}),
          ...(error instanceof CuaActionError && error.waitSeconds !== undefined
            ? { wait_seconds: error.waitSeconds }
            : {}),
        }
      : error instanceof CuaActionError
        ? {
            code: error.code,
            effect: error.effect,
            message: error.message,
            retryAllowed: false,
            ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
            ...(error.layer ? { layer: error.layer } : {}),
          }
        : error instanceof ComputerTargetError
          ? {
              code: error.code,
              message: error.message,
              notFound: error.notFound,
              candidates: error.candidates,
            }
          : error instanceof ComputerLeaseError
            ? {
                code: error.code,
                message: error.message,
                retryable: error.retryable,
              }
            : error instanceof ToolInputError
              ? { code: "invalid_step", message: error.message }
              : {
                  code: "step_failed",
                  message: errorText(error),
                  ...(error instanceof ComputerBackendError && error.retryable
                    ? { retryable: true }
                    : {}),
                };

  const prepareNamedForm = async (args: Record<string, unknown>, entries: unknown[]) => {
    const bundleId = readStringArg(args, "form_bundle_id");
    if (bundleId === undefined) return undefined;
    if (dialect !== "macos" || args.delivery_mode === "foreground") {
      throw new ToolInputError("form_bundle_id requires macOS background control.");
    }
    if (entries.length < 2 || entries.length > 9) {
      throw new ToolInputError("A named form needs one to eight field writes and a final submit.");
    }
    const named = (entry: unknown, type: "set_value" | "click", payload?: "value") => {
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        !("type" in entry) ||
        entry.type !== type ||
        Object.keys(entry).some(
          (key) => key !== "type" && key !== "label" && key !== "role" && key !== payload,
        )
      ) {
        throw new ToolInputError(`A named form expects an exact ${type} step with label and role.`);
      }
      const step: Record<string, unknown> = entry;
      const label = readStringArg(step, "label", { required: true })!;
      const role = readStringArg(step, "role", { required: true })!;
      if (!label.trim() || label.length > COMPUTER_LABEL_MAX_LENGTH) {
        throw new ToolInputError("A named form needs a complete control label.");
      }
      return { label, role, step };
    };
    const fields = entries.slice(0, -1).map((entry) => {
      const { label, role, step } = named(entry, "set_value", "value");
      if (role !== "AXTextField" && role !== "AXTextArea" && role !== "AXComboBox") {
        throw new ToolInputError(
          "Named form fields need an AXTextField, AXTextArea or AXComboBox role.",
        );
      }
      return { label, role, value: readSetValueValue(step) };
    });
    if (
      new Set(fields.map(({ label, role }) => JSON.stringify([role, normalizeLabelSpaces(label)])))
        .size !== fields.length
    ) {
      throw new ToolInputError("Named form field labels must be distinct within each role.");
    }
    const { label, role } = named(entries.at(-1), "click");
    if (role !== "AXButton") throw new ToolInputError("A named form submits through AXButton.");
    const windowId = await manager.resolveBundleWindow(bundleId, undefined, true);
    const submit = { windowId, label, role };
    const assertTargets = async (checkValues: boolean) => {
      const state = await manager.getState({ windowId, includeTree: true });
      if (
        !state.root ||
        state.accessibility?.status === "unavailable" ||
        state.accessibility?.unavailableWindowIds?.includes(windowId)
      ) {
        throw new ToolInputError("The named form could not read the window's controls.");
      }
      for (const field of fields) {
        const { node } = resolveComputerSemanticTarget(
          state.root,
          { ...field, windowId },
          false,
          true,
        );
        if (node.editable === false || (checkValues && node.value !== field.value)) return false;
      }
      resolveComputerSemanticTarget(state.root, submit, false, true);
      return true;
    };
    // Cua reports partial AX coverage even when it sees each control, so resolve exact names in one scope and refuse missing or ambiguous.
    if (!(await assertTargets(false)))
      throw new ToolInputError("A named form field is not writable.");
    return {
      windowId,
      assertValues: () => assertTargets(true),
      steps: [
        ...fields.map((field) => ({ ...field, type: "set_value", window_id: windowId })),
        {
          type: "verify_state",
          window_id: windowId,
          require_satisfied: true,
          expect: fields.map(({ label, role, value }) => ({
            element: { selector: { role, label_contains: label }, value_equals: value },
          })),
        },
        { type: "perform_action", window_id: windowId, label, role, action: "press" },
      ],
    };
  };

  const runComputerBatch = async (
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<unknown> => {
    const threadId = context.callerThreadId;
    const entries = args.steps;
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new ToolInputError('"steps" must be a nonempty array of step objects.');
    }
    if (entries.length > COMPUTER_RUN_MAX_STEPS) {
      throw new ToolInputError(
        `"steps" accepts at most ${COMPUTER_RUN_MAX_STEPS} steps; got ${entries.length}. Split the sequence into multiple computer_run calls.`,
      );
    }
    const form = await prepareNamedForm(args, entries);
    const rawSteps = form?.steps ?? entries;
    const prepared: PreparedRunStep[] = await Promise.all(
      rawSteps.map(async (entry, index) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          throw new ToolInputError(`Step ${index} must be an object with a "type" field.`);
        }
        const step = entry as Record<string, unknown>;
        const type = readStringArg(step, "type");
        const fields = type === undefined ? undefined : RUN_STEP_FIELDS[type];
        if (type === undefined || fields === undefined) {
          throw new ToolInputError(
            `Step ${index}: "type" must be one of ${Object.keys(RUN_STEP_FIELDS).join(", ")}.`,
          );
        }
        const unknown = Object.keys(step).filter(
          (key) =>
            key !== "type" &&
            !fields.includes(key) &&
            !(RUN_CONDITION_FIELDS as readonly string[]).includes(key),
        );
        if (unknown.length > 0) {
          throw new ToolInputError(
            `Step ${index} (${type}): unknown field ${unknown
              .map((key) => JSON.stringify(key))
              .join(", ")}.`,
          );
        }
        const requireSatisfied = readBooleanArg(step, "require_satisfied") === true;
        const continueOnError = readBooleanArg(step, "continue_on_error") === true;
        if (
          requireSatisfied &&
          (step.if_element != null || step.unless_element != null || continueOnError)
        ) {
          throw new ToolInputError(
            `Step ${index}: require_satisfied needs an unconditional verify_state step that stops on error. Omit if_element, unless_element and continue_on_error:true.`,
          );
        }
        const run = await prepareRunStep(type, step, context, form !== undefined);
        return {
          type,
          step,
          ifElement: readStepElementCondition(step, "if_element", threadId),
          unlessElement: readStepElementCondition(step, "unless_element", threadId),
          continueOnError,
          requireSatisfied,
          run:
            form && requireSatisfied
              ? async () => {
                  const result = await run();
                  return verificationSatisfied(result) && !(await form.assertValues())
                    ? {
                        ...(result as Record<string, unknown>),
                        status: "unsatisfied",
                        reason: "exact_value_readback_changed",
                      }
                    : result;
                }
              : run,
        };
      }),
    );

    const steps: Record<string, unknown>[] = [];
    let stopped = false;
    let stoppedReason: "no_usable_window" | undefined;
    let lastWindowId = form?.windowId;
    let menuObservationBundle: string | undefined;
    for (const [index, preparedStep] of prepared.entries()) {
      assertDesktopOperationActive();
      await Effect.runPromise(context.assertCallerTurnActive(), {
        signal: desktopOperationSignal(),
      });
      const skippedReason = await (async (): Promise<string | undefined> => {
        if (
          preparedStep.ifElement !== undefined &&
          !(await elementConditionPresent(preparedStep.ifElement))
        ) {
          return "if_element_absent";
        }
        if (
          preparedStep.unlessElement !== undefined &&
          (await elementConditionPresent(preparedStep.unlessElement))
        ) {
          return "unless_element_present";
        }
        return undefined;
      })();
      if (skippedReason !== undefined) {
        steps.push({
          step: index,
          type: preparedStep.type,
          ok: true,
          skipped: true,
          skippedReason,
        });
        continue;
      }
      const isMacMenu = preparedStep.type === "invoke_menu" && dialect === "macos";
      const stepMenuBundle = isMacMenu ? readStringArg(preparedStep.step, "bundle_id") : undefined;
      try {
        const value = await manager.cursorActivity.during(
          threadId,
          cursorToolActivity(`computer_${preparedStep.type}`),
          preparedStep.run,
        );
        if (
          typeof value === "object" &&
          value !== null &&
          typeof (value as { windowId?: unknown }).windowId === "string"
        ) {
          lastWindowId = (value as { windowId: string }).windowId;
          menuObservationBundle = undefined;
        } else if (isMacMenu) {
          menuObservationBundle = stepMenuBundle;
          if (stepMenuBundle !== undefined) lastWindowId = undefined;
        }
        const verificationFailed = preparedStep.requireSatisfied && !verificationSatisfied(value);
        steps.push({
          step: index,
          type: preparedStep.type,
          ok: !verificationFailed,
          ...(verificationFailed ? { error: { code: "verification_not_satisfied" } } : {}),
          result:
            typeof value === "object" && value !== null
              ? (({ computerId: _omitted, ...rest }) => rest)(value as Record<string, unknown>)
              : value,
        });
        if (verificationFailed) {
          stopped = true;
          break;
        }
        if (
          preparedStep.type === "launch_app" &&
          (value as ComputerLaunchAppResult).windowStatus === "no_usable_window"
        ) {
          stopped = true;
          stoppedReason = "no_usable_window";
          break;
        }
      } catch (error) {
        desktopOperationSignal()?.throwIfAborted();
        await Effect.runPromise(context.assertCallerTurnActive(), {
          signal: desktopOperationSignal(),
        });
        if (
          stepMenuBundle !== undefined &&
          error instanceof CuaActionError &&
          error.effect === "dispatched-unknown"
        ) {
          menuObservationBundle = stepMenuBundle;
          lastWindowId = undefined;
        }
        steps.push({
          step: index,
          type: preparedStep.type,
          ok: false,
          error: runStepError(error),
        });
        if (!preparedStep.continueOnError) {
          stopped = true;
          break;
        }
      }
    }

    const stateFields = await (async (): Promise<Record<string, unknown>> => {
      try {
        assertDesktopOperationActive();
        if (menuObservationBundle !== undefined) {
          lastWindowId = await manager.resolveBundleWindow(menuObservationBundle, undefined, true);
        }
        const state = await manager.getState({
          includeTree: true,
          includeText: false,
          includeScreenshot: false,
          ...(lastWindowId ? { windowId: lastWindowId } : {}),
        });
        assertDesktopOperationActive();
        const { text: _text, root, screenshot: _screenshot, ...rest } = state;
        const elements = root
          ? actionableElements(root, lastWindowId === undefined ? {} : { windowId: lastWindowId })
          : undefined;
        const key = digestScopeKey(threadId, lastWindowId, undefined);
        const before = elementDigests.get(key);
        const stable = elements === undefined ? undefined : rememberDigest(threadId, key, elements);
        const wire = stable === undefined ? undefined : hoistElementWindowId(stable.items);
        return {
          ...(lastWindowId !== undefined && before !== undefined && stable !== undefined
            ? elementChangeFields(before, stable, 40)
            : {}),
          state: {
            ...rest,
            ...(stable !== undefined && wire !== undefined
              ? {
                  elements: wire.items,
                  ...(wire.elementWindowId === undefined
                    ? {}
                    : { elementWindowId: wire.elementWindowId }),
                  ...(stable.sourceIncomplete ? { elementsSourceIncomplete: true } : {}),
                  ...(stable.complete
                    ? {}
                    : {
                        elementsTruncated: true,
                        elementsOmitted: stable.omitted,
                      }),
                }
              : {}),
          },
        };
      } catch (error) {
        desktopOperationSignal()?.throwIfAborted();
        return { stateError: errorText(error) };
      }
    })();

    const skippedCount = steps.filter((entry) => entry.skipped === true).length;
    const payload: Record<string, unknown> = {
      computerId: manager.computerId,
      steps,
      completed: steps.filter((entry) => entry.ok === true && entry.skipped !== true).length,
      ...(skippedCount > 0 ? { skipped: skippedCount } : {}),
      stopped,
      ...(stoppedReason ? { stoppedReason } : {}),
      ...stateFields,
    };
    if (readBooleanArg(args, "include_screenshot") !== true) return payload;
    if (menuObservationBundle !== undefined && lastWindowId === undefined) return payload;
    try {
      const screenshot =
        lastWindowId === undefined
          ? (await manager.captureFocusedWindow(COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION))
              .screenshot
          : await manager.captureScreenshot({
              kind: "window",
              windowId: lastWindowId,
              maxDimension: COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
            });
      return deliverScreenshot(threadId, payload, screenshot, lastWindowId);
    } catch (error) {
      desktopOperationSignal()?.throwIfAborted();
      return { ...payload, screenshotError: errorText(error) };
    }
  };

  const batchStepTypeFor = (toolName: string): string | undefined => {
    const stepType = toolName.replace(/^computer_/, "");
    return Object.hasOwn(RUN_STEP_FIELDS, stepType) ? stepType : undefined;
  };

  return {
    RUN_STEP_FIELDS,
    RUN_CONDITION_FIELDS,
    runComputerBatch,
    batchStepTypeFor,
  };
}
