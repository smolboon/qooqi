// FILE: wsMcpCatalogRpc.test.ts
// Purpose: Verifies authenticated read-only `mcpConnectors.catalog` RPC behavior,
//          paired-client safety, forceRefresh owner-only throttling, and zero secret exposure.

import { McpConnectorsCatalogResult, WS_METHODS } from "@qooqi/contracts";
import {
  detectPotentialMcpCatalogSecret,
  MCP_CONNECTOR_CATALOG,
} from "@qooqi/shared/mcpConnectors";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";

import type { McpConnectorCatalogServiceShape } from "./mcpConnectors/McpConnectorCatalogService";
import { CurrentWsSessionRole, type WsSessionRole } from "./wsConnectionSessions";
import { makeMcpCatalogRpcHandlers } from "./wsMcpCatalogRpc";

const as = <A, E>(role: WsSessionRole, effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(effect.pipe(Effect.provideService(CurrentWsSessionRole, role)));

const failureAs = <A, E>(role: WsSessionRole, effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(effect.pipe(Effect.flip, Effect.provideService(CurrentWsSessionRole, role)));

describe("mcpConnectors.catalog RPC", () => {
  it("serves the curated 54-connector catalog snapshot to both owner and paired clients with zero secrets", async () => {
    const getCatalog = vi.fn(() =>
      Effect.succeed({
        catalog: MCP_CONNECTOR_CATALOG,
        source: "bundled" as const,
        etag: null,
        fetchedAtMs: null,
        stale: false,
      }),
    );
    const catalogService: McpConnectorCatalogServiceShape = {
      currentCatalog: () => MCP_CONNECTOR_CATALOG,
      getCatalog,
      findEntry: (id) => MCP_CONNECTOR_CATALOG.connectors.find((entry) => entry.id === id),
    };
    const handlers = makeMcpCatalogRpcHandlers({ catalogService, enabled: true });

    for (const role of ["owner", "client"] as const) {
      const result = await as(role, handlers[WS_METHODS.mcpConnectorsCatalog]({}));
      const decoded = Schema.decodeUnknownSync(McpConnectorsCatalogResult)(result);
      expect(decoded.source).toBe("bundled");
      expect(decoded.catalog.connectors).toHaveLength(54);
      expect(detectPotentialMcpCatalogSecret(JSON.stringify(decoded))).toBeNull();
    }
    expect(getCatalog).toHaveBeenCalledTimes(2);
  });

  it("allows forceRefresh only for owner sessions and ignores it for paired clients", async () => {
    const getCatalog = vi.fn((options?: { readonly forceRefresh?: boolean }) =>
      Effect.succeed({
        catalog: MCP_CONNECTOR_CATALOG,
        source: options?.forceRefresh ? ("remote" as const) : ("cache" as const),
        etag: '"etag-1"',
        fetchedAtMs: 1_700_000_000_000,
        stale: false,
      }),
    );
    const catalogService: McpConnectorCatalogServiceShape = {
      currentCatalog: () => MCP_CONNECTOR_CATALOG,
      getCatalog,
      findEntry: () => undefined,
    };
    const handlers = makeMcpCatalogRpcHandlers({ catalogService, enabled: true });

    const clientResult = await as(
      "client",
      handlers[WS_METHODS.mcpConnectorsCatalog]({ forceRefresh: true }),
    );
    expect(clientResult.source).toBe("cache");
    expect(getCatalog).toHaveBeenNthCalledWith(1, undefined);

    const ownerResult = await as(
      "owner",
      handlers[WS_METHODS.mcpConnectorsCatalog]({ forceRefresh: true }),
    );
    expect(ownerResult.source).toBe("remote");
    expect(getCatalog).toHaveBeenNthCalledWith(2, { forceRefresh: true });
  });

  it("falls back cleanly to the bundled catalog when catalogService is omitted", async () => {
    const handlers = makeMcpCatalogRpcHandlers({ enabled: true });
    const result = await as("client", handlers[WS_METHODS.mcpConnectorsCatalog]({}));
    expect(result.source).toBe("bundled");
    expect(result.catalog.connectors).toHaveLength(54);
  });

  it("refuses with mcp-connectors-unavailable and zero I/O when connectors are disabled", async () => {
    const getCatalog = vi.fn(() =>
      Effect.succeed({
        catalog: MCP_CONNECTOR_CATALOG,
        source: "bundled" as const,
        etag: null,
        fetchedAtMs: null,
        stale: false,
      }),
    );
    const catalogService: McpConnectorCatalogServiceShape = {
      currentCatalog: () => MCP_CONNECTOR_CATALOG,
      getCatalog,
      findEntry: () => undefined,
    };
    const handlers = makeMcpCatalogRpcHandlers({ catalogService, enabled: false });

    const error = await failureAs("owner", handlers[WS_METHODS.mcpConnectorsCatalog]({}));
    expect(error.code).toBe("mcp-connectors-unavailable");
    expect(error.retryable).toBe(false);
    expect(getCatalog).not.toHaveBeenCalled();
  });
});
