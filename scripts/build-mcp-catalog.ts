#!/usr/bin/env node
// FILE: build-mcp-catalog.ts
// Purpose: Validates catalog/mcp-connectors/connectors.json and emits deterministic
//   bundled JSON artifacts for server offline fallback and the read-only API endpoint.
// Layer: Build / validation script
// Usage:
//   node scripts/build-mcp-catalog.ts          # validate and write generated artifacts
//   node scripts/build-mcp-catalog.ts --check  # verify schema, safety rules, and zero drift

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import type { McpConnectorCatalogDocument, McpConnectorCatalogEntry } from "@qooqi/contracts";
import {
  MCP_CONNECTOR_CATALOG_CATEGORIES,
  validateMcpConnectorCatalogDocument,
} from "@qooqi/shared/mcpConnectors";
import { Schema } from "effect";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export const CATALOG_SOURCE_PATH = resolve(REPO_ROOT, "catalog/mcp-connectors/connectors.json");
export const CATALOG_GENERATED_PATH = resolve(
  REPO_ROOT,
  "catalog/mcp-connectors/catalog.generated.json",
);
export const SHARED_BUNDLED_CATALOG_PATH = resolve(
  REPO_ROOT,
  "packages/shared/src/mcpConnectors.catalog.json",
);
export const DEFAULT_CATALOG_OUTPUT_PATHS: ReadonlyArray<string> = [
  CATALOG_GENERATED_PATH,
  SHARED_BUNDLED_CATALOG_PATH,
];

export const DEFAULT_MIN_CONNECTOR_COUNT = 45;

// Structural Effect schema mirrored from @qooqi/contracts so this script runs
// directly under Node's native TypeScript loader without bundler extensions.
const TrimmedNonEmptyString = Schema.Trim.check(Schema.isNonEmpty());
const HeaderName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]*$/u),
);

const CatalogEnvVarSchema = Schema.Struct({
  name: TrimmedNonEmptyString.check(
    Schema.isMaxLength(128),
    Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u),
  ),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
  required: Schema.Boolean,
  secret: Schema.Boolean,
  placeholder: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
}).annotate({ parseOptions: { onExcessProperty: "error" } });

const CatalogAuthSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("oauth"),
    requiresOwnApp: Schema.optional(Schema.Boolean),
    appSetupUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    kind: Schema.Literal("none"),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    kind: Schema.Literal("api-key-header"),
    headerName: HeaderName,
    headerPrefix: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
    keyLabel: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
    keySetupUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    kind: Schema.Literal("api-key-env"),
    envVars: Schema.Array(CatalogEnvVarSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
    keySetupUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
]);

const CatalogTransportSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("remote-http"),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  Schema.Struct({
    kind: Schema.Literal("stdio"),
    command: Schema.Literals(["npx", "uvx"]),
    args: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(512))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(32),
    ),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
]);

const CatalogEntrySchema = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-z][a-z0-9_]*$/u)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
  category: Schema.Literals([...MCP_CONNECTOR_CATALOG_CATEGORIES]),
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  docsUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  transport: CatalogTransportSchema,
  auth: CatalogAuthSchema,
  tags: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(32))).check(Schema.isMaxLength(12)),
  ),
  featured: Schema.optional(Schema.Boolean),
}).annotate({ parseOptions: { onExcessProperty: "error" } });

const CatalogDocumentSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  generatedAt: Schema.String,
  connectors: Schema.Array(CatalogEntrySchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
  ),
}).annotate({ parseOptions: { onExcessProperty: "error" } });

function canonicalizeEntry(entry: McpConnectorCatalogEntry): McpConnectorCatalogEntry {
  const tags = entry.tags ? [...new Set(entry.tags)].toSorted() : undefined;
  return {
    id: entry.id,
    name: entry.name,
    category: entry.category,
    description: entry.description,
    docsUrl: entry.docsUrl,
    transport:
      entry.transport.kind === "remote-http"
        ? { kind: "remote-http", url: entry.transport.url }
        : { kind: "stdio", command: entry.transport.command, args: [...entry.transport.args] },
    auth:
      entry.auth.kind === "oauth"
        ? {
            kind: "oauth",
            ...(entry.auth.requiresOwnApp !== undefined
              ? { requiresOwnApp: entry.auth.requiresOwnApp }
              : {}),
            ...(entry.auth.appSetupUrl !== undefined
              ? { appSetupUrl: entry.auth.appSetupUrl }
              : {}),
          }
        : entry.auth.kind === "none"
          ? { kind: "none" }
          : entry.auth.kind === "api-key-header"
            ? {
                kind: "api-key-header",
                headerName: entry.auth.headerName,
                ...(entry.auth.headerPrefix !== undefined
                  ? { headerPrefix: entry.auth.headerPrefix }
                  : {}),
                ...(entry.auth.keyLabel !== undefined ? { keyLabel: entry.auth.keyLabel } : {}),
                ...(entry.auth.keySetupUrl !== undefined
                  ? { keySetupUrl: entry.auth.keySetupUrl }
                  : {}),
              }
            : {
                kind: "api-key-env",
                envVars: entry.auth.envVars.map((envVar) => ({
                  name: envVar.name,
                  label: envVar.label,
                  ...(envVar.description !== undefined ? { description: envVar.description } : {}),
                  required: envVar.required,
                  secret: envVar.secret,
                  ...(envVar.placeholder !== undefined ? { placeholder: envVar.placeholder } : {}),
                })),
                ...(entry.auth.keySetupUrl !== undefined
                  ? { keySetupUrl: entry.auth.keySetupUrl }
                  : {}),
              },
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(entry.featured !== undefined ? { featured: entry.featured } : {}),
  };
}

const PRINT_WIDTH = 100;

function formatJsonValue(value: unknown, indent: number, linePrefixLength: number): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const allPrimitives = value.every(
      (item) =>
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean" ||
        item === null,
    );
    if (allPrimitives) {
      const inline = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
      if (linePrefixLength + inline.length <= PRINT_WIDTH) {
        return inline;
      }
    }
    const childIndent = indent + 2;
    const pad = " ".repeat(childIndent);
    const items = value.map((item) => `${pad}${formatJsonValue(item, childIndent, childIndent)}`);
    return `[\n${items.join(",\n")}\n${" ".repeat(indent)}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, entryValue]) => entryValue !== undefined,
    );
    if (entries.length === 0) return "{}";
    const childIndent = indent + 2;
    const pad = " ".repeat(childIndent);
    const lines = entries.map(([key, entryValue]) => {
      const keyPrefix = `${pad}${JSON.stringify(key)}: `;
      return `${keyPrefix}${formatJsonValue(entryValue, childIndent, keyPrefix.length)}`;
    });
    return `{\n${lines.join(",\n")}\n${" ".repeat(indent)}}`;
  }
  return JSON.stringify(value);
}

export function formatCatalogJson(document: McpConnectorCatalogDocument): string {
  return `${formatJsonValue(document, 0, 0)}\n`;
}

export type CompileMcpCatalogResult =
  | {
      readonly ok: true;
      readonly document: McpConnectorCatalogDocument;
      readonly serialized: string;
    }
  | {
      readonly ok: false;
      readonly errors: ReadonlyArray<string>;
    };

export function compileMcpCatalog(
  raw: unknown,
  options: {
    readonly minCount?: number;
    readonly requireLegacyPresets?: boolean;
  } = {},
): CompileMcpCatalogResult {
  let decoded: McpConnectorCatalogDocument;
  try {
    decoded = Schema.decodeUnknownSync(CatalogDocumentSchema)(raw);
  } catch (error) {
    return {
      ok: false,
      errors: [
        `Schema validation failed: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  const semanticErrors = validateMcpConnectorCatalogDocument(decoded, {
    minCount: options.minCount ?? DEFAULT_MIN_CONNECTOR_COUNT,
    requireLegacyPresets: options.requireLegacyPresets ?? true,
  });
  if (semanticErrors.length > 0) {
    return { ok: false, errors: semanticErrors };
  }

  const canonical: McpConnectorCatalogDocument = {
    schemaVersion: decoded.schemaVersion,
    generatedAt: decoded.generatedAt,
    connectors: decoded.connectors.map(canonicalizeEntry),
  };
  const serialized = formatCatalogJson(canonical);
  return { ok: true, document: canonical, serialized };
}

export interface BuildMcpCatalogOptions {
  readonly check?: boolean;
  readonly sourcePath?: string;
  readonly outputPaths?: ReadonlyArray<string>;
  readonly minCount?: number;
  readonly requireLegacyPresets?: boolean;
}

export type BuildMcpCatalogResult =
  | {
      readonly ok: true;
      readonly count: number;
      readonly written: ReadonlyArray<string>;
      readonly checked: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly errors: ReadonlyArray<string>;
    };

export function buildMcpCatalogFiles(options: BuildMcpCatalogOptions = {}): BuildMcpCatalogResult {
  const sourcePath = options.sourcePath ?? CATALOG_SOURCE_PATH;
  const outputPaths = options.outputPaths ?? DEFAULT_CATALOG_OUTPUT_PATHS;

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(sourcePath, "utf8")) as unknown;
  } catch (error) {
    return {
      ok: false,
      errors: [
        `Could not read catalog source '${sourcePath}': ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  const compiled = compileMcpCatalog(raw, {
    ...(options.minCount !== undefined ? { minCount: options.minCount } : {}),
    ...(options.requireLegacyPresets !== undefined
      ? { requireLegacyPresets: options.requireLegacyPresets }
      : {}),
  });
  if (!compiled.ok) return compiled;

  if (options.check) {
    const driftErrors: string[] = [];
    for (const outputPath of outputPaths) {
      const displayPath = relative(REPO_ROOT, outputPath) || outputPath;
      if (!existsSync(outputPath)) {
        driftErrors.push(
          `Missing generated catalog artifact '${displayPath}'. Run 'node scripts/build-mcp-catalog.ts'.`,
        );
        continue;
      }
      const existing = readFileSync(outputPath, "utf8");
      if (existing !== compiled.serialized) {
        driftErrors.push(
          `Generated catalog artifact '${displayPath}' is out of date. Run 'node scripts/build-mcp-catalog.ts'.`,
        );
      }
    }
    if (driftErrors.length > 0) {
      return { ok: false, errors: driftErrors };
    }
    return {
      ok: true,
      count: compiled.document.connectors.length,
      written: [],
      checked: [...outputPaths],
    };
  }

  const written: string[] = [];
  for (const outputPath of outputPaths) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, compiled.serialized, "utf8");
    written.push(outputPath);
  }
  return {
    ok: true,
    count: compiled.document.connectors.length,
    written,
    checked: [],
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean", default: false },
    },
  });
  const result = buildMcpCatalogFiles({ check: values.check });
  if (!result.ok) {
    console.error("MCP connector catalog validation failed:");
    for (const error of result.errors) {
      console.error(`- ${error}`);
    }
    process.exitCode = 1;
  } else if (values.check) {
    console.log(
      `MCP connector catalog verified (${result.count} connectors, ${result.checked.length} artifacts in sync).`,
    );
  } else {
    console.log(
      `Generated MCP connector catalog (${result.count} connectors) to ${result.written.length} artifact(s).`,
    );
  }
}
