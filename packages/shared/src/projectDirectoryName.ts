const WINDOWS_RESERVED_DIRECTORY_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const MAX_DIRECTORY_NAME_UTF8_BYTES = 255;
const UTF8_ENCODER = new TextEncoder();

function hasInvalidDirectoryNameChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code <= 0x1f ||
      code === 0x3c || // <
      code === 0x3e || // >
      code === 0x3a || // :
      code === 0x22 || // "
      code === 0x2f || // /
      code === 0x5c || // \
      code === 0x7c || // |
      code === 0x3f || // ?
      code === 0x2a // *
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeProjectDirectoryName(value: string): string | null {
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    UTF8_ENCODER.encode(normalized).byteLength > MAX_DIRECTORY_NAME_UTF8_BYTES ||
    normalized === "." ||
    normalized === ".." ||
    normalized.endsWith(".") ||
    normalized.endsWith(" ") ||
    hasInvalidDirectoryNameChar(normalized) ||
    WINDOWS_RESERVED_DIRECTORY_NAME.test(normalized)
  ) {
    return null;
  }
  return normalized;
}
