import { artifactDeviceForSession } from "./artifactSessions";
import { desktopUpdateAuthorityForSession } from "./desktopUpdateRpc";

import {
  WS_BOOTSTRAP_METHOD,
  WS_BOOTSTRAP_PATH,
  WS_FEATURE_PATH,
  WS_NEGOTIATE_HTTP_PATH,
  WsBootstrapRpcGroup,
  WsCompatibilityError,
} from "@qooqi/contracts";
import { Effect, Layer, Scope } from "effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { RpcSerialization, RpcServer } from "effect/unstable/rpc";
import { authErrorResponse, makeEffectAuthRequest } from "./auth/effectHttp";
import {
  decideWithBillingPolicy,
  isTrustedLocalServerToken,
  runWithRemoteAdmission,
} from "./auth/remoteAccess";
import {
  ServerAuth,
  AuthError,
  type AuthRequest,
  type AuthenticatedSession,
  type ServerAuthShape,
} from "./auth/Services/ServerAuth";
import {
  SessionCapacityError,
  SessionCredentialError,
  SessionCredentialService,
} from "./auth/Services/SessionCredentialService";
import { ServerConfig, type ServerConfigShape } from "./config";
import { makeDeviceFrameRouteLayer } from "./device/deviceFrameRoute";
import { makeComputerFrameRouteLayer } from "./computer/computerFrameRoute";
import {
  attachmentPrincipalForSession,
  LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
} from "./managedAttachmentPrincipal";
import { isLoopbackHost } from "./startupAccess";
import {
  WS_CONNECTION_SESSION_HEADER,
  WsConnectionSessions,
  type WsConnectionSession,
} from "./wsConnectionSessions";
import {
  RemoteSessionRegistryService,
  type RemoteSessionRegistry,
} from "./remoteSessions/sessionRegistry";
import {
  negotiateWsCompatibility,
  parseWsNegotiateSearchParams,
  validateWsFeatureCompatibility,
} from "./wsCompatibility";
import {
  isTrustedAppOrigin,
  normalizeCorsOrigin,
  requiresWebSocketAuthentication,
  shouldRejectUntrustedRequestOrigin,
} from "./trustedOrigins";

const makeBootstrapWebSocketHttpEffect = RpcServer.toHttpEffectWebsocket(WsBootstrapRpcGroup, {
  spanPrefix: "ws.bootstrap",
  spanAttributes: {
    "rpc.transport": "websocket",
    "rpc.system": "effect-rpc",
  },
}).pipe(
  Effect.provide(
    WsBootstrapRpcGroup.toLayer(
      Effect.succeed(
        WsBootstrapRpcGroup.of({
          [WS_BOOTSTRAP_METHOD]: negotiateWsCompatibility,
        }),
      ),
    ).pipe(Layer.provideMerge(RpcSerialization.layerJson)),
  ),
);

function trustedWebSocketRequestUrl(
  request: HttpServerRequest.HttpServerRequest,
  config: ServerConfigShape,
): URL | null {
  const url = HttpServerRequest.toURL(request);
  return url &&
    !shouldRejectUntrustedRequestOrigin({
      rawOrigin: request.headers.origin,
      requestOrigin: url.origin,
      config,
    })
    ? url
    : null;
}

export function authenticateRpcWebSocketUpgrade(input: {
  readonly config: Pick<ServerConfigShape, "authToken" | "host" | "publicUrl">;
  readonly legacyToken: string | null;
  readonly request: AuthRequest;
  readonly sessionCookieName: string;
  readonly serverAuth: Pick<ServerAuthShape, "authenticateWebSocketUpgrade">;
  readonly remoteSessions: RemoteSessionRegistry;
}): Effect.Effect<AuthenticatedSession | null, AuthError> {
  const explicitCredential =
    input.request.url?.searchParams.has("wsToken") ||
    input.request.headers.authorization ||
    Boolean(input.request.cookies[input.sessionCookieName]);
  const route = (remoteBillingEnforced: boolean): "local" | "authenticate" => {
    if (remoteBillingEnforced && isTrustedLocalServerToken(input.config, input.legacyToken))
      return "local";
    if (explicitCredential) return "authenticate";
    if (
      !remoteBillingEnforced &&
      (!requiresWebSocketAuthentication(input.config) ||
        (isLoopbackHost(input.config.host) &&
          !input.config.publicUrl &&
          input.legacyToken === input.config.authToken))
    )
      return "local";
    return "authenticate";
  };
  return decideWithBillingPolicy(input.remoteSessions, route).pipe(
    Effect.flatMap((decision) =>
      decision === "local"
        ? Effect.succeed(null)
        : input.serverAuth.authenticateWebSocketUpgrade(input.request),
    ),
  );
}

/** The desktop bridge still supplies the legacy loopback-only ?token= credential, so share the RPC socket's compatibility rule. */
export function authorizeDeviceFrameWebSocketUpgrade(input: {
  readonly config: Pick<ServerConfigShape, "authToken" | "host" | "publicUrl">;
  readonly legacyToken: string | null;
  readonly request: AuthRequest;
  readonly sessionCookieName: string;
  readonly serverAuth: Pick<ServerAuthShape, "authenticateWebSocketUpgrade">;
  readonly remoteSessions: RemoteSessionRegistry;
}): Effect.Effect<boolean> {
  return authenticateRpcWebSocketUpgrade(input).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
}

export const authorizeComputerFrameWebSocketUpgrade = authorizeDeviceFrameWebSocketUpgrade;

export function makeWebsocketRpcRouteLayer<R>(
  rpcWebSocketHttpEffectSource: Effect.Effect<
    Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      HttpServerRequest.HttpServerRequest | Scope.Scope
    >,
    never,
    R
  >,
) {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const rpcWebSocketHttpEffect = yield* rpcWebSocketHttpEffectSource;
      const connectionSessions = yield* WsConnectionSessions;
      const router = yield* HttpRouter.HttpRouter;
      // RPC handlers run on layer-build fibers, so the session is registered per connection and its key injected as a synthetic header.
      const runWithConnectionSession = (
        request: HttpServerRequest.HttpServerRequest,
        session: WsConnectionSession,
      ) =>
        Effect.gen(function* () {
          const sessionKey = yield* connectionSessions.register(session);
          return yield* rpcWebSocketHttpEffect.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              request.modify({
                headers: Headers.set(request.headers, WS_CONNECTION_SESSION_HEADER, sessionKey),
              }),
            ),
          );
        });
      yield* router.add(
        "GET",
        WS_FEATURE_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const config = yield* ServerConfig;
          const serverAuth = yield* ServerAuth;
          const sessions = yield* SessionCredentialService;
          const remoteSessions = yield* RemoteSessionRegistryService;
          const url = trustedWebSocketRequestUrl(request, config);
          if (!url) {
            return HttpServerResponse.text("Forbidden", { status: 403 });
          }
          const compatibilityError = validateWsFeatureCompatibility(url.searchParams);
          if (compatibilityError) {
            return HttpServerResponse.jsonUnsafe(compatibilityError, {
              status: 426,
              headers: { "Cache-Control": "no-store" },
            });
          }
          const legacyToken = url.searchParams.get("token");
          const authenticatedSession = yield* authenticateRpcWebSocketUpgrade({
            config,
            legacyToken,
            request: makeEffectAuthRequest(request),
            sessionCookieName: sessions.cookieName,
            serverAuth,
            remoteSessions,
          });

          if (!authenticatedSession) {
            return yield* runWithConnectionSession(request, {
              role: "owner",
              attachmentPrincipal: LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
            });
          }

          const attachmentPrincipal = attachmentPrincipalForSession(authenticatedSession.sessionId);
          const connection = sessions.runAuthenticatedConnection(
            authenticatedSession.sessionId,
            runWithConnectionSession(request, {
              role: authenticatedSession.role,
              attachmentPrincipal,
              artifactDevice: artifactDeviceForSession(authenticatedSession.sessionId),
              desktopUpdateAuthority: desktopUpdateAuthorityForSession(
                authenticatedSession.sessionId,
                authenticatedSession.role,
              ),
            }),
          );
          if (authenticatedSession.accessOrigin === "local") return yield* connection;
          if (!remoteSessions.canAdmitRemoteSession())
            return yield* new AuthError({
              message: "Remote authorization unavailable.",
              status: 503,
            });
          return yield* attachmentPrincipal.ownerId.startsWith("remote-device:")
            ? connection
            : runWithRemoteAdmission(remoteSessions, authenticatedSession, connection);
        }).pipe(
          Effect.catchTags({
            AuthError: (error) => Effect.succeed(authErrorResponse(error)),
            SessionCapacityError: (error) =>
              Effect.succeed(
                HttpServerResponse.text(error.message, {
                  status: 429,
                  headers: {
                    "Cache-Control": "no-store",
                    "Retry-After": String(error.retryAfterSeconds),
                  },
                }),
              ),
            SessionCredentialError: (error) =>
              Effect.succeed(HttpServerResponse.text(error.message, { status: 401 })),
          }),
        ),
      );
    }),
  );
}

function makeWsNegotiateHttpRouteLayer() {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "GET",
        WS_NEGOTIATE_HTTP_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const config = yield* ServerConfig;
          const url = trustedWebSocketRequestUrl(request, config);
          if (!url) {
            return HttpServerResponse.text("Forbidden", {
              status: 403,
              headers: { "Cache-Control": "no-store", Vary: "Origin" },
            });
          }
          // The desktop app fetches cross-origin (qooqi://app); reflect only origins the WS upgrade itself would trust.
          const origin = normalizeCorsOrigin(request.headers.origin);
          const corsHeaders =
            origin && isTrustedAppOrigin({ origin, requestOrigin: url.origin, config })
              ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" }
              : {};
          const headers = { "Cache-Control": "no-store", ...corsHeaders };
          const input = parseWsNegotiateSearchParams(url.searchParams);
          if (input instanceof WsCompatibilityError) {
            return HttpServerResponse.jsonUnsafe(input, { status: 426, headers });
          }
          return yield* negotiateWsCompatibility(input).pipe(
            Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { status: 200, headers })),
            Effect.catch((error) =>
              Effect.succeed(HttpServerResponse.jsonUnsafe(error, { status: 426, headers })),
            ),
          );
        }),
      );
    }),
  );
}

function makeWebsocketBootstrapRouteLayer<R>(
  bootstrapWebSocketHttpEffectSource: Effect.Effect<
    Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      HttpServerRequest.HttpServerRequest | Scope.Scope
    >,
    never,
    R
  >,
) {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const bootstrapWebSocketHttpEffect = yield* bootstrapWebSocketHttpEffectSource;
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "GET",
        WS_BOOTSTRAP_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const config = yield* ServerConfig;
          const url = trustedWebSocketRequestUrl(request, config);
          if (!url) {
            return HttpServerResponse.text("Forbidden", { status: 403 });
          }
          return yield* bootstrapWebSocketHttpEffect;
        }),
      );
    }),
  );
}

export const makeWebsocketNegotiationRouteLayer = () =>
  Layer.merge(
    makeWsNegotiateHttpRouteLayer(),
    makeWebsocketBootstrapRouteLayer(makeBootstrapWebSocketHttpEffect),
  );

const authorizeFrameOrigin = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    return trustedWebSocketRequestUrl(request, yield* ServerConfig) !== null;
  });

const runAuthorizedFrameConnection = <E, R>(
  request: HttpServerRequest.HttpServerRequest,
  connection: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const serverAuth = yield* ServerAuth;
    const remoteSessions = yield* RemoteSessionRegistryService;
    const sessions = yield* SessionCredentialService;
    const url = trustedWebSocketRequestUrl(request, config);
    if (url === null) return HttpServerResponse.text("Forbidden", { status: 403 });
    const authenticated = yield* authenticateRpcWebSocketUpgrade({
      config,
      legacyToken: url.searchParams.get("token"),
      request: makeEffectAuthRequest(request),
      sessionCookieName: sessions.cookieName,
      serverAuth,
      remoteSessions,
    });
    return yield* authenticated
      ? runWithRemoteAdmission(
          remoteSessions,
          authenticated,
          sessions.runAuthenticatedConnection(authenticated.sessionId, connection),
        )
      : connection;
  }).pipe(
    Effect.catch((error) =>
      error instanceof AuthError
        ? Effect.succeed(authErrorResponse(error))
        : error instanceof SessionCapacityError
          ? Effect.succeed(HttpServerResponse.text(error.message, { status: 429 }))
          : error instanceof SessionCredentialError
            ? Effect.succeed(HttpServerResponse.text(error.message, { status: 401 }))
            : Effect.fail(error),
    ),
  );

export const deviceFrameRouteLayer = makeDeviceFrameRouteLayer<
  ServerConfig | ServerAuth | RemoteSessionRegistryService | SessionCredentialService
>({
  authorizeUpgrade: authorizeFrameOrigin,
  runAuthorizedConnection: runAuthorizedFrameConnection,
});

export const computerFrameRouteLayer = makeComputerFrameRouteLayer<
  ServerConfig | ServerAuth | RemoteSessionRegistryService | SessionCredentialService
>({
  authorizeUpgrade: authorizeFrameOrigin,
  runAuthorizedConnection: runAuthorizedFrameConnection,
});
