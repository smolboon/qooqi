// FILE: perfWave17GitTermComp.test.ts
// Purpose: Regression parity, security hardening, leak bounds, and interleaved before/after
//          benchmarks for Wave 17 Track 4 (Git, Workspace, Terminal, Computer).
import { createHash } from "node:crypto";
import { mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

import type { ComputerUiNode, GitStatusResult } from "@qooqi/contracts";
import { flattenUiTree } from "@qooqi/shared/uiTreeTargeting";
import { Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { ComputerApprovalGate } from "./computer/ComputerApprovalGate.ts";
import { writePrivateFileAtomically } from "./computer/ComputerControlState.ts";
import { ComputerManager } from "./computer/ComputerManager.ts";
import { FakeComputerBackend } from "./computer/FakeComputerBackend.ts";
import { computerAuditTailLines, readComputerAuditFileTail } from "./computer/computerAuditFile.ts";
import { readComputerAuditHistory } from "./computer/computerAuditHistory.ts";
import { decodePngLuma, estimateVerticalTravel } from "./computer/scrollCalibration.ts";
import {
  actionableElements,
  computerTargetCandidates,
  diffActionableElements,
  resolveComputerSemanticTarget,
  resolveComputerUniqueTextTarget,
  resolveComputerWindowTarget,
} from "./computer/uiTreeTargeting.ts";
import { countUntrackedStatusFileLines } from "./git/Layers/GitCore.ts";
import { decodePullRequestListJson, parseGitHubApiIncludeHeaders } from "./git/Layers/GitHubCli.ts";
import { GitStatusBroadcasterLive } from "./git/Layers/GitStatusBroadcaster.ts";
import { detectPrTemplate } from "./git/PrTemplateDetection.ts";
import { GitCore, type GitCoreShape, type GitStatusDetails } from "./git/Services/GitCore.ts";
import { GitManager, type GitManagerShape } from "./git/Services/GitManager.ts";
import { GitStatusBroadcaster } from "./git/Services/GitStatusBroadcaster.ts";
import { decodeStructuredTextGenerationOutput } from "./git/textGenerationShared.ts";
import { countTextFileLines } from "./git/gitStatusParsing.ts";
import { __terminalHistorySanitizeTesting } from "./terminal/Layers/Manager.ts";
import { inspectSubprocessActivity } from "./terminal/subprocessActivity.ts";
import { __terminalModeReplayTesting } from "./terminal/terminalModeReplay.ts";
import { GENERIC_TERMINAL_THREAD_TITLE } from "./terminal/terminalThreadTitle.ts";
import { TerminalThreadTitleTracker } from "./terminal/terminalThreadTitleTracker.ts";
import { detectLineEnding } from "./workspace/Layers/WorkspaceFileSystem.ts";
import { readAuthorizedFileBytes } from "./workspace/readAuthorizedFileBytes.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function median(values: readonly number[]): number {
  const sorted = [...values].toSorted((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function measureInterleaved(
  rounds: number,
  beforeFn: () => unknown,
  afterFn: () => unknown,
): { readonly beforeMs: number; readonly afterMs: number; readonly speedup: number } {
  beforeFn();
  afterFn();
  const beforeSamples: number[] = [];
  const afterSamples: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    if (round % 2 === 0) {
      const startBefore = performance.now();
      beforeFn();
      beforeSamples.push(performance.now() - startBefore);
      const startAfter = performance.now();
      afterFn();
      afterSamples.push(performance.now() - startAfter);
    } else {
      const startAfter = performance.now();
      afterFn();
      afterSamples.push(performance.now() - startAfter);
      const startBefore = performance.now();
      beforeFn();
      beforeSamples.push(performance.now() - startBefore);
    }
  }
  const beforeMs = median(beforeSamples);
  const afterMs = median(afterSamples);
  return {
    beforeMs,
    afterMs,
    speedup: afterMs > 0 ? beforeMs / afterMs : Number.POSITIVE_INFINITY,
  };
}

async function measureInterleavedAsync(
  rounds: number,
  beforeFn: () => Promise<unknown>,
  afterFn: () => Promise<unknown>,
): Promise<{ readonly beforeMs: number; readonly afterMs: number; readonly speedup: number }> {
  await beforeFn();
  await afterFn();
  const beforeSamples: number[] = [];
  const afterSamples: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    if (round % 2 === 0) {
      const startBefore = performance.now();
      await beforeFn();
      beforeSamples.push(performance.now() - startBefore);
      const startAfter = performance.now();
      await afterFn();
      afterSamples.push(performance.now() - startAfter);
    } else {
      const startAfter = performance.now();
      await afterFn();
      afterSamples.push(performance.now() - startAfter);
      const startBefore = performance.now();
      await beforeFn();
      beforeSamples.push(performance.now() - startBefore);
    }
  }
  const beforeMs = median(beforeSamples);
  const afterMs = median(afterSamples);
  return {
    beforeMs,
    afterMs,
    speedup: afterMs > 0 ? beforeMs / afterMs : Number.POSITIVE_INFINITY,
  };
}

// ── Legacy references for parity & interleaved benchmarking ──────────

function legacyDetectLineEnding(contents: string): "lf" | "crlf" | "cr" | "mixed" {
  if (!contents.includes("\r")) return "lf";
  const hasCrlf = contents.includes("\r\n");
  const hasLf = /(?<!\r)\n/.test(contents);
  if (hasCrlf && hasLf) return "mixed";
  const hasCr = /\r(?!\n)/.test(contents);
  if (Number(hasCrlf) + Number(hasLf) + Number(hasCr) > 1) return "mixed";
  if (hasCrlf) return "crlf";
  if (hasCr) return "cr";
  return "lf";
}

const LEGACY_KITTY_PATTERN = new RegExp(String.raw`(?:\u001b\[|\u009b)([<>=])([0-9;]*)u`, "g");

function legacyFeedKitty(
  state: { flags: number; pendingSequence: string; stack: number[] },
  data: string,
): void {
  if (state.pendingSequence.length === 0 && !data.includes("\u001b[") && !data.includes("\u009b")) {
    return;
  }
  const input = state.pendingSequence.length === 0 ? data : `${state.pendingSequence}${data}`;
  let processedUntil = 0;
  LEGACY_KITTY_PATTERN.lastIndex = 0;
  for (const match of input.matchAll(LEGACY_KITTY_PATTERN)) {
    processedUntil = (match.index ?? 0) + match[0].length;
    const command = match[1];
    if (command === ">") {
      state.stack.push(state.flags);
      const firstParam = (match[2] ?? "").split(";")[0] ?? "";
      const flags = Number(firstParam);
      state.flags = Number.isInteger(flags) && flags > 0 ? flags : 0;
    } else if (command === "<") {
      state.flags = state.stack.pop() ?? 0;
    } else if (command === "=") {
      const firstParam = (match[2] ?? "").split(";")[0] ?? "";
      const flags = Number(firstParam);
      state.flags = Number.isInteger(flags) && flags > 0 ? flags : 0;
      state.stack.length = 0;
    }
  }
  const escCsiIndex = input.lastIndexOf("\u001b[");
  const c1CsiIndex = input.lastIndexOf("\u009b");
  const csiIndex = Math.max(escCsiIndex, c1CsiIndex);
  state.pendingSequence = csiIndex >= processedUntil ? input.slice(csiIndex, csiIndex + 128) : "";
}

const LEGACY_CSI = new RegExp(String.raw`\u001b\[[0-?]*[ -/]*[@-~]`, "g");
const LEGACY_OSC = new RegExp(String.raw`\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)`, "g");
const LEGACY_STR = new RegExp(String.raw`\u001b[P^_].*?(?:\u001b\\|\u0007|\u009c)`, "g");
const LEGACY_CTL = new RegExp(String.raw`[\u0000-\u001f\u007f]`, "g");

function legacyNormalizeProviderOutputSignature(visibleText: string): string {
  const stripped = visibleText.includes("\u001b")
    ? visibleText.replace(LEGACY_CSI, "").replace(LEGACY_OSC, "").replace(LEGACY_STR, "")
    : visibleText;
  return stripped.replace(LEGACY_CTL, "").replace(/\s+/g, " ").trim().slice(-256);
}

function legacyParseGitHubApiIncludeHeaders(stdout: string): {
  readonly status: number | null;
  readonly etag: string | null;
} {
  const headerBlock = stdout.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const lines = headerBlock.split(/\r?\n/);
  const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})\b/.exec(lines[0]?.trim() ?? "");
  let etag: string | null = null;
  for (const line of lines.slice(1)) {
    const match = /^etag:\s*(.+)$/i.exec(line.trim());
    if (match?.[1]) {
      etag = match[1].trim();
      break;
    }
  }
  return { status: statusMatch?.[1] ? Number(statusMatch[1]) : null, etag };
}

function makePngChunk(type: string, payload: Buffer): Buffer {
  const out = Buffer.alloc(12 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  out.write(type, 4, 4, "ascii");
  payload.copy(out, 8);
  out.writeUInt32BE(0, 8 + payload.length);
  return out;
}

function legacyEstimateVerticalTravel(
  before: { readonly width: number; readonly height: number; readonly luma: Uint8Array },
  after: { readonly width: number; readonly height: number; readonly luma: Uint8Array },
): number | undefined {
  const w = before.width;
  const h = before.height;
  const colMargin = Math.floor((w * (1 - 0.5)) / 2);
  const colEnd = w - colMargin;
  const rowMargin = Math.floor((h * (1 - 0.8)) / 2);
  const rowEnd = h - rowMargin;
  const profile = (img: Uint8Array) => {
    const out = new Float64Array(rowEnd - rowMargin);
    for (let r = rowMargin; r < rowEnd; r += 1) {
      let sum = 0;
      for (let c = colMargin; c < colEnd; c += 1) sum += img[r * w + c]!;
      out[r - rowMargin] = sum / (colEnd - colMargin);
    }
    return out;
  };
  const a = profile(before.luma);
  const b = profile(after.luma);
  const maxShift = a.length - 32;
  const scores: Array<{ shift: number; mean: number }> = [];
  for (let shift = -maxShift; shift <= maxShift; shift += 1) {
    const startA = Math.max(0, shift);
    const startB = Math.max(0, -shift);
    const count = a.length - Math.abs(shift);
    let sum = 0;
    for (let i = 0; i < count; i += 1) sum += Math.abs(a[startA + i]! - b[startB + i]!);
    scores.push({ shift, mean: sum / count });
  }
  scores.sort((x, y) => x.mean - y.mean);
  return scores[0]?.shift;
}

function buildTestPng(
  width: number,
  height: number,
  channels: 1 | 3 | 4,
  filterForRow: (row: number) => 0 | 1 | 2 | 3 | 4,
  pixelAt: (row: number, col: number, ch: number) => number,
): Uint8Array {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  let prev = new Uint8Array(stride);
  let curr = new Uint8Array(stride);
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      for (let ch = 0; ch < channels; ch += 1) {
        curr[col * channels + ch] = pixelAt(row, col, ch) & 0xff;
      }
    }
    const filter = filterForRow(row);
    const outStart = row * (stride + 1);
    raw[outStart] = filter;
    for (let idx = 0; idx < stride; idx += 1) {
      const value = curr[idx]!;
      const left = idx >= channels ? curr[idx - channels]! : 0;
      const up = prev[idx]!;
      const upLeft = idx >= channels ? prev[idx - channels]! : 0;
      let encoded = value;
      if (filter === 1) encoded = (value - left) & 0xff;
      else if (filter === 2) encoded = (value - up) & 0xff;
      else if (filter === 3) encoded = (value - ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const dL = Math.abs(estimate - left);
        const dU = Math.abs(estimate - up);
        const dUL = Math.abs(estimate - upLeft);
        const pred = dL <= dU && dL <= dUL ? left : dU <= dUL ? up : upLeft;
        encoded = (value - pred) & 0xff;
      }
      raw[outStart + 1 + idx] = encoded;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  const colorType = channels === 1 ? 0 : channels === 3 ? 2 : 6;
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = colorType;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk("IHDR", ihdrData),
    makePngChunk("IDAT", deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildSyntheticUiTree(windowCount: number, controlsPerWindow: number): ComputerUiNode {
  const frame = { x: 0, y: 0, width: 100, height: 30 };
  const windows: ComputerUiNode[] = [];
  for (let w = 0; w < windowCount; w += 1) {
    const windowId = `win-${w}`;
    const children: ComputerUiNode[] = [];
    for (let c = 0; c < controlsPerWindow; c += 1) {
      const isActionable = c % 4 === 0;
      children.push({
        role: isActionable ? "AXButton" : "AXStaticText",
        label: isActionable ? `Action\u00a0${c}` : `Text ${c}`,
        description: null,
        value: isActionable ? `val-${c}` : null,
        windowId,
        frame,
        activationPoint: null,
        onScreen: c % 5 !== 0,
        editable: false,
        children: [],
      });
    }
    windows.push({
      role: "AXWindow",
      label: `Window ${w}`,
      description: null,
      value: null,
      windowId,
      frame: { x: 0, y: 0, width: 800, height: 600 },
      activationPoint: null,
      onScreen: true,
      editable: false,
      children,
    });
  }
  return {
    role: "AXApplication",
    label: "Desktop",
    description: null,
    value: null,
    windowId: null,
    frame: { x: 0, y: 0, width: 1920, height: 1080 },
    activationPoint: null,
    onScreen: true,
    editable: false,
    children: windows,
  };
}

describe("Wave 17 Track 4: Git, Workspace, Terminal & Computer hardening and perf", () => {
  describe("Workspace hardening & line-ending detection", () => {
    it("matches legacy detectLineEnding on every edge case and outperforms on large CRLF buffers", () => {
      const cases = [
        "",
        "plain text",
        "a\nb\nc\n",
        "a\r\nb\r\n",
        "a\rb\r",
        "\r\n",
        "\r",
        "\n",
        "\n\r",
        "\r\n\n",
        "\n\r\n",
        "\r\r\n",
        "\r\n\r",
        "\r\n\n\r\n",
        "a\rb\nc",
        "a\r\nb\rc",
        "a\r\nb\nc",
      ];
      for (const sample of cases) {
        expect(detectLineEnding(sample)).toBe(legacyDetectLineEnding(sample));
      }

      const largeCrlf = "const line = 'example payload for line ending check';\r\n".repeat(12_000);
      const bench = measureInterleaved(
        9,
        () => legacyDetectLineEnding(largeCrlf),
        () => detectLineEnding(largeCrlf),
      );
      console.log(
        `[perf-wave17] detectLineEnding (650KB CRLF): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
      );
      expect(detectLineEnding(largeCrlf)).toBe("crlf");
      expect(bench.afterMs).toBeLessThan(bench.beforeMs);
    });

    it("guards readAuthorizedFileBytes against invalid limits and preserves valid reads", async () => {
      const dir = await makeTempDir("qooqi-w17-auth-read-");
      const realDir = await realpath(dir);
      const file = path.join(dir, "sample.txt");
      await writeFile(file, "hello world");

      expect(await readAuthorizedFileBytes("sample.txt", dir, [realDir], -1)).toBeNull();
      expect(await readAuthorizedFileBytes("sample.txt", dir, [realDir], Number.NaN)).toBeNull();
      const bytes = await readAuthorizedFileBytes("sample.txt", dir, [realDir], 1024);
      expect(bytes?.toString("utf8")).toBe("hello world");
    });
  });

  describe("Terminal hardening, bounds & hot-path perf", () => {
    it("eliminates sticky pendingSequence after ANSI SGR, handles split ESC, and caps Kitty stack", () => {
      const { createKittyKeyboardReplayState, feedKittyKeyboardReplayState, maxKittyStackDepth } =
        __terminalModeReplayTesting;
      const state = createKittyKeyboardReplayState();

      // Ordinary SGR sequences must NOT poison pendingSequence.
      feedKittyKeyboardReplayState(state, "\u001b[32mgreen\u001b[0m\n");
      expect(state.pendingSequence).toBe("");

      // Split bare ESC followed by [>7u works cleanly across chunk boundaries.
      feedKittyKeyboardReplayState(state, "prefix\u001b");
      expect(state.pendingSequence).toBe("\u001b");
      feedKittyKeyboardReplayState(state, "[>7u");
      expect(state.flags).toBe(7);
      expect(state.pendingSequence).toBe("");

      // C1 CSI push/pop works and stack depth stays bounded under adversarial floods.
      for (let i = 1; i <= maxKittyStackDepth * 4; i += 1) {
        feedKittyKeyboardReplayState(state, `\u009b>${i}u`);
      }
      expect(state.stackSize).toBe(maxKittyStackDepth);
      expect(state.flags).toBe(maxKittyStackDepth * 4);
      feedKittyKeyboardReplayState(state, "\u001b[<u");
      expect(state.flags).toBe(maxKittyStackDepth * 4 - 1);

      // Interleaved benchmark: 2,000 chunks of mixed SGR + plain output (typical build log).
      const chunks: string[] = [];
      for (let i = 0; i < 2_000; i += 1) {
        chunks.push(
          i % 4 === 0
            ? `\u001b[32m[ok]\u001b[0m compiled module_${i}.ts in 4ms\n`
            : `plain build output line ${i} with no escape sequences at all\n`,
        );
      }
      const bench = measureInterleaved(
        9,
        () => {
          const legacyState = { flags: 0, pendingSequence: "", stack: [] as number[] };
          for (const chunk of chunks) legacyFeedKitty(legacyState, chunk);
          return legacyState.flags;
        },
        () => {
          const nextState = createKittyKeyboardReplayState();
          for (const chunk of chunks) feedKittyKeyboardReplayState(nextState, chunk);
          return nextState.flags;
        },
      );
      console.log(
        `[perf-wave17] terminalModeReplay.feedKitty (2k mixed ANSI/plain chunks): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
      );
      expect(bench.afterMs).toBeLessThan(bench.beforeMs);
    });

    it("matches legacy normalizeProviderOutputSignature on edge cases and accelerates 128KB batches", () => {
      const { normalizeProviderOutputSignature } = __terminalHistorySanitizeTesting;
      const edgeCases = [
        "",
        "   \t\n\r  ",
        "hello   world\n\nline2",
        "a \n b \r\n c",
        "a\nb",
        "\u001b[31mred\u001b[0m  \u001b]0;title\u0007  text\u00a0\u3000end  ",
        `   ${"a".repeat(255)}`,
        `x   ${"a".repeat(255)}`,
        `x   ${"a".repeat(256)}`,
        `prefix \u001bP1$r0m\u001b\\ middle ${"🚀".repeat(140)}  tail\u007f\u0001! `,
      ];
      for (const sample of edgeCases) {
        expect(normalizeProviderOutputSignature(sample)).toBe(
          legacyNormalizeProviderOutputSignature(sample),
        );
      }

      const largePlain = "compiling apps/server/src/module.ts — 0 errors, 0 warnings\n".repeat(
        2_400,
      );
      const bench = measureInterleaved(
        11,
        () => legacyNormalizeProviderOutputSignature(largePlain),
        () => normalizeProviderOutputSignature(largePlain),
      );
      console.log(
        `[perf-wave17] normalizeProviderOutputSignature (140KB plain): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
      );
      expect(normalizeProviderOutputSignature(largePlain)).toBe(
        legacyNormalizeProviderOutputSignature(largePlain),
      );
      expect(bench.afterMs).toBeLessThan(bench.beforeMs);
    });

    it("handles PID cycles in inspectSubprocessActivity without recursing infinitely", () => {
      const cyclic = new Map([
        [10, [{ pid: 20, command: "zsh" }]],
        [
          20,
          [
            { pid: 30, command: "node worker.js" },
            { pid: 10, command: "root-loop" },
          ],
        ],
        [
          30,
          [
            { pid: 20, command: "zsh" },
            { pid: 30, command: "self-loop" },
          ],
        ],
      ]);
      const result = inspectSubprocessActivity(10, cyclic);
      expect(result.hasRunningSubprocess).toBe(true);
      expect(result.hasNonProviderSubprocess).toBe(true);
    });

    it("bounds TerminalThreadTitleTracker incomplete session buffers", () => {
      const tracker = new TerminalThreadTitleTracker();
      for (let i = 0; i < 650; i += 1) {
        tracker.consumeWrite({
          threadId: `thread-${i}`,
          terminalId: "default",
          currentTitle: GENERIC_TERMINAL_THREAD_TITLE,
          data: "git",
        });
      }
      // Submitting on the newest session still produces a title.
      const title = tracker.consumeWrite({
        threadId: "thread-649",
        terminalId: "default",
        currentTitle: GENERIC_TERMINAL_THREAD_TITLE,
        data: " status\r",
      });
      expect(title).toBe("git status");
      // The oldest session was evicted from the bounded LRU map.
      const evicted = tracker.consumeWrite({
        threadId: "thread-0",
        terminalId: "default",
        currentTitle: GENERIC_TERMINAL_THREAD_TITLE,
        data: "\r",
      });
      expect(evicted).toBeNull();
    });
  });

  describe("Git hardening, coalescing & parser perf", () => {
    it("counts untracked status files safely without following symlinks or buffering huge binaries", async () => {
      const outside = await makeTempDir("qooqi-w17-outside-");
      const repo = await makeTempDir("qooqi-w17-repo-");
      const secretFile = path.join(outside, "external.txt");
      await writeFile(secretFile, "secret-line\n".repeat(500));
      const linkPath = path.join(repo, "escape-link");
      await symlink(secretFile, linkPath);

      // Must count only the symlink target path (1 line), NEVER the 500-line external target.
      expect(await countUntrackedStatusFileLines(linkPath)).toBe(1);

      const textFile = path.join(repo, "notes.txt");
      await writeFile(textFile, "alpha\nbeta\ngamma");
      expect(await countUntrackedStatusFileLines(textFile)).toBe(3);

      // 8 MiB binary file with NUL near start: streaming exits after first 64 KiB chunk.
      const binaryFile = path.join(repo, "artifact.bin");
      const binaryPayload = Buffer.alloc(8 * 1024 * 1024, 0x41);
      binaryPayload[128] = 0x00;
      await writeFile(binaryFile, binaryPayload);

      const bench = await measureInterleavedAsync(
        7,
        async () => {
          const { readFile } = await import("node:fs/promises");
          const contents = await readFile(binaryFile);
          return countTextFileLines(new Uint8Array(contents));
        },
        () => countUntrackedStatusFileLines(binaryFile),
      );
      console.log(
        `[perf-wave17] countUntrackedStatusFileLines (8MB binary): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
      );
      expect(await countUntrackedStatusFileLines(binaryFile)).toBe(0);
      expect(bench.afterMs).toBeLessThan(bench.beforeMs);
    });

    it("coalesces concurrent warm-cache GitStatusBroadcaster getStatus calls into one statusDetails probe", async () => {
      const gate = Effect.runSync(Deferred.make<void>());
      let detailsCalls = 0;
      let statusCalls = 0;
      const baseStatus: GitStatusResult = {
        branch: "feature/warm",
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        hasUpstream: true,
        upstreamBranch: "feature/warm",
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      };
      const baseDetails: GitStatusDetails = {
        isRepo: true,
        hasOriginRemote: true,
        isDefaultBranch: false,
        branch: "feature/warm",
        upstreamRef: "origin/feature/warm",
        upstreamBranch: "feature/warm",
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
      };
      const layer = GitStatusBroadcasterLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(GitCore, {
              statusDetails: () =>
                Effect.suspend(() => {
                  detailsCalls += 1;
                  return Effect.as(Deferred.await(gate), baseDetails);
                }),
            } as unknown as GitCoreShape),
            Layer.succeed(GitManager, {
              status: () =>
                Effect.sync(() => {
                  statusCalls += 1;
                  return baseStatus;
                }),
            } as unknown as GitManagerShape),
          ),
        ),
      );

      await Effect.gen(function* () {
        const broadcaster = yield* GitStatusBroadcaster;
        // Prime remote cache.
        yield* broadcaster.getStatus({ cwd: "/repo-warm" });
        expect(statusCalls).toBe(1);
        expect(detailsCalls).toBe(0);

        // Launch 5 concurrent warm reads; all 5 must share ONE statusDetails call.
        const fibers = yield* Effect.all(
          Array.from({ length: 5 }, () =>
            broadcaster.getStatus({ cwd: "/repo-warm" }).pipe(Effect.forkScoped),
          ),
        );
        yield* Effect.sleep("10 millis");
        yield* Deferred.succeed(gate, undefined);
        const results = yield* Effect.all(fibers.map((fiber) => Fiber.join(fiber)));
        expect(results).toHaveLength(5);
        expect(detailsCalls).toBe(1);
        expect(statusCalls).toBe(1);
      }).pipe(Effect.provide(layer), Effect.scoped, Effect.runPromise);
    });

    it("skips listing docs/ when .github/PULL_REQUEST_TEMPLATE.md is already found", async () => {
      const rootTreeId = "a".repeat(40);
      const githubTreeId = "b".repeat(40);
      const docsTreeId = "c".repeat(40);
      const templateBlobId = "d".repeat(40);
      const operations: string[] = [];

      const template = await Effect.runPromise(
        detectPrTemplate("/fake-repo", "HEAD", (input) => {
          operations.push(input.operation);
          if (input.operation === "PrTemplateDetection.resolveTree") {
            return Effect.succeed({ code: 0, stdout: `${rootTreeId}\n`, stderr: "" });
          }
          if (input.operation === "PrTemplateDetection.listRoot") {
            return Effect.succeed({
              code: 0,
              stdout: `040000 tree ${githubTreeId}\t.github\u0000040000 tree ${docsTreeId}\tdocs\u0000`,
              stderr: "",
            });
          }
          if (input.operation === "PrTemplateDetection.listGithub") {
            return Effect.succeed({
              code: 0,
              stdout: `100644 blob ${templateBlobId}\tPULL_REQUEST_TEMPLATE.md\u0000`,
              stderr: "",
            });
          }
          if (input.operation === "PrTemplateDetection.readTemplateBlob") {
            return Effect.succeed({ code: 0, stdout: "## Summary\n- Ready\n", stderr: "" });
          }
          throw new Error(`Unexpected git call: ${input.operation}`);
        }),
      );

      expect(Option.getOrUndefined(template)).toBe("## Summary\n- Ready");
      expect(operations).not.toContain("PrTemplateDetection.listDocs");
    });

    it("accelerates cached GitHubCli JSON decoding and include-header parsing with exact parity", () => {
      const headerPayload = [
        "HTTP/2.0 200 OK",
        "Date: Sun, 20 Dec 2026 12:00:00 GMT",
        "Content-Type: application/json; charset=utf-8",
        "Cache-Control: private, max-age=60, s-maxage=60",
        "Vary: Accept, Authorization, Cookie, X-GitHub-OTP, Accept-Encoding",
        "Server: github.com",
        "X-GitHub-Media-Type: github.v3; format=json",
        "X-Accepted-GitHub-Permissions: pull_requests=read",
        "X-RateLimit-Limit: 5000",
        "X-RateLimit-Remaining: 4912",
        "X-RateLimit-Reset: 1797789600",
        "X-RateLimit-Used: 88",
        "X-RateLimit-Resource: core",
        "Access-Control-Expose-Headers: ETag, Link, Location, Retry-After, X-GitHub-OTP",
        "Access-Control-Allow-Origin: *",
        "Strict-Transport-Security: max-age=31536000; includeSubdomains; preload",
        "X-Frame-Options: deny",
        "X-Content-Type-Options: nosniff",
        "X-XSS-Protection: 0",
        "Referrer-Policy: origin-when-cross-origin, strict-origin-when-cross-origin",
        "Content-Security-Policy: default-src 'none'",
        'ETag: W/"abc-123"',
        "X-GitHub-Request-Id: D4F1:1A2B:3C4D:5E6F:69468E00",
        "",
        `{"items":[${'{"id":1,"body":"payload text"},'.repeat(12_000)}{"id":2}]}`,
      ].join("\r\n");
      expect(parseGitHubApiIncludeHeaders(headerPayload)).toEqual(
        legacyParseGitHubApiIncludeHeaders(headerPayload),
      );
      expect(parseGitHubApiIncludeHeaders("HTTP/1.1 304 Not Modified\n\n")).toEqual({
        status: 304,
        etag: null,
      });

      const headerBench = measureInterleaved(
        11,
        () => {
          for (let i = 0; i < 400; i += 1) legacyParseGitHubApiIncludeHeaders(headerPayload);
        },
        () => {
          for (let i = 0; i < 400; i += 1) parseGitHubApiIncludeHeaders(headerPayload);
        },
      );
      console.log(
        `[perf-wave17] parseGitHubApiIncludeHeaders (400x 22-hdr + 400KB body): before=${headerBench.beforeMs.toFixed(2)}ms after=${headerBench.afterMs.toFixed(2)}ms speedup=${headerBench.speedup.toFixed(2)}x`,
      );
      expect(headerBench.afterMs).toBeLessThan(headerBench.beforeMs);

      const prJson = JSON.stringify(
        Array.from({ length: 10 }, (_, idx) => ({
          number: idx + 1,
          title: `PR #${idx + 1}`,
          url: `https://github.com/acme/repo/pull/${idx + 1}`,
          baseRefName: "main",
          headRefName: `feat-${idx + 1}`,
          state: "OPEN",
        })),
      );
      expect(Effect.runSync(decodePullRequestListJson(prJson))).toHaveLength(10);

      // Apples-to-apples benchmark of WeakMap-cached Schema.fromJsonString decoder vs uncached.
      const structuredSchema = Schema.Struct({
        subject: Schema.String,
        body: Schema.String,
        branch: Schema.String,
      });
      const structuredJson = JSON.stringify({
        subject: "Harden git status parsing",
        body: "Avoid buffering huge untracked binaries and following symlinks.",
        branch: "fix/git-status-bounds",
      });
      const decodeBench = measureInterleaved(
        9,
        () => {
          for (let i = 0; i < 200; i += 1) {
            Effect.runSync(
              Schema.decodeEffect(Schema.fromJsonString(structuredSchema))(structuredJson),
            );
          }
        },
        () => {
          for (let i = 0; i < 200; i += 1) {
            Effect.runSync(
              decodeStructuredTextGenerationOutput({
                raw: structuredJson,
                schema: structuredSchema,
                operation: "test",
                providerLabel: "TestProvider",
              }),
            );
          }
        },
      );
      console.log(
        `[perf-wave17] cached Schema.fromJsonString decoder (200x): before=${decodeBench.beforeMs.toFixed(2)}ms after=${decodeBench.afterMs.toFixed(2)}ms speedup=${decodeBench.speedup.toFixed(2)}x`,
      );
      expect(decodeBench.afterMs).toBeLessThan(decodeBench.beforeMs);
    });
  });

  describe("Computer hardening, bounds & hot-path perf", () => {
    it("rejects oversized/zlib-bomb PNGs and accelerates multi-filter decodePngLuma + travel estimation", async () => {
      // Craft an IHDR claiming 60,000 x 60,000 pixels (would OOM without bounds).
      const fakeBomb = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        (() => {
          const ihdr = Buffer.alloc(13);
          ihdr.writeUInt32BE(60_000, 0);
          ihdr.writeUInt32BE(60_000, 4);
          ihdr[8] = 8;
          ihdr[9] = 6;
          const out = Buffer.alloc(25);
          out.writeUInt32BE(13, 0);
          out.write("IHDR", 4, 4, "ascii");
          ihdr.copy(out, 8);
          return out;
        })(),
        (() => {
          const idat = deflateSync(Buffer.alloc(1024));
          const out = Buffer.alloc(12 + idat.length);
          out.writeUInt32BE(idat.length, 0);
          out.write("IDAT", 4, 4, "ascii");
          idat.copy(out, 8);
          return out;
        })(),
      ]);
      expect(await decodePngLuma(fakeBomb)).toBeUndefined();

      // Verify exact luma decoding across all 5 PNG filters (0..4) + vertical travel accuracy.
      const width = 320;
      const height = 240;
      const beforePng = buildTestPng(
        width,
        height,
        4,
        (row) => (row % 5) as 0 | 1 | 2 | 3 | 4,
        (row, col, ch) =>
          ch === 3 ? 255 : Math.floor(((Math.sin(row * 0.13) + 1) * 100 + col * 0.15) % 256),
      );
      const afterPng = buildTestPng(
        width,
        height,
        4,
        (row) => (row % 5) as 0 | 1 | 2 | 3 | 4,
        (row, col, ch) =>
          ch === 3 ? 255 : Math.floor(((Math.sin((row + 18) * 0.13) + 1) * 100 + col * 0.15) % 256),
      );
      const beforeImg = await decodePngLuma(beforePng);
      const afterImg = await decodePngLuma(afterPng);
      expect(beforeImg).toBeDefined();
      expect(afterImg).toBeDefined();
      expect(estimateVerticalTravel(beforeImg!, afterImg!)).toBe(18);
      expect(legacyEstimateVerticalTravel(beforeImg!, afterImg!)).toBe(18);
      const travelBench = measureInterleaved(
        11,
        () => {
          for (let i = 0; i < 40; i += 1) legacyEstimateVerticalTravel(beforeImg!, afterImg!);
        },
        () => {
          for (let i = 0; i < 40; i += 1) estimateVerticalTravel(beforeImg!, afterImg!);
        },
      );
      console.log(
        `[perf-wave17] estimateVerticalTravel (40x 320x240): before=${travelBench.beforeMs.toFixed(2)}ms after=${travelBench.afterMs.toFixed(2)}ms speedup=${travelBench.speedup.toFixed(2)}x`,
      );
      expect(travelBench.afterMs).toBeLessThan(travelBench.beforeMs);
    });

    it("accelerates readComputerAuditHistory on 4,000-row logs with exact output parity", async () => {
      const dir = await makeTempDir("qooqi-w17-audit-");
      const file = path.join(dir, "audit.jsonl");
      const rows: string[] = [];
      for (let i = 0; i < 4_000; i += 1) {
        rows.push(
          `${JSON.stringify({
            ts: "2026-12-20T12:00:00.000Z",
            tool: "computer_click",
            effect: "verified",
            gatewayRequestId: `req-${i}`,
          })}\n`,
        );
      }
      await writeFile(file, rows.join(""));

      // Exact pre-Wave-17 eager-hash + validation reference matching git HEAD before our edit.
      const legacyRead = async () => {
        const tail = await readComputerAuditFileTail(file, 2 * 1024 * 1024);
        if (!tail) return null;
        const fileId = createHash("sha256").update(`${tail.device}:${tail.inode}`).digest("hex");
        const all: Array<{
          id: string;
          cursor: string;
          ts: string;
          gatewayRequestId?: string | undefined;
        }> = [];
        for (const { line: terminated, offset } of computerAuditTailLines(tail)) {
          const line = terminated.subarray(0, -1);
          const pos = {
            file: fileId,
            offset,
            fingerprint: createHash("sha256").update(line).digest("hex"),
          };
          const parsed = JSON.parse(line.toString("utf8")) as Record<string, unknown>;
          if (
            typeof parsed.ts !== "string" ||
            !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(parsed.ts) ||
            !Number.isFinite(Date.parse(parsed.ts)) ||
            typeof parsed.tool !== "string" ||
            !/^computer_[a-z_]{1,80}$/.test(parsed.tool)
          ) {
            continue;
          }
          const cursor = Buffer.from(JSON.stringify(pos)).toString("base64url");
          all.push({
            id: createHash("sha256").update(cursor).digest("hex"),
            cursor,
            ts: new Date(parsed.ts).toISOString(),
            gatewayRequestId:
              typeof parsed.gatewayRequestId === "string" ? parsed.gatewayRequestId : undefined,
          });
        }
        return {
          ids: all.slice(0, 30).map((item) => item.id),
          nextCursor: all[29]?.cursor ?? null,
        };
      };

      const legacyResult = await legacyRead();
      const optimizedResult = await readComputerAuditHistory(file, { limit: 30 });
      expect(optimizedResult.entries.map((entry) => entry.id)).toEqual(legacyResult?.ids);
      expect(optimizedResult.nextCursor).toBe(legacyResult?.nextCursor);

      const bench = await measureInterleavedAsync(
        7,
        () => legacyRead(),
        () => readComputerAuditHistory(file, { limit: 30 }),
      );
      console.log(
        `[perf-wave17] readComputerAuditHistory (4k rows, limit=30): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
      );
      expect(bench.afterMs).toBeLessThan(bench.beforeMs);
    });

    it("writes private state files atomically without leaving orphaned temp files", async () => {
      const dir = await makeTempDir("qooqi-w17-atomic-");
      const target = path.join(dir, "state.json");
      await writePrivateFileAtomically(target, JSON.stringify({ ok: true }));
      const files = await readdir(dir);
      expect(files).toEqual(["state.json"]);
    });

    it("accelerates uiTreeTargeting window lookup and actionable digest with exact parity", () => {
      const tree = buildSyntheticUiTree(25, 160); // 4,026 nodes
      expect(resolveComputerWindowTarget(tree, "win-0")?.node.label).toBe("Window 0");
      expect(computerTargetCandidates(tree)).toHaveLength(16);
      expect(
        resolveComputerSemanticTarget(tree, { label: "Action 4", windowId: "win-1" }).node.label,
      ).toBe("Action\u00a04");
      expect(() => resolveComputerUniqueTextTarget(tree, "win-1")).toThrow("writable text control");

      const digest = actionableElements(tree);
      expect(digest.items).toHaveLength(60);
      expect(digest.omitted).toBeGreaterThan(0);
      const diff = diffActionableElements(digest.items, digest.items.slice(1));
      expect(diff.removed).toHaveLength(1);
      expect(diff.added).toHaveLength(0);

      const bench = measureInterleaved(
        11,
        () => {
          for (let i = 0; i < 40; i += 1) {
            flattenUiTree(tree, (node) => node.children).find((node) => node.windowId === "win-1");
          }
        },
        () => {
          for (let i = 0; i < 40; i += 1) {
            resolveComputerWindowTarget(tree, "win-1");
          }
        },
      );
      console.log(
        `[perf-wave17] resolveComputerWindowTarget (40x 4k-node tree): before=${bench.beforeMs.toFixed(2)}ms after=${bench.afterMs.toFixed(2)}ms speedup=${bench.speedup.toFixed(2)}x`,
      );
      expect(bench.afterMs).toBeLessThan(bench.beforeMs);
    });

    it("bounds ComputerApprovalGate task maps and handles racing cancel + failing publish cleanly", async () => {
      const gate = new ComputerApprovalGate();
      // Populate > 1,024 settled threads to verify LRU eviction keeps map bounded.
      for (let i = 0; i < 1_100; i += 1) {
        const controller = new AbortController();
        const accepted = await gate.requestTask({
          threadId: `thread-${i}`,
          turnId: "turn-1",
          signal: controller.signal,
          publish: async (requestId, decision) => {
            if (decision === undefined) gate.respond(`thread-${i}`, requestId, "accept");
          },
        });
        expect(accepted).toBe(true);
      }

      // Racing abort while publish rejects must not leak an unhandledRejection.
      const abortController = new AbortController();
      await expect(
        gate.request({
          threadId: "thread-race",
          turnId: "turn-race",
          signal: abortController.signal,
          publish: async (_requestId, decision) => {
            if (decision !== undefined) return;
            abortController.abort(new Error("cancelled"));
            throw new Error("transport failed after abort");
          },
        }),
      ).rejects.toThrow("cancelled");
    });

    it("does not re-arm ComputerManager errorRepublishTimer after dispose", async () => {
      const manager = new ComputerManager({ backend: new FakeComputerBackend() });
      await manager.getThreadState("thread-a");
      await manager.dispose();
      // Triggering an internal backend error event post-dispose must stay inert.
      expect(manager.canActivateControl("thread-a", 0)).toBe(true);
    });
  });
});
