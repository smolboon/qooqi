import type { TurnIdleTimeout } from "@qooqi/contracts";
import { Effect, Fiber, Scope } from "effect";

/** Mode/command/usage updates are not progress: they keep arriving while session/prompt hangs and would stop the watchdog from firing. */
export function isAcpTurnProgressEventTag(tag: string): boolean {
  switch (tag) {
    case "ContentDelta":
    case "ToolCallUpdated":
    case "PlanUpdated":
    case "AssistantItemStarted":
    case "AssistantItemCompleted":
      return true;
    default:
      return false;
  }
}

export interface TurnIdlePolicy {
  readonly readTurnIdleTimeout?: () => TurnIdleTimeout;
}

export function turnIdleBudgetMs(policy: TurnIdlePolicy | undefined, fallbackMs: number): number {
  const choice = policy?.readTurnIdleTimeout?.() ?? "default";
  if (choice === "off") return Infinity;
  return choice === "default" ? fallbackMs : Number(choice) * 60_000;
}

/**
 * Minimum wall-clock vs monotonic-clock divergence treated as host sleep or
 * hibernate rather than ordinary timer/scheduler jitter.
 */
export const DEFAULT_ACP_TURN_IDLE_SLEEP_GAP_THRESHOLD_MS = 2_000;

export interface AcpTurnIdleClockSnapshot {
  readonly wallClockMs: number;
  readonly monotonicMs: number;
}

export interface AcpTurnIdleWatchdogClocks {
  readonly nowWallMs?: () => number;
  readonly nowMonotonicMs?: () => number;
  readonly sleepGapThresholdMs?: number;
}

export function defaultMonotonicMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Number(process.hrtime.bigint() / 1_000_000n);
}

/** Computes host sleep/hibernate time between paired wall/monotonic checkpoints, clamping backward NTP jumps to 0. */
export function computeSleepGapMs(input: {
  readonly previous: AcpTurnIdleClockSnapshot;
  readonly current: AcpTurnIdleClockSnapshot;
  readonly thresholdMs?: number;
}): number {
  const deltaWall = input.current.wallClockMs - input.previous.wallClockMs;
  const deltaMonotonic = Math.max(0, input.current.monotonicMs - input.previous.monotonicMs);
  const rawSleepGapMs = Math.max(0, deltaWall - deltaMonotonic);
  const thresholdMs = Math.max(
    0,
    input.thresholdMs ?? DEFAULT_ACP_TURN_IDLE_SLEEP_GAP_THRESHOLD_MS,
  );
  return rawSleepGapMs > thresholdMs ? rawSleepGapMs : 0;
}

export interface AcpTurnIdleMeasurement {
  readonly idleMs: number;
  readonly sleepGapMs: number;
  readonly creditedSleepMs: number;
}

export interface AcpTurnIdleSleepTracker {
  readonly measureIdleMs: (lastActivityAt: number) => AcpTurnIdleMeasurement;
  readonly reset: (lastActivityAt?: number) => void;
}

export function createAcpTurnIdleSleepTracker(
  options: AcpTurnIdleWatchdogClocks & {
    readonly initialLastActivityAt?: number;
  } = {},
): AcpTurnIdleSleepTracker {
  const nowWallMs = options.nowWallMs ?? Date.now;
  const nowMonotonicMs = options.nowMonotonicMs ?? defaultMonotonicMs;
  const thresholdMs = Math.max(
    0,
    options.sleepGapThresholdMs ?? DEFAULT_ACP_TURN_IDLE_SLEEP_GAP_THRESHOLD_MS,
  );

  let checkpoint: AcpTurnIdleClockSnapshot = {
    wallClockMs: nowWallMs(),
    monotonicMs: nowMonotonicMs(),
  };
  let creditedSleepMs = 0;
  let lastObservedActivityAt: number | undefined = options.initialLastActivityAt;

  return {
    measureIdleMs(lastActivityAt: number): AcpTurnIdleMeasurement {
      const current: AcpTurnIdleClockSnapshot = {
        wallClockMs: nowWallMs(),
        monotonicMs: nowMonotonicMs(),
      };
      const deltaMonotonic = Math.max(0, current.monotonicMs - checkpoint.monotonicMs);
      const sleepGapMs = computeSleepGapMs({
        previous: checkpoint,
        current,
        thresholdMs,
      });
      checkpoint = current;

      if (lastObservedActivityAt !== undefined && lastActivityAt !== lastObservedActivityAt) {
        // New activity supersedes sleep gaps credited to earlier silence; carry only the portion of this tick's gap after it.
        creditedSleepMs =
          sleepGapMs > 0 && current.wallClockMs - lastActivityAt > deltaMonotonic + thresholdMs
            ? Math.min(
                sleepGapMs,
                Math.max(0, current.wallClockMs - lastActivityAt - deltaMonotonic),
              )
            : 0;
      } else {
        creditedSleepMs += sleepGapMs;
      }
      lastObservedActivityAt = lastActivityAt;

      const idleMs = Math.max(0, current.wallClockMs - lastActivityAt - creditedSleepMs);
      return {
        idleMs,
        sleepGapMs,
        creditedSleepMs,
      };
    },
    reset(lastActivityAt?: number): void {
      checkpoint = {
        wallClockMs: nowWallMs(),
        monotonicMs: nowMonotonicMs(),
      };
      creditedSleepMs = 0;
      lastObservedActivityAt = lastActivityAt;
    },
  };
}

export interface AcpTurnIdleWatchdogParams extends AcpTurnIdleWatchdogClocks {
  readonly idleTimeoutMs: number;
  readonly currentIdleTimeoutMs?: () => number;
  readonly checkIntervalMs: number;
  readonly scope: Scope.Closeable;
  readonly isTurnActive: () => boolean;
  readonly isAwaitingHuman: () => boolean;
  readonly lastActivityAt: () => number;
  readonly touchActivity: () => void;
  readonly onIdleTimeout: (idleMs: number) => Effect.Effect<void>;
}

export type AcpTurnIdleTickDecision = "stop" | "touch" | "timeout" | "continue";

export function evaluateAcpTurnIdleTick(input: {
  readonly isTurnActive: boolean;
  readonly isAwaitingHuman: boolean;
  readonly idleMs: number;
  readonly idleTimeoutMs: number;
}): AcpTurnIdleTickDecision {
  if (!input.isTurnActive) {
    return "stop";
  }
  if (input.isAwaitingHuman) {
    return "touch";
  }
  return input.idleMs >= input.idleTimeoutMs ? "timeout" : "continue";
}

export function resolveAcpTurnIdleTimeoutMs(input: {
  readonly envVar: string;
  readonly defaultMs: number;
  readonly env?: NodeJS.ProcessEnv;
}): number {
  const raw = (input.env ?? process.env)[input.envVar]?.trim();
  if (!raw) {
    return input.defaultMs;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : input.defaultMs;
}

export const forkAcpTurnIdleWatchdog = (
  params: AcpTurnIdleWatchdogParams,
): Effect.Effect<Fiber.Fiber<void>> =>
  Effect.gen(function* () {
    const tracker = createAcpTurnIdleSleepTracker({
      ...(params.nowWallMs ? { nowWallMs: params.nowWallMs } : {}),
      ...(params.nowMonotonicMs ? { nowMonotonicMs: params.nowMonotonicMs } : {}),
      ...(params.sleepGapThresholdMs !== undefined
        ? { sleepGapThresholdMs: params.sleepGapThresholdMs }
        : {}),
      initialLastActivityAt: params.lastActivityAt(),
    });
    const loop = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(params.checkIntervalMs);
        const { idleMs } = tracker.measureIdleMs(params.lastActivityAt());
        const currentIdleTimeoutMs = params.currentIdleTimeoutMs?.() ?? params.idleTimeoutMs;
        const decision = evaluateAcpTurnIdleTick({
          isTurnActive: params.isTurnActive(),
          isAwaitingHuman: params.isAwaitingHuman(),
          idleMs,
          idleTimeoutMs: currentIdleTimeoutMs,
        });
        if (decision === "stop") {
          return;
        }
        if (decision === "touch") {
          params.touchActivity();
          tracker.reset(params.lastActivityAt());
          continue;
        }
        if (decision === "timeout") {
          yield* params.onIdleTimeout(idleMs);
          return;
        }
      }
    });
    return yield* loop.pipe(Effect.forkIn(params.scope));
  });
