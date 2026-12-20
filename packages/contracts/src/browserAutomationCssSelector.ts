import { Schema } from "effect";

import { BoundedUtf8String } from "./browserAutomationBounds";

const MAX_SELECTOR_TOKENS = 512;
const MAX_SELECTOR_NESTING = 16;

const FORBIDDEN_PSEUDOS = new Set([
  "has-text",
  "text",
  "text-is",
  "text-matches",
  "nth-match",
  "right-of",
  "left-of",
  "above",
  "below",
  "near",
  "visible",
]);

const SIMPLE_PSEUDOS = new Set([
  "active",
  "any-link",
  "autofill",
  "blank",
  "checked",
  "default",
  "defined",
  "disabled",
  "empty",
  "enabled",
  "first-child",
  "first-of-type",
  "focus",
  "focus-visible",
  "focus-within",
  "fullscreen",
  "hover",
  "in-range",
  "indeterminate",
  "invalid",
  "last-child",
  "last-of-type",
  "link",
  "modal",
  "only-child",
  "only-of-type",
  "open",
  "optional",
  "out-of-range",
  "paused",
  "picture-in-picture",
  "placeholder-shown",
  "playing",
  "popover-open",
  "read-only",
  "read-write",
  "required",
  "root",
  "scope",
  "target",
  "target-within",
  "user-invalid",
  "user-valid",
  "valid",
  "visited",
  "after",
  "backdrop",
  "before",
  "cue",
  "cue-region",
  "file-selector-button",
  "first-letter",
  "first-line",
  "marker",
  "placeholder",
  "selection",
]);

const SELECTOR_FUNCTION_PSEUDOS = new Set(["has", "host", "host-context", "is", "not", "where"]);
const NTH_FUNCTION_PSEUDOS = new Set([
  "nth-child",
  "nth-last-child",
  "nth-last-of-type",
  "nth-of-type",
]);
const VALUE_FUNCTION_PSEUDOS = new Set(["dir", "lang", "state"]);

const UNICODE_WHITESPACE_RE = /\s/u;
const NUMBER_STICKY_RE = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)/uy;
const NTH_STICKY_RE = /(?:even|odd|[+-]?(?:\d*n(?:\s*[+-]\s*\d+)?|\d+))/iuy;
const OF_STICKY_RE = /of\b/iuy;
const ENGINE_PREFIX_RE = /^(?:css|text|xpath)\s*=/iu;
const REGEX_SELECTOR_RE = /^\/(?:[^/\\]|\\.)+\/[dgimsuvy]*$/u;
const ATTRIBUTE_OPERATORS = ["~=", "|=", "^=", "$=", "*=", "="] as const;

const isHexDigitCode = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);

const isWhitespaceCode = (source: string, index: number): boolean => {
  const code = source.charCodeAt(index);
  if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12) return true;
  if (code < 0x80) return false;
  return UNICODE_WHITESPACE_RE.test(source[index]!);
};

const isIdentifierStartCode = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95 ||
  code === 45 ||
  code >= 0x80;

const isIdentifierPartCode = (code: number): boolean =>
  isIdentifierStartCode(code) || (code >= 48 && code <= 57);

const decodeCssEscapes = (input: string): string | undefined => {
  if (!input.includes("\\")) return input;
  let output = "";
  const len = input.length;
  for (let index = 0; index < len; index += 1) {
    const character = input[index]!;
    if (character !== "\\") {
      output += character;
      continue;
    }
    index += 1;
    if (index >= len) return undefined;
    const next = input[index]!;
    if (next === "\n" || next === "\r" || next === "\f") return undefined;
    if (isHexDigitCode(next.charCodeAt(0))) {
      let hex = next;
      while (index + 1 < len && hex.length < 6 && isHexDigitCode(input.charCodeAt(index + 1))) {
        index += 1;
        hex += input[index]!;
      }
      if (index + 1 < len && isWhitespaceCode(input, index + 1)) index += 1;
      const codePoint = Number.parseInt(hex, 16);
      if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        return undefined;
      }
      output += String.fromCodePoint(codePoint);
      continue;
    }
    output += next;
  }
  return output;
};

class CssSelectorParser {
  private index = 0;
  private tokens = 0;
  private nesting = 0;

  constructor(private readonly source: string) {}

  parse(): boolean {
    if (!this.parseSelectorList()) return false;
    this.skipWhitespace();
    return this.index === this.source.length && this.tokens <= MAX_SELECTOR_TOKENS;
  }

  private token(): boolean {
    this.tokens += 1;
    return this.tokens <= MAX_SELECTOR_TOKENS;
  }

  private skipWhitespace(): boolean {
    const start = this.index;
    const len = this.source.length;
    while (this.index < len && isWhitespaceCode(this.source, this.index)) this.index += 1;
    return this.index > start;
  }

  private parseSelectorList(stop = "", allowRelative = false): boolean {
    if (!this.parseComplexSelector(stop, allowRelative)) return false;
    while (true) {
      this.skipWhitespace();
      if (this.source[this.index] !== ",") return true;
      this.index += 1;
      if (!this.token()) return false;
      this.skipWhitespace();
      if (!this.parseComplexSelector(stop, allowRelative)) return false;
    }
  }

  private parseComplexSelector(stop: string, allowRelative = false): boolean {
    this.skipWhitespace();
    if (allowRelative) {
      const ch = this.source[this.index];
      if (ch === ">" || ch === "+" || ch === "~") {
        this.index += 1;
        if (!this.token()) return false;
        this.skipWhitespace();
      }
    }
    if (!this.parseCompoundSelector()) return false;
    while (true) {
      const hadWhitespace = this.skipWhitespace();
      const character = this.source[this.index];
      if (character === undefined || character === stop || character === ",") return true;
      if (character === ">" || character === "+" || character === "~") {
        this.index += 1;
        if (!this.token()) return false;
        this.skipWhitespace();
      } else if (!hadWhitespace) {
        return false;
      }
      if (!this.parseCompoundSelector()) return false;
    }
  }

  private parseCompoundSelector(): boolean {
    let consumed = false;
    if (this.source[this.index] === "*") {
      this.index += 1;
      consumed = this.token();
    } else if (
      this.index < this.source.length &&
      isIdentifierStartCode(this.source.charCodeAt(this.index))
    ) {
      consumed = this.parseIdentifier() !== undefined;
    }
    while (true) {
      const character = this.source[this.index];
      if (character === "#" || character === ".") {
        this.index += 1;
        if (!this.token() || this.parseIdentifier() === undefined) return false;
        consumed = true;
      } else if (character === "[") {
        if (!this.parseAttribute()) return false;
        consumed = true;
      } else if (character === ":") {
        if (!this.parsePseudo()) return false;
        consumed = true;
      } else {
        return consumed;
      }
    }
  }

  private parseIdentifier(): string | undefined {
    const start = this.index;
    const len = this.source.length;
    if (this.index >= len) return undefined;
    if (this.source[this.index] === "\\") {
      if (!this.consumeEscape()) return undefined;
    } else {
      if (!isIdentifierStartCode(this.source.charCodeAt(this.index))) return undefined;
      this.index += 1;
    }
    while (this.index < len) {
      const code = this.source.charCodeAt(this.index);
      if (isIdentifierPartCode(code)) {
        this.index += 1;
        continue;
      }
      if (code === 92 && this.consumeEscape()) continue;
      break;
    }
    if (!this.token()) return undefined;
    return decodeCssEscapes(this.source.slice(start, this.index))?.toLowerCase();
  }

  private consumeEscape(): boolean {
    if (this.source[this.index] !== "\\") return false;
    this.index += 1;
    const len = this.source.length;
    if (this.index >= len) return false;
    const next = this.source[this.index]!;
    if (next === "\n" || next === "\r" || next === "\f") return false;
    if (isHexDigitCode(next.charCodeAt(0))) {
      let digits = 0;
      while (digits < 6 && this.index < len && isHexDigitCode(this.source.charCodeAt(this.index))) {
        this.index += 1;
        digits += 1;
      }
      if (this.index < len && isWhitespaceCode(this.source, this.index)) this.index += 1;
      return true;
    }
    this.index += 1;
    return true;
  }

  private parseAttribute(): boolean {
    this.index += 1;
    if (!this.enter()) return false;
    this.skipWhitespace();
    if (this.parseIdentifier() === undefined) return false;
    this.skipWhitespace();
    if (this.source[this.index] === "]") return this.leave();
    let operatorLength = 0;
    for (let i = 0; i < ATTRIBUTE_OPERATORS.length; i += 1) {
      const op = ATTRIBUTE_OPERATORS[i]!;
      if (this.source.startsWith(op, this.index)) {
        operatorLength = op.length;
        break;
      }
    }
    if (operatorLength === 0) return false;
    this.index += operatorLength;
    if (!this.token()) return false;
    this.skipWhitespace();
    if (!this.parseAttributeValue()) return false;
    this.skipWhitespace();
    const flag = this.source[this.index];
    if (flag === "i" || flag === "I" || flag === "s" || flag === "S") {
      this.index += 1;
      if (!this.token()) return false;
      this.skipWhitespace();
    }
    return this.source[this.index] === "]" && this.leave();
  }

  private parseAttributeValue(): boolean {
    const quote = this.source[this.index];
    if (quote === "'" || quote === '"') {
      this.index += 1;
      while (this.index < this.source.length && this.source[this.index] !== quote) {
        if (isAsciiControlChar(this.source.charCodeAt(this.index))) return false;
        this.index += 1;
      }
      if (this.source[this.index] !== quote) return false;
      this.index += 1;
      return this.token();
    }
    return this.parseIdentifier() !== undefined || this.parseNumber();
  }

  private parseNumber(): boolean {
    NUMBER_STICKY_RE.lastIndex = this.index;
    const match = NUMBER_STICKY_RE.exec(this.source);
    if (match === null) return false;
    this.index += match[0].length;
    return this.token();
  }

  private parsePseudo(): boolean {
    this.index += 1;
    if (this.source[this.index] === ":") this.index += 1;
    const name = this.parseIdentifier();
    if (name === undefined || FORBIDDEN_PSEUDOS.has(name)) return false;
    if (this.source[this.index] !== "(") return SIMPLE_PSEUDOS.has(name);
    if (
      !SELECTOR_FUNCTION_PSEUDOS.has(name) &&
      !NTH_FUNCTION_PSEUDOS.has(name) &&
      !VALUE_FUNCTION_PSEUDOS.has(name)
    ) {
      return false;
    }
    this.index += 1;
    if (!this.enter()) return false;
    this.skipWhitespace();
    let valid = false;
    if (SELECTOR_FUNCTION_PSEUDOS.has(name)) {
      valid = this.parseSelectorList(")", name === "has");
    } else if (NTH_FUNCTION_PSEUDOS.has(name)) {
      valid = this.parseNthExpression();
    } else {
      valid = this.parseIdentifier() !== undefined;
    }
    this.skipWhitespace();
    return valid && this.source[this.index] === ")" && this.leave();
  }

  private parseNthExpression(): boolean {
    NTH_STICKY_RE.lastIndex = this.index;
    const match = NTH_STICKY_RE.exec(this.source);
    if (match === null) return false;
    this.index += match[0].length;
    if (!this.token()) return false;
    const saved = this.index;
    this.skipWhitespace();
    OF_STICKY_RE.lastIndex = this.index;
    if (!OF_STICKY_RE.test(this.source)) {
      this.index = saved;
      return true;
    }
    this.index += 2;
    this.skipWhitespace();
    return this.parseSelectorList(")");
  }

  private enter(): boolean {
    this.nesting += 1;
    return this.token() && this.nesting <= MAX_SELECTOR_NESTING;
  }

  private leave(): boolean {
    this.index += 1;
    this.nesting -= 1;
    return this.token();
  }
}

function isAsciiControlChar(code: number): boolean {
  return code <= 0x1f || code === 0x7f;
}

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (isAsciiControlChar(value.charCodeAt(index))) return true;
  }
  return false;
}

export const isBrowserCssSelector = (value: string): boolean => {
  if (value.includes("/*") || value.includes("*/") || hasAsciiControlChar(value)) return false;
  const decoded = decodeCssEscapes(value);
  if (
    decoded === undefined ||
    (decoded !== value &&
      (decoded.includes("/*") || decoded.includes("*/") || hasAsciiControlChar(decoded))) ||
    decoded.includes(">>")
  ) {
    return false;
  }
  const trimmed = decoded.trim();
  if (
    ENGINE_PREFIX_RE.test(trimmed) ||
    (trimmed.startsWith("/") && REGEX_SELECTOR_RE.test(trimmed))
  ) {
    return false;
  }
  return new CssSelectorParser(value).parse();
};

export const BrowserCssSelector = BoundedUtf8String(4_096, 1)
  .check(Schema.makeFilter(isBrowserCssSelector))
  .pipe(Schema.brand("BrowserCssSelector"));

export type BrowserCssSelector = typeof BrowserCssSelector.Type;
