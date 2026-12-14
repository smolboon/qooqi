import { McpConnectorCatalogDocument } from "@qooqi/contracts";
import { MCP_CONNECTOR_CATALOG } from "@qooqi/shared/mcpConnectors";
import { Schema } from "effect";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import {
  computeCatalogEtag,
  CONNECTORS_CATALOG_CACHE_CONTROL,
  createConnectorsCatalogRoutes,
  matchesIfNoneMatch,
} from "./connectorsCatalog";

describe("GET /api/v1/connectors/catalog", () => {
  function mountApp() {
    const app = new Hono();
    app.route("/api/v1/connectors", createConnectorsCatalogRoutes());
    return app;
  }

  it("serves the validated catalog with deterministic ETag and Cache-Control headers", async () => {
    const app = mountApp();
    const res1 = await app.request("/api/v1/connectors/catalog");
    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-type")).toContain("application/json");
    expect(res1.headers.get("cache-control")).toBe(CONNECTORS_CATALOG_CACHE_CONTROL);
    expect(res1.headers.get("vary")).toBe("Accept-Encoding");
    expect(res1.headers.get("x-content-type-options")).toBe("nosniff");

    const etag = res1.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);

    const rawText = await res1.text();
    expect(etag).toBe(computeCatalogEtag(rawText));

    const parsed = Schema.decodeUnknownSync(McpConnectorCatalogDocument)(JSON.parse(rawText));
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.connectors.length).toBe(MCP_CONNECTOR_CATALOG.connectors.length);
    expect(parsed.connectors.length).toBeGreaterThanOrEqual(45);

    // Deterministic across separate route instances
    const res2 = await mountApp().request("/api/v1/connectors/catalog");
    expect(res2.headers.get("etag")).toBe(etag);
  });

  it("returns 304 Not Modified for matching strong, weak, multi-value, or wildcard If-None-Match", async () => {
    const app = mountApp();
    const initial = await app.request("/api/v1/connectors/catalog");
    const etag = initial.headers.get("etag")!;

    for (const ifNoneMatch of [etag, `W/${etag}`, `"stale-tag", ${etag}`, "*"]) {
      const res = await app.request("/api/v1/connectors/catalog", {
        headers: { "if-none-match": ifNoneMatch },
      });
      expect(res.status).toBe(304);
      expect(res.headers.get("etag")).toBe(etag);
      expect(res.headers.get("cache-control")).toBe(CONNECTORS_CATALOG_CACHE_CONTROL);
      expect(await res.text()).toBe("");
    }
  });

  it("returns 200 OK when If-None-Match does not match", async () => {
    const app = mountApp();
    const res = await app.request("/api/v1/connectors/catalog", {
      headers: { "if-none-match": '"00000000000000000000000000000000"' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { schemaVersion: number };
    expect(body.schemaVersion).toBe(1);
  });

  it("rejects non-GET mutation methods (read-only endpoint)", async () => {
    const app = mountApp();
    const res = await app.request("/api/v1/connectors/catalog", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("refuses to build routes for an invalid catalog", () => {
    expect(() =>
      createConnectorsCatalogRoutes({
        catalog: {
          schemaVersion: 1,
          generatedAt: "2026-12-13T00:00:00.000Z",
          connectors: [
            {
              id: "bad",
              name: "Bad",
              category: "developer",
              description: "Insecure URL",
              docsUrl: "https://example.com/docs",
              transport: { kind: "remote-http", url: "http://127.0.0.1/mcp" },
              auth: { kind: "none" },
            },
          ],
        },
      }),
    ).toThrow(/Invalid MCP connector catalog/);
  });

  it("parses If-None-Match edge cases safely", () => {
    expect(matchesIfNoneMatch(undefined, '"abc"')).toBe(false);
    expect(matchesIfNoneMatch("", '"abc"')).toBe(false);
    expect(matchesIfNoneMatch('"xyz"', '"abc"')).toBe(false);
    expect(matchesIfNoneMatch('"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"abc"', 'W/"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"a,b", "abc"', '"abc"')).toBe(true);
    // Repeated multi-tag evaluations must never leak RegExp lastIndex state.
    expect(matchesIfNoneMatch('"a", "abc", "z"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"a", "abc", "z"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch("abc", '"abc"')).toBe(false);
    expect(matchesIfNoneMatch("x".repeat(5000), '"abc"')).toBe(false);
  });
});
