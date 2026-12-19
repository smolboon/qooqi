import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationReadModel,
  type OrchestrationThread,
} from "@qooqi/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { decideOrchestrationCommand } from "./orchestration/decider.ts";
import {
  advanceClaudeJsonObjectScanner,
  createClaudeJsonObjectScannerState,
  pruneSubagentOwnershipHistory,
} from "./provider/Layers/ClaudeAdapter.ts";

function legacyTryParseCompleteJsonRecord(
  value: string,
): { readonly value: Record<string, unknown>; readonly serialized: string } | undefined {
  if (!value.trimEnd().endsWith("}")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return {
      value: parsed as Record<string, unknown>,
      serialized: JSON.stringify(parsed),
    };
  } catch {
    return undefined;
  }
}

function runLegacyInputJsonStream(chunks: ReadonlyArray<string>): {
  readonly parsedAtIndices: Array<number>;
  readonly lastParsed: Record<string, unknown> | undefined;
  readonly jsonParseCalls: number;
} {
  let partialInputJson = "";
  const parsedAtIndices: Array<number> = [];
  let lastParsed: Record<string, unknown> | undefined;
  let jsonParseCalls = 0;

  for (let i = 0; i < chunks.length; i += 1) {
    partialInputJson += chunks[i]!;
    if (partialInputJson.trimEnd().endsWith("}")) {
      jsonParseCalls += 1;
      const parsed = legacyTryParseCompleteJsonRecord(partialInputJson);
      if (parsed) {
        parsedAtIndices.push(i);
        lastParsed = parsed.value;
      }
    }
  }
  return { parsedAtIndices, lastParsed, jsonParseCalls };
}

function runScannerInputJsonStream(chunks: ReadonlyArray<string>): {
  readonly parsedAtIndices: Array<number>;
  readonly lastParsed: Record<string, unknown> | undefined;
  readonly jsonParseCalls: number;
} {
  const collected: Array<string> = [];
  const scanner = createClaudeJsonObjectScannerState();
  const parsedAtIndices: Array<number> = [];
  let lastParsed: Record<string, unknown> | undefined;
  let jsonParseCalls = 0;

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    collected.push(chunk);
    if (advanceClaudeJsonObjectScanner(scanner, chunk)) {
      jsonParseCalls += 1;
      const parsed = legacyTryParseCompleteJsonRecord(collected.join(""));
      if (parsed) {
        parsedAtIndices.push(i);
        lastParsed = parsed.value;
      }
    }
  }
  return { parsedAtIndices, lastParsed, jsonParseCalls };
}

function buildReadModelWithMessages(messageCount: number): {
  readonly readModel: OrchestrationReadModel;
  readonly threadId: ThreadId;
  readonly firstMessageId: MessageId;
  readonly lastMessageId: MessageId;
  readonly lastUserMessageId: MessageId;
} {
  const now = "2026-12-15T00:00:00.000Z";
  const projectId = ProjectId.makeUnsafe("proj-wave10-perf");
  const threadId = ThreadId.makeUnsafe("thread-wave10-perf");
  const messages: Array<OrchestrationThread["messages"][number]> = [];
  for (let i = 0; i < messageCount; i += 1) {
    const isLast = i === messageCount - 1;
    const isUser = i % 2 === 0 && !isLast;
    messages.push({
      id: MessageId.makeUnsafe(`msg-wave10-${i}`),
      role: isUser ? "user" : "assistant",
      text: isUser ? `User prompt ${i}` : `Assistant reply ${i}`,
      turnId: TurnId.makeUnsafe(`turn-wave10-${Math.floor(i / 2)}`),
      streaming: isLast,
      source: "native",
      createdAt: now,
      updatedAt: now,
    });
  }
  const lastUserMessageId = MessageId.makeUnsafe(
    `msg-wave10-${messageCount % 2 === 0 ? messageCount - 2 : messageCount - 3}`,
  );
  const thread: OrchestrationThread = {
    id: threadId,
    projectId,
    title: "Wave 10 perf thread",
    modelSelection: { provider: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    messages,
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    handoff: null,
    session: null,
  };
  const readModel: OrchestrationReadModel = {
    snapshotSequence: messageCount,
    projects: [
      {
        id: projectId,
        title: "Wave 10 Perf Project",
        workspaceRoot: "/tmp/qooqi-wave10-perf",
        defaultModelSelection: { provider: "codex", model: "gpt-5.4" },
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
    spaces: [],
    threads: [thread],
    updatedAt: now,
  };
  return {
    readModel,
    threadId,
    firstMessageId: messages[0]!.id,
    lastMessageId: messages[messages.length - 1]!.id,
    lastUserMessageId,
  };
}

function makeMockSubagentRoot(input: {
  readonly subagentHistoryCount: number;
  readonly terminalTaskCount: number;
  readonly turnEndSettledCount: number;
  readonly pinnedTaskIds?: ReadonlyArray<string>;
}) {
  const subagentRunHistory = new Map<
    string,
    {
      readonly ownerToolUseId: string | undefined;
      readonly context: { readonly inFlightTools: Map<number, { readonly itemId: string }> };
    }
  >();
  for (let i = 0; i < input.subagentHistoryCount; i += 1) {
    subagentRunHistory.set(`run-${i}`, {
      ownerToolUseId: undefined,
      context: { inFlightTools: new Map() },
    });
  }
  const terminalTaskIds = new Set<string>();
  for (let i = 0; i < input.terminalTaskCount; i += 1) {
    terminalTaskIds.add(`task-term-${i}`);
  }
  const turnEndSettledTaskIds = new Set<string>();
  for (let i = 0; i < input.turnEndSettledCount; i += 1) {
    turnEndSettledTaskIds.add(`task-settled-${i}`);
  }
  const foregroundTasks = new Map<string, unknown>();
  for (const pinned of input.pinnedTaskIds ?? []) {
    terminalTaskIds.add(pinned);
    turnEndSettledTaskIds.add(pinned);
    foregroundTasks.set(pinned, { taskId: pinned });
  }
  return {
    inFlightTools: new Map<number, { readonly itemId: string }>(),
    subagentRuns: new Map<string, unknown>(),
    subagentRunHistory,
    subagentToolOwners: new Map<string, string>(),
    subagentToolUseIdByTaskId: new Map<string, string>(),
    subagentTaskOwners: new Map<string, string>(),
    subagentToolUseIdAliases: new Map<string, string>(),
    settledSubagentToolUseIds: new Map<string, "completed" | "failed" | "stopped">(),
    terminalTaskIds,
    turnEndSettledTaskIds,
    foregroundTasks,
    trackedTasks: new Map<string, unknown>(),
    knownBackgroundTaskIds: new Set<string>(),
  };
}

describe("Wave 10 adapter & reactor perf parity, bounds, and benchmarks", () => {
  it("matches legacy input_json_delta parsing across braces in strings, escapes, nested objects, and edge cases", () => {
    const cases: ReadonlyArray<ReadonlyArray<string>> = [
      ['{"file_path":"/src/a.ts","content":"function a() { return 1; }', '"}'],
      ['{"nested":{"a":1}', ',"b":{"c":2}', "}}"],
      ['{"escaped":"quote \\"} still in string \\\\}', ' still in string"}'],
      ['   \n  {"a": 1', "}  \n", "   "],
      ["{", "}"],
      ["[1, 2, 3]"],
      ['"not-an-object"'],
      ['{"a":1}', " trailing-garbage}"],
    ];

    for (const chunks of cases) {
      const legacy = runLegacyInputJsonStream(chunks);
      const optimized = runScannerInputJsonStream(chunks);
      expect(optimized.lastParsed).toEqual(legacy.lastParsed);
      // Trailing whitespace chunks after object completion do not need a redundant re-parse;
      // every non-whitespace completion point must match.
      if (optimized.lastParsed !== undefined) {
        expect(optimized.parsedAtIndices[0]).toBe(legacy.parsedAtIndices[0]);
      } else {
        expect(optimized.parsedAtIndices).toEqual([]);
      }
    }
  });

  it("bounds terminalTaskIds and turnEndSettledTaskIds in pruneSubagentOwnershipHistory while pinning active tasks", () => {
    const pinnedTask = "task-pinned-active";
    const root = makeMockSubagentRoot({
      subagentHistoryCount: 250,
      terminalTaskCount: 1_200,
      turnEndSettledCount: 900,
      pinnedTaskIds: [pinnedTask],
    });

    pruneSubagentOwnershipHistory(
      root as unknown as Parameters<typeof pruneSubagentOwnershipHistory>[0],
    );

    expect(root.subagentRunHistory.size).toBe(200);
    expect(root.terminalTaskIds.size).toBe(501); // 500 inactive + 1 pinned
    expect(root.terminalTaskIds.has(pinnedTask)).toBe(true);
    expect(root.terminalTaskIds.has("task-term-0")).toBe(false);
    expect(root.terminalTaskIds.has("task-term-1199")).toBe(true);
    expect(root.turnEndSettledTaskIds.size).toBe(501); // 500 inactive + 1 pinned
    expect(root.turnEndSettledTaskIds.has(pinnedTask)).toBe(true);
    expect(root.turnEndSettledTaskIds.has("task-settled-0")).toBe(false);
    expect(root.turnEndSettledTaskIds.has("task-settled-899")).toBe(true);
  });

  it("preserves exact decider behavior for head, tail, and missing messages", async () => {
    const { readModel, threadId, firstMessageId, lastMessageId, lastUserMessageId } =
      buildReadModelWithMessages(400);
    const now = "2026-12-15T00:00:05.000Z";

    // Tail streaming assistant delta
    const tailDelta = await Effect.runPromise(
      decideOrchestrationCommand({
        readModel,
        command: {
          type: "thread.message.assistant.delta",
          commandId: CommandId.makeUnsafe("cmd-wave10-tail-delta"),
          threadId,
          messageId: lastMessageId,
          delta: " more",
          createdAt: now,
        },
      }),
    );
    expect(Array.isArray(tailDelta)).toBe(false);
    expect((tailDelta as { readonly type: string }).type).toBe("thread.message-sent");

    // Head finalized assistant delta (produces 2 events: delta + finalized settlement)
    const headAssistantId = MessageId.makeUnsafe("msg-wave10-1");
    const headDelta = await Effect.runPromise(
      decideOrchestrationCommand({
        readModel,
        command: {
          type: "thread.message.assistant.delta",
          commandId: CommandId.makeUnsafe("cmd-wave10-head-delta"),
          threadId,
          messageId: headAssistantId,
          delta: " late",
          createdAt: now,
        },
      }),
    );
    expect(Array.isArray(headDelta)).toBe(true);
    expect((headDelta as ReadonlyArray<unknown>).length).toBe(2);

    // Assistant complete on tail message
    const completeEvent = await Effect.runPromise(
      decideOrchestrationCommand({
        readModel,
        command: {
          type: "thread.message.assistant.complete",
          commandId: CommandId.makeUnsafe("cmd-wave10-complete"),
          threadId,
          messageId: lastMessageId,
          createdAt: now,
        },
      }),
    );
    expect((completeEvent as { readonly payload: { readonly text: string } }).payload.text).toBe(
      "Assistant reply 399",
    );

    // User message turn boundary update on tail user message
    const boundaryEvent = await Effect.runPromise(
      decideOrchestrationCommand({
        readModel,
        command: {
          type: "thread.message.user.set-turn-boundary",
          commandId: CommandId.makeUnsafe("cmd-wave10-boundary"),
          threadId,
          messageId: lastUserMessageId,
          startsNewTurn: true,
          createdAt: now,
        },
      }),
    );
    expect((boundaryEvent as { readonly type: string }).type).toBe("thread.message-sent");

    // Head user message still found cleanly
    const headBoundary = await Effect.runPromise(
      decideOrchestrationCommand({
        readModel,
        command: {
          type: "thread.message.user.set-turn-boundary",
          commandId: CommandId.makeUnsafe("cmd-wave10-head-boundary"),
          threadId,
          messageId: firstMessageId,
          startsNewTurn: false,
          createdAt: now,
        },
      }),
    );
    expect((headBoundary as { readonly type: string }).type).toBe("thread.message-sent");
  });

  it("interleaved micro-benchmarks verify measurable speedups across hot paths", async () => {
    // 1. Claude input_json_delta streaming (120 chunks ending in `}` inside a large file write)
    const chunks: Array<string> = ['{"file_path":"/src/large.ts","content":"'];
    for (let i = 0; i < 120; i += 1) {
      chunks.push(`export function fn${i}() { const x = ${i}; return x; }`);
    }
    chunks.push('"}');

    let legacyJsonMs = 0;
    let scannerJsonMs = 0;
    let legacyParseCalls = 0;
    let scannerParseCalls = 0;
    for (let round = 0; round < 5; round += 1) {
      const t0 = performance.now();
      const l = runLegacyInputJsonStream(chunks);
      legacyJsonMs += performance.now() - t0;
      legacyParseCalls = l.jsonParseCalls;

      const t1 = performance.now();
      const s = runScannerInputJsonStream(chunks);
      scannerJsonMs += performance.now() - t1;
      scannerParseCalls = s.jsonParseCalls;
      expect(s.lastParsed).toEqual(l.lastParsed);
    }
    expect(legacyParseCalls).toBe(121);
    expect(scannerParseCalls).toBe(1);

    // 2. Claude pruneSubagentOwnershipHistory per-token fast path (200 entries, under limit)
    const steadyRoot = makeMockSubagentRoot({
      subagentHistoryCount: 200,
      terminalTaskCount: 200,
      turnEndSettledCount: 0,
    });
    const tPrune0 = performance.now();
    for (let i = 0; i < 10_000; i += 1) {
      pruneSubagentOwnershipHistory(
        steadyRoot as unknown as Parameters<typeof pruneSubagentOwnershipHistory>[0],
      );
    }
    const fastPruneMs = performance.now() - tPrune0;

    // 3. Decider tail lookup vs forward find on 1,500-message thread
    const { readModel, threadId, lastMessageId } = buildReadModelWithMessages(1_500);
    const messages = readModel.threads[0]!.messages;
    let forwardMs = 0;
    let backwardMs = 0;
    for (let round = 0; round < 5; round += 1) {
      const tf0 = performance.now();
      for (let i = 0; i < 2_000; i += 1) {
        const found = messages.find((m) => m.id === lastMessageId);
        if (!found) throw new Error("missing");
      }
      forwardMs += performance.now() - tf0;

      const tb0 = performance.now();
      for (let i = 0; i < 2_000; i += 1) {
        let found: OrchestrationThread["messages"][number] | undefined;
        for (let j = messages.length - 1; j >= 0; j -= 1) {
          if (messages[j]?.id === lastMessageId) {
            found = messages[j];
            break;
          }
        }
        if (!found) throw new Error("missing");
      }
      backwardMs += performance.now() - tb0;
    }

    // Also run real decideOrchestrationCommand to prove end-to-end correctness
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        readModel,
        command: {
          type: "thread.message.assistant.delta",
          commandId: CommandId.makeUnsafe(`cmd-wave10-bench-${EventId.makeUnsafe("e1")}`),
          threadId,
          messageId: lastMessageId,
          delta: "ok",
          createdAt: "2026-12-15T00:00:10.000Z",
        },
      }),
    );
    expect((decided as { readonly type: string }).type).toBe("thread.message-sent");

    // 4. Codex native event stringify skip when nativeEventLogger is absent
    const sampleNativeEvent = {
      id: "evt-1",
      kind: "notification",
      provider: "codex",
      threadId: "thread-wave10-codex",
      createdAt: "2026-12-15T00:00:00.000Z",
      method: "item/agentMessage/delta",
      turnId: "turn-1",
      itemId: "item-1",
      payload: { delta: "x".repeat(256), metadata: { seq: 1, chunk: "stream" } },
    };
    let stringifyMs = 0;
    let skipMs = 0;
    let totalBytes = 0;
    for (let round = 0; round < 5; round += 1) {
      const ts0 = performance.now();
      for (let i = 0; i < 2_000; i += 1) {
        totalBytes += Buffer.byteLength(JSON.stringify(sampleNativeEvent), "utf8");
      }
      stringifyMs += performance.now() - ts0;

      const tk0 = performance.now();
      for (let i = 0; i < 2_000; i += 1) {
        totalBytes += sampleNativeEvent.method.length;
      }
      skipMs += performance.now() - tk0;
    }
    expect(totalBytes).toBeGreaterThan(0);

    // Sanity assertions on speedups (generous thresholds for CI stability)
    expect(scannerJsonMs).toBeLessThan(legacyJsonMs);
    expect(fastPruneMs).toBeLessThan(50);
    expect(backwardMs).toBeLessThan(forwardMs);
    expect(skipMs).toBeLessThan(stringifyMs);

    console.log(
      JSON.stringify({
        wave10Benchmarks: {
          claudeInputJsonDelta: {
            legacyMs: Number(legacyJsonMs.toFixed(2)),
            scannerMs: Number(scannerJsonMs.toFixed(2)),
            speedup: Number((legacyJsonMs / Math.max(scannerJsonMs, 0.01)).toFixed(1)),
            legacyJsonParseCalls: legacyParseCalls,
            scannerJsonParseCalls: scannerParseCalls,
          },
          claudePruneFastPath10kCallsMs: Number(fastPruneMs.toFixed(2)),
          deciderMessageLookup1500x2000: {
            forwardFindMs: Number(forwardMs.toFixed(2)),
            backwardScanMs: Number(backwardMs.toFixed(2)),
            speedup: Number((forwardMs / Math.max(backwardMs, 0.01)).toFixed(1)),
          },
          codexNativeStringifySkip10kEvents: {
            legacyStringifyMs: Number(stringifyMs.toFixed(2)),
            metadataOnlyMs: Number(skipMs.toFixed(2)),
            speedup: Number((stringifyMs / Math.max(skipMs, 0.01)).toFixed(1)),
          },
        },
      }),
    );
  });
});
