import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { Options as ClaudeQueryOptions, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ThreadId, type ProviderRuntimeEvent } from "@qooqi/contracts";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Stream } from "effect";
import { afterEach, beforeEach, vi } from "vitest";

import {
  clearHotSessionPredictions,
  getHotSessionPrediction,
} from "../../composerPrediction/hotSessionPredictions.ts";
import { ServerConfig } from "../../config.ts";
import { ClaudeAdapter } from "../Services/ClaudeAdapter.ts";
import { makeClaudeAdapterLive } from "./ClaudeAdapter.ts";

class ControllableClaudeQuery implements AsyncIterable<SDKMessage> {
  private readonly queue: Array<SDKMessage> = [];
  private readonly waiters: Array<(result: IteratorResult<SDKMessage>) => void> = [];
  private done = false;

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
  clearHotSessionPredictions();
  baseDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "qooqi-claude-prompt-suggestions-")));
});
afterEach(() => {
  clearHotSessionPredictions();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(baseDir, { recursive: true, force: true });
});

describe("ClaudeAdapter native prompt suggestions fast path", () => {
  it.live(
    "enables promptSuggestions, captures turn-end prompt_suggestion into hot cache without unhandled warnings, and invalidates on next turn or stop",
    () => {
      const queries: Array<ControllableClaudeQuery> = [];
      const launchOptions: Array<ClaudeQueryOptions> = [];
      const layer = makeClaudeAdapterLive({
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

      const threadId = ThreadId.makeUnsafe("thread-claude-prompt-suggestion");
      const nativeSessionId = "44444444-4444-4444-8444-444444444444";

      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId,
          provider: "claudeAgent",
          runtimeMode: "full-access",
        });

        assert.equal(launchOptions[0]?.promptSuggestions, true);

        const turn1EventsFiber = yield* Stream.takeUntil(
          adapter.streamEvents,
          (event: ProviderRuntimeEvent) => event.type === "turn.completed",
        ).pipe(Stream.runCollect, Effect.forkChild);
        yield* Effect.yieldNow;
        const turn1 = yield* adapter.sendTurn({ threadId, input: "Fix the parser bug" });

        queries[0]!.emit({
          type: "assistant",
          uuid: "uuid-assistant-1",
          session_id: nativeSessionId,
          parent_tool_use_id: null,
          message: {
            id: "msg-1",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Fixed the parser bug." }],
          },
        } as unknown as SDKMessage);
        queries[0]!.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          stop_reason: "end_turn",
          result: "Fixed the parser bug.",
          session_id: nativeSessionId,
          uuid: "result-1",
        } as unknown as SDKMessage);

        yield* Fiber.join(turn1EventsFiber);

        // Native prompt_suggestion arrives after result; capture into hot cache and redact secrets.
        const postResultWarningsFiber = yield* Stream.takeUntil(
          adapter.streamEvents,
          (event: ProviderRuntimeEvent) => event.type === "turn.started",
        ).pipe(Stream.runCollect, Effect.forkChild);
        yield* Effect.yieldNow;

        queries[0]!.emit({
          type: "prompt_suggestion",
          suggestion: "Run vitest without leaking sk-ant-api03-secret1234567890",
          session_id: nativeSessionId,
          uuid: "suggestion-1",
        } as unknown as SDKMessage);

        // Wait briefly for stream fiber to process the prompt_suggestion frame.
        yield* Effect.sleep("20 millis");
        const cached = getHotSessionPrediction({
          threadId,
          turnId: turn1.turnId,
          provider: "claudeAgent",
        });
        assert.equal(cached, "Run vitest without leaking [REDACTED]");

        // Starting a new turn invalidates the previous turn's cached suggestion.
        yield* adapter.sendTurn({ threadId, input: "Run tests" });
        assert.equal(
          getHotSessionPrediction({
            threadId,
            turnId: turn1.turnId,
            provider: "claudeAgent",
          }),
          undefined,
        );

        const postEvents = Array.from(yield* Fiber.join(postResultWarningsFiber));
        assert.equal(
          postEvents.some((event) => event.type === "runtime.warning"),
          false,
        );

        yield* adapter.stopSession(threadId);
      }).pipe(Effect.provide(layer), Effect.scoped);
    },
  );
});
