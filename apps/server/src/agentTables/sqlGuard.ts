// FILE: sqlGuard.ts
// Purpose: Clean-room SQLite tokenizer and single-statement authorization validator.
// Layer: Server agent tables (defense-in-depth SQL policy alongside SQLite setAuthorizer)

import {
  ALLOWED_VTABLE_MODULES,
  AGENT_TABLES_RESERVED_PREFIX,
  MAX_SQL_LENGTH,
  SQLITE_INTERNAL_PREFIX,
  type AllowedVTableModule,
} from "./agentTablesProtocol.ts";

export type SqlTokenKind =
  | "word"
  | "quoted_ident"
  | "string"
  | "blob"
  | "number"
  | "param"
  | "punct";

export interface SqlToken {
  readonly kind: SqlTokenKind;
  /** Unquoted logical value for identifiers; upper-case preservation is not altered. */
  readonly value: string;
  readonly raw: string;
  readonly index: number;
}

export type ClassifiedSqlStatement =
  | { readonly kind: "select"; readonly cteNames?: readonly string[] | undefined }
  | {
      readonly kind: "dml";
      readonly targetTable?: string | undefined;
      readonly cteNames?: readonly string[] | undefined;
    }
  | { readonly kind: "ddl_create_table"; readonly tableName: string }
  | {
      readonly kind: "ddl_create_vtable";
      readonly tableName: string;
      readonly vtableModule: AllowedVTableModule;
    }
  | {
      readonly kind: "ddl_create_index";
      readonly indexName: string;
      readonly tableName: string;
    }
  | {
      readonly kind: "ddl_alter_table";
      readonly tableName: string;
      readonly renamedTo?: string | undefined;
    }
  | { readonly kind: "ddl_drop_table"; readonly tableName: string }
  | { readonly kind: "ddl_drop_index"; readonly indexName: string };

export type SqlValidationResult =
  | { readonly ok: true; readonly statement: ClassifiedSqlStatement }
  | { readonly ok: false; readonly reason: string };

const FORBIDDEN_TOP_LEVEL_KEYWORDS = new Set([
  "ATTACH",
  "DETACH",
  "PRAGMA",
  "VACUUM",
  "REINDEX",
  "ANALYZE",
  "BEGIN",
  "COMMIT",
  "END",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "EXPLAIN",
]);

const FORBIDDEN_IDENTIFIER_PREFIXES = ["pragma_"] as const;

const TEMP_INTERNAL_TABLES = new Set(["sqlite_temp_master", "sqlite_temp_schema"]);

const TABLE_QUALIFIER_PRECEDING_KEYWORDS = new Set([
  "FROM",
  "JOIN",
  "INTO",
  "UPDATE",
  "TABLE",
  "ON",
]);

const INSERT_OR_ACTIONS = new Set(["ABORT", "FAIL", "IGNORE", "REPLACE", "ROLLBACK"]);

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isAsciiHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isWordStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isAsciiLetter(ch) || ch === "_" || code > 0x7f;
}

function isWordPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isAsciiLetter(ch) || isAsciiDigit(ch) || ch === "_" || ch === "$" || code > 0x7f;
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

function tokenizeSql(
  sql: string,
):
  | { readonly ok: true; readonly tokens: readonly SqlToken[] }
  | { readonly ok: false; readonly reason: string } {
  const tokens: SqlToken[] = [];
  const length = sql.length;
  let i = 0;

  while (i < length) {
    const ch = sql[i]!;

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    // Line comment: -- ...\n
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < length && sql[i] !== "\n") i += 1;
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      if (close === -1) {
        return { ok: false, reason: "Unterminated SQL block comment." };
      }
      i = close + 2;
      continue;
    }

    // Blob literal: X'...' or x'...'
    if ((ch === "x" || ch === "X") && sql[i + 1] === "'") {
      const start = i;
      i += 2;
      let closed = false;
      while (i < length) {
        if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { ok: false, reason: "Unterminated SQL blob literal." };
      }
      const raw = sql.slice(start, i);
      tokens.push({ kind: "blob", value: raw.slice(2, -1), raw, index: start });
      continue;
    }

    // Single-quoted string literal: '...' with '' escapes
    if (ch === "'") {
      const start = i;
      i += 1;
      let segmentStart = i;
      let parts: string[] | null = null;
      let closed = false;
      while (i < length) {
        const quoteIndex = sql.indexOf("'", i);
        if (quoteIndex === -1) break;
        if (sql[quoteIndex + 1] === "'") {
          parts ??= [];
          parts.push(sql.slice(segmentStart, quoteIndex + 1));
          i = quoteIndex + 2;
          segmentStart = i;
          continue;
        }
        const tail = sql.slice(segmentStart, quoteIndex);
        const value = parts === null ? tail : `${parts.join("")}${tail}`;
        i = quoteIndex + 1;
        closed = true;
        tokens.push({ kind: "string", value, raw: sql.slice(start, i), index: start });
        break;
      }
      if (!closed) {
        return { ok: false, reason: "Unterminated SQL string literal." };
      }
      continue;
    }

    // Double-quoted or backtick-quoted identifier
    if (ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i += 1;
      let segmentStart = i;
      let parts: string[] | null = null;
      let closed = false;
      while (i < length) {
        const quoteIndex = sql.indexOf(quote, i);
        if (quoteIndex === -1) break;
        if (sql[quoteIndex + 1] === quote) {
          parts ??= [];
          parts.push(sql.slice(segmentStart, quoteIndex + 1));
          i = quoteIndex + 2;
          segmentStart = i;
          continue;
        }
        const tail = sql.slice(segmentStart, quoteIndex);
        const value = parts === null ? tail : `${parts.join("")}${tail}`;
        i = quoteIndex + 1;
        closed = true;
        tokens.push({ kind: "quoted_ident", value, raw: sql.slice(start, i), index: start });
        break;
      }
      if (!closed) {
        return { ok: false, reason: "Unterminated quoted SQL identifier." };
      }
      continue;
    }

    // Bracket-quoted identifier: [...]
    if (ch === "[") {
      const start = i;
      const close = sql.indexOf("]", i + 1);
      if (close === -1) {
        return { ok: false, reason: "Unterminated bracketed SQL identifier." };
      }
      const value = sql.slice(i + 1, close);
      i = close + 1;
      tokens.push({ kind: "quoted_ident", value, raw: sql.slice(start, i), index: start });
      continue;
    }

    // Bind parameters: ?, ?NNN, :name, @name, $name
    if (ch === "?") {
      const start = i;
      i += 1;
      while (i < length && isAsciiDigit(sql[i]!)) i += 1;
      const raw = sql.slice(start, i);
      tokens.push({ kind: "param", value: raw, raw, index: start });
      continue;
    }
    if ((ch === ":" || ch === "@" || ch === "$") && i + 1 < length && isWordPart(sql[i + 1]!)) {
      const start = i;
      i += 2;
      while (i < length && isWordPart(sql[i]!)) i += 1;
      const raw = sql.slice(start, i);
      tokens.push({ kind: "param", value: raw, raw, index: start });
      continue;
    }

    // Numeric literal
    if (isAsciiDigit(ch) || (ch === "." && i + 1 < length && isAsciiDigit(sql[i + 1]!))) {
      const start = i;
      if (ch === "0" && (sql[i + 1] === "x" || sql[i + 1] === "X")) {
        i += 2;
        while (i < length && isAsciiHexDigit(sql[i]!)) i += 1;
      } else {
        while (i < length && isAsciiDigit(sql[i]!)) i += 1;
        if (i < length && sql[i] === ".") {
          i += 1;
          while (i < length && isAsciiDigit(sql[i]!)) i += 1;
        }
        if (i < length && (sql[i] === "e" || sql[i] === "E")) {
          i += 1;
          if (i < length && (sql[i] === "+" || sql[i] === "-")) i += 1;
          while (i < length && isAsciiDigit(sql[i]!)) i += 1;
        }
      }
      const raw = sql.slice(start, i);
      tokens.push({ kind: "number", value: raw, raw, index: start });
      continue;
    }

    // Bare word (keyword or identifier)
    if (isWordStart(ch)) {
      const start = i;
      i += 1;
      while (i < length && isWordPart(sql[i]!)) i += 1;
      const raw = sql.slice(start, i);
      tokens.push({ kind: "word", value: raw, raw, index: start });
      continue;
    }

    // Punctuation / operator
    tokens.push({ kind: "punct", value: ch, raw: ch, index: i });
    i += 1;
  }

  return { ok: true, tokens };
}

function isKeyword(token: SqlToken | undefined, keyword: string): boolean {
  return token !== undefined && token.kind === "word" && token.value.toUpperCase() === keyword;
}

function isIdentifierToken(token: SqlToken | undefined): token is SqlToken {
  return token !== undefined && (token.kind === "word" || token.kind === "quoted_ident");
}

function isPunct(token: SqlToken | undefined, symbol: string): boolean {
  return token !== undefined && token.kind === "punct" && token.value === symbol;
}

function isProtectedInternalName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(AGENT_TABLES_RESERVED_PREFIX) || lower.startsWith(SQLITE_INTERNAL_PREFIX);
}

/**
 * Parses `[schema.]objectName` starting at `index`.
 * Rejects any schema qualifier other than `main`.
 */
function parseQualifiedObjectName(
  tokens: readonly SqlToken[],
  startIndex: number,
  label: string,
):
  | { readonly ok: true; readonly name: string; readonly nextIndex: number }
  | { readonly ok: false; readonly reason: string } {
  const first = tokens[startIndex];
  if (!isIdentifierToken(first)) {
    return { ok: false, reason: `Expected ${label} name.` };
  }
  if (isPunct(tokens[startIndex + 1], ".")) {
    const schema = first.value.toLowerCase();
    if (schema !== "main") {
      return {
        ok: false,
        reason: `Cross-database schema qualifier "${first.value}" is not allowed.`,
      };
    }
    const second = tokens[startIndex + 2];
    if (!isIdentifierToken(second)) {
      return { ok: false, reason: `Expected ${label} name after "${first.value}.".` };
    }
    return { ok: true, name: second.value, nextIndex: startIndex + 3 };
  }
  return { ok: true, name: first.value, nextIndex: startIndex + 1 };
}

function checkGlobalForbiddenTokens(tokens: readonly SqlToken[]): string | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== "word" && token.kind !== "quoted_ident") continue;
    const lower = token.value.toLowerCase();

    if (lower === "load_extension") {
      return "load_extension is forbidden.";
    }
    if (lower.startsWith(AGENT_TABLES_RESERVED_PREFIX)) {
      return `Access to internal table "${token.value}" is forbidden.`;
    }
    if (lower.startsWith(SQLITE_INTERNAL_PREFIX)) {
      return `Access to internal SQLite catalog "${token.value}" is forbidden.`;
    }
    if (TEMP_INTERNAL_TABLES.has(lower)) {
      return `Access to temporary catalog "${token.value}" is forbidden.`;
    }
    if (FORBIDDEN_IDENTIFIER_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      return `PRAGMA function "${token.value}" is forbidden.`;
    }
    // Block schema-qualified `temp.<name>` in table position.
    if (
      lower === "temp" &&
      isPunct(tokens[i + 1], ".") &&
      isIdentifierToken(tokens[i + 2]) &&
      i > 0 &&
      tokens[i - 1]?.kind === "word" &&
      TABLE_QUALIFIER_PRECEDING_KEYWORDS.has(tokens[i - 1]!.value.toUpperCase())
    ) {
      return "TEMP schema access is forbidden.";
    }
  }
  return null;
}

/**
 * Skips the `WITH [RECURSIVE] cte (...) [, cte2 (...)]` header and returns the
 * index of the primary SQL statement keyword following the CTE list.
 */
function findPostWithStatementIndex(
  tokens: readonly SqlToken[],
):
  | { readonly ok: true; readonly index: number; readonly cteNames: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  let i = 1;
  if (isKeyword(tokens[i], "RECURSIVE")) i += 1;

  const cteNames: string[] = [];
  let parsedAny = false;
  while (i < tokens.length) {
    const nameToken = tokens[i];
    if (!isIdentifierToken(nameToken)) {
      return { ok: false, reason: "Expected CTE name after WITH." };
    }
    cteNames.push(nameToken.value.toLowerCase());
    i += 1;

    // Optional column list: (col1, col2, ...)
    if (isPunct(tokens[i], "(")) {
      const afterCols = skipBalancedParens(tokens, i);
      if (afterCols === -1) return { ok: false, reason: "Unbalanced parentheses in CTE columns." };
      i = afterCols;
    }

    if (!isKeyword(tokens[i], "AS")) {
      return { ok: false, reason: "Expected AS in WITH CTE definition." };
    }
    i += 1;

    // Optional SQLite materialization hint: [NOT] MATERIALIZED
    if (isKeyword(tokens[i], "NOT") && isKeyword(tokens[i + 1], "MATERIALIZED")) {
      i += 2;
    } else if (isKeyword(tokens[i], "MATERIALIZED")) {
      i += 1;
    }

    if (!isPunct(tokens[i], "(")) {
      return { ok: false, reason: "Expected parenthesized query in WITH CTE definition." };
    }
    const afterBody = skipBalancedParens(tokens, i);
    if (afterBody === -1) return { ok: false, reason: "Unbalanced parentheses in WITH CTE query." };
    i = afterBody;
    parsedAny = true;

    if (isPunct(tokens[i], ",")) {
      i += 1;
      continue;
    }
    break;
  }

  if (!parsedAny || i >= tokens.length) {
    return { ok: false, reason: "Incomplete WITH statement." };
  }
  return { ok: true, index: i, cteNames };
}

function skipBalancedParens(tokens: readonly SqlToken[], openIndex: number): number {
  if (!isPunct(tokens[openIndex], "(")) return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], "(")) depth += 1;
    else if (isPunct(tokens[i], ")")) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function validateDmlTarget(tokens: readonly SqlToken[], keywordIndex: number): SqlValidationResult {
  const first = tokens[keywordIndex];
  if (!first || first.kind !== "word") {
    return { ok: false, reason: "Invalid DML statement." };
  }
  const kw = first.value.toUpperCase();

  if (kw === "INSERT" || kw === "REPLACE") {
    let i = keywordIndex + 1;
    if (kw === "INSERT" && isKeyword(tokens[i], "OR")) {
      const action = tokens[i + 1];
      if (!action || action.kind !== "word" || !INSERT_OR_ACTIONS.has(action.value.toUpperCase())) {
        return { ok: false, reason: "Invalid INSERT OR conflict clause." };
      }
      i += 2;
    }
    if (!isKeyword(tokens[i], "INTO")) {
      return { ok: false, reason: `Expected INTO after ${kw}.` };
    }
    const target = parseQualifiedObjectName(tokens, i + 1, "table");
    if (!target.ok) return target;
    if (isProtectedInternalName(target.name)) {
      return { ok: false, reason: `Writing to internal table "${target.name}" is forbidden.` };
    }
    return { ok: true, statement: { kind: "dml", targetTable: target.name } };
  }

  if (kw === "UPDATE") {
    let i = keywordIndex + 1;
    if (isKeyword(tokens[i], "OR")) {
      const action = tokens[i + 1];
      if (!action || action.kind !== "word" || !INSERT_OR_ACTIONS.has(action.value.toUpperCase())) {
        return { ok: false, reason: "Invalid UPDATE OR conflict clause." };
      }
      i += 2;
    }
    const target = parseQualifiedObjectName(tokens, i, "table");
    if (!target.ok) return target;
    if (isProtectedInternalName(target.name)) {
      return { ok: false, reason: `Updating internal table "${target.name}" is forbidden.` };
    }
    return { ok: true, statement: { kind: "dml", targetTable: target.name } };
  }

  if (kw === "DELETE") {
    if (!isKeyword(tokens[keywordIndex + 1], "FROM")) {
      return { ok: false, reason: "Expected FROM after DELETE." };
    }
    const target = parseQualifiedObjectName(tokens, keywordIndex + 2, "table");
    if (!target.ok) return target;
    if (isProtectedInternalName(target.name)) {
      return { ok: false, reason: `Deleting from internal table "${target.name}" is forbidden.` };
    }
    return { ok: true, statement: { kind: "dml", targetTable: target.name } };
  }

  return { ok: false, reason: `Unsupported statement keyword "${first.value}".` };
}

function validateCreateStatement(tokens: readonly SqlToken[]): SqlValidationResult {
  let i = 1;
  if (isKeyword(tokens[i], "TEMP") || isKeyword(tokens[i], "TEMPORARY")) {
    return { ok: false, reason: "Creating temporary database objects is forbidden." };
  }

  // CREATE TABLE [IF NOT EXISTS] [main.]<name> ...
  if (isKeyword(tokens[i], "TABLE")) {
    i += 1;
    if (
      isKeyword(tokens[i], "IF") &&
      isKeyword(tokens[i + 1], "NOT") &&
      isKeyword(tokens[i + 2], "EXISTS")
    ) {
      i += 3;
    }
    const target = parseQualifiedObjectName(tokens, i, "table");
    if (!target.ok) return target;
    if (isProtectedInternalName(target.name)) {
      return { ok: false, reason: `Creating reserved table "${target.name}" is forbidden.` };
    }
    return { ok: true, statement: { kind: "ddl_create_table", tableName: target.name } };
  }

  // CREATE VIRTUAL TABLE [IF NOT EXISTS] [main.]<name> USING <module>(...)
  if (isKeyword(tokens[i], "VIRTUAL") && isKeyword(tokens[i + 1], "TABLE")) {
    i += 2;
    if (
      isKeyword(tokens[i], "IF") &&
      isKeyword(tokens[i + 1], "NOT") &&
      isKeyword(tokens[i + 2], "EXISTS")
    ) {
      i += 3;
    }
    const target = parseQualifiedObjectName(tokens, i, "virtual table");
    if (!target.ok) return target;
    if (isProtectedInternalName(target.name)) {
      return {
        ok: false,
        reason: `Creating reserved virtual table "${target.name}" is forbidden.`,
      };
    }
    i = target.nextIndex;
    if (!isKeyword(tokens[i], "USING")) {
      return { ok: false, reason: "Expected USING module clause in CREATE VIRTUAL TABLE." };
    }
    const moduleToken = tokens[i + 1];
    if (!isIdentifierToken(moduleToken)) {
      return { ok: false, reason: "Expected virtual table module name after USING." };
    }
    const moduleLower = moduleToken.value.toLowerCase();
    if (!ALLOWED_VTABLE_MODULES.has(moduleLower as AllowedVTableModule)) {
      return {
        ok: false,
        reason: `Virtual table module "${moduleToken.value}" is not allowed (permitted: fts5, rtree).`,
      };
    }
    return {
      ok: true,
      statement: {
        kind: "ddl_create_vtable",
        tableName: target.name,
        vtableModule: moduleLower as AllowedVTableModule,
      },
    };
  }

  // CREATE [UNIQUE] INDEX [IF NOT EXISTS] [main.]<indexName> ON <tableName>(...)
  if (isKeyword(tokens[i], "UNIQUE")) {
    i += 1;
  }
  if (isKeyword(tokens[i], "INDEX")) {
    i += 1;
    if (
      isKeyword(tokens[i], "IF") &&
      isKeyword(tokens[i + 1], "NOT") &&
      isKeyword(tokens[i + 2], "EXISTS")
    ) {
      i += 3;
    }
    const indexTarget = parseQualifiedObjectName(tokens, i, "index");
    if (!indexTarget.ok) return indexTarget;
    if (isProtectedInternalName(indexTarget.name)) {
      return { ok: false, reason: `Creating reserved index "${indexTarget.name}" is forbidden.` };
    }
    i = indexTarget.nextIndex;
    if (!isKeyword(tokens[i], "ON")) {
      return { ok: false, reason: "Expected ON <table> in CREATE INDEX." };
    }
    const tableToken = tokens[i + 1];
    if (!isIdentifierToken(tableToken)) {
      return { ok: false, reason: "Expected table name after ON in CREATE INDEX." };
    }
    if (isProtectedInternalName(tableToken.value)) {
      return { ok: false, reason: `Indexing internal table "${tableToken.value}" is forbidden.` };
    }
    return {
      ok: true,
      statement: {
        kind: "ddl_create_index",
        indexName: indexTarget.name,
        tableName: tableToken.value,
      },
    };
  }

  const nextWord = tokens[i]?.value ?? "<eof>";
  return { ok: false, reason: `CREATE ${nextWord.toUpperCase()} statements are not allowed.` };
}

function validateAlterStatement(tokens: readonly SqlToken[]): SqlValidationResult {
  if (!isKeyword(tokens[1], "TABLE")) {
    return { ok: false, reason: "Only ALTER TABLE statements are allowed." };
  }
  const target = parseQualifiedObjectName(tokens, 2, "table");
  if (!target.ok) return target;
  if (isProtectedInternalName(target.name)) {
    return { ok: false, reason: `Altering internal table "${target.name}" is forbidden.` };
  }

  const actionIndex = target.nextIndex;
  // Detect `ALTER TABLE old RENAME TO new` (distinct from `RENAME [COLUMN] old TO new`).
  if (isKeyword(tokens[actionIndex], "RENAME") && isKeyword(tokens[actionIndex + 1], "TO")) {
    const newNameToken = tokens[actionIndex + 2];
    if (!isIdentifierToken(newNameToken)) {
      return { ok: false, reason: "Expected new table name after RENAME TO." };
    }
    if (isProtectedInternalName(newNameToken.value)) {
      return {
        ok: false,
        reason: `Renaming table to reserved name "${newNameToken.value}" is forbidden.`,
      };
    }
    return {
      ok: true,
      statement: {
        kind: "ddl_alter_table",
        tableName: target.name,
        renamedTo: newNameToken.value,
      },
    };
  }

  return { ok: true, statement: { kind: "ddl_alter_table", tableName: target.name } };
}

function validateDropStatement(tokens: readonly SqlToken[]): SqlValidationResult {
  if (isKeyword(tokens[1], "TABLE")) {
    let i = 2;
    if (isKeyword(tokens[i], "IF") && isKeyword(tokens[i + 1], "EXISTS")) {
      i += 2;
    }
    const target = parseQualifiedObjectName(tokens, i, "table");
    if (!target.ok) return target;
    if (isProtectedInternalName(target.name)) {
      return { ok: false, reason: `Dropping internal table "${target.name}" is forbidden.` };
    }
    return { ok: true, statement: { kind: "ddl_drop_table", tableName: target.name } };
  }

  if (isKeyword(tokens[1], "INDEX")) {
    let i = 2;
    if (isKeyword(tokens[i], "IF") && isKeyword(tokens[i + 1], "EXISTS")) {
      i += 2;
    }
    const target = parseQualifiedObjectName(tokens, i, "index");
    if (!target.ok) return target;
    if (isProtectedInternalName(target.name)) {
      return { ok: false, reason: `Dropping internal index "${target.name}" is forbidden.` };
    }
    return { ok: true, statement: { kind: "ddl_drop_index", indexName: target.name } };
  }

  const nextWord = tokens[1]?.value ?? "<eof>";
  return { ok: false, reason: `DROP ${nextWord.toUpperCase()} statements are not allowed.` };
}

/**
 * Validates and classifies a single caller SQL statement.
 * Rejects multi-statement batches, forbidden commands, internal catalog writes,
 * extension loading, PRAGMA statements, VACUUM, ATTACH/DETACH, and TEMP tricks.
 */
export function validateAndClassifySql(sql: string): SqlValidationResult {
  if (typeof sql !== "string") {
    return { ok: false, reason: "SQL statement must be a string." };
  }
  if (sql.includes("\0")) {
    return { ok: false, reason: "SQL statement must not contain null bytes." };
  }
  if (Buffer.byteLength(sql, "utf8") > MAX_SQL_LENGTH) {
    return { ok: false, reason: `SQL statement exceeds maximum length (${MAX_SQL_LENGTH} bytes).` };
  }

  const tokenized = tokenizeSql(sql);
  if (!tokenized.ok) return tokenized;

  const rawTokens = tokenized.tokens;
  if (rawTokens.length === 0) {
    return { ok: false, reason: "SQL statement is empty." };
  }

  // Enforce strict single-statement execution: only an optional single trailing semicolon is allowed.
  let effectiveEnd = rawTokens.length;
  if (isPunct(rawTokens[effectiveEnd - 1], ";")) {
    effectiveEnd -= 1;
  }
  if (effectiveEnd === 0) {
    return { ok: false, reason: "SQL statement is empty." };
  }
  for (let i = 0; i < effectiveEnd; i += 1) {
    if (isPunct(rawTokens[i], ";")) {
      return { ok: false, reason: "Multiple SQL statements are not allowed." };
    }
  }

  const tokens = rawTokens.slice(0, effectiveEnd);

  const globalViolation = checkGlobalForbiddenTokens(tokens);
  if (globalViolation !== null) {
    return { ok: false, reason: globalViolation };
  }

  const head = tokens[0];
  if (!head || head.kind !== "word") {
    return { ok: false, reason: "SQL statement must begin with an allowed SQL keyword." };
  }

  const headUpper = head.value.toUpperCase();
  if (FORBIDDEN_TOP_LEVEL_KEYWORDS.has(headUpper)) {
    return { ok: false, reason: `${headUpper} statements are forbidden.` };
  }

  switch (headUpper) {
    case "SELECT":
      return { ok: true, statement: { kind: "select" } };

    case "WITH": {
      const post = findPostWithStatementIndex(tokens);
      if (!post.ok) return post;
      const mainKeyword = tokens[post.index];
      if (!mainKeyword || mainKeyword.kind !== "word") {
        return {
          ok: false,
          reason: "WITH CTE must be followed by SELECT, INSERT, UPDATE, or DELETE.",
        };
      }
      const mainUpper = mainKeyword.value.toUpperCase();
      if (mainUpper === "SELECT") {
        return { ok: true, statement: { kind: "select", cteNames: post.cteNames } };
      }
      if (
        mainUpper === "INSERT" ||
        mainUpper === "REPLACE" ||
        mainUpper === "UPDATE" ||
        mainUpper === "DELETE"
      ) {
        const dml = validateDmlTarget(tokens, post.index);
        if (!dml.ok) return dml;
        if (dml.statement.kind === "dml") {
          return { ok: true, statement: { ...dml.statement, cteNames: post.cteNames } };
        }
        return dml;
      }
      return {
        ok: false,
        reason: `WITH CTE cannot be followed by ${mainUpper}; only SELECT, INSERT, UPDATE, or DELETE are allowed.`,
      };
    }

    case "INSERT":
    case "REPLACE":
    case "UPDATE":
    case "DELETE":
      return validateDmlTarget(tokens, 0);

    case "CREATE":
      return validateCreateStatement(tokens);

    case "ALTER":
      return validateAlterStatement(tokens);

    case "DROP":
      return validateDropStatement(tokens);

    default:
      return { ok: false, reason: `SQL statement "${headUpper}" is not allowed.` };
  }
}
