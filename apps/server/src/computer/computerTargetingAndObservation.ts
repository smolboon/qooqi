import {
  COMPUTER_APP_LIST_MAX_LENGTH,
  type ComputerApp,
  type ComputerCapabilities,
  type ComputerPoint,
  type ComputerRect,
  type ComputerScreenshot,
  type ComputerState,
  type ComputerTarget,
  type ComputerWindow,
} from "@qooqi/contracts";
import {
  COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
  ComputerBackendError,
  type ComputerAgentDialect,
  type ComputerBackend,
  type ComputerBackendActionResult,
  type ComputerCaptureRequest,
  type ComputerMenuTarget,
  type ComputerResolvedTarget,
} from "./ComputerBackend.ts";
import type { ComputerSpaceBroker } from "./ComputerSpaceBroker.ts";
import { assertDesktopOperationActive } from "./DesktopOperationQueue.ts";
import {
  cuaConditionalSettleEnabled,
  currentComputerCall,
  markComputerCall,
  timedComputerLeg,
} from "./computerCallContext.ts";
import { ComputerDenylistError, computerDenylistMatch } from "./computerDenylist.ts";
import { observedComputerTargetNode } from "./computerElementIdentity.ts";
import {
  rectContainsPoint,
  rectsOverlap,
  topmostWindowAtPoint,
  windowsCoveringPoint,
} from "./computerGeometry.ts";
import { currentComputerTask } from "./computerTaskContext.ts";
import {
  activationPointForNode,
  ComputerTargetError,
  computerTargetCandidates,
  resolveComputerPoint,
  resolveComputerSemanticTarget,
  resolveComputerUniqueTextTarget,
  resolveComputerWindowTarget,
} from "./uiTreeTargeting.ts";
import {
  agentThreadId,
  COMPUTER_ACTION_OBSERVER_SETTLE_TIMEOUT_MS,
  COMPUTER_DENYLIST_APP_CACHE_MS,
  errorMessage,
  hasCoordinates,
  hasLabelFields,
  hasSemanticFields,
  menuAppNotFoundError,
  occludedTargetError,
  refusedInjectionError,
  semanticPointTarget,
  settlePermanentlyUnsupported,
  windowIdSet,
  windowNotFoundError,
  withComputerCall,
  type ComputerActionObservation,
  type ComputerCapturedWindow,
  type PreparedTarget,
  type ResolvedPointTarget,
} from "./computerManagerHelpers.ts";

export interface ComputerTargetingAndObservationDeps {
  readonly backend: ComputerBackend;
  readonly spaceBroker: ComputerSpaceBroker;
  readonly now: () => number;
  readonly actionSettleMs: number;
  readonly getAgentDialect: () => ComputerAgentDialect;
  readonly getBackendCapabilities: () => ComputerCapabilities;
  readonly engageBackend: () => void;
  readonly canUseBackgroundTarget: () => boolean;
}

export function createComputerTargetingAndObservation(deps: ComputerTargetingAndObservationDeps) {
  const knownAppNames = new Set<string>();
  let lastKnownWindowIds: ReadonlySet<string> | undefined;
  let lastKnownWindows = new Map<string, ComputerWindow>();
  let preActionWindowIds: ReadonlySet<string> | undefined;
  let deniedAppsCache: { readonly at: number; readonly apps: readonly ComputerApp[] } | undefined;
  /** Unsupported is sticky, but a transient failure never flips it so one bad target cannot permanently lose the observer. */
  let observerSettle: "unknown" | "supported" | "unsupported" = "unknown";

  function rememberObservedAppNames(windows: readonly ComputerWindow[]): void {
    for (const window of windows) {
      const name = window.appName?.trim();
      if (!name) continue;
      knownAppNames.delete(name);
      knownAppNames.add(name);
    }
    while (knownAppNames.size > 256) knownAppNames.delete(knownAppNames.values().next().value!);
  }

  function recordWindowsSnapshot(windows: readonly ComputerWindow[]): void {
    lastKnownWindowIds = windowIdSet(windows);
    lastKnownWindows = new Map(windows.map((window) => [window.id, window]));
    rememberObservedAppNames(windows);
  }

  function observedAppNames(): readonly string[] {
    return [...knownAppNames];
  }

  function hasLastKnownWindowIds(): boolean {
    return lastKnownWindowIds !== undefined;
  }

  function hasLastKnownWindowForPid(pid: number): boolean {
    return [...lastKnownWindows.values()].some((window) => window.pid === pid);
  }

  async function readWindows(options?: {
    readonly fresh?: boolean;
    readonly requireComplete?: boolean;
  }): Promise<readonly ComputerWindow[]> {
    const windows = await deps.backend.listWindows(options);
    recordWindowsSnapshot(windows);
    return windows;
  }

  async function capturePreActionWindowIds(): Promise<void> {
    preActionWindowIds =
      lastKnownWindowIds ?? (await readWindows().then(windowIdSet, () => undefined));
  }

  /** Synchronous because both callers are consent bookkeeping, so a pid fallback resolves only against the cached inventory. */
  function assertDrivenAppAllowed(app: string): void {
    const direct = computerDenylistMatch({ name: app });
    if (direct) throw new ComputerDenylistError(direct.app, direct.matched);
    const pidMatch = /^pid ([1-9]\d*)$/.exec(app.trim().toLowerCase());
    if (pidMatch === null) return;
    const pid = Number(pidMatch[1]);
    const owner = deniedAppsCache?.apps.find((candidate) => candidate.pid === pid);
    if (owner === undefined) return;
    const resolved = computerDenylistMatch({
      name: owner.name,
      bundleId: owner.bundleId,
    });
    if (resolved) throw new ComputerDenylistError(resolved.app, resolved.matched);
  }

  /** Window rows carry no bundle id, so it is resolved by pid; a failed enumeration reuses the stale copy rather than failing open. */
  async function runningAppsForDenylist(): Promise<readonly ComputerApp[]> {
    const listApps = deps.backend.listApps?.bind(deps.backend);
    if (listApps === undefined) return deniedAppsCache?.apps ?? [];
    const now = deps.now();
    const cached = deniedAppsCache;
    if (cached !== undefined && now - cached.at < COMPUTER_DENYLIST_APP_CACHE_MS) {
      return cached.apps;
    }
    const apps = await listApps().catch(() => undefined);
    if (apps === undefined) return cached?.apps ?? [];
    deniedAppsCache = { at: now, apps };
    return apps;
  }

  async function deniedMatchForWindow(
    window: ComputerWindow,
  ): Promise<ReturnType<typeof computerDenylistMatch>> {
    const direct = computerDenylistMatch({ name: window.appName });
    if (direct) return direct;
    if (window.pid === undefined) return undefined;
    const owner = (await runningAppsForDenylist()).find(
      (candidate) => candidate.pid === window.pid,
    );
    if (owner === undefined) return undefined;
    return computerDenylistMatch({
      name: owner.name,
      bundleId: owner.bundleId,
    });
  }

  async function deniedMatchForPid(
    pid: number,
    name: string | undefined,
    bundleId?: string,
  ): Promise<ReturnType<typeof computerDenylistMatch>> {
    const direct = computerDenylistMatch({ name, bundleId });
    if (direct || bundleId) return direct;
    const owner = (await runningAppsForDenylist()).find((candidate) => candidate.pid === pid);
    if (owner === undefined) return undefined;
    return computerDenylistMatch({
      name: owner.name,
      bundleId: owner.bundleId,
    });
  }

  /** Agent input to a denylisted window is refused; undefined threadId is the human at the pane and is exempt. */
  async function assertWindowInputAllowed(
    threadId: string | undefined,
    windowId: string,
  ): Promise<void> {
    if (agentThreadId(threadId) === undefined) return;
    const window = (await readWindows()).find((candidate) => candidate.id === windowId);
    if (window === undefined) return;
    await assertWindowInputAllowedWindow(threadId, window);
  }

  async function assertWindowInputAllowedWindow(
    threadId: string | undefined,
    window: ComputerWindow,
  ): Promise<void> {
    if (agentThreadId(threadId) === undefined) return;
    const match = await deniedMatchForWindow(window);
    if (match) throw new ComputerDenylistError(match.app, match.matched);
    await deps.spaceBroker.assertWindowAllowed(
      { threadId: threadId!, turnId: currentComputerTask()?.turnId ?? null },
      window,
    );
  }

  async function assertSpaceAppMutationAllowed(
    threadId: string | undefined,
    pid: number,
  ): Promise<void> {
    const owner = agentThreadId(threadId);
    if (owner === undefined) return;
    await deps.spaceBroker.assertAppMutationAllowed(
      { threadId: owner, turnId: currentComputerTask()?.turnId ?? null },
      pid,
    );
  }

  /** A password manager's accessibility tree carries field values, so scoped reads are refused for every caller including the pane. */
  async function assertWindowContentAllowed(windowId: string): Promise<void> {
    const window = (await readWindows()).find((candidate) => candidate.id === windowId);
    if (window === undefined) return;
    const match = await deniedMatchForWindow(window);
    if (match) throw new ComputerDenylistError(match.app, match.matched);
  }

  async function deniedVisibleWindows(): Promise<
    ReadonlyArray<{
      readonly window: ComputerWindow;
      readonly match: NonNullable<ReturnType<typeof computerDenylistMatch>>;
    }>
  > {
    const denied: Array<{
      readonly window: ComputerWindow;
      readonly match: NonNullable<ReturnType<typeof computerDenylistMatch>>;
    }> = [];
    for (const window of await readWindows()) {
      if (!window.visible || window.minimized) continue;
      const match = await deniedMatchForWindow(window);
      if (match) denied.push({ window, match });
    }
    return denied;
  }

  async function deniedVisibleWindow(): Promise<
    | {
        readonly window: ComputerWindow;
        readonly match: NonNullable<ReturnType<typeof computerDenylistMatch>>;
      }
    | undefined
  > {
    return (await deniedVisibleWindows())[0];
  }

  async function windowIsDenied(windowId: string): Promise<boolean> {
    const window = (await readWindows()).find((candidate) => candidate.id === windowId);
    return window !== undefined && (await deniedMatchForWindow(window)) !== undefined;
  }

  async function admitWindowTarget(
    threadId: string | undefined,
    target: ComputerWindow,
  ): Promise<void> {
    assertDrivenAppAllowed(target.appName ?? target.id);
    await assertWindowInputAllowedWindow(threadId, target);
  }

  async function resolveWindowTarget(
    threadId: string | undefined,
    windowId: string,
  ): Promise<ComputerWindow> {
    const windows = await timedComputerLeg("resolve", () => readWindows());
    const target = windows.find((candidate) => candidate.id === windowId);
    if (!target) throw windowNotFoundError(windowId);
    await admitWindowTarget(threadId, target);
    return target;
  }

  async function resolveMenuAppTarget(
    target: Exclude<ComputerMenuTarget, { readonly windowId: string }>,
  ): Promise<Pick<ComputerApp, "pid" | "bundleId"> & { readonly name?: string }> {
    const listApps = deps.backend.listApps?.bind(deps.backend);
    if (listApps === undefined) {
      throw new ComputerBackendError(
        "This backend cannot enumerate applications, so a menu target has to name an exact window.",
      );
    }
    if ("pid" in target) {
      if (!Number.isSafeInteger(target.pid) || target.pid <= 0) {
        throw new ComputerTargetError({
          code: "computer_target_invalid",
          message: `"pid" must be a positive integer; got ${JSON.stringify(target.pid)}.`,
        });
      }
      const owner = (await listApps()).find((app) => app.pid === target.pid && app.running);
      return owner ?? { pid: target.pid };
    }
    const spelling = ("bundleId" in target ? target.bundleId : target.app).trim();
    const requested = spelling.toLowerCase();
    const apps = await listApps();
    const owners = apps.filter(
      (app) =>
        app.running &&
        (app.bundleId?.toLowerCase() === requested ||
          ("app" in target && app.name.trim().toLowerCase() === requested)),
    );
    const owner = owners[0];
    if (
      apps.length >= COMPUTER_APP_LIST_MAX_LENGTH ||
      owners.length > 1 ||
      (owner &&
        (!Number.isSafeInteger(owner.pid) ||
          owner.pid <= 0 ||
          apps.some((other) => other !== owner && other.running && other.pid === owner.pid)))
    ) {
      throw new ComputerTargetError({
        code: "computer_target_ambiguous",
        message:
          "The app inventory cannot establish a unique menu target. Choose an exact observed pid or window_id.",
      });
    }
    if (owner === undefined) throw menuAppNotFoundError(spelling);
    return owner;
  }

  async function assertScopedWindowReadable(windowId: string): Promise<void> {
    const windows = await readWindows();
    if (!windows.some((candidate) => candidate.id === windowId))
      throw windowNotFoundError(windowId);
    await assertWindowContentAllowed(windowId);
  }

  async function captureScreenshot(request: ComputerCaptureRequest): Promise<ComputerScreenshot> {
    deps.engageBackend();
    if (request.kind === "window") {
      await assertWindowContentAllowed(request.windowId);
    } else {
      const denied = (await deniedVisibleWindows()).find(
        (entry) =>
          entry.window.bounds !== undefined && rectsOverlap(entry.window.bounds, request.region),
      );
      if (denied) throw new ComputerDenylistError(denied.match.app, denied.match.matched);
    }
    return await deps.backend.captureScreenshot(request);
  }

  async function waitForSettle(
    windowId: string,
    timeoutMs: number,
  ): Promise<{
    readonly settled: boolean;
    readonly waitedMs: number;
    readonly eventsSeen?: number;
    readonly mode: "observer" | "fixed";
  }> {
    deps.engageBackend();
    return withComputerCall(async () => {
      markComputerCall("computer_wait_settle");
      const window = (await readWindows()).find((entry) => entry.id === windowId);
      if (!window) throw windowNotFoundError(windowId);
      const timeout = Math.max(
        0,
        Math.min(COMPUTER_ACTION_OBSERVER_SETTLE_TIMEOUT_MS * 6, Math.floor(timeoutMs)),
      );
      if (observerSettle !== "unsupported" && deps.backend.waitForSettle !== undefined) {
        try {
          const outcome = await deps.backend.waitForSettle({
            windowId,
            timeoutMs: timeout,
            quietMs: deps.actionSettleMs,
          });
          observerSettle = "supported";
          currentComputerCall()?.timing?.count(
            outcome.settled ? "settle_observer_settled" : "settle_observer_timeout",
          );
          return { ...outcome, mode: "observer" as const };
        } catch (error) {
          if (settlePermanentlyUnsupported(error)) observerSettle = "unsupported";
          else throw error;
        }
      }
      const waitedMs = Math.min(timeout, Math.max(0, deps.actionSettleMs));
      await new Promise<void>((resolve) => {
        setTimeout(resolve, waitedMs);
      });
      return { settled: true, waitedMs, mode: "fixed" as const };
    });
  }

  async function captureFocusedWindow(
    maxDimension?: number,
    options: { readonly agentFocusOnly?: boolean } = {},
  ): Promise<ComputerCapturedWindow> {
    deps.engageBackend();
    const limit = maxDimension === undefined ? {} : { maxDimension };
    const window = await focusedCapturableWindow(options.agentFocusOnly === true);
    if (window) {
      const denied = await deniedMatchForWindow(window);
      if (denied) throw new ComputerDenylistError(denied.app, denied.matched);
      return {
        screenshot: await deps.backend.captureScreenshot({
          kind: "window",
          windowId: window.id,
          ...limit,
        }),
        windowId: window.id,
      };
    }
    const deniedVisible = await deniedVisibleWindow();
    if (deniedVisible)
      throw new ComputerDenylistError(deniedVisible.match.app, deniedVisible.match.matched);
    const screenSize = await deps.backend.getScreenSize();
    return {
      screenshot: await deps.backend.captureScreenshot({
        kind: "region",
        region: {
          x: 0,
          y: 0,
          width: screenSize.width,
          height: screenSize.height,
        },
        ...limit,
      }),
    };
  }

  /** A vanished hinted window reports targetWindowClosed instead of another window, which once handed the agent the human's own browser. */
  async function captureActionScreenshot(
    windowIdHint?: string,
    actionPoint?: ComputerPoint,
    threadId?: string,
    settle = true,
    followOpenedWindow?: (capture: ComputerCapturedWindow) => boolean,
  ): Promise<ComputerActionObservation | undefined> {
    return withComputerCall(async () => {
      markComputerCall("computer_observe");
      if (!deps.getBackendCapabilities().capture) return undefined;
      deps.engageBackend();
      if (settle && deps.actionSettleMs > 0) {
        if (actionEffectAlreadyProven()) {
          currentComputerCall()?.timing?.count("settle_skipped");
        } else {
          await timedComputerLeg("settle", () => settleAfterAction(windowIdHint));
        }
      }
      return timedComputerLeg("observe", () =>
        captureActionObservation(windowIdHint, actionPoint, threadId, followOpenedWindow),
      );
    });
  }

  function actionEffectAlreadyProven(): boolean {
    if (!cuaConditionalSettleEnabled()) return false;
    const proof = currentComputerCall()?.takeActionProof();
    return proof?.effect === "verified" || proof?.verified === "confirmed";
  }

  async function settleAfterAction(windowId: string | undefined): Promise<void> {
    if (
      windowId !== undefined &&
      observerSettle !== "unsupported" &&
      deps.backend.waitForSettle !== undefined
    ) {
      try {
        const outcome = await deps.backend.waitForSettle({
          windowId,
          timeoutMs: COMPUTER_ACTION_OBSERVER_SETTLE_TIMEOUT_MS,
          quietMs: deps.actionSettleMs,
        });
        observerSettle = "supported";
        currentComputerCall()?.timing?.count(
          outcome.settled ? "settle_observer_settled" : "settle_observer_timeout",
        );
        return;
      } catch (error) {
        if (settlePermanentlyUnsupported(error)) observerSettle = "unsupported";
        currentComputerCall()?.timing?.count("settle_observer_unavailable");
      }
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, deps.actionSettleMs);
    });
  }

  async function captureActionObservation(
    windowIdHint: string | undefined,
    actionPoint: ComputerPoint | undefined,
    threadId: string | undefined,
    followOpenedWindow: ((capture: ComputerCapturedWindow) => boolean) | undefined,
  ): Promise<ComputerActionObservation | undefined> {
    if (windowIdHint !== undefined) {
      // An action's own observation must not photograph a denied surface; report no screenshot rather than refusing the finished action.
      if (await windowIsDenied(windowIdHint)) return undefined;
      try {
        return await observeActionCapture(
          {
            screenshot: await deps.backend.captureScreenshot({
              kind: "window",
              windowId: windowIdHint,
              maxDimension: COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
            }),
            windowId: windowIdHint,
          },
          threadId,
          followOpenedWindow,
        );
      } catch {
        try {
          const stillListed = (await readWindows()).some((window) => window.id === windowIdHint);
          if (!stillListed) return { targetWindowClosed: true };
        } catch {}
        return undefined;
      }
    }
    if (actionPoint) {
      const pointWindowId = await windowIdAtActionPoint(actionPoint);
      if (pointWindowId !== undefined) {
        if (await windowIsDenied(pointWindowId)) return undefined;
        try {
          return await observeActionCapture(
            {
              screenshot: await deps.backend.captureScreenshot({
                kind: "window",
                windowId: pointWindowId,
                maxDimension: COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
              }),
              windowId: pointWindowId,
            },
            threadId,
            followOpenedWindow,
          );
        } catch {
          // The window vanished between listing and capture and the caller never named it, so fall through to the focus path.
        }
      }
    }
    try {
      return await observeActionCapture(
        await captureFocusedWindow(COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION, {
          agentFocusOnly: true,
        }),
        threadId,
        followOpenedWindow,
      );
    } catch {
      return undefined;
    }
  }

  async function observeActionCapture(
    capture: ComputerCapturedWindow,
    _threadId?: string,
    followOpenedWindow?: (capture: ComputerCapturedWindow) => boolean,
  ): Promise<ComputerActionObservation> {
    const observation = capture;
    if (followOpenedWindow?.(capture) === false) return observation;
    const appeared = await windowOpenedByAction(capture.windowId);
    if (appeared === undefined) return observation;
    if ((await deniedMatchForWindow(appeared)) !== undefined) return observation;
    try {
      return {
        screenshot: await deps.backend.captureScreenshot({
          kind: "window",
          windowId: appeared.id,
          maxDimension: COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
        }),
        windowId: appeared.id,
      };
    } catch {
      return observation;
    }
  }

  /** With no baseline return nothing, since a guess would photograph a window the action had no hand in. */
  async function windowOpenedByAction(
    excludeWindowId: string | undefined,
  ): Promise<ComputerWindow | undefined> {
    const baseline = preActionWindowIds;
    if (baseline === undefined) return undefined;
    let windows: readonly ComputerWindow[];
    try {
      windows = await readWindows();
    } catch {
      return undefined;
    }
    const owner = windows.find((window) => window.id === excludeWindowId);
    if (!owner) return undefined;
    return windows
      .filter(
        (window) =>
          !baseline.has(window.id) &&
          window.id !== excludeWindowId &&
          (owner.pid !== undefined
            ? window.pid === owner.pid
            : owner.appName !== undefined && window.appName === owner.appName) &&
          window.bounds !== undefined &&
          window.visible &&
          !window.minimized,
      )
      .toSorted(
        (first, second) =>
          (first.stackingIndex ?? Number.MAX_SAFE_INTEGER) -
          (second.stackingIndex ?? Number.MAX_SAFE_INTEGER),
      )[0];
  }

  async function windowIdAtActionPoint(point: ComputerPoint): Promise<string | undefined> {
    try {
      return topmostWindowAtPoint(await readWindows(), point)?.id;
    } catch {
      return undefined;
    }
  }

  async function focusedCapturableWindow(
    agentFocusOnly = false,
  ): Promise<ComputerWindow | undefined> {
    const candidates = (await readWindows()).filter(
      (window) => window.bounds !== undefined && window.visible && !window.minimized,
    );
    const agentFocused = candidates.find((window) => window.focused);
    if (agentFocused !== undefined || agentFocusOnly) return agentFocused;
    return (
      candidates.find((window) => window.active === true) ??
      candidates.toSorted(
        (first, second) =>
          (first.stackingIndex ?? Number.MAX_SAFE_INTEGER) -
          (second.stackingIndex ?? Number.MAX_SAFE_INTEGER),
      )[0]
    );
  }

  async function resolvePointTarget(
    target: ComputerTarget,
    threadId: string | undefined,
  ): Promise<ResolvedPointTarget> {
    if (hasCoordinates(target) && !hasLabelFields(target)) {
      deps.spaceBroker.assertTargetBound(agentThreadId(threadId), target.windowId);
      const point = await resolveCoordinatePoint(target);
      if (target.windowId === undefined) {
        // When several windows cover the point and the list has no order, check every covering window since the denied one might receive the input.
        const windows = await readWindows();
        const topmost = topmostWindowAtPoint(windows, point);
        if (topmost !== undefined) {
          await assertWindowInputAllowed(threadId, topmost.id);
        } else {
          for (const window of windows) {
            if (!window.visible || window.minimized) continue;
            if (!rectContainsPoint(window.bounds, point)) continue;
            await assertWindowInputAllowedWindow(threadId, window);
          }
        }
        return { point };
      }
      const occlusion = await scopedPointOcclusion(point, target.windowId);
      await assertWindowInputAllowed(threadId, target.windowId);
      if (agentThreadId(threadId) !== undefined) {
        const suspects =
          occlusion.covering.length > 0
            ? occlusion.covering
            : occlusion.ranked
              ? []
              : occlusion.windows.filter(
                  (window) =>
                    window.id !== target.windowId &&
                    window.visible &&
                    !window.minimized &&
                    rectContainsPoint(window.bounds, point),
                );
        for (const window of suspects) {
          await assertWindowInputAllowedWindow(threadId, window);
        }
      }
      return { point, windowId: target.windowId, covering: occlusion.covering };
    }
    if (hasSemanticFields(target)) {
      const resolved = await resolveSemanticTarget(target);
      if (resolved.node.windowId) {
        await assertWindowInputAllowed(threadId, resolved.node.windowId);
      }
      return {
        point: resolved.point,
        semantic: resolved,
        ...(resolved.node.windowId ? { windowId: resolved.node.windowId } : {}),
      };
    }
    throw new ComputerTargetError({
      code: "computer_target_invalid",
      message: "Computer actions require x/y coordinates or a labelled target.",
    });
  }

  /** A bare window id scrolls that window, resolved to its own point, because label matching with no control named matches everything in scope. */
  async function resolveScrollPointTarget(
    target: ComputerTarget,
    threadId: string | undefined,
  ): Promise<ResolvedPointTarget> {
    const windowId = target.windowId;
    if (
      windowId === undefined ||
      target.x !== undefined ||
      target.y !== undefined ||
      hasLabelFields(target)
    ) {
      return resolvePointTarget(target, threadId);
    }
    await assertWindowInputAllowed(threadId, windowId);
    const state = await deps.backend.getState({ includeTree: false });
    const match = state.root ? resolveComputerWindowTarget(state.root, windowId) : undefined;
    const windows = match ? undefined : await readWindows();
    const window =
      windows?.find((candidate) => candidate.id === windowId) ?? lastKnownWindows.get(windowId);
    if (match) {
      return { point: match.point, windowId };
    }
    if (!window) throw windowNotFoundError(windowId);
    const bounds = window.bounds;
    if (!bounds) {
      throw new ComputerTargetError({
        code: "computer_target_offscreen",
        message:
          `This desktop reports no geometry for window ${JSON.stringify(windowId)}, so a scroll ` +
          "point inside it cannot be chosen. Scroll at x/y coordinates instead.",
      });
    }
    const point = {
      x: bounds.x + bounds.width / 2,
      y: bounds.y + bounds.height / 2,
    };
    return { point, windowId };
  }

  async function resolveCoordinatePoint(target: ComputerTarget): Promise<ComputerPoint> {
    if (target.windowId && hasCoordinates(target)) {
      const window = (await readWindows()).find((window) => window.id === target.windowId);
      const bounds = window?.bounds;
      const observed = (target as ComputerTarget & { observedWindowBounds?: ComputerRect })
        .observedWindowBounds;
      if (window && !bounds)
        throw new ComputerTargetError({
          code: "computer_target_offscreen",
          message: "The target window exposes no geometry.",
        });
      if (
        !bounds ||
        (observed &&
          (bounds.x !== observed.x ||
            bounds.y !== observed.y ||
            bounds.width !== observed.width ||
            bounds.height !== observed.height))
      )
        throw new ComputerTargetError({
          code: "computer_target_not_found",
          message:
            "The exact window closed or moved since this screenshot. Observe again before acting.",
        });
      if (
        target.x < bounds.x ||
        target.y < bounds.y ||
        target.x >= bounds.x + bounds.width ||
        target.y >= bounds.y + bounds.height
      )
        throw new ComputerTargetError({
          code: "computer_target_offscreen",
          message: "The coordinate is outside the exact target window.",
        });
      return { x: target.x, y: target.y };
    }
    try {
      return resolveComputerPoint(target, await deps.backend.getScreenSize());
    } catch (error) {
      if (!(error instanceof ComputerTargetError) || error.code !== "computer_target_offscreen") {
        throw error;
      }
      const state = await deps.backend
        .getState({
          includeTree: true,
          ...(target.windowId ? { windowId: target.windowId } : {}),
        })
        .catch(() => undefined);
      throw new ComputerTargetError({
        code: error.code,
        message: error.message,
        candidates: state?.root ? computerTargetCandidates(state.root) : [],
      });
    }
  }

  async function scopedPointOcclusion(
    point: ComputerPoint,
    windowId: string,
  ): Promise<{
    readonly covering: readonly ComputerWindow[];
    readonly windows: readonly ComputerWindow[];
    readonly ranked: boolean;
  }> {
    const windows = await readWindows();
    const window = windows.find((candidate) => candidate.id === windowId);
    if (!window) throw windowNotFoundError(windowId);
    const bounds = window.bounds;
    if (!bounds) {
      // A display server with no geometry cannot check the point, and letting the click through would drop the guarantee window_id asked for.
      throw new ComputerTargetError({
        code: "computer_target_offscreen",
        message:
          `This desktop reports no geometry for window ${JSON.stringify(windowId)}, so a coordinate ` +
          "cannot be checked against it. Drop window_id to click whatever is topmost at that point, " +
          "or target the control by label instead.",
      });
    }
    if (!rectContainsPoint(bounds, point)) {
      throw new ComputerTargetError({
        code: "computer_target_offscreen",
        message:
          `Computer target (${point.x}, ${point.y}) is outside window ${JSON.stringify(windowId)}, ` +
          `which covers ${bounds.width}x${bounds.height} at (${bounds.x}, ${bounds.y}). ` +
          "Pass a coordinate inside those bounds, or drop window_id to click whatever is topmost.",
      });
    }
    return {
      covering: windowsCoveringPoint(windows, windowId, point),
      windows,
      ranked: window.stackingIndex !== undefined,
    };
  }

  /** A raise this desktop cannot perform refuses only when another window really covers the point; input still reaches the named window. */
  async function prepareResolvedTarget(
    target: PreparedTarget | undefined,
    threadId: string | undefined,
  ): Promise<void> {
    const windowId = target?.windowId;
    deps.spaceBroker.assertTargetBound(agentThreadId(threadId), windowId);
    if (windowId !== undefined) await assertWindowInputAllowed(threadId, windowId);
    if (windowId === undefined) {
      assertDesktopOperationActive();
      await deps.backend.clearFocusWindow?.();
      return;
    }
    await revealTarget(target);
    assertDesktopOperationActive();
    await deps.backend.focusWindow?.(windowId);
  }

  async function revealTarget(target: PreparedTarget | undefined): Promise<void> {
    if (deps.backend.agentDialect === "macos") return;
    const windowId = target?.windowId;
    if (windowId === undefined) return;
    assertDesktopOperationActive();
    const raiseFailure = await raiseTargetWindow(windowId);
    if (raiseFailure !== undefined && target?.point) {
      const covering = target.covering ?? (await coveringWindowsAt(target.point, windowId));
      if (covering.length > 0) {
        throw occludedTargetError(windowId, target.point, covering, raiseFailure);
      }
    }
  }

  async function prepareKeyboardTarget(
    windowId: string | undefined,
    threadId: string | undefined,
  ): Promise<void> {
    deps.spaceBroker.assertTargetBound(agentThreadId(threadId), windowId);
    if (windowId === undefined) return;
    const windows = await readWindows();
    const window = windows.find((candidate) => candidate.id === windowId);
    if (window === undefined) {
      throw windowNotFoundError(windowId);
    }
    if (deps.canUseBackgroundTarget()) {
      await admitWindowTarget(threadId, window);
      return;
    }
    await prepareResolvedTarget({ windowId }, threadId);
  }

  async function runKeyboardDispatch(
    threadId: string | undefined,
    windowId: string | undefined,
    dispatch: () => Promise<ComputerBackendActionResult | void>,
  ): Promise<ComputerBackendActionResult | void> {
    await timedComputerLeg("resolve", () => prepareKeyboardTarget(windowId, threadId));
    assertDesktopOperationActive();
    return timedComputerLeg("dispatch", dispatch);
  }

  async function prepareSemanticDispatch(
    target: ComputerTarget,
    threadId: string | undefined,
    allowUniqueTextTarget = false,
    exactLabel = false,
  ): Promise<ComputerResolvedTarget> {
    const resolved = await timedComputerLeg("resolve", () =>
      resolveSemanticTarget(target, allowUniqueTextTarget, exactLabel),
    );
    if (deps.canUseBackgroundTarget() && target.windowId) {
      await assertWindowInputAllowed(threadId, target.windowId);
    } else {
      await timedComputerLeg("resolve", () =>
        prepareResolvedTarget(semanticPointTarget(resolved), threadId),
      );
    }
    assertDesktopOperationActive();
    return resolved;
  }

  async function raiseTargetWindow(windowId: string): Promise<string | undefined> {
    const raise = deps.backend.raiseWindow?.bind(deps.backend);
    if (!raise) return "this backend exposes no stacking control";
    try {
      await raise(windowId);
      return undefined;
    } catch (error) {
      return errorMessage(error);
    }
  }

  /** The compositor refuses instead of retargeting, so a refusal guarantees nothing was delivered; it names only the call it declined. */
  async function injectScoped<T>(
    action: string,
    target: PreparedTarget,
    inject: () => Promise<T>,
  ): Promise<T> {
    try {
      assertDesktopOperationActive();
      if (lastKnownWindowIds !== undefined) {
        preActionWindowIds = lastKnownWindowIds;
      }
      return await timedComputerLeg("dispatch", inject);
    } catch (error) {
      const windowId = target.windowId;
      const point = target.point;
      if (windowId === undefined || !point) throw error;
      if (!(error instanceof ComputerBackendError) || error.rejectedOperation === undefined) {
        throw error;
      }
      throw refusedInjectionError(action, windowId, point);
    }
  }

  async function coveringWindowsAt(
    point: ComputerPoint,
    windowId: string,
  ): Promise<readonly ComputerWindow[]> {
    const windows = await readWindows().catch(() => []);
    return windowsCoveringPoint(windows, windowId, point);
  }

  async function resolveSemanticTarget(
    target: ComputerTarget,
    allowUniqueTextTarget = false,
    exactLabel = false,
  ): Promise<ComputerResolvedTarget> {
    const unnamedTarget = target.label === undefined && target.role === undefined;
    if (unnamedTarget && (!allowUniqueTextTarget || !target.windowId)) {
      throw new ComputerTargetError({
        code: "computer_target_invalid",
        message:
          "This target does not name a control: window_id or coordinates alone match everything in scope. " +
          "Pass label (optionally with role and window_id) to pick a control, or use x/y coordinates " +
          "with the pointer tools. Only computer_scroll takes window_id alone, scrolling that window itself.",
      });
    }
    // A denied app's tree is refused before semantic resolve because ambiguity and not-found errors would carry its labels back as candidates.
    if (target.windowId !== undefined) {
      await assertWindowContentAllowed(target.windowId);
    } else if (deps.getAgentDialect() !== "macos") {
      const denied = await deniedVisibleWindow();
      if (denied) throw new ComputerDenylistError(denied.match.app, denied.match.matched);
    }
    const observedNode = observedComputerTargetNode(target);
    if (observedNode) {
      if (!observedNode.windowId || observedNode.windowId !== target.windowId) {
        throw new ComputerTargetError({
          code: "computer_target_invalid",
          message: "The observed element and target name different windows; nothing was sent.",
        });
      }
      // The backend revalidates the original native token at dispatch; re-resolving a label could give a stale ref another control's token.
      return { target, node: observedNode, point: activationPointForNode(observedNode) };
    }
    let state = await deps.backend.getState({
      includeTree: true,
      reuseRecentTree: true,
      ...(target.windowId ? { windowId: target.windowId } : {}),
    });
    const resolve = (root: ComputerState["root"]): ComputerResolvedTarget => {
      if (!root) {
        throw new ComputerTargetError({
          code: "computer_target_not_found",
          message: "Computer accessibility state did not include a target tree.",
          notFound: true,
        });
      }
      return {
        target,
        ...(unnamedTarget
          ? resolveComputerUniqueTextTarget(root, target.windowId!, allowUniqueTextTarget)
          : resolveComputerSemanticTarget(root, target, allowUniqueTextTarget, exactLabel)),
      };
    };
    try {
      return resolve(state.root);
    } catch (error) {
      let targetError: unknown = error;
      // A tree from the recent cache can miss a control that just appeared, so retry once with a fresh walk before declaring it absent.
      if (
        state.reusedTree &&
        targetError instanceof ComputerTargetError &&
        targetError.code === "computer_target_not_found"
      ) {
        state = await deps.backend.getState({
          includeTree: true,
          ...(target.windowId ? { windowId: target.windowId } : {}),
        });
        try {
          return resolve(state.root);
        } catch (freshError) {
          if (freshError instanceof ComputerTargetError) targetError = freshError;
        }
      }
      if (
        targetError instanceof ComputerTargetError &&
        targetError.code === "computer_target_not_found" &&
        state.root?.truncated === true
      ) {
        throw new ComputerTargetError({
          code: targetError.code,
          message: `${targetError.message} The accessibility tree was truncated; use computer_get_state with label_contains to narrow the list and check whether the control is present.`,
          candidates: targetError.candidates,
          notFound: true,
          unresolvedTextControl: targetError.unresolvedTextControl,
        });
      }
      throw targetError;
    }
  }

  return {
    recordWindowsSnapshot,
    observedAppNames,
    hasLastKnownWindowIds,
    hasLastKnownWindowForPid,
    readWindows,
    capturePreActionWindowIds,
    assertDrivenAppAllowed,
    runningAppsForDenylist,
    deniedMatchForWindow,
    deniedMatchForPid,
    assertWindowInputAllowed,
    assertWindowInputAllowedWindow,
    assertSpaceAppMutationAllowed,
    assertWindowContentAllowed,
    deniedVisibleWindows,
    deniedVisibleWindow,
    windowIsDenied,
    admitWindowTarget,
    resolveWindowTarget,
    resolveMenuAppTarget,
    assertScopedWindowReadable,
    captureScreenshot,
    waitForSettle,
    captureFocusedWindow,
    captureActionScreenshot,
    settleAfterAction,
    windowIdAtActionPoint,
    focusedCapturableWindow,
    resolvePointTarget,
    resolveScrollPointTarget,
    prepareResolvedTarget,
    revealTarget,
    prepareKeyboardTarget,
    runKeyboardDispatch,
    prepareSemanticDispatch,
    injectScoped,
    resolveSemanticTarget,
  };
}
