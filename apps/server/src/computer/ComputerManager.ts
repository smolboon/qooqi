import {
  COMPUTER_APP_LIST_MAX_LENGTH,
  COMPUTER_PROVISION_SUMMARY_MAX_LENGTH,
  COMPUTER_TEXT_MAX_LENGTH,
  COMPUTER_WINDOW_LIST_MAX_LENGTH,
  type ComputerAccessibilityTreeResult,
  type ComputerActionResult,
  type ComputerAvailability,
  type ComputerBuildSignature,
  type ComputerCapabilities,
  type ComputerControlMode,
  type ComputerCursorPosition,
  type ComputerGetAuditHistoryInput,
  type ComputerGetAuditHistoryResult,
  type ComputerGetScreenSizeResult,
  type ComputerId,
  type ComputerInputModifier,
  type ComputerLaunchAppResult,
  type ComputerListAppsResult,
  type ComputerListWindowsResult,
  type ComputerPermission,
  type ComputerPoint,
  type ComputerProvisionResult,
  type ComputerRect,
  type ComputerScreenshot,
  type ComputerStatusResult,
  type ComputerTarget,
  type ComputerVerifyStateResult,
  type ComputerWindow,
  type ComputerZoomResult,
  type ThreadComputerState,
} from "@qooqi/contracts";
import { encodeComputerFrame } from "@qooqi/shared/computerFrame";
import { classifyByFrameFlags, FrameTransport, type FrameSink } from "@qooqi/shared/frameTransport";
import { computerApprovalGate } from "./ComputerApprovalGate.ts";
import {
  clampComputerMessage,
  ComputerBackendError,
  type ComputerAgentDialect,
  type ComputerBackend,
  type ComputerBackendActionResult,
  type ComputerBackendState,
  type ComputerBrowserCallResult,
  type ComputerCaptureRequest,
  type ComputerClipboardPayload,
  type ComputerMenuTarget,
  type ComputerStreamFrame,
  type ComputerTextRange,
} from "./ComputerBackend.ts";
import { ComputerControlState } from "./ComputerControlState.ts";
import { ComputerSpaceBroker, ComputerSpaceError } from "./ComputerSpaceBroker.ts";
import {
  assertDesktopOperationActive,
  assertDesktopOperationAdmission,
  desktopDeliveryMode,
  desktopOperationSignal,
  DesktopOperationQueue,
  withDesktopDeliveryMode,
  withoutDesktopCancellation,
} from "./DesktopOperationQueue.ts";
import { ComputerAuditLog, type ComputerAuditEntry } from "./computerAuditLog.ts";
import {
  cuaActionSettleMsOverride,
  markComputerCall,
  timedComputerLeg,
} from "./computerCallContext.ts";
import { ComputerDenylistError, computerDenylistMatch } from "./computerDenylist.ts";
import { topmostWindowAtPoint } from "./computerGeometry.ts";
import {
  createComputerLeaseAndPublishing,
  type ComputerLeaseAndPublishingDeps,
} from "./computerLeaseAndPublishing.ts";
import {
  agentThreadId,
  assertTargetCanUseCoordinates,
  clipboardUnsupportedError,
  clickGestureUnsupportedError,
  COMPUTER_ACTION_SETTLE_MS,
  COMPUTER_FRAME_QUEUE_LIMIT,
  COMPUTER_FRAME_SOCKET_BUDGET_BYTES,
  COMPUTER_LEASE_IDLE_MS,
  COMPUTER_PASTE_RESTORE_MS,
  COMPUTER_WINDOWS_PUBLISH_DEBOUNCE_MS,
  errorMessage,
  keyboardTargetWindow,
  measureScrollTravelFromPng,
  tripleClickUnsupportedError,
  windowNotFoundError,
  withControlTeardownTimeout,
  type ComputerActionObservation,
  type ComputerCapturedWindow,
  type ComputerClickGesture,
  type ComputerEventListener,
  type ComputerManagerOptions,
  type ThreadComputerRuntimeState,
} from "./computerManagerHelpers.ts";
import { createComputerScrollCalibrationRunner } from "./computerScrollCalibrationRunner.ts";
import { createComputerTargetingAndObservation } from "./computerTargetingAndObservation.ts";
import type { ComputerForegroundAuthorization } from "./computerVisibleUse.ts";
import { CursorActivity } from "./cursorActivity.ts";
import { ScrollGearingFile } from "./scrollGearingFile.ts";
import { ComputerTargetError } from "./uiTreeTargeting.ts";
import { describeComputerUiTree } from "./uiTreeText.ts";
import { clampTextToLength } from "./utf8Truncation.ts";
import { boundedLaunchRead, waitForWindow } from "./waitForWindow.ts";

export {
  COMPUTER_ACTION_OBSERVER_SETTLE_QUIET_MS,
  COMPUTER_ACTION_OBSERVER_SETTLE_TIMEOUT_MS,
  COMPUTER_ACTION_SETTLE_MS,
  COMPUTER_CONTROL_ENABLE_TIMEOUT_MS,
  COMPUTER_ERROR_REPUBLISH_DEBOUNCE_MS,
  COMPUTER_FRAME_QUEUE_LIMIT,
  COMPUTER_FRAME_SOCKET_BUDGET_BYTES,
  COMPUTER_LEASE_IDLE_MS,
  COMPUTER_PASTE_RESTORE_MS,
  COMPUTER_WINDOWS_PUBLISH_DEBOUNCE_MS,
  ComputerLeaseError,
  errorMessage,
  loadComputerPersistedState,
  SCROLL_PROBE_PX,
  SCROLL_PROBE_TRIGGER_PX,
  SCROLL_SETTLE_ARRIVAL_MIN_PX,
  SCROLL_SETTLE_ARRIVAL_TOLERANCE,
} from "./computerManagerHelpers.ts";

export type {
  ComputerActionObservation,
  ComputerCapturedWindow,
  ComputerClickGesture,
  ComputerEventListener,
  ComputerManagerOptions,
  ComputerPersistedState,
  ForegroundRestoreInfo,
  ForegroundRestoreStatus,
} from "./computerManagerHelpers.ts";

export class ComputerManager {
  readonly computerId: ComputerId;

  private readonly backend: ComputerBackend;
  private readonly transport: FrameTransport<string, ComputerStreamFrame>;
  private readonly threads = new Map<string, ThreadComputerRuntimeState>();
  private readonly backendUnsubscribe?: () => void;
  private readonly now: () => number;
  private readonly actionSettleMs: number;
  private readonly operations = new DesktopOperationQueue();
  readonly cursorActivity: CursorActivity;
  readonly spaceBroker: ComputerSpaceBroker;
  private streamAttached = false;
  private streamDesired = false;
  private streamEpoch = 0;
  private streamTransition: Promise<void> = Promise.resolve();
  private disposed = false;

  private readonly targeting: ReturnType<typeof createComputerTargetingAndObservation>;
  private readonly leaseAndPublishing: ReturnType<typeof createComputerLeaseAndPublishing>;
  private readonly scrollCalibration: ReturnType<typeof createComputerScrollCalibrationRunner>;

  get agentDialect(): ComputerAgentDialect {
    return this.backend.agentDialect ?? "linux";
  }

  get supportsFocusNeutralSemanticText(): boolean {
    return this.backend.focusNeutralSemanticText === true;
  }

  /** Trusted observations only: resolving visible-use intent never performs IPC. */
  observedAppNames(): readonly string[] {
    return this.targeting.observedAppNames();
  }

  /** Read live because a backend may gain a capability when its missing piece appears; the call is synchronous and cheap. */
  private get backendCapabilities(): ComputerCapabilities {
    return this.backend.capabilities();
  }

  constructor(options: ComputerManagerOptions) {
    this.backend = options.backend;
    this.computerId = options.backend.computerId;
    this.now = options.now ?? Date.now;
    this.actionSettleMs =
      options.actionSettleMs ?? cuaActionSettleMsOverride() ?? COMPUTER_ACTION_SETTLE_MS;
    const leaseIdleMs = options.leaseIdleMs ?? COMPUTER_LEASE_IDLE_MS;
    const windowsPublishDebounceMs =
      options.windowsPublishDebounceMs ?? COMPUTER_WINDOWS_PUBLISH_DEBOUNCE_MS;
    const measureScrollTravel = options.measureScrollTravel ?? measureScrollTravelFromPng;
    const controlState = options.persistedState?.controlState ?? new ComputerControlState();
    const auditLog = new ComputerAuditLog(options.auditLogPath);
    const scrollGearingFile = options.persistedState?.scrollGearing ?? new ScrollGearingFile();

    this.spaceBroker = new ComputerSpaceBroker({
      assertActive: assertDesktopOperationActive,
      readSnapshot: async () => {
        if (!this.backend.listSpaces)
          throw new ComputerSpaceError(
            "computer_spaces_unavailable",
            "This backend does not expose managed Space inventory. Drive an exact existing window in place instead.",
          );
        this.leaseAndPublishing.engageBackend();
        const inventory = await this.backend.listSpaces();
        const windows = await this.targeting.readWindows();
        return { inventory, windows };
      },
    });
    this.cursorActivity = new CursorActivity((text) => {
      this.leaseAndPublishing.setActivity(text);
      return this.backend.setCursorActivity?.(text);
    });
    this.transport =
      options.transport ??
      new FrameTransport<string, ComputerStreamFrame>({
        independentStills: true,
        encode: (computerId, frame) =>
          encodeComputerFrame({
            header: {
              computerId,
              sequence: frame.sequence,
              timestampMs: frame.timestampMs,
              keyframe: frame.keyframe,
              codecConfig: frame.codecConfig,
            },
            payload: frame.data,
          }),
        classify: classifyByFrameFlags,
        queueLimit: COMPUTER_FRAME_QUEUE_LIMIT,
        socketBudgetBytes: COMPUTER_FRAME_SOCKET_BUDGET_BYTES,
        subscriberIdPrefix: "computer-frame-subscriber",
      });

    this.targeting = createComputerTargetingAndObservation({
      backend: this.backend,
      spaceBroker: this.spaceBroker,
      now: this.now,
      actionSettleMs: this.actionSettleMs,
      getAgentDialect: () => this.agentDialect,
      getBackendCapabilities: () => this.backendCapabilities,
      engageBackend: () => this.leaseAndPublishing.engageBackend(),
      canUseBackgroundTarget: () => this.leaseAndPublishing.canUseBackgroundTarget(),
    });

    const leaseDeps: ComputerLeaseAndPublishingDeps = {
      computerId: this.computerId,
      backend: this.backend,
      spaceBroker: this.spaceBroker,
      operations: this.operations,
      cursorActivity: this.cursorActivity,
      controlState,
      auditLog,
      threads: this.threads,
      now: this.now,
      leaseIdleMs,
      windowsPublishDebounceMs,
      initialBackendHealth: options.backend.health(),
      getAgentDialect: () => this.agentDialect,
      getBackendCapabilities: () => this.backendCapabilities,
      isDisposed: () => this.disposed,
      readWindows: (readOptions) => this.targeting.readWindows(readOptions),
      capturePreActionWindowIds: () => this.targeting.capturePreActionWindowIds(),
      runningAppsForDenylist: () => this.targeting.runningAppsForDenylist(),
      assertDrivenAppAllowed: (app) => this.targeting.assertDrivenAppAllowed(app),
      assertWindowInputAllowedWindow: (threadId, window) =>
        this.targeting.assertWindowInputAllowedWindow(threadId, window),
      assertSpaceAppMutationAllowed: (threadId, pid) =>
        this.targeting.assertSpaceAppMutationAllowed(threadId, pid),
      resolveWindowTarget: (threadId, windowId) =>
        this.targeting.resolveWindowTarget(threadId, windowId),
    };
    this.leaseAndPublishing = createComputerLeaseAndPublishing(leaseDeps);

    this.scrollCalibration = createComputerScrollCalibrationRunner({
      backend: this.backend,
      actionSettleMs: this.actionSettleMs,
      scrollGearingFile,
      measureScrollTravel,
      getBackendCapabilities: () => this.backendCapabilities,
      engageBackend: () => this.leaseAndPublishing.engageBackend(),
      withBackgroundProcessControl: (threadId, windowId, action) =>
        this.leaseAndPublishing.withBackgroundProcessControl(threadId, windowId, action),
      getThreadCursor: (threadId) => this.threads.get(threadId)?.cursor,
      readWindows: (readOptions) => this.targeting.readWindows(readOptions),
      resolveScrollPointTarget: (target, threadId) =>
        this.targeting.resolveScrollPointTarget(target, threadId),
      prepareResolvedTarget: (target, threadId) =>
        this.targeting.prepareResolvedTarget(target, threadId),
      injectScoped: (action, target, inject) => this.targeting.injectScoped(action, target, inject),
      settleAfterAction: (windowId) => this.targeting.settleAfterAction(windowId),
      captureFocusedWindow: (maxDimension, captureOptions) =>
        this.targeting.captureFocusedWindow(maxDimension, captureOptions),
      focusedCapturableWindow: (agentFocusOnly) =>
        this.targeting.focusedCapturableWindow(agentFocusOnly),
      windowIdAtActionPoint: (point) => this.targeting.windowIdAtActionPoint(point),
      actionResult: (threadId, action, point, result, windowId) =>
        this.leaseAndPublishing.actionResult(threadId, action, point, result, windowId),
    });

    if (options.backend.onEvent) {
      this.backendUnsubscribe = options.backend.onEvent((event) => {
        if (event.type === "windows-changed") {
          this.targeting.recordWindowsSnapshot(event.windows);
          this.leaseAndPublishing.handleWindowsChanged(event.windows);
        } else if (event.type === "health-changed") {
          this.leaseAndPublishing.handleHealthChanged(event.health);
        } else if (event.type === "capabilities-changed") {
          this.leaseAndPublishing.republishAllThreads();
        } else if (event.type === "desktop-interrupted") {
          // Consent granted before a lock or sleep does not carry across it, so revoking standing grants makes the next mutating call prompt again.
          computerApprovalGate.revokeTaskGrants();
        }
      });
    }
  }

  canActivateControl(threadId: string, generation = 0): boolean {
    return this.leaseAndPublishing.canActivateControl(threadId, generation);
  }

  /** A thread whose control is off records nothing, not even the refusal that stopped it, enforced here rather than trusted to callers. */
  recordComputerAudit(entry: Omit<ComputerAuditEntry, "ts">): void {
    this.leaseAndPublishing.recordComputerAudit(entry);
  }

  getAuditHistory(input: ComputerGetAuditHistoryInput): Promise<ComputerGetAuditHistoryResult> {
    return this.leaseAndPublishing.getAuditHistory(input);
  }

  admitControl(
    threadId: string,
    mode: ComputerControlMode,
    generation = 0,
    explicitInvocation = false,
  ): Promise<boolean> {
    return this.leaseAndPublishing.admitControl(threadId, mode, generation, explicitInvocation);
  }

  canContinueChatControl(threadId: string): boolean {
    return this.leaseAndPublishing.canContinueChatControl(threadId);
  }

  setControlEnabled(
    threadId: string,
    enabled: boolean,
  ): Promise<{ enabled: boolean; generation: number }> {
    return this.leaseAndPublishing.setControlEnabled(threadId, enabled);
  }

  emergencyStopInput(): Promise<void> {
    return this.leaseAndPublishing.emergencyStopInput();
  }

  onEvent(listener: ComputerEventListener): () => void {
    return this.leaseAndPublishing.onEvent(listener);
  }

  async availability(): Promise<ComputerAvailability> {
    this.leaseAndPublishing.engageBackend();
    return await this.backend.availability();
  }

  /** A failed probe answers nothing missing instead of throwing; a backend that cannot be asked is a health problem reported through health. */
  async missingPermissions(): Promise<readonly ComputerPermission[]> {
    try {
      return (await this.backend.missingPermissions?.()) ?? [];
    } catch {
      return [];
    }
  }

  /** On an ad-hoc build the grant may be pinned to a cdhash a rebuild replaced, so Settings shows it on while the backend reports it missing. */
  buildSignature(): ComputerBuildSignature | undefined {
    return this.backend.buildSignature?.();
  }

  async getStatus(): Promise<ComputerStatusResult> {
    // Before first engagement answer from the side-effect-free probe so opening settings never installs or loads compositor code.
    let availability: ComputerAvailability;
    try {
      availability = this.leaseAndPublishing.isBackendEngaged()
        ? await this.backend.availability({ refresh: true })
        : await this.backend.probeAvailability();
    } catch (error) {
      availability = {
        kind: "backend-unavailable",
        message: clampComputerMessage(errorMessage(error), "The computer backend failed."),
      };
    }
    return {
      computerId: this.computerId,
      availability: this.leaseAndPublishing.correctedAvailability(availability),
      health: this.leaseAndPublishing.getBackendHealth(),
      capabilities: this.backendCapabilities,
      provisionable: this.backend.provision !== undefined,
    };
  }

  async provision(): Promise<ComputerProvisionResult> {
    this.leaseAndPublishing.engageBackend();
    if (!this.backend.provision) {
      throw new Error("This desktop backend has nothing to install.");
    }
    // Clamped because compiler and package manager output is uncontrolled and could fail the encode of a successful provision.
    const summary = clampTextToLength(
      await this.backend.provision(),
      COMPUTER_PROVISION_SUMMARY_MAX_LENGTH,
    );
    return { summary, status: await this.getStatus() };
  }

  async listWindows(): Promise<ComputerListWindowsResult> {
    this.leaseAndPublishing.engageBackend();
    const [availability, windows] = await Promise.all([
      this.backend.availability(),
      this.targeting.readWindows(),
    ]);
    return { computerId: this.computerId, windows, availability };
  }

  async getState(
    options: {
      readonly includeScreenshot?: boolean;
      readonly includeText?: boolean;
      readonly includeTree?: boolean;
      readonly windowId?: string;
      readonly expectedWindowTitle?: string;
    } = {},
  ): Promise<ComputerBackendState> {
    if (options.expectedWindowTitle !== undefined && !options.windowId)
      throw new ComputerBackendError("Verifying a window title requires an exact window ID.");
    this.leaseAndPublishing.engageBackend();
    if (options.windowId !== undefined) {
      await this.targeting.assertWindowContentAllowed(options.windowId);
    } else if (
      options.includeScreenshot === true ||
      ((options.includeTree === true || options.includeText === true) &&
        this.agentDialect !== "macos")
    ) {
      const denied = await this.targeting.deniedVisibleWindow();
      if (denied) throw new ComputerDenylistError(denied.match.app, denied.match.matched);
    }
    // Availability rides along so the primary perception tool can report a withheld OS grant and trigger the setup card.
    const [state, availability] = await Promise.all([
      this.backend.getState({
        ...(options.includeScreenshot !== undefined
          ? { includeScreenshot: options.includeScreenshot }
          : {}),
        includeTree: options.includeTree ?? options.includeText === true,
        ...(options.windowId ? { windowId: options.windowId } : {}),
        ...(options.expectedWindowTitle !== undefined
          ? { expectedWindowTitle: options.expectedWindowTitle }
          : {}),
      }),
      this.backend.availability(),
    ]);
    if (options.windowId)
      await this.leaseAndPublishing.refreshInputPause(options.windowId, state.windows);
    const inputPause = this.leaseAndPublishing.getInputPause(options.windowId);
    const withAvailability = {
      ...state,
      availability: this.leaseAndPublishing.correctedAvailability(availability),
      ...(inputPause ? { inputPause } : {}),
    };
    if (options.includeText !== true || !withAvailability.root) return withAvailability;
    return {
      ...withAvailability,
      text: describeComputerUiTree(withAvailability.root),
    };
  }

  captureScreenshot(request: ComputerCaptureRequest): Promise<ComputerScreenshot> {
    return this.targeting.captureScreenshot(request);
  }

  waitForSettle(
    windowId: string,
    timeoutMs: number,
  ): Promise<{
    readonly settled: boolean;
    readonly waitedMs: number;
    readonly eventsSeen?: number;
    readonly mode: "observer" | "fixed";
  }> {
    return this.targeting.waitForSettle(windowId, timeoutMs);
  }

  captureFocusedWindow(
    maxDimension?: number,
    options: { readonly agentFocusOnly?: boolean } = {},
  ): Promise<ComputerCapturedWindow> {
    return this.targeting.captureFocusedWindow(maxDimension, options);
  }

  captureActionScreenshot(
    windowIdHint?: string,
    actionPoint?: ComputerPoint,
    threadId?: string,
    settle = true,
    followOpenedWindow?: (capture: ComputerCapturedWindow) => boolean,
  ): Promise<ComputerActionObservation | undefined> {
    return this.targeting.captureActionScreenshot(
      windowIdHint,
      actionPoint,
      threadId,
      settle,
      followOpenedWindow,
    );
  }

  async getScreenSize(): Promise<ComputerGetScreenSizeResult> {
    this.leaseAndPublishing.engageBackend();
    const [availability, screenSize] = await Promise.all([
      this.backend.availability(),
      this.backend.getScreenSize(),
    ]);
    return { computerId: this.computerId, screenSize, availability };
  }

  async launchApp(
    threadId: string | undefined,
    app: string,
    args: readonly string[] = [],
    waitForWindowMs = 0,
    options?: { readonly hidden?: boolean },
  ): Promise<ComputerLaunchAppResult> {
    return this.leaseAndPublishing.withBackgroundAppControl(threadId, app, async () => {
      markComputerCall("computer_launch_app");
      assertDesktopOperationActive();
      this.targeting.assertDrivenAppAllowed(app);
      this.spaceBroker.assertNativeLaunchAllowed(agentThreadId(threadId));
      let result = await timedComputerLeg("dispatch", () =>
        this.backend.launchApp(app, args, options),
      );
      const owner = agentThreadId(threadId);
      if (
        result.focusChangedDuringLaunch === true &&
        owner &&
        desktopDeliveryMode() !== "foreground"
      ) {
        this.leaseAndPublishing.recordLaunchFocusInputPause(owner, result);
      }
      this.leaseAndPublishing.emitAction(threadId, "computer_launch_app");
      const deadline = performance.now() + Math.min(waitForWindowMs, 2_000);
      const checkReadiness =
        !result.window && result.windowStatus !== "no_usable_window" && waitForWindowMs > 0;
      let observedWindows: readonly ComputerWindow[] | undefined;
      if (checkReadiness) {
        const readiness = await waitForWindow(
          async () => {
            observedWindows = await this.targeting.readWindows({ fresh: true });
            return observedWindows;
          },
          app,
          waitForWindowMs,
          desktopOperationSignal(),
          {
            ...(result.pid !== undefined ? { pid: result.pid } : {}),
            ...(this.backend.checkInputReady
              ? { checkInputReady: (windowId: string) => this.backend.checkInputReady!(windowId) }
              : {}),
          },
        ).catch(() => {
          assertDesktopOperationActive();
          return {
            window: null,
            windowStatus: "no_usable_window" as const,
            windowReason: "input_unavailable" as const,
          };
        });
        result = { ...result, ...readiness };
      }
      const remainingMs = Math.floor(deadline - performance.now());
      if (
        remainingMs > 0 &&
        (!checkReadiness || observedWindows !== undefined) &&
        !options?.hidden &&
        !result.window &&
        result.windowStatus === "no_usable_window" &&
        (result.windowReason === "input_unavailable" || result.windowReason === "ambiguous") &&
        this.agentDialect === "macos" &&
        result.pid !== undefined &&
        /^[a-zA-Z][\w-]*(\.[\w-]+)+$/.test(app)
      ) {
        const visible = await this.observeVisibleLaunchWindow(
          app,
          result.pid,
          observedWindows,
          remainingMs,
        );
        if (visible) result = { ...result, visibleWindowObserved: true };
      }
      return {
        ...result,
        windowStatus: result.windowStatus ?? (result.window ? "ready" : "not_checked"),
      };
    });
  }

  private observeVisibleLaunchWindow(
    bundleId: string,
    pid: number,
    observedWindows: readonly ComputerWindow[] | undefined,
    timeoutMs: number,
  ): Promise<boolean> {
    return boundedLaunchRead(
      async (signal) => {
        const windows = observedWindows ?? (await this.backend.listWindows({ fresh: true }));
        const candidates = windows.filter(
          (window) =>
            window.pid === pid &&
            window.visible &&
            !window.minimized &&
            window.onCurrentSpace === true &&
            !computerDenylistMatch({ name: window.appName }),
        );
        if (!candidates.length) return false;
        signal.throwIfAborted();
        const {
          apps,
          windows: visible,
          truncated,
          availability,
        } = await this.getAccessibilityTree();
        const requested = bundleId.toLowerCase();
        const owners = apps.filter(
          (entry) => entry.pid === pid || entry.bundleId?.toLowerCase() === requested,
        );
        const owner = owners[0];
        if (
          truncated ||
          availability.kind !== "available" ||
          owners.length !== 1 ||
          owner?.pid !== pid ||
          owner.bundleId?.toLowerCase() !== requested ||
          computerDenylistMatch(owner)
        )
          return false;
        return candidates.some((window) =>
          visible.some((row) => row.id === window.id && row.pid === pid && row.onScreen !== false),
        );
      },
      timeoutMs,
      desktopOperationSignal(),
      false,
    );
  }

  async listApps(): Promise<ComputerListAppsResult> {
    this.leaseAndPublishing.engageBackend();
    const listApps = this.backend.listApps?.bind(this.backend);
    if (!listApps) throw new ComputerBackendError("This backend cannot enumerate applications.");
    const [availability, apps] = await Promise.all([this.backend.availability(), listApps()]);
    return { computerId: this.computerId, apps, availability };
  }

  async resolveBundleWindow(
    bundleId: string,
    windowTitle?: string,
    preferAppWindow = false,
  ): Promise<string> {
    this.targeting.assertDrivenAppAllowed(bundleId);
    const [windows, inventory] = await Promise.all([
      this.targeting.readWindows({ fresh: true, requireComplete: true }),
      this.getAccessibilityTree(),
    ]);
    const { apps, availability } = inventory;
    if (availability.kind !== "available") {
      throw new ComputerBackendError(
        "message" in availability ? availability.message : "Computer control is unavailable.",
        { setupRequired: availability.kind === "permission-required" },
      );
    }
    if (this.agentDialect !== "macos") {
      throw new ComputerBackendError("Selecting a running app by bundle_id requires macOS.");
    }
    const requestedId = bundleId.toLowerCase();
    const owners = apps.filter((app) => app.bundleId?.toLowerCase() === requestedId);
    const ownerPids = new Set(owners.map((app) => app.pid));
    const identities = apps.filter((app) => ownerPids.has(app.pid));
    const candidates = windows.filter(
      (window) => window.pid !== undefined && ownerPids.has(window.pid),
    );
    // Refuse protected identities before printing a candidate title, even on an incomplete inventory.
    for (const app of identities) {
      const denied = computerDenylistMatch(app);
      if (denied) throw new ComputerDenylistError(denied.app, denied.matched);
    }
    for (const window of candidates)
      this.targeting.assertDrivenAppAllowed(window.appName ?? window.id);
    if (
      inventory.truncated ||
      apps.length >= COMPUTER_APP_LIST_MAX_LENGTH ||
      inventory.windows.length >= COMPUTER_WINDOW_LIST_MAX_LENGTH ||
      windows.length >= COMPUTER_WINDOW_LIST_MAX_LENGTH ||
      identities.length !== owners.length
    ) {
      throw new ComputerTargetError({
        code: "computer_target_ambiguous",
        message:
          "Desktop inventory could not establish a unique bundle identity. Check computer_list_windows for an exact window_id.",
      });
    }
    const matches =
      windowTitle === undefined
        ? candidates
        : candidates.filter((window) => window.title === windowTitle);
    if (matches.length === 0) {
      throw new ComputerTargetError({
        code: "computer_target_not_found",
        message:
          windowTitle === undefined
            ? "No window was observed for the requested running bundle. Check computer_list_windows."
            : "No window matched that exact title in the requested running bundle. Check computer_list_windows.",
      });
    }
    if (owners.length !== 1 || matches.length !== 1) {
      const owner = owners[0];
      if (preferAppWindow && windowTitle === undefined && owners.length === 1 && owner) {
        assertDesktopOperationActive();
        const appWindow = await this.backend.readAppWindow?.(owner.pid, bundleId);
        assertDesktopOperationActive();
        if (appWindow !== undefined && matches.some((window) => window.id === appWindow))
          return appWindow;
      }
      const ids = matches.slice(0, 8).map(({ id, title }) => ({ id, title }));
      throw new ComputerTargetError({
        code: "computer_target_ambiguous",
        message: `Choose an exact window_id for this bundle. Observed windows: ${JSON.stringify(ids)}`,
      });
    }
    return matches[0]!.id;
  }

  async setWindowFrame(
    threadId: string | undefined,
    windowId: string,
    frame: ComputerRect,
  ): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.withBackgroundProcessControl(threadId, windowId, async () => {
      const setter = this.backend.setWindowFrame?.bind(this.backend);
      if (!setter) throw new ComputerBackendError("This backend cannot move or resize windows.");
      const target = await this.targeting.resolveWindowTarget(threadId, windowId);
      if (target.pid !== undefined)
        await this.targeting.assertSpaceAppMutationAllowed(threadId, target.pid);
      const result = await timedComputerLeg("dispatch", () => setter(windowId, frame));
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_set_window_frame",
        undefined,
        result,
        windowId,
      );
    });
  }

  async invokeMenu(
    threadId: string | undefined,
    target: ComputerMenuTarget,
    path: readonly string[],
    authorization?: ComputerForegroundAuthorization,
  ): Promise<ComputerActionResult> {
    let nativeOwnsRestore = false;
    return this.withForegroundRestore(
      threadId,
      (previousWindowId) =>
        withDesktopDeliveryMode("foreground", async () => {
          nativeOwnsRestore =
            "bundleId" in target && this.backend.supportsForegroundAppMenu === true;
          const invoke = this.backend.invokeMenu?.bind(this.backend);
          if (!invoke) throw new ComputerBackendError("This backend cannot invoke menu items.");
          if ("windowId" in target) {
            const window = await this.targeting.resolveWindowTarget(threadId, target.windowId);
            if (window.pid !== undefined)
              await this.targeting.assertSpaceAppMutationAllowed(threadId, window.pid);
            const result = await timedComputerLeg("dispatch", () =>
              invoke({ windowId: target.windowId }, path),
            );
            return this.leaseAndPublishing.actionResult(
              threadId,
              "computer_invoke_menu",
              undefined,
              result,
              target.windowId,
            );
          }
          const resolved = await timedComputerLeg("resolve", () =>
            this.targeting.resolveMenuAppTarget(target),
          );
          const consentKey =
            "app" in target ? target.app : (resolved.name ?? `pid ${resolved.pid}`);
          this.targeting.assertDrivenAppAllowed(consentKey);
          if (agentThreadId(threadId) !== undefined) {
            const denied = await this.targeting.deniedMatchForPid(
              resolved.pid,
              resolved.name,
              resolved.bundleId,
            );
            if (denied) throw new ComputerDenylistError(denied.app, denied.matched);
          }
          await this.targeting.assertSpaceAppMutationAllowed(threadId, resolved.pid);
          const result = await timedComputerLeg("dispatch", () =>
            invoke(
              {
                pid: resolved.pid,
                ...(nativeOwnsRestore && resolved.bundleId
                  ? { foregroundBundle: resolved.bundleId, previousWindowId }
                  : {}),
              },
              path,
            ),
          );
          return this.leaseAndPublishing.actionResult(
            threadId,
            "computer_invoke_menu",
            undefined,
            result,
          );
        }),
      authorization,
      () => nativeOwnsRestore,
    );
  }

  async setWindowMinimized(
    threadId: string | undefined,
    windowId: string,
    minimized: boolean,
  ): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.withBackgroundProcessControl(threadId, windowId, async () => {
      const setter = this.backend.setWindowMinimized?.bind(this.backend);
      if (!setter)
        throw new ComputerBackendError("This backend cannot minimize or restore windows.");
      const target = await this.targeting.resolveWindowTarget(threadId, windowId);
      if (target.pid !== undefined)
        await this.targeting.assertSpaceAppMutationAllowed(threadId, target.pid);
      const result = await timedComputerLeg("dispatch", () => setter(windowId, minimized));
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_set_window_minimized",
        undefined,
        result,
        windowId,
      );
    });
  }

  async setAppVisibility(
    threadId: string | undefined,
    pid: number,
    hidden: boolean,
  ): Promise<ComputerActionResult & { readonly note?: string }> {
    return this.leaseAndPublishing.withDesktopControl(threadId, async () => {
      const setter = this.backend.setAppVisibility?.bind(this.backend);
      if (!setter)
        throw new ComputerBackendError("This backend cannot hide or unhide applications.");
      const named = await timedComputerLeg("resolve", async () => {
        const listApps = this.backend.listApps?.bind(this.backend);
        if (!listApps) return undefined;
        const apps = await listApps().catch(() => undefined);
        return apps?.find((app) => app.pid === pid && app.running)?.name;
      });
      this.targeting.assertDrivenAppAllowed(named ?? `pid ${pid}`);
      if (agentThreadId(threadId) !== undefined) {
        const denied = await this.targeting.deniedMatchForPid(pid, named);
        if (denied) throw new ComputerDenylistError(denied.app, denied.matched);
      }
      await this.targeting.assertSpaceAppMutationAllowed(threadId, pid);
      const result = await timedComputerLeg("dispatch", () => setter(pid, hidden));
      const base = this.leaseAndPublishing.actionResult(
        threadId,
        "computer_set_app_visibility",
        undefined,
        result,
      );
      // Unhiding an app with no windows shows nothing, so add a note when the last listing holds none for this pid; an absent listing earns none.
      if (hidden || !this.targeting.hasLastKnownWindowIds()) return base;
      if (this.targeting.hasLastKnownWindowForPid(pid)) return base;
      return {
        ...base,
        note:
          "This app has no window in the last desktop listing, so the unhide had nothing to show. " +
          "Create a window with the app-level computer_invoke_menu (name the app or pid, e.g. " +
          '["File", "New Window"]), or bind the driver-owned headless browser with ' +
          "computer_browser_prepare and computer_browser_state.",
      };
    });
  }

  async verifyState(
    windowId: string,
    expect: readonly Record<string, unknown>[],
  ): Promise<ComputerVerifyStateResult> {
    this.leaseAndPublishing.engageBackend();
    const verify = this.backend.verifyState?.bind(this.backend);
    if (!verify) throw new ComputerBackendError("This backend cannot verify window state.");
    await this.targeting.assertScopedWindowReadable(windowId);
    return verify(windowId, expect);
  }

  async zoomWindow(windowId: string, region: ComputerRect): Promise<ComputerZoomResult> {
    this.leaseAndPublishing.engageBackend();
    const zoom = this.backend.zoomWindow?.bind(this.backend);
    if (!zoom) throw new ComputerBackendError("This backend cannot capture zoomed regions.");
    await this.targeting.assertScopedWindowReadable(windowId);
    return zoom(windowId, region);
  }

  async killApp(threadId: string | undefined, windowId: string): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.withBackgroundProcessControl(threadId, windowId, async () => {
      const kill = this.backend.killApp?.bind(this.backend);
      if (!kill) throw new ComputerBackendError("This backend cannot terminate applications.");
      const windows = await timedComputerLeg("resolve", () => this.targeting.readWindows());
      const target = windows.find((candidate) => candidate.id === windowId);
      if (!target?.pid) throw windowNotFoundError(windowId);
      await this.targeting.admitWindowTarget(threadId, target);
      await this.targeting.assertSpaceAppMutationAllowed(threadId, target.pid);
      const result = await timedComputerLeg("dispatch", () => kill(target.pid!));
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_kill_app",
        undefined,
        result,
        windowId,
      );
    });
  }

  async getAccessibilityTree(windowId?: string): Promise<ComputerAccessibilityTreeResult> {
    this.leaseAndPublishing.engageBackend();
    const read = this.backend.getAccessibilityTree?.bind(this.backend);
    if (!read) throw new ComputerBackendError("This backend cannot read the desktop inventory.");
    if (windowId !== undefined) await this.targeting.assertScopedWindowReadable(windowId);
    const [availability, snapshot] = await Promise.all([
      this.backend.availability(),
      read(windowId),
    ]);
    return {
      computerId: this.computerId,
      ...snapshot,
      ...(windowId !== undefined ? { windowId } : {}),
      availability,
    };
  }

  async getCursorPosition(windowId?: string): Promise<ComputerCursorPosition> {
    this.leaseAndPublishing.engageBackend();
    const read = this.backend.getCursorPosition?.bind(this.backend);
    if (!read) throw new ComputerBackendError("This backend cannot read the cursor position.");
    if (windowId !== undefined) await this.targeting.assertScopedWindowReadable(windowId);
    const [availability, point] = await Promise.all([this.backend.availability(), read(windowId)]);
    return { computerId: this.computerId, ...point, availability };
  }

  getThreadState(threadId: string): Promise<ThreadComputerState> {
    return this.leaseAndPublishing.getThreadState(threadId);
  }

  async withUserPointTarget<A>(
    point: ComputerPoint,
    action: (target: ComputerTarget) => Promise<A>,
  ): Promise<A> {
    assertDesktopOperationAdmission();
    return this.operations.run(async () => {
      if (this.agentDialect !== "macos") return action(point);
      this.leaseAndPublishing.engageBackend();
      const window = topmostWindowAtPoint(await this.targeting.readWindows(), point);
      if (!window)
        throw new ComputerTargetError({
          code: "computer_target_not_found",
          message: "No exact window is available at this point.",
        });
      const image = await this.backend.captureScreenshot({
        kind: "window",
        windowId: window.id,
      });
      return action({
        ...point,
        windowId: window.id,
        observedWindowBounds: image.region,
      } as ComputerTarget);
    });
  }

  async click(
    threadId: string | undefined,
    target: ComputerTarget,
    modifiers?: readonly ComputerInputModifier[],
    gesture?: ComputerClickGesture,
  ): Promise<ComputerActionResult> {
    return await this.pointerClick(threadId, target, modifiers, gesture);
  }

  async doubleClick(
    threadId: string | undefined,
    target: ComputerTarget,
    modifiers?: readonly ComputerInputModifier[],
  ): Promise<ComputerActionResult> {
    return await this.click(threadId, target, modifiers, { count: 2 });
  }

  async tripleClick(
    threadId: string | undefined,
    target: ComputerTarget,
    modifiers?: readonly ComputerInputModifier[],
  ): Promise<ComputerActionResult> {
    return await this.click(threadId, target, modifiers, { count: 3 });
  }

  async rightClick(
    threadId: string | undefined,
    target: ComputerTarget,
    modifiers?: readonly ComputerInputModifier[],
  ): Promise<ComputerActionResult> {
    return await this.click(threadId, target, modifiers, { button: "right" });
  }

  private async pointerClick(
    threadId: string | undefined,
    target: ComputerTarget,
    modifiers: readonly ComputerInputModifier[] | undefined,
    gesture: ComputerClickGesture | undefined,
  ): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.withBackgroundProcessControl(
      threadId,
      target.windowId,
      async () => {
        markComputerCall("computer_click");
        const inject = this.clickInjector(gesture);
        const resolved = await timedComputerLeg("resolve", () =>
          this.targeting.resolvePointTarget(target, threadId),
        );
        await timedComputerLeg("resolve", () =>
          this.targeting.prepareResolvedTarget(resolved, threadId),
        );
        const semantic = resolved.semantic;
        if (
          (gesture?.button ?? "left") === "left" &&
          (gesture?.count ?? 1) === 1 &&
          !modifiers?.length &&
          semantic !== undefined &&
          this.backend.supportsAction?.(semantic, "AXPress")
        ) {
          assertDesktopOperationActive();
          // An uncertain AX press must never fall through to a coordinate click, since toggles could run twice.
          const nativeAction = this.backend.agentDialect === "macos" ? "AXPress" : "press";
          const result = await timedComputerLeg("dispatch", () =>
            this.backend.performAction(semantic, nativeAction),
          );
          return this.leaseAndPublishing.actionResult(
            threadId,
            "computer_click",
            resolved.point,
            result,
            resolved.windowId,
          );
        }
        assertTargetCanUseCoordinates(target);
        const result = await this.targeting.injectScoped("computer_click", resolved, () =>
          inject(resolved.point, resolved.windowId, modifiers),
        );
        return this.leaseAndPublishing.actionResult(
          threadId,
          "computer_click",
          resolved.point,
          result,
          resolved.windowId,
        );
      },
    );
  }

  /** A triple click is refused rather than approximated, because three separate clicks are three carets, not a line selection. */
  private clickInjector(
    gesture: ComputerClickGesture | undefined,
  ): (
    point: ComputerPoint,
    windowId: string | undefined,
    modifiers: readonly ComputerInputModifier[] | undefined,
  ) => Promise<ComputerBackendActionResult | void> {
    const button = gesture?.button ?? "left";
    const count = gesture?.count ?? 1;
    if (button === "left") {
      if (count === 1) {
        return (point, windowId, modifiers) => this.backend.click(point, windowId, modifiers);
      }
      if (count === 2) {
        return (point, windowId, modifiers) => this.backend.doubleClick(point, windowId, modifiers);
      }
      const tripleClick = this.backend.tripleClick?.bind(this.backend);
      if (!tripleClick) throw tripleClickUnsupportedError();
      return (point, windowId, modifiers) => tripleClick(point, windowId, modifiers);
    }
    if (button === "right" && count === 1) {
      return (point, windowId, modifiers) => this.backend.rightClick(point, windowId, modifiers);
    }
    throw clickGestureUnsupportedError(button, count);
  }

  activateWindow(
    threadId: string | undefined,
    windowId: string,
    authorization?: ComputerForegroundAuthorization,
  ): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.activateWindow(threadId, windowId, authorization);
  }

  foregroundWithRestore(
    threadId: string | undefined,
    windowId: string,
    input?: () => Promise<unknown>,
    authorization?: ComputerForegroundAuthorization,
  ): Promise<ComputerActionResult & { readonly note?: string }> {
    return this.leaseAndPublishing.foregroundWithRestore(threadId, windowId, input, authorization);
  }

  withForegroundRestore<T>(
    threadId: string | undefined,
    action: (previousWindowId: string | null) => Promise<T>,
    authorization?: ComputerForegroundAuthorization,
    nativeOwnsRestore?: () => boolean,
  ): Promise<T> {
    return this.leaseAndPublishing.withForegroundRestore(
      threadId,
      action,
      authorization,
      nativeOwnsRestore,
    );
  }

  async moveCursor(
    threadId: string | undefined,
    target: ComputerTarget,
  ): Promise<ComputerActionResult> {
    assertTargetCanUseCoordinates(target);
    return this.leaseAndPublishing.withBackgroundProcessControl(
      threadId,
      target.windowId,
      async () => {
        const resolved = await timedComputerLeg("resolve", () =>
          this.targeting.resolvePointTarget(target, threadId),
        );
        await timedComputerLeg("resolve", () => this.targeting.revealTarget(resolved));
        const result = await this.targeting.injectScoped("computer_move_cursor", resolved, () =>
          this.backend.moveCursor(resolved.point, resolved.windowId),
        );
        return this.leaseAndPublishing.actionResult(
          threadId,
          "computer_move_cursor",
          resolved.point,
          result,
          resolved.windowId,
        );
      },
    );
  }

  async drag(
    threadId: string | undefined,
    from: ComputerTarget,
    to: ComputerTarget,
    durationMs = 250,
  ): Promise<ComputerActionResult> {
    assertTargetCanUseCoordinates(from);
    assertTargetCanUseCoordinates(to);
    return this.leaseAndPublishing.withDesktopControl(threadId, async () => {
      const [resolvedFrom, resolvedTo] = await timedComputerLeg("resolve", () =>
        Promise.all([
          this.targeting.resolvePointTarget(from, threadId),
          this.targeting.resolvePointTarget(to, threadId),
        ]),
      );
      const grabbed = resolvedFrom.windowId ? resolvedFrom : resolvedTo;
      await timedComputerLeg("resolve", () =>
        this.targeting.prepareResolvedTarget(grabbed, threadId),
      );
      const result = await this.targeting.injectScoped("computer_drag", grabbed, () =>
        this.backend.drag(resolvedFrom.point, resolvedTo.point, durationMs, resolvedFrom.windowId),
      );
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_drag",
        resolvedTo.point,
        result,
        resolvedTo.windowId ?? resolvedFrom.windowId,
      );
    });
  }

  scroll(
    threadId: string | undefined,
    target: ComputerTarget | null,
    deltaX: number,
    deltaY: number,
  ): Promise<ComputerActionResult> {
    return this.scrollCalibration.scroll(threadId, target, deltaX, deltaY);
  }

  scrollCalibrated(
    threadId: string | undefined,
    target: ComputerTarget | null,
    deltaX: number,
    deltaY: number,
    options: {
      readonly observe: boolean;
      readonly modifiers?: readonly ComputerInputModifier[];
    },
  ): Promise<{
    readonly result: ComputerActionResult;
    readonly observation?: ComputerActionObservation;
  }> {
    return this.scrollCalibration.scrollCalibrated(threadId, target, deltaX, deltaY, options);
  }

  async typeText(
    threadId: string | undefined,
    text: string,
    windowId?: string,
  ): Promise<ComputerActionResult> {
    if (this.supportsFocusNeutralSemanticText && windowId) {
      try {
        return await this.typeTextAt(threadId, text, { windowId });
      } catch (error) {
        // When resolution fails (a rich editor missing from a truncated tree), send the whole string via typeText, not one key press per character.
        if (!(error instanceof ComputerTargetError) || !error.unresolvedTextControl) throw error;
      }
      return this.leaseAndPublishing.withBackgroundProcessControl(threadId, windowId, async () => {
        const result = await this.targeting.runKeyboardDispatch(threadId, windowId, () =>
          this.backend.typeText(text, windowId),
        );
        return this.leaseAndPublishing.actionResult(
          threadId,
          "computer_type_text",
          undefined,
          result,
          windowId,
        );
      });
    }
    return this.leaseAndPublishing.withDesktopControl(threadId, async () => {
      const result = await this.targeting.runKeyboardDispatch(threadId, windowId, () =>
        this.backend.typeText(text, windowId),
      );
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_type_text",
        undefined,
        result,
        windowId,
      );
    });
  }

  async typeTextAt(
    threadId: string | undefined,
    text: string,
    target: ComputerTarget,
    options?: { readonly exactLabel?: boolean },
  ): Promise<ComputerActionResult> {
    if (!this.supportsFocusNeutralSemanticText) {
      throw new ComputerBackendError(
        "This computer backend cannot guarantee focus-neutral semantic text input.",
      );
    }
    if (!target.windowId) {
      throw new ComputerBackendError("Focus-neutral text input requires an exact target window.");
    }
    const windowId = target.windowId;
    return this.leaseAndPublishing.withBackgroundWindowControl(threadId, windowId, async () => {
      const resolved = await timedComputerLeg("resolve", () =>
        this.targeting.resolveSemanticTarget(target, true, options?.exactLabel),
      );
      assertDesktopOperationActive();
      const result = await timedComputerLeg("dispatch", () =>
        this.backend.typeText(text, windowId, resolved),
      );
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_type_text",
        resolved.point,
        result,
        windowId,
      );
    });
  }

  async pressKey(
    threadId: string | undefined,
    key: string,
    windowId?: string,
    target?: ComputerTarget,
  ): Promise<ComputerActionResult> {
    const exactWindow = keyboardTargetWindow(windowId, target);
    return this.leaseAndPublishing.withBackgroundProcessControl(threadId, exactWindow, async () => {
      const resolved = target
        ? await this.targeting.resolveSemanticTarget(
            { ...target, ...(exactWindow ? { windowId: exactWindow } : {}) },
            true,
          )
        : undefined;
      const result = await this.targeting.runKeyboardDispatch(threadId, exactWindow, () =>
        this.backend.pressKey(key, exactWindow, resolved),
      );
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_press_key",
        resolved?.point,
        result,
        exactWindow,
      );
    });
  }

  async hotkey(
    threadId: string | undefined,
    keys: readonly string[],
    windowId?: string,
    target?: ComputerTarget,
  ): Promise<ComputerActionResult> {
    const exactWindow = keyboardTargetWindow(windowId, target);
    return this.leaseAndPublishing.withBackgroundProcessControl(threadId, exactWindow, async () => {
      const resolved = target
        ? await this.targeting.resolveSemanticTarget(
            { ...target, ...(exactWindow ? { windowId: exactWindow } : {}) },
            true,
          )
        : undefined;
      const result = await this.targeting.runKeyboardDispatch(threadId, exactWindow, () =>
        this.backend.hotkey(keys, exactWindow, resolved),
      );
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_press_key",
        resolved?.point,
        result,
        exactWindow,
      );
    });
  }

  /** Reading takes the lease because the clipboard is one shared slot and a read from a second thread would race the owner's write. */
  async readClipboard(threadId: string | undefined): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.withDesktopControl(threadId, async () => {
      const read = this.backend.readClipboard?.bind(this.backend);
      if (!read) throw clipboardUnsupportedError();
      const value = await timedComputerLeg("dispatch", read);
      // value is contract-bounded well below the backend's byte cap, so an oversized read must not escape through the unvalidated MCP result path.
      if (value.length > COMPUTER_TEXT_MAX_LENGTH) {
        throw new ComputerBackendError(
          `The desktop clipboard holds ${value.length} characters of text, more than the ${COMPUTER_TEXT_MAX_LENGTH} this tool returns.`,
        );
      }
      return this.leaseAndPublishing.actionResult(threadId, "computer_read_clipboard", undefined, {
        value,
      });
    });
  }

  async writeClipboard(threadId: string | undefined, text: string): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.withDesktopControl(threadId, async () => {
      const write = this.backend.writeClipboard?.bind(this.backend);
      if (!write) throw clipboardUnsupportedError();
      await timedComputerLeg("dispatch", () => write(text));
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_write_clipboard",
        undefined,
        undefined,
      );
    });
  }

  async paste(
    threadId: string | undefined,
    content: string | ComputerClipboardPayload,
    windowId?: string,
  ): Promise<ComputerActionResult & { readonly clipboardRestored: boolean }> {
    return this.leaseAndPublishing.withDesktopControl(threadId, async () => {
      const payload = typeof content === "string" ? { text: content } : content;
      await timedComputerLeg("resolve", () =>
        this.targeting.prepareKeyboardTarget(windowId, threadId),
      );
      const prepare = this.backend.prepareClipboardPaste?.bind(this.backend);
      let restore: () => Promise<boolean>;
      if (prepare) {
        restore = await timedComputerLeg("dispatch", () => prepare(payload));
      } else {
        const read = this.backend.readClipboard?.bind(this.backend);
        const write = this.backend.writeClipboard?.bind(this.backend);
        if (!read || !write || !("text" in payload)) throw clipboardUnsupportedError();
        const previous = await timedComputerLeg("dispatch", () =>
          read().catch(() => {
            throw new ComputerBackendError(
              "Cannot preserve the current clipboard; no paste was sent. Use direct text input.",
            );
          }),
        );
        await timedComputerLeg("dispatch", () => write(payload.text));
        restore = async () => {
          if ((await read()) !== payload.text) return false;
          await write(previous);
          return true;
        };
      }
      let restored = false;
      let result: ComputerBackendActionResult | void;
      try {
        result = await this.targeting.runKeyboardDispatch(threadId, windowId, () =>
          this.backend.hotkey(
            this.agentDialect === "macos" ? ["meta", "v"] : ["ctrl", "v"],
            windowId,
          ),
        );
      } finally {
        // Restore runs even if the shortcut did not dispatch, otherwise the payload leaks into the human's next paste.
        await withoutDesktopCancellation(async () => {
          await timedComputerLeg(
            "settle",
            () =>
              new Promise<void>((resolve) => {
                setTimeout(resolve, COMPUTER_PASTE_RESTORE_MS);
              }),
          );
          restored = await restore().then(
            (value) => value,
            () => false,
          );
        });
      }
      return {
        ...this.leaseAndPublishing.actionResult(
          threadId,
          "computer_paste",
          undefined,
          result,
          windowId,
        ),
        clipboardRestored: restored,
      };
    });
  }

  async setValue(
    threadId: string | undefined,
    target: ComputerTarget,
    value: string,
    options?: { readonly exactLabel?: boolean },
  ): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.withSemanticControl(threadId, target.windowId, async () => {
      const resolved = await this.targeting.prepareSemanticDispatch(
        target,
        threadId,
        false,
        options?.exactLabel,
      );
      const result = await timedComputerLeg("dispatch", () =>
        this.backend.setValue(resolved, value),
      );
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_set_value",
        resolved.point,
        result,
        resolved.node.windowId ?? undefined,
      );
    });
  }

  async performAction(
    threadId: string | undefined,
    target: ComputerTarget,
    action: string,
    options?: { readonly exactLabel?: boolean },
  ): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.withBackgroundProcessControl(
      threadId,
      target.windowId,
      async () => {
        const resolved = await this.targeting.prepareSemanticDispatch(
          target,
          threadId,
          false,
          options?.exactLabel,
        );
        const result = await timedComputerLeg("dispatch", () =>
          this.backend.performAction(resolved, action),
        );
        return this.leaseAndPublishing.actionResult(
          threadId,
          "computer_perform_action",
          resolved.point,
          result,
          resolved.node.windowId ?? undefined,
        );
      },
    );
  }

  async selectText(
    threadId: string | undefined,
    target: ComputerTarget,
    range: ComputerTextRange,
  ): Promise<ComputerActionResult> {
    return this.leaseAndPublishing.withSemanticControl(threadId, target.windowId, async () => {
      const resolved = await this.targeting.prepareSemanticDispatch(target, threadId, true);
      const result = await timedComputerLeg("dispatch", () =>
        this.backend.selectText(resolved, range),
      );
      return this.leaseAndPublishing.actionResult(
        threadId,
        "computer_select_text",
        resolved.point,
        result,
        resolved.node.windowId ?? undefined,
      );
    });
  }

  withAgentActivity<A>(
    threadId: string,
    action: () => Promise<A>,
    signal?: AbortSignal,
    turnId?: string,
    operationKey?: string,
  ): Promise<A> {
    return this.leaseAndPublishing.withAgentActivity(
      threadId,
      action,
      signal,
      turnId,
      operationKey,
    );
  }

  get supportsBrowser(): boolean {
    return this.backend.browser !== undefined;
  }

  async browserCall(
    threadId: string,
    turnId: string | undefined,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    beforeDispatch?: () => Promise<void>,
  ): Promise<ComputerBrowserCallResult> {
    const browser = this.backend.browser;
    if (!browser)
      throw new ComputerBackendError("This computer backend does not provide browser automation.", {
        retryable: false,
      });
    return this.withAgentActivity(
      threadId,
      async () => {
        const operationSignal = desktopOperationSignal();
        if (!operationSignal)
          throw new ComputerBackendError(
            "Computer browser call ran outside an operation context.",
            { retryable: false },
          );
        operationSignal.throwIfAborted();
        // Authorization can change while the browser lane is busy, so recheck after admission and fence the native call against a concurrent stop.
        if (beforeDispatch) await beforeDispatch();
        operationSignal.throwIfAborted();
        if (name === "browser_prepare" && args.windowed === true)
          this.spaceBroker.assertForegroundAllowed(threadId);
        const invoke = () =>
          browser.call({
            name,
            args,
            task: { threadId, ...(turnId ? { turnId } : {}) },
            mutation: name !== "get_browser_state",
            signal: operationSignal,
          });
        // Only the gateway's successful visible-use recheck can mark a visible launch as authorized; model arguments alone cannot.
        return beforeDispatch && name === "browser_prepare" && args.windowed === true
          ? withDesktopDeliveryMode("foreground", invoke)
          : invoke();
      },
      signal,
      turnId,
      `browser:${threadId}`,
    );
  }

  setThreadLabel(threadId: string, label: string | null): void {
    this.leaseAndPublishing.setThreadLabel(threadId, label);
  }

  releaseDesktopControl(threadId: string, turnId?: string): Promise<void> {
    return this.leaseAndPublishing.releaseDesktopControl(threadId, turnId);
  }

  recordThreadError(threadId: string, message: string): Promise<void> {
    return this.leaseAndPublishing.recordThreadError(threadId, message);
  }

  subscribeFrames(sink: FrameSink): () => void {
    this.leaseAndPublishing.engageBackend();
    const unsubscribe = this.transport.subscribe(this.computerId, sink);
    this.streamDesired = true;
    this.streamEpoch += 1;
    void this.reconcileStream().catch((error) => this.leaseAndPublishing.recordError(error));
    return () => {
      unsubscribe();
      if (this.transport.streamSubscriberCount(this.computerId) === 0) {
        this.streamDesired = false;
        this.streamEpoch += 1;
        void this.reconcileStream().catch((error) => this.leaseAndPublishing.recordError(error));
      }
    };
  }

  async requestKeyframe(): Promise<void> {
    if (!this.streamAttached || this.transport.streamSubscriberCount(this.computerId) === 0) return;
    const epoch = this.streamEpoch;
    await this.enqueueStreamTransition(async () => {
      if (!this.isStreamWanted(epoch) || !this.streamAttached) return;
      if (this.backend.requestKeyframe) {
        await this.backend.requestKeyframe();
        if (!this.isStreamWanted(epoch)) return;
        return;
      }
      await this.backend.detachStream();
      this.streamAttached = false;
      if (!this.isStreamWanted(epoch)) {
        this.transport.reset(this.computerId);
        return;
      }
      this.transport.reset(this.computerId);
      await this.backend.attachStream((frame) => this.handleFrame(frame));
      if (!this.isStreamWanted(epoch)) {
        this.streamAttached = false;
        this.transport.reset(this.computerId);
        await this.backend.detachStream();
        return;
      }
      this.streamAttached = true;
    });
  }

  async flushStreamTransitions(): Promise<void> {
    await this.streamTransition;
  }

  handleThreadRemoved(threadId: string): Promise<void> {
    return this.leaseAndPublishing.handleThreadRemoved(threadId);
  }

  handleThreadRestored(threadId: string): Promise<void> {
    return this.leaseAndPublishing.handleThreadRestored(threadId);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.spaceBroker.dispose();
    this.cursorActivity.dispose();
    await withControlTeardownTimeout(this.backend.stopInput?.() ?? Promise.resolve()).catch(
      () => undefined,
    );
    await withControlTeardownTimeout(this.operations.close()).catch(() => undefined);
    this.leaseAndPublishing.clearTimers();
    this.streamDesired = false;
    this.streamEpoch += 1;
    await this.enqueueStreamTransition(async () => {
      if (this.streamAttached) {
        this.streamAttached = false;
        this.transport.reset(this.computerId);
        await this.backend.detachStream();
      }
    }).catch(() => undefined);
    this.backendUnsubscribe?.();
    await this.backend.dispose();
    this.leaseAndPublishing.clearListeners();
    await this.leaseAndPublishing.flushAuditLog();
  }

  private async reconcileStream(): Promise<void> {
    await this.enqueueStreamTransition(async () => {
      if (this.disposed || !this.streamDesired) {
        if (!this.streamAttached) return;
        this.streamAttached = false;
        this.transport.reset(this.computerId);
        await this.backend.detachStream();
        return;
      }
      if (this.streamAttached) return;
      const epoch = this.streamEpoch;
      await this.backend.attachStream((frame) => this.handleFrame(frame));
      if (!this.isStreamWanted(epoch)) {
        await this.backend.detachStream();
        this.transport.reset(this.computerId);
        return;
      }
      this.streamAttached = true;
    });
  }

  private enqueueStreamTransition(action: () => Promise<void>): Promise<void> {
    const next = this.streamTransition.then(action);
    this.streamTransition = next.catch(() => undefined);
    return next;
  }

  private handleFrame(frame: ComputerStreamFrame): void {
    if (this.disposed || (!this.streamDesired && !this.streamAttached)) return;
    this.transport.publish(this.computerId, frame);
  }

  private isStreamWanted(epoch: number): boolean {
    return (
      !this.disposed &&
      this.streamDesired &&
      this.streamEpoch === epoch &&
      this.transport.streamSubscriberCount(this.computerId) > 0
    );
  }
}
