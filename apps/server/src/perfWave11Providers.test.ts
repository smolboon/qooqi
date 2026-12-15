import type { Part } from "@opencode-ai/sdk/v2";
import { ThreadId, TurnId } from "@qooqi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  addBoundedCodexSetEntry,
  withCodexPendingSettleDeadline,
} from "./codexAppServerManager.ts";
import {
  AcpBoundedRingBuffer,
  normalizeAcpIncomingJsonMessages,
} from "./provider/acp/AcpSessionRuntime.ts";
import {
  pruneDevinToolCallOwners,
  recordDevinWedgeRecoveryTimestamp,
} from "./provider/Layers/DevinAdapter.ts";
import {
  addBoundedOpenCodeSetEntry,
  resolveOpenCodePartSnapshotKey,
  setBoundedOpenCodeMapEntry,
} from "./provider/Layers/OpenCodeAdapter.ts";
import { findPiStoredTurn } from "./provider/Layers/PiAdapter.ts";
import { openCodeSnapshotKey } from "./provider/openCodeMessageState.ts";

function addNormalizedFlag(message: unknown): unknown {
  if (message && typeof message === "object") {
    return { ...(message as Record<string, unknown>), normalized: true };
  }
  return message;
}

function identityMessage(message: unknown): unknown {
  return message;
}

function makeTextPart(id: string, text: string): Part {
  return {
    id,
    sessionID: "session-wave11",
    messageID: "message-wave11",
    type: "text",
    text,
  };
}

function legacyNormalizeAcpIncomingJsonMessages(
  input: ReadableStream<Uint8Array>,
  normalize: (message: unknown) => unknown,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  return input.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) {
            controller.enqueue(encoder.encode("\n"));
            continue;
          }
          try {
            controller.enqueue(
              encoder.encode(`${JSON.stringify(normalize(JSON.parse(trimmed)))}\n`),
            );
          } catch {
            controller.enqueue(encoder.encode(`${line}\n`));
          }
        }
      },
      flush(controller) {
        pending += decoder.decode();
        if (!pending) return;
        const trimmed = pending.trim();
        try {
          controller.enqueue(encoder.encode(JSON.stringify(normalize(JSON.parse(trimmed)))));
        } catch {
          controller.enqueue(encoder.encode(pending));
        }
      },
    }),
  );
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    output += decoder.decode(next.value, { stream: true });
  }
  output += decoder.decode();
  return output;
}

function streamFromChunks(chunks: ReadonlyArray<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function runInterleavedSyncBenchmark(
  rounds: number,
  before: () => number,
  after: () => number,
): { readonly beforeMs: number; readonly afterMs: number; readonly speedup: number } {
  before();
  after();
  let beforeMs = 0;
  let afterMs = 0;
  let sink = 0;
  for (let round = 0; round < rounds; round += 1) {
    if (round % 2 === 0) {
      const t0 = performance.now();
      sink += before();
      beforeMs += performance.now() - t0;
      const t1 = performance.now();
      sink += after();
      afterMs += performance.now() - t1;
    } else {
      const t1 = performance.now();
      sink += after();
      afterMs += performance.now() - t1;
      const t0 = performance.now();
      sink += before();
      beforeMs += performance.now() - t0;
    }
  }
  expect(sink).toBeGreaterThanOrEqual(0);
  const safeAfter = Math.max(afterMs, 0.001);
  return { beforeMs, afterMs, speedup: beforeMs / safeAfter };
}

describe("Wave 11 provider adapters and ACP/Codex runtime performance & leak bounds", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("OpenCodeAdapter lazy snapshot keys and bounded caches", () => {
    it("resolves identical snapshot keys lazily after streaming invalidations", () => {
      const partById = new Map<string, Part>();
      const partSnapshotKeyById = new Map<string, string>();
      const partId = "part-streaming-1";
      let accumulated = "";

      for (let i = 0; i < 64; i += 1) {
        accumulated += `token-${i} `;
        partById.set(partId, makeTextPart(partId, accumulated));
        partSnapshotKeyById.delete(partId);
      }

      expect(partSnapshotKeyById.size).toBe(0);
      const expected = openCodeSnapshotKey(partById.get(partId));
      expect(resolveOpenCodePartSnapshotKey({ partById, partSnapshotKeyById }, partId)).toBe(
        expected,
      );
      expect(partSnapshotKeyById.get(partId)).toBe(expected);

      // Updating the part invalidates the cached key.
      const updated = makeTextPart(partId, `${accumulated}final`);
      partById.set(partId, updated);
      partSnapshotKeyById.delete(partId);
      expect(resolveOpenCodePartSnapshotKey({ partById, partSnapshotKeyById }, partId)).toBe(
        openCodeSnapshotKey(updated),
      );
    });

    it("bounds resolved permission sets and pending text delta maps with FIFO eviction", () => {
      const resolvedIds = new Set<string>();
      for (let i = 0; i < 600; i += 1) {
        addBoundedOpenCodeSetEntry(resolvedIds, `perm-${i}`, 512);
      }
      expect(resolvedIds.size).toBe(512);
      expect(resolvedIds.has("perm-0")).toBe(false);
      expect(resolvedIds.has("perm-87")).toBe(false);
      expect(resolvedIds.has("perm-88")).toBe(true);
      expect(resolvedIds.has("perm-599")).toBe(true);

      const pendingDeltas = new Map<string, string>();
      for (let i = 0; i < 600; i += 1) {
        setBoundedOpenCodeMapEntry(pendingDeltas, `part-${i}`, `delta-${i}`, 512);
      }
      expect(pendingDeltas.size).toBe(512);
      expect(pendingDeltas.has("part-0")).toBe(false);
      expect(pendingDeltas.has("part-599")).toBe(true);
    });

    it("benchmark: lazy snapshot invalidation eliminates O(N^2) JSON.stringify on streaming deltas", () => {
      const deltaCount = 800;
      const chunk = "streaming assistant delta payload ";
      const benchmark = runInterleavedSyncBenchmark(
        6,
        () => {
          const partById = new Map<string, Part>();
          const partSnapshotKeyById = new Map<string, string>();
          let text = "";
          for (let i = 0; i < deltaCount; i += 1) {
            text += chunk;
            const part = makeTextPart("p-bench", text);
            partById.set(part.id, part);
            partSnapshotKeyById.set(part.id, openCodeSnapshotKey(part));
          }
          return partSnapshotKeyById.get("p-bench")?.length ?? 0;
        },
        () => {
          const partById = new Map<string, Part>();
          const partSnapshotKeyById = new Map<string, string>();
          let text = "";
          for (let i = 0; i < deltaCount; i += 1) {
            text += chunk;
            const part = makeTextPart("p-bench", text);
            partById.set(part.id, part);
            partSnapshotKeyById.delete(part.id);
          }
          return (
            resolveOpenCodePartSnapshotKey({ partById, partSnapshotKeyById }, "p-bench")?.length ??
            0
          );
        },
      );
      expect(benchmark.afterMs).toBeLessThan(benchmark.beforeMs);
    });
  });

  describe("AcpSessionRuntime streaming normalizer and bounded ring buffer", () => {
    it("preserves exact byte-for-byte output parity across multi-chunk frames, blank lines, and malformed JSON", async () => {
      const encoder = new TextEncoder();
      const raw = [
        '{"jsonrpc":"2.0","method":"session/update","params":{"n":1}}',
        "",
        "not-valid-json-fragment",
        '{"jsonrpc":"2.0","method":"session/update","params":{"text":"multi-chunk-unicode-🚀"}}',
        '{"jsonrpc":"2.0","method":"tail","params":{"ok":true}}',
      ].join("\n");
      const bytes = encoder.encode(raw);
      const chunks: Array<Uint8Array> = [];
      for (let offset = 0; offset < bytes.length; offset += 7) {
        chunks.push(bytes.subarray(offset, offset + 7));
      }
      const legacyOut = await readStreamText(
        legacyNormalizeAcpIncomingJsonMessages(streamFromChunks(chunks), addNormalizedFlag),
      );
      const optimizedOut = await readStreamText(
        normalizeAcpIncomingJsonMessages(streamFromChunks(chunks), addNormalizedFlag),
      );
      expect(optimizedOut).toBe(legacyOut);
    });

    it("AcpBoundedRingBuffer matches concat/slice FIFO eviction and drain semantics", () => {
      const capacity = 16;
      const ring = new AcpBoundedRingBuffer<number>(capacity);
      let legacy: Array<number> = [];

      for (let i = 0; i < 50; i += 1) {
        const legacyIncreased = legacy.length < capacity;
        legacy = legacy.concat(i);
        if (legacy.length > capacity) {
          legacy = legacy.slice(legacy.length - capacity);
        }
        const ringIncreased = ring.push(i);
        expect(ringIncreased).toBe(legacyIncreased);
        expect(ring.length).toBe(legacy.length);
      }

      expect(ring.shift()).toBe(legacy.shift());
      expect(ring.length).toBe(legacy.length);
      expect(ring.drain()).toEqual(legacy);
      expect(ring.length).toBe(0);
      expect(ring.drain()).toEqual([]);
    });

    it("benchmark: chunk-indexed ACP line framing beats legacy split on large multi-chunk frames", async () => {
      const encoder = new TextEncoder();
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { data: "x".repeat(256 * 1024) },
      });
      const bytes = encoder.encode(`${payload}\n`);
      const chunks: Array<Uint8Array> = [];
      for (let offset = 0; offset < bytes.length; offset += 256) {
        chunks.push(bytes.subarray(offset, offset + 256));
      }
      // Warm up
      await readStreamText(
        legacyNormalizeAcpIncomingJsonMessages(streamFromChunks(chunks), identityMessage),
      );
      await readStreamText(
        normalizeAcpIncomingJsonMessages(streamFromChunks(chunks), identityMessage),
      );

      let beforeMs = 0;
      let afterMs = 0;
      for (let round = 0; round < 4; round += 1) {
        const t0 = performance.now();
        await readStreamText(
          legacyNormalizeAcpIncomingJsonMessages(streamFromChunks(chunks), identityMessage),
        );
        beforeMs += performance.now() - t0;

        const t1 = performance.now();
        await readStreamText(
          normalizeAcpIncomingJsonMessages(streamFromChunks(chunks), identityMessage),
        );
        afterMs += performance.now() - t1;
      }
      expect(afterMs).toBeLessThan(beforeMs);
    });

    it("benchmark: AcpBoundedRingBuffer eliminates O(N^2) concat/slice copying", () => {
      const capacity = 2_048;
      const totalEvents = 4_096;
      const benchmark = runInterleavedSyncBenchmark(
        6,
        () => {
          let events: Array<number> = [];
          for (let i = 0; i < totalEvents; i += 1) {
            const next = events.concat(i);
            events = next.length > capacity ? next.slice(next.length - capacity) : next;
          }
          return events.length;
        },
        () => {
          const ring = new AcpBoundedRingBuffer<number>(capacity);
          for (let i = 0; i < totalEvents; i += 1) {
            ring.push(i);
          }
          return ring.drain().length;
        },
      );
      expect(benchmark.afterMs).toBeLessThan(benchmark.beforeMs);
    });
  });

  describe("DevinAdapter turn-owner pruning and bounded wedge recovery map", () => {
    it("prunes stale root tool-call owners while preserving active turns, tracked states, and child ownership until cap", () => {
      const devinToolCallOwners = new Map<string, string | null>([
        ["tc-active-turn", null],
        ["tc-tracked-state", "agent-finished"],
        ["tc-live-child", "agent-running"],
        ["tc-stale-root", null],
        ["tc-stale-child-1", "agent-finished"],
        ["tc-stale-child-2", "agent-finished"],
      ]);
      const turnToolCallIds = new Map<string, TurnId>([
        ["tc-active-turn", TurnId.makeUnsafe("turn-current")],
      ]);
      const devinToolCallStateById = new Map([
        [
          "tc-tracked-state",
          {
            toolCallId: "tc-tracked-state",
            title: "Tracked",
            status: "inProgress" as const,
            rawInput: {},
          },
        ],
      ]);
      const devinSubagents = new Map([
        ["agent-running", { status: "running" as const }],
        ["agent-finished", { status: "completed" as const }],
      ]);

      // Default cap retains completed child ownership (fail-closed Plan child invariant)
      // while pruning stale root entries.
      const removedRootOnly = pruneDevinToolCallOwners({
        devinToolCallOwners,
        turnToolCallIds,
        devinToolCallStateById,
        devinSubagents,
      });

      expect(removedRootOnly).toBe(1);
      expect(devinToolCallOwners.has("tc-stale-root")).toBe(false);
      expect(devinToolCallOwners.has("tc-stale-child-1")).toBe(true);
      expect(devinToolCallOwners.has("tc-stale-child-2")).toBe(true);

      // When child owner count exceeds maxChildOwners, oldest completed child owners are evicted
      // while tracked state and running children are always preserved.
      const removedOverCap = pruneDevinToolCallOwners({
        devinToolCallOwners,
        turnToolCallIds,
        devinToolCallStateById,
        devinSubagents,
        maxChildOwners: 3,
      });
      expect(removedOverCap).toBe(1);
      expect(Array.from(devinToolCallOwners.keys())).toEqual([
        "tc-active-turn",
        "tc-tracked-state",
        "tc-live-child",
        "tc-stale-child-2",
      ]);
    });

    it("bounds wedgeRecoveryAtByThread by pruning expired and oldest entries", () => {
      const wedgeRecoveryAtByThread = new Map<ThreadId, number[]>();
      const windowMs = 60_000;

      for (let i = 0; i < 20; i += 1) {
        recordDevinWedgeRecoveryTimestamp({
          wedgeRecoveryAtByThread,
          threadId: ThreadId.makeUnsafe(`thread-expired-${i}`),
          now: 1_000 + i,
          windowMs,
          maxTrackedThreads: 16,
        });
      }
      expect(wedgeRecoveryAtByThread.size).toBe(16);

      // Advance past windowMs: expired entries should be pruned when over cap.
      for (let i = 0; i < 5; i += 1) {
        recordDevinWedgeRecoveryTimestamp({
          wedgeRecoveryAtByThread,
          threadId: ThreadId.makeUnsafe(`thread-fresh-${i}`),
          now: 200_000 + i,
          windowMs,
          maxTrackedThreads: 16,
        });
      }
      expect(wedgeRecoveryAtByThread.size).toBeLessThanOrEqual(16);
      expect(wedgeRecoveryAtByThread.has(ThreadId.makeUnsafe("thread-fresh-4"))).toBe(true);
      expect(wedgeRecoveryAtByThread.has(ThreadId.makeUnsafe("thread-expired-0"))).toBe(false);
    });
  });

  describe("PiAdapter O(1) active-turn lookup", () => {
    it("matches turns.find / turns.at(-1) across empty, active-tail, mid-history, and missing turns", () => {
      const turns = Array.from({ length: 50 }, (_, index) => ({
        id: TurnId.makeUnsafe(`turn-${index}`),
        items: [] as Array<unknown>,
      }));

      expect(findPiStoredTurn([], undefined)).toBeUndefined();
      expect(findPiStoredTurn(turns, undefined)).toBe(turns[49]);
      expect(findPiStoredTurn(turns, TurnId.makeUnsafe("turn-49"))).toBe(turns[49]);
      expect(findPiStoredTurn(turns, TurnId.makeUnsafe("turn-12"))).toBe(turns[12]);
      expect(findPiStoredTurn(turns, TurnId.makeUnsafe("turn-missing"))).toBeUndefined();
    });

    it("benchmark: tail-first turn lookup eliminates O(T) scan on streaming deltas", () => {
      const turns = Array.from({ length: 250 }, (_, index) => ({
        id: TurnId.makeUnsafe(`turn-${index}`),
      }));
      const activeTurnId = turns[249]!.id;
      const deltas = 4_000;

      const benchmark = runInterleavedSyncBenchmark(
        6,
        () => {
          let hits = 0;
          for (let i = 0; i < deltas; i += 1) {
            if (turns.find((candidate) => candidate.id === activeTurnId)) {
              hits += 1;
            }
          }
          return hits;
        },
        () => {
          let hits = 0;
          for (let i = 0; i < deltas; i += 1) {
            if (findPiStoredTurn(turns, activeTurnId)) {
              hits += 1;
            }
          }
          return hits;
        },
      );
      expect(benchmark.afterMs).toBeLessThan(benchmark.beforeMs);
    });
  });

  describe("CodexAppServerManager timer cleanup and bounded sets", () => {
    it("clears the deadline timer immediately when settlement completes or rejects", async () => {
      vi.useFakeTimers();

      await withCodexPendingSettleDeadline(Promise.resolve("ok"), 2_000);
      expect(vi.getTimerCount()).toBe(0);

      await expect(
        withCodexPendingSettleDeadline(Promise.reject(new Error("boom")), 2_000),
      ).rejects.toThrow("boom");
      expect(vi.getTimerCount()).toBe(0);

      let resolvedByDeadline = false;
      const pending = withCodexPendingSettleDeadline(new Promise(() => undefined), 500).then(() => {
        resolvedByDeadline = true;
      });
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(500);
      await pending;
      expect(resolvedByDeadline).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("bounds Codex tracking sets with FIFO eviction", () => {
      const ids = new Set<string>();
      for (let i = 0; i < 300; i += 1) {
        addBoundedCodexSetEntry(ids, `server-${i}`, 256);
      }
      expect(ids.size).toBe(256);
      expect(ids.has("server-0")).toBe(false);
      expect(ids.has("server-43")).toBe(false);
      expect(ids.has("server-44")).toBe(true);
      expect(ids.has("server-299")).toBe(true);
    });
  });
});
