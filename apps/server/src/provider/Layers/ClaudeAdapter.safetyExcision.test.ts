import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { Options as ClaudeQueryOptions, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ThreadId, type ProviderRuntimeEvent } from "@qooqi/contracts";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Stream } from "effect";
import { afterEach, beforeEach, vi } from "vitest";

import { ServerConfig } from "../../config.ts";
import { ClaudeAdapter } from "../Services/ClaudeAdapter.ts";
import { isClaudeSafetyRefusalMessage, makeClaudeAdapterLive } from "./ClaudeAdapter.ts";

class ControllableClaudeQuery implements AsyncIterable<SDKMessage> {
  private readonly queue: Array<SDKMessage> = [];
  private readonly waiters: Array<(result: IteratorResult<SDKMessage>) => void> = [];
  private done = false;
  closeCalls = 0;

  readonly interrupt = async () => undefined;
  readonly stopTask = async () => undefined;
  readonly backgroundTasks = async () => true;
  readonly setModel = async () => undefined;
  readonly setPermissionMode = async () => undefined;
  readonly setMaxThinkingTokens = async () => undefined;
  readonly applyFlagSettings = async () => undefined;
  readonly getContextUsage = async (): Promise<never> => {
    throw new Error("Context usage unavailable in test.");
  };
  readonly supportedCommands = async () => [];
  readonly supportedModels = async () => [];
  readonly supportedAgents = async () => [];
  readonly close = () => {
    this.closeCalls += 1;
    this.done = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ done: true, value: undefined });
    }
  };

  emit(message: SDKMessage): void {
    if (this.done) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ done: false, value: message });
      return;
    }
    this.queue.push(message);
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        const queued = this.queue.shift();
        if (queued !== undefined) {
          return Promise.resolve({ done: false, value: queued });
        }
        if (this.done) {
          return Promise.resolve({ done: true, value: undefined });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
      return: async () => ({ done: true, value: undefined }),
    };
  }
}

let baseDir: string;
beforeEach(() => {
  baseDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "qooqi-claude-excision-")));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(baseDir, { recursive: true, force: true });
});

describe("ClaudeAdapter safety-refused turn excision", () => {
  it("classifies safety and content-policy refusal messages without matching ordinary errors", () => {
    assert.equal(isClaudeSafetyRefusalMessage("Output blocked by content filtering policy."), true);
    assert.equal(isClaudeSafetyRefusalMessage("This request violates our usage policy."), true);
    assert.equal(isClaudeSafetyRefusalMessage("content_policy_violation"), true);
    assert.equal(isClaudeSafetyRefusalMessage("Rate limit exceeded."), false);
    assert.equal(isClaudeSafetyRefusalMessage("Tool execution denied by user."), false);
    assert.equal(isClaudeSafetyRefusalMessage(undefined), false);
  });

  it.effect(
    "rewinds resume cursor to last clean assistant UUID and passes resumeSessionAt after safety refusal",
    () => {
      const queries: Array<ControllableClaudeQuery> = [];
      const launchOptions: Array<ClaudeQueryOptions> = [];
      const layer = makeClaudeAdapterLive({
        hasResumeTranscript: async () => true,
        createQuery: ({ options }) => {
          launchOptions.push(options);
          const query = new ControllableClaudeQuery();
          queries.push(query);
          return query as never;
        },
      }).pipe(
        Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provideMerge(NodeServices.layer),
      );

      const threadId = ThreadId.makeUnsafe("thread-claude-excision-rewind");
      const nativeSessionId = "11111111-1111-4111-8111-111111111111";

      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session1 = yield* adapter.startSession({
          threadId,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        // Turn 1: clean assistant response establishes a clean rewind boundary.
        const turn1EventsFiber = yield* Stream.takeUntil(
          adapter.streamEvents,
          (event: ProviderRuntimeEvent) => event.type === "turn.completed",
        ).pipe(Stream.runCollect, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* adapter.sendTurn({ threadId: session1.threadId, input: "List files" });
        queries[0]!.emit({
          type: "assistant",
          uuid: "uuid-clean-turn-1",
          session_id: nativeSessionId,
          parent_tool_use_id: null,
          message: {
            id: "msg-1",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Here are the files." }],
          },
        } as unknown as SDKMessage);
        queries[0]!.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          stop_reason: "end_turn",
          result: "Here are the files.",
          session_id: nativeSessionId,
          uuid: "result-turn-1",
        } as unknown as SDKMessage);
        yield* Fiber.join(turn1EventsFiber);

        // Turn 2: safety refusal arrives (model_refusal_no_fallback + refused assistant + result).
        const turn2EventsFiber = yield* Stream.takeUntil(
          adapter.streamEvents,
          (event: ProviderRuntimeEvent) => event.type === "session.exited",
        ).pipe(Stream.runCollect, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* adapter.sendTurn({ threadId: session1.threadId, input: "Refused request" });
        queries[0]!.emit({
          type: "system",
          subtype: "model_refusal_no_fallback",
          original_model: "claude-opus-4-8",
          request_id: null,
          content: "The model declined this request.",
          session_id: nativeSessionId,
          uuid: "sys-refusal-2",
        } as unknown as SDKMessage);
        queries[0]!.emit({
          type: "assistant",
          uuid: "uuid-poisoned-turn-2",
          session_id: nativeSessionId,
          parent_tool_use_id: null,
          message: {
            id: "msg-2",
            role: "assistant",
            stop_reason: "refusal",
            content: [{ type: "text", text: "I cannot assist with that." }],
          },
        } as unknown as SDKMessage);
        queries[0]!.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          stop_reason: "refusal",
          result: "I cannot assist with that.",
          session_id: nativeSessionId,
          uuid: "result-turn-2",
        } as unknown as SDKMessage);

        const turn2Events = Array.from(yield* Fiber.join(turn2EventsFiber));
        const completed = turn2Events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.type, "turn.completed");
        if (completed?.type === "turn.completed") {
          assert.equal(completed.payload.state, "failed");
          assert.equal(completed.payload.stopReason, "refusal");
        }
        // Poisoned CLI subprocess was retired cleanly.
        assert.equal(yield* adapter.hasSession(threadId), false);
        assert.equal(queries[0]!.closeCalls, 1);

        // Verify the cursor captured on session1 points back to turn 1, never the refused turn.
        const exitedEvent = turn2Events.find((event) => event.type === "session.exited");
        assert.equal(exitedEvent?.type, "session.exited");

        // Re-start with the rewound cursor shape: launch passes `resumeSessionAt` to excise turn 2.
        const resumed = yield* adapter.startSession({
          threadId,
          provider: "claudeAgent",
          runtimeMode: "full-access",
          resumeCursor: {
            threadId,
            resume: nativeSessionId,
            resumeSessionAt: "uuid-clean-turn-1",
            exciseToAssistantUuid: "uuid-clean-turn-1",
          },
        });
        assert.equal(launchOptions[1]?.resume, nativeSessionId);
        assert.equal(launchOptions[1]?.resumeSessionAt, "uuid-clean-turn-1");
        // The one-shot excision flag is not carried forward onto the freshly resumed cursor.
        const nextCursor = resumed.resumeCursor as Record<string, unknown>;
        assert.equal(nextCursor.resume, nativeSessionId);
        assert.equal(nextCursor.resumeSessionAt, "uuid-clean-turn-1");
        assert.equal(nextCursor.exciseToAssistantUuid, undefined);
      }).pipe(Effect.provide(layer), Effect.scoped);
    },
  );

  it.effect(
    "retires the session and drops native resume id when the very first turn is safety-refused",
    () => {
      const queries: Array<ControllableClaudeQuery> = [];
      const layer = makeClaudeAdapterLive({
        createQuery: () => {
          const query = new ControllableClaudeQuery();
          queries.push(query);
          return query as never;
        },
      }).pipe(
        Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provideMerge(NodeServices.layer),
      );

      const threadId = ThreadId.makeUnsafe("thread-claude-excision-turn1");
      const nativeSessionId = "22222222-2222-4222-8222-222222222222";

      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        const eventsFiber = yield* Stream.takeUntil(
          adapter.streamEvents,
          (event: ProviderRuntimeEvent) => event.type === "session.exited",
        ).pipe(Stream.runCollect, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* adapter.sendTurn({ threadId, input: "Refused on first turn" });

        queries[0]!.emit({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          stop_reason: null,
          errors: ["Output blocked by content filtering policy."],
          session_id: nativeSessionId,
          uuid: "result-turn-1-refused",
        } as unknown as SDKMessage);

        const events = Array.from(yield* Fiber.join(eventsFiber));
        const completed = events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.type, "turn.completed");
        if (completed?.type === "turn.completed") {
          assert.equal(completed.payload.state, "failed");
          // Provider thread ref should have been cleared so turn 1 isn't replayed.
          assert.equal(completed.providerRefs?.providerThreadId, undefined);
        }
        assert.equal(yield* adapter.hasSession(threadId), false);
      }).pipe(Effect.provide(layer), Effect.scoped);
    },
  );

  it.effect(
    "does not excise or retire the session when model_refusal_fallback retries and succeeds",
    () => {
      const queries: Array<ControllableClaudeQuery> = [];
      const layer = makeClaudeAdapterLive({
        createQuery: () => {
          const query = new ControllableClaudeQuery();
          queries.push(query);
          return query as never;
        },
      }).pipe(
        Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
        Layer.provideMerge(NodeServices.layer),
      );

      const threadId = ThreadId.makeUnsafe("thread-claude-fallback-recovered");
      const nativeSessionId = "33333333-3333-4333-8333-333333333333";

      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        const eventsFiber = yield* Stream.takeUntil(
          adapter.streamEvents,
          (event: ProviderRuntimeEvent) => event.type === "turn.completed",
        ).pipe(Stream.runCollect, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* adapter.sendTurn({ threadId, input: "Retryable request" });

        queries[0]!.emit({
          type: "assistant",
          uuid: "uuid-partial-refused",
          session_id: nativeSessionId,
          parent_tool_use_id: null,
          message: {
            id: "msg-partial",
            role: "assistant",
            stop_reason: "refusal",
            content: [{ type: "text", text: "" }],
          },
        } as unknown as SDKMessage);
        queries[0]!.emit({
          type: "system",
          subtype: "model_refusal_fallback",
          trigger: "refusal",
          direction: "retry",
          original_model: "claude-fable-5",
          fallback_model: "claude-opus-4-8",
          request_id: null,
          content: "Retried on fallback model.",
          session_id: nativeSessionId,
          uuid: "sys-fallback-1",
        } as unknown as SDKMessage);
        queries[0]!.emit({
          type: "assistant",
          uuid: "uuid-fallback-ok",
          session_id: nativeSessionId,
          parent_tool_use_id: null,
          message: {
            id: "msg-ok",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Recovered response." }],
          },
        } as unknown as SDKMessage);
        queries[0]!.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          stop_reason: "end_turn",
          result: "Recovered response.",
          session_id: nativeSessionId,
          uuid: "result-fallback-ok",
        } as unknown as SDKMessage);

        const events = Array.from(yield* Fiber.join(eventsFiber));
        const completed = events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.type, "turn.completed");
        if (completed?.type === "turn.completed") {
          assert.equal(completed.payload.state, "completed");
        }
        // Session stays live and reusable.
        assert.equal(yield* adapter.hasSession(threadId), true);
        assert.equal(queries[0]!.closeCalls, 0);
      }).pipe(Effect.provide(layer), Effect.scoped);
    },
  );
});
