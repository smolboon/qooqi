import { ThreadId, TurnId } from "@qooqi/contracts";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clearHotSessionPredictions,
  clearHotSessionPredictionSamplers,
  createHotSessionPredictionCache,
  getHotSessionPrediction,
  getHotSessionPredictionSampler,
  HOT_SESSION_PREDICTION_TTL_MS,
  invalidateHotSessionPrediction,
  recordHotSessionPrediction,
  registerHotSessionPredictionSampler,
  unregisterHotSessionPredictionSampler,
  type HotSessionPredictionSampler,
} from "./hotSessionPredictions.ts";

const THREAD_A = ThreadId.makeUnsafe("thread-hot-a");
const THREAD_B = ThreadId.makeUnsafe("thread-hot-b");
const THREAD_C = ThreadId.makeUnsafe("thread-hot-c");
const TURN_1 = TurnId.makeUnsafe("turn-1");
const TURN_2 = TurnId.makeUnsafe("turn-2");

beforeEach(() => {
  clearHotSessionPredictions();
  clearHotSessionPredictionSamplers();
});

afterEach(() => {
  clearHotSessionPredictions();
  clearHotSessionPredictionSamplers();
});

describe("hotSessionPredictions", () => {
  it("matches only the exact threadId, turnId, and provider within TTL", () => {
    let now = 10_000;
    const cache = createHotSessionPredictionCache({
      nowMs: () => now,
      ttlMs: HOT_SESSION_PREDICTION_TTL_MS,
    });

    expect(
      cache.record({
        threadId: THREAD_A,
        turnId: TURN_1,
        provider: "claudeAgent",
        suggestion: "  Run the full test suite  ",
      }),
    ).toBe(true);

    expect(cache.get({ threadId: THREAD_A, turnId: TURN_1, provider: "claudeAgent" })).toBe(
      "Run the full test suite",
    );
    expect(
      cache.get({ threadId: THREAD_A, turnId: TURN_2, provider: "claudeAgent" }),
    ).toBeUndefined();
    expect(cache.get({ threadId: THREAD_A, turnId: TURN_1, provider: "codex" })).toBeUndefined();

    now += HOT_SESSION_PREDICTION_TTL_MS + 1;
    expect(
      cache.get({ threadId: THREAD_A, turnId: TURN_1, provider: "claudeAgent" }),
    ).toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  it("evicts least-recently-used threads when capacity is exceeded", () => {
    const cache = createHotSessionPredictionCache({ limit: 2, nowMs: () => 1_000 });
    cache.record({ threadId: THREAD_A, turnId: TURN_1, provider: "claudeAgent", suggestion: "A" });
    cache.record({ threadId: THREAD_B, turnId: TURN_1, provider: "claudeAgent", suggestion: "B" });
    // Touch THREAD_A so THREAD_B becomes oldest.
    expect(cache.get({ threadId: THREAD_A, turnId: TURN_1 })).toBe("A");
    cache.record({ threadId: THREAD_C, turnId: TURN_1, provider: "claudeAgent", suggestion: "C" });

    expect(cache.get({ threadId: THREAD_A, turnId: TURN_1 })).toBe("A");
    expect(cache.get({ threadId: THREAD_B, turnId: TURN_1 })).toBeUndefined();
    expect(cache.get({ threadId: THREAD_C, turnId: TURN_1 })).toBe("C");
  });

  it("invalidates thread entries and drops blank suggestions", () => {
    recordHotSessionPrediction({
      threadId: THREAD_A,
      turnId: TURN_1,
      provider: "claudeAgent",
      suggestion: "Deploy to staging",
    });
    expect(getHotSessionPrediction({ threadId: THREAD_A, turnId: TURN_1 })).toBe(
      "Deploy to staging",
    );

    invalidateHotSessionPrediction(THREAD_A);
    expect(getHotSessionPrediction({ threadId: THREAD_A, turnId: TURN_1 })).toBeUndefined();

    expect(
      recordHotSessionPrediction({
        threadId: THREAD_A,
        turnId: TURN_1,
        provider: "claudeAgent",
        suggestion: "   ",
      }),
    ).toBe(false);
  });

  it("registers and unregisters warm-session samplers safely by identity", () => {
    const samplerA: HotSessionPredictionSampler = {
      provider: "codex",
      sample: () => Effect.succeed({ suggestion: "A" }),
    };
    const samplerB: HotSessionPredictionSampler = {
      provider: "codex",
      sample: () => Effect.succeed({ suggestion: "B" }),
    };

    registerHotSessionPredictionSampler(samplerA);
    expect(getHotSessionPredictionSampler("codex")).toBe(samplerA);

    registerHotSessionPredictionSampler(samplerB);
    // Unregistering a superseded sampler must not remove the current one.
    unregisterHotSessionPredictionSampler("codex", samplerA);
    expect(getHotSessionPredictionSampler("codex")).toBe(samplerB);

    unregisterHotSessionPredictionSampler("codex", samplerB);
    expect(getHotSessionPredictionSampler("codex")).toBeUndefined();
  });
});
