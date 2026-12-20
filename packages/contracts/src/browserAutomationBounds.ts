import { Schema } from "effect";

export const utf8ByteLength = (value: string): number => {
  let bytes = 0;
  const len = value.length;
  for (let index = 0; index < len; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 < len) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          index += 1;
          continue;
        }
      }
      // Lone high surrogate encodes as U+FFFD (3 UTF-8 bytes) under TextEncoder.
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

export const BoundedUtf8String = (maxBytes: number, minBytes = 0) => {
  if (
    !Number.isSafeInteger(maxBytes) ||
    !Number.isSafeInteger(minBytes) ||
    minBytes < 0 ||
    maxBytes < minBytes
  ) {
    throw new RangeError("UTF-8 byte bounds must be non-negative safe integers with min <= max");
  }

  return Schema.String.check(
    Schema.makeFilter((value: string) => {
      const length = value.length;
      // Every UTF-16 code unit encodes to 1..3 UTF-8 bytes (surrogate pairs encode 2 units -> 4 bytes).
      if (length > maxBytes || length * 3 < minBytes) {
        return false;
      }
      if (length >= minBytes && length * 3 <= maxBytes) {
        return true;
      }
      const byteLength = utf8ByteLength(value);
      return byteLength >= minBytes && byteLength <= maxBytes;
    }),
  );
};
