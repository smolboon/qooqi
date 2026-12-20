import type { ProviderEvent } from "@qooqi/contracts";

import { isProviderCredentialKey } from "../providerChildEnvironment.ts";

export const MAX_UNMAPPED_PROVIDER_DATA_JSON_CHARS = 16_000;

const MAX_UNMAPPED_PROVIDER_DETAIL_CHARS = 500;
const MAX_UNMAPPED_PROVIDER_NATIVE_TYPE_CHARS = 200;
const MAX_UNMAPPED_PROVIDER_PREVIEW_CHARS = 2_000;
const MAX_UNMAPPED_PROVIDER_STRUCTURE_DEPTH = 64;
const REDACTED_VALUE = "[REDACTED]";
const LOSSLESS_JSON = JSON as typeof JSON & {
  isRawJSON(value: unknown): boolean;
  rawJSON(value: string): unknown;
};
const parseJsonWithSource = JSON.parse as (
  value: string,
  reviver: (key: string, value: unknown, context?: { readonly source: string }) => unknown,
) => unknown;
const BURST_METHOD_SUFFIX = /(?:delta|progress|partial|chunk|update|updated)$/iu;
const COOKIE_HEADER_PATTERN = /\b((?:set[-_ ]?cookie|cookie)\s*:\s*)[^\r\n]+/giu;
const URL_CREDENTIAL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]*:[^/\s@]+@/giu;
const CREDENTIAL_ASSIGNMENT_PATTERN =
  /\b((?:(?:proxy[-_ ]?)?authorization|api[-_ ]?key|private[-_ ]?key|(?:set[-_ ]?)?cookie|(?:access|refresh|session)[-_ ]?token|token|password|passwd|passphrase|client[-_ ]?secret|(?:aws[-_ ]?)?secret(?:[-_ ]?(?:access[-_ ]?)?key)?|credentials?)\s*(?::|=)\s*)(?:bearer\s+)?(?!\[REDACTED\])(?:\$'(?:\\[\s\S]|[^'\\])*(?:'|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|(?:\\[\s\S]|[^\s,;\\])+)/giu;
const ENV_CREDENTIAL_ASSIGNMENT_PREFIX_PATTERN =
  /(?<![A-Za-z0-9_.-])((["']?)([A-Za-z0-9_.-]+)\2\s*(?::|=)\s*)/giu;
const ENV_CREDENTIAL_TUPLE_PREFIX_PATTERN = /((?:^|,|\[)\s*(["'])([A-Za-z0-9_.-]+)\2\s*,\s*)/giu;
const JSON_NAME_FIELD_STICKY =
  /(?:"name"|'name'|name)\s*:\s*(["'])((?:\\[\s\S]|(?!\1)[\s\S])*)\1/iuy;
const JSON_VALUE_FIELD_STICKY =
  /((?:"value"|'value'|value)\s*:\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|`(?:\\[\s\S]|[^`\\])*(?:`|$)|[^\s,;}]+)/iuy;
const BEARER_CREDENTIAL_PATTERN = /\b(bearer\s+)[A-Za-z0-9._~+/=-]+/giu;
const BEARER_PREFIX_STICKY = /bearer\s+/iuy;
const PEM_BEGIN_STICKY = /-----BEGIN ([A-Z0-9][A-Z0-9 -]*?)-----/uy;
const CREDENTIAL_VALUE_DELIM_PATTERN = /\s|[,;}\]]/u;
const NON_ALNUM_PATTERN = /[^a-z0-9]/giu;
const CAMEL_BOUNDARY_UPPER_PATTERN = /([A-Z]+)([A-Z][a-z])/gu;
const CAMEL_BOUNDARY_LOWER_PATTERN = /([a-z0-9])([A-Z])/gu;
const ALNUM_TOKEN_PATTERN = /[a-z0-9]+/gu;
const SENSITIVE_KEY_MODIFIERS = new Set(["api", "private", "proxy", "secret"]);
const MAX_SENSITIVE_NAME_CACHE_ENTRIES = 512;
const sensitiveEnvironmentNameCache = new Map<string, boolean>();
const EXACT_SENSITIVE_KEYS = new Set([
  "authorization",
  "proxyauthorization",
  "apikey",
  "awsaccesskeyid",
  "password",
  "passphrase",
  "cookie",
  "setcookie",
  "credential",
  "credentials",
  "privatekey",
]);
const SENSITIVE_TERMINAL_TOKENS = new Set([
  "authorization",
  "cookie",
  "credential",
  "credentials",
  "passphrase",
  "password",
  "secret",
  "token",
]);
const SENSITIVE_ENV_NAME_SUFFIXES = [
  "accesskeyid",
  "apikey",
  "password",
  "passwd",
  "passphrase",
  "privatekey",
  "secretkey",
  "secret",
  "token",
] as const;

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

function redactText(value: string): string {
  if (value.length === 0) {
    return value;
  }
  let current = value;
  if (current.includes(":")) {
    current = current.replace(COOKIE_HEADER_PATTERN, `$1${REDACTED_VALUE}`);
    if (current.includes("://") && current.includes("@")) {
      current = current.replace(URL_CREDENTIAL_PATTERN, `$1${REDACTED_VALUE}@`);
    }
  }
  if (current.includes("{") || current.includes("[")) {
    current = redactSerializedJsonContainers(current);
  }
  if (current.includes("{")) {
    current = redactInspectedNamedValueObjects(current);
  }
  if (current.includes(",")) {
    current = redactEnvironmentTuples(current);
  }
  if (current.includes("=") || current.includes(":")) {
    current = redactEnvironmentAssignments(current);
    current = current.replace(CREDENTIAL_ASSIGNMENT_PATTERN, `$1${REDACTED_VALUE}`);
  }
  if (current.length >= 8 && (current.includes("b") || current.includes("B"))) {
    current = current.replace(BEARER_CREDENTIAL_PATTERN, `$1${REDACTED_VALUE}`);
  }
  return current;
}

function credentialValueEnd(value: string, valueStart: number): number {
  let index = valueStart;
  BEARER_PREFIX_STICKY.lastIndex = index;
  const bearerPrefix = BEARER_PREFIX_STICKY.exec(value)?.[0];
  if (bearerPrefix) {
    index += bearerPrefix.length;
  }

  let quote: "'" | '"' | "`" | undefined;
  if (value.startsWith("$'", index)) {
    quote = "'";
    index += 2;
  } else {
    const character = value[index];
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
      index += 1;
    }
  }

  if (!quote) {
    if (value.startsWith("-----BEGIN ", index)) {
      PEM_BEGIN_STICKY.lastIndex = index;
      const pemBegin = PEM_BEGIN_STICKY.exec(value);
      if (pemBegin) {
        const endMarker = `-----END ${pemBegin[1]}-----`;
        const endIndex = value.indexOf(endMarker, index + pemBegin[0].length);
        return endIndex < 0 ? value.length : endIndex + endMarker.length;
      }
    }
    const startChar = value.charCodeAt(index);
    if (startChar === 0x7b || startChar === 0x5b) {
      return structuredCredentialValueEnd(value, index);
    }
  }

  const length = value.length;
  while (index < length) {
    const code = value.charCodeAt(index);
    if (code === 0x5c && index + 1 < length) {
      index += 2;
    } else if (quote !== undefined) {
      if (code === quote.charCodeAt(0)) {
        quote = undefined;
      }
      index += 1;
    } else if (code === 0x27 || code === 0x22 || code === 0x60) {
      quote = value[index] as "'" | '"' | "`";
      index += 1;
    } else if (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x2c ||
      code === 0x3b ||
      code === 0x7d ||
      code === 0x5d ||
      ((code < 0x20 || code >= 0x80) && CREDENTIAL_VALUE_DELIM_PATTERN.test(value[index] ?? ""))
    ) {
      break;
    } else {
      index += 1;
    }
  }
  return index;
}

function structuredCredentialValueEnd(value: string, valueStart: number): number {
  const closingCharacters: string[] = [];
  let quote: "'" | '"' | "`" | undefined;
  let escaped = false;
  for (let index = valueStart; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
    } else if (character === "{" || character === "[") {
      if (closingCharacters.length >= MAX_UNMAPPED_PROVIDER_STRUCTURE_DEPTH) {
        return value.length;
      }
      closingCharacters.push(character === "{" ? "}" : "]");
    } else if (character === closingCharacters.at(-1)) {
      closingCharacters.pop();
      if (closingCharacters.length === 0) {
        return index + 1;
      }
    } else if (character === "}" || character === "]") {
      return value.length;
    }
  }
  return value.length;
}

function redactEnvironmentAssignments(value: string): string {
  let redacted = "";
  let cursor = 0;
  for (const match of value.matchAll(ENV_CREDENTIAL_ASSIGNMENT_PREFIX_PATTERN)) {
    const name = match[3];
    if (
      !name ||
      !isSensitiveEnvironmentName(name) ||
      match.index === undefined ||
      match.index < cursor
    ) {
      continue;
    }
    const valueStart = match.index + match[0].length;
    if (value.startsWith(REDACTED_VALUE, valueStart)) {
      continue;
    }
    const valueEnd = credentialValueEnd(value, valueStart);
    redacted += value.slice(cursor, match.index) + match[0] + REDACTED_VALUE;
    cursor = valueEnd;
  }
  return cursor === 0 ? value : redacted + value.slice(cursor);
}

function redactEnvironmentTuples(value: string): string {
  let redacted = "";
  let cursor = 0;
  for (const match of value.matchAll(ENV_CREDENTIAL_TUPLE_PREFIX_PATTERN)) {
    const name = match[3];
    if (
      !name ||
      !isSensitiveEnvironmentName(name) ||
      match.index === undefined ||
      match.index < cursor
    ) {
      continue;
    }
    const valueStart = match.index + match[0].length;
    if (value.startsWith(REDACTED_VALUE, valueStart)) {
      continue;
    }
    const valueEnd = credentialValueEnd(value, valueStart);
    redacted += value.slice(cursor, match.index) + match[0] + REDACTED_VALUE;
    cursor = valueEnd;
  }
  return cursor === 0 ? value : redacted + value.slice(cursor);
}

function redactSerializedJsonContainers(value: string): string {
  let redacted = "";
  let cursor = 0;
  let changed = false;
  let containerStart = -1;
  const closingCharacters: number[] = [];
  let inString = false;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (closingCharacters.length === 0) {
      if (code === 0x7b || code === 0x5b) {
        containerStart = index;
        closingCharacters.push(code === 0x7b ? 0x7d : 0x5d);
        inString = false;
        escaped = false;
      }
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === 0x5c) {
        escaped = true;
      } else if (code === 0x22) {
        inString = false;
      }
      continue;
    }
    if (code === 0x22) {
      inString = true;
    } else if (code === 0x7b || code === 0x5b) {
      if (closingCharacters.length >= MAX_UNMAPPED_PROVIDER_STRUCTURE_DEPTH) {
        return REDACTED_VALUE;
      }
      closingCharacters.push(code === 0x7b ? 0x7d : 0x5d);
    } else if (code === closingCharacters[closingCharacters.length - 1]) {
      closingCharacters.pop();
      if (closingCharacters.length === 0 && containerStart >= 0) {
        const serializedValue = value.slice(containerStart, index + 1);
        const replacement = redactParsedJsonValue(serializedValue);
        if (replacement !== serializedValue) {
          redacted += value.slice(cursor, containerStart) + replacement;
          cursor = index + 1;
          changed = true;
        }
        containerStart = -1;
      }
    } else if (code === 0x7d || code === 0x5d) {
      closingCharacters.length = 0;
      containerStart = -1;
    }
  }

  return changed ? redacted + value.slice(cursor) : value;
}

function redactParsedJsonValue(serializedValue: string): string {
  try {
    const parsed = parseJsonWithSource(serializedValue, (_key, value, context) =>
      typeof value === "number" && context ? LOSSLESS_JSON.rawJSON(context.source) : value,
    );
    const result = redactParsedEnvironmentValue(parsed);
    return result.changed ? JSON.stringify(result.value) : serializedValue;
  } catch {
    return serializedValue;
  }
}

function redactParsedEnvironmentValue(
  value: unknown,
  depth = 0,
): { value: unknown; changed: boolean } {
  if (LOSSLESS_JSON.isRawJSON(value)) {
    return { value, changed: false };
  }
  if (
    depth >= MAX_UNMAPPED_PROVIDER_STRUCTURE_DEPTH &&
    value !== null &&
    typeof value === "object"
  ) {
    return { value: REDACTED_VALUE, changed: true };
  }
  if (Array.isArray(value)) {
    if (isSensitiveEnvironmentTuple(value)) {
      return {
        value: [value[0], REDACTED_VALUE],
        changed: value[1] !== REDACTED_VALUE,
      };
    }
    let changed = false;
    const entries = value.map((entry) => {
      const result = redactParsedEnvironmentValue(entry, depth + 1);
      changed ||= result.changed;
      return result.value;
    });
    return { value: entries, changed };
  }
  if (typeof value === "string") {
    const redacted = redactText(value);
    return { value: redacted, changed: redacted !== value };
  }
  if (value === null || typeof value !== "object") {
    return { value, changed: false };
  }

  const record = value as Record<string, unknown>;
  const namedValueIsSensitive =
    typeof record.name === "string" && isSensitiveEnvironmentName(record.name);
  let changed = false;
  const entries = Object.entries(record).map(([key, entry]) => {
    if (isSensitiveEnvironmentName(key) || (namedValueIsSensitive && key === "value")) {
      changed ||= entry !== REDACTED_VALUE;
      return [key, REDACTED_VALUE] as const;
    }
    const result = redactParsedEnvironmentValue(entry, depth + 1);
    changed ||= result.changed;
    return [key, result.value] as const;
  });
  return { value: Object.fromEntries(entries), changed };
}

function sanitizeText(value: string, maxChars: number): string {
  const redacted = redactText(value);
  return redacted.length <= maxChars
    ? redacted
    : `${redacted.slice(0, Math.max(0, maxChars - 3))}...`;
}

function keyTokens(key: string): ReadonlyArray<string> {
  return (
    key
      .replace(CAMEL_BOUNDARY_UPPER_PATTERN, "$1 $2")
      .replace(CAMEL_BOUNDARY_LOWER_PATTERN, "$1 $2")
      .toLowerCase()
      .match(ALNUM_TOKEN_PATTERN) ?? []
  );
}

function computeIsSensitiveEnvironmentName(name: string): boolean {
  if (isProviderCredentialKey(name)) {
    return true;
  }
  const normalized = name.replace(NON_ALNUM_PATTERN, "").toLowerCase();
  if (EXACT_SENSITIVE_KEYS.has(normalized)) {
    return true;
  }
  for (let index = 0; index < SENSITIVE_ENV_NAME_SUFFIXES.length; index += 1) {
    if (normalized.endsWith(SENSITIVE_ENV_NAME_SUFFIXES[index]!)) {
      return true;
    }
  }
  const tokens = keyTokens(name);
  const terminal = tokens[tokens.length - 1];
  if (terminal === undefined) {
    return false;
  }
  if (SENSITIVE_TERMINAL_TOKENS.has(terminal)) {
    return true;
  }
  if (terminal === "key") {
    for (let index = 0; index < tokens.length - 1; index += 1) {
      if (SENSITIVE_KEY_MODIFIERS.has(tokens[index]!)) {
        return true;
      }
    }
  }
  return false;
}

function isSensitiveEnvironmentName(name: string): boolean {
  const cached = sensitiveEnvironmentNameCache.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const sensitive = computeIsSensitiveEnvironmentName(name);
  if (sensitiveEnvironmentNameCache.size >= MAX_SENSITIVE_NAME_CACHE_ENTRIES) {
    const oldest = sensitiveEnvironmentNameCache.keys().next().value;
    if (oldest !== undefined) {
      sensitiveEnvironmentNameCache.delete(oldest);
    }
  }
  sensitiveEnvironmentNameCache.set(name, sensitive);
  return sensitive;
}

function isSensitiveEnvironmentTuple(value: ReadonlyArray<unknown>): boolean {
  return value.length === 2 && typeof value[0] === "string" && isSensitiveEnvironmentName(value[0]);
}

interface TextReplacement {
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

interface InspectedObjectFrame {
  nameSeen: boolean;
  sensitiveName: boolean;
  valueSeen: boolean;
  valueReplacement: TextReplacement | null;
}

function redactInspectedNamedValueObjects(value: string): string {
  const frames: InspectedObjectFrame[] = [];
  const replacements: TextReplacement[] = [];
  let quote = 0;
  let escaped = false;
  const length = value.length;

  for (let index = 0; index < length; index += 1) {
    const code = value.charCodeAt(index);
    if (quote !== 0) {
      if (escaped) {
        escaped = false;
      } else if (code === 0x5c) {
        escaped = true;
      } else if (code === quote) {
        quote = 0;
      }
      continue;
    }

    const activeFrame = frames.length > 0 ? frames[frames.length - 1] : undefined;
    if (activeFrame !== undefined) {
      const isDoubleOrSingleQuote = code === 0x22 || code === 0x27;
      const nextCode =
        isDoubleOrSingleQuote && index + 1 < length ? value.charCodeAt(index + 1) : 0;
      let matchedNameAtIndex = false;
      if (
        !activeFrame.nameSeen &&
        ((isDoubleOrSingleQuote && (nextCode === 0x6e || nextCode === 0x4e)) ||
          ((code === 0x6e || code === 0x4e) &&
            (index === 0 || !isAsciiWordChar(value.charCodeAt(index - 1)))))
      ) {
        JSON_NAME_FIELD_STICKY.lastIndex = index;
        const nameMatch = JSON_NAME_FIELD_STICKY.exec(value);
        if (nameMatch !== null) {
          matchedNameAtIndex = true;
          activeFrame.nameSeen = true;
          activeFrame.sensitiveName = Boolean(
            nameMatch[2] && isSensitiveEnvironmentName(nameMatch[2]),
          );
        }
      }
      if (
        !matchedNameAtIndex &&
        !activeFrame.valueSeen &&
        ((isDoubleOrSingleQuote && (nextCode === 0x76 || nextCode === 0x56)) ||
          ((code === 0x76 || code === 0x56) &&
            (index === 0 || !isAsciiWordChar(value.charCodeAt(index - 1)))))
      ) {
        JSON_VALUE_FIELD_STICKY.lastIndex = index;
        const valueMatch = JSON_VALUE_FIELD_STICKY.exec(value);
        if (valueMatch !== null) {
          activeFrame.valueSeen = true;
          if (!valueMatch[0].includes(REDACTED_VALUE)) {
            activeFrame.valueReplacement = {
              start: index,
              end: index + valueMatch[0].length,
              value: `${valueMatch[1]}${REDACTED_VALUE}`,
            };
          }
        }
      }
    }

    if (code === 0x27 || code === 0x22 || code === 0x60) {
      quote = code;
    } else if (code === 0x7b) {
      if (frames.length >= MAX_UNMAPPED_PROVIDER_STRUCTURE_DEPTH) {
        return REDACTED_VALUE;
      }
      frames.push({
        nameSeen: false,
        sensitiveName: false,
        valueSeen: false,
        valueReplacement: null,
      });
    } else if (code === 0x7d) {
      const closed = frames.pop();
      if (closed !== undefined && closed.sensitiveName && closed.valueReplacement !== null) {
        replacements.push(closed.valueReplacement);
      }
    }
  }

  for (let index = 0; index < frames.length; index += 1) {
    const unclosed = frames[index]!;
    if (unclosed.sensitiveName && unclosed.valueReplacement !== null) {
      replacements.push(unclosed.valueReplacement);
    }
  }

  if (replacements.length === 0) {
    return value;
  }
  replacements.sort((left, right) => left.start - right.start || right.end - left.end);
  let redacted = "";
  let cursor = 0;
  for (let index = 0; index < replacements.length; index += 1) {
    const replacement = replacements[index]!;
    if (replacement.start < cursor) {
      continue;
    }
    redacted += value.slice(cursor, replacement.start) + replacement.value;
    cursor = replacement.end;
  }
  return redacted + value.slice(cursor);
}

function redactValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === "string") return redactText(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value !== "object") return null;
  if (depth >= MAX_UNMAPPED_PROVIDER_STRUCTURE_DEPTH) return REDACTED_VALUE;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    if (isSensitiveEnvironmentTuple(value)) {
      return [value[0], REDACTED_VALUE];
    }
    return value.map((entry) => redactValue(entry, seen, depth + 1));
  }

  const namedValueIsSensitive =
    "name" in value && typeof value.name === "string" && isSensitiveEnvironmentName(value.name);
  const redacted: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    redacted[key] =
      isSensitiveEnvironmentName(key) || (namedValueIsSensitive && key === "value")
        ? REDACTED_VALUE
        : redactValue(entry, seen, depth + 1);
  }
  return redacted;
}

export function sanitizeUnmappedProviderData(value: unknown): unknown {
  const redacted = redactValue(value);
  const serialized = JSON.stringify(redacted) ?? "null";
  if (serialized.length <= MAX_UNMAPPED_PROVIDER_DATA_JSON_CHARS) {
    return redacted;
  }
  return {
    __qooqiTruncated: true,
    originalJsonChars: serialized.length,
    preview: `${serialized.slice(0, MAX_UNMAPPED_PROVIDER_PREVIEW_CHARS - 3)}...`,
  };
}

export function sanitizeUnmappedProviderDetail(
  value: string | undefined,
  maxChars = MAX_UNMAPPED_PROVIDER_DETAIL_CHARS,
): string | undefined {
  return value === undefined ? undefined : sanitizeText(value, maxChars);
}

export function sanitizeUnmappedProviderNativeType(value: string): string {
  return sanitizeText(value, MAX_UNMAPPED_PROVIDER_NATIVE_TYPE_CHARS);
}

export function sanitizeUnmappedProviderEvent(event: ProviderEvent): ProviderEvent {
  return {
    ...event,
    method: sanitizeUnmappedProviderNativeType(event.method),
    ...(event.message !== undefined
      ? { message: sanitizeText(event.message, MAX_UNMAPPED_PROVIDER_DETAIL_CHARS) }
      : {}),
    ...(event.textDelta !== undefined
      ? { textDelta: sanitizeText(event.textDelta, MAX_UNMAPPED_PROVIDER_DETAIL_CHARS) }
      : {}),
    ...(event.payload !== undefined
      ? { payload: sanitizeUnmappedProviderData(event.payload) }
      : {}),
  };
}

export function makeUnmappedProviderEventGate(maxTrackedBursts = 128) {
  const surfacedBursts = new Set<string>();
  return (event: ProviderEvent): boolean => {
    if (!BURST_METHOD_SUFFIX.test(event.method)) return true;
    const generation = event.lifecycleGeneration?.slice(0, 200) ?? "session";
    const key = `${event.threadId}\u0000${generation}\u0000${sanitizeUnmappedProviderNativeType(event.method)}`;
    if (surfacedBursts.has(key)) return false;
    if (surfacedBursts.size >= Math.max(1, maxTrackedBursts)) {
      const oldest = surfacedBursts.values().next().value;
      if (oldest !== undefined) surfacedBursts.delete(oldest);
    }
    surfacedBursts.add(key);
    return true;
  };
}
