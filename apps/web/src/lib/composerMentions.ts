// FILE: composerMentions.ts
// Purpose: Share parsing/formatting helpers for `@...` composer mentions, including quoted paths.
// Layer: Web composer helper
// Exports: mention token formatters plus regex helpers used by composer parsing and prompt sync.

import type { ProviderMentionReference, ProviderSkillReference } from "@qooqi/contracts";
import { isMcpConnectorMentionPath } from "@qooqi/shared/mcpConnectors";
import { isThreadMentionPath, threadIdFromThreadMentionPath } from "@qooqi/shared/threadMentions";

export function skillMentionPrefix(provider: string): string {
  return provider === "pi" ? "/skill:" : "/";
}

// The alternation must be unambiguous — a backslash may only match the escape
// branch — or unclosed `@"` + a backslash run backtracks exponentially on the
// per-keystroke composer parse (ReDoS).
const QUOTED_MENTION_PATH_SOURCE = String.raw`((?:\\.|[^"\\])*)`;

export function createComposerMentionTokenRegex(options: {
  includeTrailingTokenAtEnd: boolean;
  global?: boolean;
}): RegExp {
  const suffix = options.includeTrailingTokenAtEnd ? "(?=\\s|$)" : "(?=\\s)";
  return new RegExp(
    `(^|\\s)@(?:"${QUOTED_MENTION_PATH_SOURCE}"|([^\\s@]+))${suffix}`,
    options.global === false ? "" : "g",
  );
}

export function decodeComposerMentionQuotedPath(path: string): string {
  return path.replace(/\\(["\\])/g, "$1");
}

export function extractComposerMentionPath(match: RegExpExecArray | RegExpMatchArray): string {
  return match[2] === undefined ? (match[3] ?? "") : decodeComposerMentionQuotedPath(match[2]);
}

export function composerMentionQuotedPathHasClosingQuote(path: string): boolean {
  let precedingBackslashes = 0;
  for (const character of path) {
    if (character === "\\") {
      precedingBackslashes += 1;
      continue;
    }
    if (character === '"' && precedingBackslashes % 2 === 0) {
      return true;
    }
    precedingBackslashes = 0;
  }
  return false;
}

function encodeComposerMentionQuotedPath(path: string): string {
  return path.replace(/["\\]/g, "\\$&");
}

/**
 * Paths that need quoting so spaces, parentheses, and shell-ish characters
 * stay a single mention token (#351). Prefer quoting over relying on the
 * unquoted `[^()\s@]+` trigger form.
 */
export function composerMentionPathNeedsQuoting(path: string): boolean {
  return /[\s()@"'`$\\]/.test(path);
}

export function formatComposerMentionToken(path: string): string {
  const normalizedPath = path.startsWith("@") ? path.slice(1) : path;
  return composerMentionPathNeedsQuoting(normalizedPath)
    ? `@"${encodeComposerMentionQuotedPath(normalizedPath)}"`
    : `@${normalizedPath}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const JS_WHITESPACE_CHAR_PATTERN = /\s/;

function isJsWhitespaceCode(code: number): boolean {
  if (code <= 0x20) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  if (code < 0x80) return false;
  return (
    code === 0x00a0 ||
    code === 0xfeff ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    JS_WHITESPACE_CHAR_PATTERN.test(String.fromCharCode(code))
  );
}

// Returns ASCII-lowercased string when `value` is non-empty printable ASCII without whitespace
// (where ASCII case-folding is 100% identical to JS RegExp `/i` without `/u`), otherwise null.
function asciiNonWhitespaceLower(value: string): string | null {
  const len = value.length;
  if (len === 0) return null;
  let result = "";
  let sliceStart = 0;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) {
      return null;
    }
    if (code >= 65 && code <= 90) {
      if (i > sliceStart) {
        result += value.slice(sliceStart, i);
      }
      result += String.fromCharCode(code + 32);
      sliceStart = i + 1;
    }
  }
  if (sliceStart === 0) return value;
  return sliceStart < len ? result + value.slice(sliceStart) : result;
}

function toAsciiLowerCase(value: string): string {
  const len = value.length;
  let result = "";
  let sliceStart = 0;
  for (let i = 0; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      if (i > sliceStart) {
        result += value.slice(sliceStart, i);
      }
      result += String.fromCharCode(code + 32);
      sliceStart = i + 1;
    }
  }
  if (sliceStart === 0) return value;
  return sliceStart < len ? result + value.slice(sliceStart) : result;
}

function collectPrefixedSkillNames(prompt: string, isPiProvider: boolean): Set<string> {
  const names = new Set<string>();
  const len = prompt.length;
  const collectForChar = (prefixChar: string) => {
    let pos = prompt.indexOf(prefixChar);
    while (pos !== -1) {
      if (pos === 0 || isJsWhitespaceCode(prompt.charCodeAt(pos - 1))) {
        let end = pos + 1;
        while (end < len && !isJsWhitespaceCode(prompt.charCodeAt(end))) {
          end += 1;
        }
        const tokenLen = end - pos;
        if (isPiProvider) {
          if (tokenLen > 7 && toAsciiLowerCase(prompt.slice(pos, pos + 7)) === "/skill:") {
            names.add(toAsciiLowerCase(prompt.slice(pos + 7, end)));
          }
        } else if (tokenLen > 1) {
          names.add(toAsciiLowerCase(prompt.slice(pos + 1, end)));
        }
        pos = prompt.indexOf(prefixChar, end);
      } else {
        pos = prompt.indexOf(prefixChar, pos + 1);
      }
    }
  };
  collectForChar("/");
  if (!isPiProvider) {
    collectForChar("$");
  }
  return names;
}

function promptIncludesSkillMentionRegex(
  prompt: string,
  skillName: string,
  prefixes: ReadonlyArray<string>,
): boolean {
  const escapedSkillName = escapeRegExp(skillName);
  return prefixes.some((prefix) => {
    const pattern = new RegExp(`(^|\\s)${escapeRegExp(prefix)}${escapedSkillName}(?=\\s|$)`, "i");
    return pattern.test(prompt);
  });
}

function promptContainsAsciiSkillToken(
  prompt: string,
  prefixChar: string,
  targetLower: string,
): boolean {
  const len = prompt.length;
  const targetLen = targetLower.length;
  let pos = prompt.indexOf(prefixChar);
  while (pos !== -1) {
    const end = pos + targetLen;
    if (
      end <= len &&
      (pos === 0 || isJsWhitespaceCode(prompt.charCodeAt(pos - 1))) &&
      (end === len || isJsWhitespaceCode(prompt.charCodeAt(end))) &&
      toAsciiLowerCase(prompt.slice(pos, end)) === targetLower
    ) {
      return true;
    }
    pos = prompt.indexOf(prefixChar, pos + 1);
  }
  return false;
}

export function promptIncludesSkillMention(
  prompt: string,
  skillName: string,
  provider: string,
): boolean {
  const isPi = provider === "pi";
  const lowerName = asciiNonWhitespaceLower(skillName);
  if (lowerName !== null) {
    if (isPi) {
      return promptContainsAsciiSkillToken(prompt, "/", `/skill:${lowerName}`);
    }
    return (
      promptContainsAsciiSkillToken(prompt, "/", `/${lowerName}`) ||
      promptContainsAsciiSkillToken(prompt, "$", `$${lowerName}`)
    );
  }
  const prefixes = isPi ? [skillMentionPrefix(provider)] : [skillMentionPrefix(provider), "$"];
  return promptIncludesSkillMentionRegex(prompt, skillName, prefixes);
}

export function filterPromptSkillReferences(
  prompt: string,
  skills: ReadonlyArray<ProviderSkillReference>,
  provider: string,
): ProviderSkillReference[] {
  if (skills.length === 0 || prompt.length === 0) {
    return [];
  }
  const isPi = provider === "pi";
  const hasSlash = prompt.includes("/");
  const hasDollar = !isPi && prompt.includes("$");
  if (!hasSlash && !hasDollar) {
    return [];
  }
  const prefixes = isPi ? [skillMentionPrefix(provider)] : [skillMentionPrefix(provider), "$"];
  let indexedNames: Set<string> | null = null;
  const matched: ProviderSkillReference[] = [];

  for (const skill of skills) {
    const lowerName = asciiNonWhitespaceLower(skill.name);
    if (lowerName !== null) {
      indexedNames ??= collectPrefixedSkillNames(prompt, isPi);
      if (indexedNames.size === 0) {
        continue;
      }
      if (indexedNames.has(lowerName)) {
        matched.push(skill);
      }
      continue;
    }
    if (promptIncludesSkillMentionRegex(prompt, skill.name, prefixes)) {
      matched.push(skill);
    }
  }
  return matched;
}

export function providerSkillReferencesEqual(
  left: ReadonlyArray<ProviderSkillReference>,
  right: ReadonlyArray<ProviderSkillReference>,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (skill, index) => skill.name === right[index]?.name && skill.path === right[index]?.path,
    )
  );
}

function normalizeMentionNameKey(name: string): string {
  return name.trim().toLowerCase();
}

function mentionMatchesTokenSet(
  mention: ProviderMentionReference,
  tokens: ReadonlySet<string>,
): boolean {
  const normalizedName = normalizeMentionNameKey(mention.name);
  if (normalizedName.length > 0 && tokens.has(normalizedName)) {
    return true;
  }

  const normalizedPath = normalizeMentionNameKey(mention.path);
  if (normalizedPath.length > 0) {
    if (tokens.has(normalizedPath)) {
      return true;
    }
    if (normalizedPath.startsWith("plugin://")) {
      const pluginSpecifier = normalizedPath.slice("plugin://".length);
      if (pluginSpecifier.length > 0) {
        if (tokens.has(pluginSpecifier)) {
          return true;
        }
        const atIndex = pluginSpecifier.indexOf("@");
        if (atIndex > 0 && tokens.has(pluginSpecifier.slice(0, atIndex))) {
          return true;
        }
      }
    }
  }

  return false;
}

export function providerMentionMatchesToken(
  mention: ProviderMentionReference,
  token: string,
): boolean {
  const normalizedToken = normalizeMentionNameKey(token);
  if (normalizedToken.length === 0) {
    return false;
  }
  const normalizedName = normalizeMentionNameKey(mention.name);
  if (normalizedName === normalizedToken) {
    return true;
  }
  const normalizedPath = normalizeMentionNameKey(mention.path);
  if (normalizedPath === normalizedToken) {
    return true;
  }
  if (normalizedPath.startsWith("plugin://")) {
    const pluginSpecifier = normalizedPath.slice("plugin://".length);
    if (pluginSpecifier === normalizedToken) {
      return true;
    }
    const atIndex = pluginSpecifier.indexOf("@");
    if (atIndex > 0 && pluginSpecifier.slice(0, atIndex) === normalizedToken) {
      return true;
    }
  }
  return false;
}

export type MentionChipKind = "path" | "plugin" | "thread" | "connector";

export function isPluginProviderMentionReference(mention: ProviderMentionReference): boolean {
  return mention.path.startsWith("plugin://");
}

export function isThreadProviderMentionReference(mention: ProviderMentionReference): boolean {
  return isThreadMentionPath(mention.path);
}

export function isConnectorProviderMentionReference(mention: ProviderMentionReference): boolean {
  return isMcpConnectorMentionPath(mention.path);
}

export function findConnectorProviderMentionReferenceForToken(
  token: string,
  mentions: ReadonlyArray<ProviderMentionReference> | undefined,
): ProviderMentionReference | undefined {
  return mentions?.find(
    (mention) =>
      isConnectorProviderMentionReference(mention) && providerMentionMatchesToken(mention, token),
  );
}

export function threadIdFromProviderMentionReference(
  mention: ProviderMentionReference,
): string | null {
  return threadIdFromThreadMentionPath(mention.path);
}

export function findThreadProviderMentionReferenceForToken(
  token: string,
  mentions: ReadonlyArray<ProviderMentionReference> | undefined,
): ProviderMentionReference | undefined {
  return mentions?.find(
    (mention) =>
      isThreadProviderMentionReference(mention) && providerMentionMatchesToken(mention, token),
  );
}

export function resolveMentionChipKind(
  path: string,
  options?: {
    kind?: MentionChipKind;
    mentionReferences?: ReadonlyArray<ProviderMentionReference>;
  },
): MentionChipKind {
  if (options?.kind === "thread" || isThreadMentionPath(path)) {
    return "thread";
  }
  if (options?.kind === "connector" || isMcpConnectorMentionPath(path)) {
    return "connector";
  }
  if (options?.kind === "plugin" || path.startsWith("plugin://")) {
    return "plugin";
  }
  if (findThreadProviderMentionReferenceForToken(path, options?.mentionReferences)) {
    return "thread";
  }
  if (findConnectorProviderMentionReferenceForToken(path, options?.mentionReferences)) {
    return "connector";
  }
  if (
    options?.mentionReferences?.some(
      (mention) =>
        isPluginProviderMentionReference(mention) && providerMentionMatchesToken(mention, path),
    )
  ) {
    return "plugin";
  }
  return "path";
}

const PROMPT_MENTION_NAME_REGEX = createComposerMentionTokenRegex({
  includeTrailingTokenAtEnd: true,
});

function collectPromptMentionNameKeys(prompt: string): Set<string> {
  const names = new Set<string>();
  for (const match of prompt.matchAll(PROMPT_MENTION_NAME_REGEX)) {
    const mentionName = extractComposerMentionPath(match);
    if (mentionName.length > 0) {
      names.add(normalizeMentionNameKey(mentionName));
    }
  }
  return names;
}

export function filterPromptProviderMentionReferences(
  prompt: string,
  mentions: ReadonlyArray<ProviderMentionReference>,
): ProviderMentionReference[] {
  if (mentions.length === 0 || !prompt.includes("@")) {
    return [];
  }
  const promptMentionNames = collectPromptMentionNameKeys(prompt);
  if (promptMentionNames.size === 0) {
    return [];
  }

  const seenPaths = new Set<string>();
  const matchedMentions: ProviderMentionReference[] = [];
  for (const mention of mentions) {
    if (!mentionMatchesTokenSet(mention, promptMentionNames)) {
      continue;
    }
    if (seenPaths.has(mention.path)) {
      continue;
    }
    seenPaths.add(mention.path);
    matchedMentions.push(mention);
  }
  return matchedMentions;
}

export function providerMentionReferencesEqual(
  left: ReadonlyArray<ProviderMentionReference>,
  right: ReadonlyArray<ProviderMentionReference>,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (mention, index) =>
        mention.path === right[index]?.path && mention.name === right[index]?.name,
    )
  );
}
