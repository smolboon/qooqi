// FILE: McpConnectorCatalogService.ts
// Purpose: ETag-cached remote MCP connector catalog fetcher with strict HTTPS/SSRF
//   bounds, <= 1 MiB response cap, Effect Schema validation, and offline bundled fallback.
// Layer: Connectors catalog service (Effect service + Promise client)
// Exports: McpConnectorCatalogClient, McpConnectorCatalogService,
//   McpConnectorCatalogServiceShape, makeMcpConnectorCatalogService,
//   McpConnectorCatalogServiceLive, MCP_CONNECTOR_CATALOG_PATH,
//   MCP_CONNECTOR_CATALOG_TIMEOUT_MS, MCP_CONNECTOR_CATALOG_MAX_BYTES

import { McpConnectorCatalogDocument, type McpConnectorCatalogEntry } from "@qooqi/contracts";
import { hostedFetchBlocked } from "@qooqi/shared/hostedServices";
import {
  findMcpConnectorCatalogEntry,
  hasMcpControlChars,
  isMcpLoopbackHostname,
  MCP_CONNECTOR_CATALOG,
  validateMcpConnectorCatalogDocument,
} from "@qooqi/shared/mcpConnectors";
import {
  decodeOutboundJson,
  outboundHttp,
  type OutboundHttpRequest,
  type OutboundHttpResponse,
} from "@qooqi/shared/outboundHttp";
import { Effect, Layer, Schema, ServiceMap } from "effect";

import { createLogger } from "../logger.ts";

export const MCP_CONNECTOR_CATALOG_PATH = "/api/v1/connectors/catalog";
export const MCP_CONNECTOR_CATALOG_TIMEOUT_MS = 5_000;
export const MCP_CONNECTOR_CATALOG_MAX_BYTES = 1024 * 1024;
export const MCP_CONNECTOR_CATALOG_CACHE_TTL_MS = 5 * 60_000;
const MCP_CONNECTOR_CATALOG_MAX_JSON_DEPTH = 16;
const MCP_CONNECTOR_CATALOG_MAX_JSON_NODES = 50_000;
const MCP_CONNECTOR_CATALOG_MAX_ETAG_LENGTH = 256;
export const QOOQI_MCP_CATALOG_URL_ENV = "QOOQI_MCP_CATALOG_URL";

const log = createLogger("mcp-connector-catalog");

export interface McpConnectorCatalogSnapshot {
  readonly catalog: McpConnectorCatalogDocument;
  readonly source: "remote" | "cache" | "bundled";
  readonly etag: string | null;
  readonly fetchedAtMs: number | null;
  readonly stale: boolean;
}

export interface PersistedCatalogCache {
  readonly etag: string | null;
  readonly fetchedAtMs: number;
  readonly catalog: McpConnectorCatalogDocument;
}

export interface McpConnectorCatalogClientOptions {
  /** Remote HTTPS catalog endpoint URL. When omitted or invalid, serves bundled offline catalog. */
  readonly remoteUrl?: string | null | undefined;
  /** Bundled offline fallback catalog (defaults to {@link MCP_CONNECTOR_CATALOG}). */
  readonly bundledCatalog?: McpConnectorCatalogDocument | undefined;
  /** Request timeout in ms (clamped to <= 15s, defaults to 5s). */
  readonly timeoutMs?: number | undefined;
  /** In-memory cache freshness TTL in ms before revalidating via If-None-Match. */
  readonly cacheTtlMs?: number | undefined;
  /** Optional custom outbound request runner (defaults to `outboundHttp.request`). */
  readonly request?: ((input: OutboundHttpRequest) => Promise<OutboundHttpResponse>) | undefined;
  /** Optional async cache loader (no sync fs). */
  readonly loadCache?: (() => Promise<PersistedCatalogCache | null>) | undefined;
  /** Optional async cache saver (no sync fs). */
  readonly saveCache?: ((cache: PersistedCatalogCache) => Promise<void>) | undefined;
  /** Optional warning sink for observability without logging untrusted payloads. */
  readonly logWarning?: ((message: string, fields?: Record<string, unknown>) => void) | undefined;
  readonly now?: (() => number) | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

function normalizeEtag(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MCP_CONNECTOR_CATALOG_MAX_ETAG_LENGTH ||
    hasMcpControlChars(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Validates that a remote catalog URL is strictly public HTTPS with no credentials.
 * Detailed IP/DNS SSRF checks are enforced by `outboundHttp` (`requirePublicAddress: true`,
 * `allowLoopbackHttp: false`, `maxRedirects: 0`).
 */
export function validateRemoteCatalogUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || hasMcpControlChars(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname.includes(".") || isMcpLoopbackHostname(parsed.hostname)) return null;
  return parsed;
}

const decodeCatalogDocument = Schema.decodeUnknownSync(McpConnectorCatalogDocument);

function decodeAndValidateCatalog(raw: unknown): McpConnectorCatalogDocument | null {
  let decoded: McpConnectorCatalogDocument;
  try {
    decoded = decodeCatalogDocument(raw);
  } catch {
    return null;
  }
  const semanticErrors = validateMcpConnectorCatalogDocument(decoded, {
    minCount: 1,
    requireLegacyPresets: false,
  });
  if (semanticErrors.length > 0) return null;
  return decoded;
}

export class McpConnectorCatalogClient {
  private readonly bundledCatalog: McpConnectorCatalogDocument;
  private readonly remoteUrl: string | null;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly requestFn: (input: OutboundHttpRequest) => Promise<OutboundHttpResponse>;
  private readonly loadCacheFn: (() => Promise<PersistedCatalogCache | null>) | undefined;
  private readonly saveCacheFn: ((cache: PersistedCatalogCache) => Promise<void>) | undefined;
  private readonly logWarning: (message: string, fields?: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;

  private cached: PersistedCatalogCache | null = null;
  private cacheLoadPromise: Promise<void> | null = null;
  private inFlight: Promise<McpConnectorCatalogSnapshot> | undefined;

  constructor(options: McpConnectorCatalogClientOptions = {}) {
    this.bundledCatalog = options.bundledCatalog ?? MCP_CONNECTOR_CATALOG;
    this.remoteUrl = options.remoteUrl?.trim() || null;
    this.timeoutMs = Math.min(
      Math.max(250, options.timeoutMs ?? MCP_CONNECTOR_CATALOG_TIMEOUT_MS),
      15_000,
    );
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? MCP_CONNECTOR_CATALOG_CACHE_TTL_MS);
    this.requestFn = options.request ?? ((input) => outboundHttp.request(input));
    this.loadCacheFn = options.loadCache;
    this.saveCacheFn = options.saveCache;
    this.logWarning = options.logWarning ?? ((message, fields) => log.warn(message, fields));
    this.now = options.now ?? Date.now;
    this.env = options.env ?? process.env;
  }

  /** Synchronous view of the best currently loaded catalog (remote cache or bundled offline). */
  currentCatalog(): McpConnectorCatalogDocument {
    return this.cached?.catalog ?? this.bundledCatalog;
  }

  /** Looks up a connector entry in the active catalog (cached remote or bundled fallback). */
  findEntry(id: string): McpConnectorCatalogEntry | undefined {
    return findMcpConnectorCatalogEntry(id, this.currentCatalog());
  }

  /** Returns the catalog, revalidating with `If-None-Match` when stale or forced. */
  async getCatalog(options?: {
    readonly forceRefresh?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<McpConnectorCatalogSnapshot> {
    await this.ensureCacheLoaded();

    const nowMs = this.now();
    if (
      !options?.forceRefresh &&
      this.cached &&
      this.cacheTtlMs > 0 &&
      nowMs - this.cached.fetchedAtMs < this.cacheTtlMs
    ) {
      return {
        catalog: this.cached.catalog,
        source: "cache",
        etag: this.cached.etag,
        fetchedAtMs: this.cached.fetchedAtMs,
        stale: false,
      };
    }

    if (this.inFlight) return this.inFlight;
    const fetchPromise = this.refreshFromRemote(options?.signal).finally(() => {
      this.inFlight = undefined;
    });
    this.inFlight = fetchPromise;
    return fetchPromise;
  }

  private ensureCacheLoaded(): Promise<void> {
    if (this.cacheLoadPromise !== null) return this.cacheLoadPromise;
    this.cacheLoadPromise = (async () => {
      if (!this.loadCacheFn) return;
      try {
        const loaded = await this.loadCacheFn();
        if (!loaded) return;
        const valid = decodeAndValidateCatalog(loaded.catalog);
        if (valid) {
          this.cached = {
            etag: normalizeEtag(loaded.etag),
            fetchedAtMs: Number.isFinite(loaded.fetchedAtMs) ? loaded.fetchedAtMs : 0,
            catalog: valid,
          };
        }
      } catch {
        this.logWarning("Could not load cached MCP connector catalog; using bundled catalog.");
      }
    })();
    return this.cacheLoadPromise;
  }

  private fallbackSnapshot(): McpConnectorCatalogSnapshot {
    if (this.cached) {
      return {
        catalog: this.cached.catalog,
        source: "cache",
        etag: this.cached.etag,
        fetchedAtMs: this.cached.fetchedAtMs,
        stale: true,
      };
    }
    return {
      catalog: this.bundledCatalog,
      source: "bundled",
      etag: null,
      fetchedAtMs: null,
      stale: false,
    };
  }

  private async refreshFromRemote(signal?: AbortSignal): Promise<McpConnectorCatalogSnapshot> {
    if (!this.remoteUrl) {
      return this.fallbackSnapshot();
    }
    const parsedUrl = validateRemoteCatalogUrl(this.remoteUrl);
    if (!parsedUrl) {
      this.logWarning("Rejected invalid or non-HTTPS MCP connector catalog URL.", {
        reason: "invalid-url",
      });
      return this.fallbackSnapshot();
    }
    if (hostedFetchBlocked(parsedUrl.href, this.env)) {
      return this.fallbackSnapshot();
    }

    const headers = new Headers({ accept: "application/json" });
    if (this.cached?.etag) {
      headers.set("if-none-match", this.cached.etag);
    }

    let response: OutboundHttpResponse;
    try {
      response = await this.requestFn({
        policy: {
          service: "mcp-connector-catalog",
          allowedOrigins: [parsedUrl.origin],
          timeoutMs: this.timeoutMs,
          maxRequestBytes: 0,
          maxResponseBytes: MCP_CONNECTOR_CATALOG_MAX_BYTES,
          maxRedirects: 0,
          maxConcurrent: 2,
          maxQueued: 8,
          requirePublicAddress: true,
          allowLoopbackHttp: false,
        },
        url: parsedUrl,
        method: "GET",
        headers,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      this.logWarning("Failed to fetch remote MCP connector catalog; using fallback.", {
        reason: error instanceof Error ? error.name : "network-error",
      });
      return this.fallbackSnapshot();
    }

    const nowMs = this.now();
    if (response.status === 304) {
      if (!this.cached) {
        this.logWarning(
          "Received 304 Not Modified without a cached catalog; using bundled catalog.",
        );
        return this.fallbackSnapshot();
      }
      const nextEtag = normalizeEtag(response.headers.get("etag")) ?? this.cached.etag;
      this.cached = {
        ...this.cached,
        etag: nextEtag,
        fetchedAtMs: nowMs,
      };
      await this.persistCache(this.cached);
      return {
        catalog: this.cached.catalog,
        source: "cache",
        etag: this.cached.etag,
        fetchedAtMs: this.cached.fetchedAtMs,
        stale: false,
      };
    }

    if (response.status !== 200) {
      this.logWarning("Remote MCP connector catalog returned non-200 status; using fallback.", {
        status: response.status,
      });
      return this.fallbackSnapshot();
    }

    if (response.body.byteLength > MCP_CONNECTOR_CATALOG_MAX_BYTES) {
      this.logWarning("Remote MCP connector catalog exceeded 1 MiB cap; using fallback.");
      return this.fallbackSnapshot();
    }

    let parsed: unknown;
    try {
      parsed = decodeOutboundJson(response, {
        maxDepth: MCP_CONNECTOR_CATALOG_MAX_JSON_DEPTH,
        maxNodes: MCP_CONNECTOR_CATALOG_MAX_JSON_NODES,
      });
    } catch {
      this.logWarning("Remote MCP connector catalog was not valid bounded JSON; using fallback.");
      return this.fallbackSnapshot();
    }

    const validated = decodeAndValidateCatalog(parsed);
    if (!validated) {
      this.logWarning("Remote MCP connector catalog failed schema validation; using fallback.");
      return this.fallbackSnapshot();
    }

    const etag = normalizeEtag(response.headers.get("etag"));
    this.cached = {
      etag,
      fetchedAtMs: nowMs,
      catalog: validated,
    };
    await this.persistCache(this.cached);
    return {
      catalog: validated,
      source: "remote",
      etag,
      fetchedAtMs: nowMs,
      stale: false,
    };
  }

  private async persistCache(cache: PersistedCatalogCache): Promise<void> {
    if (!this.saveCacheFn) return;
    try {
      await this.saveCacheFn(cache);
    } catch {
      this.logWarning("Could not persist MCP connector catalog cache.");
    }
  }
}

export interface McpConnectorCatalogServiceShape {
  readonly currentCatalog: () => McpConnectorCatalogDocument;
  readonly getCatalog: (options?: {
    readonly forceRefresh?: boolean;
  }) => Effect.Effect<McpConnectorCatalogSnapshot>;
  readonly findEntry: (id: string) => McpConnectorCatalogEntry | undefined;
}

export class McpConnectorCatalogService extends ServiceMap.Service<
  McpConnectorCatalogService,
  McpConnectorCatalogServiceShape
>()("qooqi/mcpConnectors/McpConnectorCatalogService") {}

export const makeMcpConnectorCatalogService = (options: McpConnectorCatalogClientOptions = {}) =>
  Effect.sync(() => {
    const env = options.env ?? process.env;
    const configuredUrl = options.remoteUrl ?? env[QOOQI_MCP_CATALOG_URL_ENV] ?? null;
    const client = new McpConnectorCatalogClient({
      ...options,
      remoteUrl: configuredUrl,
      env,
    });
    const service: McpConnectorCatalogServiceShape = {
      currentCatalog: () => client.currentCatalog(),
      getCatalog: (refreshOptions) =>
        Effect.promise((signal) =>
          client.getCatalog({
            ...(refreshOptions?.forceRefresh !== undefined
              ? { forceRefresh: refreshOptions.forceRefresh }
              : {}),
            signal,
          }),
        ),
      findEntry: (id) => client.findEntry(id),
    };
    return service;
  });

export const McpConnectorCatalogServiceLive = Layer.effect(
  McpConnectorCatalogService,
  makeMcpConnectorCatalogService(),
);
