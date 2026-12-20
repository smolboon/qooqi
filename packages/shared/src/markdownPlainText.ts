// FILE: markdownPlainText.ts
// Purpose: Reduces assistant Markdown to one line of readable plain text and caps it, so
//          notification bodies and thread list previews never show Markdown syntax.
// Layer: Shared runtime utility
//          markdownFirstLine and truncatePlainTextAtWord keep only a message's opening line
//          (a mate's notification reads as the start of its reply).
// Exports: markdownToPlainText, truncatePlainText, markdownFirstLine, truncatePlainTextAtWord

const PROTECTED_CODE_START = "";
const PROTECTED_CODE_END = "";
const PROTECTED_CODE_TOKEN_PATTERN = new RegExp(
  `${PROTECTED_CODE_START}(\\d+)${PROTECTED_CODE_END}`,
  "g",
);
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_NUMBER_MAP: ReadonlyMap<number, number> = new Map();
const MAX_MARKDOWN_REGEX_CACHE_ENTRIES = 64;

const FENCE_OPENING_PATTERN =
  /(^|\n)((?:[ \t]{0,3}(?:>[ \t]?|(?:[-+*]|\d{1,9}[.)])[ \t]+))*[ \t]{0,3})(`{3,}|~{3,})([^\r\n]*)\r?\n/g;
const MARKDOWN_ESCAPE_PATTERN = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const MARKDOWN_BACKTICKS_PATTERN = /`+/g;
const MARKDOWN_HEADING_OR_QUOTE_PATTERN = /^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?)/gm;
const MARKDOWN_LIST_MARKER_PATTERN = /^[ \t]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm;
const MARKDOWN_BOLD_STAR_PATTERN = /\*\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*\*/g;
const MARKDOWN_BOLD_UNDERSCORE_PATTERN =
  /(^|[^\p{L}\p{N}\p{M}_])__([^\s_\n](?:[^_\n]*[^\s_\n])?)__(?=$|[^\p{L}\p{N}\p{M}_])/gu;
const MARKDOWN_STRIKETHROUGH_PATTERN = /~~([^\s~\n](?:[^~\n]*[^\s~\n])?)~~/g;
const MARKDOWN_ITALIC_STAR_PATTERN =
  /(^|[^\p{L}\p{N}\p{M}_])\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*(?=$|[^\p{L}\p{N}\p{M}_])/gu;
const MARKDOWN_ITALIC_UNDERSCORE_PATTERN =
  /(^|[^\p{L}\p{N}\p{M}_])_([^\s_\n](?:[^_\n]*[^\s_\n])?)_(?=$|[^\p{L}\p{N}\p{M}_])/gu;
const MARKDOWN_WHITESPACE_RUN_PATTERN = /\s+/g;

const quotePrefixLinePatternCache = new Map<number, RegExp>();
const stripQuotePrefixPatternCache = new Map<number, RegExp>();
const closingFencePatternCache = new Map<string, RegExp>();

function getBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K, create: () => V): V {
  const cached = cache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  if (cache.size >= MAX_MARKDOWN_REGEX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  const value = create();
  cache.set(key, value);
  return value;
}

function getQuotePrefixLinePattern(quoteDepth: number): RegExp {
  return getBoundedCacheEntry(
    quotePrefixLinePatternCache,
    quoteDepth,
    () => new RegExp(`^(?:[ \\t]{0,3}>[ \\t]?){${quoteDepth}}`),
  );
}

function getStripQuotePrefixPattern(quoteDepth: number): RegExp {
  return getBoundedCacheEntry(
    stripQuotePrefixPatternCache,
    quoteDepth,
    () => new RegExp(`(^|\\n)(?:[ \\t]{0,3}>[ \\t]?){${quoteDepth}}`, "g"),
  );
}

function getClosingFencePattern(
  quoteDepth: number,
  fenceCharacter: string,
  fenceLength: number,
): RegExp {
  const key = `${quoteDepth}:${fenceCharacter}:${fenceLength}`;
  return getBoundedCacheEntry(
    closingFencePatternCache,
    key,
    () =>
      new RegExp(
        `(^|\\n)(?:[ \\t]{0,3}>[ \\t]?){${quoteDepth}}([ \\t]*)${fenceCharacter}{${fenceLength},}[ \\t]*\\r?(?=\\n|$)`,
        "g",
      ),
  );
}

function markdownColumnWidth(value: string): number {
  let columns = 0;
  for (let i = 0; i < value.length; i += 1) {
    columns = value.charCodeAt(i) === 9 ? columns + (4 - (columns % 4)) : columns + 1;
  }
  return columns;
}

function findMarkdownContainerBoundary(
  text: string,
  contentStart: number,
  quoteDepth: number,
  listContinuationIndent: number,
): number | null {
  if (quoteDepth === 0 && listContinuationIndent === 0) {
    return null;
  }

  const quotePattern = quoteDepth > 0 ? getQuotePrefixLinePattern(quoteDepth) : null;
  let lineStart = contentStart;

  while (lineStart < text.length) {
    const nextNewline = text.indexOf("\n", lineStart);
    const rawEnd = nextNewline === -1 ? text.length : nextNewline;
    const lineEnd = rawEnd > lineStart && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const line = text.slice(lineStart, lineEnd);
    const quoteMatch = quotePattern ? quotePattern.exec(line) : null;

    if (quoteDepth > 0 && !quoteMatch) {
      return lineStart;
    }

    const content = quoteMatch ? line.slice(quoteMatch[0].length) : line;
    if (listContinuationIndent > 0 && content.trim().length > 0) {
      let indentEnd = 0;
      while (indentEnd < content.length) {
        const code = content.charCodeAt(indentEnd);
        if (code === 32 || code === 9) indentEnd += 1;
        else break;
      }
      if (markdownColumnWidth(content.slice(0, indentEnd)) < listContinuationIndent) {
        return lineStart;
      }
    }

    if (nextNewline === -1) {
      break;
    }
    lineStart = nextNewline + 1;
  }

  return null;
}

function protectMarkdownFencedBlocks(text: string, protect: (content: string) => string): string {
  if (!text.includes("```") && !text.includes("~~~")) {
    return text;
  }
  FENCE_OPENING_PATTERN.lastIndex = 0;
  let result = "";
  let cursor = 0;
  let openingMatch: RegExpExecArray | null;

  while ((openingMatch = FENCE_OPENING_PATTERN.exec(text)) !== null) {
    const linePrefix = openingMatch[1] ?? "";
    const containerPrefix = openingMatch[2] ?? "";
    const fence = openingMatch[3] ?? "";
    const info = openingMatch[4] ?? "";
    const fenceCharacter = fence[0]!;

    // Backticks are not valid inside a backtick fence's info string. Treat
    // such a line as prose so same-line multi-backtick code remains inline.
    if (fenceCharacter === "`" && info.includes("`")) {
      continue;
    }

    let quoteDepth = 0;
    for (let i = 0; i < containerPrefix.length; i += 1) {
      if (containerPrefix.charCodeAt(i) === 62) quoteDepth += 1;
    }
    const prefixWithoutBlockquotes =
      quoteDepth > 0 ? containerPrefix.replace(/[ \t]{0,3}>[ \t]?/g, "") : containerPrefix;
    const listContinuationIndent = /(?:[-+*]|\d{1,9}[.)])[ \t]+/.test(prefixWithoutBlockquotes)
      ? markdownColumnWidth(prefixWithoutBlockquotes)
      : 0;
    const closingPattern = getClosingFencePattern(quoteDepth, fenceCharacter, fence.length);
    closingPattern.lastIndex = FENCE_OPENING_PATTERN.lastIndex;
    let closingMatch: RegExpExecArray | null = null;
    let closingCandidate: RegExpExecArray | null;
    const minimumClosingIndent = listContinuationIndent;
    const maximumClosingIndent = listContinuationIndent + 3;

    while ((closingCandidate = closingPattern.exec(text)) !== null) {
      const closingColumns = markdownColumnWidth(closingCandidate[2] ?? "");
      if (closingColumns >= minimumClosingIndent && closingColumns <= maximumClosingIndent) {
        closingMatch = closingCandidate;
        break;
      }
    }
    const containerBoundary = findMarkdownContainerBoundary(
      text,
      FENCE_OPENING_PATTERN.lastIndex,
      quoteDepth,
      listContinuationIndent,
    );
    const boundaryPrecedesClosing =
      containerBoundary !== null &&
      (closingMatch === null || containerBoundary < closingMatch.index);
    const effectiveClosingMatch = boundaryPrecedesClosing ? null : closingMatch;
    const contentEnd = boundaryPrecedesClosing
      ? containerBoundary
      : (effectiveClosingMatch?.index ?? text.length);
    const rawContent = text.slice(FENCE_OPENING_PATTERN.lastIndex, contentEnd);
    let content = rawContent;
    if (quoteDepth > 0) {
      const stripQuotePattern = getStripQuotePrefixPattern(quoteDepth);
      stripQuotePattern.lastIndex = 0;
      content = rawContent.replace(stripQuotePattern, "$1");
    }

    result += text.slice(cursor, openingMatch.index);
    result += linePrefix;
    result += protect(content);

    if (!effectiveClosingMatch) {
      cursor = contentEnd;
      if (containerBoundary === null) {
        break;
      }
      FENCE_OPENING_PATTERN.lastIndex = cursor;
      continue;
    }

    cursor = closingPattern.lastIndex;
    FENCE_OPENING_PATTERN.lastIndex = cursor;
  }

  return cursor === 0 ? text : result + text.slice(cursor);
}

function protectMarkdownEscapes(text: string, protect: (content: string) => string): string {
  if (!text.includes("\\")) {
    return text;
  }
  MARKDOWN_ESCAPE_PATTERN.lastIndex = 0;
  return text.replace(MARKDOWN_ESCAPE_PATTERN, (_match, punctuation: string) =>
    protect(punctuation),
  );
}

function protectMarkdownInlineCode(text: string, protect: (content: string) => string): string {
  let index = text.indexOf("`");
  if (index === -1) {
    return text;
  }

  const runs: Array<{ start: number; end: number; length: number }> = [];
  const len = text.length;
  while (index !== -1) {
    const start = index;
    while (index < len && text.charCodeAt(index) === 96) {
      index += 1;
    }
    runs.push({ start, end: index, length: index - start });
    index = text.indexOf("`", index);
  }

  if (runs.length < 2) {
    return text;
  }

  const nextMatchingRun = Array.from<number | undefined>({ length: runs.length });
  const nextRunByLength = new Map<number, number>();

  for (let runIndex = runs.length - 1; runIndex >= 0; runIndex -= 1) {
    const run = runs[runIndex];
    if (!run) {
      continue;
    }
    nextMatchingRun[runIndex] = nextRunByLength.get(run.length);
    nextRunByLength.set(run.length, runIndex);
  }

  let result = "";
  let cursor = 0;
  let runIndex = 0;

  while (runIndex < runs.length) {
    const openingRun = runs[runIndex];
    const closingRunIndex = nextMatchingRun[runIndex];
    if (!openingRun || closingRunIndex === undefined) {
      runIndex += 1;
      continue;
    }
    const closingRun = runs[closingRunIndex];
    if (!closingRun) {
      runIndex += 1;
      continue;
    }

    result += text.slice(cursor, openingRun.start);
    result += protect(text.slice(openingRun.end, closingRun.start));
    cursor = closingRun.end;
    runIndex = closingRunIndex + 1;
  }

  return cursor === 0 ? text : result + text.slice(cursor);
}

const IDENTITY_RESTORE = (value: string): string => value;

function protectMarkdownCode(text: string): {
  protectedText: string;
  restore: (value: string) => string;
} {
  const segments: string[] = [];
  const protect = (content: string): string => {
    const token = `${PROTECTED_CODE_START}${segments.length}${PROTECTED_CODE_END}`;
    segments.push(content);
    return token;
  };

  const protectedBlocks = protectMarkdownFencedBlocks(text, protect);
  const protectedEscapes = protectMarkdownEscapes(protectedBlocks, protect);
  const protectedText = protectMarkdownInlineCode(protectedEscapes, protect);

  return {
    protectedText,
    restore:
      segments.length === 0
        ? IDENTITY_RESTORE
        : (value) =>
            value.replace(
              PROTECTED_CODE_TOKEN_PATTERN,
              (_match, index: string) => segments[Number(index)] ?? "",
            ),
  };
}

function buildMatchingMarkdownDelimiters(
  text: string,
  openCode: number,
  closeCode: number,
): ReadonlyMap<number, number> {
  const openingIndexes: number[] = [];
  const matches = new Map<number, number>();
  const len = text.length;

  for (let index = 0; index < len; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 92) {
      index += 1;
      continue;
    }
    if (code === openCode) {
      openingIndexes.push(index);
      continue;
    }
    if (code === closeCode) {
      const openingIndex = openingIndexes.pop();
      if (openingIndex !== undefined) {
        matches.set(openingIndex, index);
      }
    }
  }

  return matches;
}

function normalizeMarkdownReferenceLabel(label: string): string {
  return label.trim().replace(MARKDOWN_WHITESPACE_RUN_PATTERN, " ").toLowerCase();
}

const MARKDOWN_REFERENCE_DEFINITION_PATTERN =
  /^[ \t]{0,3}\[([^\]\n]+)\]:[ \t]*(?:<[^<>\r\n]*>|[^\s<>]+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*$/gm;

function collectMarkdownReferenceLabels(text: string): ReadonlySet<string> {
  if (!text.includes("]:")) {
    return EMPTY_STRING_SET;
  }
  const labels = new Set<string>();

  for (const match of text.matchAll(MARKDOWN_REFERENCE_DEFINITION_PATTERN)) {
    const label = match[1];
    if (label) {
      labels.add(normalizeMarkdownReferenceLabel(label));
    }
  }
  return labels;
}

function removeMarkdownReferenceDefinitions(text: string): string {
  if (!text.includes("]:")) {
    return text;
  }
  return text.replace(MARKDOWN_REFERENCE_DEFINITION_PATTERN, "");
}

function stripMarkdownLinks(text: string, referenceLabels: ReadonlySet<string>): string {
  let bracketIndex = text.indexOf("[");
  if (bracketIndex === -1) {
    return text;
  }
  const labelMatches = buildMatchingMarkdownDelimiters(text, 91, 93);
  if (labelMatches.size === 0) {
    return text;
  }
  const destinationMatches = text.includes("(")
    ? buildMatchingMarkdownDelimiters(text, 40, 41)
    : EMPTY_NUMBER_MAP;
  const hasReferences = referenceLabels.size > 0;
  let result = "";
  let cursor = 0;

  while (bracketIndex !== -1) {
    const labelCloseIndex = labelMatches.get(bracketIndex);
    if (labelCloseIndex === undefined) {
      bracketIndex = text.indexOf("[", bracketIndex + 1);
      continue;
    }

    const isImage = bracketIndex > cursor && text.charCodeAt(bracketIndex - 1) === 33;
    const tokenStart = isImage ? bracketIndex - 1 : bracketIndex;
    const destinationOpenIndex = labelCloseIndex + 1;
    const nextCode =
      destinationOpenIndex < text.length ? text.charCodeAt(destinationOpenIndex) : -1;

    if (nextCode === 40) {
      const destinationCloseIndex = destinationMatches.get(destinationOpenIndex);
      if (destinationCloseIndex === undefined) {
        bracketIndex = text.indexOf("[", bracketIndex + 1);
        continue;
      }

      if (tokenStart > cursor) {
        result += text.slice(cursor, tokenStart);
      }
      result += isImage ? " " : text.slice(bracketIndex + 1, labelCloseIndex);
      cursor = destinationCloseIndex + 1;
      bracketIndex = text.indexOf("[", cursor);
      continue;
    }

    if (!hasReferences) {
      bracketIndex = text.indexOf("[", bracketIndex + 1);
      continue;
    }

    const label = text.slice(bracketIndex + 1, labelCloseIndex);
    if (nextCode === 91) {
      const referenceCloseIndex = labelMatches.get(destinationOpenIndex);
      if (referenceCloseIndex === undefined) {
        bracketIndex = text.indexOf("[", bracketIndex + 1);
        continue;
      }
      const explicitReference = text.slice(destinationOpenIndex + 1, referenceCloseIndex);
      const reference = explicitReference.length > 0 ? explicitReference : label;
      if (!referenceLabels.has(normalizeMarkdownReferenceLabel(reference))) {
        bracketIndex = text.indexOf("[", bracketIndex + 1);
        continue;
      }

      if (tokenStart > cursor) {
        result += text.slice(cursor, tokenStart);
      }
      result += isImage ? " " : label;
      cursor = referenceCloseIndex + 1;
      bracketIndex = text.indexOf("[", cursor);
      continue;
    }

    if (!referenceLabels.has(normalizeMarkdownReferenceLabel(label))) {
      bracketIndex = text.indexOf("[", bracketIndex + 1);
      continue;
    }

    if (tokenStart > cursor) {
      result += text.slice(cursor, tokenStart);
    }
    result += isImage ? " " : label;
    cursor = labelCloseIndex + 1;
    bracketIndex = text.indexOf("[", cursor);
  }

  if (cursor === 0) {
    return text;
  }
  return cursor < text.length ? result + text.slice(cursor) : result;
}

/**
 * Rich assistant output as one line of readable text: code and escapes stay literal while their
 * markup goes, links keep their label, images drop out, list items become " · " separators, and
 * every run of whitespace (newlines included) collapses to one space. Returns "" when nothing
 * readable is left.
 */
export function markdownToPlainText(markdown: string): string {
  return plainTextResolvingReferences(markdown, null);
}

/**
 * markdownToPlainText, with reference links and images resolved against `referenceLabels` (the
 * labels a whole message defines) when they are given, else against `markdown`'s own definitions.
 */
function plainTextResolvingReferences(
  markdown: string,
  referenceLabels: ReadonlySet<string> | null,
): string {
  const { protectedText, restore } = protectMarkdownCode(markdown);
  const labels = referenceLabels ?? collectMarkdownReferenceLabels(protectedText);
  const withoutReferenceDefinitions = removeMarkdownReferenceDefinitions(protectedText);
  let cleaned = stripMarkdownLinks(withoutReferenceDefinitions, labels);
  if (cleaned.includes("`")) {
    cleaned = cleaned.replace(MARKDOWN_BACKTICKS_PATTERN, "");
  }
  if (cleaned.includes("#") || cleaned.includes(">")) {
    cleaned = cleaned.replace(MARKDOWN_HEADING_OR_QUOTE_PATTERN, "");
  }
  cleaned = cleaned.replace(MARKDOWN_LIST_MARKER_PATTERN, " · ");
  if (cleaned.includes("*")) {
    cleaned = cleaned.replace(MARKDOWN_BOLD_STAR_PATTERN, "$1");
  }
  if (cleaned.includes("_")) {
    cleaned = cleaned.replace(MARKDOWN_BOLD_UNDERSCORE_PATTERN, "$1$2");
  }
  if (cleaned.includes("~")) {
    cleaned = cleaned.replace(MARKDOWN_STRIKETHROUGH_PATTERN, "$1");
  }
  if (cleaned.includes("*")) {
    cleaned = cleaned.replace(MARKDOWN_ITALIC_STAR_PATTERN, "$1$2");
  }
  if (cleaned.includes("_")) {
    cleaned = cleaned.replace(MARKDOWN_ITALIC_UNDERSCORE_PATTERN, "$1$2");
  }
  return restore(cleaned).trim().replace(MARKDOWN_WHITESPACE_RUN_PATTERN, " ");
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Grapheme boundaries are found only in this many code units before the cut, which covers
// any real cluster (long emoji ZWJ sequences included) without segmenting the whole text.
const GRAPHEME_CUT_WINDOW = 64;

/**
 * Caps `text` at `maxLength` UTF-16 code units, the trailing "…" included. The cut lands on a
 * grapheme boundary, so an emoji, flag or accented letter is never split.
 */
export function truncatePlainText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  const budget = maxLength - 1;
  const windowStart = Math.max(0, budget - GRAPHEME_CUT_WINDOW);
  // One code point past the budget decides whether a boundary falls exactly on it.
  const window = text.slice(windowStart, budget + 2);
  let end = windowStart;
  for (const { index } of graphemeSegmenter.segment(window)) {
    const boundary = windowStart + index;
    if (boundary > budget) {
      break;
    }
    end = boundary;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

const FENCE_LINE = /^[ \t]{0,3}(`{3,}|~{3,})/;
// Lines that carry no prose of their own: thematic breaks, setext underlines, table rows,
// reference definitions and HTML comments.
const NON_PROSE_LINE =
  /^[ \t]{0,3}(?:(?:[-*_][ \t]*){3,}|=+[ \t]*|\|.*|\[[^\]]+\]:[ \t]*\S.*|<!--.*)$/;

/**
 * The first line of prose in `markdown` as plain text: code blocks, rules and tables are
 * skipped, and a list item loses its bullet. Reference links and images resolve against the
 * whole message's definitions, so a line holding only an image is skipped too. Empty when the
 * message has no prose line.
 */
export function markdownFirstLine(markdown: string): string {
  // Definitions inside code are not definitions, so they are read with the code protected —
  // lazily, only if a candidate prose line actually contains a `[` that could reference one.
  let referenceLabels: ReadonlySet<string> | null = null;
  const getReferenceLabels = (): ReadonlySet<string> => {
    if (referenceLabels !== null) {
      return referenceLabels;
    }
    referenceLabels = markdown.includes("]:")
      ? collectMarkdownReferenceLabels(protectMarkdownCode(markdown).protectedText)
      : EMPTY_STRING_SET;
    return referenceLabels;
  };
  let fence: string | null = null;
  const len = markdown.length;
  let lineStart = 0;
  while (lineStart <= len) {
    const newlineIndex = markdown.indexOf("\n", lineStart);
    const rawEnd = newlineIndex === -1 ? len : newlineIndex;
    const lineEnd =
      rawEnd > lineStart && markdown.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const rawLine = markdown.slice(lineStart, lineEnd);
    const fenceMatch = FENCE_LINE.exec(rawLine);
    if (fence !== null) {
      if (fenceMatch && fenceMatch[1]!.startsWith(fence)) fence = null;
    } else if (fenceMatch) {
      fence = fenceMatch[1]!;
    } else if (rawLine.trim().length > 0 && !NON_PROSE_LINE.test(rawLine)) {
      const labels = rawLine.includes("[") ? getReferenceLabels() : EMPTY_STRING_SET;
      const line = plainTextResolvingReferences(rawLine, labels).replace(/^·\s*/, "");
      if (line.length > 0) return line;
    }
    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }
  return "";
}

const SENTENCE_END = /[.!?。！？](?=\s)/g;

/**
 * Caps `text` at `maxLength` where it reads well: after the last whole sentence that keeps at
 * least half the room, else at the last word boundary past 60% of it (ending in "…"), else at
 * a grapheme boundary.
 */
export function truncatePlainTextAtWord(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  let sentenceEnd = -1;
  for (const match of text.slice(0, maxLength + 1).matchAll(SENTENCE_END)) {
    sentenceEnd = match.index + 1;
  }
  if (sentenceEnd >= maxLength * 0.5) {
    return text.slice(0, sentenceEnd);
  }
  const budget = maxLength - 1;
  const lastSpace = text.slice(0, budget + 1).search(/\s\S*$/);
  if (lastSpace >= maxLength * 0.6) {
    return `${text.slice(0, lastSpace).replace(/[\s,;:—–-]+$/u, "")}…`;
  }
  return truncatePlainText(text, maxLength);
}
