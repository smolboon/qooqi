// FILE: chunking.ts
// Purpose: Safe UTF-16 code-unit bounded message chunking for Telegram and WhatsApp Agent replies.
// Layer: Server external channels utility (no IO)

/**
 * Splits `text` into non-empty chunks whose `.length` never exceeds `maxLength`
 * and never cuts inside a UTF-16 surrogate pair. Prefers paragraph, line, and
 * word boundaries before falling back to hard splits.
 */
export function chunkMessageText(text: string, maxLength: number): string[] {
  if (!Number.isInteger(maxLength) || maxLength < 1) {
    throw new RangeError(`maxLength must be a positive integer (got ${maxLength}).`);
  }
  const normalized = text.trim();
  if (normalized.length === 0) return [];
  if (normalized.length <= maxLength) return [normalized];

  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < normalized.length) {
    // Skip leading spaces/newlines between chunks after the first split.
    while (cursor < normalized.length && /\s/.test(normalized[cursor]!)) {
      cursor += 1;
    }
    if (cursor >= normalized.length) break;

    const remaining = normalized.length - cursor;
    if (remaining <= maxLength) {
      const tail = normalized.slice(cursor).trimEnd();
      if (tail.length > 0) chunks.push(tail);
      break;
    }

    let splitAt = cursor + maxLength;

    // Never split a UTF-16 high surrogate from its trailing low surrogate.
    const lastCodeUnit = normalized.charCodeAt(splitAt - 1);
    if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff && splitAt - 1 > cursor) {
      splitAt -= 1;
    }

    const window = normalized.slice(cursor, splitAt);
    const minPreferredSplit = Math.floor(maxLength * 0.5);

    const paragraphIdx = window.lastIndexOf("\n\n");
    const newlineIdx = window.lastIndexOf("\n");
    const spaceIdx = window.lastIndexOf(" ");

    let chosenLength = splitAt - cursor;
    if (paragraphIdx >= minPreferredSplit) {
      chosenLength = paragraphIdx;
    } else if (newlineIdx >= minPreferredSplit) {
      chosenLength = newlineIdx;
    } else if (spaceIdx >= minPreferredSplit) {
      chosenLength = spaceIdx;
    }

    // Re-check surrogate boundary if a fallback kept the raw window.
    if (chosenLength === 0) {
      chosenLength = splitAt - cursor;
    }

    const piece = normalized.slice(cursor, cursor + chosenLength).trimEnd();
    if (piece.length > 0) {
      chunks.push(piece);
    }
    cursor += chosenLength;
  }

  return chunks;
}
