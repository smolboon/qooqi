import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { parsePatchFiles } from "@pierre/diffs";
import type { OrchestrationCheckpointFile } from "@qooqi/contracts";
import { Effect, Stream } from "effect";
import { expect, it } from "vitest";

import { parseCheckpointFilesFromUnifiedDiff } from "./checkpointing/Diffs.ts";
import {
  CHECKPOINT_HEAD_TRAILER,
  checkpointHeadTransitions,
  checkpointReflogAnchor,
  parseCheckpointCommit,
  parseNameOnlyPaths,
  parseRawDiff,
  type CheckpointCommitMetadata,
  type RawDiffEntry,
} from "./checkpointing/historyIntegration.ts";
import { parseGitBlamePorcelain } from "./git/gitBlameParsing.ts";
import {
  countTextFileLines,
  parseGitStatusPorcelain,
  summarizeGitNumstatOutputs,
} from "./git/gitStatusParsing.ts";
import { collectGitOutput } from "./git/Layers/GitCore.ts";

// ---------------------------------------------------------------------------
// Pre-optimization baseline reference implementations (exact Wave 3 code)
// Used for apples-to-apples before/after timing and bit-for-bit parity checks.
// ---------------------------------------------------------------------------

type ParsedPatches = ReturnType<typeof parsePatchFiles>;

function baselineCheckpointKindFromParsedFile(
  type: ParsedPatches[number]["files"][number]["type"],
): string {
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

function baselineParseCheckpointFilesFromUnifiedDiff(diff: string): OrchestrationCheckpointFile[] {
  const normalized = diff.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return [];
  }
  const parsedPatches = parsePatchFiles(normalized);
  const filesByPath = new Map<string, OrchestrationCheckpointFile>();
  for (const patch of parsedPatches) {
    for (const file of patch.files) {
      const additions = file.hunks.reduce((total, hunk) => total + hunk.additionLines, 0);
      const deletions = file.hunks.reduce((total, hunk) => total + hunk.deletionLines, 0);
      const existing = filesByPath.get(file.name);
      filesByPath.set(file.name, {
        path: file.name,
        kind: baselineCheckpointKindFromParsedFile(file.type),
        additions: (existing?.additions ?? 0) + additions,
        deletions: (existing?.deletions ?? 0) + deletions,
      });
    }
  }
  return Array.from(filesByPath.values()).toSorted((left, right) =>
    left.path.localeCompare(right.path),
  );
}

function baselineParseBranchAb(value: string): { ahead: number; behind: number } {
  const match = value.match(/^\+(\d+)\s+-(\d+)$/);
  if (!match) return { ahead: 0, behind: 0 };
  return {
    ahead: Number(match[1] ?? "0"),
    behind: Number(match[2] ?? "0"),
  };
}

function baselinePorcelainPathAfterFields(record: string, fieldCount: number): string | null {
  let offset = 0;
  for (let field = 0; field < fieldCount; field += 1) {
    offset = record.indexOf(" ", offset);
    if (offset < 0) return null;
    offset += 1;
  }
  const filePath = record.slice(offset);
  return filePath.length > 0 ? filePath : null;
}

function baselineParseGitStatusPorcelain(stdout: string) {
  const rawRecords = stdout.split("\0");
  const records: Array<{ record: string; path: string | null }> = [];
  for (let index = 0; index < rawRecords.length; index += 1) {
    const record = rawRecords[index] ?? "";
    if (record.length === 0) continue;
    const path =
      record.startsWith("? ") || record.startsWith("! ")
        ? record.slice(2)
        : record.startsWith("1 ")
          ? baselinePorcelainPathAfterFields(record, 8)
          : record.startsWith("2 ")
            ? baselinePorcelainPathAfterFields(record, 9)
            : record.startsWith("u ")
              ? baselinePorcelainPathAfterFields(record, 10)
              : null;
    records.push({ record, path });
    if (record.startsWith("2 ")) index += 1;
  }

  let branch: string | null = null;
  let upstreamRef: string | null = null;
  let aheadCount = 0;
  let behindCount = 0;
  let hasWorkingTreeChanges = false;
  let hasTrackedDeletion = false;
  let hasUntrackedDirectory = false;
  const changedFilesWithoutNumstat = new Set<string>();
  const untrackedFilesWithoutNumstat = new Set<string>();

  for (const { record, path } of records) {
    if (record.startsWith("# branch.head ")) {
      const value = record.slice("# branch.head ".length).trim();
      branch = value.startsWith("(") ? null : value;
      continue;
    }
    if (record.startsWith("# branch.upstream ")) {
      const value = record.slice("# branch.upstream ".length).trim();
      upstreamRef = value.length > 0 ? value : null;
      continue;
    }
    if (record.startsWith("# branch.ab ")) {
      const value = record.slice("# branch.ab ".length).trim();
      const parsed = baselineParseBranchAb(value);
      aheadCount = parsed.ahead;
      behindCount = parsed.behind;
      continue;
    }
    if (record.startsWith("#")) {
      continue;
    }
    hasWorkingTreeChanges = true;
    const statusCode = record.startsWith("1 ") || record.startsWith("2 ") ? record.slice(2, 4) : "";
    if (statusCode.includes("D")) {
      hasTrackedDeletion = true;
    }
    if (!path) {
      continue;
    }
    changedFilesWithoutNumstat.add(path);
    if (record.startsWith("? ")) {
      untrackedFilesWithoutNumstat.add(path);
      if (path.endsWith("/")) {
        hasUntrackedDirectory = true;
      }
    }
  }

  return {
    branch,
    upstreamRef,
    aheadCount,
    behindCount,
    hasWorkingTreeChanges,
    hasTrackedDeletion,
    hasUntrackedDirectory,
    changedFilesWithoutNumstat,
    untrackedFilesWithoutNumstat,
  };
}

function baselineSummarizeGitNumstatOutputs(outputs: ReadonlyArray<string>) {
  const fileStatMap = new Map<string, { insertions: number; deletions: number }>();
  for (const output of outputs) {
    const entries: Array<{ path: string; insertions: number; deletions: number }> = [];
    const records = output.split("\0");
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index] ?? "";
      if (record.length === 0) continue;
      const firstTab = record.indexOf("\t");
      const secondTab = firstTab < 0 ? -1 : record.indexOf("\t", firstTab + 1);
      if (firstTab < 0 || secondTab < 0) continue;
      const addedRaw = record.slice(0, firstTab);
      const deletedRaw = record.slice(firstTab + 1, secondTab);
      let filePath = record.slice(secondTab + 1);
      if (filePath.length === 0) {
        index += 2;
        filePath = records[index] ?? "";
      }
      if (filePath.length === 0) continue;
      const added = Number.parseInt(addedRaw ?? "0", 10);
      const deleted = Number.parseInt(deletedRaw ?? "0", 10);
      entries.push({
        path: filePath,
        insertions: Number.isFinite(added) ? added : 0,
        deletions: Number.isFinite(deleted) ? deleted : 0,
      });
    }
    for (const entry of entries) {
      const existing = fileStatMap.get(entry.path) ?? { insertions: 0, deletions: 0 };
      existing.insertions += entry.insertions;
      existing.deletions += entry.deletions;
      fileStatMap.set(entry.path, existing);
    }
  }
  let insertions = 0;
  let deletions = 0;
  const files = Array.from(fileStatMap.entries())
    .map(([filePath, stat]) => {
      insertions += stat.insertions;
      deletions += stat.deletions;
      return { path: filePath, insertions: stat.insertions, deletions: stat.deletions };
    })
    .toSorted((left, right) => left.path.localeCompare(right.path));
  return { files, insertions, deletions };
}

function baselineCountTextFileLines(contents: Uint8Array): number {
  if (contents.length === 0) return 0;
  let lineFeeds = 0;
  for (const byte of contents) {
    if (byte === 0) return 0;
    if (byte === 10) lineFeeds += 1;
  }
  return contents.at(-1) === 10 ? lineFeeds : lineFeeds + 1;
}

const BASELINE_OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const BASELINE_REFLOG_ANCHOR = /^[0-9a-f]{64}$/;

function baselineParseCheckpointCommit(raw: string): CheckpointCommitMetadata {
  const separator = raw.indexOf("\n\n");
  const message = separator === -1 ? "" : raw.slice(separator + 2);
  let head: string | null = null;
  let reflogAnchor: string | undefined;
  for (const line of message.split("\n")) {
    const headPrefix = `${CHECKPOINT_HEAD_TRAILER}: `;
    const reflogPrefix = "Qooqi-Head-Reflog: ";
    if (line.startsWith(headPrefix)) {
      const value = line.slice(headPrefix.length).trim();
      head = BASELINE_OBJECT_ID.test(value) ? value : null;
    } else if (line.startsWith(reflogPrefix)) {
      const value = line.slice(reflogPrefix.length).trim();
      reflogAnchor = BASELINE_REFLOG_ANCHOR.test(value) ? value : undefined;
    }
  }
  return reflogAnchor === undefined ? { head } : { head, reflogAnchor };
}

function baselineCheckpointHeadTransitions(
  raw: string,
  from: CheckpointCommitMetadata,
  to: CheckpointCommitMetadata,
) {
  if (!from.reflogAnchor || !to.reflogAnchor || !from.head || !to.head) return null;
  const entries: Array<{
    readonly head: string;
    readonly action: string;
    readonly anchor: string;
  }> = [];
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const match = /^([0-9a-f]+)\tHEAD@\{[0-9]+ [+-][0-9]{4}\}\t(.*)$/.exec(record);
    if (!match?.[1] || !BASELINE_OBJECT_ID.test(match[1]) || match[2] === undefined) return null;
    entries.push({
      head: match[1],
      action: match[2],
      anchor: createHash("sha256").update(record, "utf8").digest("hex"),
    });
  }
  const starts = entries.filter(
    (entry) => entry.head === from.head && entry.anchor === from.reflogAnchor,
  );
  const ends = entries.filter(
    (entry) => entry.head === to.head && entry.anchor === to.reflogAnchor,
  );
  if (starts.length !== 1 || ends.length !== 1) return null;
  const start = entries.indexOf(starts[0]!);
  const end = entries.indexOf(ends[0]!);
  return start > end ? entries.slice(end, start + 1).toReversed() : null;
}

function baselineParseRawDiff(stdout: string): RawDiffEntry[] {
  const fields = stdout.split("\0");
  const entries: RawDiffEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const meta = fields[index]!;
    const path = fields[index + 1]!;
    if (!meta.startsWith(":") || path.length === 0) continue;
    const [sourceMode, , sourceObject, , status] = meta.slice(1).split(" ");
    if (!sourceMode || !sourceObject || !status) continue;
    entries.push({ path, sourceMode, sourceObject, status: status.charAt(0) });
  }
  return entries;
}

function baselineParseNameOnlyPaths(stdout: string): Set<string> {
  return new Set(stdout.split("\0").filter((entry) => entry.length > 0));
}

function baselineCollectGitOutput(
  chunks: ReadonlyArray<Uint8Array>,
  maxOutputBytes: number,
  onLine: ((line: string) => Effect.Effect<void, never>) | undefined,
  outputMode: "error" | "truncate",
  lineDelimiter: "\n" | "\0" = "\n",
): Effect.Effect<{ readonly text: string; readonly truncated: boolean }> {
  return Effect.gen(function* () {
    const decoder = new TextDecoder();
    let receivedBytes = 0;
    let retainedBytes = 0;
    let text = "";
    let lineBuffer = "";
    let truncated = false;
    let retainedPrefixComplete = false;
    const findSeparator = () =>
      lineDelimiter === "\0" ? lineBuffer.indexOf("\0") : lineBuffer.search(/[\r\n]/);

    const appendRetainedPrefix = (decoded: string) => {
      if (retainedPrefixComplete || decoded.length === 0) return;
      const decodedBytes = Buffer.byteLength(decoded, "utf8");
      const remainingBytes = maxOutputBytes - retainedBytes;
      let retained = decoded;
      if (decodedBytes > remainingBytes) {
        const encoded = Buffer.from(decoded, "utf8");
        let prefixEnd = remainingBytes;
        while (prefixEnd > 0 && ((encoded[prefixEnd] ?? 0) & 0xc0) === 0x80) {
          prefixEnd -= 1;
        }
        retained = encoded.subarray(0, prefixEnd).toString("utf8");
      }
      const appendedBytes =
        retained === decoded ? decodedBytes : Buffer.byteLength(retained, "utf8");
      text += retained;
      retainedBytes += appendedBytes;
      if (appendedBytes < decodedBytes) {
        retainedPrefixComplete = true;
        truncated = true;
      }
    };

    const emitCompleteLines = (flush: boolean) =>
      Effect.gen(function* () {
        let separatorIndex = findSeparator();
        while (separatorIndex >= 0) {
          const line = lineBuffer.slice(0, separatorIndex);
          const separatorWidth =
            lineDelimiter !== "\0" &&
            lineBuffer[separatorIndex] === "\r" &&
            lineBuffer[separatorIndex + 1] === "\n"
              ? 2
              : 1;
          lineBuffer = lineBuffer.slice(separatorIndex + separatorWidth);
          if (line.length > 0 && onLine) {
            yield* onLine(line);
          }
          separatorIndex = findSeparator();
        }
        if (flush) {
          const trailing = lineDelimiter === "\0" ? lineBuffer : lineBuffer.replace(/\r$/, "");
          lineBuffer = "";
          if (trailing.length > 0 && onLine) {
            yield* onLine(trailing);
          }
        }
      });

    yield* Stream.runForEach(Stream.fromIterable(chunks), (chunk) =>
      Effect.gen(function* () {
        receivedBytes += chunk.byteLength;
        if (receivedBytes > maxOutputBytes) {
          truncated = true;
        }
        if (outputMode === "truncate" && retainedPrefixComplete && !onLine) {
          return;
        }
        const decoded = decoder.decode(chunk, { stream: true });
        appendRetainedPrefix(decoded);
        lineBuffer += decoded;
        yield* emitCompleteLines(false);
        if (outputMode === "truncate" && lineBuffer.length > maxOutputBytes) {
          lineBuffer = lineBuffer.slice(-maxOutputBytes);
        }
      }),
    );

    const remainder = decoder.decode();
    appendRetainedPrefix(remainder);
    lineBuffer += remainder;
    yield* emitCompleteLines(true);
    return { text, truncated };
  });
}

const BASELINE_BLAME_HEADER = /^([0-9a-f]{40,64}) \d+ \d+(?: \d+)?$/;
const BASELINE_UNCOMMITTED_SHA = /^0{40,64}$/;

function baselineReadField(line: string, field: string): string | null {
  const prefix = `${field} `;
  return line.startsWith(prefix) ? line.slice(prefix.length) : null;
}

function baselineParseGitBlamePorcelain(stdout: string) {
  let sha: string | null = null;
  let author = "";
  let authorEmail = "";
  let authorTime = "";
  let summary = "";
  for (const line of stdout.split("\n")) {
    if (line.startsWith("\t")) break;
    if (sha === null) {
      sha = BASELINE_BLAME_HEADER.exec(line)?.[1] ?? null;
      continue;
    }
    const mail = baselineReadField(line, "author-mail");
    if (mail !== null) {
      const trimmed = mail.trim();
      authorEmail =
        trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1).trim() : trimmed;
      continue;
    }
    const time = baselineReadField(line, "author-time");
    if (time !== null) {
      const seconds = Number.parseInt(time.trim(), 10);
      if (Number.isFinite(seconds)) {
        const d = new Date(seconds * 1000);
        authorTime = Number.isFinite(d.getTime()) ? d.toISOString() : "";
      } else {
        authorTime = "";
      }
      continue;
    }
    const auth = baselineReadField(line, "author");
    if (auth !== null) {
      author = auth.trim();
      continue;
    }
    const sum = baselineReadField(line, "summary");
    if (sum !== null) {
      summary = sum.trim();
    }
  }
  if (sha === null) return null;
  const uncommitted = BASELINE_UNCOMMITTED_SHA.test(sha);
  return {
    sha,
    shortSha: uncommitted ? "" : sha.slice(0, 7),
    author,
    authorEmail,
    authorTime,
    summary: uncommitted ? "" : summary,
    uncommitted,
  };
}

// ---------------------------------------------------------------------------
// Fixture builders & benchmark harness
// ---------------------------------------------------------------------------

function buildLargeGitUnifiedDiff(fileCount: number, hunksPerFile: number, crlf: boolean): string {
  const eol = crlf ? "\r\n" : "\n";
  const parts: string[] = [];
  for (let f = 0; f < fileCount; f += 1) {
    const dir = `apps/server/src/module-${String(f % 12).padStart(2, "0")}`;
    const mod = f % 10;
    if (mod === 0) {
      const path = `${dir}/added-${f}.ts`;
      parts.push(
        `diff --git a/${path} b/${path}`,
        "new file mode 100644",
        "index 0000000..1234567",
        "--- /dev/null",
        `+++ b/${path}`,
        "@@ -0,0 +1,20 @@",
      );
      for (let l = 0; l < 20; l += 1) {
        parts.push(`+export const value_${f}_${l} = ${l};`);
      }
    } else if (mod === 1) {
      const path = `${dir}/deleted-${f}.ts`;
      parts.push(
        `diff --git a/${path} b/${path}`,
        "deleted file mode 100644",
        "index 1234567..0000000",
        `--- a/${path}`,
        "+++ /dev/null",
        "@@ -1,15 +0,0 @@",
      );
      for (let l = 0; l < 15; l += 1) {
        parts.push(`-export const removed_${f}_${l} = ${l};`);
      }
    } else if (mod === 2) {
      const oldPath = `${dir}/old-pure-${f}.ts`;
      const newPath = `${dir}/new-pure-${f}.ts`;
      parts.push(
        `diff --git a/${oldPath} b/${newPath}`,
        "similarity index 100%",
        `rename from ${oldPath}`,
        `rename to ${newPath}`,
      );
    } else if (mod === 3) {
      const oldPath = `${dir}/old-edit-${f}.ts`;
      const newPath = `${dir}/new-edit-${f}.ts`;
      parts.push(
        `diff --git a/${oldPath} b/${newPath}`,
        "similarity index 88%",
        `rename from ${oldPath}`,
        `rename to ${newPath}`,
        "index 1111111..2222222 100644",
        `--- a/${oldPath}`,
        `+++ b/${newPath}`,
        "@@ -1,6 +1,7 @@",
        " import { Effect } from 'effect';",
        "-export function oldName(x: number) {",
        "+export function newName(x: number, y: number) {",
        "+  const sum = x + y;",
        "   return x;",
        " }",
        " // footer",
        " // end",
      );
    } else {
      const path = mod === 4 ? `${dir}/file with spaces ${f}.ts` : `${dir}/service-${f}.ts`;
      const quotedA = mod === 4 ? `"a/${path}"` : `a/${path}`;
      const quotedB = mod === 4 ? `"b/${path}"` : `b/${path}`;
      parts.push(
        `diff --git ${quotedA} ${quotedB}`,
        "index 1111111..2222222 100644",
        `--- ${quotedA}`,
        `+++ ${quotedB}`,
      );
      for (let h = 0; h < hunksPerFile; h += 1) {
        const start = h * 40 + 1;
        parts.push(`@@ -${start},18 +${start},21 @@ function handler_${h}(input: Request) {`);
        for (let c = 0; c < 4; c += 1) {
          parts.push(`   const ctx_${c} = computeContext(input, ${c});`);
        }
        for (let d = 0; d < 6; d += 1) {
          parts.push(`-  const legacy_${d} = oldCompute(ctx_0, ${d}, "payload-${f}-${h}");`);
        }
        for (let a = 0; a < 9; a += 1) {
          parts.push(`+  const optimized_${a} = fastCompute(ctx_0, ${a}, "payload-${f}-${h}");`);
        }
        for (let c = 0; c < 8; c += 1) {
          parts.push(`   return finalize(ctx_1, ${c});`);
        }
      }
    }
  }
  parts.push("");
  return parts.join(eol);
}

function buildLargePorcelainV2Status(entryCount: number): string {
  const hash = "a".repeat(40);
  const records: string[] = [
    `# branch.oid ${hash}`,
    "# branch.head feature/perf-wave4",
    "# branch.upstream origin/feature/perf-wave4",
    "# branch.ab +4 -1",
  ];
  for (let i = 0; i < entryCount; i += 1) {
    const bucket = i % 10;
    if (bucket === 0) {
      records.push(`? packages/shared/src/untracked-${i}.ts`);
    } else if (bucket === 1) {
      records.push(`? tmp/untracked-dir-${i}/`);
    } else if (bucket === 2) {
      records.push(
        `2 R. N... 100644 100644 100644 ${hash} ${hash} R100 apps/server/src/renamed-to-${i}.ts`,
      );
      records.push(`apps/server/src/renamed-from-${i}.ts`);
    } else if (bucket === 3) {
      records.push(
        `1 .D N... 100644 100644 000000 ${hash} ${hash} apps/server/src/deleted-${i}.ts`,
      );
    } else if (bucket === 4) {
      records.push(
        `u UU N... 100644 100644 100644 100644 ${hash} ${hash} ${hash} apps/server/src/conflict-${i}.ts`,
      );
    } else {
      records.push(`1 .M N... 100644 100644 100644 ${hash} ${hash} apps/server/src/mod-${i}.ts`);
    }
  }
  records.push("");
  return records.join("\0");
}

function buildLargeNumstatOutputs(entryCount: number): readonly [string, string] {
  const staged: string[] = [];
  const unstaged: string[] = [];
  for (let i = 0; i < entryCount; i += 1) {
    const path = `apps/server/src/area-${String(i % 20).padStart(2, "0")}/file-${String(i).padStart(4, "0")}.ts`;
    if (i % 15 === 0) {
      staged.push(`-\t-\tassets/blob-${i}.png`);
    } else if (i % 11 === 0) {
      staged.push(`${(i % 40) + 1}\t${i % 17}\t`);
      staged.push(`apps/server/src/old-${i}.ts`);
      staged.push(`apps/server/src/new-${i}.ts`);
    } else {
      staged.push(`${(i % 120) + 1}\t${i % 45}\t${path}`);
    }
    if (i % 2 === 0) {
      unstaged.push(`${(i % 30) + 2}\t${i % 12}\t${path}`);
    }
  }
  staged.push("");
  unstaged.push("");
  return [staged.join("\0"), unstaged.join("\0")];
}

function buildReflogFixture(entryCount: number): {
  readonly raw: string;
  readonly from: CheckpointCommitMetadata;
  readonly to: CheckpointCommitMetadata;
} {
  const records: string[] = [];
  let fromRecord = "";
  let toRecord = "";
  let fromHead = "";
  let toHead = "";
  for (let i = 0; i < entryCount; i += 1) {
    const oid = i.toString(16).padStart(40, "0");
    const ts = 1_731_456_000 + (entryCount - i) * 60;
    const record = `${oid}\tHEAD@{${ts} +0000}\tcommit: change #${i}`;
    records.push(record);
    if (i === 2) {
      toRecord = record;
      toHead = oid;
    }
    if (i === 11) {
      fromRecord = record;
      fromHead = oid;
    }
  }
  records.push("");
  return {
    raw: records.join("\0"),
    from: { head: fromHead, reflogAnchor: checkpointReflogAnchor(fromRecord) },
    to: { head: toHead, reflogAnchor: checkpointReflogAnchor(toRecord) },
  };
}

function buildRawDiffFixture(entryCount: number): string {
  const srcObj = "a".repeat(40);
  const dstObj = "b".repeat(40);
  const parts: string[] = [];
  for (let i = 0; i < entryCount; i += 1) {
    const status = i % 5 === 0 ? "A" : i % 7 === 0 ? "D" : "M";
    parts.push(`:100644 100644 ${srcObj} ${dstObj} ${status}`);
    parts.push(`apps/server/src/module-${i % 25}/file-${i}.ts`);
  }
  parts.push("");
  return parts.join("\0");
}

function buildNameOnlyFixture(entryCount: number): string {
  const parts: string[] = [];
  for (let i = 0; i < entryCount; i += 1) {
    parts.push(`apps/server/src/module-${i % 25}/file-${i}.ts`);
  }
  parts.push("");
  return parts.join("\0");
}

function buildChunks(text: string, chunkBytes: number): Uint8Array[] {
  const all = new TextEncoder().encode(text);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < all.byteLength; offset += chunkBytes) {
    chunks.push(all.subarray(offset, Math.min(all.byteLength, offset + chunkBytes)));
  }
  return chunks;
}

function measureSyncPair(
  label: string,
  iterations: number,
  beforeFn: () => unknown,
  afterFn: () => unknown,
): { readonly beforeMs: number; readonly afterMs: number; readonly speedup: number } {
  const warmup = Math.min(25, Math.max(4, Math.floor(iterations / 5)));
  for (let i = 0; i < warmup; i += 1) {
    beforeFn();
    afterFn();
  }

  // Interleave rounds (A/B then B/A) to cancel out V8 GC and JIT phase skew.
  const rounds = 4;
  const perRound = Math.max(1, Math.floor(iterations / rounds));
  let beforeMs = 0;
  let afterMs = 0;

  for (let r = 0; r < rounds; r += 1) {
    if (r % 2 === 0) {
      const t0 = performance.now();
      for (let i = 0; i < perRound; i += 1) beforeFn();
      beforeMs += performance.now() - t0;

      const t1 = performance.now();
      for (let i = 0; i < perRound; i += 1) afterFn();
      afterMs += performance.now() - t1;
    } else {
      const t1 = performance.now();
      for (let i = 0; i < perRound; i += 1) afterFn();
      afterMs += performance.now() - t1;

      const t0 = performance.now();
      for (let i = 0; i < perRound; i += 1) beforeFn();
      beforeMs += performance.now() - t0;
    }
  }

  const speedup = beforeMs / Math.max(afterMs, 0.001);
  console.log(
    `[WAVE4] ${label.padEnd(46)} before=${beforeMs.toFixed(2).padStart(8)}ms  after=${afterMs.toFixed(2).padStart(8)}ms  speedup=${speedup.toFixed(2).padStart(6)}x`,
  );
  return { beforeMs, afterMs, speedup };
}

async function measureAsyncPair(
  label: string,
  iterations: number,
  beforeFn: () => Promise<unknown>,
  afterFn: () => Promise<unknown>,
): Promise<{ readonly beforeMs: number; readonly afterMs: number; readonly speedup: number }> {
  for (let i = 0; i < 3; i += 1) {
    await beforeFn();
    await afterFn();
  }

  let beforeMs = 0;
  let afterMs = 0;
  for (let i = 0; i < iterations; i += 1) {
    if (i % 2 === 0) {
      const t0 = performance.now();
      await beforeFn();
      beforeMs += performance.now() - t0;

      const t1 = performance.now();
      await afterFn();
      afterMs += performance.now() - t1;
    } else {
      const t1 = performance.now();
      await afterFn();
      afterMs += performance.now() - t1;

      const t0 = performance.now();
      await beforeFn();
      beforeMs += performance.now() - t0;
    }
  }

  const speedup = beforeMs / Math.max(afterMs, 0.001);
  console.log(
    `[WAVE4] ${label.padEnd(46)} before=${beforeMs.toFixed(2).padStart(8)}ms  after=${afterMs.toFixed(2).padStart(8)}ms  speedup=${speedup.toFixed(2).padStart(6)}x`,
  );
  return { beforeMs, afterMs, speedup };
}

it.skipIf(!process.env.QOOQI_WAVE4_BENCHMARK)(
  "benchmarks Wave 4 backend hot paths with before/after parity",
  async () => {
    // 1. Unified diff summarization (Diffs.ts)
    const largeLfDiff = buildLargeGitUnifiedDiff(120, 6, false);
    const largeCrlfDiff = buildLargeGitUnifiedDiff(120, 6, true);
    expect(Effect.runSync(parseCheckpointFilesFromUnifiedDiff(largeLfDiff))).toEqual(
      baselineParseCheckpointFilesFromUnifiedDiff(largeLfDiff),
    );
    expect(Effect.runSync(parseCheckpointFilesFromUnifiedDiff(largeCrlfDiff))).toEqual(
      baselineParseCheckpointFilesFromUnifiedDiff(largeCrlfDiff),
    );
    measureSyncPair(
      "Diffs: parseCheckpointFiles (120 files LF)",
      15,
      () => baselineParseCheckpointFilesFromUnifiedDiff(largeLfDiff),
      () => Effect.runSync(parseCheckpointFilesFromUnifiedDiff(largeLfDiff)),
    );
    measureSyncPair(
      "Diffs: parseCheckpointFiles (120 files CRLF)",
      15,
      () => baselineParseCheckpointFilesFromUnifiedDiff(largeCrlfDiff),
      () => Effect.runSync(parseCheckpointFilesFromUnifiedDiff(largeCrlfDiff)),
    );

    // 2. Git output stream collection (GitCore.ts)
    const gitStreamPayload = buildLargeGitUnifiedDiff(120, 6, false);
    const gitStreamKb = Math.round(Buffer.byteLength(gitStreamPayload, "utf8") / 1024);
    const gitChunks = buildChunks(gitStreamPayload, 64 * 1024);
    const gitInput = { operation: "bench", cwd: "/tmp", args: ["diff"] as const };
    const maxBytes = 10_000_000;

    const beforeNoLine = await Effect.runPromise(
      baselineCollectGitOutput(gitChunks, maxBytes, undefined, "error", "\n"),
    );
    const afterNoLine = await Effect.runPromise(
      collectGitOutput(
        gitInput,
        Stream.fromIterable(gitChunks),
        maxBytes,
        undefined,
        "error",
        "\n",
      ),
    );
    expect(afterNoLine).toEqual(beforeNoLine);

    await measureAsyncPair(
      `GitCore: collectGitOutput (no onLine, ${gitStreamKb}KB)`,
      10,
      () =>
        Effect.runPromise(baselineCollectGitOutput(gitChunks, maxBytes, undefined, "error", "\n")),
      () =>
        Effect.runPromise(
          collectGitOutput(
            gitInput,
            Stream.fromIterable(gitChunks),
            maxBytes,
            undefined,
            "error",
            "\n",
          ),
        ),
    );

    let beforeLineCount = 0;
    let afterLineCount = 0;
    await Effect.runPromise(
      baselineCollectGitOutput(
        gitChunks,
        maxBytes,
        () =>
          Effect.sync(() => {
            beforeLineCount += 1;
          }),
        "truncate",
        "\n",
      ),
    );
    await Effect.runPromise(
      collectGitOutput(
        gitInput,
        Stream.fromIterable(gitChunks),
        maxBytes,
        () =>
          Effect.sync(() => {
            afterLineCount += 1;
          }),
        "truncate",
        "\n",
      ),
    );
    expect(afterLineCount).toBe(beforeLineCount);

    await measureAsyncPair(
      `GitCore: collectGitOutput (with onLine, ${gitStreamKb}KB)`,
      6,
      () =>
        Effect.runPromise(
          baselineCollectGitOutput(gitChunks, maxBytes, () => Effect.void, "truncate", "\n"),
        ),
      () =>
        Effect.runPromise(
          collectGitOutput(
            gitInput,
            Stream.fromIterable(gitChunks),
            maxBytes,
            () => Effect.void,
            "truncate",
            "\n",
          ),
        ),
    );

    // 3. Git status/numstat/line-count parsing (gitStatusParsing.ts)
    const porcelainStdout = buildLargePorcelainV2Status(2_000);
    expect(parseGitStatusPorcelain(porcelainStdout)).toEqual(
      baselineParseGitStatusPorcelain(porcelainStdout),
    );
    measureSyncPair(
      "gitStatus: parseGitStatusPorcelain (2k files)",
      150,
      () => baselineParseGitStatusPorcelain(porcelainStdout),
      () => parseGitStatusPorcelain(porcelainStdout),
    );

    const numstatOutputs = buildLargeNumstatOutputs(2_000);
    expect(summarizeGitNumstatOutputs(numstatOutputs)).toEqual(
      baselineSummarizeGitNumstatOutputs(numstatOutputs),
    );
    measureSyncPair(
      "gitStatus: summarizeGitNumstatOutputs (2k)",
      60,
      () => baselineSummarizeGitNumstatOutputs(numstatOutputs),
      () => summarizeGitNumstatOutputs(numstatOutputs),
    );

    const textFileBytes = new TextEncoder().encode(
      "export const exampleLineOfSourceCode = 42; // comment\n".repeat(40_000),
    );
    expect(countTextFileLines(textFileBytes)).toBe(baselineCountTextFileLines(textFileBytes));
    measureSyncPair(
      "gitStatus: countTextFileLines (2.1MB text)",
      50,
      () => baselineCountTextFileLines(textFileBytes),
      () => countTextFileLines(textFileBytes),
    );

    // 4. Checkpointing history integration (historyIntegration.ts)
    const reflog = buildReflogFixture(1_000);
    expect(checkpointHeadTransitions(reflog.raw, reflog.from, reflog.to)).toEqual(
      baselineCheckpointHeadTransitions(reflog.raw, reflog.from, reflog.to),
    );
    measureSyncPair(
      "checkpoint: checkpointHeadTransitions (1k log)",
      80,
      () => baselineCheckpointHeadTransitions(reflog.raw, reflog.from, reflog.to),
      () => checkpointHeadTransitions(reflog.raw, reflog.from, reflog.to),
    );

    const rawDiffStdout = buildRawDiffFixture(2_000);
    expect(parseRawDiff(rawDiffStdout)).toEqual(baselineParseRawDiff(rawDiffStdout));
    measureSyncPair(
      "checkpoint: parseRawDiff (2k entries)",
      150,
      () => baselineParseRawDiff(rawDiffStdout),
      () => parseRawDiff(rawDiffStdout),
    );

    const nameOnlyStdout = buildNameOnlyFixture(2_000);
    expect(parseNameOnlyPaths(nameOnlyStdout)).toEqual(baselineParseNameOnlyPaths(nameOnlyStdout));
    measureSyncPair(
      "checkpoint: parseNameOnlyPaths (2k entries)",
      300,
      () => baselineParseNameOnlyPaths(nameOnlyStdout),
      () => parseNameOnlyPaths(nameOnlyStdout),
    );

    const commitRaw = [
      "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      "author Qooqi <qooqi@users.noreply.github.com> 1731456000 +0100",
      "committer Qooqi <qooqi@users.noreply.github.com> 1731456001 -0500",
      "",
      "Qooqi checkpoint ref=refs/qooqi/checkpoints/a/turn/1",
      "",
      `${CHECKPOINT_HEAD_TRAILER}: ${"a".repeat(40)}`,
      `Qooqi-Head-Reflog: ${"b".repeat(64)}`,
      "",
    ].join("\n");
    expect(parseCheckpointCommit(commitRaw)).toEqual(baselineParseCheckpointCommit(commitRaw));
    measureSyncPair(
      "checkpoint: parseCheckpointCommit (20k calls)",
      20_000,
      () => baselineParseCheckpointCommit(commitRaw),
      () => parseCheckpointCommit(commitRaw),
    );

    // 5. Git blame porcelain parsing (gitBlameParsing.ts)
    const blameStdout = [
      `${"1a2b3c4d".repeat(5)} 12 12 1`,
      "author Ada Lovelace",
      "author-mail <ada@example.com>",
      "author-time 1700000000",
      "author-tz +0100",
      "committer Someone Else",
      "committer-mail <else@example.com>",
      "committer-time 1700000005",
      "committer-tz +0100",
      "summary Teach the engine to count faster",
      `previous ${"9f8e7d6c".repeat(5)} src/engine.ts`,
      "filename src/engine.ts",
      `\t${"const total = count(items); ".repeat(20)}`,
      "",
    ].join("\n");
    expect(parseGitBlamePorcelain(blameStdout)).toEqual(
      baselineParseGitBlamePorcelain(blameStdout),
    );
    measureSyncPair(
      "gitBlame: parseGitBlamePorcelain (20k calls)",
      20_000,
      () => baselineParseGitBlamePorcelain(blameStdout),
      () => parseGitBlamePorcelain(blameStdout),
    );
  },
  120_000,
);
