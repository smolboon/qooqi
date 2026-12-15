import { describe, expect, it } from "vitest";

import { CuaComputerBackend } from "./computer/CuaComputerBackend";
import { __terminalHistorySanitizeTesting } from "./terminal/Layers/Manager";
import {
  capHistoryByLimits,
  capHistoryBytes,
  capHistoryLines,
  TerminalHistoryBuffer,
  type HistoryLimits,
} from "./terminal/terminalHistory";
import { createTerminalModeReplayTracker } from "./terminal/terminalModeReplay";

const ESC = "\u001b";
const { sanitizeTerminalHistoryChunk, maxPendingControlSequenceLength } =
  __terminalHistorySanitizeTesting;

/** Legacy split/slice/join reference for capHistoryLines parity and benchmarking. */
function legacyCapHistoryLines(history: string, maxLines: number): string {
  if (history.length === 0) return history;
  const hasTrailingNewline = history.endsWith("\n");
  const lines = history.split("\n");
  if (hasTrailingNewline) {
    lines.pop();
  }
  if (lines.length <= maxLines) return history;
  const capped = lines.slice(lines.length - maxLines).join("\n");
  return hasTrailingNewline ? `${capped}\n` : capped;
}

/** Legacy shift()-based front eviction reference for TerminalHistoryBuffer benchmarking. */
class LegacyShiftHistoryBuffer {
  private chunks: Array<{ text: string; bytes: number }> = [];
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(chunk: string): void {
    if (chunk.length === 0) return;
    const bytes = Buffer.byteLength(chunk, "utf8");
    this.chunks.push({ text: chunk, bytes });
    this.totalBytes += bytes;
    while (this.chunks.length > 1) {
      const front = this.chunks[0];
      if (front === undefined) break;
      if (this.totalBytes - front.bytes < this.maxBytes) break;
      this.chunks.shift();
      this.totalBytes -= front.bytes;
    }
  }

  joinedLength(): number {
    return this.totalBytes;
  }
}

/** Legacy per-character concatenation sanitizer for parity and benchmarking. */
function legacySanitizeTerminalHistoryChunk(
  pendingControlSequence: string,
  data: string,
): {
  visibleText: string;
  pendingControlSequence: string;
} {
  const input = `${pendingControlSequence}${data}`;
  let visibleText = "";
  let index = 0;
  while (index < input.length) {
    const codePoint = input.charCodeAt(index);
    if (codePoint === 0x1b) {
      const next = input.charCodeAt(index + 1);
      if (Number.isNaN(next)) {
        return { visibleText, pendingControlSequence: input.slice(index) };
      }
      if (next === 0x5b) {
        let cursor = index + 2;
        while (cursor < input.length) {
          const finalCode = input.charCodeAt(cursor);
          if (finalCode >= 0x40 && finalCode <= 0x7e) {
            if (input[cursor] === "m") {
              visibleText += input.slice(index, cursor + 1);
            }
            index = cursor + 1;
            break;
          }
          cursor += 1;
        }
        if (cursor >= input.length) {
          return { visibleText, pendingControlSequence: input.slice(index) };
        }
        continue;
      }
    }
    visibleText += input[index] ?? "";
    index += 1;
  }
  return { visibleText, pendingControlSequence: "" };
}

function median(values: number[]): number {
  const sorted = [...values].toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function measureInterleaved(
  rounds: number,
  beforeFn: () => unknown,
  afterFn: () => unknown,
): { beforeMs: number; afterMs: number; speedup: number } {
  // Warmup
  beforeFn();
  afterFn();

  const beforeSamples: number[] = [];
  const afterSamples: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    const firstIsBefore = round % 2 === 0;
    if (firstIsBefore) {
      const t0 = performance.now();
      beforeFn();
      beforeSamples.push(performance.now() - t0);

      const t1 = performance.now();
      afterFn();
      afterSamples.push(performance.now() - t1);
    } else {
      const t1 = performance.now();
      afterFn();
      afterSamples.push(performance.now() - t1);

      const t0 = performance.now();
      beforeFn();
      beforeSamples.push(performance.now() - t0);
    }
  }
  const beforeMs = median(beforeSamples);
  const afterMs = median(afterSamples);
  return {
    beforeMs,
    afterMs,
    speedup: afterMs > 0 ? beforeMs / afterMs : Infinity,
  };
}

describe("Wave 10 Track 3: terminal & computer parity, leak bounds, and benchmarks", () => {
  describe("capHistoryLines & capHistoryBytes parity", () => {
    it("matches legacy split/join across edge cases", () => {
      const samples = [
        "",
        "\n",
        "\n\n",
        "\na\n",
        "\na\nb\n",
        "single-line",
        "single-line\n",
        "a\nb\nc",
        "a\nb\nc\n",
        "1\n2\n3\n4\n5\n6\n",
        "\n\n\n\n",
      ];
      for (const sample of samples) {
        for (const maxLines of [0, 1, 2, 3, 5, 10]) {
          expect(capHistoryLines(sample, maxLines)).toBe(legacyCapHistoryLines(sample, maxLines));
        }
      }
    });

    it("preserves UTF-8 and ANSI boundaries while using fast-path under limit", () => {
      const shortAscii = "hello terminal\n";
      expect(capHistoryBytes(shortAscii, 1024)).toBe(shortAscii);

      const multiByte = "🚀✨日本語".repeat(20);
      const exactBytes = Buffer.byteLength(multiByte, "utf8");
      expect(capHistoryBytes(multiByte, exactBytes)).toBe(multiByte);
      const trimmed = capHistoryBytes(multiByte, Math.floor(exactBytes / 2));
      expect(Buffer.byteLength(trimmed, "utf8")).toBeLessThanOrEqual(Math.floor(exactBytes / 2));
      expect(trimmed).not.toContain("\uFFFD");
    });

    it("keeps TerminalHistoryBuffer parity across 12,000 small appends and resets", () => {
      const limits: HistoryLimits = { maxLines: 500, maxBytes: 32_768 };
      const buffer = new TerminalHistoryBuffer(limits);
      const chunks: string[] = [];
      for (let i = 0; i < 12_000; i += 1) {
        const chunk = `${ESC}[32mchunk-${i}${ESC}[0m payload\n`;
        chunks.push(chunk);
        buffer.append(chunk);
      }
      const expected = capHistoryByLimits(chunks.join(""), limits);
      expect(buffer.toString()).toBe(expected);
      expect(buffer.toString()).toBe(expected);

      buffer.reset();
      expect(buffer.isEmpty).toBe(true);
      expect(buffer.toString()).toBe("");
    });
  });

  describe("sanitizeTerminalHistoryChunk & modeReplay parity", () => {
    it("matches legacy char-by-char sanitizer on plain, ANSI, OSC, C1, and split inputs", () => {
      const plain = "ordinary terminal log line 12345\n".repeat(100);
      expect(sanitizeTerminalHistoryChunk("", plain)).toEqual({
        visibleText: plain,
        pendingControlSequence: "",
        titleSignals: [],
        hookEvents: [],
      });

      const mixed =
        `${ESC}[2K${ESC}[1G${ESC}[31mERROR${ESC}[0m: build failed\n` +
        `${ESC}[H${ESC}[32mok${ESC}[0m plain text`;
      const actual = sanitizeTerminalHistoryChunk("", mixed);
      const legacy = legacySanitizeTerminalHistoryChunk("", mixed);
      expect(actual.visibleText).toBe(legacy.visibleText);
      expect(actual.pendingControlSequence).toBe("");

      // Split sequence across two chunks
      const part1 = sanitizeTerminalHistoryChunk("", `hello ${ESC}[38;5;`);
      expect(part1.visibleText).toBe("hello ");
      expect(part1.pendingControlSequence).toBe(`${ESC}[38;5;`);
      const part2 = sanitizeTerminalHistoryChunk(part1.pendingControlSequence, `196mred${ESC}[0m`);
      expect(part2.visibleText).toBe(`${ESC}[38;5;196mred${ESC}[0m`);
      expect(part2.pendingControlSequence).toBe("");

      // Oversized unclosed OSC is abandoned with ST
      const runaway = sanitizeTerminalHistoryChunk(
        "",
        `${ESC}]0;${"a".repeat(maxPendingControlSequenceLength + 10)}`,
      );
      expect(runaway.pendingControlSequence).toBe("");
      expect(runaway.visibleText.endsWith(`${ESC}\\`)).toBe(true);
    });

    it("tracks kitty keyboard mode across plain fast-path and split CSI chunks", () => {
      const tracker = createTerminalModeReplayTracker(80, 24);
      try {
        tracker.feed("plain text without escape sequences\n".repeat(50));
        expect(tracker.buildPreamble()).toBe("");

        tracker.feed(`${ESC}[32mcolored output${ESC}[0m`);
        expect(tracker.buildPreamble()).toBe("");

        tracker.feed(`${ESC}[>`);
        tracker.feed("5u");
        expect(tracker.buildPreamble()).toBe(`${ESC}[=5;1u`);

        tracker.feed("more plain output\n".repeat(20));
        expect(tracker.buildPreamble()).toBe(`${ESC}[=5;1u`);

        tracker.feed(`${ESC}[<u`);
        expect(tracker.buildPreamble()).toBe("");
      } finally {
        tracker.dispose();
      }
    });
  });

  describe("leak-bound regressions", () => {
    it("bounds CuaComputerBackend previewTasks and clears retained caches on dispose", async () => {
      const backend = new CuaComputerBackend({
        endpoint: "/tmp/nonexistent-wave10-test.sock",
        request: async <T>() => ({ ok: true, desktopEpoch: 1, result: {} }) as T,
      });

      const internal = backend as unknown as {
        trackPreviewTask: (task: { threadId: string; turnId?: string }) => void;
        rememberObservedGeometry: (
          windowId: string,
          bounds: { x: number; y: number; width: number; height: number },
        ) => void;
        previewTasks: Map<string, unknown>;
        observedGeometry: Map<string, unknown>;
        recentTrees: Map<string, unknown>;
      };

      for (let i = 0; i < 400; i += 1) {
        internal.trackPreviewTask({ threadId: `thread-${i}`, turnId: `turn-${i}` });
        internal.rememberObservedGeometry(`win-${i}`, { x: 0, y: 0, width: 100, height: 100 });
      }
      expect(internal.previewTasks.size).toBeLessThanOrEqual(256);
      expect(internal.observedGeometry.size).toBeLessThanOrEqual(256);

      internal.recentTrees.set("win-1", { at: Date.now(), root: { role: "window" } });
      await backend.dispose();
      expect(internal.previewTasks.size).toBe(0);
      expect(internal.observedGeometry.size).toBe(0);
      expect(internal.recentTrees.size).toBe(0);
    });
  });

  describe("interleaved before/after microbenchmarks", () => {
    it("accelerates TerminalHistoryBuffer streaming eviction (O(1) head cursor vs shift)", () => {
      const chunk = "a".repeat(64);
      const count = 20_000;
      const maxBytes = 256 * 1024;

      const result = measureInterleaved(
        5,
        () => {
          const legacy = new LegacyShiftHistoryBuffer(maxBytes);
          for (let i = 0; i < count; i += 1) legacy.append(chunk);
          return legacy.joinedLength();
        },
        () => {
          const optimized = new TerminalHistoryBuffer({ maxLines: 5_000, maxBytes });
          for (let i = 0; i < count; i += 1) optimized.append(chunk);
          return optimized.isEmpty;
        },
      );

      console.info(
        `[perf-wave10] TerminalHistoryBuffer.append (20k x 64B @ 256KB): before=${result.beforeMs.toFixed(2)}ms after=${result.afterMs.toFixed(2)}ms speedup=${result.speedup.toFixed(2)}x`,
      );
      expect(result.afterMs).toBeLessThan(result.beforeMs);
    });

    it("accelerates capHistoryLines (backward lastIndexOf vs split/join)", () => {
      const history = Array.from({ length: 15_000 }, (_, i) => `log-line-${i} payload text`).join(
        "\n",
      );

      const result = measureInterleaved(
        7,
        () => legacyCapHistoryLines(history, 5_000),
        () => capHistoryLines(history, 5_000),
      );

      console.info(
        `[perf-wave10] capHistoryLines (15k -> 5k lines): before=${result.beforeMs.toFixed(2)}ms after=${result.afterMs.toFixed(2)}ms speedup=${result.speedup.toFixed(2)}x`,
      );
      expect(capHistoryLines(history, 5_000)).toBe(legacyCapHistoryLines(history, 5_000));
      expect(result.afterMs).toBeLessThan(result.beforeMs);
    });

    it("accelerates sanitizeTerminalHistoryChunk (run-sliced vs per-char concat)", () => {
      const batch = `${ESC}[2K${ESC}[32minfo${ESC}[0m: ${"x".repeat(120)}\n`.repeat(900);

      const result = measureInterleaved(
        7,
        () => legacySanitizeTerminalHistoryChunk("", batch),
        () => sanitizeTerminalHistoryChunk("", batch),
      );

      console.info(
        `[perf-wave10] sanitizeTerminalHistoryChunk (~128KB ANSI batch): before=${result.beforeMs.toFixed(2)}ms after=${result.afterMs.toFixed(2)}ms speedup=${result.speedup.toFixed(2)}x`,
      );
      expect(sanitizeTerminalHistoryChunk("", batch).visibleText).toBe(
        legacySanitizeTerminalHistoryChunk("", batch).visibleText,
      );
      expect(result.afterMs).toBeLessThan(result.beforeMs);
    });
  });
});
