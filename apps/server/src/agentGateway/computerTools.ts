import { parseCuaActionDiagnostics } from "@qooqi/shared/cuaActionDiagnostics";
import { COMPUTER_CONTROL_CAPABILITY } from "./computerToolPermission.ts";
import { ComputerProgressGuard, type ComputerProgressAction } from "./computerProgressGuard.ts";
import { boundComputerPastePayload, readComputerPastePayload } from "./computerPasteInput.ts";
import { beginComputerTurnCall } from "../computer/computerTurnTiming.ts";
import {
  bindComputerTargetRef,
  computerElementRefIdentity,
  computerRefNeedsScrollCoordinates,
  observedScrollViewport,
} from "../computer/computerElementIdentity.ts";
import { makeComputerSpaceTools } from "./computerSpaceTools.ts";
import { cursorToolActivity } from "../computer/cursorActivity.ts";
import { waitForControl } from "../computer/waitForControl.ts";
import {
  assertDesktopOperationActive,
  desktopOperationSignal,
  withDesktopOperationSignal,
} from "../computer/DesktopOperationQueue.ts";
import { setTimeout as waitForComputer } from "node:timers/promises";
import { Effect } from "effect";

import {
  COMPUTER_DRAG_MAX_DURATION_MS,
  COMPUTER_LABEL_MAX_LENGTH,
  COMPUTER_SELECT_TEXT_RANGE_MAX,
  COMPUTER_TEXT_MAX_LENGTH,
  COMPUTER_WAIT_MAX_MS,
  type ComputerActionResult,
  type ComputerRect,
  type ComputerScreenshot,
  type ComputerTarget,
} from "@qooqi/contracts";

import {
  actionableElements,
  diffActionableElements,
  normalizeLabelSpaces,
  ComputerTargetError,
  type ComputerActionableElementRef,
  type ComputerActionableElements,
} from "../computer/uiTreeTargeting.ts";
import {
  COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
  DEFAULT_COMPUTER_CAPTURE_MAX_DIMENSION,
  ComputerBackendError,
  type ComputerAgentDialect,
  type ComputerCaptureRequest,
} from "../computer/ComputerBackend.ts";
import { computerSetupSignal, type ComputerSetupSignal } from "../computer/computerSetupSignal.ts";
import { ComputerLeaseError, type ComputerActionObservation } from "../computer/ComputerManager.ts";
import {
  computerAuditGatewayRequestId,
  summarizeComputerAuditArgs,
  type ComputerAuditEffect,
  type ComputerAuditEntry,
} from "../computer/computerAuditLog.ts";
import {
  ScreenshotFrameRegistry,
  type ScreenshotFrame,
  screenshotDeltaToDesktop,
  screenshotPointToDesktop,
  screenshotRectToDesktop,
} from "../computer/screenshotFrames.ts";
import { withDesktopDeliveryMode } from "../computer/DesktopOperationQueue.ts";
import { CuaActionError } from "../computer/CuaComputerBackend.ts";
import { ComputerApprovalExpiredError } from "../computer/ComputerApprovalGate.ts";
import { cuaCaptureReuseEnabled } from "../computer/computerCallContext.ts";
import { withModelDesktopObservation } from "../computer/modelDesktopObservation.ts";
import { withComputerTask } from "../computer/computerTaskContext.ts";
import {
  COMPUTER_FOREGROUND_NOT_AUTHORIZED,
  COMPUTER_FOREGROUND_NOT_REQUESTED_CODE,
  type ComputerForegroundAuthorization,
} from "../computer/computerVisibleUse.ts";
import { PROVIDERS_WITHOUT_APPROVAL_GATE } from "./approvalGate.ts";
export { computerToolInstructions } from "./computerGuidance.ts";
import {
  COMPUTER_FORM_BATCH_GUIDANCE,
  COMPUTER_HELP_INDEX,
  COMPUTER_HELP_SECTIONS,
  COMPUTER_HELP_TOPICS,
  MACOS_MENU_TARGETING,
  type ComputerHelpTopic,
} from "./computerGuidance.ts";
import { mcpToolResultError, type McpToolCallResult } from "./protocol.ts";
import {
  ToolInputError,
  errorText,
  readBooleanArg,
  readNumberArg,
  readStringArg,
  readStringArrayArg,
  readVerbatimStringArg,
} from "./toolInput.ts";
import {
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  type ToolContext,
  type ToolEntry,
} from "./toolRuntime.ts";
import { ToolGuidanceCadence } from "./toolGuidanceCadence.ts";

import {
  mcpToolResultJson,
  COMPUTER_CONTROL_FIRST_MUTATION_DISCLOSURE,
  COMPUTER_TOOL_REFRESH_GUIDANCE,
  INPUT_PAUSE_REQUERY_HINT,
  withLaunchGuidance,
  computerToolRequiresApproval,
  COMPUTER_AUDITED_TOOLS,
  computerAuditTarget,
  computerAuditResultWindowId,
  READ_ONLY_RUN_STEP_TYPES,
  verificationSatisfied,
  computerRunProgress,
  computerAuditSuccessEffect,
  computerAuditErrorOutcome,
  type AgentGatewayComputerToolsOptions,
  callNeedsForeground,
  type ObservedActionOutcome,
  SCREENSHOT_FRAME_NOTE,
  SHARED_CLIPBOARD_NOTE,
  POINTER_COORDINATE_HINT,
  SEMANTIC_TARGETING_NOTE,
  WINDOW_FOCUS_NOTE,
  KEYBOARD_TARGET_HINT,
  DELIVERY_HINT,
  COMPUTER_RUN_MAX_STEPS,
  COMPUTER_INSPECTION_TOOL_NAMES,
  isInspectionToolName,
  validateInspectionArguments,
  APP_GUIDANCE,
  keyboardTargetProperty,
  textTargetProperty,
  MODIFIERS_PROPERTY,
  withActionScreenshotSchema,
  SCREENSHOT_ID_PROPERTY,
  targetProperties,
  cuaActionErrorPayload,
  approvalUnavailableResult,
  leaseErrorResult,
  targetErrorResult,
  hasTargetFields,
  readWindowIdArg,
  readMenuTargetArg,
  readMenuPathArg,
  readScreenshotIdArg,
  type ScreenshotTarget,
  readScreenshotTarget,
  readNestedScreenshotTarget,
  readDelta,
  readScrollDelta,
  DEFAULT_DRAG_DURATION_MS,
  readDragDurationMs,
  readRequiredText,
  readSetValueValue,
  readSelectTextRange,
  readSelectTextTarget,
  readClickGesture,
  readKeyOrChord,
  readActionName,
  readClipboardText,
  readCaptureRequest,
  readModifiers,
  readWaitDurationMs,
  isToolResult,
  resultAvailability,
  toolResultPayload,
  withSetupNote,
  withSetupNoteOnResult,
  withDisclosureOnResult,
  uniformElementWindowId,
  stripElementWindowId,
  hoistElementWindowId,
  withGuidanceOnResult,
  digestScopeKey,
  progressScope,
  repeatedActionKey,
  discoveryOnly,
  formatComputerToolIndexLine,
} from "./computerToolHelpers.ts";
import { createComputerBatchRunner } from "./computerToolBatchRunner.ts";

export {
  COMPUTER_CONTROL_FIRST_MUTATION_DISCLOSURE,
  COMPUTER_APPROVAL_REQUIRED_TOOLS,
  computerToolRequiresApproval,
  computerAuditErrorOutcome,
  type AgentGatewayComputerToolsOptions,
  type ForegroundConsentOutcome,
  computerApprovalRequiredError,
  cuaActionErrorPayload,
  COMPUTER_CONTROL_CAPABILITY,
  PROVIDERS_WITHOUT_APPROVAL_GATE,
} from "./computerToolHelpers.ts";

export function makeAgentGatewayComputerTools(
  options: AgentGatewayComputerToolsOptions,
): ReadonlyArray<ToolEntry> {
  const { manager, onSetupRequired } = options;
  const frames = new ScreenshotFrameRegistry();
  const deliveredWindowFrames = new WeakMap<ComputerRect, ScreenshotFrame>();

  const unchangedScrolls = new Map<string, { windowId: string | undefined; count: number }>();

  const disclosedFirstMutations = new Set<string>();

  const elementDigests = new Map<string, ComputerActionableElements>();

  interface ElementRefTable {
    next: number;
    generation: string | undefined;
    readonly byKey: Map<string, number>;
    readonly entries: Map<number, ComputerActionableElementRef>;
  }
  const elementRefTables = new Map<string, ElementRefTable>();
  const MAX_ELEMENT_REFS = 512;
  const MAX_ELEMENT_REF_THREADS = 256;
  // An evicted thread may still name its old refs, so its next table must not reuse those numbers for other elements.
  let firstUnusedElementRef = 0;
  const touchElementRefTable = (threadId: string, table: ElementRefTable) => {
    elementRefTables.delete(threadId);
    elementRefTables.set(threadId, table);
  };

  const syncElementRefs = (
    threadId: string,
    elements: ComputerActionableElements,
  ): ComputerActionableElements => {
    const table = elementRefTables.get(threadId) ?? {
      next: firstUnusedElementRef,
      generation: undefined,
      byKey: new Map(),
      entries: new Map(),
    };
    touchElementRefTable(threadId, table);
    for (const [evictedThreadId, evicted] of elementRefTables) {
      if (elementRefTables.size <= MAX_ELEMENT_REF_THREADS) break;
      firstUnusedElementRef = Math.max(firstUnusedElementRef, evicted.next);
      elementRefTables.delete(evictedThreadId);
    }
    if (table.entries.size + elements.items.length > MAX_ELEMENT_REFS) {
      table.byKey.clear();
      table.entries.clear();
    }
    const items = elements.items.map((item, index) => {
      const id = elements.refIndex[index]!;
      const nativeIdentity = computerElementRefIdentity(id);
      if (nativeIdentity) table.generation = nativeIdentity.generation;
      const key = JSON.stringify([
        id.windowId,
        id.role,
        id.label,
        nativeIdentity === undefined
          ? ["ordinal", id.ordinal]
          : ["native", nativeIdentity.generation, nativeIdentity.token],
      ]);
      let ref = table.byKey.get(key);
      if (ref === undefined) {
        ref = table.next++;
        table.byKey.set(key, ref);
        table.entries.set(ref, id);
      }
      return { ...item, ref };
    });
    return { ...elements, items };
  };

  /** Digests are never purged on thread end, so cap them; eviction only loses diff granularity. */
  const rememberDigest = (
    threadId: string,
    key: string,
    elements: ComputerActionableElements,
  ): ComputerActionableElements => {
    const stable = syncElementRefs(threadId, elements);
    elementDigests.delete(key);
    elementDigests.set(key, stable);
    while (elementDigests.size > 64) elementDigests.delete(elementDigests.keys().next().value!);
    return stable;
  };

  const appHintsSeen = new Set<string>();
  const guidanceCadence = new ToolGuidanceCadence(10, 256);

  const elementChangeFields = (
    before: ComputerActionableElements | undefined,
    stable: ComputerActionableElements,
    limit = Infinity,
  ) => {
    const changes = diffActionableElements(before?.items ?? [], stable.items);
    let remaining = limit;
    const take = <T>(items: readonly T[]): readonly T[] => {
      const selected = items.slice(0, remaining);
      remaining -= selected.length;
      return selected;
    };
    const added = take(changes.added);
    const removed = take(changes.removed).map(({ ref: _ref, ...entry }) => entry);
    const changed = take(changes.changed);
    const omitted =
      changes.added.length +
      changes.removed.length +
      changes.changed.length -
      added.length -
      removed.length -
      changed.length;
    const elementWindowId = uniformElementWindowId([
      ...changes.added,
      ...changes.changed,
      ...changes.removed,
    ]);
    return {
      elementChanges: {
        added: elementWindowId === undefined ? added : stripElementWindowId(added),
        removed: elementWindowId === undefined ? removed : stripElementWindowId(removed),
        changed: elementWindowId === undefined ? changed : stripElementWindowId(changed),
      },
      ...(omitted > 0 ? { elementChangesOmitted: omitted } : {}),
      ...(elementWindowId === undefined ? {} : { elementWindowId }),
      ...((before !== undefined && !before.complete) || !stable.complete
        ? { elementChangesIncomplete: true }
        : {}),
    };
  };

  const withActionElementChanges = async (
    result: ComputerActionResult,
    context: ToolContext,
  ): Promise<ComputerActionResult> => {
    const windowId = result.windowId;
    if (windowId === undefined) return result;
    const key = digestScopeKey(context.callerThreadId, windowId, undefined);
    const before = elementDigests.get(key);
    if (before === undefined) return result;
    try {
      assertDesktopOperationActive();
      const { root } = await manager.getState({
        windowId,
        includeTree: true,
        includeText: false,
        includeScreenshot: false,
      });
      assertDesktopOperationActive();
      if (root === undefined) return result;
      const stable = rememberDigest(
        context.callerThreadId,
        key,
        actionableElements(root, { windowId }),
      );
      return { ...result, ...elementChangeFields(before, stable, 40) };
    } catch {
      assertDesktopOperationActive();
      return result;
    }
  };

  const deliverScreenshot = (
    threadId: string,
    payload: Record<string, unknown>,
    screenshot: ComputerScreenshot,
    windowId?: string,
  ): McpToolCallResult => {
    assertDesktopOperationActive();
    if (windowId && screenshot.windowId && windowId !== screenshot.windowId) {
      throw new ToolInputError("Screenshot identity differs from the requested window.");
    }
    windowId ??= screenshot.windowId;
    if (cuaCaptureReuseEnabled()) {
      const reused = frames.matchLatest(threadId, screenshot, windowId);
      if (reused) {
        if (screenshot.region) deliveredWindowFrames.set(screenshot.region, reused);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...payload,
                screenshotUnchanged: true,
                screenshotId: reused.id,
                screenshot: {
                  screenshotId: reused.id,
                  windowId: reused.windowId,
                  region: reused.region,
                  width: reused.width,
                  height: reused.height,
                  scale: reused.scale,
                },
                note: "The screen is byte-for-byte what your previous screenshot showed, with the same coordinates. Continue using this screenshotId. This does not prove nothing changed; wait and look again before repeating an action.",
              }),
            },
          ],
        };
      }
    }
    const { bytesBase64, ...metadata } = screenshot;
    const frame = frames.record(threadId, screenshot, windowId);
    if (frame && screenshot.region) deliveredWindowFrames.set(screenshot.region, frame);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...payload,
            screenshot: {
              ...(frame ? { screenshotId: frame.id } : {}),
              ...(windowId !== undefined ? { windowId } : {}),
              ...metadata,
            },
          }),
        },
        { type: "image", data: bytesBase64, mimeType: "image/png" },
      ],
    };
  };

  const capturedScreenshotResult = (
    threadId: string,
    request: ComputerCaptureRequest,
    screenshot: ComputerScreenshot,
  ): McpToolCallResult =>
    deliverScreenshot(
      threadId,
      { computerId: manager.computerId },
      screenshot,
      request.kind === "window" ? request.windowId : undefined,
    );

  const resolveTarget = (target: ScreenshotTarget, threadId: string): ComputerTarget => {
    const { screenshotId, ...rest } = target;
    if (typeof target.ref === "number") {
      if (target.x !== undefined || target.y !== undefined) {
        throw new ToolInputError(
          "A ref target takes no x/y; it names an element from the elements listing.",
        );
      }
      const table = elementRefTables.get(threadId);
      if (table !== undefined) touchElementRefTable(threadId, table);
      const entry = table?.entries.get(target.ref);
      if (entry === undefined) {
        throw new ToolInputError(
          table === undefined
            ? "No elements listing exists yet in this thread; ref targets need a computer_get_state first."
            : `ref ${target.ref} does not match any element this thread has observed. Observe again with computer_get_state.`,
        );
      }
      const identity = computerElementRefIdentity(entry);
      if (identity && identity.generation !== table?.generation)
        throw new ToolInputError(
          "This ref belongs to an earlier driver process. Observe the window again before acting.",
        );
      // Long labels reach the model truncated at the ellipsis, so a claim
      // only has to match what the listing actually showed.
      const claim = normalizeLabelSpaces(target.label ?? "").replace(/…$/, "");
      if (target.label !== undefined && !normalizeLabelSpaces(entry.label).startsWith(claim)) {
        throw new ToolInputError(
          `ref ${target.ref} is the ${entry.role} ${JSON.stringify(entry.label)}, not ${JSON.stringify(target.label)}. Observe again with computer_get_state.`,
        );
      }
      if (target.role !== undefined && target.role !== entry.role) {
        throw new ToolInputError(
          `ref ${target.ref} is a ${entry.role}, not ${JSON.stringify(target.role)}. Observe again with computer_get_state.`,
        );
      }
      if (
        target.windowId !== undefined &&
        entry.windowId !== null &&
        target.windowId !== entry.windowId
      ) {
        throw new ToolInputError(
          `ref ${target.ref} is in window ${JSON.stringify(entry.windowId)}, not ${JSON.stringify(target.windowId)}. Observe again with computer_get_state.`,
        );
      }
      if (target.refOrdinal !== undefined && target.refOrdinal !== entry.ordinal) {
        throw new ToolInputError(
          `ref ${target.ref} is duplicate ${entry.ordinal + 1} of its label, not ${target.refOrdinal + 1}. Observe again with computer_get_state.`,
        );
      }
      return bindComputerTargetRef(
        {
          label: entry.label,
          role: entry.role,
          ...(entry.windowId !== null ? { windowId: entry.windowId } : {}),
          refOrdinal: entry.ordinal,
        },
        entry,
      );
    }
    if (typeof target.x !== "number" || typeof target.y !== "number") return rest;
    const frame = frames.resolve(threadId, screenshotId);
    if (frame.windowId && rest.windowId && frame.windowId !== rest.windowId)
      throw new ToolInputError("Screenshot and action name different windows.");
    const resolved = {
      ...rest,
      ...screenshotPointToDesktop(frame, target.x, target.y),
      ...(frame.windowId ? { windowId: frame.windowId, observedWindowBounds: frame.region } : {}),
    };
    return resolved;
  };

  const resolveScrollTarget = (
    raw: ScreenshotTarget,
    threadId: string,
    frame: ScreenshotFrame,
  ): ComputerTarget => {
    const resolved = resolveTarget(raw, threadId);
    const viewport = observedScrollViewport(resolved);
    if (
      viewport &&
      (frame.windowId !== resolved.windowId || deliveredWindowFrames.get(viewport.bounds) !== frame)
    )
      throw new ToolInputError(
        "Use the screenshot and element ref from the same window observation to scroll this text area.",
      );
    return !hasTargetFields(resolved) && frame.windowId !== undefined
      ? { ...resolved, windowId: frame.windowId }
      : resolved;
  };

  const readTarget = (args: Record<string, unknown>, context: ToolContext): ComputerTarget =>
    resolveTarget(readScreenshotTarget(args), context.callerThreadId);

  const readNestedTarget = (
    args: Record<string, unknown>,
    name: string,
    context: ToolContext,
  ): ComputerTarget =>
    resolveTarget(readNestedScreenshotTarget(args, name), context.callerThreadId);

  const foregroundAuthorization = async (
    context: ToolContext,
  ): Promise<ComputerForegroundAuthorization> => {
    const resolve = options.resolveForegroundAuthorization;
    if (resolve === undefined) return COMPUTER_FOREGROUND_NOT_AUTHORIZED;
    try {
      return await resolve(context);
    } catch {
      return COMPUTER_FOREGROUND_NOT_AUTHORIZED;
    }
  };

  const withSetupCard = (
    name: string,
    context: ToolContext,
    signal: ComputerSetupSignal | undefined,
    result: McpToolCallResult,
  ): Effect.Effect<McpToolCallResult> => {
    if (onSetupRequired === undefined || signal === undefined) return Effect.succeed(result);
    return onSetupRequired({
      toolName: name,
      missing: signal.missing,
      ...(signal.buildSignature === undefined ? {} : { buildSignature: signal.buildSignature }),
      ...(signal.bundleId === undefined ? {} : { bundleId: signal.bundleId }),
      context,
    }).pipe(Effect.as(result));
  };

  const progressGuard = new ComputerProgressGuard();

  const isMutatingToolCall = (toolName: string, args: Record<string, unknown>): boolean => {
    if (!computerToolRequiresApproval(toolName) || toolName === "computer_read_clipboard")
      return false;
    return !(
      toolName === "computer_run" &&
      Array.isArray(args.steps) &&
      args.steps.length > 0 &&
      args.steps.every(
        (step: unknown) =>
          typeof step === "object" &&
          step !== null &&
          READ_ONLY_RUN_STEP_TYPES.has((step as { type?: string }).type ?? ""),
      )
    );
  };

  const verifyState = async (
    windowId: string,
    predicates: readonly Record<string, unknown>[],
    context: ToolContext,
    recordProgress = true,
  ) => {
    const result = await manager.verifyState(windowId, predicates);
    assertDesktopOperationActive();
    const scope = progressScope(context);
    if (recordProgress && scope && verificationSatisfied(result)) {
      progressGuard.recordVerifiedProgress(scope, windowId);
    }
    return result;
  };

  const handle =
    (
      name: string,
      run: (args: Record<string, unknown>, context: ToolContext) => Promise<unknown>,
    ) =>
    (args: Record<string, unknown>, context: ToolContext) => {
      const guidance = guidanceCadence.shouldRefresh(context.callerThreadId)
        ? COMPUTER_TOOL_REFRESH_GUIDANCE
        : undefined;
      let drivenApps: ReadonlySet<string> = new Set();
      let resultWindowId: string | undefined;
      const audit = (outcome: {
        readonly effect: ComputerAuditEffect;
        readonly code?: string;
        readonly diagnostics?: ComputerAuditEntry["diagnostics"];
        readonly layer?: ComputerAuditEntry["layer"];
      }): void => {
        if (!COMPUTER_AUDITED_TOOLS.has(name)) return;
        const target = computerAuditTarget(args, drivenApps, resultWindowId);
        manager.recordComputerAudit({
          tool: name,
          ...computerAuditGatewayRequestId(context.jsonRpcRequestId),
          threadId: context.callerThreadId,
          ...(context.callerTurnId ? { turnId: context.callerTurnId } : {}),
          args: summarizeComputerAuditArgs(args),
          ...(target !== undefined ? { target } : {}),
          effect: outcome.effect,
          ...(outcome.code !== undefined ? { code: outcome.code } : {}),
          ...(outcome.diagnostics ? { diagnostics: outcome.diagnostics } : {}),
          ...(outcome.layer ? { layer: outcome.layer } : {}),
        });
      };
      const mutating = isMutatingToolCall(name, args);
      const actionKey = mutating ? repeatedActionKey(name, args) : "";
      let progressAction: ComputerProgressAction | undefined;
      return Effect.tryPromise({
        try: async (abortSignal) => {
          if (name === "computer_invoke_menu" && args.delivery_mode === "background") {
            throw new ToolInputError(
              "computer_invoke_menu requires foreground delivery and explicit visible-use authorization; it cannot preserve background focus.",
            );
          }
          const scope = progressScope(context);
          if (mutating && scope) {
            const requestedWindow = args.window_id ?? args.windowId;
            const refWindow =
              typeof args.ref === "number"
                ? elementRefTables.get(context.callerThreadId)?.entries.get(args.ref)?.windowId
                : undefined;
            const appTarget = args.bundle_id ?? args.form_bundle_id ?? args.app;
            progressAction = {
              scope,
              targetKey:
                typeof requestedWindow === "string"
                  ? requestedWindow
                  : (refWindow ?? (typeof appTarget === "string" ? appTarget : "selected-window")),
              actionKey,
            };
            const blocked = progressGuard.check(progressAction);
            if (blocked) {
              audit({ effect: "refused", code: blocked.code });
              return {
                result: { ...mcpToolResultJson({ error: blocked }), isError: true },
                signal: undefined,
              };
            }
          }
          if (
            computerToolRequiresApproval(name) &&
            (options.authorizeAction !== undefined ||
              PROVIDERS_WITHOUT_APPROVAL_GATE.has(context.callerProvider) ||
              args.delivery_mode === "foreground" ||
              name === "computer_activate_window" ||
              name === "computer_invoke_menu")
          ) {
            if (!options.authorizeAction) {
              audit({ effect: "refused", code: "approval_unavailable" });
              return {
                result: approvalUnavailableResult(name),
                signal: undefined,
              };
            }
            if (
              !(await options.authorizeAction(
                name,
                name === "computer_activate_window" || name === "computer_invoke_menu"
                  ? { ...args, delivery_mode: "foreground" }
                  : args,
                context,
                abortSignal,
              ))
            ) {
              audit({ effect: "refused", code: "approval_denied" });
              return {
                result: mcpToolResultError(
                  "Computer action was denied or cancelled; no input was sent.",
                ),
                signal: undefined,
              };
            }
          }
          const foregroundConsent =
            options.requestForegroundConsent !== undefined &&
            callNeedsForeground(name, args, manager.agentDialect) &&
            !(await foregroundAuthorization(context)).userRequestedVisibleUse
              ? await options.requestForegroundConsent(name, args, context, abortSignal)
              : ("authorized" as const);
          if (foregroundConsent !== "authorized") {
            audit({ effect: "refused", code: COMPUTER_FOREGROUND_NOT_REQUESTED_CODE });
            return {
              result: {
                ...mcpToolResultJson({
                  error: COMPUTER_FOREGROUND_NOT_REQUESTED_CODE,
                  message:
                    foregroundConsent === "cancelled"
                      ? "The approval prompt for showing windows on screen closed " +
                        "before the user answered, so no window was raised and no input " +
                        "was sent. Nothing was declined: you may show a fresh prompt once " +
                        "more if this step still needs the foreground, otherwise continue " +
                        "with background input or report what cannot be done without it."
                      : "Showing windows on screen was declined or cancelled for " +
                        "this task, so no window was raised and no input was sent. Do not ask again " +
                        "in this turn: continue with background input, or report what cannot be " +
                        "done without the foreground.",
                }),
                isError: true,
              },
              signal: undefined,
            };
          }
          if (name !== "computer_scroll") unchangedScrolls.delete(context.callerThreadId);
          manager.setThreadLabel(context.callerThreadId, context.callerThreadLabel);
          const invoke = () =>
            withComputerTask(
              {
                threadId: context.callerThreadId,
                ...(context.callerTurnId ? { turnId: context.callerTurnId } : {}),
                ...(context.callerThreadLabel ? { label: context.callerThreadLabel } : {}),
              },
              () =>
                name === "computer_get_state" ||
                name === "computer_screenshot" ||
                name === "computer_wait" ||
                name === "computer_run"
                  ? withModelDesktopObservation(() => run(args, context))
                  : run(args, context),
            );
          const finishTurnTiming =
            name !== "computer_run" &&
            (mutating ||
              [
                "computer_get_state",
                "computer_screenshot",
                "computer_get_accessibility_tree",
                "computer_wait",
              ].includes(name))
              ? beginComputerTurnCall(
                  context.callerThreadId,
                  context.callerTurnId ?? undefined,
                  mutating ? "write" : "observation",
                )
              : undefined;
          const value =
            name === "computer_wait"
              ? await (async () => {
                  await Effect.runPromise(context.assertCallerTurnActive(), {
                    signal: abortSignal,
                  });
                  const value = await withDesktopOperationSignal(abortSignal, () =>
                    manager.cursorActivity.during(
                      context.callerThreadId,
                      cursorToolActivity(name),
                      invoke,
                    ),
                  );
                  await Effect.runPromise(context.assertCallerTurnActive(), {
                    signal: abortSignal,
                  });
                  return value;
                })()
              : await manager.withAgentActivity(
                  context.callerThreadId,
                  async () => {
                    await Effect.runPromise(context.assertCallerTurnActive(), {
                      signal: abortSignal,
                    });
                    abortSignal.throwIfAborted();
                    const foreground =
                      args.delivery_mode === "foreground" ||
                      name === "computer_activate_window" ||
                      name === "computer_invoke_menu";
                    const restoresOwnForeground =
                      name === "computer_activate_window" || name === "computer_invoke_menu";
                    const authorization =
                      foreground && !restoresOwnForeground
                        ? await foregroundAuthorization(context)
                        : undefined;
                    return withDesktopDeliveryMode(foreground ? "foreground" : "background", () =>
                      foreground && !restoresOwnForeground
                        ? manager.withForegroundRestore(
                            context.callerThreadId,
                            () =>
                              manager.cursorActivity.during(
                                context.callerThreadId,
                                cursorToolActivity(name),
                                invoke,
                              ),
                            authorization,
                          )
                        : manager.cursorActivity.during(
                            context.callerThreadId,
                            cursorToolActivity(name),
                            invoke,
                          ),
                    );
                  },
                  abortSignal,
                  context.callerTurnId ?? undefined,
                  name === "computer_type_text" &&
                    args.delivery_mode !== "foreground" &&
                    manager.supportsFocusNeutralSemanticText &&
                    readWindowIdArg(args) !== undefined
                    ? readWindowIdArg(args)
                    : undefined,
                );
          resultWindowId = computerAuditResultWindowId(value);
          const successEffect = computerAuditSuccessEffect(name, value);
          finishTurnTiming?.(
            successEffect !== "not-dispatched" &&
              successEffect !== "refused" &&
              successEffect !== "error" &&
              resultAvailability(value)?.kind !== "permission-required",
          );
          const payload = isToolResult(value) ? toolResultPayload(value) : value;
          const batchProgress = name === "computer_run" ? computerRunProgress(payload) : undefined;
          if (scope && batchProgress) {
            for (const windowId of batchProgress.verifiedWindowIds) {
              progressGuard.recordVerifiedProgress(scope, windowId);
            }
          }
          const measured = payload as
            | { scroll?: { traveledY?: unknown }; observationEvidence?: unknown }
            | undefined;
          audit({
            effect: successEffect,
            diagnostics: parseCuaActionDiagnostics({
              diagnostics: {
                scroll_delta_y: measured?.scroll?.traveledY,
                observation: measured?.observationEvidence,
              },
            }),
          });
          if (progressAction && batchProgress?.hasMutations !== false) {
            const batch = payload as { steps?: Array<{ error?: { code?: unknown } }> } | undefined;
            const refusalCode =
              name === "computer_run" &&
              successEffect === "not-dispatched" &&
              Array.isArray(batch?.steps)
                ? batch.steps.find((step) => typeof step.error?.code === "string")?.error?.code
                : undefined;
            const measuredScrollProgress =
              name === "computer_scroll" &&
              successEffect === "dispatched-unknown" &&
              typeof measured?.scroll?.traveledY === "number" &&
              Number.isFinite(measured.scroll.traveledY) &&
              measured.scroll.traveledY !== 0;
            const inlineVerifiedProgress =
              batchProgress?.resolvedTargetKey !== undefined &&
              batchProgress.verifiedWindowIds.includes(batchProgress.resolvedTargetKey);
            const resolvedTargetKey = batchProgress?.resolvedTargetKey ?? resultWindowId;
            progressGuard.record(progressAction, {
              effect: measuredScrollProgress || inlineVerifiedProgress ? "verified" : successEffect,
              ...(resolvedTargetKey === undefined ? {} : { resolvedTargetKey }),
              ...(typeof refusalCode === "string" ? { code: refusalCode } : {}),
            });
          }
          const signal = computerSetupSignal({
            availability: resultAvailability(value),
            missing: await manager.missingPermissions(),
            buildSignature: manager.buildSignature(),
          });
          let result: McpToolCallResult = isToolResult(value)
            ? withSetupNoteOnResult(value, signal)
            : mcpToolResultJson(withSetupNote(value, signal));
          if (computerToolRequiresApproval(name)) {
            const disclosureKey = `${context.callerThreadId}:${context.callerTurnId ?? "no-turn"}`;
            if (!disclosedFirstMutations.has(disclosureKey)) {
              disclosedFirstMutations.add(disclosureKey);
              if (disclosedFirstMutations.size > 256) {
                disclosedFirstMutations.delete(disclosedFirstMutations.values().next().value!);
              }
              result = withDisclosureOnResult(result, COMPUTER_CONTROL_FIRST_MUTATION_DISCLOSURE);
            }
          }
          return {
            result,
            signal,
          };
        },
        catch: (error) => error,
      }).pipe(
        Effect.flatMap(({ result, signal }) => withSetupCard(name, context, signal, result)),
        Effect.catch((error) => {
          const outcome = computerAuditErrorOutcome(error);
          if (!(error instanceof ComputerBackendError && error.controlRevoked)) {
            audit(outcome);
          }
          if (
            progressAction &&
            !(
              error instanceof ComputerBackendError &&
              (error.setupRequired || error.controlRevoked)
            )
          )
            progressGuard.record(progressAction, outcome);
          const failure =
            error instanceof ComputerBackendError && error.inputPause
              ? {
                  ...mcpToolResultJson({
                    error: {
                      code: "computer_input_paused",
                      ...error.inputPause,
                      layer: error instanceof CuaActionError ? error.layer : "server-manager",
                      retryable: false,
                      ...(error instanceof CuaActionError
                        ? { cause: error.code, diagnostics: error.diagnostics }
                        : {}),
                      requery_hint: INPUT_PAUSE_REQUERY_HINT,
                      ...(error instanceof CuaActionError && error.waitSeconds !== undefined
                        ? { wait_seconds: error.waitSeconds }
                        : {}),
                    },
                    ...(error instanceof CuaActionError
                      ? { effect: error.effect, retryAllowed: false }
                      : {}),
                  }),
                  isError: true,
                }
              : error instanceof ComputerApprovalExpiredError
                ? {
                    ...mcpToolResultJson({
                      error: {
                        code: error.code,
                        effect: error.effect,
                        retryable: error.retryable,
                        message: error.message,
                      },
                    }),
                    isError: true,
                  }
                : error instanceof CuaActionError
                  ? {
                      ...mcpToolResultJson(cuaActionErrorPayload(error)),
                      isError: true,
                    }
                  : error instanceof ComputerTargetError
                    ? targetErrorResult(error)
                    : error instanceof ComputerLeaseError
                      ? leaseErrorResult(error)
                      : mcpToolResultError(errorText(error));
          return Effect.promise(() => manager.missingPermissions()).pipe(
            Effect.flatMap((missing) => {
              const signal = computerSetupSignal({
                error,
                missing,
                buildSignature: manager.buildSignature(),
              });
              return withSetupCard(name, context, signal, withSetupNoteOnResult(failure, signal));
            }),
          );
        }),
        Effect.map((result) =>
          withGuidanceOnResult(result, guidance, name === "computer_type_text"),
        ),
      );
    };

  const actionEntry = (
    name: string,
    title: string,
    description: string,
    inputSchema: Record<string, unknown>,
    run: (args: Record<string, unknown>, context: ToolContext) => Promise<unknown>,
    annotations: Record<string, unknown> = WRITE_TOOL_ANNOTATIONS,
  ): ToolEntry => {
    const deliveryMode =
      name === "computer_invoke_menu"
        ? {
            enum: ["foreground"],
            description:
              "This menu route is always foreground and requires the user's explicit visible-use request.",
          }
        : name === "computer_launch_app" && manager.agentDialect === "macos"
          ? {
              enum: ["background"],
              description: "macOS launches without requesting activation.",
            }
          : {
              enum: ["background", "foreground"],
              description:
                "Default background. Foreground needs the user's request to see the screen or their visible-use approval. Never replay uncertain input.",
            };
    return {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name,
        description,
        inputSchema: {
          ...inputSchema,
          properties: {
            ...(inputSchema.properties as Record<string, unknown>),
            delivery_mode: { type: "string", ...deliveryMode },
          },
        },
        annotations: { title, ...annotations },
      },
      handler: handle(name, run),
    };
  };

  const withObservation = (
    context: ToolContext,
    result: Record<string, unknown>,
    capture: ComputerActionObservation | undefined,
  ): unknown => {
    if (!capture) return result;
    if ("targetWindowClosed" in capture) {
      return {
        ...result,
        targetWindowClosed: true,
        observationEvidence: "target-window-closed",
        note: "The window this action targeted no longer exists — the action likely closed it, so no post-action screenshot was taken. Use computer_list_windows or computer_get_state to see the desktop now.",
      };
    }
    const reused = frames.matchLatest(context.callerThreadId, capture.screenshot, capture.windowId);
    if (reused) {
      return {
        ...result,
        observationEvidence: "frame-unchanged",
        screenshotUnchanged: true,
        screenshotId: reused.id,
        screenshot: {
          screenshotId: reused.id,
          windowId: reused.windowId,
          region: reused.region,
          width: reused.width,
          height: reused.height,
          scale: reused.scale,
        },
        note: "The screen is byte-for-byte what your previous screenshot showed, with the same coordinates. Continue using this screenshotId. This does not prove the action missed; wait and look again before repeating an action.",
      };
    }
    return deliverScreenshot(
      context.callerThreadId,
      { ...result, observationEvidence: "fresh-frame" },
      capture.screenshot,
      capture.windowId,
    );
  };

  const observeAfterAction = async (
    args: Record<string, unknown>,
    result: ComputerActionResult,
    context: ToolContext,
  ): Promise<unknown> => {
    if (readBooleanArg(args, "include_screenshot") === false) return result;
    const label = readVerbatimStringArg(args, "wait_for_label");
    const windowId = result.windowId;
    const readiness =
      label === undefined
        ? undefined
        : windowId === undefined
          ? { status: "unavailable", waitedMs: 0 }
          : await waitForControl(
              () => manager.getState({ includeTree: true, windowId }),
              { label, windowId },
              2_000,
              desktopOperationSignal(),
            ).catch((error: unknown) => {
              assertDesktopOperationActive();
              return { status: "unavailable", note: errorText(error) };
            });
    return withObservation(
      context,
      readiness === undefined ? result : { ...result, readiness },
      await manager.captureActionScreenshot(
        result.windowId,
        result.clampedTo ?? result.point,
        context.callerThreadId,
        readiness === undefined,
        (capture) =>
          !["computer_type_text", "computer_set_value", "computer_select_text"].includes(
            result.action,
          ) &&
          frames.matchLatest(context.callerThreadId, capture.screenshot, capture.windowId) !==
            undefined,
      ),
    );
  };

  const observedActionEntry = (
    name: string,
    title: string,
    description: string,
    inputSchema: Record<string, unknown>,
    run: (args: Record<string, unknown>, context: ToolContext) => Promise<ObservedActionOutcome>,
    annotations: Record<string, unknown> = WRITE_TOOL_ANNOTATIONS,
  ): ToolEntry =>
    actionEntry(
      name,
      title,
      description,
      withActionScreenshotSchema(
        inputSchema,
        name === "computer_type_text" && dialect === "macos"
          ? "Capture after typing. Confirmed background field edits omit it by default."
          : undefined,
      ),
      async (args, context) => {
        if (args.wait_for_label !== undefined) {
          if (!readStringArg(args, "wait_for_label")?.trim())
            throw new Error("wait_for_label must be a nonempty label.");
          if (readBooleanArg(args, "include_screenshot") === false)
            throw new Error("wait_for_label requires the action screenshot.");
        }
        const outcome = await run(args, context);
        const result = "result" in outcome ? outcome.result : outcome;
        const observed = [
          "computer_click",
          "computer_press_key",
          "computer_type_text",
          "computer_paste",
          "computer_set_value",
          "computer_perform_action",
        ].includes(name)
          ? await withActionElementChanges(result, context)
          : result;
        const confirmedFieldEdit =
          name === "computer_type_text" &&
          dialect === "macos" &&
          args.delivery_mode !== "foreground" &&
          (typeof args.label === "string" || typeof args.ref === "number") &&
          result.delivery?.path === "cua-accessibility-background" &&
          result.delivery.verified === "confirmed" &&
          result.delivery.effect === "verified";
        const receipt = confirmedFieldEdit
          ? {
              ...observed,
              toolGuidance:
                "The macOS driver read back the requested text in the exact writable field. This verifies the edit. For a typing-only task, report it complete without another state read or screenshot.",
            }
          : observed;
        if (
          confirmedFieldEdit &&
          args.include_screenshot === undefined &&
          args.wait_for_label === undefined
        ) {
          return receipt;
        }
        return "result" in outcome && args.wait_for_label === undefined
          ? withObservation(context, receipt, outcome.observation)
          : observeAfterAction(args, receipt, context);
      },
      annotations,
    );

  const dialect = manager.agentDialect;
  const overviewScope =
    dialect === "macos"
      ? "the primary display, or the exact window when window_id is supplied"
      : "the desktop workspace across all monitors";
  const captureTargetNote =
    dialect === "macos"
      ? 'Capture an exact window by "window_id" from computer_list_windows. Rectangular region capture is unavailable on this backend. With no arguments it captures the selected or focused window.'
      : 'With no arguments it captures the window that currently has focus. Otherwise capture a single window by "window_id" from computer_list_windows, or a rectangle given as "x", "y", "width" and "height" in pixels of the screenshot you are zooming into (the most recent one, or the one named by screenshot_id); never pass both forms. Region capture is clipped to the desktop workspace.';
  const pointerTargetProperties = targetProperties();
  const keyboardTargetProperties = keyboardTargetProperty();
  const textTargetProperties = textTargetProperty();

  const targetSchema = {
    type: "object",
    properties: pointerTargetProperties,
    additionalProperties: false,
  } as const;

  const clickSchema = {
    type: "object",
    properties: {
      ...pointerTargetProperties,
      ...MODIFIERS_PROPERTY,
      count: {
        type: "integer",
        minimum: 1,
        maximum: 3,
        description:
          "1 plain; 2 double-click (open item/select word); 3 triple-click (select line/paragraph). A native multi-click gesture, never separate clicks; unsupported gestures are refused.",
      },
      button: {
        type: "string",
        enum: ["left", "right", "middle"],
        description:
          '"left" supports every count; "right" opens the context menu at count 1. Other pairs are refused.',
      },
    },
    additionalProperties: false,
  } as const;

  const { RUN_STEP_FIELDS, RUN_CONDITION_FIELDS, runComputerBatch, batchStepTypeFor } =
    createComputerBatchRunner({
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
    });

  const computerToolIndexText = (): string => {
    const line = formatComputerToolIndexLine;
    const catalog = [...entries, ...(options.relatedTools ?? [])];
    const hidden = catalog.filter((entry) => entry.discoveryOnly === true);
    return [
      "Advertised by the gateway:",
      ...catalog.filter((entry) => entry.discoveryOnly !== true).map(line),
      "",
      "Available as computer_run steps (read computer_help with tool for fields):",
      ...hidden.filter((entry) => batchStepTypeFor(entry.definition.name) !== undefined).map(line),
      "",
      "Available through computer_inspect (read computer_help with tool for fields):",
      ...hidden.filter((entry) => isInspectionToolName(entry.definition.name)).map(line),
      ...hidden
        .filter(
          (entry) =>
            batchStepTypeFor(entry.definition.name) === undefined &&
            !isInspectionToolName(entry.definition.name),
        )
        .map((entry) => `${line(entry)} (requires direct gateway access or a provider forwarder)`),
    ].join("\n");
  };

  const entries: ToolEntry[] = [
    ...makeComputerSpaceTools({
      manager,
      handle,
      ...(options.resolveSpaceDesignation
        ? { resolveSpaceDesignation: options.resolveSpaceDesignation }
        : {}),
    }),
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name: "computer_list_windows",
        description: `List windows topmost-first with bounds, stackingIndex and occludedBy. Use app to avoid returning unrelated windows. Use its window_id for subsequent input without activation. ${WINDOW_FOCUS_NOTE} Use computer_activate_window within task consent when needed; never replay uncertain input.${windowListCompletenessNote(dialect)}`,
        inputSchema: {
          type: "object",
          properties: {
            app: {
              type: "string",
              description: "Filter by exact appName, ignoring case.",
            },
          },
          additionalProperties: false,
        },
        annotations: {
          title: "List computer windows",
          ...READ_ONLY_TOOL_ANNOTATIONS,
        },
      },
      handler: handle("computer_list_windows", async (args) => {
        const app = readStringArg(args, "app")?.toLocaleLowerCase();
        const result = await manager.listWindows();
        return app
          ? {
              ...result,
              windows: result.windows.filter(
                (window) => window.appName?.toLocaleLowerCase() === app,
              ),
            }
          : result;
      }),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name: "computer_get_state",
        description: `Read controls and values for discovery.${dialect === "macos" ? " For typing into a known app and field, start with computer_type_text (bundle_id and label). A partial tree still provides usable refs for the listed fields." : ""} ${WINDOW_FOCUS_NOTE} Stable refs name individual elements for later actions. elementWindowId scopes a single-window listing. readOnlyText can contain labels. include_screenshot adds ${overviewScope} or the scoped window. ${SCREENSHOT_FRAME_NOTE} Narrow elementsTruncated/elementsOmitted with window_id or label_contains.`,
        inputSchema: {
          type: "object",
          properties: {
            include_screenshot: {
              type: "boolean",
              description: `Add a downscaled image of ${overviewScope} for x/y targeting or visual context. Default false.`,
            },
            include_text: {
              type: "boolean",
              description:
                "Add full accessibility text only when elements are insufficient. Default false; can be large.",
            },
            window_id: {
              type: "string",
              description:
                dialect === "macos"
                  ? "Exact window for controls and any requested screenshot. An unscoped read returns window metadata only unless an image is requested."
                  : "Restrict the elements list to controls in this window (from computer_list_windows). The windows, screen size and screenshot are unaffected.",
            },
            ...(dialect === "macos"
              ? {
                  bundle_id: {
                    type: "string",
                    description:
                      "Running app's exact bundle ID. Reads its sole, focused or main window. Add window_title for a named window. Omit window_id.",
                  },
                  window_title: {
                    type: "string",
                    minLength: 1,
                    maxLength: COMPUTER_LABEL_MAX_LENGTH - 1,
                    description:
                      "Exact, case-sensitive title within bundle_id. Must match exactly one window.",
                  },
                  prefer_app_window: {
                    type: "boolean",
                    description:
                      "Defaults to true for bundle alone. Set false to require one window. With true, omit window_title.",
                  },
                }
              : {}),
            label_contains: {
              type: "string",
              description:
                "Filter elements by case-insensitive label substring, including truncated results.",
            },
            diff: {
              type: "boolean",
              description:
                "Return elementChanges (added/removed/changed) since this scope's last read (same window_id and label_contains); the first lists all as added. Position-only changes are omitted; inspect an image for layout.",
            },
          },
          additionalProperties: false,
        },
        annotations: {
          title: "Get computer state",
          ...READ_ONLY_TOOL_ANNOTATIONS,
        },
      },
      handler: handle("computer_get_state", async (args, context) => {
        const wantText = readBooleanArg(args, "include_text") ?? false;
        let windowId = readWindowIdArg(args);
        const bundleId = readStringArg(args, "bundle_id") ?? readStringArg(args, "bundleId");
        if (
          args.window_title !== undefined &&
          args.windowTitle !== undefined &&
          args.window_title !== args.windowTitle
        ) {
          throw new ToolInputError("Conflicting window_title and windowTitle arguments.");
        }
        const titleKey = args.window_title === undefined ? "windowTitle" : "window_title";
        const windowTitle = readVerbatimStringArg(args, titleKey);
        const preferAppWindow = readBooleanArg(args, "prefer_app_window");
        if (
          args[titleKey] !== undefined &&
          (!bundleId || !windowTitle || windowTitle.length >= COMPUTER_LABEL_MAX_LENGTH)
        ) {
          throw new ToolInputError(
            `window_title requires bundle_id and a nonblank title shorter than ${COMPUTER_LABEL_MAX_LENGTH} characters. Use window_id for longer titles.`,
          );
        }
        if (bundleId !== undefined) {
          if (windowId !== undefined || dialect !== "macos") {
            throw new ToolInputError(
              "bundle_id selects a macOS window and cannot be combined with window_id.",
            );
          }
          if (preferAppWindow && windowTitle !== undefined)
            throw new ToolInputError("prefer_app_window cannot be combined with window_title.");
          windowId = await manager.resolveBundleWindow(
            bundleId,
            windowTitle,
            preferAppWindow ?? windowTitle === undefined,
          );
        } else if (preferAppWindow) {
          throw new ToolInputError("prefer_app_window requires a macOS bundle_id.");
        }
        const labelContains =
          readVerbatimStringArg(args, "label_contains") ??
          readVerbatimStringArg(args, "labelContains");
        const wantDiff = readBooleanArg(args, "diff") ?? false;
        const state = await manager.getState({
          includeScreenshot: readBooleanArg(args, "include_screenshot") ?? false,
          includeText: wantText,
          includeTree: true,
          ...(windowId ? { windowId } : {}),
          ...(windowTitle !== undefined ? { expectedWindowTitle: windowTitle } : {}),
        });
        const { text, root, screenshot, ...rest } = state;
        if (bundleId !== undefined) {
          if (state.availability?.kind !== "available")
            return { computerId: state.computerId, availability: state.availability, windows: [] };
          if (
            state.windows.length !== 1 ||
            state.windows[0]?.id !== windowId ||
            (windowTitle !== undefined && state.windows[0]?.title !== windowTitle)
          ) {
            throw new ToolInputError(
              "The scoped observation did not confirm the requested window_id.",
            );
          }
        }
        const elements = root
          ? actionableElements(root, {
              ...(windowId === undefined ? {} : { windowId }),
              ...(labelContains === undefined ? {} : { labelContains }),
            })
          : undefined;
        const digestKey = digestScopeKey(context.callerThreadId, windowId, labelContains);
        const before = elementDigests.get(digestKey);
        const stable =
          elements === undefined
            ? undefined
            : rememberDigest(context.callerThreadId, digestKey, elements);
        const appHint = (() => {
          if (windowId === undefined) return undefined;
          const appName = rest.windows
            .find((window) => window.id === windowId)
            ?.appName?.toLowerCase();
          const note = appName === undefined ? undefined : APP_GUIDANCE[appName];
          const seenKey = JSON.stringify([context.callerThreadId, appName]);
          if (note === undefined || appHintsSeen.has(seenKey)) return undefined;
          while (appHintsSeen.size >= 256) appHintsSeen.delete(appHintsSeen.keys().next().value!);
          appHintsSeen.add(seenKey);
          return note;
        })();
        const clippedScrollRefs =
          windowId && screenshot?.windowId === windowId && manager.agentDialect === "macos"
            ? stable?.items
                .filter((_, index) => computerRefNeedsScrollCoordinates(stable.refIndex[index]!))
                .map((item) => item.ref)
            : undefined;
        const payload = {
          ...rest,
          ...(wantText && text !== undefined ? { text } : {}),
          ...(stable
            ? wantDiff
              ? elementChangeFields(before, stable)
              : (() => {
                  const wire = hoistElementWindowId(stable.items);
                  return {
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
                  };
                })()
            : {}),
          ...(appHint !== undefined ? { appHint } : {}),
          ...(clippedScrollRefs?.length
            ? {
                toolGuidance: `For computer_scroll, refs [${clippedScrollRefs.join(", ")}] have centers outside this window. Only if the intended scroll area is identifiable in this screenshot, use x/y inside it with this screenshot_id. Omit ref, label and role.`,
              }
            : {}),
        };
        if (!screenshot) return mcpToolResultJson(payload);
        return deliverScreenshot(context.callerThreadId, payload, screenshot);
      }),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name: "computer_screenshot",
        description: `Zoom into one part of the desktop when detail is too small to read in a screenshot you have. ${captureTargetNote} ${SCREENSHOT_FRAME_NOTE} A window that is off-screen or unmeasurable is refused rather than answered with pixels it cannot place; bring it forward with computer_activate_window first if the user asked to see it.`,
        inputSchema: {
          type: "object",
          properties: {
            window_id: {
              type: "string",
              description:
                dialect === "macos"
                  ? "Exact window id from computer_list_windows. Omit to capture the selected or focused window."
                  : "Window id from computer_list_windows. Mutually exclusive with x/y/width/height. Omit both forms to capture the focused window.",
            },
            ...(dialect === "macos"
              ? {}
              : {
                  x: {
                    type: "number",
                    description:
                      "Region left edge, in pixels of the screenshot being zoomed into (the most recent one, or the one named by screenshot_id).",
                  },
                  y: {
                    type: "number",
                    description: "Region top edge, in pixels of the same screenshot.",
                  },
                  width: {
                    type: "number",
                    description: "Region width in pixels of the same screenshot.",
                  },
                  height: {
                    type: "number",
                    description: "Region height in pixels of the same screenshot.",
                  },
                  ...SCREENSHOT_ID_PROPERTY,
                }),
            max_dimension: {
              type: "integer",
              minimum: 1,
              maximum: DEFAULT_COMPUTER_CAPTURE_MAX_DIMENSION,
              description: `Longest image side in pixels; default and maximum ${DEFAULT_COMPUTER_CAPTURE_MAX_DIMENSION}. ${dialect === "macos" ? "Use computer_get_state with window_id and include_text for accessible text that is too small to read." : "To read finer detail, capture a smaller region rather than a bigger image."}`,
            },
          },
          additionalProperties: false,
        },
        annotations: {
          title: "Capture computer screenshot",
          ...READ_ONLY_TOOL_ANNOTATIONS,
        },
      },
      handler: handle("computer_screenshot", async (args, context) => {
        const threadId = context.callerThreadId;
        const request = readCaptureRequest(args, (region) =>
          screenshotRectToDesktop(frames.resolve(threadId, readScreenshotIdArg(args)), region),
        );
        if (request.kind === "focused") {
          const capture = await manager.captureFocusedWindow(request.maxDimension);
          return deliverScreenshot(
            threadId,
            { computerId: manager.computerId },
            capture.screenshot,
            capture.windowId,
          );
        }
        return capturedScreenshotResult(
          threadId,
          request,
          await manager.captureScreenshot(request),
        );
      }),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name: "computer_get_screen_size",
        description:
          "Read the logical screen dimensions of the desktop workspace. Informational only: pointer tools take pixel coordinates in a screenshot, not screen coordinates.",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        annotations: {
          title: "Get screen size",
          ...READ_ONLY_TOOL_ANNOTATIONS,
        },
      },
      handler: handle("computer_get_screen_size", async () => manager.getScreenSize()),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name: "computer_wait",
        description:
          'Wait without input or focus changes. With window_id and label, return when the unique control appears or duration_ms expires. Target it by label after layout changes. If the accessibility tree is unavailable, label waits return immediately: use the screenshot; wait again only after the environment changes. With window_id and settle:true, wait up to duration_ms for quiet or use a fixed pause (mode:"fixed") when observation is unavailable. Without label or settle, pause without an image. One accessibility read can outlast the deadline. Never repeat input just because loading continues.',
        inputSchema: {
          type: "object",
          properties: {
            duration_ms: {
              type: "integer",
              minimum: 0,
              maximum: COMPUTER_WAIT_MAX_MS,
              description: `How long to wait, in milliseconds. Clamped to ${COMPUTER_WAIT_MAX_MS}.`,
            },
            label: {
              type: "string",
              description: "The next control's label to wait for. Requires window_id.",
            },
            role: {
              type: "string",
              description: "Optional role to distinguish controls with the same label.",
            },
            window_id: {
              type: "string",
              description: "Window to observe without raising or activating it.",
            },
            settle: {
              type: "boolean",
              description:
                "Wait for the window's accessibility surface to go quiet instead of for a named control. Requires window_id; cannot combine with label.",
            },
            include_screenshot: {
              type: "boolean",
              description: "Label waits capture the affected window by default unless it closed.",
            },
          },
          required: ["duration_ms"],
          additionalProperties: false,
        },
        annotations: { title: "Wait", ...READ_ONLY_TOOL_ANNOTATIONS },
      },
      handler: handle("computer_wait", async (args, context) => {
        const durationMs = readWaitDurationMs(args);
        if (args.label !== undefined && readBooleanArg(args, "settle") === true)
          throw new Error("A settle wait cannot combine with label; pick one observation mode.");
        if (args.label !== undefined) {
          const target = readTarget(args, context);
          if (!target.windowId || !target.label?.trim()) {
            throw new Error("A conditional wait requires a nonempty label and window_id.");
          }
          const windowId = target.windowId;
          const readiness = await waitForControl(
            () =>
              manager.withAgentActivity(
                context.callerThreadId,
                async () => {
                  await Effect.runPromise(context.assertCallerTurnActive(), {
                    signal: desktopOperationSignal(),
                  });
                  return manager.getState({ includeTree: true, windowId });
                },
                desktopOperationSignal(),
                context.callerTurnId ?? undefined,
              ),
            target,
            durationMs,
            desktopOperationSignal(),
          );
          const result = { computerId: manager.computerId, ...readiness };
          if (
            readBooleanArg(args, "include_screenshot") === false ||
            readiness.status === "closed"
          ) {
            return result;
          }
          const screenshot = await manager.withAgentActivity(
            context.callerThreadId,
            async () => {
              await Effect.runPromise(context.assertCallerTurnActive(), {
                signal: desktopOperationSignal(),
              });
              return manager.captureScreenshot({
                kind: "window",
                windowId,
                maxDimension: COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
              });
            },
            desktopOperationSignal(),
            context.callerTurnId ?? undefined,
          );
          return deliverScreenshot(context.callerThreadId, result, screenshot, windowId);
        }
        if (readBooleanArg(args, "settle") === true) {
          const windowId = readTarget(args, context).windowId;
          if (!windowId) {
            throw new Error("A settle wait requires window_id.");
          }
          const verdict = await manager.withAgentActivity(
            context.callerThreadId,
            async () => {
              await Effect.runPromise(context.assertCallerTurnActive(), {
                signal: desktopOperationSignal(),
              });
              return manager.waitForSettle(windowId, durationMs);
            },
            desktopOperationSignal(),
            context.callerTurnId ?? undefined,
          );
          return { computerId: manager.computerId, ...verdict };
        }
        if (durationMs > 0)
          await waitForComputer(durationMs, undefined, {
            signal: desktopOperationSignal(),
          });
        return { computerId: manager.computerId, waitedMs: durationMs };
      }),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      discoveryOnly: true,
      definition: {
        name: "computer_read_clipboard",
        description: `Read the desktop clipboard as text, returned as "value". ${SHARED_CLIPBOARD_NOTE} It returns whatever was copied last by anyone, so it may hold something the user copied for their own purposes. An empty clipboard returns an empty string; a clipboard holding an image, other non-text content, or more than ${COMPUTER_TEXT_MAX_LENGTH} characters of text is an error.`,
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        // Not READ_ONLY_TOOL_ANNOTATIONS: providers auto-approve on readOnlyHint, but the clipboard can hold private data.
        annotations: {
          title: "Read computer clipboard",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      handler: handle("computer_read_clipboard", async (_args, context) =>
        manager.readClipboard(context.callerThreadId),
      ),
    },
    actionEntry(
      "computer_launch_app",
      "Launch computer app",
      `Launch an application. ${launchAppNote(dialect)} Checks briefly for one unambiguous usable window and returns its id without a screenshot. windowStatus distinguishes readiness from launch delivery. no_usable_window must not trigger automatic relaunches.`,
      {
        type: "object",
        properties: {
          app: { type: "string", description: launchAppArgumentNote(dialect) },
          wait_for_window: {
            type: "boolean",
            description: "Wait up to 2 seconds for one matching window. Defaults to true.",
          },
          arguments: {
            type: "array",
            items: { type: "string" },
            description:
              "Arguments passed to the application, such as a file path to open. Omit for a plain launch.",
          },
          hidden: {
            type: "boolean",
            description:
              "Explicitly hide the launched app. Defaults to false on macOS: its windows remain available for background input without requesting activation. true may prevent the app from creating a usable window. This option never authorizes foreground input.",
          },
        },
        required: ["app"],
        additionalProperties: false,
      },
      async (args, context) => {
        const hidden = readBooleanArg(args, "hidden");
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
        const result = await manager.launchApp(
          context.callerThreadId,
          readStringArg(args, "app", { required: true })!,
          readStringArrayArg(args, "arguments") ?? [],
          readBooleanArg(args, "wait_for_window") === false ? 0 : 2_000,
          hidden !== undefined ? { hidden } : undefined,
        );
        return withLaunchGuidance(result);
      },
    ),
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name: "computer_list_apps",
        description:
          "List running applications with pid, name, bundle id and active state. Use it to find the app that owns a window, or to confirm an app is running before launching it again.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { title: "List computer apps", ...READ_ONLY_TOOL_ANNOTATIONS },
      },
      handler: handle("computer_list_apps", async () => manager.listApps()),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name: "computer_verify_state",
        description:
          "Check one to eight predicates together in an exact window. Match element exists, enabled, selected or value_equals by role or label_contains, or check window bounds with a pixel tolerance. Returns satisfied, unsatisfied or unknown with stability and per-predicate evidence. In a computer_run verify_state step, require_satisfied:true stops subsequent steps unless the result is stable and satisfied.",
        inputSchema: {
          type: "object",
          properties: {
            window_id: { type: "string", description: "The exact window to inspect." },
            expect: {
              type: "array",
              minItems: 1,
              maxItems: 8,
              items: { type: "object" },
              description:
                'Predicates such as {"element":{"selector":{"role":"AXButton","label_contains":"Save"},"enabled":true,"exists":true,"value_equals":null,"selected":null}} or {"window":{"bounds":{"x":0,"y":0,"width":800,"height":600,"tolerance_px":4}}}.',
            },
          },
          required: ["window_id", "expect"],
          additionalProperties: false,
        },
        annotations: { title: "Verify computer state", ...READ_ONLY_TOOL_ANNOTATIONS },
      },
      handler: handle("computer_verify_state", async (args, context) => {
        const windowId = readWindowIdArg(args);
        if (!windowId) throw new ToolInputError("window_id is required.");
        const raw = args.expect;
        if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8)
          throw new ToolInputError("expect must be an array of one to eight predicates.");
        for (const predicate of raw)
          if (!predicate || typeof predicate !== "object" || Array.isArray(predicate))
            throw new ToolInputError("Each expect predicate must be an object.");
        return verifyState(windowId, raw as Record<string, unknown>[], context);
      }),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      discoveryOnly: true,
      definition: {
        name: "computer_zoom",
        description:
          "Capture a magnified JPEG of a rect inside the exact window — for reading small text or dense UI that the window screenshot downscales away. x/y/width/height are window-local points: (0,0) is the window's top-left and the window's width/height come from computer_list_windows or get_state.",
        inputSchema: {
          type: "object",
          properties: {
            window_id: { type: "string", description: "The exact window to magnify." },
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["window_id", "x", "y", "width", "height"],
          additionalProperties: false,
        },
        annotations: { title: "Zoom into a window region", ...READ_ONLY_TOOL_ANNOTATIONS },
      },
      handler: handle("computer_zoom", async (args) => {
        const windowId = readWindowIdArg(args);
        if (!windowId) throw new ToolInputError("window_id is required.");
        const region = {
          x: readDelta(args, "x"),
          y: readDelta(args, "y"),
          width: readDelta(args, "width"),
          height: readDelta(args, "height"),
        };
        if (
          !Object.values(region).every(Number.isFinite) ||
          region.width <= 0 ||
          region.height <= 0
        )
          throw new ToolInputError("x/y/width/height must be finite, with positive size.");
        const zoom = await manager.zoomWindow(windowId, region);
        const { bytesBase64, ...metadata } = zoom;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ computerId: manager.computerId, zoom: metadata }),
            },
            { type: "image", data: bytesBase64, mimeType: zoom.mimeType },
          ],
        };
      }),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      discoveryOnly: true,
      definition: {
        name: "computer_get_accessibility_tree",
        description:
          "Return the driver's lightweight desktop inventory — running apps and their on-screen windows with pid, title and window id — the fast discovery read that works before any OS grant is given. Pass window_id to scope the answer to the app that owns that exact window. It carries no control elements: computer_get_state stays the heavier per-window elements digest.",
        inputSchema: {
          type: "object",
          properties: {
            window_id: {
              type: "string",
              description:
                "Exact window from computer_list_windows; scopes the snapshot to the app that owns it.",
            },
          },
          additionalProperties: false,
        },
        annotations: {
          title: "List desktop apps and windows",
          ...READ_ONLY_TOOL_ANNOTATIONS,
        },
      },
      handler: handle("computer_get_accessibility_tree", async (args) =>
        manager.getAccessibilityTree(readWindowIdArg(args)),
      ),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      discoveryOnly: true,
      definition: {
        name: "computer_get_cursor_position",
        description:
          "Read the human cursor's current position in desktop points — top-left origin, the same coordinate space computer_list_windows reports bounds in. Pure read: it never moves the pointer. Pass window_id to also learn whether the point lies inside that window's bounds.",
        inputSchema: {
          type: "object",
          properties: {
            window_id: {
              type: "string",
              description:
                "Exact window from computer_list_windows; adds whether the cursor is inside its bounds.",
            },
          },
          additionalProperties: false,
        },
        annotations: {
          title: "Read cursor position",
          ...READ_ONLY_TOOL_ANNOTATIONS,
        },
      },
      handler: handle("computer_get_cursor_position", async (args) =>
        manager.getCursorPosition(readWindowIdArg(args)),
      ),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name: "computer_inspect",
        description:
          "Inspect clipboard, a magnified window region, desktop inventory or cursor position. Read computer_help with the selected tool for its argument schema. Clipboard reads require task approval.",
        inputSchema: {
          type: "object",
          properties: {
            tool: { type: "string", enum: [...COMPUTER_INSPECTION_TOOL_NAMES] },
            arguments: {
              type: "object",
              description: "Arguments from that tool's schema; default {}.",
            },
          },
          required: ["tool"],
          additionalProperties: false,
        },
        annotations: {
          title: "Inspect the computer",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      handler: (args, context) =>
        Effect.suspend(() => {
          try {
            if (Object.keys(args).some((key) => key !== "tool" && key !== "arguments")) {
              throw new ToolInputError('computer_inspect accepts only "tool" and "arguments".');
            }
            const name = args.tool;
            if (typeof name !== "string" || !isInspectionToolName(name)) {
              throw new ToolInputError("Unknown Computer inspection tool.");
            }
            const entry = entries.find((candidate) => candidate.definition.name === name)!;
            const toolArgs = validateInspectionArguments(
              Object.hasOwn(args, "arguments") ? args.arguments : {},
              entry.definition,
            );
            return entry.handler(toolArgs, context);
          } catch (error) {
            return Effect.succeed(mcpToolResultError(errorText(error)));
          }
        }),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      definition: {
        name: "computer_help",
        description:
          "Read Computer guidance: no arguments lists chapters; topic reads one. Pass tool instead for its exact schema and computer_run or computer_inspect route. Lookup does not register a hidden tool with your provider.",
        inputSchema: {
          type: "object",
          properties: {
            topic: {
              type: "string",
              enum: [...COMPUTER_HELP_TOPICS, "all"],
              description:
                'Which chapter to read. Omit for the index of chapters; "all" reads every chapter.',
            },
            tool: {
              type: "string",
              description:
                'Exact desktop tool name, such as "computer_invoke_menu". Use instead of topic.',
            },
          },
          additionalProperties: false,
        },
        annotations: {
          title: "Computer playbook",
          ...READ_ONLY_TOOL_ANNOTATIONS,
        },
      },
      handler: handle("computer_help", async (args) => {
        const toolName = readStringArg(args, "tool");
        const topic = readStringArg(args, "topic");
        if (toolName !== undefined) {
          if (topic !== undefined) {
            throw new ToolInputError("Use either tool or topic, not both.");
          }
          const entry = [...entries, ...(options.relatedTools ?? [])].find(
            (candidate) => candidate.definition.name === toolName,
          );
          if (!entry) {
            throw new ToolInputError(
              `Unknown desktop tool "${toolName}". Read topic "tools" for the index.`,
            );
          }
          const stepType = batchStepTypeFor(toolName);
          return {
            definition: entry.definition,
            advertised: entry.discoveryOnly !== true,
            ...(stepType === undefined
              ? isInspectionToolName(toolName)
                ? {
                    inspection: {
                      name: "computer_inspect",
                      tool: toolName,
                      instruction: "Pass this schema's arguments in the arguments object.",
                    },
                  }
                : entry.discoveryOnly === true
                  ? {
                      availability:
                        "Requires direct gateway access or a provider forwarder; help does not register the tool.",
                    }
                  : {}
              : {
                  batchStep: {
                    type: stepType,
                    fields: [...RUN_STEP_FIELDS[stepType]!, ...RUN_CONDITION_FIELDS],
                    instruction:
                      "Use type plus these fields in computer_run.steps. The tool schema describes their values; per-step screenshots and delivery_mode are not supported.",
                  },
                }),
          };
        }
        const sectionText = (name: string): string | undefined => {
          const text = COMPUTER_HELP_SECTIONS[name as ComputerHelpTopic];
          return name === "tools" && text !== undefined
            ? `${text}\n\n${computerToolIndexText()}`
            : text;
        };
        if (topic === undefined || topic === "all") {
          const chapters =
            topic === "all"
              ? Object.keys(COMPUTER_HELP_SECTIONS)
                  .map((name) => `## ${name}\n${sectionText(name)}`)
                  .join("\n\n")
              : undefined;
          return chapters !== undefined ? { chapters } : { topics: COMPUTER_HELP_INDEX };
        }
        const section = sectionText(topic);
        if (section === undefined) {
          throw new ToolInputError(
            `Unknown computer_help topic "${topic}". Topics: ${COMPUTER_HELP_TOPICS.join(", ")}, all.`,
          );
        }
        return { topic, text: section };
      }),
    },
    discoveryOnly(
      actionEntry(
        "computer_set_window_frame",
        "Set window frame",
        `Move and resize the exact window to x/y/width/height in desktop coordinates — the same space computer_list_windows reports bounds in. The new frame is read back and reported verified only when it matches; an unconfirmed result means the window may not have moved, so observe before relying on it. ${DELIVERY_HINT}`,
        {
          type: "object",
          properties: {
            window_id: { type: "string", description: "The exact window to move or resize." },
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
          },
          required: ["window_id", "x", "y", "width", "height"],
          additionalProperties: false,
        },
        async (args, context) => {
          const windowId = readWindowIdArg(args);
          if (!windowId) throw new ToolInputError("window_id is required.");
          const frame = {
            x: readDelta(args, "x"),
            y: readDelta(args, "y"),
            width: readDelta(args, "width"),
            height: readDelta(args, "height"),
          };
          if (!Object.values(frame).every(Number.isFinite) || frame.width <= 0 || frame.height <= 0)
            throw new ToolInputError("x/y/width/height must be finite, with positive size.");
          return manager.setWindowFrame(context.callerThreadId, windowId, frame);
        },
      ),
    ),
    discoveryOnly(
      actionEntry(
        "computer_invoke_menu",
        "Invoke menu item",
        'Invoke an exact menu-bar path, e.g. ["File", "Save"]. This activates the app and requires visible-use consent, including in computer_run. Select one target: window_id for a window-specific command, or bundle_id, app or pid for an app-wide command. One to six levels; missing or disabled items refuse. Observe afterwards; dispatch does not prove the command succeeded.',
        {
          type: "object",
          properties: {
            window_id: {
              type: "string",
              description: "A window owned by the app whose menu to invoke.",
            },
            bundle_id: {
              type: "string",
              description:
                "Exact bundle identifier of one running app. Matches only bundle identifiers.",
            },
            app: {
              type: "string",
              description:
                "Running app name or bundle identifier. Prefer bundle_id for a known identifier.",
            },
            pid: {
              type: "number",
              description: "Observed process ID of the running app whose menu bar to invoke.",
            },
            path: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 6,
              description: 'Menu titles from the menu bar down, e.g. ["File", "Export As…"].',
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
        async (args, context) => {
          const target = readMenuTargetArg(args);
          const path = readMenuPathArg(args, "computer_invoke_menu");
          return withActionElementChanges(
            await manager.invokeMenu(
              context.callerThreadId,
              target,
              path,
              await foregroundAuthorization(context),
            ),
            context,
          );
        },
      ),
    ),
    discoveryOnly(
      actionEntry(
        "computer_kill_app",
        "Force-quit app",
        `Force-terminate the app that owns the exact window — the escalation after a cooperative close (computer_invoke_menu ["File","Quit"], or "cmd+q" via computer_press_key) has already failed. Unsaved state is lost and every window of that app closes; the kill is refused when the window no longer exists. ${DELIVERY_HINT}`,
        {
          type: "object",
          properties: {
            window_id: {
              type: "string",
              description: "A window owned by the app to force-terminate.",
            },
          },
          required: ["window_id"],
          additionalProperties: false,
        },
        async (args, context) => {
          const windowId = readWindowIdArg(args);
          if (!windowId) throw new ToolInputError("window_id is required.");
          return manager.killApp(context.callerThreadId, windowId);
        },
      ),
    ),
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      discoveryOnly: true,
      definition: {
        name: "computer_set_window_minimized",
        description: `Minimize or restore the exact window in place — no activation, no focus change, no Space switch. A minimized window stays open and keeps answering the semantic tools (set_value, clicks by label, get_window_state) but takes no coordinate input and is not on screen. The driver reads the minimized state back; confirmed means the readback matched, anything less means observe before relying on it. ${DELIVERY_HINT}`,
        inputSchema: {
          type: "object",
          properties: {
            window_id: {
              type: "string",
              description: "The exact window to minimize or restore.",
            },
            minimized: {
              type: "boolean",
              description: "true minimizes the window into the dock; false restores it.",
            },
          },
          required: ["window_id", "minimized"],
          additionalProperties: false,
        },
        annotations: { title: "Minimize or restore window", ...WRITE_TOOL_ANNOTATIONS },
      },
      handler: handle("computer_set_window_minimized", async (args, context) => {
        if (readStringArg(args, "delivery_mode") === "foreground")
          throw new ToolInputError(
            "computer_set_window_minimized never activates; it takes no delivery_mode.",
          );
        const windowId = readWindowIdArg(args);
        if (!windowId) throw new ToolInputError("window_id is required.");
        const minimized = readBooleanArg(args, "minimized");
        if (minimized === undefined)
          throw new ToolInputError("minimized is required and must be a boolean.");
        return manager.setWindowMinimized(context.callerThreadId, windowId, minimized);
      }),
    },
    {
      requiredCapability: COMPUTER_CONTROL_CAPABILITY,
      requiresActiveTurn: true,
      discoveryOnly: true,
      definition: {
        name: "computer_set_app_visibility",
        description: `Hide or unhide a running application by pid — the explicit visibility control for when the user asks to get an app out of the way or bring it back. Every window stays open but leaves the screen, without activating, focusing, or switching Spaces, and the semantic tools keep working. The driver reads the hidden state back; confirmed means the readback matched, anything less means observe before relying on it. ${DELIVERY_HINT}`,
        inputSchema: {
          type: "object",
          properties: {
            pid: {
              type: "number",
              description: "The running application's process id, from computer_list_apps.",
            },
            hidden: {
              type: "boolean",
              description: "true hides the app's windows; false brings them back on screen.",
            },
          },
          required: ["pid", "hidden"],
          additionalProperties: false,
        },
        annotations: { title: "Hide or unhide app", ...WRITE_TOOL_ANNOTATIONS },
      },
      handler: handle("computer_set_app_visibility", async (args, context) => {
        if (readStringArg(args, "delivery_mode") === "foreground")
          throw new ToolInputError(
            "computer_set_app_visibility never activates; it takes no delivery_mode.",
          );
        const pid = readNumberArg(args, "pid");
        if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0)
          throw new ToolInputError("pid is required and must be a positive integer.");
        const hidden = readBooleanArg(args, "hidden");
        if (hidden === undefined)
          throw new ToolInputError("hidden is required and must be a boolean.");
        return manager.setAppVisibility(context.callerThreadId, pid, hidden);
      }),
    },
    observedActionEntry(
      "computer_click",
      "Click",
      `Click a coordinate or a uniquely labelled visible control — once, or as a double-/triple-click via count, with the secondary button via button:"right". Ambiguous and off-screen targets are refused. ${SEMANTIC_TARGETING_NOTE} ${POINTER_COORDINATE_HINT}`,
      clickSchema,
      async (args, context) =>
        manager.click(
          context.callerThreadId,
          readTarget(args, context),
          readModifiers(args),
          readClickGesture(args),
        ),
    ),
    discoveryOnly(
      observedActionEntry(
        "computer_move_cursor",
        "Move cursor",
        `Move the dedicated computer-use cursor to a coordinate or uniquely labelled visible control. It posts no click and presses nothing: it moves the agent's own visible cursor so the user can see where you are working. On macOS with Cua this only draws an overlay: it does not deliver hover events or open hover menus, and no synthetic move can — macOS discards posted pointer moves unless the user's own cursor is already inside the target window, so a real background hover is not available on this backend. It does not aim the keyboard, so a move followed by computer_type_text without a window_id is refused rather than typed into whatever the cursor happens to be over. The real system pointer never moves. ${POINTER_COORDINATE_HINT}`,
        targetSchema,
        async (args, context) =>
          manager.moveCursor(context.callerThreadId, readTarget(args, context)),
        {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      ),
    ),
    discoveryOnly(
      observedActionEntry(
        "computer_drag",
        "Drag",
        `Drag between two coordinates or uniquely labelled visible controls, holding the primary button down the whole way — a selection swept across text, a file moved, a slider pulled, a window handle resized. ${dragLimitNote(dialect)} ${POINTER_COORDINATE_HINT}`,
        {
          type: "object",
          properties: {
            from: targetSchema,
            to: targetSchema,
            duration_ms: {
              type: "integer",
              minimum: 0,
              maximum: COMPUTER_DRAG_MAX_DURATION_MS,
              description: `How long the pointer takes to travel, in milliseconds. Defaults to ${DEFAULT_DRAG_DURATION_MS}; clamped to ${COMPUTER_DRAG_MAX_DURATION_MS}. A longer glide helps an application that needs to see the drag in progress, such as a drag-and-drop target that must highlight before the drop.`,
            },
          },
          required: ["from", "to"],
          additionalProperties: false,
        },
        async (args, context) =>
          manager.drag(
            context.callerThreadId,
            readNestedTarget(args, "from", context),
            readNestedTarget(args, "to", context),
            readDragDurationMs(args),
          ),
      ),
    ),
    observedActionEntry(
      "computer_scroll",
      "Scroll",
      `Scroll with delta_x and delta_y in screenshot pixels; omitted axes default to 0, e.g. {delta_y:300}. amount/direction are not supported. Requires a screenshot; window_id alone targets that window. Capped at half its width/height for overlap; scroll.limitedTo reports reductions. scroll.traveledY measures vertical movement; 0 may mean an edge or dropped input. Inspect the returned image before another scroll; use computer_get_state to find controls. ${POINTER_COORDINATE_HINT}`,
      {
        type: "object",
        properties: {
          ...pointerTargetProperties,
          ...MODIFIERS_PROPERTY,
          delta_x: {
            type: "number",
            description:
              "Horizontal scroll distance in screenshot pixels; defaults to 0. Positive scrolls toward the right of the content.",
          },
          delta_y: {
            type: "number",
            description:
              "Vertical scroll distance in screenshot pixels; defaults to 0. Positive scrolls toward the end of the content, the way a wheel notch pulled downward does.",
          },
        },
        additionalProperties: false,
      },
      async (args, context) => {
        const threadId = context.callerThreadId;
        const raw = readScreenshotTarget(args);
        const frame = frames.resolve(threadId, raw.screenshotId);
        const target = resolveScrollTarget(raw, threadId, frame);
        const requestedDelta = readScrollDelta(args);
        const delta = screenshotDeltaToDesktop(frame, requestedDelta.deltaX, requestedDelta.deltaY);
        const limited = {
          deltaX:
            Math.sign(delta.deltaX) * Math.min(Math.abs(delta.deltaX), frame.region.width / 2),
          deltaY:
            Math.sign(delta.deltaY) * Math.min(Math.abs(delta.deltaY), frame.region.height / 2),
        };
        const modifiers = readModifiers(args);
        const incomingWindow = target.windowId ?? frame.windowId;
        let streak = unchangedScrolls.get(threadId);
        if (
          streak &&
          incomingWindow !== undefined &&
          streak.windowId !== undefined &&
          incomingWindow !== streak.windowId
        ) {
          unchangedScrolls.delete(threadId);
          streak = undefined;
        }
        if (
          streak &&
          streak.count >= 3 &&
          (incomingWindow === undefined || incomingWindow === streak.windowId)
        ) {
          throw new ToolInputError(
            "Refusing a fourth consecutive scroll with no visible movement on this window. " +
              "An edge, a non-scrollable target or dropped delivery may explain it. Stop scrolling and call " +
              "computer_get_state with label_contains to find a labeled control instead.",
          );
        }
        const outcome = await manager.scrollCalibrated(
          threadId,
          hasTargetFields(target) ? target : null,
          limited.deltaX,
          limited.deltaY,
          {
            observe: readBooleanArg(args, "include_screenshot") !== false,
            ...(modifiers.length > 0 ? { modifiers } : {}),
          },
        );
        const traveledY = outcome.result.scroll?.traveledY;
        const scrollObservation = outcome.observation;
        const capturedWindow =
          scrollObservation && "screenshot" in scrollObservation ? scrollObservation : undefined;
        const willBeUnchanged =
          args.wait_for_label === undefined &&
          capturedWindow !== undefined &&
          frames.matchLatest(threadId, capturedWindow.screenshot, capturedWindow.windowId) !==
            undefined;
        const resultWindow = outcome.result.windowId ?? capturedWindow?.windowId ?? incomingWindow;
        const noMovementObserved = willBeUnchanged || (limited.deltaX === 0 && traveledY === 0);
        if (noMovementObserved) {
          const current = unchangedScrolls.get(threadId);
          while (unchangedScrolls.size >= 256 && !unchangedScrolls.has(threadId))
            unchangedScrolls.delete(unchangedScrolls.keys().next().value!);
          if (current && current.windowId === resultWindow) {
            unchangedScrolls.set(threadId, {
              windowId: resultWindow,
              count: current.count + 1,
            });
          } else {
            unchangedScrolls.set(threadId, {
              windowId: resultWindow,
              count: 1,
            });
          }
        } else {
          unchangedScrolls.delete(threadId);
        }
        return {
          ...outcome,
          result: {
            ...outcome.result,
            ...(noMovementObserved
              ? {
                  scrollObservation: {
                    status: "no-visible-movement",
                    code: "scroll_noop",
                    ...(traveledY === undefined ? {} : { measuredDeltaY: traveledY }),
                    message:
                      "No content movement was observed. This may be an edge, a non-scrollable target, or dropped delivery. Inspect fresh state and choose a scrollable element; do not blindly repeat the wheel event.",
                  },
                }
              : {
                  scrollObservation:
                    traveledY !== undefined
                      ? { status: "movement-observed", measuredDeltaY: traveledY }
                      : { status: "unknown", reason: "movement_not_measurable" },
                }),
            ...(outcome.result.scroll &&
            (limited.deltaX !== delta.deltaX || limited.deltaY !== delta.deltaY)
              ? {
                  scroll: {
                    ...outcome.result.scroll,
                    requested: delta,
                    limitedTo: limited,
                  },
                }
              : {}),
          },
        };
      },
    ),
    observedActionEntry(
      "computer_type_text",
      "Type text",
      dialect === "macos"
        ? `Insert text. Use bundle_id and exact label for a known field, or window_id and an observed writable ref. Background is the default even when foreground is allowed. A confirmed receipt completes the field check. window_id alone uses the focused field. Use computer_set_value for replacement. ${DELIVERY_HINT}`
        : `Insert text. window_id alone uses the focused field. Use computer_set_value for replacement. ${KEYBOARD_TARGET_HINT} ${DELIVERY_HINT}`,
      {
        type: "object",
        properties: {
          text: {
            type: "string",
            description: "The exact text to insert at the caret.",
          },
          ...textTargetProperties,
          ...(dialect === "macos"
            ? {
                label: {
                  type: "string",
                  description: "Exact field label. With bundle_id, no prior observation is needed.",
                },
                bundle_id: {
                  type: "string",
                  description:
                    "Exact running app. Use with label for background typing in one call.",
                },
              }
            : {}),
        },
        required: ["text"],
        additionalProperties: false,
      },
      async (args, context) => {
        const bundleId = readStringArg(args, "bundle_id");
        if (bundleId !== undefined) {
          const label = readStringArg(args, "label", { required: true })!;
          if (!label.trim() || label.length > COMPUTER_LABEL_MAX_LENGTH) {
            throw new ToolInputError("Named macOS typing needs a complete field label.");
          }
          if (
            dialect !== "macos" ||
            readWindowIdArg(args) !== undefined ||
            args.ref != null ||
            args.ref_ordinal != null ||
            args.refOrdinal != null ||
            args.x != null ||
            args.y != null ||
            args.delivery_mode === "foreground"
          ) {
            throw new ToolInputError(
              "bundle_id with label requires macOS background typing. Omit window_id, ref and ref_ordinal.",
            );
          }
          const role = readStringArg(args, "role");
          const value = readRequiredText(args);
          const windowId = await manager.resolveBundleWindow(bundleId, undefined, true);
          return manager.typeTextAt(
            context.callerThreadId,
            value,
            { windowId, label, ...(role !== undefined ? { role } : {}) },
            { exactLabel: true },
          );
        }
        const target = readTarget(args, context);
        return target.label !== undefined || target.role !== undefined
          ? manager.typeTextAt(context.callerThreadId, readRequiredText(args), target)
          : manager.typeText(context.callerThreadId, readRequiredText(args), target.windowId);
      },
    ),
    observedActionEntry(
      "computer_press_key",
      "Press key",
      `Press a key or chord such as "cmd+s". Pass the observed field ref for exact background Enter/Return. Other shortcuts can still refuse with same_pid_keyboard_ambiguity; use an advertised action instead of retrying. ${hotkeyFormNote(dialect)} ${KEYBOARD_TARGET_HINT} ${DELIVERY_HINT}`,
      {
        type: "object",
        properties: {
          key: {
            type: "string",
            description: keyArgumentNote(dialect),
          },
          ...textTargetProperties,
        },
        required: ["key"],
        additionalProperties: false,
      },
      async (args, context) => {
        const { key, chord } = readKeyOrChord(args);
        const target = readTarget(args, context);
        const exact = target.label !== undefined || target.role !== undefined ? target : undefined;
        return chord === undefined
          ? manager.pressKey(context.callerThreadId, key, target.windowId, exact)
          : manager.hotkey(context.callerThreadId, chord, target.windowId, exact);
      },
    ),
    discoveryOnly(
      actionEntry(
        "computer_write_clipboard",
        "Write computer clipboard",
        `Replace the desktop clipboard with text, then paste it with the target application's own paste command. ${SHARED_CLIPBOARD_NOTE} Writing discards whatever the user had copied, so prefer computer_type_text for short input and use this for text too long or too awkward to type.`,
        {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
        async (args, context) =>
          manager.writeClipboard(context.callerThreadId, readClipboardText(args)),
      ),
    ),
    observedActionEntry(
      "computer_paste",
      "Paste content",
      `Paste text or a workspace image/file via the app's paste command. Provide exactly one of text, image_path, or file_path. Requires clipboard preservation; clipboardRestored reports restoration without overwriting a newer human copy. ${KEYBOARD_TARGET_HINT} ${DELIVERY_HINT}`,
      {
        type: "object",
        properties: {
          text: {
            type: "string",
            description: "The exact text to paste at the caret.",
          },
          image_path: {
            type: "string",
            description: "Absolute workspace image path.",
          },
          file_path: {
            type: "string",
            description: "Absolute workspace file path.",
          },
          ...keyboardTargetProperties,
        },
        additionalProperties: false,
      },
      async (args, context) => {
        const payload = await boundComputerPastePayload(
          readComputerPastePayload(args),
          context,
          desktopOperationSignal(),
          options.resolveWorkspaceRoot,
        );
        return manager.paste(context.callerThreadId, payload, readWindowIdArg(args));
      },
    ),
    actionEntry(
      "computer_activate_window",
      "Activate window",
      "Bring a window into view and aim the agent keyboard at it. Unless the user's own task text asked to see the screen (naming an app is not), Qooqi asks them on an approval card; a decline returns foreground_not_requested. Ordinary background targeting does not activate a window. A desktop that cannot raise the window refuses. It returns no screenshot; observe with computer_screenshot or computer_get_state when needed.",
      {
        type: "object",
        properties: {
          window_id: {
            type: "string",
            description: "Window id from computer_list_windows.",
          },
        },
        required: ["window_id"],
        additionalProperties: false,
      },
      async (args, context) => {
        const windowId = readWindowIdArg(args);
        if (windowId === undefined) {
          throw new ToolInputError('Missing required argument "window_id".');
        }
        return manager.foregroundWithRestore(
          context.callerThreadId,
          windowId,
          undefined,
          await foregroundAuthorization(context),
        );
      },
    ),
    observedActionEntry(
      "computer_set_value",
      "Set computer value",
      "Replace a control's whole value by observed ref or label. For forms use computer_run. Use its returned refs if present, otherwise inspect again. Rich web editors may ignore AX writes or input events. Inspect the result before continuing. Never replay an uncertain write. Use computer_type_text for insertion.",
      {
        type: "object",
        properties: {
          ...pointerTargetProperties,
          value: {
            type: "string",
            description: "The control's complete new value.",
          },
        },
        required: ["value"],
        additionalProperties: false,
      },
      async (args, context) =>
        manager.setValue(
          context.callerThreadId,
          readTarget(args, context),
          readSetValueValue(args),
        ),
    ),
    discoveryOnly(
      observedActionEntry(
        "computer_perform_action",
        "Perform computer action",
        `Perform a named semantic action on a uniquely labelled accessible control, through the accessibility layer rather than by clicking. ${performActionNote(dialect)}`,
        {
          type: "object",
          properties: {
            ...pointerTargetProperties,
            action: {
              type: "string",
              enum: [...semanticActionNames(dialect)],
              description: performActionArgumentNote(dialect),
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
        async (args, context) =>
          manager.performAction(
            context.callerThreadId,
            readTarget(args, context),
            readActionName(args),
          ),
      ),
    ),
    discoveryOnly(
      observedActionEntry(
        "computer_select_text",
        "Select text",
        `Select an exact character range inside a text element, through the accessibility layer rather than by key chord or pointer drag. ${selectTextNote(dialect)}`,
        {
          type: "object",
          properties: {
            ...textTargetProperties,
            start: {
              type: "integer",
              minimum: 0,
              maximum: COMPUTER_SELECT_TEXT_RANGE_MAX,
              description:
                "Zero-based character offset into the element's value where the selection begins. Counts the same characters a string index does; a start past the end is refused rather than clamped.",
            },
            length: {
              type: "integer",
              minimum: 0,
              maximum: COMPUTER_SELECT_TEXT_RANGE_MAX,
              description:
                "Number of characters to select; 0 collapses the selection to a caret at start. A range running past the element's end is refused rather than clamped.",
            },
          },
          required: ["start", "length"],
          additionalProperties: false,
        },
        async (args, context) =>
          manager.selectText(
            context.callerThreadId,
            resolveTarget(readSelectTextTarget(args), context.callerThreadId),
            readSelectTextRange(args),
          ),
      ),
    ),
    actionEntry(
      "computer_run",
      "Run computer actions",
      `Up to 25 desktop steps. ${MACOS_MENU_TARGETING} Stops on error unless continue_on_error:true. Use computer_help({tool:"computer_" + type}) for step fields.`,
      {
        type: "object",
        properties: {
          ...(dialect === "macos"
            ? {
                form_bundle_id: {
                  type: "string",
                  description: "Running macOS app bundle.",
                },
              }
            : {}),
          steps: {
            type: "array",
            minItems: 1,
            maxItems: COMPUTER_RUN_MAX_STEPS,
            items: {
              type: "object",
              required: ["type"],
              properties: {
                type: { type: "string", enum: Object.keys(RUN_STEP_FIELDS) },
              },
              additionalProperties: true,
            },
            description: COMPUTER_FORM_BATCH_GUIDANCE,
          },
          include_screenshot: {
            type: "boolean",
            description:
              "Final screenshot of the affected window for a visual receipt. Defaults to false.",
          },
        },
        required: ["steps"],
        additionalProperties: false,
      },
      runComputerBatch,
    ),
  ];
  return entries;
}

/** Without an enum models invented action names; these are what each backend implements (KWin accepts two, macOS forwards all). */
function semanticActionNames(dialect: ComputerAgentDialect): readonly string[] {
  return dialect === "macos"
    ? ["AXPress", "press", "open", "show_menu", "menu", "pick", "confirm", "cancel"]
    : ["activate", "click"];
}

function performActionNote(dialect: ComputerAgentDialect): string {
  return dialect === "macos"
    ? "Cua performs named AX actions through a freshly resolved element token: press (or the legacy AXPress spelling) activates the control, open performs AXOpen, show_menu/menu perform AXShowMenu, and pick, confirm and cancel perform their namesakes. Every name past press dispatches only when the element advertises that AX action in a fresh snapshot; otherwise the call refuses and nothing is submitted."
    : 'This desktop supports "activate" and "click".';
}

function performActionArgumentNote(dialect: ComputerAgentDialect): string {
  return dialect === "macos"
    ? 'One of "press" (AXPress), "open" (AXOpen), "show_menu"/"menu" (AXShowMenu), "pick", "confirm" or "cancel"; use the exact window and its fresh accessibility snapshot, and expect a refusal when the element does not advertise the action.'
    : 'Use "activate" or "click".';
}

function selectTextNote(dialect: ComputerAgentDialect): string {
  return dialect === "macos"
    ? "Cua writes AXSelectedTextRange on a freshly resolved element token and verifies the selection by native read-back. A target without a settable selection attribute refuses before dispatch — nothing falls back to triple-click or select-all, and an uncertain result is never replayed. Label and role come from computer_get_state; pass window_id alone when the window holds exactly one writable text control."
    : "This desktop exposes no native range-selection write, so the call refuses rather than approximating the selection with triple-click, select-all, or a pointer drag.";
}

function hotkeyFormNote(dialect: ComputerAgentDialect): string {
  return dialect === "macos"
    ? 'A chord is one or more modifiers plus exactly one other key, pressed together and released together — "meta+s" to save, "meta+shift+z" to redo. More than one non-modifier key is refused; to press two shortcuts, call this twice.'
    : 'A chord presses every key in the order given, holds them, then releases in reverse — "ctrl+s" to save, "ctrl+shift+z" to redo. It is not a sequence of separate keystrokes: to press two shortcuts, call this twice.';
}

function keyArgumentNote(dialect: ComputerAgentDialect): string {
  return dialect === "macos"
    ? 'One key name — "enter", "escape", "tab", "backspace", "delete" (forward delete), "home", "end", "pageup", "pagedown", an arrow ("arrowdown" or "down"), "f1"-"f12", a modifier ("command", "shift", "option", "ctrl", "fn", "capslock"), or a single printable character — or one chord joined with "+", modifiers first: "meta" (Command), "ctrl", "alt" (Option), "shift" or "fn", then exactly one other key, as in "meta+s" or "meta+shift+z". xdotool spellings such as "page_up" and "caps_lock" are accepted. "insert" is refused — macOS has no Insert key; "kp_*" keypad keys, "f13"-"f20", "menu" and "help" need the extended keymap.'
    : 'One key name — "enter", "escape", "tab", "backspace", "delete", "home", "end", "pageup", "pagedown", an arrow, "f1"-"f12", a modifier, or a single printable character — or one chord joined with "+", modifiers first: "ctrl", "alt", "shift" or "meta" (Super), then the key they apply to, as in "ctrl+s" or "ctrl+shift+z".';
}

function launchAppNote(dialect: ComputerAgentDialect): string {
  return dialect === "macos"
    ? "Names an app the way macOS does. A normal launch requests no foreground activation. Omit delivery_mode. hidden:true may prevent a usable window. Reuse the returned process; delayed readiness is not permission to relaunch."
    : "Names an executable on PATH or a desktop application id.";
}

function launchAppArgumentNote(dialect: ComputerAgentDialect): string {
  return dialect === "macos"
    ? 'The application: its name as shown in the Applications folder ("Safari", "Visual Studio Code"), its bundle identifier ("com.apple.Safari"). The result reports what the name resolved to.'
    : 'The application: an executable name on PATH ("firefox"), a desktop application id ("org.mozilla.firefox"), or an absolute path to an executable. The result reports what the name resolved to.';
}

/** Only macOS can: without the screen-capture grant CGWindowListCopyWindowInfo omits window names, so untitled windows drop out. */
function windowListCompletenessNote(dialect: ComputerAgentDialect): string {
  return dialect === "macos"
    ? " If the result carries a setupRequired note about a screen-capture grant, this list is also incomplete: without that grant macOS withholds window titles, and an untitled off-screen window cannot be addressed and is left out — so minimized and other-Space windows disappear from it. What it does report is accurate."
    : "";
}

function dragLimitNote(dialect: ComputerAgentDialect): string {
  return dialect === "macos"
    ? "On macOS an exact-target drag uses the driver's window-local background delivery. Surfaces that drop background events report an unverifiable result: observe the result and never replay the drag or switch to foreground automatically. The duration is limited to 10 seconds and both endpoints must stay inside the exact target window. Verify the drop from the returned screenshot."
    : "This desktop injects the drag at screen coordinates, so it works for anything the pointer can sweep — selecting text, moving a slider — but cross-application drag-and-drop and dragging a window by its titlebar are handled by the compositor and may not follow. Check the result with computer_screenshot rather than assuming the drop landed.";
}
