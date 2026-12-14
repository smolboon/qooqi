// FILE: searchQuery.ts
// Purpose: Canonical normalization for workspace ENTRY (file/directory name)
//          search queries. The server ranker and the web match highlighter must
//          agree on what counts as the query — when they drift, a result can
//          match server-side while the client renders it with no emphasis
//          (e.g. typing "./comp" for Composer.tsx).
// Layer: Shared runtime utility
// Exports: normalizeWorkspaceEntrySearchQuery
//
// Scope note: this is specific to entry-name search. Content (snippet) search
// does not strip prefixes, and local filesystem search has its own dotfile
// semantics — neither should adopt this normalizer.

/**
 * Trims, strips leading "@" / "." / "/" prefixes (mention syntax and relative
 * path noise), and lowercases.
 */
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
