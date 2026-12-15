// GFM rejects an entire table when the delimiter row's cell count differs from
// the header row's, so the block falls back to a paragraph — and there soft line
// breaks render as spaces, collapsing the table into one run-on wall of pipes.
// Models emit this malformation regularly (e.g. a three-column header over a
// `|---|---|` delimiter), so before rendering we repair the delimiter row to the
// header's cell count: pad missing cells with `---`, drop extras. Only the
// delimiter row is ever rewritten; header and body rows stay byte-for-byte.

const DELIMITER_CELL_REGEX = /^:?-+:?$/;
const CODE_FENCE_REGEX = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CHAR_SPACE = 32;
const CHAR_TAB = 9;
const CHAR_CR = 13;
const CHAR_HYPHEN = 45;
const CHAR_COLON = 58;
const CHAR_BACKSLASH = 92;
const CHAR_BACKTICK = 96;
const CHAR_PIPE = 124;
const CHAR_TILDE = 126;

type FenceState = { readonly marker: string; readonly length: number };

function matchCodeFence(line: string): (FenceState & { readonly info: string }) | null {
  let start = 0;
  const maxIndent = Math.min(3, line.length);
  while (start < maxIndent && line.charCodeAt(start) === CHAR_SPACE) {
    start += 1;
  }
  if (start + 2 >= line.length) {
    return null;
  }
  const firstCode = line.charCodeAt(start);
  if (firstCode !== CHAR_BACKTICK && firstCode !== CHAR_TILDE) {
    return null;
  }
  const match = CODE_FENCE_REGEX.exec(line);
  if (!match) {
    return null;
  }
  const delimiter = match[1] ?? "";
  return {
    marker: delimiter[0] ?? "`",
    length: delimiter.length,
    info: (match[2] ?? "").trim(),
  };
}

function leadingIndentWidth(line: string): number {
  let width = 0;
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (code === CHAR_SPACE) {
      width += 1;
    } else if (code === CHAR_TAB) {
      width += 4;
    } else {
      break;
    }
  }
  return width;
}

// Fast zero-allocation prefilter: a GFM delimiter row can only contain `|`, `-`, `:`, and whitespace
// (plus must contain at least one `|` and one `-`). Skips 99% of pipe-bearing prose & table rows.
function isCandidateDelimiterLine(line: string): boolean {
  let hasPipe = false;
  let hasHyphen = false;
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (code === CHAR_HYPHEN) {
      hasHyphen = true;
    } else if (code === CHAR_PIPE) {
      hasPipe = true;
    } else if (
      code === CHAR_COLON ||
      code === CHAR_SPACE ||
      code === CHAR_TAB ||
      code === CHAR_CR
    ) {
      continue;
    } else if (code > 127) {
      // Allow non-ASCII whitespace to fall through to exact cell parsing.
      continue;
    } else {
      return false;
    }
  }
  return hasPipe && hasHyphen;
}

// Splits a table row into cells the way GFM does: any unescaped pipe divides
// cells (even inside inline code — GFM requires `\|` there too), and the
// leading/trailing pipes do not delimit extra empty cells.
function splitRowCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) {
    return null;
  }
  const cells: string[] = [];
  const startOffset = trimmed.charCodeAt(0) === CHAR_PIPE ? 1 : 0;
  let cellStart = startOffset;
  for (let index = startOffset; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index);
    if (code === CHAR_BACKSLASH && trimmed.charCodeAt(index + 1) === CHAR_PIPE) {
      index += 1;
      continue;
    }
    if (code === CHAR_PIPE) {
      cells.push(trimmed.slice(cellStart, index));
      cellStart = index + 1;
    }
  }
  cells.push(trimmed.slice(cellStart));
  if (cells.length > 1 && cells[cells.length - 1] === "") {
    cells.pop();
  }
  return cells.length > 0 ? cells : null;
}

function parseDelimiterCells(line: string): string[] | null {
  if (!isCandidateDelimiterLine(line)) {
    return null;
  }
  const cells = splitRowCells(line);
  if (!cells) {
    return null;
  }
  const trimmedCells = cells.map((cell) => cell.trim());
  return trimmedCells.every((cell) => DELIMITER_CELL_REGEX.test(cell)) ? trimmedCells : null;
}

export function repairMarkdownTableDelimiters(value: string): string {
  if (!value.includes("|") || !value.includes("-")) {
    return value;
  }

  const lines = value.split("\n");
  let repaired = false;
  let fence: FenceState | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fenceMatch = matchCodeFence(line);
    if (fence) {
      // A closing fence uses the same marker, at least the opening length, and
      // carries no info string.
      if (
        fenceMatch &&
        fenceMatch.marker === fence.marker &&
        fenceMatch.length >= fence.length &&
        fenceMatch.info === ""
      ) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = { marker: fenceMatch.marker, length: fenceMatch.length };
      continue;
    }

    if (index === 0 || leadingIndentWidth(line) >= 4) {
      continue;
    }
    const delimiterCells = parseDelimiterCells(line);
    if (!delimiterCells) {
      continue;
    }

    const header = lines[index - 1] ?? "";
    // Indented code, blockquotes, and delimiter-shaped headers are not the
    // header row of a table this delimiter belongs to.
    if (leadingIndentWidth(header) >= 4 || header.trimStart().startsWith(">")) {
      continue;
    }
    const headerCells = splitRowCells(header);
    if (
      !headerCells ||
      headerCells.every((cell) => DELIMITER_CELL_REGEX.test(cell.trim())) ||
      headerCells.length === delimiterCells.length
    ) {
      continue;
    }
    // Only the first row of a block can be a table header: a pipe-delimited
    // line above means `header` is a body row of an ongoing table (or part of
    // a pipe-heavy paragraph) and this dashed line is content, not a delimiter.
    const preceding = index >= 2 ? (lines[index - 2] ?? "") : "";
    if (preceding.trim() !== "" && preceding.includes("|")) {
      continue;
    }

    const rebuiltCells = delimiterCells.slice(0, headerCells.length);
    while (rebuiltCells.length < headerCells.length) {
      rebuiltCells.push("---");
    }
    const indent = line.slice(0, line.length - line.trimStart().length);
    lines[index] = `${indent}| ${rebuiltCells.join(" | ")} |`;
    repaired = true;
  }

  return repaired ? lines.join("\n") : value;
}
