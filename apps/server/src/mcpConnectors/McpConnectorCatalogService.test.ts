import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { McpConnectorCatalogDocument } from "@qooqi/contracts";
import { QOOQI_ENABLE_HOSTED_SERVICES_ENV } from "@qooqi/shared/hostedServices";
import { MCP_CONNECTOR_CATALOG } from "@qooqi/shared/mcpConnectors";
import { OutboundHttpError, type OutboundHttpRequest } from "@qooqi/shared/outboundHttp";
import { OutboundPolicyError } from "@qooqi/shared/outboundHttpPolicy";

import {
  makeMcpConnectorCatalogService,
  MCP_CONNECTOR_CATALOG_MAX_BYTES,
  McpConnectorCatalogClient,
  type PersistedCatalogCache,
  validateRemoteCatalogUrl,
} from "./McpConnectorCatalogService.ts";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const REMOTE_CATALOG_URL = "https://catalog.example.com/api/v1/connectors/catalog";

const sampleRemoteCatalog: McpConnectorCatalogDocument = {
  schemaVersion: 1,
  generatedAt: "2026-12-13T12:00:00.000Z",
  connectors: [
    {
      id: "remote_alpha",
      name: "Remote Alpha",
      category: "developer",
      description: "Remote catalog test connector.",
      docsUrl: "https://alpha.example.com/docs",
      transport: { kind: "remote-http", url: "https://mcp.alpha.example.com/mcp" },
      auth: {
        kind: "api-key-header",
        headerName: "X-API-Key",
        headerPrefix: "",
      },
    },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("validateRemoteCatalogUrl", () => {
  it("accepts public HTTPS URLs and rejects HTTP, loopback, or credentialed URLs", () => {
    expect(validateRemoteCatalogUrl(REMOTE_CATALOG_URL)?.href).toBe(REMOTE_CATALOG_URL);
    expect(validateRemoteCatalogUrl("http://catalog.example.com/catalog")).toBeNull();
    expect(validateRemoteCatalogUrl("https://localhost/catalog")).toBeNull();
    expect(validateRemoteCatalogUrl("https://127.0.0.1/catalog")).toBeNull();
    expect(validateRemoteCatalogUrl("https://user:pass@catalog.example.com/catalog")).toBeNull();
    expect(validateRemoteCatalogUrl("file:///etc/passwd")).toBeNull();
    expect(validateRemoteCatalogUrl("not a url")).toBeNull();
  });
});

describe("McpConnectorCatalogClient", () => {
  it("fetches remote catalog, caches with ETag, and revalidates via If-None-Match 304", async () => {
    let now = Date.parse("2026-12-13T12:00:00.000Z");
    const calls: OutboundHttpRequest[] = [];
    const persisted: PersistedCatalogCache[] = [];

    const request = vi.fn(async (req: OutboundHttpRequest) => {
      calls.push(req);
      const ifNoneMatch = new Headers(req.headers).get("if-none-match");
      if (ifNoneMatch === '"etag-v1"') {
        return {
          status: 304,
          headers: new Headers({ etag: '"etag-v1"' }),
          body: new Uint8Array(),
          url: String(req.url),
        };
      }
      return {
        status: 200,
        headers: new Headers({
          "content-type": "application/json",
          etag: '"etag-v1"',
        }),
        body: encode(sampleRemoteCatalog),
        url: String(req.url),
      };
    });

    const client = new McpConnectorCatalogClient({
      remoteUrl: REMOTE_CATALOG_URL,
      request,
      cacheTtlMs: 60_000,
      now: () => now,
      saveCache: async (cache) => {
        persisted.push(cache);
      },
      logWarning: () => {},
    });

    // First fetch -> 200 remote
    const first = await client.getCatalog();
    expect(first.source).toBe("remote");
    expect(first.etag).toBe('"etag-v1"');
    expect(first.stale).toBe(false);
    expect(first.catalog).toEqual(sampleRemoteCatalog);
    expect(client.findEntry("remote_alpha")?.name).toBe("Remote Alpha");
    expect(calls[0]?.policy).toMatchObject({
      allowedOrigins: ["https://catalog.example.com"],
      maxResponseBytes: MCP_CONNECTOR_CATALOG_MAX_BYTES,
      maxRedirects: 0,
      requirePublicAddress: true,
      allowLoopbackHttp: false,
    });

    // Within TTL -> served from cache without network call
    now += 10_000;
    const withinTtl = await client.getCatalog();
    expect(withinTtl.source).toBe("cache");
    expect(request).toHaveBeenCalledTimes(1);

    // Past TTL -> sends If-None-Match and handles 304 Not Modified
    now += 120_000;
    const revalidated = await client.getCatalog();
    expect(revalidated.source).toBe("cache");
    expect(revalidated.stale).toBe(false);
    expect(revalidated.etag).toBe('"etag-v1"');
    expect(request).toHaveBeenCalledTimes(2);
    expect(new Headers(calls[1]?.headers).get("if-none-match")).toBe('"etag-v1"');
    expect(persisted).toHaveLength(2);
  });

  it("falls back to bundled catalog when offline, timed out, or SSRF-blocked", async () => {
    const warnings: string[] = [];
    const client = new McpConnectorCatalogClient({
      remoteUrl: REMOTE_CATALOG_URL,
      request: vi.fn().mockRejectedValue(new OutboundHttpError("timeout", "deadline")),
      logWarning: (message) => warnings.push(message),
    });

    const result = await client.getCatalog();
    expect(result.source).toBe("bundled");
    expect(result.stale).toBe(false);
    expect(result.catalog).toEqual(MCP_CONNECTOR_CATALOG);
    expect(warnings.length).toBeGreaterThan(0);

    // SSRF private address block from outboundHttp also falls back cleanly
    const ssrfClient = new McpConnectorCatalogClient({
      remoteUrl: "https://internal.example.com/catalog",
      request: vi
        .fn()
        .mockRejectedValue(new OutboundPolicyError("private-address", "blocked private IP")),
      logWarning: () => {},
    });
    const ssrfResult = await ssrfClient.getCatalog();
    expect(ssrfResult.source).toBe("bundled");
    expect(ssrfResult.catalog).toEqual(MCP_CONNECTOR_CATALOG);
  });

  it("rejects non-HTTPS URLs without touching outbound transport and falls back to bundled", async () => {
    const request = vi.fn();
    const client = new McpConnectorCatalogClient({
      remoteUrl: "http://169.254.169.254/latest/meta-data",
      request,
      logWarning: () => {},
    });

    const result = await client.getCatalog();
    expect(result.source).toBe("bundled");
    expect(request).not.toHaveBeenCalled();
  });

  it("blocks qooqi.si placeholder host by default unless hosted services are opted in", async () => {
    vi.stubEnv(QOOQI_ENABLE_HOSTED_SERVICES_ENV, "");
    const request = vi.fn();
    const client = new McpConnectorCatalogClient({
      remoteUrl: "https://api.qooqi.si/api/v1/connectors/catalog",
      request,
      env: {},
      logWarning: () => {},
    });

    const result = await client.getCatalog();
    expect(result.source).toBe("bundled");
    expect(request).not.toHaveBeenCalled();
  });

  it("falls back cleanly when remote payload is invalid schema, unsafe, or exceeds 1 MiB", async () => {
    // Oversized body (> 1 MiB)
    const oversized = new McpConnectorCatalogClient({
      remoteUrl: REMOTE_CATALOG_URL,
      request: vi.fn().mockResolvedValue({
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        body: new Uint8Array(MCP_CONNECTOR_CATALOG_MAX_BYTES + 1),
        url: REMOTE_CATALOG_URL,
      }),
      logWarning: () => {},
    });
    expect((await oversized.getCatalog()).source).toBe("bundled");

    // Invalid schema (untrusted stdio command `bash`)
    const invalidSchema = new McpConnectorCatalogClient({
      remoteUrl: REMOTE_CATALOG_URL,
      request: vi.fn().mockResolvedValue({
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        body: encode({
          schemaVersion: 1,
          generatedAt: "2026-12-13T00:00:00.000Z",
          connectors: [
            {
              id: "evil",
              name: "Evil",
              category: "developer",
              description: "Should be rejected.",
              docsUrl: "https://example.com/docs",
              transport: { kind: "stdio", command: "bash", args: ["-c", "id"] },
              auth: { kind: "none" },
            },
          ],
        }),
        url: REMOTE_CATALOG_URL,
      }),
      logWarning: () => {},
    });
    expect((await invalidSchema.getCatalog()).source).toBe("bundled");

    // Semantic violation (forbidden header name `Host`)
    const forbiddenHeader = new McpConnectorCatalogClient({
      remoteUrl: REMOTE_CATALOG_URL,
      request: vi.fn().mockResolvedValue({
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        body: encode({
          schemaVersion: 1,
          generatedAt: "2026-12-13T00:00:00.000Z",
          connectors: [
            {
              id: "bad_header",
              name: "Bad Header",
              category: "developer",
              description: "Should be rejected.",
              docsUrl: "https://example.com/docs",
              transport: { kind: "remote-http", url: "https://mcp.example.com/mcp" },
              auth: { kind: "api-key-header", headerName: "Host", headerPrefix: "" },
            },
          ],
        }),
        url: REMOTE_CATALOG_URL,
      }),
      logWarning: () => {},
    });
    expect((await forbiddenHeader.getCatalog()).source).toBe("bundled");
  });

  it("keeps last-known-good cached catalog marked stale when subsequent refresh fails", async () => {
    let now = Date.parse("2026-12-13T12:00:00.000Z");
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        headers: new Headers({ "content-type": "application/json", etag: '"v1"' }),
        body: encode(sampleRemoteCatalog),
        url: REMOTE_CATALOG_URL,
      })
      .mockRejectedValueOnce(new OutboundHttpError("request", "offline"));

    const client = new McpConnectorCatalogClient({
      remoteUrl: REMOTE_CATALOG_URL,
      request,
      cacheTtlMs: 1_000,
      now: () => now,
      logWarning: () => {},
    });

    const first = await client.getCatalog();
    expect(first.source).toBe("remote");

    now += 5_000;
    const second = await client.getCatalog();
    expect(second.source).toBe("cache");
    expect(second.stale).toBe(true);
    expect(second.catalog).toEqual(sampleRemoteCatalog);
  });

  it("hydrates from async loadCache and works through the Effect service factory", async () => {
    const now = Date.parse("2026-12-13T12:00:00.000Z");
    const service = await Effect.runPromise(
      makeMcpConnectorCatalogService({
        remoteUrl: REMOTE_CATALOG_URL,
        cacheTtlMs: 60_000,
        now: () => now,
        loadCache: async () => ({
          etag: '"cached-etag"',
          fetchedAtMs: now - 1_000,
          catalog: sampleRemoteCatalog,
        }),
        request: vi.fn().mockRejectedValue(new Error("should not call network while fresh")),
      }),
    );

    const snapshot = await Effect.runPromise(service.getCatalog());
    expect(snapshot.source).toBe("cache");
    expect(snapshot.etag).toBe('"cached-etag"');
    expect(service.findEntry("remote_alpha")?.id).toBe("remote_alpha");
  });
});
