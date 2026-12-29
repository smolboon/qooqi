import type {
  ComputerActionResult,
  ComputerCapabilities,
  ComputerInputModifier,
  ComputerPoint,
  ComputerScreenshot,
  ComputerTarget,
  ComputerWindow,
} from "@qooqi/contracts";
import {
  COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
  type ComputerBackend,
  type ComputerBackendActionResult,
} from "./ComputerBackend.ts";
import {
  cuaConditionalSettleEnabled,
  currentComputerCall,
  timedComputerLeg,
} from "./computerCallContext.ts";
import { observedScrollViewport } from "./computerElementIdentity.ts";
import { ScrollGearingStore } from "./scrollCalibration.ts";
import type { ScrollGearingFile } from "./scrollGearingFile.ts";
import {
  agentThreadId,
  resolvedScrollLegRoute,
  round2,
  SCROLL_PROBE_PX,
  SCROLL_PROBE_TRIGGER_PX,
  SCROLL_SETTLE_ARRIVAL_MIN_PX,
  SCROLL_SETTLE_ARRIVAL_TOLERANCE,
  type ComputerActionObservation,
  type ComputerCapturedWindow,
  type PreparedTarget,
  type ResolvedPointTarget,
} from "./computerManagerHelpers.ts";

export interface ComputerScrollCalibrationRunnerDeps {
  readonly backend: ComputerBackend;
  readonly actionSettleMs: number;
  readonly scrollGearingFile: ScrollGearingFile;
  readonly measureScrollTravel: (
    before: Uint8Array,
    after: Uint8Array,
  ) => number | undefined | Promise<number | undefined>;
  readonly getBackendCapabilities: () => ComputerCapabilities;
  readonly engageBackend: () => void;
  readonly withBackgroundProcessControl: <A>(
    threadId: string | undefined,
    windowId: string | undefined,
    action: () => Promise<A>,
  ) => Promise<A>;
  readonly getThreadCursor: (threadId: string) => ComputerPoint | undefined;
  readonly readWindows: (options?: {
    readonly fresh?: boolean;
    readonly requireComplete?: boolean;
  }) => Promise<readonly ComputerWindow[]>;
  readonly resolveScrollPointTarget: (
    target: ComputerTarget,
    threadId: string | undefined,
  ) => Promise<ResolvedPointTarget>;
  readonly prepareResolvedTarget: (
    target: PreparedTarget | undefined,
    threadId: string | undefined,
  ) => Promise<void>;
  readonly injectScoped: <T>(
    action: string,
    target: PreparedTarget,
    inject: () => Promise<T>,
  ) => Promise<T>;
  readonly settleAfterAction: (windowId: string | undefined) => Promise<void>;
  readonly captureFocusedWindow: (
    maxDimension?: number,
    options?: { readonly agentFocusOnly?: boolean },
  ) => Promise<ComputerCapturedWindow>;
  readonly focusedCapturableWindow: (
    agentFocusOnly?: boolean,
  ) => Promise<ComputerWindow | undefined>;
  readonly windowIdAtActionPoint: (point: ComputerPoint) => Promise<string | undefined>;
  readonly actionResult: (
    threadId: string | undefined,
    action: string,
    point: ComputerPoint | undefined,
    result: ComputerBackendActionResult | void,
    windowId?: string,
  ) => ComputerActionResult;
}

export function createComputerScrollCalibrationRunner(deps: ComputerScrollCalibrationRunnerDeps) {
  const screenshotBytes = new WeakMap<ComputerScreenshot, Uint8Array>();
  const scrollGearing = new ScrollGearingStore();

  async function prepareScrollTarget(
    target: ComputerTarget | null,
    threadId: string | undefined,
  ): Promise<ResolvedPointTarget | null> {
    const resolved = target ? await deps.resolveScrollPointTarget(target, threadId) : null;
    await deps.prepareResolvedTarget(resolved ?? undefined, threadId);
    return resolved;
  }

  async function injectScroll(
    resolved: ResolvedPointTarget | null,
    deltaX: number,
    deltaY: number,
    modifiers: readonly ComputerInputModifier[] | undefined,
  ): Promise<ComputerBackendActionResult | void> {
    return deps.injectScoped("computer_scroll", resolved ?? {}, () =>
      deps.backend.scroll(
        resolved?.point ?? null,
        deltaX,
        deltaY,
        resolved?.windowId,
        modifiers,
        resolved?.semantic,
      ),
    );
  }

  async function agentFocusWindowId(): Promise<string | undefined> {
    try {
      return (await deps.focusedCapturableWindow(true))?.id;
    } catch {
      return undefined;
    }
  }

  async function captureForMeasurement(
    windowId: string | undefined,
  ): Promise<ComputerCapturedWindow | undefined> {
    if (!deps.getBackendCapabilities().capture) return undefined;
    deps.engageBackend();
    try {
      return await timedComputerLeg("observe", async () => {
        if (windowId === undefined) {
          return await deps.captureFocusedWindow(COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION, {
            agentFocusOnly: true,
          });
        }
        return {
          screenshot: await deps.backend.captureScreenshot({
            kind: "window",
            windowId,
            maxDimension: COMPUTER_ACTION_OBSERVATION_MAX_DIMENSION,
          }),
          windowId,
        };
      });
    } catch {
      return undefined;
    }
  }

  function measurementBytes(screenshot: ComputerScreenshot): Uint8Array {
    let bytes = screenshotBytes.get(screenshot);
    if (!bytes) {
      bytes = Buffer.from(screenshot.bytesBase64, "base64");
      screenshotBytes.set(screenshot, bytes);
    }
    return bytes;
  }

  async function measureTravel(
    before: ComputerScreenshot,
    after: ComputerScreenshot,
  ): Promise<number | undefined> {
    if (before.bytesBase64 === after.bytesBase64) return 0;
    const scale = before.scale;
    if (scale === undefined || scale !== after.scale || scale <= 0) return undefined;
    const traveled = await deps.measureScrollTravel(
      measurementBytes(before),
      measurementBytes(after),
    );
    return traveled === undefined ? undefined : traveled / scale;
  }

  /** A travel opposing the injection is the correlator locking onto repetitive content, not a backward scroll, so it is suppressed. */
  async function measureLegTravel(
    from: ComputerScreenshot,
    to: ComputerScreenshot,
    injectedY: number,
  ): Promise<number | undefined> {
    const measured = await measureTravel(from, to);
    return measured !== undefined &&
      measured !== 0 &&
      injectedY !== 0 &&
      Math.sign(measured) !== Math.sign(injectedY)
      ? undefined
      : measured;
  }

  function learnLegTravel(
    key: string | undefined,
    appKey: string | undefined,
    injectedY: number,
    traveled: number | undefined,
  ): void {
    if (traveled === undefined || injectedY === 0) return;
    if (scrollGearing.learn(key, injectedY, traveled)) {
      deps.scrollGearingFile.learn(appKey, injectedY, traveled);
    }
  }

  async function settleAndMeasure(
    windowId: string | undefined,
    from: ComputerCapturedWindow,
    injectedY: number,
    windowKey?: string,
    appKey?: string,
  ): Promise<{
    readonly capture?: ComputerCapturedWindow;
    readonly traveled?: number;
  }> {
    if (deps.actionSettleMs > 0 && injectedY !== 0 && cuaConditionalSettleEnabled()) {
      const predictedGearing = scrollGearing.has(windowKey)
        ? scrollGearing.gearing(windowKey)
        : deps.scrollGearingFile.get(appKey);
      if (predictedGearing !== undefined) {
        const expectedY = injectedY * predictedGearing;
        const early = await captureForMeasurement(windowId);
        if (early) {
          const traveled = await measureLegTravel(from.screenshot, early.screenshot, injectedY);
          if (
            traveled !== undefined &&
            Math.abs(traveled - expectedY) <=
              Math.max(
                SCROLL_SETTLE_ARRIVAL_MIN_PX,
                Math.abs(expectedY) * SCROLL_SETTLE_ARRIVAL_TOLERANCE,
              )
          ) {
            learnLegTravel(windowKey ?? windowId, appKey, injectedY, traveled);
            currentComputerCall()?.timing?.count("settle_skipped");
            return { capture: early, traveled };
          }
        }
      }
    }
    if (deps.actionSettleMs > 0) {
      await timedComputerLeg("settle", () => deps.settleAfterAction(windowId));
    }
    const capture = await captureForMeasurement(windowId);
    if (!capture) return {};
    const traveled = await measureLegTravel(from.screenshot, capture.screenshot, injectedY);
    learnLegTravel(windowKey ?? windowId, appKey, injectedY, traveled);
    return { capture, ...(traveled === undefined ? {} : { traveled }) };
  }

  async function scroll(
    threadId: string | undefined,
    target: ComputerTarget | null,
    deltaX: number,
    deltaY: number,
  ): Promise<ComputerActionResult> {
    return deps.withBackgroundProcessControl(threadId, target?.windowId, async () => {
      const resolved = await timedComputerLeg("resolve", () =>
        prepareScrollTarget(target, threadId),
      );
      const result = await injectScroll(resolved, deltaX, deltaY, undefined);
      return deps.actionResult(
        threadId,
        "computer_scroll",
        observedScrollViewport(target) ? undefined : resolved?.point,
        result,
        resolved?.windowId,
      );
    });
  }

  async function scrollCalibrated(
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
    return deps.withBackgroundProcessControl(threadId, target?.windowId, async () => {
      // Preparing the target clears the pinned focus, so read the cursor position and focus first; they name the observed window.
      const attributed = agentThreadId(threadId);
      const cursorPoint =
        target !== null ? undefined : attributed ? deps.getThreadCursor(attributed) : undefined;
      const preClearFocusId = target !== null ? undefined : await agentFocusWindowId();
      const resolved = await timedComputerLeg("resolve", () =>
        prepareScrollTarget(target, threadId),
      );
      const observedWindowId =
        resolved?.windowId ??
        (resolved?.point ? await deps.windowIdAtActionPoint(resolved.point) : undefined) ??
        (cursorPoint ? await deps.windowIdAtActionPoint(cursorPoint) : undefined) ??
        preClearFocusId ??
        (await agentFocusWindowId());
      const before = !options.observe ? undefined : await captureForMeasurement(observedWindowId);

      // Gearing keys are route-scoped because an AX scroll-bar press and a wheel gesture move the same window different distances.
      const observedWindow =
        observedWindowId === undefined
          ? undefined
          : (await deps.readWindows()).find((window) => window.id === observedWindowId);
      const appKey =
        observedWindow?.appName ??
        (observedWindow?.pid !== undefined ? `pid:${observedWindow.pid}` : undefined);
      const windowKey = (route: string) =>
        observedWindowId === undefined ? undefined : `${observedWindowId}|${route}`;
      const durableKey = (route: string) =>
        appKey === undefined ? undefined : `${appKey}|${route}`;
      const plannedRoute = (legDeltaX: number) =>
        resolved?.semantic !== undefined && legDeltaX === 0 && !options.modifiers?.length
          ? "ax"
          : "wheel";
      const legRoute = resolvedScrollLegRoute;
      const measured = (route: string) =>
        scrollGearing.has(windowKey(route)) ||
        deps.scrollGearingFile.get(durableKey(route)) !== undefined;
      const plan = (route: string, requested: number) =>
        scrollGearing.plan(
          windowKey(route),
          requested,
          deps.scrollGearingFile.get(durableKey(route)),
        );

      let injectedX = 0;
      let injectedY = 0;
      let after: ComputerCapturedWindow | undefined;
      let traveledY: number | undefined;
      let result: ComputerBackendActionResult | void;
      const routes: string[] = [];
      let reportedGearing: number | undefined;

      if (
        before !== undefined &&
        observedWindowId !== undefined &&
        !observedScrollViewport(target) &&
        !measured(plannedRoute(0)) &&
        Math.abs(deltaY) > SCROLL_PROBE_TRIGGER_PX
      ) {
        const probe = Math.sign(deltaY) * SCROLL_PROBE_PX;
        const probeResult = await injectScroll(resolved, 0, probe, options.modifiers);
        result = probeResult;
        const probeInjected = probeResult?.scrollDelta?.deltaY ?? probe;
        injectedY += probeInjected;
        const probeRoute = legRoute(probeResult, plannedRoute(0));
        routes.push(probeRoute);
        const probeLeg = await settleAndMeasure(
          observedWindowId,
          before,
          probeInjected,
          windowKey(probeRoute),
          durableKey(probeRoute),
        );
        after = probeLeg.capture;
        const covered =
          probeLeg.traveled !== undefined && Math.sign(probeLeg.traveled) === Math.sign(deltaY)
            ? probeLeg.traveled
            : probeInjected;
        const remainder = Math.abs(covered) >= Math.abs(deltaY) ? 0 : deltaY - covered;
        const legX = plan(plannedRoute(deltaX), deltaX);
        const legY = plan(plannedRoute(deltaX), remainder);
        if (legX !== 0 || legY !== 0) {
          const remainderResult = await injectScroll(resolved, legX, legY, options.modifiers);
          result = remainderResult;
          injectedX += remainderResult?.scrollDelta?.deltaX ?? legX;
          injectedY += remainderResult?.scrollDelta?.deltaY ?? legY;
          const remainderRoute = legRoute(remainderResult, plannedRoute(deltaX));
          routes.push(remainderRoute);
          if (after) {
            const remainderLeg = await settleAndMeasure(
              observedWindowId,
              after,
              remainderResult?.scrollDelta?.deltaY ?? legY,
              windowKey(remainderRoute),
              durableKey(remainderRoute),
            );
            after = remainderLeg.capture;
            traveledY =
              probeLeg.traveled !== undefined && remainderLeg.traveled !== undefined
                ? probeLeg.traveled + remainderLeg.traveled
                : undefined;
          }
        } else {
          traveledY = probeLeg.traveled;
        }
      } else {
        const route = plannedRoute(deltaX);
        injectedX = plan(route, deltaX);
        injectedY = plan(route, deltaY);
        result = await injectScroll(resolved, injectedX, injectedY, options.modifiers);
        injectedX = result?.scrollDelta?.deltaX ?? injectedX;
        injectedY = result?.scrollDelta?.deltaY ?? injectedY;
        const actualRoute = legRoute(result, route);
        routes.push(actualRoute);
        if (before) {
          const leg = await settleAndMeasure(
            observedWindowId,
            before,
            injectedY,
            windowKey(actualRoute),
            durableKey(actualRoute),
          );
          after = leg.capture;
          traveledY = leg.traveled;
        }
      }
      const reportRoute = routes[routes.length - 1];
      if (observedWindowId !== undefined && reportRoute !== undefined) {
        const key = windowKey(reportRoute);
        reportedGearing = scrollGearing.has(key)
          ? scrollGearing.gearing(key)
          : (deps.scrollGearingFile.get(durableKey(reportRoute)) ?? 1);
      }

      const base = deps.actionResult(
        threadId,
        "computer_scroll",
        observedScrollViewport(target) ? undefined : resolved?.point,
        result,
        resolved?.windowId,
      );
      return {
        result: {
          ...base,
          scroll: {
            requested: { deltaX, deltaY },
            injected: { deltaX: round2(injectedX), deltaY: round2(injectedY) },
            ...(traveledY === undefined ? {} : { traveledY: round2(traveledY) }),
            ...(reportedGearing === undefined ? {} : { gearing: round2(reportedGearing) }),
            ...(routes.length === 0 ? {} : { routes }),
          },
        },
        ...(after ? { observation: after } : {}),
      };
    });
  }

  return {
    scroll,
    scrollCalibrated,
  };
}
