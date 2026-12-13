// FILE: approvalTextSanitizer.ts
// Purpose: Strips terminal escape sequences, control characters, and Unicode bidi/format spoofing from approval prompt text and bounds display length.
// Layer: Server approval security
// Exports: APPROVAL_TEXT_MAX_CHARS, APPROVAL_TEXT_TRUNCATION_SUFFIX, sanitizeApprovalText, sanitizeApprovalValue

/** Maximum characters retained in a single approval display text field. */
export const APPROVAL_TEXT_MAX_CHARS = 1_500;

/** Bounded suffix appended when approval text exceeds the display length cap. */
export const APPROVAL_TEXT_TRUNCATION_SUFFIX = "… [truncated]";

export interface SanitizeApprovalTextOptions {
  readonly maxChars?: number | undefined;
  readonly singleLine?: boolean | undefined;
}

/* eslint-disable no-control-regex -- Intentional matching of terminal escape and C0/C1 control bytes to strip approval spoofing. */
// Terminal escape sequences stripped before raw C0/C1 removal so embedded
// parameters and titles (e.g. OSC window-title injections) do not remain behind.
// String-control sequences require an explicit terminator (BEL or ST) so an
// unterminated opener can never swallow and hide a real command that follows it.
const OSC_7BIT_PATTERN = /\u001b\][^\u0007\u001b\r\n]*(?:\u0007|\u001b\\)/gu;
const OSC_8BIT_PATTERN = /\u009d[^\u0007\u009c\r\n]*(?:\u009c|\u0007)/gu;
const STRING_CONTROL_7BIT_PATTERN = /\u001b[PX^_][^\u001b\r\n]*\u001b\\/gu;
const STRING_CONTROL_8BIT_PATTERN = /[\u0090\u0098\u009e\u009f][^\u009c\r\n]*\u009c/gu;
const CSI_PATTERN = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu;
const ESC_SEQUENCE_PATTERN = /\u001b(?:[ -/]+[@-~]|[@-Z\\-_])/gu;

// C0 controls excluding \t (U+0009) and \n (U+000A), plus DEL (U+007F) and C1 controls (U+0080-U+009F).
const DISALLOWED_CONTROL_CHARS_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
/* eslint-enable no-control-regex */
// Unicode Format characters (\p{Cf}): bidi overrides/isolates (RLO U+202E, LRO, LRI, RLI, PDF, ...),
// zero-width characters (ZWSP, ZWNJ, ZWJ, BOM, WJ), soft hyphen, tag characters.
const UNICODE_FORMAT_CHARS_PATTERN = /\p{Cf}/gu;
const UNICODE_LINE_BREAK_PATTERN = /[\u2028\u2029]/gu;

function truncatePreservingSurrogates(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 0) return "";
  if (maxChars <= APPROVAL_TEXT_TRUNCATION_SUFFIX.length) {
    return APPROVAL_TEXT_TRUNCATION_SUFFIX.slice(0, maxChars);
  }
  let keep = maxChars - APPROVAL_TEXT_TRUNCATION_SUFFIX.length;
  // Avoid cutting between a UTF-16 high surrogate and low surrogate.
  const lastCodeUnit = value.charCodeAt(keep - 1);
  if (keep > 0 && lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    keep -= 1;
  }
  return `${value.slice(0, keep)}${APPROVAL_TEXT_TRUNCATION_SUFFIX}`;
}

/**
 * Sanitize untrusted text rendered in an approval prompt so prompt injections
 * or malicious tool arguments cannot spoof commands with ANSI/OSC escapes,
 * carriage-return/backspace overwrites, Unicode bidi/zero-width characters, or
 * off-screen padding.
 */
export function sanitizeApprovalText(
  input: string,
  options: SanitizeApprovalTextOptions = {},
): string {
  const maxChars = options.maxChars ?? APPROVAL_TEXT_MAX_CHARS;
  const singleLine = options.singleLine ?? false;

  let text = input
    .replace(OSC_7BIT_PATTERN, "")
    .replace(OSC_8BIT_PATTERN, "")
    .replace(STRING_CONTROL_7BIT_PATTERN, "")
    .replace(STRING_CONTROL_8BIT_PATTERN, "")
    .replace(CSI_PATTERN, "")
    .replace(ESC_SEQUENCE_PATTERN, "")
    // Normalize CRLF and bare CR (which overwrites earlier text on terminals)
    // and Unicode line/paragraph separators into predictable newlines.
    .replace(/\r\n?/gu, "\n")
    .replace(UNICODE_LINE_BREAK_PATTERN, "\n")
    .replace(DISALLOWED_CONTROL_CHARS_PATTERN, "")
    .replace(UNICODE_FORMAT_CHARS_PATTERN, "");

  if (singleLine) {
    text = text.replace(/[\n\t]/gu, " ");
  }

  return truncatePreservingSurrogates(text, maxChars);
}

/**
 * Recursively sanitize all string keys and values inside an approval payload
 * object/array while preserving primitive types and structure.
 */
export function sanitizeApprovalValue<T>(
  value: T,
  options: SanitizeApprovalTextOptions = {},
  maxDepth = 12,
): T {
  return sanitizeApprovalValueInner(value, options, 0, maxDepth) as T;
}

function sanitizeApprovalValueInner(
  value: unknown,
  options: SanitizeApprovalTextOptions,
  depth: number,
  maxDepth: number,
): unknown {
  if (typeof value === "string") {
    return sanitizeApprovalText(value, options);
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (depth >= maxDepth) {
    return "[depth limit]";
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeApprovalValueInner(entry, options, depth + 1, maxDepth));
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const safeKey = sanitizeApprovalText(key, { ...options, singleLine: true });
    result[safeKey] = sanitizeApprovalValueInner(entry, options, depth + 1, maxDepth);
  }
  return result;
}
