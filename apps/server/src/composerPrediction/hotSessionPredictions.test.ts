import { ThreadId, TurnId, type ModelSelection } from "@qooqi/contracts";
import { Cause, Effect, Exit, Fiber } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLAUDE_PROMPT_SUGGESTION_MESSAGE_TYPE,
  CODEX_WARM_SESSION_SAMPLE_METHOD,
  COMPOSER_PREDICTION_REDACTED_VALUE,
  clearHotSessionPredictions,
  clearHotSessionPredictionSamplers,
  createCodexWarmSessionPredictionSampler,
  createHotSessionPredictionCache,
  getHotSessionPrediction,
  getHotSessionPredictionSampler,
  HOT_SESSION_PREDICTION_TTL_MS,
  invalidateHotSessionPrediction,
  isClaudePromptSuggestionFrame,
  isCodexWarmSampleUnsupportedError,
  recordClaudePromptSuggestion,
  recordHotSessionPrediction,
  registerHotSessionPredictionSampler,
  unregisterHotSessionPredictionSampler,
  type CodexWarmSessionSampleParams,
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

  it("masks secrets automatically when recording Claude promptSuggestions into hot cache", () => {
    const claudeSecret = ["sk", "ant", "api03", "secretvalue9876543210"].join("-");
    const slackSecret = ["xoxb", "1111111111", "2222222222", "secretbot"].join("-");
    const cache = createHotSessionPredictionCache({ nowMs: () => 5_000 });

    expect(
      isClaudePromptSuggestionFrame({
        type: CLAUDE_PROMPT_SUGGESTION_MESSAGE_TYPE,
        suggestion: "Run tests",
      }),
    ).toBe(true);
    expect(isClaudePromptSuggestionFrame({ type: "assistant", suggestion: "Nope" })).toBe(false);

    expect(
      recordClaudePromptSuggestion({
        threadId: THREAD_A,
        turnId: TURN_1,
        suggestion: `Verify ${claudeSecret} and ${slackSecret} are rotated`,
        cache,
      }),
    ).toBe(true);

    const stored = cache.get({ threadId: THREAD_A, turnId: TURN_1, provider: "claudeAgent" });
    expect(stored).toBe(
      `Verify ${COMPOSER_PREDICTION_REDACTED_VALUE} and ${COMPOSER_PREDICTION_REDACTED_VALUE} are rotated`,
    );
    expect(stored).not.toContain(claudeSecret);
    expect(stored).not.toContain(slackSecret);
  });

  it("samples Codex warm sessions via thread/sample with secret masking, cold-thread skip, and unsupported caching", async () => {
    const githubSecret = ["ghp", "abcdefghijklmnopqrstuvwxyz123456"].join("_");
    const openaiSecret = ["sk", "proj", "secretvalue1234567890abcd"].join("-");
    const calls: Array<{ readonly method: string; readonly params: CodexWarmSessionSampleParams }> =
      [];
    let active = true;

    const request = vi.fn(
      async (
        method: typeof CODEX_WARM_SESSION_SAMPLE_METHOD,
        params: CodexWarmSessionSampleParams,
      ) => {
        calls.push({ method, params });
        return {
          suggestion: `Check CI without leaking ${openaiSecret}`,
        };
      },
    );

    const sampler = createCodexWarmSessionPredictionSampler({
      hasActiveSession: () => active,
      request,
      maxOutputTokens: 64,
    });
    const selection = {
      provider: "codex",
      instanceId: "codex",
      model: "gpt-6-luna",
      options: { reasoningEffort: "low" },
    } as ModelSelection;

    // 1. Warm session hit: masks outbound conversation and inbound suggestion.
    const hit = await Effect.runPromise(
      sampler.sample({
        threadId: THREAD_A,
        turnId: TURN_1,
        conversation: `User: Rotate ${githubSecret}\n\nAssistant: Rotated.`,
        modelSelection: selection,
      }),
    );
    expect(hit).toEqual({
      suggestion: `Check CI without leaking ${COMPOSER_PREDICTION_REDACTED_VALUE}`,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("thread/sample");
    expect(calls[0]?.params.prompt).not.toContain(githubSecret);
    expect(calls[0]?.params.prompt).toContain(COMPOSER_PREDICTION_REDACTED_VALUE);
    expect(calls[0]?.params.reasoningEffort).toBe("low");
    expect(calls[0]?.params.maxOutputTokens).toBe(64);

    // 2. Cold thread (no active session) -> zero RPC calls, clean null fallback.
    active = false;
    const coldMiss = await Effect.runPromise(
      sampler.sample({
        threadId: THREAD_A,
        turnId: TURN_2,
        conversation: "User: Check tests\n\nAssistant: Done.",
        modelSelection: selection,
      }),
    );
    expect(coldMiss).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);

    // 3. Explicit null suggestion from warm model -> preserved as { suggestion: null }.
    active = true;
    request.mockResolvedValueOnce({ suggestion: null } as never);
    const declined = await Effect.runPromise(
      sampler.sample({
        threadId: THREAD_A,
        turnId: TURN_2,
        conversation: "User: Done?\n\nAssistant: All done.",
        modelSelection: selection,
      }),
    );
    expect(declined).toEqual({ suggestion: null });

    // 4. JSON-RPC -32601 unsupported method caches negative support so future turns make zero RPCs.
    expect(isCodexWarmSampleUnsupportedError({ code: -32601, message: "Method not found" })).toBe(
      true,
    );
    request.mockRejectedValueOnce(
      Object.assign(new Error("thread/sample failed: Method not found"), { code: -32601 }),
    );
    const unsupportedFirst = await Effect.runPromise(
      sampler.sample({
        threadId: THREAD_A,
        turnId: TURN_2,
        conversation: "User: Next?\n\nAssistant: Ready.",
        modelSelection: selection,
      }),
    );
    expect(unsupportedFirst).toBeNull();
    expect(sampler.isSupported()).toBe(false);
    const countAfterUnsupported = request.mock.calls.length;

    const unsupportedSecond = await Effect.runPromise(
      sampler.sample({
        threadId: THREAD_B,
        turnId: TURN_1,
        conversation: "User: Again?\n\nAssistant: Ready.",
        modelSelection: selection,
      }),
    );
    expect(unsupportedSecond).toBeNull();
    expect(request).toHaveBeenCalledTimes(countAfterUnsupported);

    // Resetting support cache allows probing again after reconnect/upgrade.
    sampler.resetSupportCache();
    expect(sampler.isSupported()).toBe(true);
  });

  it("propagates Effect interruption from Codex warm-session sampling without swallowing it", async () => {
    const sampler = createCodexWarmSessionPredictionSampler({
      request: () => Effect.never,
    });
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          sampler.sample({
            threadId: THREAD_A,
            turnId: TURN_1,
            conversation: "User: Run tests\n\nAssistant: Passed.",
            modelSelection: {
              provider: "codex",
              instanceId: "codex",
              model: "gpt-6-luna",
            } as ModelSelection,
          }),
        );
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
  });
});
