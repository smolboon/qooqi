// FILE: connectorsCatalog.ts
// Purpose: Read-only HTTP route serving the validated MCP connector catalog with
//   deterministic ETag generation, RFC 9110 If-None-Match 304 handling, and cache headers.
// Layer: API HTTP routes
// Exports: CONNECTORS_CATALOG_CACHE_CONTROL, computeCatalogEtag, matchesIfNoneMatch,
//   createConnectorsCatalogRoutes

import { createHash } from "node:crypto";

import { McpConnectorCatalogDocument } from "@qooqi/contracts";
import {
  MCP_CONNECTOR_CATALOG,
  validateMcpConnectorCatalogDocument,
} from "@qooqi/shared/mcpConnectors";
import { Schema } from "effect";
import { Hono } from "hono";

export const CONNECTORS_CATALOG_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=86400";
const MAX_IF_NONE_MATCH_HEADER_LENGTH = 4096;
const IF_NONE_MATCH_TAG_RE = /(?:W\/)?"[^"\\]*"/gu;
const decodeMcpConnectorCatalogDocument = Schema.decodeUnknownSync(McpConnectorCatalogDocument);

function isValidSimpleOpaqueTag(tag: string): boolean {
  return (
    tag.length >= 2 &&
    tag.charCodeAt(0) === 34 &&
    tag.charCodeAt(tag.length - 1) === 34 &&
    tag.indexOf('"', 1) === tag.length - 1 &&
    !tag.includes("\\")
  );
}

/** Deterministic strong ETag derived from the exact UTF-8 JSON payload. */
export function computeCatalogEtag(serializedJson: string): string {
  const digest = createHash("sha256").update(serializedJson, "utf8").digest("hex").slice(0, 32);
  return `"${digest}"`;
}

function stripWeakPrefix(entityTag: string): string {
  return entityTag.startsWith("W/") ? entityTag.slice(2) : entityTag;
}

/** Parses an RFC 9110 `If-None-Match` list using weak comparison. */
export function matchesIfNoneMatch(headerValue: string | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (!trimmed || trimmed.length > MAX_IF_NONE_MATCH_HEADER_LENGTH) return false;
  if (trimmed === "*") return true;

  const targetOpaque = stripWeakPrefix(etag);
  if (
    isValidSimpleOpaqueTag(targetOpaque) &&
    (trimmed === targetOpaque ||
      (trimmed.length === targetOpaque.length + 2 &&
        trimmed.startsWith("W/") &&
        trimmed.endsWith(targetOpaque)))
  ) {
    return true;
  }

  IF_NONE_MATCH_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null = IF_NONE_MATCH_TAG_RE.exec(trimmed);
  while (match !== null) {
    if (stripWeakPrefix(match[0]) === targetOpaque) {
      IF_NONE_MATCH_TAG_RE.lastIndex = 0;
      return true;
    }
    match = IF_NONE_MATCH_TAG_RE.exec(trimmed);
  }
  IF_NONE_MATCH_TAG_RE.lastIndex = 0;
  return false;
}

export interface ConnectorsCatalogRouteOptions {
  /** Catalog document to serve (defaults to the validated bundled catalog). */
  readonly catalog?: McpConnectorCatalogDocument;
  /** Cache-Control header value (defaults to {@link CONNECTORS_CATALOG_CACHE_CONTROL}). */
  readonly cacheControl?: string;
}

/**
 * Builds the read-only Hono sub-app mounted at `/api/v1/connectors`.
 * Exposes `GET /catalog` (`GET /api/v1/connectors/catalog`).
 */
export function createConnectorsCatalogRoutes(options: ConnectorsCatalogRouteOptions = {}): Hono {
  const validated = decodeMcpConnectorCatalogDocument(options.catalog ?? MCP_CONNECTOR_CATALOG);
  const semanticErrors = validateMcpConnectorCatalogDocument(validated, {
    minCount: 1,
    requireLegacyPresets: false,
  });
  if (semanticErrors.length > 0) {
    throw new Error(`Invalid MCP connector catalog: ${semanticErrors.join("; ")}`);
  }

  const serialized = JSON.stringify(validated);
  const etag = computeCatalogEtag(serialized);
  const cacheControl = options.cacheControl ?? CONNECTORS_CATALOG_CACHE_CONTROL;

  const routes = new Hono();
  routes.get("/catalog", (c) => {
    c.header("ETag", etag);
    c.header("Cache-Control", cacheControl);
    c.header("Vary", "Accept-Encoding");
    c.header("X-Content-Type-Options", "nosniff");

    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304);
    }

    c.header("Content-Type", "application/json; charset=utf-8");
    return c.body(serialized, 200);
  });

  return routes;
}
