// FILE: toolOutputSummary.ts
// Purpose: Produces compact display summaries from provider tool rawOutput payloads.
// Layer: Shared runtime utility
// Exports: summarizeToolRawOutput, countTextLines, stripTrailingToolExitCode

import { pluralize } from "./text";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const EXIT_CODE_PREFIX = "<exited with exit code ";

function firstTextLine(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const len = value.length;
  let start = 0;
  while (start < len) {
    const code = value.charCodeAt(start);
    if (code === 32 || (code >= 9 && code <= 13)) {
      start += 1;
      continue;
    }
    if (code > 127) {
      const firstLine = value.trim().split(/\r?\n/, 1)[0]?.trim();
      return firstLine || undefined;
    }
    break;
  }
  if (start === len) return undefined;
  const newlineIndex = value.indexOf("\n", start);
  let end = newlineIndex < 0 ? len : newlineIndex;
  if (newlineIndex > start && value.charCodeAt(newlineIndex - 1) === 13) {
    end = newlineIndex - 1;
  }
  while (end > start) {
    const code = value.charCodeAt(end - 1);
    if (code === 32 || (code >= 9 && code <= 13)) {
      end -= 1;
      continue;
    }
    if (code > 127) {
      const trimmed = value.slice(start, end).trim();
      return trimmed || undefined;
    }
    break;
  }
  return end > start ? value.slice(start, end) : undefined;
}

export function stripTrailingToolExitCode(value: string): {
  output: string | null;
  exitCode?: number;
} {
  // Match only the final marker from the end of the string in O(1) trailing scan:
  // avoids both quadratic regex backtracking and O(N) backward scanning on large outputs.
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code === 32 || (code >= 9 && code <= 13)) {
      end -= 1;
      continue;
    }
    if (code > 127) {
      end = value.trimEnd().length;
    }
    break;
  }
  if (end === 0) {
    return { output: null };
  }
  // Since end > 0 and value[end - 1] is non-whitespace, non-matching strings are
  // already proven non-blank without re-scanning or trimming the whole output.
  if (value.charCodeAt(end - 1) !== 62) {
    return { output: value };
  }
  const digitEnd = end - 1;
  let digitStart = digitEnd;
  while (digitStart > 0) {
    const code = value.charCodeAt(digitStart - 1);
    if (code >= 48 && code <= 57) {
      digitStart -= 1;
    } else {
      break;
    }
  }
  const markerIndex = digitStart - EXIT_CODE_PREFIX.length;
  if (
    digitStart === digitEnd ||
    markerIndex < 0 ||
    value.charCodeAt(markerIndex) !== 60 ||
    value.slice(markerIndex, digitStart).toLowerCase() !== EXIT_CODE_PREFIX
  ) {
    return { output: value };
  }
  const output = value.slice(0, markerIndex).trimEnd();
  const exitCode = Number.parseInt(value.slice(digitStart, digitEnd), 10);
  return {
    output: output.length > 0 ? output : null,
    ...(Number.isInteger(exitCode) ? { exitCode } : {}),
  };
}

export function countTextLines(content: string): number {
  if (content.length === 0) {
    return 0;
  }
  let lines = content.endsWith("\n") ? 0 : 1;
  for (let index = content.indexOf("\n"); index >= 0; index = content.indexOf("\n", index + 1)) {
    lines += 1;
  }
  return lines;
}

export function summarizeToolRawOutput(rawOutput: unknown): string | undefined {
  if (!isRecord(rawOutput)) {
    return undefined;
  }
  const isError =
    rawOutput.isError === true ||
    rawOutput.is_error === true ||
    rawOutput.is_error === 1 ||
    rawOutput.is_error === "true";
  if (isError) {
    const output = isRecord(rawOutput.output) ? rawOutput.output : null;
    const errorSummary = firstTextLine(
      output?.Error ?? output?.error ?? rawOutput.error ?? rawOutput.message,
    );
    if (errorSummary) return errorSummary;
  }
  const totalFiles = rawOutput.totalFiles;
  if (typeof totalFiles === "number" && Number.isInteger(totalFiles) && totalFiles >= 0) {
    const suffix = rawOutput.truncated === true ? " (truncated)" : "";
    return `${totalFiles} ${pluralize(totalFiles, "file")} found${suffix}`;
  }
  if (typeof rawOutput.content === "string") {
    const lineCount = countTextLines(rawOutput.content);
    return `Read ${lineCount} ${pluralize(lineCount, "line")}`;
  }
  return firstTextLine(rawOutput.stdout);
}
