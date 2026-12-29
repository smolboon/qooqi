import { dirname, join } from "node:path";
import type {
  ComputerAvailability,
  ComputerEvent,
  ComputerHealth,
  ComputerPoint,
  ComputerScreenSize,
  ComputerScreenshot,
  ComputerTarget,
  ComputerWindow,
  ThreadComputerState,
} from "@qooqi/contracts";
import type { FrameTransport } from "@qooqi/shared/frameTransport";
import { ComputerControlState } from "./ComputerControlState.ts";
import {
  clampComputerMessage,
  ComputerBackendError,
  type ComputerBackend,
  type ComputerBackendActionResult,
  type ComputerResolvedTarget,
  type ComputerStreamFrame,
} from "./ComputerBackend.ts";
import {
  createComputerCallContext,
  currentComputerCall,
  withComputerCallContext,
} from "./computerCallContext.ts";
import { observedComputerTargetNode } from "./computerElementIdentity.ts";
import { decodePngLuma, estimateVerticalTravel } from "./scrollCalibration.ts";
import { ScrollGearingFile } from "./scrollGearingFile.ts";
import { ComputerTargetError } from "./uiTreeTargeting.ts";

export const COMPUTER_FRAME_QUEUE_LIMIT = 8;
export const COMPUTER_FRAME_SOCKET_BUDGET_BYTES = 2 * 1024 * 1024;

/** Idle expiry only covers a provider that died without a terminal event, so it is long: a model can think for minutes between tool calls. */
export const COMPUTER_LEASE_IDLE_MS = 300_000;

/** A wedged stop or preference write must fail the enable closed rather than open authority on an unrecorded preference. */
export const COMPUTER_CONTROL_ENABLE_TIMEOUT_MS = 30_000;

export const COMPUTER_ACTION_SETTLE_MS = 300;

export const COMPUTER_ACTION_OBSERVER_SETTLE_TIMEOUT_MS = 5_000;
export const COMPUTER_ACTION_OBSERVER_SETTLE_QUIET_MS = COMPUTER_ACTION_SETTLE_MS;

/** The target app reads the pasteboard asynchronously with no observable read event, so paste restore waits a fixed time. */
export const COMPUTER_PASTE_RESTORE_MS = 250;

/** Coalesced because a ticking window title makes each publish observe its own read as a change and republish forever. */
export const COMPUTER_WINDOWS_PUBLISH_DEBOUNCE_MS = 250;

/** Sized so a heavily geared client's probe travel stays in the correlator's measurable band, above the store's minimum learnable injection. */
export const SCROLL_PROBE_PX = 48;
/** At or below this the request is already probe-sized; 90 px at 7x already travels past what a window-height capture pair can correlate. */
export const SCROLL_PROBE_TRIGGER_PX = SCROLL_PROBE_PX;

/** The relative slack covers animation and delivery residue on long legs; the floor covers the correlator's row quantization on short ones. */
export const SCROLL_SETTLE_ARRIVAL_TOLERANCE = 0.15;
export const SCROLL_SETTLE_ARRIVAL_MIN_PX = 4;

export const COMPUTER_ERROR_REPUBLISH_DEBOUNCE_MS = 250;

/** Cached so each input does not enumerate processes; 30 seconds still refuses a freshly installed password manager on about the next call. */
export const COMPUTER_DENYLIST_APP_CACHE_MS = 30_000;

export type ComputerEventListener = (event: ComputerEvent) => void;

export interface ThreadComputerRuntimeState {
  version: number;
  lastError: string | null;
  reportedError: string | null;
  inputPause?: NonNullable<ThreadComputerState["inputPause"]>;
  windows: readonly ComputerWindow[];
  screenSize: ComputerScreenSize;
  availability: ComputerAvailability;
  cursor?: ComputerPoint;
  /** Surface the pane once per thread so repeated requests do not yank back a user who deliberately closed it. */
  paneSurfaced: boolean;
}

export interface DesktopLease {
  readonly threadId: string;
  readonly turnId?: string;
  lastActivityMs: number;
  releaseRequested?: boolean;
  releaseRequestedTurnId?: string | undefined;
}

export interface BackgroundControlTarget {
  readonly key: string;
  readonly pid?: number;
  readonly windowId?: string;
}

export interface BackgroundLease extends DesktopLease {
  readonly target: BackgroundControlTarget;
}

/** Durable consent and gearing, read asynchronously before the manager exists. */
export interface ComputerPersistedState {
  readonly controlState: ComputerControlState;
  readonly scrollGearing: ScrollGearingFile;
}

export async function loadComputerPersistedState(
  controlStatePath: string,
): Promise<ComputerPersistedState> {
  const [controlState, scrollGearing] = await Promise.all([
    ComputerControlState.load(controlStatePath),
    // Beside the control state: same directory, same atomicity expectations.
    ScrollGearingFile.load(join(dirname(controlStatePath), "computer-scroll-gearing.json")),
  ]);
  return { controlState, scrollGearing };
}

export interface ComputerManagerOptions {
  readonly backend: ComputerBackend;
  /** Absent means in-memory consent and gearing (tests and embeddings). */
  readonly persistedState?: ComputerPersistedState;
  readonly auditLogPath?: string;
  readonly transport?: FrameTransport<string, ComputerStreamFrame>;
  readonly now?: () => number;
  readonly leaseIdleMs?: number;
  readonly actionSettleMs?: number;
  readonly windowsPublishDebounceMs?: number;
  readonly measureScrollTravel?: (
    before: Uint8Array,
    after: Uint8Array,
  ) => number | undefined | Promise<number | undefined>;
}

export interface ResolvedPointTarget {
  readonly point: ComputerPoint;
  readonly windowId?: string;
  readonly covering?: readonly ComputerWindow[];
  readonly semantic?: ComputerResolvedTarget;
}

export type PreparedTarget = Omit<ResolvedPointTarget, "point"> & {
  readonly point?: ComputerPoint;
};

export interface ComputerClickGesture {
  readonly count?: 1 | 2 | 3;
  readonly button?: "left" | "right" | "middle";
}

export interface ComputerCapturedWindow {
  readonly screenshot: ComputerScreenshot;
  readonly windowId?: string;
}

export type ComputerActionObservation =
  | ComputerCapturedWindow
  | { readonly targetWindowClosed: true };

export class ComputerLeaseError extends ComputerBackendError {
  readonly code = "computer_controlled_by_other_thread";

  constructor(targetOnly = false) {
    super(
      (targetOnly
        ? "This application or window is controlled by another conversation; "
        : "The shared pointer and focused keyboard are controlled by another conversation; ") +
        "no input was sent. Do not retry this blocked action or switch tools to bypass " +
        "the lease. Wait until that conversation's turn ends. Reading the desktop still " +
        "works. Background actions on independently owned applications remain available.",
      { retryable: false },
    );
    this.name = "ComputerLeaseError";
  }
}

export type ForegroundRestoreStatus =
  | "restored"
  | "restore-missed"
  | "already-frontmost"
  | "frontmost-unobservable";

export interface ForegroundRestoreInfo {
  readonly restoredWindowId: string | null;
  readonly restoreStatus: ForegroundRestoreStatus;
}

export function resolvedScrollLegRoute(
  leg: ComputerBackendActionResult | void,
  planned: string,
): string {
  return leg?.deliveryPath?.startsWith("cua-ax") === true
    ? "ax"
    : leg?.deliveryPath !== undefined
      ? "wheel"
      : planned;
}

export function withComputerCall<A>(run: () => Promise<A>): Promise<A> {
  if (currentComputerCall() !== undefined) return run();
  const context = createComputerCallContext();
  if (context === undefined) return run();
  return withComputerCallContext(context, async () => {
    try {
      return await run();
    } catch (error) {
      context.timing?.markFailed();
      throw error;
    } finally {
      context.timing?.finish();
    }
  });
}

export function assertTargetCanUseCoordinates(target: ComputerTarget): void {
  if (observedComputerTargetNode(target)) {
    throw new ComputerTargetError({
      code: "computer_target_refused",
      message:
        "This observed element does not support the requested exact pointer action. Use an advertised semantic action or explicitly target a current screenshot; no coordinate fallback was sent.",
    });
  }
}

export function keyboardTargetWindow(
  windowId: string | undefined,
  target: ComputerTarget | undefined,
): string | undefined {
  if (windowId !== undefined && target?.windowId !== undefined && target.windowId !== windowId) {
    throw new ComputerTargetError({
      code: "computer_target_invalid",
      message: "The keyboard window and element target name different windows; nothing was sent.",
    });
  }
  return windowId ?? target?.windowId;
}

export async function measureScrollTravelFromPng(
  before: Uint8Array,
  after: Uint8Array,
): Promise<number | undefined> {
  const [decodedBefore, decodedAfter] = await Promise.all([
    decodePngLuma(before),
    decodePngLuma(after),
  ]);
  if (!decodedBefore || !decodedAfter) return undefined;
  return estimateVerticalTravel(decodedBefore, decodedAfter);
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Only the two name-resolution refusals are permanent; a stale id, retired generation or transport failure is transient and retried. */
export function settlePermanentlyUnsupported(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return message.startsWith("Unknown tool:") || message === "Unsupported computer host request.";
}

export function windowIdSet(windows: readonly ComputerWindow[]): ReadonlySet<string> {
  return new Set(windows.map((window) => window.id));
}

export function agentThreadId(threadId: string | undefined): string | undefined {
  const trimmed = threadId?.trim();
  return trimmed ? trimmed : undefined;
}

export function healthUnavailableMessage(health: ComputerHealth): string {
  const reason =
    health.status === "reconnecting"
      ? "Reconnecting to the desktop."
      : "The desktop backend is not connected.";
  return clampComputerMessage(
    health.lastFailure ? `${reason} Last failure: ${health.lastFailure.message}` : reason,
    reason,
  );
}

export function windowNotFoundError(windowId: string): ComputerTargetError {
  return new ComputerTargetError({
    code: "computer_target_not_found",
    message:
      `No desktop window has id ${JSON.stringify(windowId)}. ` +
      "Call computer_list_windows for the current window ids.",
    notFound: true,
  });
}

export function menuAppNotFoundError(app: string): ComputerTargetError {
  return new ComputerTargetError({
    code: "computer_target_not_found",
    message:
      `No running application matches ${JSON.stringify(app)}. ` +
      "Check computer_list_apps for the intended running app's bundle identifier or pid.",
    notFound: true,
  });
}

export function semanticPointTarget(resolved: ComputerResolvedTarget): PreparedTarget {
  return {
    point: resolved.point,
    ...(resolved.node.windowId ? { windowId: resolved.node.windowId } : {}),
  };
}

/** Refuse rather than warn, because a warning cannot undo a click that already landed in another application. */
export function occludedTargetError(
  windowId: string,
  point: ComputerPoint,
  covering: readonly ComputerWindow[],
  reason: string,
): ComputerTargetError {
  const blockers = covering
    .slice(0, 4)
    .map((window) => `${JSON.stringify(window.title || window.id)} (${window.id})`)
    .join(", ");
  return new ComputerTargetError({
    code: "computer_target_occluded",
    message:
      `Window ${JSON.stringify(windowId)} is covered at (${point.x}, ${point.y}) by ${blockers}, ` +
      `and this desktop could not raise it: ${reason}. The input would go to the covering window. ` +
      "Aim at a part of the target window that nothing covers, or move the covering window out of " +
      "the way first; or drop window_id to act on whatever is topmost at that point.",
  });
}

export function refusedInjectionError(
  action: string,
  windowId: string,
  point: ComputerPoint,
): ComputerTargetError {
  return new ComputerTargetError({
    code: "computer_target_refused",
    message:
      `The desktop refused to deliver ${action} to window ${JSON.stringify(windowId)} at ` +
      `(${point.x}, ${point.y}), so no input was sent. The window is not accepting input at that ` +
      "point: a window's bounds include invisible resize and shadow margins, and the window may " +
      "also have closed since it was listed. Aim nearer the middle of the control, target it by " +
      "label instead of a coordinate, or drop window_id to act on whatever is topmost there.",
  });
}

export function tripleClickUnsupportedError(): ComputerBackendError {
  return new ComputerBackendError(
    "This desktop backend cannot send a triple click. Select the line another way — " +
      "click at its start and shift-click at its end, or use the application's own " +
      "select-all shortcut with computer_press_key.",
  );
}

export function clickGestureUnsupportedError(
  button: "right" | "middle",
  count: 1 | 2 | 3,
): ComputerBackendError {
  return new ComputerBackendError(
    `This desktop backend cannot send a ${button} click with count ${count}. ` +
      "Supported gestures are a left click with count 1-3 and a single right click.",
  );
}

export function activationUnsupportedError(): ComputerBackendError {
  return new ComputerBackendError(
    "This desktop backend cannot bring a window forward. Ask the user to click the window " +
      "they want in front, or aim the action at it with window_id instead.",
  );
}

export function clipboardUnsupportedError(): ComputerBackendError {
  return new ComputerBackendError("This computer backend does not support clipboard access.");
}

export function hasCoordinates(target: ComputerTarget): target is ComputerTarget & ComputerPoint {
  return typeof target.x === "number" && typeof target.y === "number";
}

export function hasLabelFields(target: ComputerTarget): boolean {
  return target.label !== undefined || target.role !== undefined;
}

export function hasSemanticFields(target: ComputerTarget): boolean {
  return hasLabelFields(target) || target.windowId !== undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof ComputerBackendError || error instanceof ComputerTargetError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function withControlEnableTimeout<A>(
  action: Promise<A> | undefined,
): Promise<A | undefined> {
  if (action === undefined) return Promise.resolve(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new ComputerBackendError(
          "Enabling computer control timed out; control stays disabled for this conversation.",
        ),
      );
    }, COMPUTER_CONTROL_ENABLE_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([action, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function withControlTeardownTimeout<A>(action: Promise<A>): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new ComputerBackendError(
          "Computer control teardown timed out waiting on a wedged operation; the in-memory gate stays held.",
        ),
      );
    }, COMPUTER_CONTROL_ENABLE_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([action, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}
