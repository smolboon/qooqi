import type { GitBlameLineResult } from "@qooqi/contracts";

// Object IDs are 40 hex characters for SHA-1 repositories and 64 for SHA-256.
const BLAME_HEADER_PATTERN = /^([0-9a-f]{40,64}) \d+ \d+(?: \d+)?$/;
const UNCOMMITTED_SHA_PATTERN = /^0{40,64}$/;
const SHORT_SHA_LENGTH = 7;

const AUTHOR_MAIL_PREFIX = "author-mail ";
const AUTHOR_TIME_PREFIX = "author-time ";
const AUTHOR_PREFIX = "author ";
const SUMMARY_PREFIX = "summary ";

const CHAR_TAB = 9;
const CHAR_A = 97;
const CHAR_S = 115;

function stripAngleBrackets(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1).trim() : trimmed;
}

function formatUnixSecondsAsIso(value: string): string {
  const seconds = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(seconds)) return "";
  // Git can emit timestamps outside JavaScript's supported Date range; guard so
  // a single exotic commit cannot fail the whole blame request.
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "";
}

export function parseGitBlamePorcelain(stdout: string): GitBlameLineResult | null {
  let sha: string | null = null;
  let author = "";
  let authorEmail = "";
  let authorTime = "";
  let summary = "";

  const len = stdout.length;
  let pos = 0;
  while (pos < len) {
    const nl = stdout.indexOf("\n", pos);
    const end = nl < 0 ? len : nl;
    const lineLen = end - pos;

    if (lineLen > 0 && stdout.charCodeAt(pos) === CHAR_TAB) {
      break;
    }

    if (sha === null) {
      sha = BLAME_HEADER_PATTERN.exec(stdout.slice(pos, end))?.[1] ?? null;
    } else if (lineLen > 0) {
      const firstChar = stdout.charCodeAt(pos);
      if (firstChar === CHAR_A) {
        if (lineLen >= AUTHOR_MAIL_PREFIX.length && stdout.startsWith(AUTHOR_MAIL_PREFIX, pos)) {
          authorEmail = stripAngleBrackets(stdout.slice(pos + AUTHOR_MAIL_PREFIX.length, end));
        } else if (
          lineLen >= AUTHOR_TIME_PREFIX.length &&
          stdout.startsWith(AUTHOR_TIME_PREFIX, pos)
        ) {
          authorTime = formatUnixSecondsAsIso(stdout.slice(pos + AUTHOR_TIME_PREFIX.length, end));
        } else if (lineLen >= AUTHOR_PREFIX.length && stdout.startsWith(AUTHOR_PREFIX, pos)) {
          author = stdout.slice(pos + AUTHOR_PREFIX.length, end).trim();
        }
      } else if (
        firstChar === CHAR_S &&
        lineLen >= SUMMARY_PREFIX.length &&
        stdout.startsWith(SUMMARY_PREFIX, pos)
      ) {
        summary = stdout.slice(pos + SUMMARY_PREFIX.length, end).trim();
      }
    }

    if (nl < 0) break;
    pos = nl + 1;
  }

  if (sha === null) return null;

  const uncommitted = UNCOMMITTED_SHA_PATTERN.test(sha);
  return {
    sha,
    shortSha: uncommitted ? "" : sha.slice(0, SHORT_SHA_LENGTH),
    author,
    authorEmail,
    authorTime,
    summary: uncommitted ? "" : summary,
    uncommitted,
  };
}
