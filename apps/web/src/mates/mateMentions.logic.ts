// FILE: mateMentions.logic.ts
// Purpose: Turns the first plain-text mention of another mate in a mate's message into a link to
//          that mate's chat (`[Name](thread://id)`), so QooMate draws it as the mate's face and name
//          (HoloBot's inline mention). Code (fenced and inline), existing links and URLs are left
//          alone; names match whole words, longest first, case as written.
// Layer: QooMate logic
// Exports: linkMateMentions, MateMentionTarget

export interface MateMentionTarget {
  readonly name: string;
  readonly threadId: string;
}

/** Spans the rewrite must not touch: fenced code, inline code, markdown links and URLs. */
const PROTECTED =
  /```[\s\S]*?(?:```|$)|`[^`\n]*`|!?\[[^\]\n]*\]\([^)\n]*\)|<[^>\n]*>|https?:\/\/\S+/g;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeLabel(text: string): string {
  return text.replace(/[[\]\\]/g, "\\$&");
}

interface CompiledMateMentions {
  readonly pattern: RegExp;
  readonly byName: ReadonlyMap<string, MateMentionTarget>;
}

const MAX_COMPILED_MENTIONS_CACHE = 64;
const compiledMentionsByArray = new WeakMap<
  ReadonlyArray<MateMentionTarget>,
  CompiledMateMentions | null
>();
const compiledMentionsByKey = new Map<string, CompiledMateMentions>();

function compileMateMentions(mates: ReadonlyArray<MateMentionTarget>): CompiledMateMentions | null {
  const byRef = compiledMentionsByArray.get(mates);
  if (byRef !== undefined) {
    return byRef;
  }

  const targets: MateMentionTarget[] = [];
  for (let index = 0; index < mates.length; index += 1) {
    const mate = mates[index]!;
    if (mate.name.trim().length > 1) {
      targets.push(mate);
    }
  }
  if (targets.length === 0) {
    compiledMentionsByArray.set(mates, null);
    return null;
  }
  targets.sort((left, right) => right.name.length - left.name.length);

  let cacheKey = "";
  for (let index = 0; index < targets.length; index += 1) {
    const mate = targets[index]!;
    cacheKey += `${mate.name.length}:${mate.name}\u0000${mate.threadId.length}:${mate.threadId}\u0001`;
  }
  const cachedByKey = compiledMentionsByKey.get(cacheKey);
  if (cachedByKey) {
    compiledMentionsByKey.delete(cacheKey);
    compiledMentionsByKey.set(cacheKey, cachedByKey);
    compiledMentionsByArray.set(mates, cachedByKey);
    return cachedByKey;
  }

  const escapedNames: string[] = [];
  const byName = new Map<string, MateMentionTarget>();
  for (let index = 0; index < targets.length; index += 1) {
    const mate = targets[index]!;
    escapedNames.push(escapeRegExp(mate.name));
    byName.set(mate.name, mate);
  }
  const compiled: CompiledMateMentions = {
    pattern: new RegExp(
      `(?<![\\p{L}\\p{N}_@/])(${escapedNames.join("|")})(?![\\p{L}\\p{N}_])`,
      "gu",
    ),
    byName,
  };
  if (compiledMentionsByKey.size >= MAX_COMPILED_MENTIONS_CACHE) {
    const oldestKey = compiledMentionsByKey.keys().next().value;
    if (oldestKey !== undefined) {
      compiledMentionsByKey.delete(oldestKey);
    }
  }
  compiledMentionsByKey.set(cacheKey, compiled);
  compiledMentionsByArray.set(mates, compiled);
  return compiled;
}

function mayContainProtectedSpan(text: string): boolean {
  return text.includes("`") || text.includes("[") || text.includes("<") || text.includes("://");
}

export function linkMateMentions(text: string, mates: ReadonlyArray<MateMentionTarget>): string {
  if (text.length === 0 || mates.length === 0) return text;
  const compiled = compileMateMentions(mates);
  if (!compiled) return text;

  const { pattern, byName } = compiled;
  const linked = new Set<string>();
  const replacePlain = (segment: string): string => {
    pattern.lastIndex = 0;
    return segment.replace(pattern, (name: string) => {
      const mate = byName.get(name);
      if (!mate || linked.has(mate.threadId)) return name;
      linked.add(mate.threadId);
      return `[${escapeLabel(name)}](thread://${mate.threadId})`;
    });
  };

  if (!mayContainProtectedSpan(text)) {
    return replacePlain(text);
  }

  // Split into editable plain runs and protected spans, kept in order.
  PROTECTED.lastIndex = 0;
  let result = "";
  let cursor = 0;
  let matchedAny = false;
  let match: RegExpExecArray | null;
  while ((match = PROTECTED.exec(text)) !== null) {
    matchedAny = true;
    const start = match.index;
    if (start > cursor) {
      result += replacePlain(text.slice(cursor, start));
    }
    result += match[0];
    cursor = start + match[0].length;
    if (match[0].length === 0) {
      PROTECTED.lastIndex += 1;
    }
  }
  if (!matchedAny) {
    return replacePlain(text);
  }
  if (cursor < text.length) {
    result += replacePlain(text.slice(cursor));
  }
  return result;
}
