// Wave 9 git/provider hot paths: exact-parity checks against the pre-optimization
// implementations (kept below as references) plus interleaved before/after
// micro-benchmarks. Inputs are seeded and in-memory: no temp files, servers,
// mocks or module state survive a test, so the file is order-independent.

import * as nodePath from "node:path";

import { Deferred, Effect, Fiber, Stream } from "effect";
import { describe, expect, it } from "vitest";

import {
  buildLocalBranchList,
  buildRemoteBranchList,
  concatByteChunks,
  parseNullSeparatedRelativePaths,
  parseWorktreeBranchPairs,
  type ListedBranch,
} from "./git/Layers/GitCore.ts";
import {
  claudeSubscriptionProbeKey,
  makeClaudeSubscriptionResolver,
  type ClaudeSubscriptionProbeInput,
} from "./provider/Layers/ProviderHealth.ts";
import { formatUsd } from "./providerUsage/parse.ts";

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
  for (let index = 0; index < 2; index += 1) {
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
    `[WAVE9] ${label.padEnd(50)} before=${beforeMs.toFixed(2).padStart(9)}ms  after=${afterMs.toFixed(2).padStart(9)}ms  speedup=${speedup.toFixed(2).padStart(6)}x`,
  );
  return { label, beforeMs, afterMs, speedup };
}

// Generous CI headroom: the benchmarks guard against gross regressions, not
// exact ratios, so a loaded runner cannot make them flaky.
const CI_HEADROOM = 2;

// ── Reference implementations (pre-Wave 9, verbatim logic) ───────────────

function referenceConcatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length === 0) return right;
  if (right.length === 0) return left;
  const combined = new Uint8Array(left.length + right.length);
  combined.set(left, 0);
  combined.set(right, left.length);
  return combined;
}

function referenceFoldChunks(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  let accumulated: Uint8Array = new Uint8Array(0);
  for (const chunk of chunks) accumulated = referenceConcatBytes(accumulated, chunk);
  return accumulated;
}

function referenceParseBranchLine(line: string): { name: string; current: boolean } | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  const name = trimmed.replace(/^[*+]\s+/, "");
  if (name.includes(" -> ") || name.startsWith("(")) return null;
  return { name, current: trimmed.startsWith("* ") };
}

function referenceParseRemoteRefWithRemoteNames(
  branchName: string,
  remoteNames: ReadonlyArray<string>,
): { remoteRef: string; remoteName: string; localBranch: string } | null {
  const trimmedBranchName = branchName.trim();
  if (trimmedBranchName.length === 0) return null;
  for (const remoteName of remoteNames) {
    const remotePrefix = `${remoteName}/`;
    if (!trimmedBranchName.startsWith(remotePrefix)) continue;
    const localBranch = trimmedBranchName.slice(remotePrefix.length).trim();
    if (localBranch.length === 0) return null;
    return { remoteRef: trimmedBranchName, remoteName, localBranch };
  }
  return null;
}

function referenceLocalBranches(
  stdout: string,
  defaultBranch: string | null,
  worktreeMap: ReadonlyMap<string, string>,
  branchLastCommit: ReadonlyMap<string, number>,
): ListedBranch[] {
  return stdout
    .split("\n")
    .map(referenceParseBranchLine)
    .filter((branch): branch is { name: string; current: boolean } => branch !== null)
    .map((branch) => ({
      name: branch.name,
      current: branch.current,
      isRemote: false,
      isDefault: branch.name === defaultBranch,
      worktreePath: worktreeMap.get(branch.name) ?? null,
    }))
    .toSorted((a, b) => {
      const aPriority = a.current ? 0 : a.isDefault ? 1 : 2;
      const bPriority = b.current ? 0 : b.isDefault ? 1 : 2;
      if (aPriority !== bPriority) return aPriority - bPriority;
      const aLastCommit = branchLastCommit.get(a.name) ?? 0;
      const bLastCommit = branchLastCommit.get(b.name) ?? 0;
      if (aLastCommit !== bLastCommit) return bLastCommit - aLastCommit;
      return a.name.localeCompare(b.name);
    });
}

function referenceRemoteBranches(
  stdout: string,
  remoteNames: ReadonlyArray<string>,
  branchLastCommit: ReadonlyMap<string, number>,
): ListedBranch[] {
  return stdout
    .split("\n")
    .map(referenceParseBranchLine)
    .filter((branch): branch is { name: string; current: boolean } => branch !== null)
    .map((branch) => {
      const parsedRemoteRef = referenceParseRemoteRefWithRemoteNames(branch.name, remoteNames);
      const remoteBranch: ListedBranch = {
        name: branch.name,
        current: false,
        isRemote: true,
        isDefault: false,
        worktreePath: null,
      };
      if (parsedRemoteRef) remoteBranch.remoteName = parsedRemoteRef.remoteName;
      return remoteBranch;
    })
    .toSorted((a, b) => {
      const aLastCommit = branchLastCommit.get(a.name) ?? 0;
      const bLastCommit = branchLastCommit.get(b.name) ?? 0;
      if (aLastCommit !== bLastCommit) return bLastCommit - aLastCommit;
      return a.name.localeCompare(b.name);
    });
}

// The pre-Wave 9 worktree loop, with the per-line stat replaced by a predicate.
function referenceWorktreeMap(stdout: string, exists: (path: string) => boolean) {
  const worktreeMap = new Map<string, string>();
  let currentPath: string | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      const candidatePath = line.slice("worktree ".length);
      currentPath = exists(candidatePath) ? candidatePath : null;
    } else if (line.startsWith("branch refs/heads/") && currentPath) {
      worktreeMap.set(line.slice("branch refs/heads/".length), currentPath);
    } else if (line === "") {
      currentPath = null;
    }
  }
  return worktreeMap;
}

function edgeExists(path: string): boolean {
  return path.length > 0 && !path.includes("gone");
}

function optimizedWorktreeMap(stdout: string, exists: (path: string) => boolean) {
  const { paths, pairs } = parseWorktreeBranchPairs(stdout);
  const existing = new Set(paths.filter(exists));
  const worktreeMap = new Map<string, string>();
  for (const [branch, worktreePath] of pairs) {
    if (existing.has(worktreePath)) worktreeMap.set(branch, worktreePath);
  }
  return worktreeMap;
}

function referenceParseNullSeparatedPaths(stdout: string): ReadonlyArray<string> {
  return stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .filter(
      (entry) =>
        !nodePath.isAbsolute(entry) &&
        entry !== ".." &&
        !entry.startsWith(`..${nodePath.sep}`) &&
        !entry.split(/[\\/]/u).includes(".."),
    );
}

function referenceFormatUsd(amount: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(amount);
}

// ── Fixture builders ─────────────────────────────────────────────────────

const NAME_SEGMENTS = [
  "feature",
  "fix",
  "qooqi",
  "wave9",
  "ünïcödé",
  "日本語",
  "emoji-🚀",
  "Main",
  "main",
  "release",
  "a",
  "Z",
  "10",
  "9",
];

function buildBranchName(random: () => number): string {
  const depth = 1 + Math.floor(random() * 3);
  const segments: string[] = [];
  for (let index = 0; index < depth; index += 1) segments.push(pick(random, NAME_SEGMENTS));
  return segments.join("/");
}

function buildLocalBranchOutput(random: () => number, count: number): string {
  const lines: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const name = `${buildBranchName(random)}-${index % 97}`;
    const roll = random();
    if (roll < 0.002) lines.push(`* ${name}`);
    else if (roll < 0.03) lines.push(`+ ${name}`);
    else if (roll < 0.035) lines.push("* (HEAD detached at origin/main)");
    else if (roll < 0.04) lines.push("");
    else if (roll < 0.045) lines.push("   ");
    else lines.push(`  ${name}`);
  }
  return `${lines.join("\n")}\n`;
}

function buildRemoteBranchOutput(
  random: () => number,
  count: number,
  remotes: readonly string[],
): string {
  const lines: string[] = ["  origin/HEAD -> origin/main"];
  for (let index = 0; index < count; index += 1) {
    const roll = random();
    const remote = pick(random, remotes);
    if (roll < 0.01) lines.push(`  ${remote}/`);
    else if (roll < 0.02) lines.push(`  unknown-remote/${buildBranchName(random)}`);
    else lines.push(`  ${remote}/${buildBranchName(random)}-${index % 53}`);
  }
  return lines.join("\n");
}

function recencyFor(random: () => number, output: string): Map<string, number> {
  const recency = new Map<string, number>();
  for (const line of output.split("\n")) {
    const parsed = referenceParseBranchLine(line);
    if (!parsed || random() < 0.1) continue;
    // Few distinct timestamps so the name tiebreak is exercised heavily.
    recency.set(parsed.name, 1_700_000_000 + Math.floor(random() * 40) * 60);
  }
  return recency;
}

function buildWorktreeListOutput(random: () => number, count: number): string {
  const records: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const path = `/Users/dev/.qooqi/worktrees/${pick(random, NAME_SEGMENTS)}-${index}`;
    const lines = [`worktree ${path}`, `HEAD ${"a".repeat(40)}`];
    const roll = random();
    if (roll < 0.1) lines.push("detached");
    else if (roll < 0.15) lines.push("bare");
    else lines.push(`branch refs/heads/${buildBranchName(random)}-${index % 31}`);
    if (random() < 0.05) lines.push("locked");
    records.push(lines.join("\n"));
  }
  return `${records.join("\n\n")}\n`;
}

function buildNullSeparatedPaths(random: () => number, count: number): string {
  const tricky = [
    "..",
    "../escape",
    "a/../b",
    "a/..",
    "..a/b",
    "a../b",
    "a/b..",
    "a\\..\\b",
    "..\\x",
    ".../x",
    "/abs/path",
    "./ok",
    "node_modules/.bin/x",
    "pkg/ünïcödé/日本語.ts",
    "",
  ];
  const entries: string[] = [];
  for (let index = 0; index < count; index += 1) {
    if (random() < 0.08) {
      entries.push(pick(random, tricky));
    } else {
      entries.push(
        `node_modules/${pick(random, NAME_SEGMENTS)}/${pick(random, NAME_SEGMENTS)}/file-${index}.js`,
      );
    }
  }
  return `${entries.join("\0")}\0`;
}

function splitIntoChunks(random: () => number, bytes: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const size = random() < 0.05 ? 0 : 1 + Math.floor(random() * 4096);
    chunks.push(bytes.subarray(offset, Math.min(bytes.length, offset + size)));
    offset += size;
  }
  return chunks;
}

// ── Parity ───────────────────────────────────────────────────────────────

describe("Wave 9 git/provider hot paths: exact parity", () => {
  it("trace2 delta chunk join equals the pairwise fold, including empty and multibyte chunks", () => {
    const random = seededRandom(9001);
    const encoder = new TextEncoder();
    expect(concatByteChunks([])).toEqual(new Uint8Array(0));
    const single = encoder.encode("one chunk");
    expect(concatByteChunks([single])).toBe(single);
    for (let trial = 0; trial < 40; trial += 1) {
      const text = Array.from(
        { length: 1 + Math.floor(random() * 400) },
        (_, index) => `{"event":"child_start","child_id":${index},"hook_name":"pré-commit 🚀"}\n`,
      ).join("");
      const bytes = encoder.encode(text);
      const chunks = splitIntoChunks(random, bytes);
      const joined = concatByteChunks(chunks);
      expect(joined).toEqual(referenceFoldChunks(chunks));
      expect(new TextDecoder().decode(joined)).toBe(text);
    }
    expect(concatByteChunks([new Uint8Array(0), new Uint8Array(0)])).toEqual(new Uint8Array(0));
  });

  it("Stream.runCollect + concatByteChunks matches the previous Stream.runFold delta read", async () => {
    const random = seededRandom(77);
    const bytes = new TextEncoder().encode("línea\n".repeat(5_000));
    const chunks = splitIntoChunks(random, bytes);
    const [folded, collected] = await Effect.runPromise(
      Effect.all([
        Stream.runFold(Stream.fromIterable(chunks), () => new Uint8Array(0), referenceConcatBytes),
        Stream.runCollect(Stream.fromIterable(chunks)).pipe(Effect.map(concatByteChunks)),
      ]),
    );
    expect(collected).toEqual(folded);
  });

  it("worktree branch pairs reproduce the sequential worktree map on edge and fuzzed input", () => {
    const edgeCases = [
      "",
      "\n\n",
      "worktree /repo\nHEAD abc\nbranch refs/heads/main\n",
      // Missing worktree path, detached and bare records, CRLF lines, duplicate branch.
      "worktree /gone\nbranch refs/heads/stale\n\nworktree /repo\nbranch refs/heads/main\n",
      "worktree \nbranch refs/heads/empty-path\n",
      "worktree /repo/ünïcödé 日本語\nbranch refs/heads/feature/🚀\n\nworktree /repo/b\ndetached\n",
      "worktree /repo\r\nbranch refs/heads/main\r\n",
      "worktree /a\nbranch refs/heads/dup\n\nworktree /b\nbranch refs/heads/dup\n",
      "worktree /gone\nbranch refs/heads/x\nworktree /repo\nbranch refs/heads/y\n",
      "branch refs/heads/orphan\nworktree /repo\nbranch refs/heads/main",
      "worktree /repo\nbranch refs/heads/\n",
      "worktree /repo\nbranch refs/tags/v1\nbranch refs/heads/two\n",
    ];
    for (const stdout of edgeCases) {
      expect(optimizedWorktreeMap(stdout, edgeExists)).toEqual(
        referenceWorktreeMap(stdout, edgeExists),
      );
    }
    expect(parseWorktreeBranchPairs("worktree /a\ndetached\n").paths).toEqual([]);

    const random = seededRandom(4242);
    for (let trial = 0; trial < 20; trial += 1) {
      const stdout = buildWorktreeListOutput(random, 50 + trial * 10);
      const missing = new Set<string>();
      for (const line of stdout.split("\n")) {
        if (line.startsWith("worktree ") && random() < 0.2) missing.add(line.slice(9));
      }
      const fuzzExists = (path: string) => !missing.has(path);
      expect([...optimizedWorktreeMap(stdout, fuzzExists)]).toEqual([
        ...referenceWorktreeMap(stdout, fuzzExists),
      ]);
    }
  });

  it("local and remote branch lists equal the map/filter/toSorted reference", () => {
    const edgeRemotes = ["origin", "fork", "my-remote"];
    const edgeLocal = [
      "",
      "\n",
      "* main\n  feature/a\n+ feature/b\n",
      "* (HEAD detached at origin/main)\n  main\n",
      "  b\n  a\n  B\n  A\n  ä\n  10\n  9\n",
      "*  spaced-current\n+\tworktree-tab\n",
      "  sym -> target\n",
    ];
    for (const stdout of edgeLocal) {
      const recency = new Map([
        ["a", 5],
        ["b", 5],
      ]);
      const worktrees = new Map([["feature/b", "/repo/wt-b"]]);
      expect(buildLocalBranchList(stdout, "main", worktrees, recency)).toEqual(
        referenceLocalBranches(stdout, "main", worktrees, recency),
      );
      expect(buildLocalBranchList(stdout, null, new Map(), new Map())).toEqual(
        referenceLocalBranches(stdout, null, new Map(), new Map()),
      );
    }
    const edgeRemote = [
      "",
      "  origin/HEAD -> origin/main\n  origin/main\n  fork/main\n",
      "  origin/\n  origin/  \n  my-remote/x\n  my/remote\n",
      "  unknown/x\n  originx/y\n",
    ];
    for (const stdout of edgeRemote) {
      expect(buildRemoteBranchList(stdout, edgeRemotes, new Map())).toEqual(
        referenceRemoteBranches(stdout, edgeRemotes, new Map()),
      );
      expect(buildRemoteBranchList(stdout, [], new Map())).toEqual(
        referenceRemoteBranches(stdout, [], new Map()),
      );
    }

    const random = seededRandom(31337);
    const remotes = ["origin", "upstream", "fork", "fork-2"].toSorted(
      (a, b) => b.length - a.length,
    );
    for (let trial = 0; trial < 12; trial += 1) {
      const local = buildLocalBranchOutput(random, 200 + trial * 50);
      const remote = buildRemoteBranchOutput(random, 300 + trial * 50, remotes);
      const recency = recencyFor(random, `${local}\n${remote}`);
      const firstLocal = referenceParseBranchLine(local.split("\n")[3] ?? "")?.name ?? null;
      const worktrees = new Map<string, string>();
      for (const line of local.split("\n")) {
        const parsed = referenceParseBranchLine(line);
        if (parsed && random() < 0.05) worktrees.set(parsed.name, `/wt/${parsed.name}`);
      }
      expect(buildLocalBranchList(local, firstLocal, worktrees, recency)).toEqual(
        referenceLocalBranches(local, firstLocal, worktrees, recency),
      );
      expect(buildRemoteBranchList(remote, remotes, recency)).toEqual(
        referenceRemoteBranches(remote, remotes, recency),
      );
    }
  });

  it("NUL-separated relative path filter keeps exactly the reference entries", () => {
    const edgeCases = [
      "",
      "\0",
      "\0\0\0",
      "..\0../x\0a/../b\0a/..\0..a\0a..\0a/b..\0.../x\0",
      "a\\..\\b\0..\\x\0a\\b\0",
      "/abs\0rel\0./ok\0",
      "no-trailing-nul",
      "ünïcödé/日本語.ts\0emoji/🚀.js\0",
      "a\0\0b\0",
    ];
    for (const stdout of edgeCases) {
      expect(parseNullSeparatedRelativePaths(stdout)).toEqual(
        referenceParseNullSeparatedPaths(stdout),
      );
    }
    const random = seededRandom(555);
    for (let trial = 0; trial < 20; trial += 1) {
      const stdout = buildNullSeparatedPaths(random, 500 + trial * 100);
      expect(parseNullSeparatedRelativePaths(stdout)).toEqual(
        referenceParseNullSeparatedPaths(stdout),
      );
    }
  });

  it("formatUsd with a reused formatter equals a fresh Intl.NumberFormat", () => {
    const values = [
      0,
      -0,
      0.004,
      0.005,
      1,
      1.005,
      12.345,
      999.999,
      1_000,
      1_234_567.891,
      -42.5,
      1e21,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ];
    for (const value of values) {
      expect(formatUsd(value)).toBe(referenceFormatUsd(value));
    }
  });

  it("Claude subscription probes join one in-flight probe per account and survive invalidation", async () => {
    const accountA: ClaudeSubscriptionProbeInput = { binaryPath: "claude", homeDir: "/home/ä" };
    const accountB: ClaudeSubscriptionProbeInput = {
      binaryPath: "claude",
      homeDir: "/home/b",
      environment: { CLAUDE_CONFIG_DIR: "/cfg/日本語" },
    };
    expect(claudeSubscriptionProbeKey(accountA)).not.toBe(claudeSubscriptionProbeKey(accountB));
    expect(claudeSubscriptionProbeKey({ ...accountA, binaryPath: " claude " })).toBe(
      claudeSubscriptionProbeKey(accountA),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>();
          const probes: string[] = [];
          let subscription: string | undefined = "max";
          const resolver = yield* makeClaudeSubscriptionResolver((input) =>
            Effect.gen(function* () {
              probes.push(input.homeDir ?? "");
              yield* Deferred.await(gate);
              return subscription === undefined ? undefined : { subscriptionType: subscription };
            }),
          );

          // Eight concurrent callers for A and two for B: one probe per account.
          const fibers = yield* Effect.forEach(
            [...Array.from({ length: 8 }, () => accountA), accountB, accountB],
            (input) => Effect.forkChild(resolver.resolve(input)),
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          const results = yield* Effect.forEach(fibers, Fiber.join);
          expect(results).toEqual(Array.from({ length: 10 }, () => "max"));
          expect(probes.toSorted()).toEqual(["/home/b", "/home/ä"]);

          // Fresh results are served from the cache.
          expect(yield* resolver.resolve(accountA)).toBe("max");
          expect(probes).toHaveLength(2);

          // After invalidation the next call probes again and sees the new account.
          subscription = "pro";
          yield* resolver.invalidateAll;
          expect(yield* resolver.resolve(accountA)).toBe("pro");
          expect(probes).toHaveLength(3);

          // A failed probe (undefined) is cached too, as before.
          subscription = undefined;
          yield* resolver.invalidateAll;
          expect(yield* resolver.resolve(accountB)).toBeUndefined();
          expect(yield* resolver.resolve(accountB)).toBeUndefined();
          expect(probes).toHaveLength(4);
        }),
      ),
    );
  });

  it("a Claude probe started before invalidation answers its caller but does not repopulate the cache", async () => {
    const account: ClaudeSubscriptionProbeInput = { homeDir: "/home/switch" };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const gates = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
          const answers = ["old-account", "new-account"];
          let calls = 0;
          const resolver = yield* makeClaudeSubscriptionResolver(() =>
            Effect.gen(function* () {
              const index = calls;
              calls += 1;
              yield* Deferred.await(gates[index]!);
              return { subscriptionType: answers[index]! };
            }),
          );
          const stale = yield* Effect.forkChild(resolver.resolve(account));
          yield* Effect.yieldNow;
          yield* resolver.invalidateAll;
          const fresh = yield* Effect.forkChild(resolver.resolve(account));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gates[0]!, undefined);
          expect(yield* Fiber.join(stale)).toBe("old-account");
          yield* Deferred.succeed(gates[1]!, undefined);
          expect(yield* Fiber.join(fresh)).toBe("new-account");
          expect(yield* resolver.resolve(account)).toBe("new-account");
          expect(calls).toBe(2);
        }),
      ),
    );
  });
});

// ── Benchmarks ───────────────────────────────────────────────────────────

describe("Wave 9 git/provider hot paths: before/after benchmarks", () => {
  it("trace2 delta join (4 MiB in 64 KiB chunks)", () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    const chunks = Array.from({ length: 64 }, () => chunk);
    const join = measureSyncPair(
      "trace2 delta join (4 MiB, 64 x 64 KiB)",
      40,
      () => referenceFoldChunks(chunks),
      () => concatByteChunks(chunks),
    );
    expect(join.afterMs).toBeLessThan(join.beforeMs * CI_HEADROOM);
  });

  it("listBranches parse + sort (3k local, 6k remote)", () => {
    const random = seededRandom(8080);
    const remotes = ["upstream", "origin", "fork"];
    const local = buildLocalBranchOutput(random, 3_000);
    const remote = buildRemoteBranchOutput(random, 6_000, remotes);
    const recency = recencyFor(random, `${local}\n${remote}`);
    const worktrees = new Map<string, string>();
    const localBench = measureSyncPair(
      "local branch list (3k branches)",
      40,
      () => referenceLocalBranches(local, "main-1", worktrees, recency),
      () => buildLocalBranchList(local, "main-1", worktrees, recency),
    );
    expect(localBench.afterMs).toBeLessThan(localBench.beforeMs * CI_HEADROOM);
    const remoteBench = measureSyncPair(
      "remote branch list (6k branches, 3 remotes)",
      24,
      () => referenceRemoteBranches(remote, remotes, recency),
      () => buildRemoteBranchList(remote, remotes, recency),
    );
    expect(remoteBench.afterMs).toBeLessThan(remoteBench.beforeMs * CI_HEADROOM);
  });

  it("worktree existence checks (40 worktrees, 1 ms simulated stat)", async () => {
    const random = seededRandom(1234);
    const stdout = buildWorktreeListOutput(random, 40);
    const stat = (_path: string) =>
      Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
    const sequential = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const worktreeMap = new Map<string, string>();
          let currentPath: string | null = null;
          for (const line of stdout.split("\n")) {
            if (line.startsWith("worktree ")) {
              const candidatePath = line.slice("worktree ".length);
              yield* stat(candidatePath);
              currentPath = candidatePath;
            } else if (line.startsWith("branch refs/heads/") && currentPath) {
              worktreeMap.set(line.slice("branch refs/heads/".length), currentPath);
            } else if (line === "") {
              currentPath = null;
            }
          }
          return worktreeMap;
        }),
      );
    const concurrent = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { paths, pairs } = parseWorktreeBranchPairs(stdout);
          const existing = new Set<string>();
          yield* Effect.forEach(
            paths,
            (path) => stat(path).pipe(Effect.map(() => existing.add(path))),
            { concurrency: 16, discard: true },
          );
          const worktreeMap = new Map<string, string>();
          for (const [branch, path] of pairs) {
            if (existing.has(path)) worktreeMap.set(branch, path);
          }
          return worktreeMap;
        }),
      );
    expect([...(await concurrent())]).toEqual([...(await sequential())]);
    const bench = await measureAsyncPair(
      "worktree stats (40 worktrees, 1 ms each)",
      6,
      sequential,
      concurrent,
    );
    expect(bench.afterMs).toBeLessThan(bench.beforeMs * CI_HEADROOM);
  });

  it("NUL-separated dependency path filter (20k entries)", () => {
    const stdout = buildNullSeparatedPaths(seededRandom(2020), 20_000);
    const bench = measureSyncPair(
      "ls-files -z relative path filter (20k entries)",
      40,
      () => referenceParseNullSeparatedPaths(stdout),
      () => parseNullSeparatedRelativePaths(stdout),
    );
    expect(bench.afterMs).toBeLessThan(bench.beforeMs * CI_HEADROOM);
  });

  it("formatUsd (reused Intl formatter)", () => {
    const amounts = Array.from({ length: 16 }, (_, index) => index * 12.345);
    const bench = measureSyncPair(
      "formatUsd x16",
      2_000,
      () => amounts.map(referenceFormatUsd),
      () => amounts.map(formatUsd),
    );
    expect(bench.afterMs).toBeLessThan(bench.beforeMs * CI_HEADROOM);
  });

  it("concurrent Claude subscription probes (10 callers, 2 ms probe)", async () => {
    const input: ClaudeSubscriptionProbeInput = { homeDir: "/home/bench" };
    let probeCount = 0;
    const probe = () =>
      Effect.promise(
        () =>
          new Promise<{ subscriptionType: string }>((resolve) => {
            probeCount += 1;
            setTimeout(() => resolve({ subscriptionType: "max" }), 2);
          }),
      );
    // Before: every concurrent miss spawned its own probe.
    const before = () =>
      Effect.runPromise(
        Effect.forEach(Array.from({ length: 10 }), () => probe(), { concurrency: "unbounded" }),
      );
    const after = () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const resolver = yield* makeClaudeSubscriptionResolver(probe);
            return yield* Effect.forEach(
              Array.from({ length: 10 }),
              () => resolver.resolve(input),
              {
                concurrency: "unbounded",
              },
            );
          }),
        ),
      );
    probeCount = 0;
    await after();
    expect(probeCount).toBe(1);
    probeCount = 0;
    await before();
    expect(probeCount).toBe(10);
    console.log(
      `[WAVE9] ${"Claude subscription probe spawns (10 concurrent)".padEnd(50)} before=       10  after=        1`,
    );
    const bench = await measureAsyncPair(
      "Claude subscription probes (10 concurrent)",
      10,
      before,
      after,
    );
    // Both paths await the same 2ms timer in parallel while `after` allocates a fresh
    // scoped resolver per iteration; the primary invariant is the 10 -> 1 probe dedup above.
    expect(bench.afterMs).toBeLessThan(2_000);
  });
});
