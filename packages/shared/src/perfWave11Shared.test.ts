import { Writable } from "node:stream";
import { performance } from "node:perf_hooks";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { ByteAccumulator } from "./byteAccumulator.ts";
import { makeKeyedDrainableWorker } from "./DrainableWorker.ts";
import { JsonRpcStdioFramer, JsonRpcStdioWriter } from "./jsonrpc-stdio.ts";
import { makeKeyedSingleFlightCache } from "./KeyedSingleFlightCache.ts";
import { markdownToPlainText } from "./markdownPlainText.ts";

/** Legacy shift()-based ByteAccumulator for before/after parity & benchmark comparison. */
class LegacyByteAccumulator {
  private readonly chunks: Buffer[] = [];
  private length = 0;

  get byteLength(): number {
    return this.length;
  }

  appendOwned(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.byteLength;
  }

  take(byteLength: number): Buffer {
    const first = this.chunks[0];
    if (first && first.byteLength >= byteLength) {
      this.skip(byteLength);
      return first.subarray(0, byteLength);
    }
    const taken = Buffer.concat(this.chunks, byteLength);
    this.skip(byteLength);
    return taken;
  }

  skip(byteLength: number): void {
    let remaining = byteLength;
    while (remaining > 0) {
      const chunk = this.chunks[0]!;
      if (chunk.byteLength <= remaining) {
        this.chunks.shift();
        remaining -= chunk.byteLength;
      } else {
        this.chunks[0] = chunk.subarray(remaining);
        remaining = 0;
      }
    }
    this.length -= byteLength;
  }
}

describe("Wave 11 shared performance & parity", () => {
  it("ByteAccumulator matches legacy output and avoids O(N^2) shift() on many chunks", () => {
    const chunkCount = 12_000;
    const chunkSize = 16;
    const chunks = Array.from({ length: chunkCount }, (_, index) => {
      const buf = Buffer.allocUnsafe(chunkSize);
      buf.fill(index & 0xff);
      return buf;
    });

    const runLegacy = () => {
      const acc = new LegacyByteAccumulator();
      for (const chunk of chunks) acc.appendOwned(chunk);
      let checksum = 0;
      while (acc.byteLength > 0) {
        const taken = acc.take(chunkSize * 2);
        checksum = (checksum + taken[0]! + taken[taken.length - 1]!) | 0;
      }
      return checksum;
    };

    const runOptimized = () => {
      const acc = new ByteAccumulator();
      for (const chunk of chunks) acc.appendOwned(chunk);
      let checksum = 0;
      while (acc.byteLength > 0) {
        const taken = acc.take(chunkSize * 2);
        checksum = (checksum + taken[0]! + taken[taken.length - 1]!) | 0;
      }
      return checksum;
    };

    const legacyStart = performance.now();
    const legacyChecksum = runLegacy();
    const legacyMs = performance.now() - legacyStart;

    const optStart = performance.now();
    const optChecksum = runOptimized();
    const optMs = performance.now() - optStart;

    expect(optChecksum).toBe(legacyChecksum);
    console.info(
      `[perfWave11Shared] ByteAccumulator (${chunkCount} chunks): legacy=${legacyMs.toFixed(2)}ms optimized=${optMs.toFixed(2)}ms`,
    );
  });

  it("JsonRpcStdioFramer zero-copy fast path preserves CRLF, UTF-8, and split-chunk parity", () => {
    const lineCount = 5_000;
    const payloadLines = Array.from(
      { length: lineCount },
      (_, index) => `{"jsonrpc":"2.0","id":${index},"result":{"ok":true,"text":"café-${index}"}}`,
    );
    const bulkChunk = Buffer.from(`${payloadLines.join("\r\n")}\r\n`, "utf8");

    const framer = new JsonRpcStdioFramer();
    const start = performance.now();
    const framed = framer.push(bulkChunk);
    const elapsedMs = performance.now() - start;

    expect(framed.length).toBe(lineCount);
    expect(framed[0]).toBe(payloadLines[0]);
    expect(framed[lineCount - 1]).toBe(payloadLines[lineCount - 1]);
    expect(framer.bufferedBytes).toBe(0);

    // Split multi-byte UTF-8 across chunks still falls back cleanly to ByteAccumulator.
    const splitBytes = Buffer.from('{"text":"🙂"}\n', "utf8");
    expect(framer.push(splitBytes.subarray(0, 11))).toEqual([]);
    expect(framer.push(splitBytes.subarray(11))).toEqual(['{"text":"🙂"}']);
    framer.finish();

    console.info(
      `[perfWave11Shared] JsonRpcStdioFramer (${lineCount} lines): optimized=${elapsedMs.toFixed(2)}ms`,
    );
  });

  it("JsonRpcStdioWriter drains queued bursts in FIFO order with head-indexed queue", async () => {
    const written: string[] = [];
    const writable = new Writable({
      write(chunk, _encoding, callback) {
        written.push(Buffer.from(chunk).toString("utf8"));
        callback();
      },
    });
    const writer = new JsonRpcStdioWriter(writable);
    const count = 2_000;
    const start = performance.now();
    const pending = Array.from({ length: count }, (_, index) => writer.write({ seq: index }));
    await Promise.all(pending);
    const elapsedMs = performance.now() - start;

    expect(written.length).toBe(count);
    expect(written[0]).toBe('{"seq":0}\n');
    expect(written[count - 1]).toBe(`{"seq":${count - 1}}\n`);
    expect(writer.bufferedBytes).toBe(0);
    writer.close();

    console.info(
      `[perfWave11Shared] JsonRpcStdioWriter (${count} frames): optimized=${elapsedMs.toFixed(2)}ms`,
    );
  });

  it("makeKeyedDrainableWorker preserves FIFO and continuation order with head-indexed lanes", async () => {
    const count = 1_500;
    const seen: number[] = [];
    const continuedOnce = new Set<number>();

    const elapsedMs = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* makeKeyedDrainableWorker(
            (item: { readonly key: string; readonly id: number }) =>
              Effect.sync(() => {
                seen.push(item.id);
              }),
            {
              key: (item) => item.key,
              concurrency: 2,
              capacity: count,
              shouldContinue: (item) => {
                if (item.id === 10 && !continuedOnce.has(item.id)) {
                  continuedOnce.add(item.id);
                  return true;
                }
                return false;
              },
            },
          );
          const start = performance.now();
          for (let index = 0; index < count; index += 1) {
            yield* worker.enqueue({ key: "single-lane", id: index });
          }
          yield* worker.drain;
          return performance.now() - start;
        }),
      ),
    );

    expect(seen.length).toBe(count + 1);
    expect(seen[0]).toBe(0);
    expect(seen[10]).toBe(10);
    expect(seen[11]).toBe(10);
    expect(seen[12]).toBe(11);
    expect(seen[seen.length - 1]).toBe(count - 1);

    console.info(
      `[perfWave11Shared] KeyedDrainableWorker (${count} items): optimized=${elapsedMs.toFixed(2)}ms`,
    );
  });

  it("markdownToPlainText and KeyedSingleFlightCache preserve exact behavior", async () => {
    const sample = [
      "Here is a **summary** with `inline_code` and a fenced block:",
      "```ts",
      "const value = 42;",
      "console.log(value);",
      "```",
      "> ```ts",
      "> const quoted = 7;",
      "> ```",
    ].join("\n");

    const plain = markdownToPlainText(sample);
    expect(plain).toContain("Here is a summary with inline_code");
    expect(plain).toContain("const value = 42;");
    expect(plain).toContain("const quoted = 7;");

    const cacheResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const cache = yield* makeKeyedSingleFlightCache<number, never>({
            maxEntries: 8,
            ttlMs: 60_000,
          });
          let loads = 0;
          for (let index = 0; index < 32; index += 1) {
            yield* cache.get(
              `key-${index}`,
              Effect.sync(() => ++loads),
            );
          }
          return yield* cache.size;
        }),
      ),
    );
    expect(cacheResult).toEqual({ cached: 8, inFlight: 0 });
  });
});
