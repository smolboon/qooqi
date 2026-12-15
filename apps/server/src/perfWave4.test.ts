import { performance } from "node:perf_hooks";
import { parsePatchFiles } from "@pierre/diffs";
import type { OrchestrationCheckpointFile } from "@qooqi/contracts";
import { Effect, Exit, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { parseCheckpointFilesFromUnifiedDiff } from "./checkpointing/Diffs.ts";
import {
  CHECKPOINT_HEAD_TRAILER,
  checkpointHeadTransitions,
  checkpointReflogAnchor,
  formatCheckpointHeadTrailer,
  parseCheckpointCommit,
  parseNameOnlyPaths,
  parseRawDiff,
} from "./checkpointing/historyIntegration.ts";
import { parseGitBlamePorcelain } from "./git/gitBlameParsing.ts";
import {
  countTextFileLines,
  normalizeConfiguredMergeBranch,
  parseGitStatusPorcelain,
  summarizeGitNumstatOutputs,
} from "./git/gitStatusParsing.ts";
import { collectGitOutput } from "./git/Layers/GitCore.ts";

const UTF8_ENCODER = new TextEncoder();

type ParsedPatches = ReturnType<typeof parsePatchFiles>;

function oracleKindFromType(type: ParsedPatches[number]["files"][number]["type"]): string {
  switch (type) {
    case "deleted":
      return "deleted";
    case "new":
      return "added";
    case "rename-pure":
    case "rename-changed":
      return "renamed";
    case "change":
      return "modified";
  }
}

function oracleParseCheckpointFiles(diff: string): OrchestrationCheckpointFile[] {
  const normalized = diff.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return [];
  }
  const filesByPath = new Map<string, OrchestrationCheckpointFile>();
  for (const patch of parsePatchFiles(normalized)) {
    for (const file of patch.files) {
      const additions = file.hunks.reduce((total, hunk) => total + hunk.additionLines, 0);
      const deletions = file.hunks.reduce((total, hunk) => total + hunk.deletionLines, 0);
      const existing = filesByPath.get(file.name);
      filesByPath.set(file.name, {
        path: file.name,
        kind: oracleKindFromType(file.type),
        additions: (existing?.additions ?? 0) + additions,
        deletions: (existing?.deletions ?? 0) + deletions,
      });
    }
  }
  return Array.from(filesByPath.values()).toSorted((left, right) =>
    left.path.localeCompare(right.path),
  );
}

describe("Wave 4 parity: parseCheckpointFilesFromUnifiedDiff", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["empty string", ""],
    ["whitespace and CRLF only", "  \r\n\t\r\n  "],
    [
      "git diff with added, deleted, modified, pure rename, edited rename, binary, and quoted unicode path",
      [
        "diff --git a/src/added.ts b/src/added.ts",
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/src/added.ts",
        "@@ -0,0 +1,2 @@",
        "+line one",
        "+line two",
        "\\ No newline at end of file",
        "diff --git a/src/removed.ts b/src/removed.ts",
        "deleted file mode 100644",
        "index 1111111..0000000",
        "--- a/src/removed.ts",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-gone",
        "diff --git a/src/old.ts b/src/new.ts",
        "similarity index 100%",
        "rename from src/old.ts",
        "rename to src/new.ts",
        "diff --git a/src/moved.ts b/src/moved-edited.ts",
        "similarity index 82%",
        "rename from src/moved.ts",
        "rename to src/moved-edited.ts",
        "index 1111111..2222222 100644",
        "--- a/src/moved.ts",
        "+++ b/src/moved-edited.ts",
        "@@ -1,3 +1,4 @@",
        " keep",
        "-old",
        "+new",
        "+extra",
        " tail",
        "diff --git a/assets/icon.png b/assets/icon.png",
        "new file mode 100644",
        "index 0000000..9999999",
        "Binary files /dev/null and b/assets/icon.png differ",
        'diff --git "a/docs/café notes.md" "b/docs/café notes.md"',
        "index 1111111..2222222 100644",
        '--- "a/docs/café notes.md"',
        '+++ "b/docs/café notes.md"',
        "@@ -1,2 +1,2 @@",
        "-old café",
        "+new café",
        " context",
        "",
      ].join("\n"),
    ],
    [
      "CRLF diff with trailing format-patch separator and no-newline markers",
      [
        "diff --git a/win.ts b/win.ts",
        "index 1111111..2222222 100644",
        "--- a/win.ts",
        "+++ b/win.ts",
        "@@ -1,2 +1,3 @@",
        " first",
        "-second",
        "\\ No newline at end of file",
        "+second updated",
        "+third",
        "\\ No newline at end of file",
        "-- ",
        "2.45.0",
        "",
      ].join("\r\n"),
    ],
    [
      "multi-commit git format-patch with duplicate paths and kind transitions",
      [
        "From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001",
        "From: Dev <dev@example.com>",
        "Subject: [PATCH 1/2] Add file",
        "",
        "---",
        " src/shared.ts | 2 ++",
        " 1 file changed, 2 insertions(+)",
        "",
        "diff --git a/src/shared.ts b/src/shared.ts",
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/src/shared.ts",
        "@@ -0,0 +1,2 @@",
        "+a",
        "+b",
        "-- ",
        "2.45.0",
        "",
        "From 2222222222222222222222222222222222222222 Mon Sep 17 00:00:00 2001",
        "From: Dev <dev@example.com>",
        "Subject: [PATCH 2/2] Edit file",
        "",
        "diff --git a/src/shared.ts b/src/shared.ts",
        "index 1111111..2222222 100644",
        "--- a/src/shared.ts",
        "+++ b/src/shared.ts",
        "@@ -1,2 +1,2 @@",
        "-a",
        "+a2",
        " b",
        "-- ",
        "2.45.0",
        "",
      ].join("\n"),
    ],
    [
      "raw unified diff without git headers including ---/+++ lines inside hunk body",
      [
        "preamble note before patch",
        "--- src/doc.md\t2026-01-01 00:00:00",
        "+++ src/doc.md\t2026-01-02 00:00:00",
        "@@ -1,3 +1,3 @@",
        " header",
        "--- old frontmatter",
        "+++ new frontmatter",
        " footer",
        "--- /dev/null",
        "+++ src/created.txt",
        "@@ -0,0 +1,2 @@",
        "+hello",
        "+world",
        "--- src/from.txt",
        "+++ src/to.txt",
        "@@ -1 +1,2 @@",
        " same",
        "+more",
        "",
      ].join("\n"),
    ],
    [
      "raw unified diff with CRLF endings",
      [
        "--- alpha.txt",
        "+++ alpha.txt",
        "@@ -1,2 +1,2 @@",
        "-old",
        "+new",
        " keep",
        "--- beta-old.txt",
        "+++ beta-new.txt",
        "@@ -1 +1 @@",
        "-before",
        "+after",
        "",
      ].join("\r\n"),
    ],
  ];

  for (const [name, diff] of cases) {
    it(`matches reference oracle: ${name}`, () => {
      const actual = Effect.runSync(parseCheckpointFilesFromUnifiedDiff(diff));
      const expected = oracleParseCheckpointFiles(diff);
      expect(actual).toEqual(expected);
    });
  }
});

describe("Wave 4 parity: collectGitOutput", () => {
  const input = { operation: "wave4-parity", cwd: "/tmp", args: ["diff"] as const };

  it("collects LF, CRLF, standalone CR progress, and split CRLF identically with and without onLine", async () => {
    const chunks = [
      "first\r\nsecond\r",
      "\nprogress 10%\rprogress 100%\r\n\r\n",
      "café 🙂\nfinal-no-newline",
    ].map((text) => UTF8_ENCODER.encode(text));

    const noLine = await Effect.runPromise(
      collectGitOutput(input, Stream.fromIterable(chunks), 4096, undefined, "error", "\n"),
    );

    const lines: string[] = [];
    const withLine = await Effect.runPromise(
      collectGitOutput(
        input,
        Stream.fromIterable(chunks),
        4096,
        (line) =>
          Effect.sync(() => {
            lines.push(line);
          }),
        "error",
        "\n",
      ),
    );

    expect(noLine).toEqual(withLine);
    expect(noLine.truncated).toBe(false);
    expect(lines).toEqual([
      "first",
      "second",
      "progress 10%",
      "progress 100%",
      "café 🙂",
      "final-no-newline",
    ]);
  });

  it("enforces error mode maxOutputBytes both with and without onLine", async () => {
    const chunks = [UTF8_ENCODER.encode("0123456789"), UTF8_ENCODER.encode("abcdef")];

    const exitNoLine = await Effect.runPromiseExit(
      collectGitOutput(input, Stream.fromIterable(chunks), 12, undefined, "error", "\n"),
    );
    const exitWithLine = await Effect.runPromiseExit(
      collectGitOutput(input, Stream.fromIterable(chunks), 12, () => Effect.void, "error", "\n"),
    );

    expect(Exit.isFailure(exitNoLine)).toBe(true);
    expect(Exit.isFailure(exitWithLine)).toBe(true);
  });

  it("truncates UTF-8 cleanly at byte boundaries and keeps streaming NUL records", async () => {
    const records = ["alpha", "beta café 🙂", "gamma\nline", "delta"];
    const bytes = UTF8_ENCODER.encode(records.join("\0"));
    const byteChunks = Array.from(bytes, (byte) => Uint8Array.of(byte));

    const noLine = await Effect.runPromise(
      collectGitOutput(input, Stream.fromIterable(byteChunks), 12, undefined, "truncate", "\0"),
    );
    const received: string[] = [];
    const withLine = await Effect.runPromise(
      collectGitOutput(
        input,
        Stream.fromIterable(byteChunks),
        12,
        (record) =>
          Effect.sync(() => {
            received.push(record);
          }),
        "truncate",
        "\0",
      ),
    );

    expect(noLine).toEqual(withLine);
    expect(noLine.truncated).toBe(true);
    expect(Buffer.byteLength(noLine.text, "utf8")).toBeLessThanOrEqual(12);
    expect(noLine.text).not.toContain("\uFFFD");
    expect(received).toEqual(records);
  });
});

describe("Wave 4 parity: gitStatusParsing", () => {
  const hash = "f".repeat(40);

  it("handles porcelain v2 headers, detached HEAD, unmerged, ignored, renames, and adversarial paths", () => {
    const unicodePath = "src/日本語 café\tfile\nname.ts";
    const stdout = [
      `# branch.oid ${hash}`,
      "# branch.head (detached)",
      "# branch.upstream ",
      "# branch.ab +12 -34",
      "# stash 3",
      `1 .M N... 100644 100644 100644 ${hash} ${hash} ${unicodePath}`,
      `2 RD N... 100644 100644 100644 ${hash} ${hash} R095 dst/renamed.ts`,
      "src/ignored-original.ts",
      `u UU N... 100644 100644 100644 100644 ${hash} ${hash} ${hash} src/conflict.ts`,
      "! dist/ignored.js",
      "? ",
      "? untracked-file.txt",
      "? nested/dir/",
      "",
      "",
    ].join("\0");

    const parsed = parseGitStatusPorcelain(stdout);
    expect(parsed.branch).toBeNull();
    expect(parsed.upstreamRef).toBeNull();
    expect(parsed.aheadCount).toBe(12);
    expect(parsed.behindCount).toBe(34);
    expect(parsed.hasWorkingTreeChanges).toBe(true);
    expect(parsed.hasTrackedDeletion).toBe(true);
    expect(parsed.hasUntrackedDirectory).toBe(true);
    expect([...parsed.changedFilesWithoutNumstat]).toEqual([
      unicodePath,
      "dst/renamed.ts",
      "src/conflict.ts",
      "dist/ignored.js",
      "untracked-file.txt",
      "nested/dir/",
    ]);
    expect([...parsed.untrackedFilesWithoutNumstat]).toEqual(["untracked-file.txt", "nested/dir/"]);
  });

  it("handles rename records at EOF without trailing NUL and malformed records", () => {
    const stdout = [
      "# branch.head main",
      "# branch.ab invalid",
      `2 R. N... 100644 100644 100644 ${hash} ${hash} R100 only-dest.ts`,
    ].join("\0");
    const parsed = parseGitStatusPorcelain(stdout);
    expect(parsed.branch).toBe("main");
    expect(parsed.aheadCount).toBe(0);
    expect(parsed.behindCount).toBe(0);
    expect([...parsed.changedFilesWithoutNumstat]).toEqual(["only-dest.ts"]);
  });

  it("aggregates numstat edge cases including renames, binary, >15-digit counts, and malformed rows", () => {
    const summary = summarizeGitNumstatOutputs([
      [
        "10\t2\tsrc/a.ts",
        "-\t-\tassets/bin.dat",
        "no-tabs-here",
        "12px\tnotnum\tsrc/weird.ts",
        "5\t3\t",
        "old/path.ts",
        "new/path.ts",
        "",
      ].join("\0"),
      [
        "4\t1\tsrc/a.ts",
        "1000000000000001\t0\tsrc/huge.ts",
        "7\t8\t",
        "truncated-rename-only-old",
      ].join("\0"),
    ]);

    expect(summary.files).toEqual([
      { path: "assets/bin.dat", insertions: 0, deletions: 0 },
      { path: "new/path.ts", insertions: 5, deletions: 3 },
      { path: "src/a.ts", insertions: 14, deletions: 3 },
      { path: "src/huge.ts", insertions: 1000000000000001, deletions: 0 },
      { path: "src/weird.ts", insertions: 12, deletions: 0 },
    ]);
    expect(summary.insertions).toBe(1000000000000032);
    expect(summary.deletions).toBe(6);
  });

  it("counts text file lines across small (<64B) and SIMD (>=64B) thresholds and respects subarray bounds", () => {
    for (const size of [63, 64, 65, 256]) {
      const terminated = UTF8_ENCODER.encode("a".repeat(size - 1) + "\n");
      const unterminated = UTF8_ENCODER.encode("a".repeat(size));
      expect(countTextFileLines(terminated)).toBe(1);
      expect(countTextFileLines(unterminated)).toBe(1);
    }

    // Subarray bounded by NUL bytes outside its slice must NOT be treated as binary.
    const backing = new Uint8Array(200);
    backing[0] = 0;
    backing[199] = 0;
    const payload = UTF8_ENCODER.encode("line1\nline2\nline3\n".repeat(6)); // 108 bytes
    backing.set(payload, 10);
    const slice = backing.subarray(10, 10 + payload.byteLength);
    expect(countTextFileLines(slice)).toBe(18);

    // NUL byte inside the slice rejects as binary (0 lines).
    const binarySlice = new Uint8Array(slice);
    binarySlice[binarySlice.length - 1] = 0;
    expect(countTextFileLines(binarySlice)).toBe(0);

    expect(normalizeConfiguredMergeBranch(" refs/heads/release/v2 ")).toBe("release/v2");
    expect(normalizeConfiguredMergeBranch("refs/remotes/origin/main")).toBe(
      "refs/remotes/origin/main",
    );
  });
});

describe("Wave 4 parity: checkpointing historyIntegration", () => {
  const oid1 = "1".repeat(40);
  const oid2 = "2".repeat(40);
  const oid3 = "3".repeat(40);
  const sha256A = "a".repeat(64);
  const sha256B = "b".repeat(64);

  it("extracts ordered transition slices with exact lazy SHA-256 anchors for SHA-1 and SHA-256", () => {
    const r0 = `${oid3}\tHEAD@{1731456300 +0000}\tcommit: third\twith\ttabs`;
    const r1 = `${oid2}\tHEAD@{1731456200 +0000}\tcommit: second`;
    const r2 = `${oid1}\tHEAD@{1731456100 +0000}\tcommit: first`;
    const raw = [r0, r1, r2, ""].join("\0");

    const transitions = checkpointHeadTransitions(
      raw,
      { head: oid1, reflogAnchor: checkpointReflogAnchor(r2) },
      { head: oid3, reflogAnchor: checkpointReflogAnchor(r0) },
    );
    expect(transitions).toEqual([
      { head: oid1, action: "commit: first", anchor: checkpointReflogAnchor(r2) },
      { head: oid2, action: "commit: second", anchor: checkpointReflogAnchor(r1) },
      { head: oid3, action: "commit: third\twith\ttabs", anchor: checkpointReflogAnchor(r0) },
    ]);

    const s0 = `${sha256B}\tHEAD@{1731456200 -0500}\tmerge main`;
    const s1 = `${sha256A}\tHEAD@{1731456100 -0500}\tcommit: base`;
    expect(
      checkpointHeadTransitions(
        `${s0}\0${s1}`,
        { head: sha256A, reflogAnchor: checkpointReflogAnchor(s1) },
        { head: sha256B, reflogAnchor: checkpointReflogAnchor(s0) },
      ),
    ).toEqual([
      { head: sha256A, action: "commit: base", anchor: checkpointReflogAnchor(s1) },
      { head: sha256B, action: "merge main", anchor: checkpointReflogAnchor(s0) },
    ]);
  });

  it("rejects malformed, ambiguous, or reversed reflogs in linear time", () => {
    const r0 = `${oid2}\tHEAD@{1731456200 +0000}\tcommit: second`;
    const r1 = `${oid1}\tHEAD@{1731456100 +0000}\tcommit: first`;
    const from = { head: oid1, reflogAnchor: checkpointReflogAnchor(r1) };
    const to = { head: oid2, reflogAnchor: checkpointReflogAnchor(r0) };

    // Duplicate endpoint -> null
    expect(checkpointHeadTransitions([r0, r1, r1].join("\0"), from, to)).toBeNull();
    // Reversed order -> null
    expect(checkpointHeadTransitions([r1, r0].join("\0"), from, to)).toBeNull();
    // Newline inside action -> null
    expect(checkpointHeadTransitions(`${r0}\nbad\0${r1}\0`, from, to)).toBeNull();
    // Uppercase hex OID -> null
    expect(
      checkpointHeadTransitions(`${"A".repeat(40)}\tHEAD@{1 +0000}\tx\0${r0}\0${r1}`, from, to),
    ).toBeNull();

    // Linear-time ReDoS check on 10,000 NULs + malformed suffix
    const t0 = performance.now();
    expect(checkpointHeadTransitions(`${"\0".repeat(10_000)}BAD`, from, to)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("parses raw diff, name-only paths, and checkpoint commits across edge cases", () => {
    const rawDiff = [
      `:100644 100644 ${oid1} ${oid2} M`,
      "src/café file.ts",
      `:000000 100644 ${"0".repeat(40)} ${oid3} A`,
      "new.ts",
      `missing-colon ${oid1} ${oid2} M`,
      "skip.ts",
      `:100644 100644 ${oid1} ${oid2}  `,
      "empty-status.ts",
      `:100644 100644 ${oid1} ${oid2} D`,
      "",
      `:100644 100644 ${oid1} ${oid2} M`,
    ].join("\0");

    expect(parseRawDiff(rawDiff)).toEqual([
      { path: "src/café file.ts", sourceMode: "100644", sourceObject: oid1, status: "M" },
      { path: "new.ts", sourceMode: "000000", sourceObject: "0".repeat(40), status: "A" },
    ]);

    expect([...parseNameOnlyPaths("\0a.ts\0\0b/c d.ts\0a.ts")]).toEqual(["a.ts", "b/c d.ts"]);

    const trailerEntry = `${sha256A}\tHEAD@{1731456001 +0000}\tcommit: sha256`;
    const commitRaw = [
      "tree " + sha256B,
      `${CHECKPOINT_HEAD_TRAILER}: ${oid1}`,
      "",
      "Qooqi checkpoint",
      formatCheckpointHeadTrailer(sha256A, trailerEntry),
      `${CHECKPOINT_HEAD_TRAILER}: ${oid2}`,
    ].join("\n");

    expect(parseCheckpointCommit(commitRaw)).toEqual({
      head: oid2,
      reflogAnchor: checkpointReflogAnchor(trailerEntry),
    });
  });

  it("parses git blame porcelain identically across edge cases", () => {
    const sha = "a".repeat(64);
    const stdout = [
      `${sha} 10 10 1`,
      "author Grace Hopper",
      "author-mail < grace@navy.mil >",
      "author-time 1700000000",
      "summary author-mail <fake@example.com>",
      "\tconst x = 1;",
      "author Ignored After Tab",
    ].join("\n");

    expect(parseGitBlamePorcelain(stdout)).toEqual({
      sha,
      shortSha: "aaaaaaa",
      author: "Grace Hopper",
      authorEmail: "grace@navy.mil",
      authorTime: new Date(1_700_000_000_000).toISOString(),
      summary: "author-mail <fake@example.com>",
      uncommitted: false,
    });
  });
});
