import { Deferred, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";

import {
  computeSleepGapMs,
  createAcpTurnIdleSleepTracker,
  DEFAULT_ACP_TURN_IDLE_SLEEP_GAP_THRESHOLD_MS,
  evaluateAcpTurnIdleTick,
  forkAcpTurnIdleWatchdog,
  isAcpTurnProgressEventTag,
  resolveAcpTurnIdleTimeoutMs,
  turnIdleBudgetMs,
} from "./AcpTurnIdleWatchdog.ts";

describe("turn inactivity policy", () => {
  it("inherits host defaults and resolves explicit minutes or off", () => {
    for (const fallback of [600_000, 900_000, 1_800_000, 12345]) {
      expect(turnIdleBudgetMs(undefined, fallback)).toBe(fallback);
      expect(turnIdleBudgetMs({ readTurnIdleTimeout: () => "default" }, fallback)).toBe(fallback);
      expect(turnIdleBudgetMs({ readTurnIdleTimeout: () => "20" }, fallback)).toBe(1_200_000);
      expect(turnIdleBudgetMs({ readTurnIdleTimeout: () => "off" }, fallback)).toBe(Infinity);
    }
  });
});

describe("isAcpTurnProgressEventTag", () => {
  it("classifies genuine turn-progress events as progress", () => {
    expect(isAcpTurnProgressEventTag("ContentDelta")).toBe(true);
    expect(isAcpTurnProgressEventTag("ToolCallUpdated")).toBe(true);
    expect(isAcpTurnProgressEventTag("PlanUpdated")).toBe(true);
    expect(isAcpTurnProgressEventTag("AssistantItemStarted")).toBe(true);
    expect(isAcpTurnProgressEventTag("AssistantItemCompleted")).toBe(true);
  });
  it("does not treat heartbeats or unknown tags as progress", () => {
    expect(isAcpTurnProgressEventTag("ModeChanged")).toBe(false);
    expect(isAcpTurnProgressEventTag("UsageUpdated")).toBe(false);
    expect(isAcpTurnProgressEventTag("unknown")).toBe(false);
  });
});

describe("evaluateAcpTurnIdleTick", () => {
  it("stops once the turn is no longer active, regardless of idle state", () => {
    expect(
      evaluateAcpTurnIdleTick({
        isTurnActive: false,
        isAwaitingHuman: false,
        idleMs: 10_000_000,
        idleTimeoutMs: 1,
      }),
    ).toBe("stop");
  });

  it("refreshes the clock while the turn is legitimately blocked on a human", () => {
    expect(
      evaluateAcpTurnIdleTick({
        isTurnActive: true,
        isAwaitingHuman: true,
        idleMs: 10_000_000,
        idleTimeoutMs: 1,
      }),
    ).toBe("touch");
  });

  it("keeps watching while the turn is still within the idle budget", () => {
    expect(
      evaluateAcpTurnIdleTick({
        isTurnActive: true,
        isAwaitingHuman: false,
        idleMs: 5_000,
        idleTimeoutMs: 600_000,
      }),
    ).toBe("continue");
  });

  it("times out at or past the threshold", () => {
    expect(
      evaluateAcpTurnIdleTick({
        isTurnActive: true,
        isAwaitingHuman: false,
        idleMs: 600_000,
        idleTimeoutMs: 600_000,
      }),
    ).toBe("timeout");
    expect(
      evaluateAcpTurnIdleTick({
        isTurnActive: true,
        isAwaitingHuman: false,
        idleMs: 600_001,
        idleTimeoutMs: 600_000,
      }),
    ).toBe("timeout");
  });
});

describe("resolveAcpTurnIdleTimeoutMs", () => {
  const envVar = "QOOQI_TEST_TURN_IDLE_TIMEOUT_MS";
  const defaultMs = 600_000;

  it("falls back to the default when unset, blank, or non-numeric", () => {
    expect(resolveAcpTurnIdleTimeoutMs({ envVar, defaultMs, env: {} })).toBe(defaultMs);
    expect(resolveAcpTurnIdleTimeoutMs({ envVar, defaultMs, env: { [envVar]: "   " } })).toBe(
      defaultMs,
    );
    expect(resolveAcpTurnIdleTimeoutMs({ envVar, defaultMs, env: { [envVar]: "soon" } })).toBe(
      defaultMs,
    );
  });

  it("rejects non-positive overrides so a typo cannot disable the backstop", () => {
    expect(resolveAcpTurnIdleTimeoutMs({ envVar, defaultMs, env: { [envVar]: "0" } })).toBe(
      defaultMs,
    );
    expect(resolveAcpTurnIdleTimeoutMs({ envVar, defaultMs, env: { [envVar]: "-5000" } })).toBe(
      defaultMs,
    );
  });

  it("accepts a positive numeric override (trimmed)", () => {
    expect(resolveAcpTurnIdleTimeoutMs({ envVar, defaultMs, env: { [envVar]: "30000" } })).toBe(
      30_000,
    );
    expect(resolveAcpTurnIdleTimeoutMs({ envVar, defaultMs, env: { [envVar]: "  45000  " } })).toBe(
      45_000,
    );
  });
});

describe("forkAcpTurnIdleWatchdog", () => {
  it("force-fails a turn that has been idle past the threshold", async () => {
    const program = Effect.gen(function* () {
      const scope = yield* Scope.make();
      const fired = yield* Deferred.make<number>();
      let active = true;

      yield* forkAcpTurnIdleWatchdog({
        idleTimeoutMs: 1,
        checkIntervalMs: 1,
        scope,
        isTurnActive: () => active,
        isAwaitingHuman: () => false,
        // Epoch baseline → the turn reads as effectively infinitely idle.
        lastActivityAt: () => 0,
        touchActivity: () => {},
        onIdleTimeout: (idleMs) =>
          Effect.gen(function* () {
            active = false;
            yield* Deferred.succeed(fired, idleMs);
          }),
      });

      const idleMs = yield* Deferred.await(fired);
      yield* Scope.close(scope, Exit.void);
      return idleMs;
    });

    const idleMs = await Effect.runPromise(program);
    expect(idleMs).toBeGreaterThan(0);
  });

  it("does not fire while the turn keeps reporting fresh activity", async () => {
    const program = Effect.gen(function* () {
      const scope = yield* Scope.make();
      let fired = false;

      yield* forkAcpTurnIdleWatchdog({
        idleTimeoutMs: 60_000,
        checkIntervalMs: 1,
        scope,
        isTurnActive: () => true,
        isAwaitingHuman: () => false,
        // Always "just now" → never crosses the 60s threshold.
        lastActivityAt: () => Date.now(),
        touchActivity: () => {},
        onIdleTimeout: () =>
          Effect.sync(() => {
            fired = true;
          }),
      });

      yield* Effect.sleep(25);
      yield* Scope.close(scope, Exit.void);
      return fired;
    });

    const fired = await Effect.runPromise(program);
    expect(fired).toBe(false);
  });

  it("uses the live timeout override for provider work hidden from the parent stream", async () => {
    const program = Effect.gen(function* () {
      const scope = yield* Scope.make();
      let fired = false;
      let nestedWorkActive = true;

      yield* forkAcpTurnIdleWatchdog({
        idleTimeoutMs: 1,
        currentIdleTimeoutMs: () => (nestedWorkActive ? 60_000 : 1),
        checkIntervalMs: 1,
        scope,
        isTurnActive: () => true,
        isAwaitingHuman: () => false,
        lastActivityAt: () => Date.now() - 100,
        touchActivity: () => {},
        onIdleTimeout: () =>
          Effect.sync(() => {
            fired = true;
          }),
      });

      yield* Effect.sleep(10);
      const stayedAliveDuringNestedWork = !fired;
      nestedWorkActive = false;
      yield* Effect.sleep(10);
      yield* Scope.close(scope, Exit.void);
      return { fired, stayedAliveDuringNestedWork };
    });

    await expect(Effect.runPromise(program)).resolves.toEqual({
      fired: true,
      stayedAliveDuringNestedWork: true,
    });
  });

  it("times out normally when wall and monotonic clocks advance together", async () => {
    let wallMs = 1_000_000;
    let monoMs = 5_000;
    const lastActivity = wallMs;

    const program = Effect.gen(function* () {
      const scope = yield* Scope.make();
      let firedIdleMs: number | undefined;
      let active = true;

      yield* forkAcpTurnIdleWatchdog({
        idleTimeoutMs: 60_000,
        checkIntervalMs: 15_000,
        scope,
        isTurnActive: () => active,
        isAwaitingHuman: () => false,
        lastActivityAt: () => lastActivity,
        touchActivity: () => {},
        nowWallMs: () => wallMs,
        nowMonotonicMs: () => monoMs,
        onIdleTimeout: (idleMs) =>
          Effect.sync(() => {
            active = false;
            firedIdleMs = idleMs;
          }),
      });

      for (let step = 0; step < 3; step += 1) {
        wallMs += 15_000;
        monoMs += 15_000;
        yield* TestClock.adjust("15 seconds");
      }
      const firedBeforeThreshold = firedIdleMs !== undefined;

      wallMs += 15_000;
      monoMs += 15_000;
      yield* TestClock.adjust("15 seconds");
      yield* Scope.close(scope, Exit.void);
      return { firedBeforeThreshold, firedIdleMs };
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped);

    await expect(Effect.runPromise(program)).resolves.toEqual({
      firedBeforeThreshold: false,
      firedIdleMs: 60_000,
    });
  });

  it("does not abort an active turn across a long host sleep/hibernate jump", async () => {
    let wallMs = 1_000_000;
    let monoMs = 10_000;
    const lastActivity = wallMs;

    const program = Effect.gen(function* () {
      const scope = yield* Scope.make();
      let firedIdleMs: number | undefined;
      let active = true;

      yield* forkAcpTurnIdleWatchdog({
        idleTimeoutMs: 60_000,
        checkIntervalMs: 15_000,
        scope,
        isTurnActive: () => active,
        isAwaitingHuman: () => false,
        lastActivityAt: () => lastActivity,
        touchActivity: () => {},
        nowWallMs: () => wallMs,
        nowMonotonicMs: () => monoMs,
        onIdleTimeout: (idleMs) =>
          Effect.sync(() => {
            active = false;
            firedIdleMs = idleMs;
          }),
      });

      // Normal 15s tick before sleep.
      wallMs += 15_000;
      monoMs += 15_000;
      yield* TestClock.adjust("15 seconds");
      expect(firedIdleMs).toBeUndefined();

      // Laptop sleeps for 30 minutes: wall clock jumps +1,800,100 ms while monotonic advances 100 ms.
      wallMs += 1_800_100;
      monoMs += 100;
      yield* TestClock.adjust("15 seconds");
      const firedRightAfterWake = firedIdleMs !== undefined;

      // Turn remains quiet for 44.9s of real awake time: still within the 60s budget.
      wallMs += 44_800;
      monoMs += 44_800;
      yield* TestClock.adjust("15 seconds");
      const firedBeforeAwakeBudgetSpent = firedIdleMs !== undefined;

      // Crosses 60s of real awake silence -> times out accurately.
      wallMs += 1_000;
      monoMs += 1_000;
      yield* TestClock.adjust("15 seconds");
      yield* Scope.close(scope, Exit.void);
      return { firedRightAfterWake, firedBeforeAwakeBudgetSpent, firedIdleMs };
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped);

    await expect(Effect.runPromise(program)).resolves.toEqual({
      firedRightAfterWake: false,
      firedBeforeAwakeBudgetSpent: false,
      firedIdleMs: 60_900,
    });
  });

  it("accumulates credit across multiple sleep jumps and still fires after real awake silence", async () => {
    let wallMs = 5_000_000;
    let monoMs = 1_000;
    const lastActivity = wallMs;

    const program = Effect.gen(function* () {
      const scope = yield* Scope.make();
      let firedIdleMs: number | undefined;

      yield* forkAcpTurnIdleWatchdog({
        idleTimeoutMs: 60_000,
        checkIntervalMs: 15_000,
        scope,
        isTurnActive: () => firedIdleMs === undefined,
        isAwaitingHuman: () => false,
        lastActivityAt: () => lastActivity,
        touchActivity: () => {},
        nowWallMs: () => wallMs,
        nowMonotonicMs: () => monoMs,
        onIdleTimeout: (idleMs) =>
          Effect.sync(() => {
            firedIdleMs = idleMs;
          }),
      });

      // Sleep #1: 10 minutes wall, 500ms monotonic.
      wallMs += 600_500;
      monoMs += 500;
      yield* TestClock.adjust("15 seconds");
      expect(firedIdleMs).toBeUndefined();

      // Awake for 20s.
      wallMs += 20_000;
      monoMs += 20_000;
      yield* TestClock.adjust("15 seconds");
      expect(firedIdleMs).toBeUndefined();

      // Sleep #2: 25 minutes wall, 500ms monotonic.
      wallMs += 1_500_500;
      monoMs += 500;
      yield* TestClock.adjust("15 seconds");
      expect(firedIdleMs).toBeUndefined();

      // Awake for 38s (total awake = 59s < 60s): must still stay alive.
      wallMs += 38_000;
      monoMs += 38_000;
      yield* TestClock.adjust("15 seconds");
      const firedAt59s = firedIdleMs !== undefined;

      // Awake 2s more (total awake = 61s >= 60s): now times out.
      wallMs += 2_000;
      monoMs += 2_000;
      yield* TestClock.adjust("15 seconds");
      yield* Scope.close(scope, Exit.void);
      return { firedAt59s, firedIdleMs };
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped);

    await expect(Effect.runPromise(program)).resolves.toEqual({
      firedAt59s: false,
      firedIdleMs: 61_000,
    });
  });

  it("never shrinks the timeout on backward wall-clock NTP adjustments", async () => {
    let wallMs = 2_000_000;
    let monoMs = 1_000;
    const lastActivity = wallMs;

    const program = Effect.gen(function* () {
      const scope = yield* Scope.make();
      let firedIdleMs: number | undefined;

      yield* forkAcpTurnIdleWatchdog({
        idleTimeoutMs: 60_000,
        checkIntervalMs: 15_000,
        scope,
        isTurnActive: () => firedIdleMs === undefined,
        isAwaitingHuman: () => false,
        lastActivityAt: () => lastActivity,
        touchActivity: () => {},
        nowWallMs: () => wallMs,
        nowMonotonicMs: () => monoMs,
        onIdleTimeout: (idleMs) =>
          Effect.sync(() => {
            firedIdleMs = idleMs;
          }),
      });

      // Normal 30s tick.
      wallMs += 30_000;
      monoMs += 30_000;
      yield* TestClock.adjust("15 seconds");
      expect(firedIdleMs).toBeUndefined();

      // NTP steps wall clock backward by 45s while monotonic advances 5s.
      wallMs -= 45_000;
      monoMs += 5_000;
      yield* TestClock.adjust("15 seconds");
      const firedAfterBackwardStep = firedIdleMs !== undefined;

      // Another 25s awake (monotonic = 60s, wall = lastActivity + 10s): must not have shrunk timeout.
      wallMs += 25_000;
      monoMs += 25_000;
      yield* TestClock.adjust("15 seconds");
      const firedAtWallPlus10s = firedIdleMs !== undefined;

      yield* Scope.close(scope, Exit.void);
      return { firedAfterBackwardStep, firedAtWallPlus10s };
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped);

    await expect(Effect.runPromise(program)).resolves.toEqual({
      firedAfterBackwardStep: false,
      firedAtWallPlus10s: false,
    });
  });
});

describe("computeSleepGapMs & createAcpTurnIdleSleepTracker", () => {
  it("ignores jitter within the threshold and credits gaps above it", () => {
    expect(
      computeSleepGapMs({
        previous: { wallClockMs: 10_000, monotonicMs: 1_000 },
        current: {
          wallClockMs: 25_000 + DEFAULT_ACP_TURN_IDLE_SLEEP_GAP_THRESHOLD_MS,
          monotonicMs: 16_000,
        },
      }),
    ).toBe(0);

    expect(
      computeSleepGapMs({
        previous: { wallClockMs: 10_000, monotonicMs: 1_000 },
        current: {
          wallClockMs: 25_000 + DEFAULT_ACP_TURN_IDLE_SLEEP_GAP_THRESHOLD_MS + 1,
          monotonicMs: 16_000,
        },
      }),
    ).toBe(DEFAULT_ACP_TURN_IDLE_SLEEP_GAP_THRESHOLD_MS + 1);
  });

  it("clamps backward wall-clock NTP adjustments to zero sleep gap without reducing prior credit", () => {
    let wallMs = 1_000_000;
    let monoMs = 10_000;
    const lastActivity = wallMs;
    const tracker = createAcpTurnIdleSleepTracker({
      nowWallMs: () => wallMs,
      nowMonotonicMs: () => monoMs,
      initialLastActivityAt: lastActivity,
    });

    // Sleep for 60s -> creditedSleepMs = 60_000.
    wallMs += 60_100;
    monoMs += 100;
    expect(tracker.measureIdleMs(lastActivity)).toEqual({
      idleMs: 100,
      sleepGapMs: 60_000,
      creditedSleepMs: 60_000,
    });

    // NTP steps wall clock backward by 20s while monotonic advances 5s.
    wallMs -= 20_000;
    monoMs += 5_000;
    const afterNtp = tracker.measureIdleMs(lastActivity);
    expect(afterNtp.sleepGapMs).toBe(0);
    expect(afterNtp.creditedSleepMs).toBe(60_000);
    expect(afterNtp.idleMs).toBe(0);
  });

  it("resets stale sleep credit when genuine post-wake activity updates lastActivityAt", () => {
    let wallMs = 1_000_000;
    let monoMs = 10_000;
    let lastActivity = wallMs;
    const tracker = createAcpTurnIdleSleepTracker({
      nowWallMs: () => wallMs,
      nowMonotonicMs: () => monoMs,
      initialLastActivityAt: lastActivity,
    });

    // Sleep 30 minutes.
    wallMs += 1_800_100;
    monoMs += 100;
    expect(tracker.measureIdleMs(lastActivity).creditedSleepMs).toBe(1_800_000);

    // Real progress arrives post-wake.
    wallMs += 5_000;
    monoMs += 5_000;
    lastActivity = wallMs;
    expect(tracker.measureIdleMs(lastActivity)).toEqual({
      idleMs: 0,
      sleepGapMs: 0,
      creditedSleepMs: 0,
    });

    // Subsequent silence is measured cleanly without inheriting pre-activity sleep credit.
    wallMs += 60_000;
    monoMs += 60_000;
    expect(tracker.measureIdleMs(lastActivity)).toEqual({
      idleMs: 60_000,
      sleepGapMs: 0,
      creditedSleepMs: 0,
    });
  });
});
