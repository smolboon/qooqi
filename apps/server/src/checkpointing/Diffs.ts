// FILE: Diffs.ts
// Purpose: Parses unified diffs into checkpoint file summaries.
// Layer: Server checkpointing helper
// Exports: checkpoint file parser used by capture and provider live-diff ingestion

import type { OrchestrationCheckpointFile } from "@qooqi/contracts";
import { Effect } from "effect";

type MutableCheckpointFile = {
  path: string;
  kind: string;
  additions: number;
  deletions: number;
};

interface HunkHeaderCounts {
  readonly deletionCount: number;
  readonly additionCount: number;
}

const COMMIT_BOUNDARY_LINE_RE = /^From [a-f0-9]+ .+$/;
const GIT_DIFF_HEADER_RE = /^diff --git (?:"a\/(.+?)"|a\/(.+?)) (?:"b\/(.+?)"|b\/(.+?))$/;
const GIT_FILENAME_HEADER_RE = /^(---|\+\+\+)\s+[ab]\/([^\t\r\n]+)/;
const UNIFIED_FILENAME_HEADER_RE = /^(---|\+\+\+)\s+([^\t\r\n]+)/;

const CHAR_TAB = 9;
const CHAR_CR = 13;
const CHAR_SPACE = 32;
const CHAR_PLUS = 43;
const CHAR_COMMA = 44;
const CHAR_MINUS = 45;
const CHAR_ZERO = 48;
const CHAR_AT = 64;
const CHAR_BACKSLASH = 92;
const CHAR_D = 100;
const CHAR_N = 110;
const CHAR_R = 114;
const CHAR_S = 115;

function readNonNegativeInt(
  source: string,
  start: number,
  end: number,
): { readonly value: number; readonly nextIndex: number } | null {
  let index = start;
  let value = 0;
  while (index < end) {
    const digit = source.charCodeAt(index) - CHAR_ZERO;
    if (digit < 0 || digit > 9) break;
    value = value * 10 + digit;
    index += 1;
  }
  if (index === start) return null;
  return { value, nextIndex: index };
}

function parseHunkHeaderCounts(
  source: string,
  lineStart: number,
  lineEnd: number,
): HunkHeaderCounts | null {
  if (lineEnd - lineStart < 10) return null;
  if (
    source.charCodeAt(lineStart) !== CHAR_AT ||
    source.charCodeAt(lineStart + 1) !== CHAR_AT ||
    source.charCodeAt(lineStart + 2) !== CHAR_SPACE ||
    source.charCodeAt(lineStart + 3) !== CHAR_MINUS
  ) {
    return null;
  }

  let index = lineStart + 4;
  const delStart = readNonNegativeInt(source, index, lineEnd);
  if (delStart === null) return null;
  index = delStart.nextIndex;

  let deletionCount = 1;
  if (index < lineEnd && source.charCodeAt(index) === CHAR_COMMA) {
    const delCount = readNonNegativeInt(source, index + 1, lineEnd);
    if (delCount === null) return null;
    deletionCount = delCount.value;
    index = delCount.nextIndex;
  }

  if (
    index + 1 >= lineEnd ||
    source.charCodeAt(index) !== CHAR_SPACE ||
    source.charCodeAt(index + 1) !== CHAR_PLUS
  ) {
    return null;
  }
  index += 2;

  const addStart = readNonNegativeInt(source, index, lineEnd);
  if (addStart === null) return null;
  index = addStart.nextIndex;

  let additionCount = 1;
  if (index < lineEnd && source.charCodeAt(index) === CHAR_COMMA) {
    const addCount = readNonNegativeInt(source, index + 1, lineEnd);
    if (addCount === null) return null;
    additionCount = addCount.value;
    index = addCount.nextIndex;
  }

  if (
    index + 2 >= lineEnd ||
    source.charCodeAt(index) !== CHAR_SPACE ||
    source.charCodeAt(index + 1) !== CHAR_AT ||
    source.charCodeAt(index + 2) !== CHAR_AT
  ) {
    return null;
  }

  return { deletionCount, additionCount };
}

function mergeFileSummary(
  filesByPath: Map<string, MutableCheckpointFile>,
  path: string,
  kind: string,
  additions: number,
  deletions: number,
): void {
  const existing = filesByPath.get(path);
  if (existing !== undefined) {
    existing.kind = kind;
    existing.additions += additions;
    existing.deletions += deletions;
    return;
  }
  filesByPath.set(path, { path, kind, additions, deletions });
}

function sectionHasGitDiffHeader(
  source: string,
  sectionStart: number,
  sectionEnd: number,
): boolean {
  if (sectionEnd - sectionStart >= 10 && source.startsWith("diff --git", sectionStart)) {
    return true;
  }
  const index = source.indexOf("\ndiff --git", sectionStart);
  return index !== -1 && index + 11 <= sectionEnd;
}

function isUnifiedDiffHeaderLine(
  source: string,
  lineStart: number,
  lineEnd: number,
  markerCode: number,
): boolean {
  if (lineEnd - lineStart < 5) return false;
  if (
    source.charCodeAt(lineStart) !== markerCode ||
    source.charCodeAt(lineStart + 1) !== markerCode ||
    source.charCodeAt(lineStart + 2) !== markerCode
  ) {
    return false;
  }
  const separator = source.charCodeAt(lineStart + 3);
  if (separator !== CHAR_SPACE && separator !== CHAR_TAB) return false;
  for (let index = lineStart + 4; index < lineEnd; index += 1) {
    const code = source.charCodeAt(index);
    if (code !== CHAR_SPACE && code !== CHAR_TAB) {
      return true;
    }
  }
  return false;
}

function summarizeGitDiffSection(
  source: string,
  sectionStart: number,
  sectionEnd: number,
  filesByPath: Map<string, MutableCheckpointFile>,
): void {
  let hasFile = false;
  let name = "";
  let kind = "modified";
  let additions = 0;
  let deletions = 0;
  let inHeader = false;
  let inHunk = false;
  let hunkExpectedAdd = 0;
  let hunkExpectedDel = 0;
  let hunkParsedAdd = 0;
  let hunkParsedDel = 0;

  let lineStart = sectionStart;
  while (lineStart < sectionEnd) {
    const nl = source.indexOf("\n", lineStart);
    const hasNewline = nl !== -1 && nl < sectionEnd;
    const nextLineStart = hasNewline ? nl + 1 : sectionEnd;
    const firstChar = source.charCodeAt(lineStart);

    // Hot path: hunk body lines never start with "diff --git" or "@@ " and
    // only depend on their leading prefix character, so avoid CRLF trimming
    // and substring slicing while scanning hunk contents.
    if (inHunk) {
      if (firstChar === CHAR_SPACE) {
        if (hunkParsedAdd < hunkExpectedAdd || hunkParsedDel < hunkExpectedDel) {
          hunkParsedAdd += 1;
          hunkParsedDel += 1;
        } else {
          inHunk = false;
        }
        lineStart = nextLineStart;
        continue;
      }
      if (firstChar === CHAR_PLUS) {
        if (hunkParsedAdd < hunkExpectedAdd || hunkParsedDel < hunkExpectedDel) {
          hunkParsedAdd += 1;
          additions += 1;
        } else {
          inHunk = false;
        }
        lineStart = nextLineStart;
        continue;
      }
      if (firstChar === CHAR_MINUS) {
        if (hunkParsedAdd < hunkExpectedAdd || hunkParsedDel < hunkExpectedDel) {
          hunkParsedDel += 1;
          deletions += 1;
        } else {
          inHunk = false;
        }
        lineStart = nextLineStart;
        continue;
      }
      if (firstChar === CHAR_BACKSLASH) {
        lineStart = nextLineStart;
        continue;
      }
    }

    const rawLineEnd = hasNewline ? nl : sectionEnd;
    const lineEnd =
      hasNewline && rawLineEnd > lineStart && source.charCodeAt(rawLineEnd - 1) === CHAR_CR
        ? rawLineEnd - 1
        : rawLineEnd;
    const lineLen = lineEnd - lineStart;

    if (firstChar === CHAR_D && lineLen >= 10 && source.startsWith("diff --git", lineStart)) {
      if (hasFile) {
        mergeFileSummary(filesByPath, name, kind, additions, deletions);
      }
      hasFile = true;
      name = "";
      kind = "modified";
      additions = 0;
      deletions = 0;
      inHeader = true;
      inHunk = false;
      hunkExpectedAdd = 0;
      hunkExpectedDel = 0;
      hunkParsedAdd = 0;
      hunkParsedDel = 0;

      const headerMatch = GIT_DIFF_HEADER_RE.exec(source.slice(lineStart, lineEnd).trim());
      if (headerMatch !== null) {
        const prevName = headerMatch[1] ?? headerMatch[2];
        const nextName = headerMatch[3] ?? headerMatch[4];
        if (prevName !== undefined && nextName !== undefined) {
          name = nextName.trim();
        }
      }
      lineStart = nextLineStart;
      continue;
    }

    if (!hasFile) {
      lineStart = nextLineStart;
      continue;
    }

    if (
      firstChar === CHAR_AT &&
      lineLen >= 3 &&
      source.charCodeAt(lineStart + 1) === CHAR_AT &&
      source.charCodeAt(lineStart + 2) === CHAR_SPACE
    ) {
      const counts = parseHunkHeaderCounts(source, lineStart, lineEnd);
      if (counts !== null) {
        inHeader = false;
        inHunk = true;
        hunkExpectedAdd = counts.additionCount;
        hunkExpectedDel = counts.deletionCount;
        hunkParsedAdd = 0;
        hunkParsedDel = 0;
      } else if (!inHeader) {
        inHunk = false;
      }
      lineStart = nextLineStart;
      continue;
    }

    if (inHeader) {
      if (lineLen > 0) {
        if (firstChar === CHAR_MINUS || firstChar === CHAR_PLUS) {
          if (
            lineLen >= 4 &&
            source.charCodeAt(lineStart + 1) === firstChar &&
            source.charCodeAt(lineStart + 2) === firstChar
          ) {
            const fileMatch = GIT_FILENAME_HEADER_RE.exec(source.slice(lineStart, lineEnd));
            if (fileMatch !== null) {
              const fileName = fileMatch[2]!;
              if (fileName !== "/dev/null") {
                name = fileName.trim();
              }
            }
          }
        } else if (
          firstChar === CHAR_N &&
          lineLen >= 13 &&
          source.startsWith("new file mode", lineStart)
        ) {
          kind = "added";
        } else if (
          firstChar === CHAR_D &&
          lineLen >= 17 &&
          source.startsWith("deleted file mode", lineStart)
        ) {
          kind = "deleted";
        } else if (
          firstChar === CHAR_S &&
          lineLen >= 16 &&
          source.startsWith("similarity index", lineStart)
        ) {
          kind = "renamed";
        } else if (
          firstChar === CHAR_R &&
          lineLen >= 10 &&
          source.startsWith("rename to ", lineStart)
        ) {
          name = source.slice(lineStart + 10, lineEnd).trim();
        }
      }
    } else if (inHunk && hunkParsedAdd >= hunkExpectedAdd && hunkParsedDel >= hunkExpectedDel) {
      inHunk = false;
    }

    lineStart = nextLineStart;
  }

  if (hasFile) {
    mergeFileSummary(filesByPath, name, kind, additions, deletions);
  }
}

function summarizeRawUnifiedDiffSection(
  source: string,
  sectionStart: number,
  sectionEnd: number,
  filesByPath: Map<string, MutableCheckpointFile>,
): void {
  let hasFile = false;
  let name = "";
  let prevName: string | undefined;
  let additions = 0;
  let deletions = 0;
  let inHeader = false;
  let inHunk = false;
  let hunkExpectedAdd = 0;
  let hunkExpectedDel = 0;
  let hunkParsedAdd = 0;
  let hunkParsedDel = 0;
  let remainingDel = 0;
  let remainingAdd = 0;

  let lineStart = sectionStart;
  while (lineStart < sectionEnd) {
    const nl = source.indexOf("\n", lineStart);
    const hasNewline = nl !== -1 && nl < sectionEnd;
    const rawLineEnd = hasNewline ? nl : sectionEnd;
    const lineEnd =
      hasNewline && rawLineEnd > lineStart && source.charCodeAt(rawLineEnd - 1) === CHAR_CR
        ? rawLineEnd - 1
        : rawLineEnd;
    const nextLineStart = hasNewline ? nl + 1 : sectionEnd;
    const lineLen = lineEnd - lineStart;

    if (
      remainingDel <= 0 &&
      remainingAdd <= 0 &&
      isUnifiedDiffHeaderLine(source, lineStart, lineEnd, CHAR_MINUS) &&
      nextLineStart < sectionEnd
    ) {
      const nl2 = source.indexOf("\n", nextLineStart);
      const hasNewline2 = nl2 !== -1 && nl2 < sectionEnd;
      const rawLineEnd2 = hasNewline2 ? nl2 : sectionEnd;
      const lineEnd2 =
        hasNewline2 && rawLineEnd2 > nextLineStart && source.charCodeAt(rawLineEnd2 - 1) === CHAR_CR
          ? rawLineEnd2 - 1
          : rawLineEnd2;

      if (isUnifiedDiffHeaderLine(source, nextLineStart, lineEnd2, CHAR_PLUS)) {
        if (hasFile) {
          const kind = prevName !== undefined && name !== prevName ? "renamed" : "modified";
          mergeFileSummary(filesByPath, name, kind, additions, deletions);
        }
        hasFile = true;
        name = "";
        prevName = undefined;
        additions = 0;
        deletions = 0;
        inHeader = true;
        inHunk = false;
        hunkExpectedAdd = 0;
        hunkExpectedDel = 0;
        hunkParsedAdd = 0;
        hunkParsedDel = 0;

        const oldMatch = UNIFIED_FILENAME_HEADER_RE.exec(source.slice(lineStart, lineEnd));
        if (oldMatch !== null && oldMatch[2] !== "/dev/null") {
          const oldName = oldMatch[2]!.trim();
          prevName = oldName;
          name = oldName;
        }
        const newMatch = UNIFIED_FILENAME_HEADER_RE.exec(source.slice(nextLineStart, lineEnd2));
        if (newMatch !== null && newMatch[2] !== "/dev/null") {
          name = newMatch[2]!.trim();
        }

        lineStart = hasNewline2 ? nl2 + 1 : sectionEnd;
        continue;
      }
    }

    if (!hasFile) {
      lineStart = nextLineStart;
      continue;
    }

    if (
      lineLen >= 3 &&
      source.charCodeAt(lineStart) === CHAR_AT &&
      source.charCodeAt(lineStart + 1) === CHAR_AT &&
      source.charCodeAt(lineStart + 2) === CHAR_SPACE
    ) {
      const counts = parseHunkHeaderCounts(source, lineStart, lineEnd);
      if (counts !== null) {
        if (remainingDel <= 0 && remainingAdd <= 0) {
          remainingDel = counts.deletionCount;
          remainingAdd = counts.additionCount;
        }
        inHeader = false;
        inHunk = true;
        hunkExpectedAdd = counts.additionCount;
        hunkExpectedDel = counts.deletionCount;
        hunkParsedAdd = 0;
        hunkParsedDel = 0;
      } else if (!inHeader) {
        inHunk = false;
      }
      lineStart = nextLineStart;
      continue;
    }

    const firstChar = lineLen > 0 ? source.charCodeAt(lineStart) : -1;
    if (remainingDel > 0 || remainingAdd > 0) {
      if (firstChar === CHAR_SPACE) {
        if (remainingDel > 0) remainingDel -= 1;
        if (remainingAdd > 0) remainingAdd -= 1;
      } else if (firstChar === CHAR_MINUS) {
        if (remainingDel > 0) remainingDel -= 1;
      } else if (firstChar === CHAR_PLUS) {
        if (remainingAdd > 0) remainingAdd -= 1;
      }
    }

    if (inHunk) {
      if (
        hunkParsedAdd >= hunkExpectedAdd &&
        hunkParsedDel >= hunkExpectedDel &&
        firstChar !== CHAR_BACKSLASH
      ) {
        inHunk = false;
      } else if (firstChar === CHAR_PLUS) {
        hunkParsedAdd += 1;
        additions += 1;
      } else if (firstChar === CHAR_MINUS) {
        hunkParsedDel += 1;
        deletions += 1;
      } else if (firstChar === CHAR_SPACE) {
        hunkParsedAdd += 1;
        hunkParsedDel += 1;
      }
    } else if (inHeader && (firstChar === CHAR_MINUS || firstChar === CHAR_PLUS)) {
      if (
        lineLen >= 4 &&
        source.charCodeAt(lineStart + 1) === firstChar &&
        source.charCodeAt(lineStart + 2) === firstChar
      ) {
        const match = UNIFIED_FILENAME_HEADER_RE.exec(source.slice(lineStart, lineEnd));
        if (match !== null && match[2] !== "/dev/null") {
          const parsedName = match[2]!.trim();
          if (match[1] === "---") {
            prevName = parsedName;
            name = parsedName;
          } else {
            name = parsedName;
          }
        }
      }
    }

    lineStart = nextLineStart;
  }

  if (hasFile) {
    const kind = prevName !== undefined && name !== prevName ? "renamed" : "modified";
    mergeFileSummary(filesByPath, name, kind, additions, deletions);
  }
}

function summarizePatchSection(
  source: string,
  sectionStart: number,
  sectionEnd: number,
  filesByPath: Map<string, MutableCheckpointFile>,
): void {
  if (sectionHasGitDiffHeader(source, sectionStart, sectionEnd)) {
    summarizeGitDiffSection(source, sectionStart, sectionEnd, filesByPath);
  } else {
    summarizeRawUnifiedDiffSection(source, sectionStart, sectionEnd, filesByPath);
  }
}

function collectCommitSectionStarts(source: string): number[] {
  const starts: number[] = [0];
  let searchPos = 0;
  while (searchPos < source.length) {
    const nlFrom = source.indexOf("\nFrom ", searchPos);
    if (nlFrom === -1) break;
    const candidateStart = nlFrom + 1;
    const nl = source.indexOf("\n", candidateStart);
    const rawEnd = nl === -1 ? source.length : nl;
    const lineEnd =
      nl !== -1 && rawEnd > candidateStart && source.charCodeAt(rawEnd - 1) === CHAR_CR
        ? rawEnd - 1
        : rawEnd;
    if (COMMIT_BOUNDARY_LINE_RE.test(source.slice(candidateStart, lineEnd))) {
      starts.push(candidateStart);
    }
    searchPos = nl === -1 ? source.length : nl;
  }
  return starts;
}

/**
 * Parses unified diffs into checkpoint file summaries in a single streaming
 * pass without allocating per-line AST arrays or running diff similarity
 * alignment.
 */
export function parseCheckpointFilesFromUnifiedDiff(
  diff: string,
): Effect.Effect<OrchestrationCheckpointFile[]> {
  return Effect.sync(() => {
    const trimmed = diff.trim();
    if (trimmed.length === 0) {
      return [];
    }

    const filesByPath = new Map<string, MutableCheckpointFile>();
    if (trimmed.startsWith("From ") || trimmed.includes("\nFrom ")) {
      const starts = collectCommitSectionStarts(trimmed);
      for (let index = 0; index < starts.length; index += 1) {
        const start = starts[index]!;
        const end = index + 1 < starts.length ? starts[index + 1]! : trimmed.length;
        summarizePatchSection(trimmed, start, end, filesByPath);
      }
    } else {
      summarizePatchSection(trimmed, 0, trimmed.length, filesByPath);
    }

    return Array.from(filesByPath.values()).toSorted((left, right) =>
      left.path.localeCompare(right.path),
    );
  });
}
