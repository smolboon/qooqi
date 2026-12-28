import { parse as parseToml } from "smol-toml";

const QOOQI_MANAGED_MCP_TABLE_HEADER = "[mcp_servers.qooqi]";
export const QOOQI_COMPETING_BROWSER_PLUGIN_SECTION_HEADERS = [
  '[plugins."browser@openai-bundled"]',
  '[plugins."chrome@openai-bundled"]',
  '[plugins."computer-use@openai-bundled"]',
] as const;
export const MAX_CONFIG_SUPPRESSION_SECTIONS = 32;
const MAX_CONFIG_SUPPRESSION_HEADER_LENGTH = 256;
const CONFLICTING_LOCAL_BROWSER_PLUGIN_SECTION_PATTERN =
  /^\[plugins\."[a-z0-9][a-z0-9-]{5}-browser@local"\]$/;

export function isSafePluginSectionHeader(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_CONFIG_SUPPRESSION_HEADER_LENGTH &&
    /^\[plugins\."[^"\r\n]+"\]$/.test(value)
  );
}

export function findConflictingLocalBrowserPluginSections(config: string): readonly string[] {
  const parsed = splitConfigLines(config);
  return [
    ...new Set(
      parsed.lines
        .filter((_, index) => parsed.structural[index])
        .map((line) => line.trim())
        .filter((line) => CONFLICTING_LOCAL_BROWSER_PLUGIN_SECTION_PATTERN.test(line)),
    ),
  ];
}

export function disableCodexConfigSections(
  config: string,
  sectionHeaders: readonly string[],
  appendMissing = false,
): string {
  const targetsByName = new Map<string, string>();
  for (const header of sectionHeaders) {
    if (!isSafePluginSectionHeader(header)) continue;
    const tableName = normalizeTomlTableHeaderName(header);
    if (tableName !== undefined && !targetsByName.has(tableName)) {
      targetsByName.set(tableName, header);
    }
  }
  const lines = config.split(/\r?\n/);
  const { structural } = splitConfigLines(config);
  const output: string[] = [];
  let inTargetSection = false;
  const seenTargetSections = new Set<string>();
  let targetSectionHasEnabled = false;

  const closeTargetSection = () => {
    if (inTargetSection && !targetSectionHasEnabled) {
      output.push("enabled = false");
    }
  };

  for (const [index, line] of lines.entries()) {
    if (!structural[index]) {
      output.push(line);
      continue;
    }
    const tableName = normalizeTomlTableHeaderName(line);
    if (tableName !== undefined) {
      closeTargetSection();
      inTargetSection = targetsByName.has(tableName);
      if (inTargetSection) seenTargetSections.add(tableName);
      targetSectionHasEnabled = false;
      output.push(line);
      continue;
    }

    const enabledValueIndex = inTargetSection
      ? findTomlKeyAssignmentValueIndex(line, "enabled")
      : undefined;
    if (enabledValueIndex !== undefined) {
      if (!/^(?:true|false)[\t ]*(?:#.*)?$/.test(line.slice(enabledValueIndex))) {
        throw new Error("Codex plugin enabled must be a boolean before Qooqi can disable it.");
      }
      output.push("enabled = false");
      targetSectionHasEnabled = true;
      continue;
    }

    output.push(line);
  }

  closeTargetSection();

  if (appendMissing) {
    for (const [tableName, header] of targetsByName) {
      if (seenTargetSections.has(tableName)) continue;
      if (output.length > 0 && output.at(-1)?.trim()) {
        output.push("");
      }
      output.push(header, "enabled = false");
    }
  }

  return output.join("\n");
}

export function disableCompetingCodexBrowserPluginsInConfig(config: string): string {
  return disableCodexConfigSections(
    config,
    [
      ...QOOQI_COMPETING_BROWSER_PLUGIN_SECTION_HEADERS,
      ...findConflictingLocalBrowserPluginSections(config),
    ],
    true,
  );
}

type TomlMultilineDelimiter = '"""' | "'''";

interface ConfigLines {
  readonly lines: readonly string[];
  readonly structural: readonly boolean[];
}

function countRun(line: string, index: number, char: string): number {
  let count = 0;
  while (line[index + count] === char) {
    count += 1;
  }
  return count;
}

function scanTomlLine(
  line: string,
  open: TomlMultilineDelimiter | undefined,
): TomlMultilineDelimiter | undefined {
  let state = open;
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (state === undefined) {
      if (char === "#") {
        return undefined;
      }
      if (line.startsWith('"""', index)) {
        state = '"""';
        index += 3;
      } else if (line.startsWith("'''", index)) {
        state = "'''";
        index += 3;
      } else if (char === '"') {
        index += 1;
        while (index < line.length && line[index] !== '"') {
          index += line[index] === "\\" ? 2 : 1;
        }
        index += 1;
      } else if (char === "'") {
        const close = line.indexOf("'", index + 1);
        if (close === -1) {
          return undefined;
        }
        index = close + 1;
      } else {
        index += 1;
      }
      continue;
    }
    if (state === '"""' && char === "\\") {
      index += 2;
      continue;
    }
    const quotes = countRun(line, index, state[0] ?? "");
    if (quotes >= 3) {
      // TOML allows up to two extra quotes right before the closing delimiter.
      state = undefined;
      index += Math.min(quotes, 5);
      continue;
    }
    index += Math.max(quotes, 1);
  }
  return state;
}

function splitConfigLines(config: string): ConfigLines {
  const lines = config.split("\n");
  const structural: boolean[] = [];
  let open: TomlMultilineDelimiter | undefined;
  for (const line of lines) {
    structural.push(open === undefined);
    open = scanTomlLine(line, open);
  }
  return { lines, structural };
}

function findManagedConfigBlock(
  config: ConfigLines,
  from = 0,
): { readonly begin: number; readonly end: number } | undefined {
  let begin: number | undefined;
  for (let index = from; index < config.lines.length; index += 1) {
    if (!config.structural[index]) {
      continue;
    }
    const rawLine = config.lines[index] ?? "";
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === QOOQI_MANAGED_CODEX_CONFIG_BEGIN) {
      begin = index;
    } else if (line === QOOQI_MANAGED_CODEX_CONFIG_END && begin !== undefined) {
      return { begin, end: index };
    }
  }
  return undefined;
}

function appendConfigBlock(config: string, block: string): string {
  const base = config.trimEnd();
  return base.length > 0 ? `${base}\n\n${block}\n` : `${block}\n`;
}

export const QOOQI_MANAGED_CODEX_CONFIG_BEGIN = "# >>> qooqi managed config >>>";
export const QOOQI_MANAGED_CODEX_CONFIG_END = "# <<< qooqi managed config <<<";

export function extractManagedCodexConfigSection(config: string): string | undefined {
  const parsed = splitConfigLines(config);
  const block = findManagedConfigBlock(parsed);
  if (!block) {
    return undefined;
  }
  const content = parsed.lines
    .slice(block.begin + 1, block.end)
    .join("\n")
    .trim();
  return content.length > 0 ? content : undefined;
}

function normalizeTomlTableHeaderName(line: string): string | undefined {
  const match = /^\s*\[\s*(.*?)\s*\]\s*(?:#.*)?$/.exec(line);
  if (!match) {
    return undefined;
  }
  const tableName = match[1];
  if (tableName === undefined) {
    return undefined;
  }
  const parts: string[] = [];
  let index = 0;
  const skipWhitespace = () => {
    while (index < tableName.length && /[\t ]/.test(tableName[index]!)) index += 1;
  };
  const parseBasicQuotedKey = (): string | undefined => {
    index += 1;
    let value = "";
    while (index < tableName.length) {
      const character = tableName[index++]!;
      if (character === '"') return value;
      if (character !== "\\") {
        if (character.charCodeAt(0) < 0x20) return undefined;
        value += character;
        continue;
      }
      const escape = tableName[index++];
      const simpleEscapes: Readonly<Record<string, string>> = {
        b: "\b",
        t: "\t",
        n: "\n",
        f: "\f",
        r: "\r",
        '"': '"',
        "\\": "\\",
      };
      if (escape !== undefined && simpleEscapes[escape] !== undefined) {
        value += simpleEscapes[escape];
        continue;
      }
      if (escape !== "u" && escape !== "U") return undefined;
      const length = escape === "u" ? 4 : 8;
      const hexadecimal = tableName.slice(index, index + length);
      if (!new RegExp(`^[0-9A-Fa-f]{${length}}$`).test(hexadecimal)) return undefined;
      const codePoint = Number.parseInt(hexadecimal, 16);
      if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return undefined;
      value += String.fromCodePoint(codePoint);
      index += length;
    }
    return undefined;
  };
  const parseLiteralQuotedKey = (): string | undefined => {
    index += 1;
    const end = tableName.indexOf("'", index);
    if (end === -1) return undefined;
    const value = tableName.slice(index, end);
    index = end + 1;
    return value;
  };

  while (index < tableName.length) {
    skipWhitespace();
    let part: string | undefined;
    if (tableName[index] === '"') {
      part = parseBasicQuotedKey();
    } else if (tableName[index] === "'") {
      part = parseLiteralQuotedKey();
    } else {
      const start = index;
      while (index < tableName.length && /[A-Za-z0-9_-]/.test(tableName[index]!)) index += 1;
      part = index > start ? tableName.slice(start, index) : undefined;
    }
    if (part === undefined) return undefined;
    parts.push(part);
    skipWhitespace();
    if (index === tableName.length) break;
    if (tableName[index] !== ".") return undefined;
    index += 1;
    skipWhitespace();
    if (index === tableName.length) return undefined;
  }
  return parts.length > 0 ? JSON.stringify(parts) : undefined;
}

interface TomlTableHeaderLocation {
  readonly index: number;
  readonly end: number;
}

function findTomlTableHeader(config: string, header: string): TomlTableHeaderLocation | undefined {
  const target = normalizeTomlTableHeaderName(header);
  if (!target) {
    return undefined;
  }
  let offset = 0;
  const parsed = splitConfigLines(config);
  for (const [index, rawLine] of parsed.lines.entries()) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (parsed.structural[index] && normalizeTomlTableHeaderName(line) === target) {
      return { index: offset, end: offset + line.length };
    }
    offset += rawLine.length + 1;
  }
  return undefined;
}

function findNextTomlTableHeaderIndex(config: string, start: number): number {
  const tail = config.slice(start);
  let offset = 0;
  const parsed = splitConfigLines(tail);
  for (const [index, rawLine] of parsed.lines.entries()) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (parsed.structural[index] && normalizeTomlTableHeaderName(line) !== undefined) {
      return start + offset;
    }
    offset += rawLine.length + 1;
  }
  return config.length;
}

export function configHasTomlTableHeader(config: string, header: string): boolean {
  return findTomlTableHeader(config, header) !== undefined;
}

function splitTomlTables(snippet: string): string[] {
  const tables: string[] = [];
  let current: string[] = [];
  const parsed = splitConfigLines(snippet);
  for (const [index, line] of parsed.lines.entries()) {
    if (parsed.structural[index] && /^\s*\[/.test(line) && current.length > 0) {
      tables.push(current.join("\n").trim());
      current = [];
    }
    current.push(line);
  }
  if (current.length > 0) {
    tables.push(current.join("\n").trim());
  }
  return tables.filter((table) => table.length > 0);
}

function findTomlTableHeaderInNamespace(
  config: string,
  namespaceHeader: string,
): TomlTableHeaderLocation | undefined {
  const namespace = normalizeTomlTableHeaderName(namespaceHeader);
  if (!namespace) {
    return undefined;
  }
  const descendantPrefix = `${namespace.slice(0, -1)},`;
  let offset = 0;
  const parsed = splitConfigLines(config);
  for (const [index, rawLine] of parsed.lines.entries()) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const table = normalizeTomlTableHeaderName(line);
    if (parsed.structural[index] && (table === namespace || table?.startsWith(descendantPrefix))) {
      return { index: offset, end: offset + line.length };
    }
    offset += rawLine.length + 1;
  }
  return undefined;
}

function removeTomlTableNamespace(config: string, namespaceHeader: string): string {
  let result = config;
  while (true) {
    const match = findTomlTableHeaderInNamespace(result, namespaceHeader);
    if (!match) {
      return result;
    }
    const tableEnd = findNextTomlTableHeaderIndex(result, match.end);
    result = `${result.slice(0, match.index)}${result.slice(tableEnd)}`;
  }
}

function findTomlKeyAssignmentValueIndex(line: string, key: string): number | undefined {
  const match = /^[\t ]*("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|[A-Za-z0-9_-]+)[\t ]*=[\t ]*/.exec(line);
  if (!match || normalizeTomlTableHeaderName(`[${match[1]}]`) !== JSON.stringify([key])) {
    return undefined;
  }
  return match[0].length;
}

function mergeTomlStringArrayValues(
  config: string,
  tableHeader: string,
  key: string,
  values: readonly string[],
): string {
  const additions = [...new Set(values.filter(Boolean))];
  if (additions.length === 0) {
    return config;
  }
  const headerMatch = findTomlTableHeader(config, tableHeader);
  if (!headerMatch) {
    return config;
  }
  const tableStart = headerMatch.end;
  const tableEnd = findNextTomlTableHeaderIndex(config, tableStart);
  const tableBody = config.slice(tableStart, tableEnd);
  const parsedBody = splitConfigLines(tableBody);
  let openBracketIndex: number | undefined;
  let offset = 0;
  for (const [index, line] of parsedBody.lines.entries()) {
    const valueIndex = parsedBody.structural[index]
      ? findTomlKeyAssignmentValueIndex(line, key)
      : undefined;
    if (valueIndex !== undefined && line[valueIndex] === "[") {
      openBracketIndex = offset + valueIndex;
      break;
    }
    offset += line.length + 1;
  }

  if (openBracketIndex !== undefined) {
    // Decode values with the existing TOML parser: quoted token text inside a larger multiline value is not an exact env-var exclusion.
    let existingValues: unknown;
    try {
      existingValues = parseToml(tableBody)[key];
    } catch {
      return config;
    }
    if (!Array.isArray(existingValues)) {
      return config;
    }
    const missing = additions.filter((value) => !existingValues.includes(value));
    if (missing.length === 0) {
      return config;
    }

    const insertAt = tableStart + openBracketIndex + 1;
    const separator = existingValues.length > 0 ? ", " : "";
    return `${config.slice(0, insertAt)}${missing.map((value) => JSON.stringify(value)).join(", ")}${separator}${config.slice(insertAt)}`;
  }

  return `${config.slice(0, tableStart)}\n${key} = [${additions.map((value) => JSON.stringify(value)).join(", ")}]${config.slice(tableStart)}`;
}

export function mergeShellEnvPolicyExclude(config: string, envVarName: string): string {
  return mergeTomlStringArrayValues(
    config,
    "[shell_environment_policy]",
    "exclude",
    envVarName ? [envVarName] : [],
  );
}

export function appendManagedCodexConfigSection(config: string, section: string): string {
  let overlayConfig = config;
  const managedMcpTableName = normalizeTomlTableHeaderName(QOOQI_MANAGED_MCP_TABLE_HEADER);
  const managedMcpDescendantPrefix = `${managedMcpTableName!.slice(0, -1)},`;
  const tables: string[] = [];

  for (const table of splitTomlTables(section.trim())) {
    const header = table.split("\n")[0]?.trim();
    if (header === undefined) {
      tables.push(table);
      continue;
    }
    const tableName = normalizeTomlTableHeaderName(header);
    if (tableName?.startsWith(managedMcpDescendantPrefix)) {
      continue;
    }
    if (tableName === managedMcpTableName) {
      overlayConfig = removeTomlTableNamespace(overlayConfig, QOOQI_MANAGED_MCP_TABLE_HEADER);
      // Recover only the fields Qooqi generates for its HTTP gateway; saved stdio fields (multiline args/env) make Codex reject config.
      tables.push(
        [
          header,
          ...table.split("\n").filter((line) => /^\s*(url|bearer_token_env_var)\s*=/.test(line)),
        ].join("\n"),
      );
      continue;
    }
    if (!configHasTomlTableHeader(overlayConfig, header)) {
      tables.push(table);
    }
  }

  if (tables.length === 0) {
    return overlayConfig;
  }
  // Append directly: complete managed blocks were stripped above, and an unmatched begin marker must not suppress the new block.
  return appendConfigBlock(
    overlayConfig,
    `${QOOQI_MANAGED_CODEX_CONFIG_BEGIN}\n${tables.join("\n\n")}\n${QOOQI_MANAGED_CODEX_CONFIG_END}`,
  );
}

export function removeManagedCodexConfigSections(config: string): string {
  const parsed = splitConfigLines(config);
  const kept: string[] = [];
  let index = 0;
  while (index < parsed.lines.length) {
    const block = findManagedConfigBlock(parsed, index);
    if (!block) {
      // No further complete block: keep everything, including an unmatched begin marker, so user config after it is never lost.
      kept.push(...parsed.lines.slice(index));
      break;
    }
    kept.push(...parsed.lines.slice(index, block.begin));
    index = block.end + 1;
  }
  return kept.join("\n");
}
