/**
 * AcpTurnIdleWatchdog - idle-progress backstop for ACP provider turns.
 *
 * ACP providers (Grok, Cursor, Devin) drive a turn by issuing a single
 * `session/prompt` JSON-RPC request to the child agent. That request only
 * settles when the agent finishes the turn. If the child stays alive but goes
 * silent — wedged on an internal retry loop, a stalled upstream API call, or a
 * deadlock — the request never settles, no `turn.completed` is ever emitted, and
 * the UI shows "Working" forever (observed in the wild as a turn stuck for
 * 15+ hours).
 *
 * A process *crash* mid-prompt is already handled (the transport fails the
 * pending request). This watchdog covers the remaining gap: the alive-but-hung
 * child. It is a fail-safe for hangs, NOT a wall-clock cap on legitimate long
 * turns — real turn-progress events reset it (see
 * {@link isAcpTurnProgressEventTag}), and it pauses entirely while the turn is
 * legitimately blocked on a human approval. Heartbeats like mode/config/usage
 * updates must not keep a finished-but-unsettled prompt alive forever.
 *
 * @module AcpTurnIdleWatchdog
 */
import type { TurnIdleTimeout } from "@qooqi/contracts";
import { Effect, Fiber, Scope } from "effect";

/**
 * ACP session-event tags that prove the agent is still doing turn work.
 * Mode/command/usage updates alone are not progress: they can keep arriving
 * after the agent has stopped producing output while `session/prompt` hangs,
 * which would otherwise prevent the idle watchdog from ever firing.
 */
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
  /** Wall-clock epoch milliseconds (defaults to `Date.now`). */
  readonly nowWallMs?: () => number;
  /** Monotonic milliseconds (defaults to {@link defaultMonotonicMs}). */
  readonly nowMonotonicMs?: () => number;
  /**
   * Wall-vs-monotonic divergence above this threshold (ms) is credited as host
   * sleep/hibernate instead of turn silence (defaults to 2,000 ms).
   */
  readonly sleepGapThresholdMs?: number;
}

export function defaultMonotonicMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Number(process.hrtime.bigint() / 1_000_000n);
}

/**
 * Computes host sleep/hibernate time between two paired `(wallClockMs, monotonicMs)`
 * checkpoints.
 *
 * `sleepGapMs = Math.max(0, Δwall - Δmonotonic)`:
 * - During sleep/hibernate, wall clock advances while the monotonic clock pauses
 *   (or lags far behind), yielding a positive gap above `thresholdMs`.
 * - During backward wall-clock NTP adjustments, `Δwall < Δmonotonic`, so the
 *   result clamps to `0` and never shrinks the watchdog timeout.
 */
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
  /** Advance paired clocks and compute sleep-immune silence since `lastActivityAt`. */
  readonly measureIdleMs: (lastActivityAt: number) => AcpTurnIdleMeasurement;
  /** Reset credited sleep and re-anchor the paired clock checkpoint. */
  readonly reset: (lastActivityAt?: number) => void;
}

/**
 * Stateful paired-clock tracker that subtracts host sleep/hibernate gaps from
 * wall-clock silence while preserving monotonic behavior across backward NTP
 * wall-clock adjustments.
 */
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
        // New activity supersedes sleep gaps credited to earlier silence. If the
        // activity timestamp landed *before* a sleep gap on this same tick, carry
        // only the portion of this tick's sleep gap that occurred after it.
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
  /** How long the turn may go without any inbound ACP activity before it is force-failed. */
  readonly idleTimeoutMs: number;
  /** Optional live override for work whose liveness is known outside the parent ACP stream. */
  readonly currentIdleTimeoutMs?: () => number;
  /** Cadence at which the watchdog re-evaluates idle progress. */
  readonly checkIntervalMs: number;
  /** Scope the watchdog fiber is forked into (the session scope). */
  readonly scope: Scope.Closeable;
  /** True while the watched turn is still the session's active turn. */
  readonly isTurnActive: () => boolean;
  /** True while the turn is legitimately blocked on a human (pending approval / elicitation). */
  readonly isAwaitingHuman: () => boolean;
  /** Epoch-ms timestamp of the last inbound activity observed for the turn. */
  readonly lastActivityAt: () => number;
  /** Reset the activity clock to "now" (used while awaiting human input). */
  readonly touchActivity: () => void;
  /** Invoked once when the idle timeout elapses; should force-fail and unwind the turn. */
  readonly onIdleTimeout: (idleMs: number) => Effect.Effect<void>;
}

/** The action the watchdog takes after evaluating a single idle-progress tick. */
export type AcpTurnIdleTickDecision = "stop" | "touch" | "timeout" | "continue";

/**
 * Pure decision for one watchdog tick — extracted so the reliability-critical
 * logic is unit-testable without a clock or fibers:
 *  - `stop`:     the turn is no longer active; the watchdog should exit.
 *  - `touch`:    the turn is legitimately blocked on a human; refresh the clock.
 *  - `timeout`:  the turn has been silent past the threshold; force-fail it.
 *  - `continue`: still within budget; keep watching.
 */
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

/**
 * Resolves an idle-timeout (ms) from an optional environment override, falling
 * back to `defaultMs` when the variable is unset, empty, non-numeric, or
 * non-positive (so a typo can never silently disable the backstop).
 */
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

/**
 * Forks an idle-progress watchdog for a single ACP turn into the session scope.
 *
 * The loop wakes every `checkIntervalMs` and:
 *  - exits once the watched turn is no longer active (normal completion already
 *    cleared it, or the session stopped);
 *  - keeps the activity clock fresh while the turn waits on a human decision, so
 *    the turn cannot trip the watchdog the instant it resumes;
 *  - force-fails the turn via `onIdleTimeout` once it has been completely silent
 *    for `idleTimeoutMs`.
 *
 * The returned fiber self-terminates when the turn ends; callers may ignore it
 * (it is also unwound when the session scope closes).
 */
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
          // The agent is blocked on a human decision, not hung: keep the clock
          // fresh so the turn cannot trip the watchdog the instant it resumes.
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
