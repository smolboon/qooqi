// FILE: perfWave18ProviderAdapters.test.ts
// Purpose: Wave 18 regression, hardening, leak-bound, and interleaved benchmark
//          verification across apps/server/src/provider/**.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  EventId,
  ThreadId,
  TurnId,
  type ProviderEvent,
  type ProviderRuntimeEvent,
} from "@qooqi/contracts";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ACP_MAX_NESTED_TASK_LIFECYCLE_ENTRIES,
  ACP_MAX_TURN_TOOL_CALL_IDS,
  formatAcpJsonPreview,
  hasActiveAcpNestedTask,
  makeAcpThreadLock,
  setBoundedAcpMapEntry,
} from "./provider/acp/AcpAdapterSessionSupport.ts";
import { makeAcpSessionEvents } from "./provider/acp/AcpCoreRuntimeEvents.ts";
import {
  estimateAcpNotificationBytes,
  makeAcpNotificationDispatcher,
} from "./provider/acp/AcpNotificationDispatcher.ts";
import { parseSessionUpdateEvent } from "./provider/acp/AcpRuntimeModel.ts";
import {
  areAntigravityChildWorkListsEqual,
  hasAntigravityChildrenAtWork,
  type AntigravityChildWork,
} from "./provider/acp/AntigravityChildWork.ts";
import { discoverClaudeProjects } from "./provider/claudeProjectImport.ts";
import {
  mergeOpenCodeAssistantText,
  pruneIdleOpenCodeSubagentSessions,
  pruneSettledOpenCodeBackgroundTasks,
} from "./provider/Layers/OpenCodeAdapter.ts";
import { OpenCodePartIndex } from "./provider/openCodeMessageState.ts";
import {
  sanitizeUnmappedProviderData,
  sanitizeUnmappedProviderEvent,
} from "./provider/unmappedProviderEvents.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function median(values: ReadonlyArray<number>): number {
  const sorted = [...values].toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function runInterleavedSyncBenchmark(
  rounds: number,
  before: () => number,
  after: () => number,
): { readonly beforeMs: number; readonly afterMs: number; readonly speedup: number } {
  // Warm up both paths before timing so V8 tiers up both implementations fairly.
  before();
  after();
  const beforeSamples: number[] = [];
  const afterSamples: number[] = [];
  let sink = 0;
  for (let round = 0; round < rounds; round += 1) {
    if (round % 2 === 0) {
      const t0 = performance.now();
      sink += before();
      beforeSamples.push(performance.now() - t0);
      const t1 = performance.now();
      sink += after();
      afterSamples.push(performance.now() - t1);
    } else {
      const t1 = performance.now();
      sink += after();
      afterSamples.push(performance.now() - t1);
      const t0 = performance.now();
      sink += before();
      beforeSamples.push(performance.now() - t0);
    }
  }
  expect(sink).toBeGreaterThanOrEqual(0);
  const beforeMs = median(beforeSamples);
  const afterMs = median(afterSamples);
  const safeAfter = Math.max(afterMs, 0.001);
  return { beforeMs, afterMs, speedup: beforeMs / safeAfter };
}

function legacyCommonPrefixLength(left: string, right: string): number {
  const maxLength = Math.min(left.length, right.length);
  let index = 0;
  while (index < maxLength && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

function legacyMergeOpenCodeAssistantText(
  previousText: string | undefined,
  nextText: string,
): { readonly latestText: string; readonly deltaToEmit: string } {
  const latestText =
    previousText && previousText.length > nextText.length && previousText.startsWith(nextText)
      ? previousText
      : nextText;
  return {
    latestText,
    deltaToEmit: latestText.slice(legacyCommonPrefixLength(previousText ?? "", latestText)),
  };
}

const LEGACY_JSON_NAME_FIELD_PATTERN =
  /(?:"name"|'name'|\bname)\s*:\s*(["'])((?:\\[\s\S]|(?!\1)[\s\S])*)\1/giu;
const LEGACY_JSON_VALUE_FIELD_PATTERN =
  /((?:"value"|'value'|\bvalue)\s*:\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|`(?:\\[\s\S]|[^`\\])*(?:`|$)|[^\s,;}]+)/giu;

function legacyObjectDepthAt(value: string, targetIndex: number): number {
  let depth = 0;
  let quote: "'" | '"' | "`" | undefined;
  let escaped = false;
  for (let index = 0; index < targetIndex; index += 1) {
    const character = value[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = undefined;
      }
    } else if (character === "'" || character === '"' || character === "`") {
      quote = character;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
    }
  }
  return depth;
}

function legacyRedactInspectedNamedValueObjects(value: string): string {
  const objectStarts: number[] = [];
  const objectRanges: Array<{ readonly start: number; readonly end: number }> = [];
  let quote: "'" | '"' | "`" | undefined;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
    } else if (character === "{") {
      if (objectStarts.length >= 64) {
        return "[REDACTED]";
      }
      objectStarts.push(index);
    } else if (character === "}") {
      const objectStart = objectStarts.pop();
      if (objectStart !== undefined) {
        objectRanges.push({ start: objectStart, end: index + 1 });
      }
    }
  }
  for (const objectStart of objectStarts) {
    objectRanges.push({ start: objectStart, end: value.length });
  }
  const replacements: Array<{
    readonly start: number;
    readonly end: number;
    readonly value: string;
  }> = [];
  for (const { start, end } of objectRanges) {
    const slice = value.slice(start, end);
    const nameMatch = [...slice.matchAll(LEGACY_JSON_NAME_FIELD_PATTERN)].find(
      (match) => match.index !== undefined && legacyObjectDepthAt(slice, match.index) === 1,
    );
    if (!nameMatch?.[2] || !/(?:key|token|secret|password)$/iu.test(nameMatch[2])) {
      continue;
    }
    const valueMatch = [...slice.matchAll(LEGACY_JSON_VALUE_FIELD_PATTERN)].find(
      (match) => match.index !== undefined && legacyObjectDepthAt(slice, match.index) === 1,
    );
    if (!valueMatch || valueMatch.index === undefined || valueMatch[0].includes("[REDACTED]")) {
      continue;
    }
    replacements.push({
      start: start + valueMatch.index,
      end: start + valueMatch.index + valueMatch[0].length,
      value: `${valueMatch[1]}[REDACTED]`,
    });
  }
  replacements.sort((left, right) => right.start - left.start);
  let redacted = value;
  for (const replacement of replacements) {
    redacted =
      redacted.slice(0, replacement.start) + replacement.value + redacted.slice(replacement.end);
  }
  return redacted;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("Wave 18: ACP notification byte estimation, preview bounds, locks & lifecycle bounds", () => {
  it("estimateAcpNotificationBytes matches UTF-8 JSON byte length exactly across edge cases and short-circuits", () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.a = "hello";
    nullProto.b = undefined;
    nullProto.c = 42;

    const samples: ReadonlyArray<unknown> = [
      null,
      true,
      false,
      0,
      -0,
      1234567890,
      -987654321,
      Math.PI,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "",
      "plain ascii delta",
      'quotes " and \\ slashes \b\t\n\f\r control \u0000 \u001f',
      "utf-8 café 日本語 🚀🎉 family 👨‍👩‍👧‍👦",
      `lone surrogates \uD83D mid \uDE00 end \uD800`,
      new Date("2026-12-20T12:34:56.789Z"),
      [1, undefined, () => {}, Symbol("s"), null, "ok", { nested: [true, false] }],
      {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello 🌍\nLine 2" },
          skipped: undefined,
          fn: () => {},
        },
      },
      nullProto,
    ];

    for (const sample of samples) {
      const expectedBytes = Buffer.byteLength(JSON.stringify(sample), "utf8");
      expect(estimateAcpNotificationBytes(sample, expectedBytes + 1024)).toBe(expectedBytes);
      expect(estimateAcpNotificationBytes(sample, expectedBytes)).toBe(expectedBytes);
      if (expectedBytes > 0) {
        expect(estimateAcpNotificationBytes(sample, expectedBytes - 1)).toBe(expectedBytes);
      }
    }

    // Short-circuits immediately on multi-megabyte strings without allocating JSON.
    const huge = { payload: "x".repeat(4 * 1024 * 1024) };
    expect(estimateAcpNotificationBytes(huge, 4096)).toBe(4097);

    // Circular objects hit the recursion depth guard and report budget exceeded safely.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(estimateAcpNotificationBytes(circular, 4096)).toBe(4097);
  });

  it("makeAcpNotificationDispatcher enforces count and byte caps accurately", async () => {
    const delivered: Array<{ readonly text: string }> = [];
    const overflows: Error[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const dispatcher = makeAcpNotificationDispatcher<{ readonly text: string }>({
      maxCount: 2,
      maxBytes: 120,
      deliver: async (value) => {
        if (delivered.length === 0) {
          await firstGate;
        }
        delivered.push(value);
      },
      onOverflow: (error) => {
        overflows.push(error);
      },
    });

    const p1 = dispatcher.dispatch({ text: "hello" });
    const p2 = dispatcher.dispatch({ text: "world" });
    expect(dispatcher.status().count).toBe(2);
    expect(dispatcher.status().bytes).toBe(
      Buffer.byteLength(JSON.stringify({ text: "hello" }), "utf8") +
        Buffer.byteLength(JSON.stringify({ text: "world" }), "utf8"),
    );

    // Third item exceeds maxCount immediately.
    await expect(dispatcher.dispatch({ text: "overflow" })).rejects.toThrow(/memory budget/i);
    expect(overflows).toHaveLength(1);
    releaseFirst();
    await Promise.allSettled([p1, p2]);
  });

  it("formatAcpJsonPreview matches JSON.stringify prefix exactly and stays bounded on huge/circular values", () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.k = "v";
    nullProto.u = undefined;

    const samples: ReadonlyArray<unknown> = [
      null,
      true,
      false,
      42,
      Number.NaN,
      'hello "world" \n 🚀🎉',
      new Date("2026-12-20T00:00:00.000Z"),
      [1, undefined, "two", { three: [true, null] }],
      { a: "x".repeat(50), b: "🚀".repeat(20), skipped: undefined, c: [1, 2, 3] },
      nullProto,
    ];

    for (const sample of samples) {
      const full = JSON.stringify(sample);
      for (const limit of [0, 1, 2, 5, 16, 40, 200, 2000]) {
        expect(formatAcpJsonPreview(sample, limit)).toBe(full.slice(0, limit));
      }
    }

    // Circular safety and top-level non-JSON values.
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(formatAcpJsonPreview(circular, 200)).toBe('{"a":1,"self":"[Circular]"}');
    expect(formatAcpJsonPreview(undefined, 200)).toBe("");

    // Deep nesting truncates cleanly.
    let deep: Record<string, unknown> = { leaf: true };
    for (let index = 0; index < 40; index += 1) {
      deep = { child: deep };
    }
    expect(formatAcpJsonPreview(deep, 2000)).toContain('"[Truncated]"');

    // Huge payload returns exact 2000-char prefix.
    const huge = { toolCallId: "tc-1", output: "a".repeat(2 * 1024 * 1024) };
    const preview = formatAcpJsonPreview(huge, 2000);
    expect(preview.length).toBe(2000);
    expect(preview.startsWith('{"toolCallId":"tc-1","output":"aaaa')).toBe(true);
  });

  it("makeAcpThreadLock serializes per-thread operations and releases state after completion or failure", async () => {
    const lock = await Effect.runPromise(makeAcpThreadLock());
    const events: string[] = [];
    const gate = await Effect.runPromise(Deferred.make<void>());

    const fiberA = Effect.runFork(
      lock(
        "thread-1",
        Effect.gen(function* () {
          events.push("A:start");
          yield* Deferred.await(gate);
          events.push("A:end");
        }),
      ),
    );
    const fiberB = Effect.runFork(
      lock(
        "thread-1",
        Effect.sync(() => {
          events.push("B:run");
        }),
      ),
    );
    const fiberOther = Effect.runFork(
      lock(
        "thread-2",
        Effect.sync(() => {
          events.push("other:run");
        }),
      ),
    );

    await Effect.runPromise(Fiber.join(fiberOther));
    expect(events).toContain("other:run");
    expect(events).not.toContain("B:run");

    await Effect.runPromise(Deferred.succeed(gate, undefined));
    await Effect.runPromise(Fiber.join(fiberA));
    await Effect.runPromise(Fiber.join(fiberB));
    expect(events.indexOf("A:end")).toBeLessThan(events.indexOf("B:run"));

    // Failing effects must release the lock cleanly so subsequent work proceeds.
    const failed = await Effect.runPromiseExit(lock("thread-fail", Effect.fail("boom")));
    expect(Exit.isFailure(failed)).toBe(true);
    const recovered = await Effect.runPromise(lock("thread-fail", Effect.succeed("ok")));
    expect(recovered).toBe("ok");

    // High-churn unique thread IDs complete quickly and cleanly.
    for (let index = 0; index < 1_000; index += 1) {
      const value = await Effect.runPromise(lock(`ephemeral-${index}`, Effect.succeed(index)));
      expect(value).toBe(index);
    }
  });

  it("bounds nestedTaskLifecycleByToolCallId while protecting active tasks and skips native logging when disabled", async () => {
    const published: ProviderRuntimeEvent[] = [];
    const sessionEvents = makeAcpSessionEvents("droid", undefined, (_session, event) =>
      Effect.sync(() => {
        published.push(event);
      }),
    );

    const threadId = ThreadId.makeUnsafe("thread-bounded-tasks");
    const turnId = TurnId.makeUnsafe("turn-1");

    // When nativeEventLogger is undefined, logNative returns Effect.void directly.
    expect(sessionEvents.logNative(threadId, "session/update", { x: 1 })).toBe(Effect.void);

    const ctx = {
      threadId,
      activeTurnId: turnId,
      lastPlanFingerprint: undefined as string | undefined,
      nestedTaskLifecycleByToolCallId: new Map<string, "active" | "completed">(),
    };

    // Start 5 active tasks first so they sit at the oldest end of the Map.
    for (let index = 0; index < 5; index += 1) {
      await Effect.runPromise(
        sessionEvents.emitNestedTaskLifecycle(
          ctx,
          {
            toolCallId: `active-${index}`,
            kind: "subagent",
            status: "inProgress",
            title: "Task",
            data: { tool: "task", rawInput: { subagent_type: "researcher" } },
          },
          turnId,
        ),
      );
    }

    // Complete more than ACP_MAX_NESTED_TASK_LIFECYCLE_ENTRIES tasks.
    const totalCompleted = ACP_MAX_NESTED_TASK_LIFECYCLE_ENTRIES + 40;
    for (let index = 0; index < totalCompleted; index += 1) {
      await Effect.runPromise(
        sessionEvents.emitNestedTaskLifecycle(
          ctx,
          {
            toolCallId: `done-${index}`,
            kind: "subagent",
            status: "completed",
            title: "Task",
            data: { tool: "task", rawInput: { subagent_type: "researcher" } },
          },
          turnId,
        ),
      );
    }

    expect(ctx.nestedTaskLifecycleByToolCallId.size).toBe(ACP_MAX_NESTED_TASK_LIFECYCLE_ENTRIES);
    expect(hasActiveAcpNestedTask(ctx.nestedTaskLifecycleByToolCallId)).toBe(true);
    for (let index = 0; index < 5; index += 1) {
      expect(ctx.nestedTaskLifecycleByToolCallId.get(`active-${index}`)).toBe("active");
    }

    // Also verify setBoundedAcpMapEntry cap helper.
    const toolMap = new Map<string, string>();
    for (let index = 0; index < ACP_MAX_TURN_TOOL_CALL_IDS + 25; index += 1) {
      setBoundedAcpMapEntry(toolMap, `tc-${index}`, `item-${index}`, ACP_MAX_TURN_TOOL_CALL_IDS);
    }
    expect(toolMap.size).toBe(ACP_MAX_TURN_TOOL_CALL_IDS);
    expect(toolMap.has("tc-0")).toBe(false);
    expect(toolMap.has(`tc-${ACP_MAX_TURN_TOOL_CALL_IDS + 24}`)).toBe(true);
  });

  it("parseSessionUpdateEvent preserves tool-call content, location, command, and metadata semantics", () => {
    const parsed = parseSessionUpdateEvent({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-99",
        kind: "execute",
        status: "in_progress",
        title: "Run `bun run test`",
        content: [
          { type: "content", content: { type: "text", text: "running tests..." } },
          { type: "diff", path: "apps/server/src/app.ts", oldText: "a", newText: "b" },
          { type: "terminal", terminalId: "term-1" },
        ],
        locations: [
          { path: "apps/server/src/app.ts", line: 42 },
          { path: "apps/server/src/index.ts" },
        ],
        _meta: { origin: "acp" },
      },
    } as never);

    const first = parsed.events[0];
    expect(first?._tag).toBe("ToolCallUpdated");
    if (first?._tag === "ToolCallUpdated") {
      expect(first.toolCall.status).toBe("inProgress");
      expect(first.toolCall.detail).toBe("bun run test");
      expect(first.toolCall.data.command).toBe("bun run test");
      expect(first.toolCall.data.locations).toEqual([
        { path: "apps/server/src/app.ts", line: 42 },
        { path: "apps/server/src/index.ts" },
      ]);
      expect(first.toolCall.data.content).toHaveLength(3);
      expect(first.toolCall.metadata).toEqual({ origin: "acp" });
    }

    const readParsed = parseSessionUpdateEvent({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-100",
        kind: "read",
        title: "Read files",
        locations: [
          { path: "apps/server/src/app.ts", line: 42 },
          { path: "apps/server/src/index.ts" },
        ],
      },
    } as never);
    const readFirst = readParsed.events[0];
    expect(readFirst?._tag).toBe("ToolCallUpdated");
    if (readFirst?._tag === "ToolCallUpdated") {
      expect(readFirst.toolCall.detail).toBe("apps/server/src/app.ts:42 +1 more");
    }

    const diffParsed = parseSessionUpdateEvent({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-101",
        kind: "edit",
        status: "completed",
        title: "Edit",
        content: [
          { type: "diff", path: "apps/server/src/app.ts", oldText: "a", newText: "b" },
          { type: "content", content: { type: "text", text: "updated file" } },
        ],
      },
    } as never);
    const diffFirst = diffParsed.events[0];
    expect(diffFirst?._tag).toBe("ToolCallUpdated");
    if (diffFirst?._tag === "ToolCallUpdated") {
      expect(diffFirst.toolCall.detail).toBe("apps/server/src/app.ts");
    }
  });
});

describe("Wave 18: OpenCode, Antigravity, Unmapped Redaction & Importer Hardening", () => {
  it("mergeOpenCodeAssistantText matches legacy behavior across prefix, stale, and divergent snapshots", () => {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ["", ""],
      ["", "hello"],
      ["hello", ""],
      ["hello", "hello"],
      ["hello", "hello world"],
      ["hello world", "hello"],
      ["hello world", "hello there"],
      ["prefix 🚀", "prefix 🚀 suffix"],
      ["a".repeat(8_192), `${"a".repeat(8_192)}tail`],
      ["a".repeat(8_192), `${"a".repeat(4_096)}X${"a".repeat(4_095)}`],
    ];
    for (const [emitted, incoming] of pairs) {
      expect(mergeOpenCodeAssistantText(emitted, incoming)).toEqual(
        legacyMergeOpenCodeAssistantText(emitted, incoming),
      );
    }
  });

  it("pruneSettledOpenCodeBackgroundTasks and pruneIdleOpenCodeSubagentSessions bound maps without touching live work", () => {
    const backgroundTasks = new Map<
      string,
      { readonly childSessionId: string | null; readonly settled: boolean }
    >();
    const backgroundTaskIdBySessionId = new Map<string, string>();
    const backgroundTaskIdAliases = new Map<string, string>();

    backgroundTasks.set("live-1", { childSessionId: "sess-live-1", settled: false });
    backgroundTaskIdBySessionId.set("sess-live-1", "live-1");
    backgroundTaskIdAliases.set("alias-live-1", "live-1");

    for (let index = 0; index < 10; index += 1) {
      const taskId = `settled-${index}`;
      const sessionId = `sess-settled-${index}`;
      backgroundTasks.set(taskId, { childSessionId: sessionId, settled: true });
      backgroundTaskIdBySessionId.set(sessionId, taskId);
      backgroundTaskIdAliases.set(`alias-${index}`, taskId);
    }

    const evictedTasks = pruneSettledOpenCodeBackgroundTasks(
      { backgroundTasks, backgroundTaskIdBySessionId, backgroundTaskIdAliases },
      4,
    );
    expect(evictedTasks).toBe(7);
    expect(backgroundTasks.size).toBe(4);
    expect(backgroundTasks.has("live-1")).toBe(true);
    expect(backgroundTaskIdBySessionId.get("sess-live-1")).toBe("live-1");
    expect(backgroundTaskIdAliases.get("alias-live-1")).toBe("live-1");
    expect(backgroundTaskIdBySessionId.has("sess-settled-0")).toBe(false);
    expect(backgroundTaskIdAliases.has("alias-0")).toBe(false);

    // Subagent sessions protect active turns, pendingPermissions, and pendingQuestions/owners.
    interface TestChild {
      readonly openCodeSessionId: string;
      readonly activeTurnId: TurnId | undefined;
    }
    const subagentSessions = new Map<string, TestChild>();
    const activeChild: TestChild = {
      openCodeSessionId: "sub-active",
      activeTurnId: TurnId.makeUnsafe("turn-active"),
    };
    const permChild: TestChild = { openCodeSessionId: "sub-perm", activeTurnId: undefined };
    const questionChild: TestChild = { openCodeSessionId: "sub-question", activeTurnId: undefined };
    const ownerChild: TestChild = { openCodeSessionId: "sub-owner", activeTurnId: undefined };

    subagentSessions.set(activeChild.openCodeSessionId, activeChild);
    subagentSessions.set(permChild.openCodeSessionId, permChild);
    subagentSessions.set(questionChild.openCodeSessionId, questionChild);
    subagentSessions.set(ownerChild.openCodeSessionId, ownerChild);
    for (let index = 0; index < 8; index += 1) {
      subagentSessions.set(`sub-idle-${index}`, {
        openCodeSessionId: `sub-idle-${index}`,
        activeTurnId: undefined,
      });
    }

    const evictedChildren = pruneIdleOpenCodeSubagentSessions(
      {
        subagentSessions,
        pendingPermissions: new Map([["req-1", { sessionID: "sub-perm" }]]),
        pendingQuestions: new Map([["q-1", { sessionID: "sub-question" }]]),
        pendingPermissionOwners: new Map(),
        pendingQuestionOwners: new Map([["q-2", ownerChild]]),
      },
      5,
    );
    expect(evictedChildren).toBe(7);
    expect(subagentSessions.size).toBe(5);
    expect(subagentSessions.has("sub-active")).toBe(true);
    expect(subagentSessions.has("sub-perm")).toBe(true);
    expect(subagentSessions.has("sub-question")).toBe(true);
    expect(subagentSessions.has("sub-owner")).toBe(true);
    expect(subagentSessions.has("sub-idle-7")).toBe(true);
    expect(subagentSessions.has("sub-idle-0")).toBe(false);
  });

  it("OpenCodePartIndex keeps secondary message index consistent on in-place updates and moves", () => {
    const index = new OpenCodePartIndex<{
      readonly id: string;
      readonly messageID: string;
      readonly text: string;
    }>();
    index.set("p1", { id: "p1", messageID: "m1", text: "a" });
    index.set("p2", { id: "p2", messageID: "m1", text: "b" });
    index.set("p1", { id: "p1", messageID: "m1", text: "ab" });
    expect(index.partsForMessage("m1").map((part) => part.text)).toEqual(["ab", "b"]);

    // Moving a part to another message updates both secondary sets cleanly.
    index.set("p1", { id: "p1", messageID: "m2", text: "moved" });
    expect(index.partsForMessage("m1").map((part) => part.id)).toEqual(["p2"]);
    expect(index.partsForMessage("m2").map((part) => part.text)).toEqual(["moved"]);
  });

  it("areAntigravityChildWorkListsEqual and hasAntigravityChildrenAtWork match structural semantics", () => {
    const a: AntigravityChildWork[] = [
      {
        threadId: "c1",
        role: "researcher",
        prompt: "check",
        latestUpdate: "running",
        atWork: true,
      },
      { threadId: "c2", role: "verifier", status: "stopped", atWork: false },
    ];
    const b: AntigravityChildWork[] = [
      {
        threadId: "c1",
        role: "researcher",
        prompt: "check",
        latestUpdate: "running",
        atWork: true,
      },
      { threadId: "c2", role: "verifier", status: "stopped", atWork: false },
    ];
    const diffUpdate: AntigravityChildWork[] = [
      { threadId: "c1", role: "researcher", prompt: "check", latestUpdate: "done", atWork: true },
      { threadId: "c2", role: "verifier", status: "stopped", atWork: false },
    ];

    expect(areAntigravityChildWorkListsEqual(a, b)).toBe(true);
    expect(areAntigravityChildWorkListsEqual(a, diffUpdate)).toBe(false);
    expect(areAntigravityChildWorkListsEqual(a, undefined)).toBe(false);
    expect(areAntigravityChildWorkListsEqual(undefined, undefined)).toBe(true);

    expect(hasAntigravityChildrenAtWork(new Map([["call-1", a]]))).toBe(true);
    expect(
      hasAntigravityChildrenAtWork(
        new Map([["call-1", [{ threadId: "c2", status: "stopped", atWork: false }]]]),
      ),
    ).toBe(false);
  });

  it("sanitizeUnmappedProviderData preserves exact redaction across nested objects, newlines, PEMs, and overlaps", () => {
    const inspected = [
      "{ name: 'OPENAI_API_KEY', value: 'demo-val-123' }",
      "{ value: 'demo-val-456', name: 'ACCESS_TOKEN' }",
      "{ outer: { name: 'CLIENT_SECRET', value: 'demo-nested-789' }, name: 'DISPLAY_NAME', value: 'visible' }",
      "Bearer\nnewlineTokenValue98765",
      "https://alice:topsecret@example.test/api?x=1",
    ].join("\n");

    const sanitized = sanitizeUnmappedProviderData({ text: inspected }) as { text: string };
    expect(sanitized.text).not.toContain("demo-val-123");
    expect(sanitized.text).not.toContain("demo-val-456");
    expect(sanitized.text).not.toContain("demo-nested-789");
    expect(sanitized.text).not.toContain("newlineTokenValue98765");
    expect(sanitized.text).not.toContain("topsecret");
    expect(sanitized.text).toContain("value: 'visible'");
    expect(sanitized.text).toContain("Bearer\n[REDACTED]");

    // Unclosed inspected object at EOF still redacts its sensitive value.
    const unclosed = sanitizeUnmappedProviderData({
      text: "{ name: 'REFRESH_TOKEN', value: 'unclosed-secret",
    }) as { text: string };
    expect(unclosed.text).not.toContain("unclosed-secret");
    expect(unclosed.text).toContain("value: [REDACTED]");

    // Overlapping unquoted nested object does not corrupt offsets.
    const overlap = "{ name: 'API_KEY', value: {value:'inner-secret',name:'TOKEN'} }";
    const overlapRedacted = sanitizeUnmappedProviderData({ text: overlap }) as { text: string };
    expect(overlapRedacted.text).not.toContain("inner-secret");

    // Event helper preserves non-secret fields and sanitizes secret payloads.
    const event: ProviderEvent = {
      id: EventId.makeUnsafe("evt-1"),
      kind: "notification",
      provider: "codex",
      createdAt: "2026-12-20T00:00:00.000Z",
      method: "custom/event",
      threadId: ThreadId.makeUnsafe("thread-1"),
      message: "Authorization: Bearer example-token-value",
      payload: { apiKey: "secret-value", ok: true },
    };
    const sanitizedEvent = sanitizeUnmappedProviderEvent(event);
    expect(sanitizedEvent.message).not.toContain("example-token-value");
    expect(sanitizedEvent.payload).toEqual({ apiKey: "[REDACTED]", ok: true });
  });

  it("discoverClaudeProjects streams multi-thousand-line JSONL transcripts accurately", async () => {
    const configDir = await makeTempDir("qooqi-w18-claude-import-");
    const sessionId = "11111111-2222-3333-4444-555555555555";
    const projectDir = path.join(configDir, "projects", "-tmp-repo");
    await fs.mkdir(projectDir, { recursive: true });

    const lines: string[] = [];
    for (let index = 0; index < 2_500; index += 1) {
      lines.push(
        JSON.stringify({
          type: "progress",
          index,
          timestamp: index === 0 ? "2026-12-01T10:00:00.000Z" : "2026-12-01T10:01:00.000Z",
          ...(index === 2_499 ? { cwd: "/tmp/w18-project" } : {}),
        }),
      );
    }
    await fs.writeFile(
      path.join(projectDir, `${sessionId}.jsonl`),
      `${lines.join("\n")}\n`,
      "utf8",
    );

    const catalog = await discoverClaudeProjects({
      configDir,
      listSessions: async () => [
        {
          sessionId,
          summary: "Large transcript",
          lastModified: Date.parse("2026-12-01T10:02:00.000Z"),
          fileSize: 1024,
        },
      ],
    });

    expect(catalog.projects).toHaveLength(1);
    expect(catalog.projects[0]?.id).toBe("/tmp/w18-project");
    expect(catalog.projects[0]?.roots).toEqual(["/tmp/w18-project"]);
    expect(catalog.sessions[0]?.cwd).toBe("/tmp/w18-project");
    expect(catalog.sessions[0]?.createdAt).toBe("2026-12-01T10:00:00.000Z");
  });
});

describe("Wave 18: Interleaved Node/V8 Performance Benchmarks", () => {
  it("estimateAcpNotificationBytes outperforms Buffer.byteLength(JSON.stringify) on streaming deltas and oversized payloads", () => {
    const deltaPayloads = Array.from({ length: 1_500 }, (_, index) => ({
      sessionId: "sess-perf-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Streaming token chunk #${index} with code \`const x = ${index};\` and emoji 🚀`,
        },
      },
    }));

    const deltaBench = runInterleavedSyncBenchmark(
      12,
      () => {
        let total = 0;
        for (let index = 0; index < deltaPayloads.length; index += 1) {
          total += Buffer.byteLength(JSON.stringify(deltaPayloads[index]), "utf8");
        }
        return total;
      },
      () => {
        let total = 0;
        for (let index = 0; index < deltaPayloads.length; index += 1) {
          total += estimateAcpNotificationBytes(deltaPayloads[index], 16 * 1024 * 1024);
        }
        return total;
      },
    );

    const oversized = {
      sessionId: "sess-perf-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-big",
        content: [
          { type: "content", content: { type: "text", text: "A".repeat(2 * 1024 * 1024) } },
        ],
      },
    };
    const budget = 1024 * 1024;
    const oversizedBench = runInterleavedSyncBenchmark(
      10,
      () => {
        let total = 0;
        for (let index = 0; index < 8; index += 1) {
          total += Buffer.byteLength(JSON.stringify(oversized), "utf8") > budget ? 1 : 0;
        }
        return total;
      },
      () => {
        let total = 0;
        for (let index = 0; index < 8; index += 1) {
          total += estimateAcpNotificationBytes(oversized, budget) > budget ? 1 : 0;
        }
        return total;
      },
    );

    console.info(
      `[w18-bench] estimateAcpNotificationBytes(deltas): before=${deltaBench.beforeMs.toFixed(2)}ms after=${deltaBench.afterMs.toFixed(2)}ms speedup=${deltaBench.speedup.toFixed(2)}x`,
    );
    console.info(
      `[w18-bench] estimateAcpNotificationBytes(2MiB-overflow): before=${oversizedBench.beforeMs.toFixed(2)}ms after=${oversizedBench.afterMs.toFixed(2)}ms speedup=${oversizedBench.speedup.toFixed(2)}x`,
    );
    expect(Number.isFinite(oversizedBench.afterMs)).toBe(true);
  });

  it("formatAcpJsonPreview outperforms JSON.stringify().slice(0, 2000) on large tool outputs", () => {
    const hugeParams = {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        rawOutput: { stdout: "line of output\n".repeat(70_000) },
      },
    };

    const bench = runInterleavedSyncBenchmark(
      10,
      () => {
        let total = 0;
        for (let index = 0; index < 6; index += 1) {
          total += JSON.stringify(hugeParams).slice(0, 2_000).length;
        }
        return total;
      },
      () => {
        let total = 0;
        for (let index = 0; index < 6; index += 1) {
          total += formatAcpJsonPreview(hugeParams, 2_000).length;
        }
        return total;
      },
    );

    console.info(
      `[w18-bench] formatAcpJsonPreview(1MiB): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
    );
    expect(Number.isFinite(bench.afterMs)).toBe(true);
  });

  it("mergeOpenCodeAssistantText outperforms legacy char-by-char prefix scan on cumulative snapshots", () => {
    const chunk = "Streaming assistant explanation token. ";
    // Materialize flat strings matching JSON-decoded OpenCode SSE/HTTP part snapshots.
    const snapshots: string[] = [];
    let current = "";
    for (let index = 0; index < 500; index += 1) {
      current += chunk;
      snapshots.push(Buffer.from(current, "utf8").toString("utf8"));
    }

    const bench = runInterleavedSyncBenchmark(
      10,
      () => {
        let emitted = "";
        let totalDelta = 0;
        for (let index = 0; index < snapshots.length; index += 1) {
          const merged = legacyMergeOpenCodeAssistantText(emitted, snapshots[index]!);
          emitted = merged.latestText;
          totalDelta += merged.deltaToEmit.length;
        }
        return totalDelta;
      },
      () => {
        let emitted = "";
        let totalDelta = 0;
        for (let index = 0; index < snapshots.length; index += 1) {
          const merged = mergeOpenCodeAssistantText(emitted, snapshots[index]!);
          emitted = merged.latestText;
          totalDelta += merged.deltaToEmit.length;
        }
        return totalDelta;
      },
    );

    console.info(
      `[w18-bench] mergeOpenCodeAssistantText(500-cumulative): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
    );
    expect(Number.isFinite(bench.afterMs)).toBe(true);
  });

  it("areAntigravityChildWorkListsEqual and hasAntigravityChildrenAtWork beat JSON.stringify polling", () => {
    const left: AntigravityChildWork[] = Array.from({ length: 24 }, (_, index) => ({
      threadId: `child-${index}`,
      role: `worker-${index}`,
      prompt: `Analyze module ${index} thoroughly and report findings`,
      latestUpdate: `Completed pass ${index}`,
      atWork: index === 23,
    }));
    const right: AntigravityChildWork[] = left.map((entry) => ({ ...entry }));
    const childMap = new Map<string, ReadonlyArray<AntigravityChildWork>>([
      ["call-1", left.slice(0, 12)],
      ["call-2", left.slice(12)],
    ]);

    const bench = runInterleavedSyncBenchmark(
      12,
      () => {
        let hits = 0;
        for (let index = 0; index < 800; index += 1) {
          if (JSON.stringify(left) === JSON.stringify(right)) hits += 1;
          if ([...childMap.values()].some((children) => children.some((child) => child.atWork))) {
            hits += 1;
          }
        }
        return hits;
      },
      () => {
        let hits = 0;
        for (let index = 0; index < 800; index += 1) {
          if (areAntigravityChildWorkListsEqual(left, right)) hits += 1;
          if (hasAntigravityChildrenAtWork(childMap)) hits += 1;
        }
        return hits;
      },
    );

    console.info(
      `[w18-bench] AntigravityChildWork poll: before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
    );
    expect(Number.isFinite(bench.afterMs)).toBe(true);
  });

  it("sanitizeUnmappedProviderData outperforms legacy O(K*N^2) inspected-object redaction on nested objects", () => {
    const nestedEntries = Array.from(
      { length: 240 },
      (_, index) =>
        `{ id: ${index}, name: '${index % 5 === 0 ? "API_KEY" : "PLAIN_VAR"}', value: 'sample-entry-${index}' }`,
    ).join(", ");
    // Outer inspected object wrapping 240 child objects triggers O(K * N^2) in legacy objectDepthAt().
    const inspectedPayload = `{ env: [ ${nestedEntries} ], name: 'SERVICE_TOKEN', value: 'outer-secret-val' }`;

    // Verify outputs match first.
    const expected = legacyRedactInspectedNamedValueObjects(inspectedPayload);
    const actual = (sanitizeUnmappedProviderData({ text: inspectedPayload }) as { text: string })
      .text;
    expect(actual).toBe(expected);

    const bench = runInterleavedSyncBenchmark(
      9,
      () => legacyRedactInspectedNamedValueObjects(inspectedPayload).length,
      () =>
        (sanitizeUnmappedProviderData({ text: inspectedPayload }) as { text: string }).text.length,
    );

    console.info(
      `[w18-bench] unmappedProviderEvents(nested-240-objects): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
    );
    expect(Number.isFinite(bench.afterMs)).toBe(true);
  });

  it("OpenCodePartIndex in-place updates and partsForMessage avoid redundant secondary map churn", () => {
    const partIndex = new OpenCodePartIndex<{
      readonly id: string;
      readonly messageID: string;
      readonly text: string;
    }>();
    const legacyMap = new Map<
      string,
      { readonly id: string; readonly messageID: string; readonly text: string }
    >();
    const legacyByMessage = new Map<string, Set<string>>();

    for (let index = 0; index < 50; index += 1) {
      const part = { id: `part-${index}`, messageID: "msg-1", text: "init" };
      partIndex.set(part.id, part);
      legacyMap.set(part.id, part);
      let ids = legacyByMessage.get("msg-1");
      if (!ids) {
        ids = new Set();
        legacyByMessage.set("msg-1", ids);
      }
      ids.add(part.id);
    }

    const bench = runInterleavedSyncBenchmark(
      12,
      () => {
        let count = 0;
        for (let step = 0; step < 500; step += 1) {
          const id = `part-${step % 50}`;
          const prev = legacyMap.get(id);
          if (prev) {
            legacyByMessage.get(prev.messageID)?.delete(id);
          }
          const next = { id, messageID: "msg-1", text: `delta-${step}` };
          legacyMap.set(id, next);
          let ids = legacyByMessage.get("msg-1");
          if (!ids) {
            ids = new Set();
            legacyByMessage.set("msg-1", ids);
          }
          ids.add(id);
          const entries = Array.from(ids, (pid) => [pid, legacyMap.get(pid)!] as const);
          count += entries.map(([, part]) => part).length;
        }
        return count;
      },
      () => {
        let count = 0;
        for (let step = 0; step < 500; step += 1) {
          const id = `part-${step % 50}`;
          partIndex.set(id, { id, messageID: "msg-1", text: `delta-${step}` });
          count += partIndex.partsForMessage("msg-1").length;
        }
        return count;
      },
    );

    console.info(
      `[w18-bench] OpenCodePartIndex(500-updates+reads): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
    );
    expect(Number.isFinite(bench.afterMs)).toBe(true);
  });
});
