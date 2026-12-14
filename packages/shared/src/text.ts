// FILE: text.ts
// Purpose: Small, dependency-free text helpers shared across server and web so
// repeated string semantics (count pluralization, etc.) live in one place.
// Layer: Shared runtime utility
// Exports: normalizeLineEndings, pluralize, nonEmptyTrimmed, splitsSurrogatePair, stripTerminalControlSequences, unicodeSafeEndOffset

// Workspace text buffers use LF; retain the separate on-disk format metadata
// when this representation is used for editing or comparison.
export function normalizeLineEndings(contents: string): string {
  if (!contents.includes("\r")) return contents;
  return contents.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

// Reports whether a UTF-16 offset falls between the high and low surrogate of
// one Unicode code point. JavaScript string lengths and slice offsets count
// UTF-16 code units, so bounded text must account for this boundary explicitly.
export function splitsSurrogatePair(text: string, offsetChars: number): boolean {
  if (offsetChars <= 0 || offsetChars >= text.length) return false;
  const previousCodeUnit = text.charCodeAt(offsetChars - 1);
  const nextCodeUnit = text.charCodeAt(offsetChars);
  return (
    previousCodeUnit >= 0xd800 &&
    previousCodeUnit <= 0xdbff &&
    nextCodeUnit >= 0xdc00 &&
    nextCodeUnit <= 0xdfff
  );
}

// Keeps a prefix within its existing UTF-16 budget without leaving an
// unpaired high surrogate at the end. At most one code unit is removed.
export function unicodeSafeEndOffset(text: string, requestedEndOffsetChars: number): number {
  return splitsSurrogatePair(text, requestedEndOffsetChars)
    ? requestedEndOffsetChars - 1
    : requestedEndOffsetChars;
}

// Normalizes an optional string to "present and meaningful" or absent.
//
// `??` only falls back on null/undefined, so a blank or whitespace-only string
// slips through every `a ?? b ?? fallback` chain. That matters because many
// contract fields are `TrimmedNonEmptyString`: a `""` satisfies TypeScript but
// is rejected by the schema at the boundary, and branded `makeUnsafe`
// constructors validate without normalizing, so an untrimmed value throws.
// Use this wherever a string travels from provider output into a command.
export function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// Matches a CSI sequence starting at `start` (ESC '[' or 0x9B) and returns the
// exclusive end offset, or -1 if no complete CSI sequence begins at `start`.
function matchCsiEnd(value: string, start: number): number {
  const len = value.length;
  const first = value.charCodeAt(start);
  let i: number;
  if (first === 0x1b) {
    if (start + 1 >= len || value.charCodeAt(start + 1) !== 0x5b) return -1;
    i = start + 2;
  } else if (first === 0x9b) {
    i = start + 1;
  } else {
    return -1;
  }
  while (i < len) {
    const code = value.charCodeAt(i);
    if (code >= 0x30 && code <= 0x3f) {
      i += 1;
    } else {
      break;
    }
  }
  while (i < len) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code <= 0x2f) {
      i += 1;
    } else {
      break;
    }
  }
  if (i < len) {
    const finalCode = value.charCodeAt(i);
    if (finalCode >= 0x40 && finalCode <= 0x7e) {
      return i + 1;
    }
  }
  return -1;
}

// Matches an OSC sequence starting at `start` (ESC ']' or 0x9D) and returns the
// exclusive end offset, or -1 if no complete OSC sequence begins at `start`.
// Nested CSI sequences inside an OSC body are skipped transparently so single-pass
// scanning matches stripping CSI before OSC.
function matchOscEnd(value: string, start: number): number {
  const len = value.length;
  const first = value.charCodeAt(start);
  let i: number;
  if (first === 0x1b) {
    if (start + 1 >= len || value.charCodeAt(start + 1) !== 0x5d) return -1;
    i = start + 2;
  } else if (first === 0x9d) {
    i = start + 1;
  } else {
    return -1;
  }
  while (i < len) {
    const code = value.charCodeAt(i);
    if (code === 0x07 || code === 0x9c) {
      return i + 1;
    }
    if (code === 0x1b) {
      if (i + 1 < len && value.charCodeAt(i + 1) === 0x5c) {
        return i + 2;
      }
      const nestedCsiEnd = matchCsiEnd(value, i);
      if (nestedCsiEnd > 0) {
        i = nestedCsiEnd;
        continue;
      }
      return -1;
    }
    i += 1;
  }
  return -1;
}

// Removes actual terminal control sequences while preserving ordinary brackets
// and visible text between separate OSC controls (including hyperlink labels).
export function stripTerminalControlSequences(value: string): string {
  const len = value.length;
  if (len === 0) return value;
  const firstEsc = value.indexOf("\u001b");
  const firstCsi = value.indexOf("\u009b");
  const firstOsc = value.indexOf("\u009d");
  if (firstEsc < 0 && firstCsi < 0 && firstOsc < 0) return value;

  // Fast path: 7-bit ESC sequences only (no 8-bit C1 0x9B/0x9D introducers).
  // Jump directly from ESC to ESC via SIMD `indexOf` instead of scanning every char.
  if (firstCsi < 0 && firstOsc < 0) {
    let i = firstEsc;
    let out = "";
    let copiedUpTo = 0;
    while (i >= 0) {
      let end = matchCsiEnd(value, i);
      if (end < 0) {
        end = matchOscEnd(value, i);
      }
      if (end > 0) {
        if (i > copiedUpTo) {
          out += value.slice(copiedUpTo, i);
        }
        copiedUpTo = end;
        i = value.indexOf("\u001b", end);
      } else {
        i = value.indexOf("\u001b", i + 1);
      }
    }
    if (copiedUpTo === 0) return value;
    return copiedUpTo < len ? out + value.slice(copiedUpTo) : out;
  }

  let i = len;
  if (firstEsc >= 0 && firstEsc < i) i = firstEsc;
  if (firstCsi >= 0 && firstCsi < i) i = firstCsi;
  if (firstOsc >= 0 && firstOsc < i) i = firstOsc;

  let out = "";
  let copiedUpTo = 0;

  while (i < len) {
    const code = value.charCodeAt(i);
    if (code === 0x1b || code === 0x9b || code === 0x9d) {
      let end = matchCsiEnd(value, i);
      if (end < 0) {
        end = matchOscEnd(value, i);
      }
      if (end > 0) {
        if (i > copiedUpTo) {
          out += value.slice(copiedUpTo, i);
        }
        i = end;
        copiedUpTo = end;
        continue;
      }
    }
    i += 1;
  }

  if (copiedUpTo === 0) return value;
  return copiedUpTo < len ? out + value.slice(copiedUpTo) : out;
}

// Returns the singular or plural form of a noun based on `count`. The plural
// defaults to `${singular}s`; pass an explicit plural for irregular forms or
// when a verb travels with the noun (e.g. "thread is" / "threads are").
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return count === 1 ? singular : plural;
}
