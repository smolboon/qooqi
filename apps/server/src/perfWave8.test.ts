// Wave 8 server hot paths: exact-parity checks against the pre-optimization
// implementations (kept below as references) plus interleaved before/after
// micro-benchmarks. Everything is pure and seeded: no temp files, timers,
// mocks or module state survive a test, so the file is order-independent.

import * as NodePath from "node:path";

import {
  ORCHESTRATION_SEARCH_THREADS_MAX_EXCERPT_LENGTH,
  PROJECT_SEARCH_CONTENT_MAX_LINE_LENGTH,
} from "@qooqi/contracts";
import { normalizeWorkspaceEntrySearchQuery } from "@qooqi/shared/searchQuery";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { buildThreadSearchExcerpt, tokenizeThreadSearchQuery } from "./threadSearch.ts";
import {
  claudeLineMightMatter,
  codexLineMightMatter,
  initialCodexTranscriptState,
  parseClaudeTranscriptLine,
  parseCodexTranscriptLine,
} from "./transcriptUsageParsers.ts";
import {
  buildGitWorkspaceIndexEntries,
  collectWorkspaceDirectoryAncestors,
  findContentLineMatches,
  rankWorkspaceEntries,
  type SearchableWorkspaceEntry,
} from "./workspaceEntries.ts";
import { matchesWatchedFilename } from "./workspaceFileChanges.ts";
import { exactJsonUtf8Bytes } from "./wsSnapshotLiveStream.ts";
import {
  bufferLiveUiStream,
  makeLiveUiStreamLagState,
  recordLiveUiStreamIngress,
} from "./wsStreamBackpressure.ts";

// ── Deterministic helpers ────────────────────────────────────────────────

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)]!;
}

interface BenchmarkResult {
  readonly label: string;
  readonly beforeMs: number;
  readonly afterMs: number;
  readonly speedup: number;
}

// Interleaves A/B and B/A rounds so JIT and GC phases fall on both sides.
function measureSyncPair(
  label: string,
  iterations: number,
  beforeFn: () => unknown,
  afterFn: () => unknown,
): BenchmarkResult {
  const warmup = Math.min(25, Math.max(4, Math.floor(iterations / 5)));
  for (let index = 0; index < warmup; index += 1) {
    beforeFn();
    afterFn();
  }
  const rounds = 4;
  const perRound = Math.max(1, Math.floor(iterations / rounds));
  let beforeMs = 0;
  let afterMs = 0;
  for (let round = 0; round < rounds; round += 1) {
    const runBefore = () => {
      const start = performance.now();
      for (let index = 0; index < perRound; index += 1) beforeFn();
      beforeMs += performance.now() - start;
    };
    const runAfter = () => {
      const start = performance.now();
      for (let index = 0; index < perRound; index += 1) afterFn();
      afterMs += performance.now() - start;
    };
    if (round % 2 === 0) {
      runBefore();
      runAfter();
    } else {
      runAfter();
      runBefore();
    }
  }
  return report(label, beforeMs, afterMs);
}

async function measureAsyncPair(
  label: string,
  iterations: number,
  beforeFn: () => Promise<unknown>,
  afterFn: () => Promise<unknown>,
): Promise<BenchmarkResult> {
  for (let index = 0; index < 3; index += 1) {
    await beforeFn();
    await afterFn();
  }
  let beforeMs = 0;
  let afterMs = 0;
  for (let index = 0; index < iterations; index += 1) {
    const order = index % 2 === 0 ? [true, false] : [false, true];
    for (const isBefore of order) {
      const start = performance.now();
      await (isBefore ? beforeFn() : afterFn());
      const elapsed = performance.now() - start;
      if (isBefore) beforeMs += elapsed;
      else afterMs += elapsed;
    }
  }
  return report(label, beforeMs, afterMs);
}

function report(label: string, beforeMs: number, afterMs: number): BenchmarkResult {
  const speedup = beforeMs / Math.max(afterMs, 0.001);
  console.log(
    `[WAVE8] ${label.padEnd(46)} before=${beforeMs.toFixed(2).padStart(9)}ms  after=${afterMs.toFixed(2).padStart(9)}ms  speedup=${speedup.toFixed(2).padStart(6)}x`,
  );
  return { label, beforeMs, afterMs, speedup };
}

// Generous CI headroom: the benchmarks guard against gross regressions, not
// exact ratios, so a loaded runner cannot make them flaky.
const CI_HEADROOM = 2;

// ── Reference implementations (pre-Wave 8, verbatim logic) ───────────────

const REFERENCE_WHITESPACE_RUN_PATTERN = /\s+/g;

function referenceNormalizeWhitespace(value: string): string {
  return value.trim().replace(REFERENCE_WHITESPACE_RUN_PATTERN, " ");
}

function referenceTokenizeThreadSearchQuery(query: string): string[] {
  const normalized = referenceNormalizeWhitespace(query).toLowerCase();
  if (normalized.length === 0) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of normalized.split(" ")) {
    if (token.length > 0 && !seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens;
}

function referenceBuildThreadSearchExcerpt(
  text: string,
  query: string,
  tokens: readonly string[],
): string {
  const normalizedQueryLower = referenceNormalizeWhitespace(query).toLowerCase();
  const display = referenceNormalizeWhitespace(text);
  const maxBody = ORCHESTRATION_SEARCH_THREADS_MAX_EXCERPT_LENGTH - 6;
  if (display.length <= ORCHESTRATION_SEARCH_THREADS_MAX_EXCERPT_LENGTH) return display;
  const lower = display.toLowerCase();
  let hitIndex = lower.indexOf(normalizedQueryLower);
  if (hitIndex < 0) {
    let earliest = Number.POSITIVE_INFINITY;
    for (const token of tokens) {
      const idx = lower.indexOf(token);
      if (idx >= 0 && idx < earliest) earliest = idx;
    }
    hitIndex = Number.isFinite(earliest) ? earliest : 0;
  }
  const start = Math.min(Math.max(0, hitIndex - 80), Math.max(0, display.length - maxBody));
  const end = Math.min(display.length, start + maxBody);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < display.length ? "..." : "";
  return `${prefix}${display.slice(start, end).trim()}${suffix}`;
}

function referenceBuildContentLineText(line: string, maxLineLength: number): string {
  const trimmed = line.trimEnd();
  if (trimmed.length <= maxLineLength) return trimmed;
  return `${trimmed.slice(0, maxLineLength - 1)}…`;
}

function referenceFindContentLineMatches(
  contents: string,
  normalizedQuery: string,
  relativePath: string,
  maxLineLength: number,
): Array<{ path: string; lineNumber: number; lineText: string }> {
  if (!contents.toLowerCase().includes(normalizedQuery)) return [];
  const lines = contents.split("\n");
  const matches: Array<{ path: string; lineNumber: number; lineText: string }> = [];
  for (const [index, line] of lines.entries()) {
    if (!line.toLowerCase().includes(normalizedQuery)) continue;
    matches.push({
      path: relativePath,
      lineNumber: index + 1,
      lineText: referenceBuildContentLineText(line, maxLineLength),
    });
    if (matches.length >= 5) break;
  }
  return matches;
}

const REFERENCE_IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  ".convex",
  "node_modules",
  ".next",
  ".turbo",
  "dist",
  "build",
  "out",
  ".cache",
]);

function referenceIsPathInIgnoredDirectory(relativePath: string): boolean {
  const firstSegment = relativePath.split("/")[0];
  if (!firstSegment) return false;
  return REFERENCE_IGNORED_DIRECTORY_NAMES.has(firstSegment);
}

function referenceDirectoryAncestorsOf(relativePath: string): string[] {
  const segments = relativePath.split("/").filter((segment) => segment.length > 0);
  if (segments.length <= 1) return [];
  const directories: string[] = [];
  for (let index = 1; index < segments.length; index += 1) {
    directories.push(segments.slice(0, index).join("/"));
  }
  return directories;
}

function referenceCollectDirectoryAncestors(filePaths: readonly string[]): Set<string> {
  const directorySet = new Set<string>();
  for (const filePath of filePaths) {
    for (const directoryPath of referenceDirectoryAncestorsOf(filePath)) {
      if (!referenceIsPathInIgnoredDirectory(directoryPath)) directorySet.add(directoryPath);
    }
  }
  return directorySet;
}

function referenceParentPathOf(input: string): string | undefined {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? undefined : input.slice(0, separatorIndex);
}

function referenceBasenameOf(input: string): string {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? input : input.slice(separatorIndex + 1);
}

function referenceToSearchableWorkspaceEntry(entry: {
  path: string;
  kind: "file" | "directory";
  parentPath: string | undefined;
}): SearchableWorkspaceEntry {
  const normalizedPath = entry.path.toLowerCase();
  let depth = 1;
  for (let index = 0; index < normalizedPath.length; index += 1) {
    if (normalizedPath[index] === "/") depth += 1;
  }
  return {
    ...entry,
    normalizedPath,
    normalizedName: referenceBasenameOf(normalizedPath),
    depth,
  };
}

function referenceBuildGitWorkspaceIndexEntries(filePaths: readonly string[], maxEntries: number) {
  const directoryEntries = [...referenceCollectDirectoryAncestors(filePaths)]
    .toSorted((left, right) => left.localeCompare(right))
    .map((directoryPath) => ({
      path: directoryPath,
      kind: "directory" as const,
      parentPath: referenceParentPathOf(directoryPath),
    }))
    .map(referenceToSearchableWorkspaceEntry);
  const fileEntries = [...new Set(filePaths)]
    .toSorted((left, right) => left.localeCompare(right))
    .map((filePath) => ({
      path: filePath,
      kind: "file" as const,
      parentPath: referenceParentPathOf(filePath),
    }))
    .map(referenceToSearchableWorkspaceEntry);
  const entries = [...directoryEntries, ...fileEntries];
  return { entries: entries.slice(0, maxEntries), entryCount: entries.length };
}

function referenceScoreSubsequenceMatch(value: string, query: string): number | null {
  if (!query) return 0;
  let queryIndex = 0;
  let firstMatchIndex = -1;
  let previousMatchIndex = -1;
  let gapPenalty = 0;
  for (let valueIndex = 0; valueIndex < value.length; valueIndex += 1) {
    if (value[valueIndex] !== query[queryIndex]) continue;
    if (firstMatchIndex === -1) firstMatchIndex = valueIndex;
    if (previousMatchIndex !== -1) gapPenalty += valueIndex - previousMatchIndex - 1;
    previousMatchIndex = valueIndex;
    queryIndex += 1;
    if (queryIndex === query.length) {
      const spanPenalty = valueIndex - firstMatchIndex + 1 - query.length;
      const lengthPenalty = Math.min(64, value.length - query.length);
      return firstMatchIndex * 2 + gapPenalty * 3 + spanPenalty + lengthPenalty;
    }
  }
  return null;
}

function referenceScoreEntry(
  entry: SearchableWorkspaceEntry,
  query: string,
  slashQuery: string,
): number | null {
  if (!query) return entry.kind === "directory" ? 0 : 1;
  const { normalizedPath, normalizedName } = entry;
  if (normalizedName === query) return 0;
  if (normalizedPath === query) return 1;
  if (normalizedName.startsWith(query)) return 2;
  if (normalizedName.includes(query)) return 3;
  const nameFuzzy = referenceScoreSubsequenceMatch(normalizedName, query);
  if (nameFuzzy !== null) return 100 + nameFuzzy;
  if (normalizedPath.startsWith(query)) return 1000;
  if (normalizedPath.includes(slashQuery)) return 1001;
  if (normalizedPath.includes(query)) return 1002;
  const pathFuzzy = referenceScoreSubsequenceMatch(normalizedPath, query);
  if (pathFuzzy !== null) return 1100 + pathFuzzy;
  return null;
}

function referenceRankWorkspaceEntries(
  entries: readonly SearchableWorkspaceEntry[],
  query: string,
  limit: number,
  kind?: "file" | "directory",
  indexTruncated = false,
) {
  const normalizedQuery = normalizeWorkspaceEntrySearchQuery(query);
  const slashQuery = normalizedQuery ? `/${normalizedQuery}` : "";
  const normalizedLimit = Math.max(0, Math.floor(limit));
  const matched: Array<{ entry: SearchableWorkspaceEntry; score: number }> = [];
  for (const entry of entries) {
    if (kind && entry.kind !== kind) continue;
    const score = referenceScoreEntry(entry, normalizedQuery, slashQuery);
    if (score !== null) matched.push({ entry, score });
  }
  matched.sort((left, right) => {
    const scoreDelta = left.score - right.score;
    if (scoreDelta !== 0) return scoreDelta;
    const depthDelta = left.entry.depth - right.entry.depth;
    if (depthDelta !== 0) return depthDelta;
    return left.entry.path.localeCompare(right.entry.path);
  });
  return {
    entries: matched.slice(0, normalizedLimit).map((item) => item.entry),
    truncated: indexTruncated || matched.length > normalizedLimit,
  };
}

function referenceMatchesWatchedFilename(
  filename: string | Buffer | null,
  targetName: string,
): boolean {
  return filename === null || NodePath.basename(filename.toString()) === targetName;
}

function referenceJsonStringUtf8Bytes(value: string): number {
  let bytes = 2;
  const length = value.length;
  for (let i = 0; i < length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      if (code === 0x22 || code === 0x5c) bytes += 2;
      else if (code < 0x20) {
        bytes +=
          code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
      } else bytes += 1;
    } else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else bytes += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
    else bytes += 3;
  }
  return bytes;
}

function referenceExactJsonUtf8Bytes(value: unknown, depth = 0): number {
  if (value === null) return 4;
  switch (typeof value) {
    case "string":
      return referenceJsonStringUtf8Bytes(value);
    case "number":
      return Number.isFinite(value) ? String(value).length : 4;
    case "boolean":
      return value ? 4 : 5;
    case "undefined":
    case "function":
    case "symbol":
      return 0;
    case "bigint":
      return value.toString().length;
    case "object": {
      if (depth > 32) return Buffer.byteLength(JSON.stringify(value));
      if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
        return referenceExactJsonUtf8Bytes(
          (value as { toJSON: () => unknown }).toJSON(),
          depth + 1,
        );
      }
      if (Array.isArray(value)) {
        let total = 2;
        for (let index = 0; index < value.length; index += 1) {
          if (index > 0) total += 1;
          const entry = value[index];
          total +=
            entry === undefined || typeof entry === "function" || typeof entry === "symbol"
              ? 4
              : referenceExactJsonUtf8Bytes(entry, depth + 1);
        }
        return total;
      }
      const record = value as Record<string, unknown>;
      let total = 2;
      let first = true;
      for (const key in record) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
        const entry = record[key];
        if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
          continue;
        }
        if (!first) total += 1;
        first = false;
        total +=
          referenceJsonStringUtf8Bytes(key) + 1 + referenceExactJsonUtf8Bytes(entry, depth + 1);
      }
      return total;
    }
    default:
      return 0;
  }
}

function referenceClaudeLineMightMatter(line: Buffer): boolean {
  if (line.includes('"usage"') && line.includes('"assistant"')) return true;
  return line.includes('"type":"user"') && !line.includes('"tool_use_id"');
}

function referenceCodexLineMightMatter(line: Buffer): boolean {
  return (
    line.includes('"token_usage_record"') ||
    line.includes('"token_count"') ||
    line.includes('"turn_context"') ||
    line.includes('"session_meta"')
  );
}

// Pre-Wave 8 sliding stage: a fresh closure + Effect for every delivered element.
function referenceBufferSlidingStream<A>(stream: Stream.Stream<A>, capacity: number) {
  return Stream.unwrap(
    Effect.sync(() => {
      const lagState = makeLiveUiStreamLagState();
      return stream.pipe(
        Stream.tap(() => {
          const droppedAtLeast = recordLiveUiStreamIngress(lagState, capacity);
          if (droppedAtLeast === null) return Effect.void;
          const recover = () => Effect.void;
          return Effect.logWarning("dropped").pipe(Effect.andThen(recover()));
        }),
        Stream.buffer({ capacity, strategy: "sliding" }),
        Stream.tap(() =>
          Effect.sync(() => {
            lagState.egressCount += 1;
          }),
        ),
      );
    }),
  );
}

// ── Fixtures ─────────────────────────────────────────────────────────────

const WHITESPACE_PIECES = [" ", "  ", "\t", "\n", "\r\n", "\u00a0", "\u3000", "\u2028", " \n "];
const WORD_PIECES = [
  "alpha",
  "Beta",
  "GAMMA",
  "İstanbul",
  "ΟΔΟΣ",
  "naïve",
  "😀emoji",
  "\ud800lone",
  "search",
  "Needle",
  "x",
];

function randomText(random: () => number, words: number): string {
  let text = random() < 0.3 ? pick(random, WHITESPACE_PIECES) : "";
  for (let index = 0; index < words; index += 1) {
    text += pick(random, WORD_PIECES);
    text += random() < 0.8 ? " " : pick(random, WHITESPACE_PIECES);
  }
  return text;
}

function buildRepositoryPaths(count: number): string[] {
  const random = seededRandom(0x5eed);
  const roots = ["apps", "packages", "scripts", "docs", "node_modules", "dist", "Zeta", "_misc"];
  const middles = ["src", "lib", "components", "Services", "__tests__", "utils", "İcons"];
  const paths: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const depth = 1 + Math.floor(random() * 5);
    const segments = [pick(random, roots)];
    for (let level = 1; level < depth; level += 1) {
      segments.push(`${pick(random, middles)}${Math.floor(random() * 12)}`);
    }
    const stem = index % 200 === 0 ? `searchPanel${index}` : `file${index}`;
    segments.push(`${stem}.${pick(random, ["ts", "tsx", "md", "json"])}`);
    paths.push(segments.join("/"));
  }
  return paths;
}

function buildSourceFile(lines: number, needleEvery: number): string {
  const out: string[] = [];
  for (let index = 0; index < lines; index += 1) {
    out.push(
      index > 0 && index % needleEvery === 0
        ? `  const Needle${index} = compute(${index}); // FIND me`
        : `  const value${index} = compute(${index}); // Some Comment HERE\r`,
    );
  }
  return out.join("\n");
}

const CLAUDE_TOOL_RESULT_LINE = Buffer.from(
  JSON.stringify({
    parentUuid: "p",
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "y".repeat(24_000) }],
    },
    uuid: "u1",
    timestamp: "2026-01-01T00:00:00.000Z",
  }),
);
const CLAUDE_ASSISTANT_LINE = Buffer.from(
  JSON.stringify({
    type: "assistant",
    message: {
      id: "msg_1",
      model: "claude-x",
      content: [{ type: "text", text: "z".repeat(4_000) }],
      usage: { input_tokens: 10, output_tokens: 20 },
    },
    requestId: "req_1",
    uuid: "u2",
    timestamp: "2026-01-01T00:00:01.000Z",
  }),
);
const CLAUDE_PROGRESS_LINE = Buffer.from(
  JSON.stringify({ type: "progress", data: "p".repeat(600), timestamp: "2026-01-01T00:00:02Z" }),
);
const CODEX_RESPONSE_LINE = Buffer.from(
  JSON.stringify({
    type: "response_item",
    payload: { type: "message", content: [{ type: "output_text", text: "c".repeat(16_000) }] },
  }),
);

// ── Parity ───────────────────────────────────────────────────────────────

describe("Wave 8 server hot paths: exact parity", () => {
  it("threadSearch tokenization and excerpts match the reference on edge and fuzzed input", () => {
    const fixedQueries = ["", "   ", "\t\n", "Alpha  beta", " \u00a0Needle\u3000x ", "İ ΟΔΟΣ ος"];
    const random = seededRandom(0x7e5);
    const queries = [...fixedQueries];
    for (let index = 0; index < 150; index += 1) queries.push(randomText(random, 1 + (index % 4)));
    const bodies = ["", " ", "short body", "\n\n  padded\tbody \u2028"];
    for (let index = 0; index < 150; index += 1) bodies.push(randomText(random, 5 + index * 3));

    for (const query of queries) {
      const tokens = tokenizeThreadSearchQuery(query);
      expect(tokens).toEqual(referenceTokenizeThreadSearchQuery(query));
      for (const body of bodies) {
        expect(buildThreadSearchExcerpt(body, query, tokens)).toBe(
          referenceBuildThreadSearchExcerpt(body, query, tokens),
        );
      }
    }
  });

  it("content search line matches equal the per-line split reference", () => {
    const fixtures: Array<[string, string]> = [
      ["", "abc"],
      ["no hit here", "abc"],
      ["abc", "abc"],
      ["one\ntwo abc\nthree\n", "abc"],
      ["a\nb", "a\nb"],
      ["x\r\nABC\r\nabc\r\n", "abc"],
      ["İİİ abc\nİ x abc\nabc", "abc"],
      ["İstanbul\nistanbul\nİSTANBUL", "i̇stanbul"],
      ["ΟΔΟΣ\nοδος ΟΔΟΣ x", "οδος"],
      ["ΟΔΟΣ\nοδος", "οδοσ"],
      ["abc\nabc\nabc\nabc\nabc\nabc\nabc", "abc"],
      ["abcabcabc", "abc"],
      [`${"q".repeat(PROJECT_SEARCH_CONTENT_MAX_LINE_LENGTH + 120)}abc${" ".repeat(10)}`, "abc"],
      ["😀abc\n\ud800abc\nabc😀", "abc"],
      ["trailing\nabc\n", ""],
      ["line\n\n\n", ""],
    ];
    for (const [contents, query] of fixtures) {
      expect(findContentLineMatches(contents, query, "f.ts")).toEqual(
        referenceFindContentLineMatches(
          contents,
          query,
          "f.ts",
          PROJECT_SEARCH_CONTENT_MAX_LINE_LENGTH,
        ),
      );
    }

    const random = seededRandom(0xc0de);
    const queryPool = ["needle", "alpha beta", "i̇stanbul", "οδος", "x", "😀emoji"];
    for (let index = 0; index < 300; index += 1) {
      const contents = randomText(random, 10 + index);
      const query = pick(random, queryPool);
      expect(findContentLineMatches(contents, query, "r.ts")).toEqual(
        referenceFindContentLineMatches(
          contents,
          query,
          "r.ts",
          PROJECT_SEARCH_CONTENT_MAX_LINE_LENGTH,
        ),
      );
    }
  });

  it("directory ancestors, git index entries, and top-K ranking match the reference", () => {
    const edgePaths = [
      "README.md",
      "a/b/c.ts",
      "a/b/d.ts",
      "a/e.ts",
      "node_modules/pkg/index.js",
      "dist/out.js",
      "/leading/slash.ts",
      "trailing/slash/",
      "double//slash/file.ts",
      ".git/config",
      "İcons/Star.svg",
      "a/b/c.ts",
    ];
    const paths = [...edgePaths, ...buildRepositoryPaths(3_000)];

    expect([...collectWorkspaceDirectoryAncestors(paths)].toSorted()).toEqual(
      [...referenceCollectDirectoryAncestors(paths)].toSorted(),
    );
    for (const cap of [0, 1, 7, 200, 25_000]) {
      const actual = buildGitWorkspaceIndexEntries(paths, cap);
      const expected = referenceBuildGitWorkspaceIndexEntries(paths, cap);
      expect(actual.entryCount).toBe(expected.entryCount);
      expect(actual.entries).toStrictEqual(expected.entries);
      // Key order is part of the wire shape the client sees.
      expect(actual.entries.map((entry) => Object.keys(entry).join(","))).toEqual(
        expected.entries.map((entry) => Object.keys(entry).join(",")),
      );
    }

    const { entries } = buildGitWorkspaceIndexEntries(paths, 25_000);
    const queries = [
      "",
      "readme.md",
      "a/b/c.ts",
      "search",
      "spnl",
      "src",
      "apps/src",
      "z",
      "star",
      "zzzznotfound",
    ];
    for (const query of queries) {
      for (const limit of [0, 1, 5, 25]) {
        for (const kind of [undefined, "file" as const, "directory" as const]) {
          for (const indexTruncated of [false, true]) {
            expect(rankWorkspaceEntries(entries, query, limit, kind, indexTruncated)).toStrictEqual(
              referenceRankWorkspaceEntries(entries, query, limit, kind, indexTruncated),
            );
          }
        }
      }
    }
  });

  it("workspaceFileChanges filename matching equals path.basename reference", () => {
    const targetName = "package.json";
    const candidates: Array<string | Buffer | null> = [
      null,
      "",
      "package.json",
      "package.json.bak",
      "README.md",
      "sub/package.json",
      "sub/other.json",
      "a/b/c/package.json",
      "nested\\package.json",
      Buffer.from("package.json"),
      Buffer.from("sub/package.json"),
      Buffer.from("sibling.ts"),
      "İcons/package.json",
    ];
    for (const candidate of candidates) {
      expect(matchesWatchedFilename(candidate, targetName)).toBe(
        referenceMatchesWatchedFilename(candidate, targetName),
      );
    }
  });

  it("exactJsonUtf8Bytes matches Buffer.byteLength(JSON.stringify) and reference across edge cases", () => {
    const samples: unknown[] = [
      null,
      true,
      false,
      0,
      -0,
      7,
      42,
      999_999_999,
      1_000_000_000,
      -1,
      -999_999_999,
      -1_000_000_000,
      12.345,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "",
      "short",
      "a".repeat(120),
      `${"hello world ".repeat(10)}\n\t"quoted"\\slash\u0000\u0007\u001f`,
      `${"ascii ".repeat(15)}café 日本語 😀🚀 ${"\ud800"} ${"\udfff"} end`,
      new Date("2026-12-15T00:00:00.000Z"),
      [1, "two", null, undefined, { nested: "value".repeat(20) }],
      {
        sequence: 987654,
        type: "thread.message.delta",
        omitMe: undefined,
        payload: {
          delta: "The quick brown fox jumps over the lazy dog.\n".repeat(30),
          unicode: "İstanbul ΟΔΟΣ 😀\u0008\u000c\r\n",
        },
      },
    ];
    for (const sample of samples) {
      expect(exactJsonUtf8Bytes(sample)).toBe(referenceExactJsonUtf8Bytes(sample));
      expect(exactJsonUtf8Bytes(sample)).toBe(Buffer.byteLength(JSON.stringify(sample)));
    }
  });

  it("transcript gates and parsers keep their decisions", () => {
    const lines = [
      CLAUDE_TOOL_RESULT_LINE,
      CLAUDE_ASSISTANT_LINE,
      CLAUDE_PROGRESS_LINE,
      CODEX_RESPONSE_LINE,
      Buffer.alloc(0),
      Buffer.from('{"type":"user","message":{"content":"hi \\"usage\\" \\"assistant\\""}}'),
      Buffer.from('{"type":"user","note":"\\"usage\\" and \\"assistant\\"","tool_use_id":1}'),
      Buffer.from('{"type":"turn_context"}'),
      Buffer.from('{"type":"event_msg","payload":{"type":"token_count"}}'),
      Buffer.from('{"type":"session_meta"}'),
      Buffer.from('{"type":"token_usage_record"}'),
      Buffer.from("not json \u00e9 \"usage\" 'assistant'"),
    ];
    for (const line of lines) {
      expect(claudeLineMightMatter(line)).toBe(referenceClaudeLineMightMatter(line));
      expect(codexLineMightMatter(line)).toBe(referenceCodexLineMightMatter(line));
    }

    const prompt = (content: unknown) =>
      parseClaudeTranscriptLine(
        JSON.stringify({
          type: "user",
          uuid: "u",
          timestamp: "2026-01-01T00:00:00Z",
          content: 0,
          message: { content },
        }),
      )?.kind ?? null;
    expect(prompt("typed")).toBe("turn");
    expect(prompt("   ")).toBeNull();
    expect(prompt([{ type: "text", text: "x" }])).toBe("turn");
    expect(prompt([{ type: "tool_result" }, { type: "text", text: "x" }])).toBeNull();
    expect(prompt([{ type: "text", text: "x" }, { type: "tool_result" }])).toBeNull();
    expect(prompt([{ type: "image" }])).toBeNull();
    expect(prompt([])).toBeNull();
    expect(prompt([null, 3, "s", { type: "text" }])).toBe("turn");
    expect(prompt({ type: "text" })).toBeNull();
    expect(parseClaudeTranscriptLine("{malformed")).toBeNull();

    // Legacy snapshots without a cumulative total dedupe by their exact counts.
    const state = initialCodexTranscriptState();
    const snapshot = (second: number, usage: Record<string, number>) =>
      parseCodexTranscriptLine(
        JSON.stringify({
          timestamp: `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`,
          type: "event_msg",
          payload: { type: "token_count", info: { last_token_usage: usage } },
        }),
        state,
      );
    parseCodexTranscriptLine(
      JSON.stringify({
        timestamp: "2026-01-01T00:00:00Z",
        type: "turn_context",
        payload: { model: "gpt-x", cwd: "/w", turn_id: "t1" },
      }),
      state,
    );
    const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 };
    expect(snapshot(1, usage)?.kind).toBe("usage");
    expect(state.lastUsageSignature).toBe(JSON.stringify([100, 40, 0, 7]));
    expect(snapshot(2, usage)).toBeNull();
    expect(snapshot(3, { ...usage, output_tokens: 8.9 })?.kind).toBe("usage");
    expect(state.lastUsageSignature).toBe(JSON.stringify([100, 40, 0, 8]));
    expect(snapshot(4, { input_tokens: 1e21, output_tokens: 1 })?.kind).toBe("usage");
    expect(state.lastUsageSignature).toBe(JSON.stringify([1e21, 0, 0, 1]));
  });

  it("sliding and failing live UI buffers keep watermark reports and delivery identical", async () => {
    const lagState = makeLiveUiStreamLagState();
    const reports: Array<number | null> = [];
    for (let index = 0; index < 1_300; index += 1) {
      reports.push(recordLiveUiStreamIngress(lagState, 4));
      if (index % 3 === 0) lagState.egressCount += 1;
    }
    const firstReports = reports.flatMap((value, index) =>
      value === null ? [] : [[index, value]],
    );
    expect(firstReports[0]).toEqual([6, 1]);
    // Re-reported only after the loss grows by the 500-event step.
    expect(firstReports.map(([, value]) => value)).toEqual([1, 501]);

    const values = Array.from({ length: 64 }, (_, index) => index);
    const collect = (stream: Stream.Stream<number, unknown>) =>
      Effect.runPromise(Stream.runCollect(stream)).then((chunk) => Array.from(chunk));
    for (const capacity of [1, 2, 8, 64, 128]) {
      expect(await collect(bufferLiveUiStream(Stream.fromIterable(values), { capacity }))).toEqual(
        await collect(referenceBufferSlidingStream(Stream.fromIterable(values), capacity)),
      );
    }
    expect(
      await collect(
        bufferLiveUiStream(Stream.fromIterable(values), {
          capacity: 128,
          overflowStrategy: "fail",
        }),
      ),
    ).toEqual(values);
  });
});

// ── Benchmarks ───────────────────────────────────────────────────────────

describe("Wave 8 server hot paths: before/after benchmarks", () => {
  it("threadSearch excerpt", () => {
    const prose = `${"The quick brown fox jumps over the lazy dog. ".repeat(60)}\n\n`.repeat(30);
    const body = `${prose}the Needle sits here ${prose}`;
    const query = "needle  sits";
    const tokens = tokenizeThreadSearchQuery(query);
    expect(buildThreadSearchExcerpt(body, query, tokens)).toBe(
      referenceBuildThreadSearchExcerpt(body, query, tokens),
    );
    const excerpt = measureSyncPair(
      "threadSearch excerpt (160 KB body)",
      400,
      () => referenceBuildThreadSearchExcerpt(body, query, tokens),
      () => buildThreadSearchExcerpt(body, query, tokens),
    );
    expect(excerpt.afterMs).toBeLessThan(excerpt.beforeMs * CI_HEADROOM);
  });

  it("workspace content search, git index build, and top-K ranking", () => {
    const source = buildSourceFile(6_000, 1_500);
    const contentSearch = measureSyncPair(
      "content search (6k-line file, 3 hits)",
      300,
      () =>
        referenceFindContentLineMatches(
          source,
          "find me",
          "f.ts",
          PROJECT_SEARCH_CONTENT_MAX_LINE_LENGTH,
        ),
      () => findContentLineMatches(source, "find me", "f.ts"),
    );
    expect(contentSearch.afterMs).toBeLessThan(contentSearch.beforeMs * CI_HEADROOM);

    const paths = buildRepositoryPaths(20_000);
    const ancestors = measureSyncPair(
      "directory ancestors (20k files)",
      40,
      () => referenceCollectDirectoryAncestors(paths),
      () => collectWorkspaceDirectoryAncestors(paths),
    );
    expect(ancestors.afterMs).toBeLessThan(ancestors.beforeMs * CI_HEADROOM);

    const index = measureSyncPair(
      "git index entries (20k files, incl. sort)",
      12,
      () => referenceBuildGitWorkspaceIndexEntries(paths, 25_000),
      () => buildGitWorkspaceIndexEntries(paths, 25_000),
    );
    expect(index.afterMs).toBeLessThan(index.beforeMs * CI_HEADROOM);

    const indexed = buildGitWorkspaceIndexEntries(paths, 25_000).entries;
    const rankSubstring = measureSyncPair(
      "workspace rank top-50 (20k entries, 'search')",
      32,
      () => referenceRankWorkspaceEntries(indexed, "search", 50),
      () => rankWorkspaceEntries(indexed, "search", 50),
    );
    expect(rankSubstring.afterMs).toBeLessThan(rankSubstring.beforeMs * CI_HEADROOM);

    const rankFuzzy = measureSyncPair(
      "workspace rank top-50 (20k entries, 'spnl')",
      32,
      () => referenceRankWorkspaceEntries(indexed, "spnl", 50),
      () => rankWorkspaceEntries(indexed, "spnl", 50),
    );
    expect(rankFuzzy.afterMs).toBeLessThan(rankFuzzy.beforeMs * CI_HEADROOM);
  });

  it("workspaceFileChanges filename filter", () => {
    const filenames: Array<string | Buffer | null> = [
      "index.ts",
      "README.md",
      "tsconfig.json",
      "package.json",
      "bun.lock",
      "sub/package.json",
    ];
    const filter = measureSyncPair(
      "workspaceFileChanges filename filter (6x)",
      100_000,
      () => filenames.map((name) => referenceMatchesWatchedFilename(name, "package.json")),
      () => filenames.map((name) => matchesWatchedFilename(name, "package.json")),
    );
    expect(filter.afterMs).toBeLessThan(filter.beforeMs * CI_HEADROOM);
  });

  it("wsSnapshotLiveStream exactJsonUtf8Bytes", () => {
    const event = {
      sequence: 123_456,
      eventId: "evt_0123456789abcdef",
      type: "thread.message.delta",
      occurredAt: "2026-12-15T00:00:00.000Z",
      aggregateKind: "thread",
      aggregateId: "thr_abcdef",
      payload: {
        threadId: "thr_abcdef",
        messageId: "msg_123456",
        delta: "The quick brown fox jumps over the lazy dog.\n".repeat(40),
        metadata: { tokens: 420, cached: true, score: 0.95 },
      },
    };
    const sizing = measureSyncPair(
      "wsSnapshotLiveStream exactJsonUtf8Bytes",
      20_000,
      () => referenceExactJsonUtf8Bytes(event),
      () => exactJsonUtf8Bytes(event),
    );
    expect(sizing.afterMs).toBeLessThan(sizing.beforeMs * CI_HEADROOM);
  });

  it("transcript line gates", () => {
    const claudeLines = [
      CLAUDE_TOOL_RESULT_LINE,
      CLAUDE_TOOL_RESULT_LINE,
      CLAUDE_ASSISTANT_LINE,
      CLAUDE_PROGRESS_LINE,
    ];
    const claude = measureSyncPair(
      "claude line gate (mixed lines)",
      20_000,
      () => claudeLines.map(referenceClaudeLineMightMatter),
      () => claudeLines.map(claudeLineMightMatter),
    );
    expect(claude.afterMs).toBeLessThan(claude.beforeMs * CI_HEADROOM);

    const codex = measureSyncPair(
      "codex line gate (16 KB non-matching line)",
      20_000,
      () => referenceCodexLineMightMatter(CODEX_RESPONSE_LINE),
      () => codexLineMightMatter(CODEX_RESPONSE_LINE),
    );
    expect(codex.afterMs).toBeLessThan(codex.beforeMs * CI_HEADROOM);
  });

  it("sliding live UI buffer throughput", async () => {
    const values = Array.from({ length: 2_000 }, (_, index) => index);
    const run = (stream: Stream.Stream<number, unknown>) =>
      Effect.runPromise(Stream.runDrain(stream));
    const sliding = await measureAsyncPair(
      "sliding live UI buffer (2k events)",
      20,
      () => run(referenceBufferSlidingStream(Stream.fromIterable(values), 4_096)),
      () => run(bufferLiveUiStream(Stream.fromIterable(values), { capacity: 4_096 })),
    );
    expect(sliding.afterMs).toBeLessThan(sliding.beforeMs * CI_HEADROOM);
  });
});
