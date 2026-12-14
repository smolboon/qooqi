// FILE: historyIntegration.ts
// Purpose: Pure helpers that separate a turn's own edits from history it only checked out.
// Layer: Checkpointing utilities.
// Exports: checkpoint HEAD trailer helpers and `git diff -z` parsers used by CheckpointStore.

import { createHash } from "node:crypto";

/** Checkpoints record the HEAD and its reflog anchor at capture time. */
export const CHECKPOINT_HEAD_TRAILER = "Qooqi-Head";
const CHECKPOINT_REFLOG_TRAILER = "Qooqi-Head-Reflog";
const CHECKPOINT_HEAD_PREFIX = `${CHECKPOINT_HEAD_TRAILER}: `;
const CHECKPOINT_REFLOG_PREFIX = `${CHECKPOINT_REFLOG_TRAILER}: `;
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REFLOG_ANCHOR = /^[0-9a-f]{64}$/;
// Disjoint per-record alternation (\0 vs 40/64-hex OID terminated by \0 or $)
// validates the whole reflog in linear time without backtracking or per-record
// slice/match allocations.
const NUL = "\0";
const REFLOG_STREAM_PATTERN = new RegExp(
  `^(?:${NUL}|[0-9a-f]{40}(?:[0-9a-f]{24})?\\tHEAD@\\{[0-9]+ [+-][0-9]{4}\\}\\t[^${NUL}\\r\\n\\u2028\\u2029]*(?:${NUL}|$))*$`,
);

const CHAR_TAB = 9;
const CHAR_COLON = 58;
const CHAR_SPACE = 32;

export function formatCheckpointHeadTrailer(headCommit: string, reflogEntry?: string): string {
  const head = `${CHECKPOINT_HEAD_TRAILER}: ${headCommit}`;
  return reflogEntry === undefined
    ? head
    : `${head}\n${CHECKPOINT_REFLOG_TRAILER}: ${checkpointReflogAnchor(reflogEntry)}`;
}

export function checkpointReflogAnchor(entry: string): string {
  return createHash("sha256").update(entry, "utf8").digest("hex");
}

export interface CheckpointCommitMetadata {
  /** HEAD at capture time; null for legacy checkpoints and unborn branches. */
  readonly head: string | null;
  readonly reflogAnchor?: string;
}

/** Reads the HEAD and reflog anchor from the checkpoint commit message. */
export function parseCheckpointCommit(raw: string): CheckpointCommitMetadata {
  const separator = raw.indexOf("\n\n");
  if (separator === -1) {
    return { head: null };
  }

  let head: string | null = null;
  let reflogAnchor: string | undefined;
  const len = raw.length;
  let pos = separator + 2;

  while (pos < len) {
    const nl = raw.indexOf("\n", pos);
    const end = nl < 0 ? len : nl;
    const lineLen = end - pos;

    if (lineLen >= CHECKPOINT_HEAD_PREFIX.length && raw.startsWith(CHECKPOINT_HEAD_PREFIX, pos)) {
      const value = raw.slice(pos + CHECKPOINT_HEAD_PREFIX.length, end).trim();
      head = OBJECT_ID.test(value) ? value : null;
    } else if (
      lineLen >= CHECKPOINT_REFLOG_PREFIX.length &&
      raw.startsWith(CHECKPOINT_REFLOG_PREFIX, pos)
    ) {
      const value = raw.slice(pos + CHECKPOINT_REFLOG_PREFIX.length, end).trim();
      reflogAnchor = REFLOG_ANCHOR.test(value) ? value : undefined;
    }

    if (nl < 0) break;
    pos = nl + 1;
  }

  return reflogAnchor === undefined ? { head } : { head, reflogAnchor };
}

/** A reflog operation attesting how existing history entered the working branch. */
export interface IntegratedHistoryTip {
  readonly commit: string;
  readonly kind: "direct" | "incoming";
}

interface HeadReflogEntry {
  readonly head: string;
  readonly action: string;
  readonly anchor: string;
}

/** Reject incomplete or ambiguous slices instead of treating dates as provenance. */
export function checkpointHeadTransitions(
  raw: string,
  from: CheckpointCommitMetadata,
  to: CheckpointCommitMetadata,
): HeadReflogEntry[] | null {
  if (!from.reflogAnchor || !to.reflogAnchor || !from.head || !to.head) return null;
  if (!REFLOG_STREAM_PATTERN.test(raw)) return null;

  const fromHead = from.head;
  const toHead = to.head;
  const fromHeadLen = fromHead.length;
  const toHeadLen = toHead.length;
  const fromFirstChar = fromHead.charCodeAt(0);
  const toFirstChar = toHead.charCodeAt(0);
  const fromAnchor = from.reflogAnchor;
  const toAnchor = to.reflogAnchor;

  // Flat offset pairs [start, end] avoid allocating slices, match arrays, or
  // SHA-256 digests for reflog entries outside the returned transition slice.
  const offsets: number[] = [];
  let entryCount = 0;
  let startIndex = -1;
  let endIndex = -1;
  let startCount = 0;
  let endCount = 0;
  let startAnchor: string | undefined;
  let endAnchor: string | undefined;

  const len = raw.length;
  let pos = 0;
  while (pos < len) {
    const nulIndex = raw.indexOf("\0", pos);
    const end = nulIndex < 0 ? len : nulIndex;

    if (end > pos) {
      const c0 = raw.charCodeAt(pos);
      const matchesFromHead =
        c0 === fromFirstChar &&
        pos + fromHeadLen < end &&
        raw.charCodeAt(pos + fromHeadLen) === CHAR_TAB &&
        raw.startsWith(fromHead, pos);
      const matchesToHead =
        c0 === toFirstChar &&
        pos + toHeadLen < end &&
        raw.charCodeAt(pos + toHeadLen) === CHAR_TAB &&
        raw.startsWith(toHead, pos);

      if (matchesFromHead || matchesToHead) {
        const anchor = checkpointReflogAnchor(raw.slice(pos, end));
        if (matchesFromHead && anchor === fromAnchor) {
          startCount += 1;
          if (startCount > 1) return null;
          startIndex = entryCount;
          startAnchor = anchor;
        }
        if (matchesToHead && anchor === toAnchor) {
          endCount += 1;
          if (endCount > 1) return null;
          endIndex = entryCount;
          endAnchor = anchor;
        }
      }

      offsets.push(pos, end);
      entryCount += 1;
    }

    if (nulIndex < 0) break;
    pos = nulIndex + 1;
  }

  if (startCount !== 1 || endCount !== 1 || startIndex <= endIndex) {
    return null;
  }

  const result: HeadReflogEntry[] = [];
  for (let index = startIndex; index >= endIndex; index -= 1) {
    const base = index * 2;
    const start = offsets[base]!;
    const end = offsets[base + 1]!;
    const tab1 = raw.indexOf("\t", start);
    const tab2 = raw.indexOf("\t", tab1 + 1);
    const anchor =
      index === startIndex
        ? startAnchor!
        : index === endIndex
          ? endAnchor!
          : checkpointReflogAnchor(raw.slice(start, end));
    result.push({
      head: raw.slice(start, tab1),
      action: raw.slice(tab2 + 1, end),
      anchor,
    });
  }
  return result;
}

export interface RawDiffEntry {
  readonly path: string;
  readonly sourceMode: string;
  readonly sourceObject: string;
  /** Git status letter; "A" means the path did not exist in the source tree. */
  readonly status: string;
}

/** Parses `git diff --raw -z --no-renames --no-abbrev` output. */
export function parseRawDiff(stdout: string): RawDiffEntry[] {
  const entries: RawDiffEntry[] = [];
  const len = stdout.length;
  let pos = 0;

  while (pos < len) {
    const metaNul = stdout.indexOf("\0", pos);
    if (metaNul < 0) break;

    const pathStart = metaNul + 1;
    const pathNul = stdout.indexOf("\0", pathStart);
    const pathEnd = pathNul < 0 ? len : pathNul;

    if (pathEnd > pathStart && metaNul > pos && stdout.charCodeAt(pos) === CHAR_COLON) {
      const modeStart = pos + 1;
      const space1 = stdout.indexOf(" ", modeStart);
      if (space1 > modeStart && space1 < metaNul) {
        const space2 = stdout.indexOf(" ", space1 + 1);
        if (space2 >= 0 && space2 < metaNul) {
          const objectStart = space2 + 1;
          const space3 = stdout.indexOf(" ", objectStart);
          if (space3 > objectStart && space3 < metaNul) {
            const space4 = stdout.indexOf(" ", space3 + 1);
            if (
              space4 >= 0 &&
              space4 + 1 < metaNul &&
              stdout.charCodeAt(space4 + 1) !== CHAR_SPACE
            ) {
              entries.push({
                path: stdout.slice(pathStart, pathEnd),
                sourceMode: stdout.slice(modeStart, space1),
                sourceObject: stdout.slice(objectStart, space3),
                status: stdout.charAt(space4 + 1),
              });
            }
          }
        }
      }
    }

    if (pathNul < 0) break;
    pos = pathNul + 1;
  }

  return entries;
}

/** Parses `git diff --name-only -z` output. */
export function parseNameOnlyPaths(stdout: string): Set<string> {
  const paths = new Set<string>();
  const len = stdout.length;
  let pos = 0;

  while (pos < len) {
    const nulIndex = stdout.indexOf("\0", pos);
    const end = nulIndex < 0 ? len : nulIndex;
    if (end > pos) {
      paths.add(stdout.slice(pos, end));
    }
    if (nulIndex < 0) break;
    pos = nulIndex + 1;
  }

  return paths;
}

/**
 * Splits repeated argument groups into commands that stay well under the
 * Windows command-line limit (32,767 characters) regardless of path count.
 */
export function chunkArgumentGroups(
  groups: ReadonlyArray<ReadonlyArray<string>>,
  maxCharacters = 8_000,
): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let length = 0;
  for (const group of groups) {
    const groupLength = group.reduce((total, arg) => total + arg.length + 3, 0);
    if (current.length > 0 && length + groupLength > maxCharacters) {
      chunks.push(current);
      current = [];
      length = 0;
    }
    current.push(...group);
    length += groupLength;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
