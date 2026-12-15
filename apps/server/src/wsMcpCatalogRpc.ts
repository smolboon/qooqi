// FILE: wsMcpCatalogRpc.ts
// Purpose: Authenticated read-only WebSocket RPC handler serving the curated
//          MCP connector catalog snapshot (zero secrets; safe for owner & paired clients).
// Layer: Server RPC handlers

import {
  McpConnectorsCatalogInput,
  McpConnectorsCatalogResult,
  WS_METHODS,
  WsRpcError,
} from "@qooqi/contracts";
import { MCP_CONNECTORS_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { MCP_CONNECTOR_CATALOG } from "@qooqi/shared/mcpConnectors";
import { Effect } from "effect";
import * as Rpc from "effect/unstable/rpc/Rpc";
import * as RpcGroup from "effect/unstable/rpc/RpcGroup";

import { isServerBetaFeatureEnabled } from "./betaFeatureGate";
import type { McpConnectorCatalogServiceShape } from "./mcpConnectors/McpConnectorCatalogService";
import { CurrentWsSessionRole } from "./wsConnectionSessions";
import { isOwnerRole } from "./wsOwnerOnly";

export const WsMcpConnectorsCatalogRpc = Rpc.make(WS_METHODS.mcpConnectorsCatalog, {
  payload: McpConnectorsCatalogInput,
  success: McpConnectorsCatalogResult,
  error: WsRpcError,
});

export const WsMcpCatalogRpcGroup = RpcGroup.make(WsMcpConnectorsCatalogRpc);

export interface McpCatalogRpcHandlerDeps {
  readonly catalogService?: McpConnectorCatalogServiceShape | undefined;
  readonly enabled?: boolean | undefined;
  readonly toRpcError?: ((cause: unknown, fallbackMessage: string) => WsRpcError) | undefined;
}

const defaultToRpcError = (cause: unknown, fallbackMessage: string): WsRpcError =>
  cause instanceof WsRpcError
    ? cause
    : new WsRpcError({
        message:
          cause instanceof Error && cause.message.length > 0 ? cause.message : fallbackMessage,
      });

export function makeMcpCatalogRpcHandlers({
  catalogService,
  enabled,
  toRpcError = defaultToRpcError,
}: McpCatalogRpcHandlerDeps = {}) {
  const isEnabled = () => enabled ?? isServerBetaFeatureEnabled(MCP_CONNECTORS_BETA_FEATURE);

  return {
    [WS_METHODS.mcpConnectorsCatalog]: (input: McpConnectorsCatalogInput) =>
      Effect.gen(function* () {
        if (!isEnabled()) {
          return yield* Effect.fail(
            new WsRpcError({
              message: "Connectors are unavailable on this server.",
              code: "mcp-connectors-unavailable",
              retryable: false,
            }),
          );
        }

        // Only the local owner may force remote ETag revalidation; paired clients
        // receive the active cached or bundled snapshot without triggering outbound fetches.
        const role = yield* CurrentWsSessionRole;
        const allowForceRefresh = isOwnerRole(role) && input.forceRefresh === true;

        if (!catalogService) {
          return {
            catalog: MCP_CONNECTOR_CATALOG,
            source: "bundled" as const,
            etag: null,
            fetchedAtMs: null,
            stale: false,
          } satisfies McpConnectorsCatalogResult;
        }

        const snapshot = yield* catalogService.getCatalog(
          allowForceRefresh ? { forceRefresh: true } : undefined,
        );

        return {
          catalog: snapshot.catalog,
          source: snapshot.source,
          etag: snapshot.etag,
          fetchedAtMs: snapshot.fetchedAtMs,
          stale: snapshot.stale,
        } satisfies McpConnectorsCatalogResult;
      }).pipe(
        Effect.mapError((cause) => toRpcError(cause, "Failed to load MCP connector catalog.")),
      ),
  };
}
