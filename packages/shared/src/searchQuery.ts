export function normalizeWorkspaceEntrySearchQuery(input: string): string {
  const len = input.length;
  let start = 0;
  while (start < len) {
    const code = input.charCodeAt(start);
    if (code === 32 || (code >= 9 && code <= 13)) {
      start += 1;
      continue;
    }
    if (code > 127) {
      return input
        .trim()
        .replace(/^[@./]+/, "")
        .toLowerCase();
    }
    break;
  }
  while (start < len) {
    const code = input.charCodeAt(start);
    if (code === 64 || code === 46 || code === 47) {
      start += 1;
      continue;
    }
    break;
  }
  let end = len;
  while (end > start) {
    const code = input.charCodeAt(end - 1);
    if (code === 32 || (code >= 9 && code <= 13)) {
      end -= 1;
      continue;
    }
    if (code > 127) {
      return input
        .trim()
        .replace(/^[@./]+/, "")
        .toLowerCase();
    }
    break;
  }
  if (start === end) {
    return "";
  }
  const sliced = start === 0 && end === len ? input : input.slice(start, end);
  return sliced.toLowerCase();
}
