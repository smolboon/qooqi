// FILE: AutomationDagService.ts
// Purpose: Effect Layer wiring `AutomationDagService` with authoritative Stable beta gating,
//          isolated `<qooqiHome>/userdata/automation-dag/` atomic storage, optional background
//          wait polling with Scope finalizer teardown, and Qooqi's built-in watch-gate probes.
// Layer: Server automation DAG service implementation

import path from "node:path";

import { Effect, Layer, Option } from "effect";

import { AutomationWatchGates } from "../../automation/Services/AutomationWatchGates.ts";
import { ServerConfig } from "../../config.ts";
import {
  AgentWaitsManager,
  type AgentWaitProbeDependencies,
  type AgentWaitWakeupHandler,
  type AutomationDagClock,
} from "../agentWaitsService.ts";
import { AutomationLinksStore } from "../automationLinksDag.ts";
import {
  createAutomationDagDisabledError,
  isAutomationDagBetaEnabled,
  type AutomationDagDesktopFlavor,
} from "../betaGate.ts";
import { AutomationDagError } from "../errors.ts";
import { AUTOMATION_DAG_DIR_NAME, resolveAutomationDagRootDir } from "../storagePaths.ts";
import {
  evaluateAutomationOutputRules,
  validateAndEvaluateAutomationOutput,
  validateTypedAutomationOutput,
} from "../typedOutputs.ts";
import {
  AutomationDagService,
  type AutomationDagServiceShape,
} from "../Services/AutomationDagService.ts";

export interface MakeAutomationDagServiceOptions {
  /** Override Qooqi home directory (resolves `<qooqiHome>/userdata/automation-dag`). */
  readonly qooqiHome?: string | undefined;
  /** Override exact storage root directory. Takes precedence over `qooqiHome`. */
  readonly rootDir?: string | undefined;
  /** Explicit desktop flavor override for beta-gate evaluation (primarily for tests). */
  readonly desktopFlavor?: AutomationDagDesktopFlavor | undefined;
  /** Explicit feature gate override; defaults to `isAutomationDagBetaEnabled(desktopFlavor)`. */
  readonly enabled?: boolean | undefined;
  /** Injectable wall/monotonic clock for deterministic tests and sleep-gap handling. */
  readonly clock?: AutomationDagClock | undefined;
  /** Injectable safe probe dependencies (integrating Qooqi's built-in `WatchGateEvaluator`). */
  readonly probes?: AgentWaitProbeDependencies | undefined;
  /** Wakeup callback invoked once per settled wait with deduplicated delivery. */
  readonly onWakeup?: AgentWaitWakeupHandler | undefined;
  /** Optional background polling interval in ms (disabled when omitted or <= 0, and always inert on Stable). */
  readonly backgroundPollIntervalMs?: number | undefined;
  /** Whether to immediately recover persisted waits from disk on service startup (inert on Stable). */
  readonly recoverOnStartup?: boolean | undefined;
  readonly maxFanOut?: number | undefined;
  readonly maxCascadeDepth?: number | undefined;
  readonly maxActiveWaitsPerOwner?: number | undefined;
}

function toAutomationDagError(cause: unknown): AutomationDagError {
  if (cause instanceof AutomationDagError) return cause;
  return new AutomationDagError({
    code: "STORAGE_ERROR",
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

function disabledFailure(): Effect.Effect<never, AutomationDagError> {
  return Effect.fail(createAutomationDagDisabledError());
}

const buildScopedAutomationDagService = (
  rootDir: string,
  options: MakeAutomationDagServiceOptions,
) =>
  Effect.gen(function* () {
    const enabled = options.enabled ?? isAutomationDagBetaEnabled(options.desktopFlavor);

    const linksStore = new AutomationLinksStore({
      rootDir,
      ...(options.clock !== undefined ? { nowMs: options.clock.nowMs } : {}),
      ...(options.maxFanOut !== undefined ? { maxFanOut: options.maxFanOut } : {}),
      ...(options.maxCascadeDepth !== undefined
        ? { maxCascadeDepth: options.maxCascadeDepth }
        : {}),
    });

    const waitsManager = new AgentWaitsManager({
      rootDir,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.probes !== undefined ? { probes: options.probes } : {}),
      ...(options.onWakeup !== undefined ? { onWakeup: options.onWakeup } : {}),
      ...(options.maxActiveWaitsPerOwner !== undefined
        ? { maxActiveWaitsPerOwner: options.maxActiveWaitsPerOwner }
        : {}),
    });

    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let pollInProgress = false;
    let disposed = false;

    // On Stable (`enabled === false`), never read disk, never start background timers,
    // and never fire wakeups — persisted pre-release files stay strictly inert.
    if (enabled && options.recoverOnStartup) {
      yield* Effect.tryPromise({
        try: () => waitsManager.recoverFromDisk(),
        catch: toAutomationDagError,
      });
    }

    if (
      enabled &&
      options.backgroundPollIntervalMs !== undefined &&
      options.backgroundPollIntervalMs > 0
    ) {
      pollTimer = setInterval(() => {
        if (pollInProgress || disposed) return;
        pollInProgress = true;
        // `Promise.resolve().then` also contains a synchronous throw, so a failing
        // poll can neither leak an unhandled rejection nor wedge `pollInProgress`.
        void Promise.resolve()
          .then(() => waitsManager.pollDueWaits())
          .catch(() => undefined)
          .finally(() => {
            pollInProgress = false;
          });
      }, options.backgroundPollIntervalMs);
      pollTimer.unref?.();
    }

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disposed = true;
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }),
    );

    const gateAsync = <A>(task: () => Promise<A>): Effect.Effect<A, AutomationDagError> =>
      enabled
        ? Effect.tryPromise({
            try: task,
            catch: toAutomationDagError,
          })
        : disabledFailure();

    const gateSync = <A>(task: () => A): Effect.Effect<A, AutomationDagError> =>
      enabled
        ? Effect.try({
            try: task,
            catch: toAutomationDagError,
          })
        : disabledFailure();

    return {
      enabled,
      rootDir,

      validateTypedOutput: (input) => gateSync(() => validateTypedAutomationOutput(input)),
      evaluateOutputRules: (input) => gateSync(() => evaluateAutomationOutputRules(input)),
      validateAndEvaluateOutput: (input) =>
        gateSync(() => validateAndEvaluateAutomationOutput(input)),

      addLink: (input) => gateAsync(() => linksStore.addEdge(input)),
      updateLink: (input) => gateAsync(() => linksStore.updateEdge(input)),
      removeLink: (id) => gateAsync(() => linksStore.removeEdge(id)),
      getLink: (id) => gateAsync(() => linksStore.getEdge(id)),
      listLinks: (filter) => gateAsync(() => linksStore.listEdges(filter)),
      planCascade: (outcome, planOptions) =>
        gateAsync(() => linksStore.planDispatches(outcome, planOptions)),

      createWait: (input) => gateAsync(() => waitsManager.createWait(input)),
      getWait: (id) => gateAsync(() => waitsManager.getWait(id)),
      listWaits: (filter) => gateAsync(() => waitsManager.listWaits(filter)),
      cancelWait: (id, reason) => gateAsync(() => waitsManager.cancelWait(id, reason)),
      pollDueWaits: () => gateAsync(() => waitsManager.pollDueWaits()),
      recoverFromDisk: () => gateAsync(() => waitsManager.recoverFromDisk()),
      configureRuntimeHooks: (hooks) => gateSync(() => waitsManager.configureRuntimeHooks(hooks)),
    } satisfies AutomationDagServiceShape;
  });

export const makeAutomationDagService = (options: MakeAutomationDagServiceOptions = {}) =>
  Effect.gen(function* () {
    const rootDir =
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : options.qooqiHome !== undefined
          ? resolveAutomationDagRootDir(options.qooqiHome)
          : path.join((yield* ServerConfig).stateDir, AUTOMATION_DAG_DIR_NAME);

    const watchGatesOption = yield* Effect.serviceOption(AutomationWatchGates);
    const mergedProbes: AgentWaitProbeDependencies | undefined =
      options.probes?.evaluateWatchGate !== undefined
        ? options.probes
        : Option.isSome(watchGatesOption)
          ? {
              ...options.probes,
              evaluateWatchGate: watchGatesOption.value.evaluate,
            }
          : options.probes;

    return yield* buildScopedAutomationDagService(rootDir, {
      ...options,
      ...(mergedProbes !== undefined ? { probes: mergedProbes } : {}),
    });
  });

/**
 * Standalone scoped Effect layer when `rootDir` or `qooqiHome` is supplied explicitly
 * (does not require `ServerConfig`).
 */
export const makeAutomationDagServiceLayer = (
  options: MakeAutomationDagServiceOptions &
    ({ readonly rootDir: string } | { readonly qooqiHome: string }),
): Layer.Layer<AutomationDagService, AutomationDagError> =>
  Layer.effect(
    AutomationDagService,
    buildScopedAutomationDagService(
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : resolveAutomationDagRootDir(options.qooqiHome!),
      options,
    ),
  );

/** Live layer wired to `ServerConfig` (`<stateDir>/automation-dag`) and optional `AutomationWatchGates`. */
export const AutomationDagServiceLive = Layer.effect(
  AutomationDagService,
  makeAutomationDagService(),
);
