type GitWorkingTreeFileStat = {
  readonly path: string;
  readonly insertions: number;
  readonly deletions: number;
};

type MutableGitWorkingTreeFileStat = {
  readonly path: string;
  insertions: number;
  deletions: number;
};

type GitWorkingTreeStatSummary = {
  readonly files: ReadonlyArray<GitWorkingTreeFileStat>;
  readonly insertions: number;
  readonly deletions: number;
};

interface ParsedGitStatusPorcelain {
  readonly branch: string | null;
  readonly upstreamRef: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly hasWorkingTreeChanges: boolean;
  readonly hasTrackedDeletion: boolean;
  readonly hasUntrackedDirectory: boolean;
  readonly changedFilesWithoutNumstat: ReadonlySet<string>;
  readonly untrackedFilesWithoutNumstat: ReadonlySet<string>;
}

const BRANCH_AB_PATTERN = /^\+(\d+)\s+-(\d+)$/;
const REFS_HEADS_PREFIX = "refs/heads/";
const BRANCH_HEAD_PREFIX = "# branch.head ";
const BRANCH_UPSTREAM_PREFIX = "# branch.upstream ";
const BRANCH_AB_PREFIX = "# branch.ab ";

const CHAR_SPACE = 32;
const CHAR_BANG = 33;
const CHAR_HASH = 35;
const CHAR_MINUS = 45;
const CHAR_SLASH = 47;
const CHAR_ZERO = 48;
const CHAR_ONE = 49;
const CHAR_TWO = 50;
const CHAR_QUESTION = 63;
const CHAR_UPPER_D = 68;
const CHAR_LOWER_U = 117;

function parseBranchAb(value: string): { ahead: number; behind: number } {
  const match = BRANCH_AB_PATTERN.exec(value);
  if (!match) return { ahead: 0, behind: 0 };
  return {
    ahead: Number(match[1] ?? "0"),
    behind: Number(match[2] ?? "0"),
  };
}

export function normalizeConfiguredMergeBranch(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const normalized = trimmed.startsWith(REFS_HEADS_PREFIX)
    ? trimmed.slice(REFS_HEADS_PREFIX.length)
    : trimmed;
  return normalized.length > 0 ? normalized : null;
}

function parseNumstatCount(source: string, start: number, end: number): number {
  if (end <= start) return 0;
  const len = end - start;
  if (len === 1 && source.charCodeAt(start) === CHAR_MINUS) {
    return 0;
  }
  if (len <= 15) {
    let value = 0;
    let index = start;
    while (index < end) {
      const digit = source.charCodeAt(index) - CHAR_ZERO;
      if (digit < 0 || digit > 9) {
        const parsed = Number.parseInt(source.slice(start, end), 10);
        return Number.isFinite(parsed) ? parsed : 0;
      }
      value = value * 10 + digit;
      index += 1;
    }
    return value;
  }
  const parsed = Number.parseInt(source.slice(start, end), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function summarizeGitNumstatOutputs(
  outputs: ReadonlyArray<string>,
): GitWorkingTreeStatSummary {
  const fileStatMap = new Map<string, MutableGitWorkingTreeFileStat>();
  let insertions = 0;
  let deletions = 0;

  for (const output of outputs) {
    const len = output.length;
    let pos = 0;
    while (pos < len) {
      const nulIndex = output.indexOf("\0", pos);
      const end = nulIndex < 0 ? len : nulIndex;
      let nextPos = nulIndex < 0 ? len : nulIndex + 1;

      if (end > pos) {
        const firstTab = output.indexOf("\t", pos);
        if (firstTab >= 0 && firstTab < end) {
          const secondTab = output.indexOf("\t", firstTab + 1);
          if (secondTab >= 0 && secondTab < end) {
            let filePath = "";
            if (secondTab + 1 < end) {
              filePath = output.slice(secondTab + 1, end);
            } else if (nulIndex >= 0) {
              // Rename record format: "<add>\t<del>\t\0<oldPath>\0<newPath>\0".
              const oldPathEnd = output.indexOf("\0", nulIndex + 1);
              if (oldPathEnd < 0) {
                break;
              }
              const newPathStart = oldPathEnd + 1;
              const newPathNul = output.indexOf("\0", newPathStart);
              const newPathEnd = newPathNul < 0 ? len : newPathNul;
              nextPos = newPathNul < 0 ? len : newPathNul + 1;
              if (newPathEnd > newPathStart) {
                filePath = output.slice(newPathStart, newPathEnd);
              }
            }

            if (filePath.length > 0) {
              const added = parseNumstatCount(output, pos, firstTab);
              const deleted = parseNumstatCount(output, firstTab + 1, secondTab);
              insertions += added;
              deletions += deleted;
              const existing = fileStatMap.get(filePath);
              if (existing !== undefined) {
                existing.insertions += added;
                existing.deletions += deleted;
              } else {
                fileStatMap.set(filePath, {
                  path: filePath,
                  insertions: added,
                  deletions: deleted,
                });
              }
            }
          }
        }
      }

      if (nulIndex < 0) break;
      pos = nextPos;
    }
  }

  const files = Array.from(fileStatMap.values()).toSorted((left, right) =>
    left.path.localeCompare(right.path),
  );

  return { files, insertions, deletions };
}

function slicePorcelainPathAfterFields(
  stdout: string,
  start: number,
  end: number,
  fieldCount: number,
): string | null {
  let offset = start;
  for (let field = 0; field < fieldCount; field += 1) {
    const spaceIndex = stdout.indexOf(" ", offset);
    if (spaceIndex < 0 || spaceIndex >= end) return null;
    offset = spaceIndex + 1;
  }
  return offset < end ? stdout.slice(offset, end) : null;
}

export function parseGitStatusPorcelain(stdout: string): ParsedGitStatusPorcelain {
  let branch: string | null = null;
  let upstreamRef: string | null = null;
  let aheadCount = 0;
  let behindCount = 0;
  let hasWorkingTreeChanges = false;
  let hasTrackedDeletion = false;
  let hasUntrackedDirectory = false;
  const changedFilesWithoutNumstat = new Set<string>();
  const untrackedFilesWithoutNumstat = new Set<string>();

  const len = stdout.length;
  let pos = 0;
  while (pos < len) {
    const nulIndex = stdout.indexOf("\0", pos);
    const end = nulIndex < 0 ? len : nulIndex;
    let nextPos = nulIndex < 0 ? len : nulIndex + 1;

    if (end > pos) {
      const c0 = stdout.charCodeAt(pos);
      if (c0 === CHAR_HASH) {
        const recordLen = end - pos;
        if (recordLen >= BRANCH_HEAD_PREFIX.length && stdout.startsWith(BRANCH_HEAD_PREFIX, pos)) {
          const value = stdout.slice(pos + BRANCH_HEAD_PREFIX.length, end).trim();
          branch = value.startsWith("(") ? null : value;
        } else if (
          recordLen >= BRANCH_UPSTREAM_PREFIX.length &&
          stdout.startsWith(BRANCH_UPSTREAM_PREFIX, pos)
        ) {
          const value = stdout.slice(pos + BRANCH_UPSTREAM_PREFIX.length, end).trim();
          upstreamRef = value.length > 0 ? value : null;
        } else if (
          recordLen >= BRANCH_AB_PREFIX.length &&
          stdout.startsWith(BRANCH_AB_PREFIX, pos)
        ) {
          const value = stdout.slice(pos + BRANCH_AB_PREFIX.length, end).trim();
          const parsed = parseBranchAb(value);
          aheadCount = parsed.ahead;
          behindCount = parsed.behind;
        }
      } else {
        hasWorkingTreeChanges = true;
        const hasSecondSpace = pos + 1 < end && stdout.charCodeAt(pos + 1) === CHAR_SPACE;
        if (hasSecondSpace) {
          if (c0 === CHAR_ONE) {
            if (
              !hasTrackedDeletion &&
              ((pos + 2 < end && stdout.charCodeAt(pos + 2) === CHAR_UPPER_D) ||
                (pos + 3 < end && stdout.charCodeAt(pos + 3) === CHAR_UPPER_D))
            ) {
              hasTrackedDeletion = true;
            }
            const filePath = slicePorcelainPathAfterFields(stdout, pos, end, 8);
            if (filePath !== null) {
              changedFilesWithoutNumstat.add(filePath);
            }
          } else if (c0 === CHAR_TWO) {
            if (
              !hasTrackedDeletion &&
              ((pos + 2 < end && stdout.charCodeAt(pos + 2) === CHAR_UPPER_D) ||
                (pos + 3 < end && stdout.charCodeAt(pos + 3) === CHAR_UPPER_D))
            ) {
              hasTrackedDeletion = true;
            }
            const filePath = slicePorcelainPathAfterFields(stdout, pos, end, 9);
            if (filePath !== null) {
              changedFilesWithoutNumstat.add(filePath);
            }
            if (nulIndex >= 0) {
              // Skip the following NUL-terminated rename/copy source path.
              const skippedNul = stdout.indexOf("\0", nulIndex + 1);
              if (skippedNul < 0) {
                break;
              }
              nextPos = skippedNul + 1;
            }
          } else if (c0 === CHAR_QUESTION) {
            if (pos + 2 < end) {
              const filePath = stdout.slice(pos + 2, end);
              changedFilesWithoutNumstat.add(filePath);
              untrackedFilesWithoutNumstat.add(filePath);
              if (stdout.charCodeAt(end - 1) === CHAR_SLASH) {
                hasUntrackedDirectory = true;
              }
            }
          } else if (c0 === CHAR_BANG) {
            if (pos + 2 < end) {
              changedFilesWithoutNumstat.add(stdout.slice(pos + 2, end));
            }
          } else if (c0 === CHAR_LOWER_U) {
            const filePath = slicePorcelainPathAfterFields(stdout, pos, end, 10);
            if (filePath !== null) {
              changedFilesWithoutNumstat.add(filePath);
            }
          }
        }
      }
    }

    if (nulIndex < 0) break;
    pos = nextPos;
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

export function countTextFileLines(contents: Uint8Array): number {
  const len = contents.length;
  if (len === 0) return 0;

  if (len < 64) {
    let lineFeeds = 0;
    for (let index = 0; index < len; index += 1) {
      const byte = contents[index]!;
      if (byte === 0) {
        return 0;
      }
      if (byte === 10) {
        lineFeeds += 1;
      }
    }
    return contents[len - 1] === 10 ? lineFeeds : lineFeeds + 1;
  }

  const buffer = Buffer.isBuffer(contents)
    ? contents
    : Buffer.from(contents.buffer, contents.byteOffset, contents.byteLength);
  if (buffer.indexOf(0) !== -1) {
    return 0;
  }

  let lineFeeds = 0;
  let index = buffer.indexOf(10);
  while (index !== -1) {
    lineFeeds += 1;
    index = buffer.indexOf(10, index + 1);
  }

  return buffer[len - 1] === 10 ? lineFeeds : lineFeeds + 1;
}
