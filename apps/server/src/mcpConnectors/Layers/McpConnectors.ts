/**
 * McpConnectorsLive - Connectors backed by the server secret store.
 *
 * The whole connector document (names, URLs, OAuth tokens) is one secret-store
 * entry: a 0600 file in this app's data home. Connected connectors are handed
 * to AgentGatewayCredentials so new provider sessions receive their proxies.
 *
 * @module mcpConnectors/Layers/McpConnectors
 */
import { MCP_CONNECTORS_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { Effect, Layer, Option } from "effect";

import { version } from "../../../package.json" with { type: "json" };
import { AgentGatewayCredentials } from "../../agentGateway/Services/AgentGatewayCredentials.ts";
import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { isServerBetaFeatureEnabled } from "../../betaFeatureGate.ts";
import { createLogger } from "../../logger.ts";
import { McpConnectorCatalogService } from "../McpConnectorCatalogService.ts";
import { jsonRpcErrorResult } from "../proxy.ts";
import {
  McpConnectorError,
  McpConnectors,
  type McpConnectorsShape,
} from "../Services/McpConnectors.ts";

export const MCP_CONNECTORS_SECRET_NAME = "mcp-connectors";
const log = createLogger("mcp-connectors");
export const MCP_CONNECTOR_OAUTH_CALLBACK_PATH = "/oauth/mcp/callback";
const UTF8_DECODER = new TextDecoder();
const UTF8_ENCODER = new TextEncoder();

/** The redirect URL on the port this server listens on (the gateway's origin). */
export function mcpConnectorRedirectUrl(mcpEndpointUrl: string): string {
  return `${new URL(mcpEndpointUrl).origin}${MCP_CONNECTOR_OAUTH_CALLBACK_PATH}`;
}

export const makeMcpConnectors = (options: { readonly enabled?: boolean } = {}) =>
  Effect.gen(function* () {
    const enabled = options.enabled ?? isServerBetaFeatureEnabled(MCP_CONNECTORS_BETA_FEATURE);
    const unavailable = Effect.fail(
      new McpConnectorError({ message: "Connectors are unavailable on this server." }),
    );
    if (!enabled) {
      return {
        enabled: false,
        listProposals: () => unavailable,
        proposeAdd: () => unavailable,
        proposeRemove: () => unavailable,
        resolveProposal: () => unavailable,
        list: () => unavailable,
        connect: () => unavailable,
        reconnect: () => unavailable,
        setup: () => unavailable,
        disconnect: () => unavailable,
        completeAuthorization: () =>
          Effect.succeed({
            ok: false as const,
            title: "Connectors are unavailable",
            message: "This version of Qooqi does not support connectors.",
          }),
        forward: (_connectorId, request) =>
          Effect.succeed(jsonRpcErrorResult(request.body, "Qooqi could not forward this request.")),
      } satisfies McpConnectorsShape;
    }

    const secretStore = yield* ServerSecretStore;
    const credentials = yield* AgentGatewayCredentials;
    const catalogService = Option.getOrUndefined(
      yield* Effect.serviceOption(McpConnectorCatalogService),
    );
    const { McpConnectorFailure, McpConnectorRuntime } = yield* Effect.promise(
      () => import("../runtime.ts"),
    );

    const toConnectorError = (fallback: string) => (cause: unknown) =>
      new McpConnectorError({
        message: cause instanceof McpConnectorFailure ? cause.message : fallback,
        ...(cause instanceof McpConnectorFailure && cause.code ? { code: cause.code } : {}),
        cause,
      });

    const runtime = new McpConnectorRuntime({
      ownerActive: (token) => credentials.verifySession(token) !== null,
      load: () =>
        Effect.runPromise(
          secretStore
            .get(MCP_CONNECTORS_SECRET_NAME)
            .pipe(Effect.map((bytes) => (bytes ? UTF8_DECODER.decode(bytes) : null))),
        ),
      save: (document) =>
        Effect.runPromise(
          secretStore.set(MCP_CONNECTORS_SECRET_NAME, UTF8_ENCODER.encode(document)),
        ),
      redirectUrl: () => mcpConnectorRedirectUrl(credentials.mcpEndpointUrl),
      publish: (registrations) => credentials.setConnectorServers?.(registrations),
      clientVersion: version,
      logWarning: (message, fields) => log.warn(message, fields),
      ...(catalogService ? { getCatalog: () => catalogService.currentCatalog() } : {}),
    });
    // Restore only this app's connector document; each flavor has its own home.
    yield* Effect.promise(() => runtime.init());
    yield* Effect.addFinalizer(() => Effect.promise(() => runtime.dispose()));
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.tryPromise(async () => {
          await runtime.refreshLocalStatus();
          await runtime.sweepStdio((token) => credentials.verifySession(token) !== null);
        }).pipe(
          Effect.catch(() =>
            Effect.sync(() =>
              log.warn("Could not refresh local connectors or complete process cleanup."),
            ),
          ),
          Effect.andThen(Effect.sleep("10 seconds")),
        ),
      ),
    );

    const service: McpConnectorsShape = {
      enabled: true,
      listProposals: () => Effect.sync(() => runtime.listProposals()),
      proposeAdd: (input, threadId, cwd, source) =>
        Effect.tryPromise({
          try: () => runtime.proposeAdd(input, threadId, cwd, source),
          catch: toConnectorError("Invalid connector proposal. Check the URL or process settings."),
        }),
      proposeRemove: (connectorId, threadId) =>
        Effect.tryPromise({
          try: () => runtime.proposeRemove(connectorId, threadId),
          catch: toConnectorError("Could not propose connector removal."),
        }),
      resolveProposal: (input, options) =>
        Effect.tryPromise({
          try: () => runtime.resolveProposal(input, options),
          catch: toConnectorError(
            "Could not apply the connector proposal. Check Settings → Connectors.",
          ),
        }),
      list: () => Effect.sync(() => runtime.list()),
      connect: (input, options) =>
        Effect.tryPromise({
          try: () => runtime.connect(input, options),
          catch: toConnectorError("Qooqi could not connect this server."),
        }),
      reconnect: (connectorId, options) =>
        Effect.tryPromise({
          try: () => runtime.reconnect(connectorId, options),
          catch: toConnectorError("Qooqi could not connect this server."),
        }),
      setup: () =>
        Effect.sync(() => ({
          redirectUrl: mcpConnectorRedirectUrl(credentials.mcpEndpointUrl),
        })),
      disconnect: (connectorId) =>
        Effect.tryPromise({
          try: () => runtime.disconnect(connectorId),
          catch: toConnectorError("Qooqi could not disconnect this server."),
        }),
      completeAuthorization: (query) =>
        Effect.tryPromise(() => runtime.completeAuthorization(query)).pipe(
          Effect.catch(() =>
            Effect.succeed({
              ok: false as const,
              title: "Connection failed",
              message: "Qooqi could not finish the sign-in. Try connecting again.",
            }),
          ),
        ),
      forward: (connectorId, request) =>
        Effect.tryPromise((signal) => runtime.forward(connectorId, { ...request, signal })).pipe(
          Effect.catch(() =>
            Effect.succeed(
              jsonRpcErrorResult(request.body, "Qooqi could not forward this request."),
            ),
          ),
        ),
    };
    return service;
  });

export const McpConnectorsLive = Layer.effect(McpConnectors, makeMcpConnectors());
