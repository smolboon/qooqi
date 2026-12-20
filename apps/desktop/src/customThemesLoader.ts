// FILE: customThemesLoader.ts
// Purpose: BOM-safe, symlink-safe, prototype-pollution-safe, CSS-injection-safe loader
//          and debounced hot-reload watcher for `<qooqiHome>/themes/*.json`.
// Layer: Desktop headless theme loader utility (zero UI, zero external dependencies)
// Exports: resolveCustomThemesDir, parseCustomThemeJson, loadCustomThemesDir,
//          watchCustomThemesDir, isAllowedThemeTokenKey, isSafeThemeTokenValue

import { constants as fsConstants, watch as watchFs, type FSWatcher } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const MAX_CUSTOM_THEME_FILE_BYTES = 256 * 1024; // 256 KiB
export const MAX_CUSTOM_THEMES = 64;
export const MAX_CUSTOM_THEME_TOKENS = 256;
export const DEFAULT_THEME_WATCH_DEBOUNCE_MS = 100;

const MAX_JSON_DEPTH = 8;
const MAX_TOKEN_VALUE_LENGTH = 160;
const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TOKEN_KEY_SYNTAX = /^--[a-z][a-z0-9-]{0,61}$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "id",
  "name",
  "mode",
  "tokens",
  "description",
  "author",
  "version",
]);

export const ALLOWED_EXACT_THEME_TOKENS: ReadonlySet<string> = new Set([
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--border",
  "--input",
  "--ring",
  "--radius",
  "--warning",
  "--warning-foreground",
  "--success",
  "--success-foreground",
  "--info",
  "--info-foreground",
  "--surface",
  "--seam-line",
  "--rule",
  "--claude",
]);

export const ALLOWED_THEME_TOKEN_PREFIXES: readonly string[] = [
  "--color-",
  "--app-",
  "--sidebar-",
  "--chart-",
  "--status-",
  "--font-",
  "--radius-",
  "--text-",
  "--surface-",
  "--bg-",
  "--fg-",
  "--border-",
  "--accent-",
  "--spacing-",
];

const SAFE_NAMED_CSS_COLORS: ReadonlySet<string> = new Set([
  "transparent",
  "currentcolor",
  "black",
  "white",
  "gray",
  "grey",
  "silver",
  "red",
  "green",
  "blue",
  "yellow",
  "orange",
  "purple",
  "pink",
  "cyan",
  "magenta",
  "teal",
  "indigo",
  "navy",
  "maroon",
  "olive",
  "lime",
  "aqua",
  "fuchsia",
  "rebeccapurple",
  "slategray",
  "slategrey",
  "darkgray",
  "darkgrey",
  "lightgray",
  "lightgrey",
  "whitesmoke",
  "ivory",
  "beige",
  "coral",
  "crimson",
  "gold",
  "khaki",
  "lavender",
  "orchid",
  "plum",
  "salmon",
  "sienna",
  "tan",
  "tomato",
  "turquoise",
  "violet",
  "wheat",
]);

const SAFE_COLOR_SPACES: ReadonlySet<string> = new Set([
  "srgb",
  "srgb-linear",
  "lab",
  "oklab",
  "xyz",
  "xyz-d50",
  "xyz-d65",
  "hsl",
  "hwb",
  "lch",
  "oklch",
]);

const SAFE_HUE_INTERPOLATIONS: ReadonlySet<string> = new Set([
  "shorter",
  "longer",
  "increasing",
  "decreasing",
]);

const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SIMPLE_COLOR_FN_PATTERN = /^(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch)\(\s*([^()]+)\s*\)$/i;
const COLOR_FN_ARG_TOKEN = /^(?:-?(?:\d+(?:\.\d+)?|\.\d+)(?:%|deg|rad|grad|turn)?|none)$/i;
const CSS_LENGTH_OR_NUMBER_TOKEN =
  /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|%|ch|vh|vw|vmin|vmax|ex|pt|deg|rad|turn)?$/i;
const UNQUOTED_FONT_NAME = /^-?[A-Za-z][A-Za-z0-9 -]{0,47}$/;
const DOUBLE_QUOTED_FONT_NAME = /^"[A-Za-z][A-Za-z0-9 ._-]{0,47}"$/;
const SINGLE_QUOTED_FONT_NAME = /^'[A-Za-z][A-Za-z0-9 ._-]{0,47}'$/;
const PERCENTAGE_TOKEN = /^(?:\d+(?:\.\d+)?|\.\d+)%$/;

// Hard-rejected CSS injection patterns (checked BEFORE positive grammar validation).
const FORBIDDEN_CSS_VALUE_PATTERNS: readonly RegExp[] = [
  /[\\;{}<>@]/,
  /\/\*|\*\//,
  /url\s*\(/i,
  /expression\s*\(/i,
  /@import/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /data\s*:/i,
  /behavior\s*:/i,
  /-moz-binding/i,
  /image-set\s*\(/i,
  /cross-fade\s*\(/i,
  /element\s*\(/i,
  /attr\s*\(/i,
  /env\s*\(/i,
  /!important/i,
];

export type CustomThemeMode = "light" | "dark";

export interface LoadedCustomTheme {
  readonly id: string;
  readonly name: string;
  readonly mode: CustomThemeMode;
  readonly tokens: Readonly<Record<string, string>>;
  readonly fileName: string;
  readonly description?: string;
  readonly author?: string;
  readonly version?: string;
}

export type CustomThemeErrorCode =
  | "SYMLINK_REJECTED"
  | "NON_REGULAR_FILE"
  | "FILE_TOO_LARGE"
  | "INVALID_UTF8"
  | "INVALID_JSON"
  | "PROTOTYPE_POLLUTION_KEY"
  | "INVALID_SCHEMA"
  | "INVALID_TOKEN_KEY"
  | "UNSAFE_TOKEN_VALUE"
  | "DUPLICATE_THEME_ID"
  | "MAX_THEMES_EXCEEDED"
  | "READ_ERROR"
  | "INVALID_DIRECTORY";

export interface CustomThemeLoadError {
  readonly fileName: string;
  readonly code: CustomThemeErrorCode;
  readonly message: string;
}

export interface CustomThemesLoadResult {
  readonly themes: readonly LoadedCustomTheme[];
  readonly errors: readonly CustomThemeLoadError[];
  readonly skippedFiles: readonly string[];
}

export interface LoadCustomThemesOptions {
  /** Optional cap <= 64 (default: 64). */
  readonly maxThemes?: number;
  /** Optional per-file byte cap <= 256 KiB (default: 256 KiB). */
  readonly maxFileBytes?: number;
}

export interface WatchCustomThemesOptions extends LoadCustomThemesOptions {
  /** Called with the initial snapshot and each debounced subsequent reload. */
  readonly onUpdate: (result: CustomThemesLoadResult) => void | Promise<void>;
  /** Optional error hook for watcher / callback exceptions. */
  readonly onError?: (error: unknown) => void;
  /** Debounce interval in ms (default: 100, clamped [0, 5000]). */
  readonly debounceMs?: number;
}

export interface CustomThemesWatcherHandle {
  readonly ready: Promise<CustomThemesLoadResult>;
  readonly reload: () => Promise<CustomThemesLoadResult>;
  readonly getSnapshot: () => CustomThemesLoadResult;
  readonly dispose: () => void;
  readonly [Symbol.dispose]: () => void;
}

/** Resolves `<qooqiHome>/themes`. */
export function resolveCustomThemesDir(qooqiHome: string): string {
  return path.join(qooqiHome, "themes");
}

/**
 * Returns true iff `key` is a valid allowlisted CSS custom property token name (`--*`).
 */
export function isAllowedThemeTokenKey(key: string): boolean {
  if (!TOKEN_KEY_SYNTAX.test(key)) return false;
  if (ALLOWED_EXACT_THEME_TOKENS.has(key)) return true;
  return ALLOWED_THEME_TOKEN_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function hasBalancedParens(value: string, maxDepth: number): boolean {
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "(") {
      depth += 1;
      if (depth > maxDepth) return false;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function isSimpleSafeCssColor(value: string): boolean {
  if (HEX_COLOR_PATTERN.test(value)) return true;
  if (SAFE_NAMED_CSS_COLORS.has(value.toLowerCase())) return true;

  const fnMatch = SIMPLE_COLOR_FN_PATTERN.exec(value);
  if (fnMatch) {
    const rawArgs = fnMatch[2]!.trim();
    if (rawArgs.length === 0) return false;
    // Split on spaces, commas, or `/` separators used by CSS Color 4 syntax.
    const parts = rawArgs.split(/[\s,/]+/).filter((part) => part.length > 0);
    if (parts.length < 3 || parts.length > 4) return false;
    return parts.every((part) => COLOR_FN_ARG_TOKEN.test(part));
  }

  return false;
}

function isSafeVarReference(value: string): boolean {
  const match = /^var\(\s*(--[a-z][a-z0-9-]{0,61})\s*(?:,\s*([^()]+))?\s*\)$/.exec(value);
  if (!match) return false;
  const refKey = match[1]!;
  if (!isAllowedThemeTokenKey(refKey)) return false;
  const fallback = match[2]?.trim();
  if (fallback === undefined) return true;
  return isSimpleSafeCssColor(fallback) || isSafeCssLengthValue(fallback);
}

function isSafeColorMixArg(rawArg: string): boolean {
  const trimmed = rawArg.trim();
  if (trimmed.length === 0) return false;
  // Split off optional trailing percentage (e.g. "#1e293b 80%" or "var(--border) 60%").
  const lastSpace = trimmed.lastIndexOf(" ");
  if (lastSpace > 0) {
    const maybePct = trimmed.slice(lastSpace + 1).trim();
    if (PERCENTAGE_TOKEN.test(maybePct)) {
      const colorPart = trimmed.slice(0, lastSpace).trim();
      return isSimpleSafeCssColor(colorPart) || isSafeVarReference(colorPart);
    }
  }
  return isSimpleSafeCssColor(trimmed) || isSafeVarReference(trimmed);
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function isSafeColorMix(value: string): boolean {
  const outer = /^color-mix\(\s*([\s\S]+)\s*\)$/i.exec(value);
  if (!outer) return false;
  const parts = splitTopLevelCommas(outer[1]!);
  if (parts.length !== 3) return false;
  const spaceMatch = /^in\s+([a-z0-9 -]+)$/i.exec(parts[0]!.trim());
  if (!spaceMatch) return false;
  const spaceTokens = spaceMatch[1]!.trim().toLowerCase().split(/\s+/);
  if (spaceTokens.length === 0 || !SAFE_COLOR_SPACES.has(spaceTokens[0]!)) {
    return false;
  }
  if (spaceTokens.length !== 1) {
    if (
      spaceTokens.length !== 3 ||
      !SAFE_HUE_INTERPOLATIONS.has(spaceTokens[1]!) ||
      spaceTokens[2] !== "hue"
    ) {
      return false;
    }
  }
  return isSafeColorMixArg(parts[1]!) && isSafeColorMixArg(parts[2]!);
}

function isSafeCssLengthValue(value: string): boolean {
  const parts = value.split(/\s+/);
  if (parts.length < 1 || parts.length > 4) return false;
  return parts.every((part) => CSS_LENGTH_OR_NUMBER_TOKEN.test(part));
}

function isSafeFontFamilyStack(value: string): boolean {
  const families = value.split(",").map((part) => part.trim());
  if (families.length < 1 || families.length > 8) return false;
  for (const family of families) {
    if (family.length === 0 || family.startsWith("--")) return false;
    if (
      !UNQUOTED_FONT_NAME.test(family) &&
      !DOUBLE_QUOTED_FONT_NAME.test(family) &&
      !SINGLE_QUOTED_FONT_NAME.test(family)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Validates that a CSS variable value is strictly a safe CSS color, length/number,
 * allowlisted `var(...)` reference, or (for `--font-*` tokens) safe font-family stack.
 * Hard-rejects CSS injection vectors (`url(`, `expression(`, `@import`, `javascript:`,
 * `;`, `{`, `}`, `<`, `>`, backslashes, comments, control characters).
 */
export function isSafeThemeTokenValue(key: string, value: string): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TOKEN_VALUE_LENGTH) return false;
  if (hasControlChar(trimmed)) return false;

  for (const forbidden of FORBIDDEN_CSS_VALUE_PATTERNS) {
    if (forbidden.test(trimmed)) return false;
  }
  if (!hasBalancedParens(trimmed, 2)) return false;

  if (key.startsWith("--font-")) {
    return isSafeFontFamilyStack(trimmed) || isSafeVarReference(trimmed);
  }
  if (key === "--radius" || key.startsWith("--radius-") || key.startsWith("--spacing-")) {
    return isSafeCssLengthValue(trimmed) || isSafeVarReference(trimmed);
  }

  return (
    isSimpleSafeCssColor(trimmed) ||
    isSafeColorMix(trimmed) ||
    isSafeCssLengthValue(trimmed) ||
    isSafeVarReference(trimmed)
  );
}

class PrototypePollutionKeyError extends Error {
  constructor(key: string) {
    super(`Forbidden prototype-pollution key "${key}" rejected in theme JSON.`);
    this.name = "PrototypePollutionKeyError";
  }
}

function parseJsonNoPrototypePollution(rawText: string): unknown {
  const stripped = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;

  const parsed: unknown = JSON.parse(stripped, (key, value: unknown) => {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new PrototypePollutionKeyError(key);
    }
    return value;
  });

  // Rebuild into null-prototype records while enforcing depth cap and re-verifying keys.
  const sanitizeClone = (node: unknown, depth: number): unknown => {
    if (depth > MAX_JSON_DEPTH) {
      throw new RangeError(`Theme JSON nesting depth exceeds maximum (${MAX_JSON_DEPTH}).`);
    }
    if (node === null || typeof node !== "object") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => sanitizeClone(item, depth + 1));
    }
    const clean = Object.create(null) as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(node)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new PrototypePollutionKeyError(key);
      }
      clean[key] = sanitizeClone((node as Record<string, unknown>)[key], depth + 1);
    }
    return clean;
  };

  return sanitizeClone(parsed, 0);
}

function validateSafeDisplayText(
  value: unknown,
  fieldName: string,
  maxLength: number,
  required: boolean,
):
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false; readonly message: string } {
  if (value === undefined) {
    return required
      ? { ok: false, message: `Theme field "${fieldName}" is required.` }
      : { ok: true, value: undefined };
  }
  if (typeof value !== "string") {
    return { ok: false, message: `Theme field "${fieldName}" must be a string.` };
  }
  const trimmed = value.trim();
  if (required && trimmed.length === 0) {
    return { ok: false, message: `Theme field "${fieldName}" must not be empty.` };
  }
  if (trimmed.length > maxLength) {
    return { ok: false, message: `Theme field "${fieldName}" exceeds max length (${maxLength}).` };
  }
  if (hasControlChar(trimmed) || /[<>]/.test(trimmed)) {
    return { ok: false, message: `Theme field "${fieldName}" contains forbidden characters.` };
  }
  return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

/**
 * Parses and validates a single custom theme JSON string (stripping UTF-8 BOM, rejecting
 * prototype-pollution keys, validating metadata, allowlisted `--*` keys, and safe CSS values).
 */
export function parseCustomThemeJson(
  rawText: string,
  fileName = "<memory>.json",
):
  | { readonly ok: true; readonly theme: LoadedCustomTheme }
  | { readonly ok: false; readonly error: CustomThemeLoadError } {
  let parsed: unknown;
  try {
    parsed = parseJsonNoPrototypePollution(rawText);
  } catch (error) {
    if (error instanceof PrototypePollutionKeyError) {
      return {
        ok: false,
        error: { fileName, code: "PROTOTYPE_POLLUTION_KEY", message: error.message },
      };
    }
    return {
      ok: false,
      error: {
        fileName,
        code: "INVALID_JSON",
        message: error instanceof Error ? error.message : "Invalid JSON syntax.",
      },
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: {
        fileName,
        code: "INVALID_SCHEMA",
        message: "Theme root value must be a JSON object.",
      },
    };
  }

  const root = parsed as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(root)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      return {
        ok: false,
        error: {
          fileName,
          code: "INVALID_SCHEMA",
          message: `Unknown top-level theme property "${key}".`,
        },
      };
    }
  }

  if (typeof root.id !== "string" || !THEME_ID_PATTERN.test(root.id)) {
    return {
      ok: false,
      error: {
        fileName,
        code: "INVALID_SCHEMA",
        message: 'Theme "id" must match /^[a-z0-9][a-z0-9_-]{0,63}$/.',
      },
    };
  }

  const nameRes = validateSafeDisplayText(root.name, "name", 80, true);
  if (!nameRes.ok) {
    return { ok: false, error: { fileName, code: "INVALID_SCHEMA", message: nameRes.message } };
  }

  if (root.mode !== "light" && root.mode !== "dark") {
    return {
      ok: false,
      error: {
        fileName,
        code: "INVALID_SCHEMA",
        message: 'Theme "mode" must be "light" or "dark".',
      },
    };
  }

  const descriptionRes = validateSafeDisplayText(root.description, "description", 240, false);
  if (!descriptionRes.ok) {
    return {
      ok: false,
      error: { fileName, code: "INVALID_SCHEMA", message: descriptionRes.message },
    };
  }
  const authorRes = validateSafeDisplayText(root.author, "author", 80, false);
  if (!authorRes.ok) {
    return { ok: false, error: { fileName, code: "INVALID_SCHEMA", message: authorRes.message } };
  }
  const versionRes = validateSafeDisplayText(root.version, "version", 32, false);
  if (!versionRes.ok) {
    return { ok: false, error: { fileName, code: "INVALID_SCHEMA", message: versionRes.message } };
  }

  const rawTokens = root.tokens;
  if (rawTokens === null || typeof rawTokens !== "object" || Array.isArray(rawTokens)) {
    return {
      ok: false,
      error: {
        fileName,
        code: "INVALID_SCHEMA",
        message: 'Theme "tokens" must be a plain object of CSS custom properties.',
      },
    };
  }

  const tokenRecord = rawTokens as Record<string, unknown>;
  const tokenKeys = Object.getOwnPropertyNames(tokenRecord).toSorted((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (tokenKeys.length === 0) {
    return {
      ok: false,
      error: {
        fileName,
        code: "INVALID_SCHEMA",
        message: 'Theme "tokens" must define at least one CSS variable token.',
      },
    };
  }
  if (tokenKeys.length > MAX_CUSTOM_THEME_TOKENS) {
    return {
      ok: false,
      error: {
        fileName,
        code: "INVALID_SCHEMA",
        message: `Theme "tokens" count (${tokenKeys.length}) exceeds maximum (${MAX_CUSTOM_THEME_TOKENS}).`,
      },
    };
  }

  const validatedTokens = Object.create(null) as Record<string, string>;
  for (const tokenKey of tokenKeys) {
    if (!isAllowedThemeTokenKey(tokenKey)) {
      return {
        ok: false,
        error: {
          fileName,
          code: "INVALID_TOKEN_KEY",
          message: `Theme token key "${tokenKey}" is not an allowlisted CSS custom property.`,
        },
      };
    }
    const rawValue = tokenRecord[tokenKey];
    if (typeof rawValue !== "string" || !isSafeThemeTokenValue(tokenKey, rawValue)) {
      return {
        ok: false,
        error: {
          fileName,
          code: "UNSAFE_TOKEN_VALUE",
          message: `Theme token "${tokenKey}" contains an invalid or unsafe CSS value.`,
        },
      };
    }
    validatedTokens[tokenKey] = rawValue.trim();
  }

  const theme: LoadedCustomTheme = {
    id: root.id,
    name: nameRes.value!,
    mode: root.mode,
    tokens: Object.freeze(validatedTokens),
    fileName,
    ...(descriptionRes.value !== undefined ? { description: descriptionRes.value } : {}),
    ...(authorRes.value !== undefined ? { author: authorRes.value } : {}),
    ...(versionRes.value !== undefined ? { version: versionRes.value } : {}),
  };

  return { ok: true, theme };
}

function resolveLoadOptions(options?: LoadCustomThemesOptions): {
  readonly maxThemes: number;
  readonly maxFileBytes: number;
} {
  const maxThemes = options?.maxThemes ?? MAX_CUSTOM_THEMES;
  const maxFileBytes = options?.maxFileBytes ?? MAX_CUSTOM_THEME_FILE_BYTES;
  if (!Number.isInteger(maxThemes) || maxThemes < 1 || maxThemes > MAX_CUSTOM_THEMES) {
    throw new RangeError(`maxThemes must be an integer in [1, ${MAX_CUSTOM_THEMES}].`);
  }
  if (
    !Number.isInteger(maxFileBytes) ||
    maxFileBytes < 1 ||
    maxFileBytes > MAX_CUSTOM_THEME_FILE_BYTES
  ) {
    throw new RangeError(`maxFileBytes must be an integer in [1, ${MAX_CUSTOM_THEME_FILE_BYTES}].`);
  }
  return { maxThemes, maxFileBytes };
}

async function readThemeFileBounded(
  filePath: string,
  fileName: string,
  maxFileBytes: number,
): Promise<
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: CustomThemeLoadError }
> {
  let lstatRes: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lstatRes = await fs.lstat(filePath);
  } catch (error) {
    return {
      ok: false,
      error: {
        fileName,
        code: "READ_ERROR",
        message: error instanceof Error ? error.message : "Failed to stat theme file.",
      },
    };
  }

  if (lstatRes.isSymbolicLink()) {
    return {
      ok: false,
      error: {
        fileName,
        code: "SYMLINK_REJECTED",
        message: "Symbolic link theme files are ignored.",
      },
    };
  }
  if (!lstatRes.isFile()) {
    return {
      ok: false,
      error: { fileName, code: "NON_REGULAR_FILE", message: "Non-regular file ignored." },
    };
  }
  if (lstatRes.size > maxFileBytes) {
    return {
      ok: false,
      error: {
        fileName,
        code: "FILE_TOO_LARGE",
        message: `Theme file size (${lstatRes.size} bytes) exceeds limit (${maxFileBytes} bytes).`,
      },
    };
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EPERM") {
      return {
        ok: false,
        error: {
          fileName,
          code: "SYMLINK_REJECTED",
          message: "Symbolic link rejected via O_NOFOLLOW.",
        },
      };
    }
    return {
      ok: false,
      error: {
        fileName,
        code: "READ_ERROR",
        message: error instanceof Error ? error.message : "Failed to open theme file.",
      },
    };
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return {
        ok: false,
        error: { fileName, code: "NON_REGULAR_FILE", message: "Non-regular file ignored." },
      };
    }
    if (fdStat.dev !== lstatRes.dev || fdStat.ino !== lstatRes.ino) {
      return {
        ok: false,
        error: {
          fileName,
          code: "SYMLINK_REJECTED",
          message: "File changed identity between lstat and open.",
        },
      };
    }
    if (fdStat.size > maxFileBytes) {
      return {
        ok: false,
        error: {
          fileName,
          code: "FILE_TOO_LARGE",
          message: `Theme file size (${fdStat.size} bytes) exceeds limit (${maxFileBytes} bytes).`,
        },
      };
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(32 * 1024, maxFileBytes + 1));
    while (true) {
      const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.byteLength, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxFileBytes) {
        return {
          ok: false,
          error: {
            fileName,
            code: "FILE_TOO_LARGE",
            message: `Theme file exceeded ${maxFileBytes} bytes while reading.`,
          },
        };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }

    const rawBytes = Buffer.concat(chunks, totalRead);
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      return { ok: true, text: decoder.decode(rawBytes) };
    } catch {
      return {
        ok: false,
        error: { fileName, code: "INVALID_UTF8", message: "Theme file is not valid UTF-8." },
      };
    }
  } finally {
    await handle.close();
  }
}

/**
 * Loads all valid custom theme JSON files from `themesDir` with complete per-file error
 * isolation, UTF-8 BOM stripping, symlink refusal, size/count limits, prototype-pollution
 * guards, and strict CSS token validation.
 */
export async function loadCustomThemesDir(
  themesDir: string,
  options?: LoadCustomThemesOptions,
): Promise<CustomThemesLoadResult> {
  const { maxThemes, maxFileBytes } = resolveLoadOptions(options);

  let dirStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    dirStat = await fs.lstat(themesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { themes: [], errors: [], skippedFiles: [] };
    }
    return {
      themes: [],
      errors: [
        {
          fileName: ".",
          code: "INVALID_DIRECTORY",
          message: error instanceof Error ? error.message : "Failed to inspect themes directory.",
        },
      ],
      skippedFiles: [],
    };
  }

  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return {
      themes: [],
      errors: [
        {
          fileName: ".",
          code: dirStat.isSymbolicLink() ? "SYMLINK_REJECTED" : "INVALID_DIRECTORY",
          message: dirStat.isSymbolicLink()
            ? "Themes directory cannot be a symbolic link."
            : "Themes path is not a directory.",
        },
      ],
      skippedFiles: [],
    };
  }

  const canonicalDir = await fs.realpath(themesDir);
  const entries = (await fs.readdir(canonicalDir, { withFileTypes: true })).toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  const themes: LoadedCustomTheme[] = [];
  const errors: CustomThemeLoadError[] = [];
  const skippedFiles: string[] = [];
  const seenIds = new Set<string>();

  for (const entry of entries) {
    const fileName = entry.name;

    // Ignore dotfiles, directories, and non-.json files.
    if (fileName.startsWith(".") || !fileName.toLowerCase().endsWith(".json")) {
      skippedFiles.push(fileName);
      continue;
    }

    if (entry.isSymbolicLink()) {
      errors.push({
        fileName,
        code: "SYMLINK_REJECTED",
        message: "Symbolic link theme files are ignored.",
      });
      continue;
    }

    if (!entry.isFile()) {
      skippedFiles.push(fileName);
      continue;
    }

    if (themes.length >= maxThemes) {
      errors.push({
        fileName,
        code: "MAX_THEMES_EXCEEDED",
        message: `Maximum custom theme count (${maxThemes}) reached; ignoring "${fileName}".`,
      });
      continue;
    }

    const fullPath = path.join(canonicalDir, fileName);
    const readRes = await readThemeFileBounded(fullPath, fileName, maxFileBytes);
    if (!readRes.ok) {
      errors.push(readRes.error);
      continue;
    }

    const parsedRes = parseCustomThemeJson(readRes.text, fileName);
    if (!parsedRes.ok) {
      errors.push(parsedRes.error);
      continue;
    }

    if (seenIds.has(parsedRes.theme.id)) {
      errors.push({
        fileName,
        code: "DUPLICATE_THEME_ID",
        message: `Duplicate theme id "${parsedRes.theme.id}" ignored.`,
      });
      continue;
    }

    seenIds.add(parsedRes.theme.id);
    themes.push(parsedRes.theme);
  }

  return { themes, errors, skippedFiles };
}

/**
 * Watches `themesDir` for `.json` theme file additions, edits, and deletions with debouncing,
 * serialized reloads, per-file error isolation, and a clean `dispose()` lifecycle handle.
 */
export function watchCustomThemesDir(
  themesDir: string,
  options: WatchCustomThemesOptions,
): CustomThemesWatcherHandle {
  const { maxThemes, maxFileBytes } = resolveLoadOptions(options);
  const rawDebounce =
    options.debounceMs !== undefined && Number.isFinite(options.debounceMs)
      ? Math.floor(options.debounceMs)
      : DEFAULT_THEME_WATCH_DEBOUNCE_MS;
  const debounceMs = Math.max(0, Math.min(5000, rawDebounce));

  let disposed = false;
  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let pendingReload = false;
  let latestSnapshot: CustomThemesLoadResult = { themes: [], errors: [], skippedFiles: [] };

  const deliverSnapshot = async (snapshot: CustomThemesLoadResult): Promise<void> => {
    if (disposed) return;
    latestSnapshot = snapshot;
    try {
      await options.onUpdate(snapshot);
    } catch (error) {
      options.onError?.(error);
    }
  };

  const runReload = async (): Promise<CustomThemesLoadResult> => {
    if (disposed) return latestSnapshot;
    if (inFlight) {
      pendingReload = true;
      return latestSnapshot;
    }

    inFlight = true;
    try {
      let shouldContinue = !disposed;
      while (shouldContinue) {
        pendingReload = false;
        const snapshot = await loadCustomThemesDir(themesDir, { maxThemes, maxFileBytes });
        if (disposed) return latestSnapshot;
        await deliverSnapshot(snapshot);
        shouldContinue = pendingReload && !disposed;
        if (!shouldContinue) {
          return snapshot;
        }
      }
      return latestSnapshot;
    } finally {
      inFlight = false;
    }
  };

  const scheduleReload = (): void => {
    if (disposed) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runReload().catch((error) => {
        options.onError?.(error);
      });
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const attachWatcher = async (): Promise<void> => {
    if (disposed) return;
    try {
      const dirStat = await fs.lstat(themesDir);
      if (disposed || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
      const canonicalDir = await fs.realpath(themesDir);
      if (disposed) return;

      const fsWatcher = watchFs(canonicalDir, { persistent: false }, (_eventType, rawName) => {
        if (disposed) return;
        if (typeof rawName === "string" && rawName.length > 0) {
          if (rawName.startsWith(".") || !rawName.toLowerCase().endsWith(".json")) {
            return;
          }
        }
        scheduleReload();
      });

      fsWatcher.on("error", (error) => {
        if (!disposed) {
          options.onError?.(error);
        }
      });

      if (disposed) {
        fsWatcher.close();
        return;
      }
      watcher = fsWatcher;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        options.onError?.(error);
      }
    }
  };

  const ready = (async (): Promise<CustomThemesLoadResult> => {
    await attachWatcher();
    return runReload();
  })();

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    pendingReload = false;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (watcher !== null) {
      try {
        watcher.close();
      } catch {
        // Ignore already-closed watcher errors on teardown.
      }
      watcher = null;
    }
  };

  return {
    ready,
    reload: runReload,
    getSnapshot: () => latestSnapshot,
    dispose,
    [Symbol.dispose]: dispose,
  };
}
