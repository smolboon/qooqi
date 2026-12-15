// FILE: wsRpc.test.ts
// Purpose: End-to-end WebSocket RPC wiring and contract tests covering all Wave 2-4
//          methods on `AdmittedWsFeatureRpcGroup`, real WebSocket frame dispatch through
//          `WsRequestAdmissionMiddleware`, owner vs paired-client enforcement, Stable
//          beta-gate refusal, and secret-free wire serialization.

import * as fs from "node:fs/promises";
import http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import {
  AgentWaitId,
  AutomationId,
  AutomationLinkEdgeId,
  AutomationWebhookId,
  ExternalChannelId,
  ProjectId,
  WS_METHODS,
  WebSocketRequest,
} from "@qooqi/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { HttpRouter } from "effect/unstable/http";
import { RpcSerialization, RpcServer } from "effect/unstable/rpc";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";

import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore";
import { SessionCredentialServiceLive } from "./auth/Layers/SessionCredentialService";
import { AuthError, ServerAuth, type ServerAuthShape } from "./auth/Services/ServerAuth";
import { SessionCredentialService } from "./auth/Services/SessionCredentialService";
import { makeAutomationDagServiceLayer } from "./automationDag/Layers/AutomationDagService";
import { AutomationDagService } from "./automationDag/Services/AutomationDagService";
import { makeAutomationWebhookServiceLayer } from "./automationWebhooks/Layers/AutomationWebhookService";
import { AutomationWebhookService } from "./automationWebhooks/Services/AutomationWebhookService";
import { ServerConfig } from "./config";
import { makeExternalChannelServiceLayer } from "./externalChannels/Layers/ExternalChannelService";
import { ExternalChannelService } from "./externalChannels/Services/ExternalChannelService";
import { makeExternalPasswordVaultServiceLayer } from "./externalPasswordVaults/Layers/ExternalPasswordVaultService";
import { ExternalPasswordVaultService } from "./externalPasswordVaults/Services/ExternalPasswordVaultService";
import { HostConnectionRegistry, HostConnectionRegistryService } from "./hostConnections/registry";
import {
  McpConnectorCatalogService,
  McpConnectorCatalogServiceLive,
} from "./mcpConnectors/McpConnectorCatalogService";
import { makeBoundedNodeHttpServer } from "./nodeHttpServer";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite";
import { makeProviderFailoverServiceLayer } from "./providerFailover/Layers/ProviderFailoverService";
import { ProviderFailoverService } from "./providerFailover/Services/ProviderFailoverService";
import {
  RemoteSessionRegistry,
  RemoteSessionRegistryService,
} from "./remoteSessions/sessionRegistry";
import { makeSkillsInstallerServiceLayer } from "./skillsInstaller/Layers/SkillsInstallerService";
import { SkillsInstallerService } from "./skillsInstaller/Services/SkillsInstallerService";
import { makeVoiceDictationServiceLayer } from "./voiceDictation/Layers/VoiceDictationService";
import { VoiceDictationService } from "./voiceDictation/Services/VoiceDictationService";
import {
  makeAutomationExtensionsRpcHandlers,
  WsAutomationExtensionsRpcGroup,
} from "./wsAutomationExtensionsRpc";
import { makeCurrentWsFeatureCompatibilitySearchParams } from "./wsCompatibility";
import {
  makeWsConnectionSessions,
  withoutWsConnectionSessionHeaders,
  WsConnectionSessions,
} from "./wsConnectionSessions";
import {
  makeExternalChannelsRpcHandlers,
  WsExternalChannelsRpcGroup,
} from "./wsExternalChannelsRpc";
import { makeMcpCatalogRpcHandlers, WsMcpCatalogRpcGroup } from "./wsMcpCatalogRpc";
import {
  WsRequestAdmissionMiddleware,
  wsRequestAdmissionMiddlewareLayer,
} from "./wsRequestAdmission";
import { ADMITTED_WS_FEATURE_RPC_METHODS, makeWebsocketRpcRouteLayer, toWsRpcError } from "./wsRpc";
import { makeVoiceAndVaultsRpcHandlers, WsVoiceAndVaultsRpcGroup } from "./wsVoiceAndVaultsRpc";

const WAVE_RPC_METHODS = [
  WS_METHODS.mcpConnectorsCatalog,
  WS_METHODS.externalChannelsStatus,
  WS_METHODS.externalChannelsMintPairingCode,
  WS_METHODS.externalChannelsRevokePairing,
  WS_METHODS.automationExtensionsListWebhooks,
  WS_METHODS.automationExtensionsRegisterWebhook,
  WS_METHODS.automationExtensionsRevokeWebhook,
  WS_METHODS.automationExtensionsListDagLinks,
  WS_METHODS.automationExtensionsAddDagLink,
  WS_METHODS.automationExtensionsRemoveDagLink,
  WS_METHODS.automationExtensionsListWaits,
  WS_METHODS.automationExtensionsCancelWait,
  WS_METHODS.voiceDictationHealth,
  WS_METHODS.voiceDictationListModels,
  WS_METHODS.externalVaultsListItems,
  WS_METHODS.skillsInstallerList,
  WS_METHODS.skillsInstallerVerify,
  WS_METHODS.skillsInstallerSetEnabled,
  WS_METHODS.skillsInstallerUninstall,
  WS_METHODS.providerFailoverStatus,
] as const;

const WaveTestRpcGroup = WsMcpCatalogRpcGroup.merge(WsExternalChannelsRpcGroup)
  .merge(WsAutomationExtensionsRpcGroup)
  .merge(WsVoiceAndVaultsRpcGroup)
  .middleware(WsRequestAdmissionMiddleware);

const openSockets = new Set<WebSocket>();
const tempDirs: string[] = [];

afterEach(async () => {
  for (const socket of openSockets) {
    socket.terminate();
  }
  openSockets.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function connectSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { perMessageDeflate: false });
    openSockets.add(socket);
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

function sendRpcCall(
  socket: WebSocket,
  requestId: string,
  tag: string,
  payload: Record<string, unknown>,
  timeoutMs = 3_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error(`Timed out waiting for RPC exit ${requestId} (${tag})`));
    }, timeoutMs);
    const onMessage = (data: RawData) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      if (frame._tag !== "Exit" || String(frame.requestId) !== requestId) {
        return;
      }
      clearTimeout(timer);
      socket.off("message", onMessage);
      resolve(frame);
    };
    socket.on("message", onMessage);
    socket.send(
      JSON.stringify({
        _tag: "Request",
        id: requestId,
        tag,
        payload,
        headers: [],
      }),
    );
  });
}

async function startWaveRpcTestServer(desktopFlavor: "remote" | "production") {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-ws-rpc-wave-"));
  tempDirs.push(tmpDir);

  const baseConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "qooqi-ws-rpc-wave-cfg-",
  }).pipe(Layer.provide(NodeServices.layer));
  const configLayer = Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      return { ...config, authToken: "force-session-auth" };
    }),
  ).pipe(Layer.provide(baseConfigLayer));
  const sessionsLayer = SessionCredentialServiceLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(configLayer),
    Layer.provide(NodeServices.layer),
  );
  const serverAuthLayer = Layer.effect(
    ServerAuth,
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      return {
        authenticateWebSocketUpgrade: (request) => {
          const token = request.url?.searchParams.get("wsToken") ?? "";
          return sessions.verifyWebSocketToken(token).pipe(
            Effect.map((session) => ({
              sessionId: session.sessionId,
              subject: session.subject,
              method: session.method,
              role: session.role,
              accessOrigin: session.accessOrigin ?? null,
              ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
            })),
            Effect.mapError(
              (cause) => new AuthError({ message: "Unauthorized request.", status: 401, cause }),
            ),
          );
        },
        logoutSession: (sessionId) =>
          sessions
            .revoke(sessionId)
            .pipe(
              Effect.mapError(
                (cause) => new AuthError({ message: "Failed to log out session.", cause }),
              ),
            ),
      } as ServerAuthShape;
    }),
  ).pipe(Layer.provide(sessionsLayer));

  const enabled = desktopFlavor !== "production";
  const waveServicesLayer = Layer.mergeAll(
    McpConnectorCatalogServiceLive,
    makeExternalChannelServiceLayer({ rootDir: path.join(tmpDir, "channels"), enabled }),
    makeAutomationWebhookServiceLayer({
      rootDir: path.join(tmpDir, "webhooks"),
      enabled,
      desktopFlavor,
    }),
    makeAutomationDagServiceLayer({
      rootDir: path.join(tmpDir, "dag"),
      enabled,
      desktopFlavor,
    }),
    makeVoiceDictationServiceLayer({
      rootDir: path.join(tmpDir, "voice"),
      enabled,
      desktopFlavor,
    }),
    makeExternalPasswordVaultServiceLayer({ desktopFlavor, enabled }),
    makeSkillsInstallerServiceLayer({ qooqiHome: path.join(tmpDir, "skills-home") }),
    makeProviderFailoverServiceLayer({ desktopFlavor, enabled }),
  );

  const handlerLayer = WaveTestRpcGroup.toLayer(
    Effect.gen(function* () {
      const catalogService = yield* McpConnectorCatalogService;
      const externalChannels = yield* ExternalChannelService;
      const webhooks = yield* AutomationWebhookService;
      const dag = yield* AutomationDagService;
      const voiceDictation = yield* VoiceDictationService;
      const externalVaults = yield* ExternalPasswordVaultService;
      const skillsInstaller = yield* SkillsInstallerService;
      const providerFailover = yield* ProviderFailoverService;

      return WaveTestRpcGroup.of({
        ...makeMcpCatalogRpcHandlers({ catalogService, enabled: true, toRpcError: toWsRpcError }),
        ...makeExternalChannelsRpcHandlers({
          externalChannels,
          desktopFlavor,
          toRpcError: toWsRpcError,
        }),
        ...makeAutomationExtensionsRpcHandlers({
          webhooks,
          dag,
          desktopFlavor,
          toRpcError: toWsRpcError,
        }),
        ...makeVoiceAndVaultsRpcHandlers({
          voiceDictation,
          externalVaults,
          skillsInstaller,
          providerFailover,
          desktopFlavor,
          toRpcError: toWsRpcError,
        }),
      });
    }),
  );

  const connectionSessions = await Effect.runPromise(makeWsConnectionSessions);
  const serializationLayer = Layer.succeed(
    RpcSerialization.RpcSerialization,
    withoutWsConnectionSessionHeaders(RpcSerialization.json),
  );
  const rpcHttpEffectSource = Effect.gen(function* () {
    const handlers = yield* Layer.buildWithScope(
      Layer.merge(handlerLayer, wsRequestAdmissionMiddlewareLayer).pipe(
        Layer.provideMerge(serializationLayer),
      ),
      yield* Effect.scope,
    );
    return yield* RpcServer.toHttpEffectWebsocket(WaveTestRpcGroup).pipe(Effect.provide(handlers));
  });
  const routeLayer = makeWebsocketRpcRouteLayer(rpcHttpEffectSource).pipe(
    Layer.provide(Layer.succeed(WsConnectionSessions, connectionSessions)),
  );

  const scope = await Effect.runPromise(Scope.make("sequential"));
  const context = await Effect.runPromise(
    Layer.buildWithScope(
      Layer.mergeAll(
        configLayer,
        sessionsLayer,
        serverAuthLayer,
        waveServicesLayer,
        NodeServices.layer,
        Layer.succeed(RemoteSessionRegistryService, new RemoteSessionRegistry()),
        Layer.succeed(HostConnectionRegistryService, new HostConnectionRegistry()),
      ),
      scope,
    ),
  );

  let nodeServer: http.Server | null = null;
  const sessions = await Effect.runPromise(
    Scope.provide(
      Effect.gen(function* () {
        const sessionService = yield* SessionCredentialService;
        const httpServer = yield* makeBoundedNodeHttpServer(
          () => {
            nodeServer = http.createServer();
            return nodeServer;
          },
          { port: 0, host: "127.0.0.1" },
        );
        const httpApp = yield* HttpRouter.toHttpEffect(routeLayer);
        yield* httpServer.serve(httpApp);
        return sessionService;
      }).pipe(Effect.provide(context)),
      scope,
    ),
  );

  const address = (nodeServer as http.Server | null)?.address();
  if (!address || typeof address !== "object") {
    throw new Error("Expected bound server address");
  }

  const openRoleSocket = async (role: "owner" | "client") => {
    const issued = await Effect.runPromise(sessions.issue({ role }));
    const wsToken = await Effect.runPromise(sessions.issueWebSocketToken(issued.sessionId));
    const searchParams = makeCurrentWsFeatureCompatibilitySearchParams("ws-rpc-test");
    searchParams.set("wsToken", wsToken.token);
    return connectSocket(`ws://127.0.0.1:${address.port}/ws?${searchParams.toString()}`);
  };

  return {
    openRoleSocket,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

describe("AdmittedWsFeatureRpcGroup & Wave 2-4 WS contracts", () => {
  it("registers all 20 Wave 2-4 RPC methods on AdmittedWsFeatureRpcGroup", () => {
    for (const method of WAVE_RPC_METHODS) {
      expect(ADMITTED_WS_FEATURE_RPC_METHODS.has(method)).toBe(true);
    }
  });

  it("decodes valid WebSocketRequest envelopes for Wave 2-4 methods and rejects unsafe inputs", () => {
    const decodeRequest = Schema.decodeUnknownSync(WebSocketRequest);

    const validRequests = [
      { id: "r1", body: { _tag: WS_METHODS.mcpConnectorsCatalog } },
      { id: "r2", body: { _tag: WS_METHODS.externalChannelsStatus } },
      {
        id: "r3",
        body: {
          _tag: WS_METHODS.externalChannelsMintPairingCode,
          channelId: ExternalChannelId.makeUnsafe("tg_main"),
          channelKind: "telegram",
        },
      },
      {
        id: "r4",
        body: {
          _tag: WS_METHODS.externalChannelsRevokePairing,
          channelId: ExternalChannelId.makeUnsafe("tg_main"),
          senderId: "user-1",
        },
      },
      { id: "r5", body: { _tag: WS_METHODS.automationExtensionsListWebhooks } },
      {
        id: "r6",
        body: {
          _tag: WS_METHODS.automationExtensionsRegisterWebhook,
          automationId: AutomationId.makeUnsafe("auto-1"),
          projectId: ProjectId.makeUnsafe("proj-1"),
          name: "Hook",
          secrets: ["secret-value"],
        },
      },
      {
        id: "r7",
        body: {
          _tag: WS_METHODS.automationExtensionsRevokeWebhook,
          webhookId: AutomationWebhookId.makeUnsafe("wh_1"),
        },
      },
      { id: "r8", body: { _tag: WS_METHODS.automationExtensionsListDagLinks } },
      {
        id: "r9",
        body: {
          _tag: WS_METHODS.automationExtensionsAddDagLink,
          sourceAutomationId: AutomationId.makeUnsafe("auto-1"),
          targetAutomationId: AutomationId.makeUnsafe("auto-2"),
          triggerOn: "notify-only",
        },
      },
      {
        id: "r10",
        body: {
          _tag: WS_METHODS.automationExtensionsRemoveDagLink,
          edgeId: AutomationLinkEdgeId.makeUnsafe("edge-1"),
        },
      },
      { id: "r11", body: { _tag: WS_METHODS.automationExtensionsListWaits } },
      {
        id: "r12",
        body: {
          _tag: WS_METHODS.automationExtensionsCancelWait,
          waitId: AgentWaitId.makeUnsafe("wait-1"),
        },
      },
      { id: "r13", body: { _tag: WS_METHODS.voiceDictationHealth } },
      { id: "r14", body: { _tag: WS_METHODS.voiceDictationListModels } },
      {
        id: "r15",
        body: {
          _tag: WS_METHODS.externalVaultsListItems,
          config: { provider: "onepassword" },
        },
      },
      { id: "r16", body: { _tag: WS_METHODS.skillsInstallerList } },
      { id: "r17", body: { _tag: WS_METHODS.skillsInstallerVerify, skillId: "my-skill" } },
      {
        id: "r18",
        body: {
          _tag: WS_METHODS.skillsInstallerSetEnabled,
          skillId: "my-skill",
          enabled: false,
        },
      },
      { id: "r19", body: { _tag: WS_METHODS.skillsInstallerUninstall, skillId: "my-skill" } },
      { id: "r20", body: { _tag: WS_METHODS.providerFailoverStatus, auditLimit: 25 } },
    ];

    for (const req of validRequests) {
      const decoded = decodeRequest(req);
      expect(decoded.id).toBe(req.id);
    }

    // Wildcard vault name must be rejected by contract schema.
    expect(() =>
      decodeRequest({
        id: "bad-vault",
        body: {
          _tag: WS_METHODS.externalVaultsListItems,
          config: { provider: "onepassword", vaultName: "*" },
        },
      }),
    ).toThrow();

    // Empty webhook secrets array must be rejected by contract schema.
    expect(() =>
      decodeRequest({
        id: "bad-wh",
        body: {
          _tag: WS_METHODS.automationExtensionsRegisterWebhook,
          automationId: "auto-1",
          projectId: "proj-1",
          name: "Hook",
          secrets: [],
        },
      }),
    ).toThrow();
  });

  it("enforces owner vs paired-client boundaries and secret-free responses over live WebSocket RPC", async () => {
    const server = await startWaveRpcTestServer("remote");
    try {
      const clientSocket = await server.openRoleSocket("client");
      const ownerSocket = await server.openRoleSocket("owner");

      // Paired client CAN read the 54-connector catalog (zero secrets).
      const clientCatalogExit = await sendRpcCall(
        clientSocket,
        "1",
        WS_METHODS.mcpConnectorsCatalog,
        {},
      );
      expect(clientCatalogExit.exit).toMatchObject({
        _tag: "Success",
        value: { source: "bundled" },
      });
      const catalogValue = (
        clientCatalogExit.exit as { value: { catalog: { connectors: unknown[] } } }
      ).value;
      expect(catalogValue.catalog.connectors).toHaveLength(54);

      // Paired client MUST be rejected on every host-management RPC.
      const deniedChecks: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        [WS_METHODS.externalChannelsStatus, {}],
        [WS_METHODS.automationExtensionsListWebhooks, {}],
        [WS_METHODS.automationExtensionsListDagLinks, {}],
        [WS_METHODS.automationExtensionsListWaits, {}],
        [WS_METHODS.voiceDictationHealth, {}],
        [WS_METHODS.externalVaultsListItems, { config: { provider: "onepassword" } }],
        [WS_METHODS.skillsInstallerList, {}],
        [WS_METHODS.providerFailoverStatus, {}],
      ];
      let seq = 10;
      for (const [method, payload] of deniedChecks) {
        seq += 1;
        const exitFrame = await sendRpcCall(clientSocket, String(seq), method, payload);
        expect(JSON.stringify(exitFrame)).toContain(
          "Owner authorization is required for this operation.",
        );
      }

      // Owner succeeds on non-Stable build and never gets raw HMAC secrets back.
      const hmacSecret = "wire_level_hmac_secret_never_return_987654";
      const registerExit = await sendRpcCall(
        ownerSocket,
        "100",
        WS_METHODS.automationExtensionsRegisterWebhook,
        {
          automationId: "auto-wire-1",
          projectId: "proj-wire-1",
          name: "Wire Hook",
          secrets: [hmacSecret],
        },
      );
      expect(registerExit.exit).toMatchObject({ _tag: "Success" });
      expect(JSON.stringify(registerExit)).not.toContain(hmacSecret);

      const statusExit = await sendRpcCall(
        ownerSocket,
        "101",
        WS_METHODS.externalChannelsStatus,
        {},
      );
      expect(statusExit.exit).toMatchObject({
        _tag: "Success",
        value: { featureEnabled: true, channels: [] },
      });

      const failoverExit = await sendRpcCall(
        ownerSocket,
        "102",
        WS_METHODS.providerFailoverStatus,
        {},
      );
      expect(failoverExit.exit).toMatchObject({
        _tag: "Success",
        value: { featureEnabled: true, pools: [], recentAuditEvents: [] },
      });

      const skillsExit = await sendRpcCall(ownerSocket, "103", WS_METHODS.skillsInstallerList, {});
      expect(skillsExit.exit).toMatchObject({
        _tag: "Success",
        value: { skills: [] },
      });
    } finally {
      await server.close();
    }
  });

  it("refuses beta-gated management RPCs on Stable over live WebSocket while keeping mcpConnectors.catalog working", async () => {
    const server = await startWaveRpcTestServer("production");
    try {
      const ownerSocket = await server.openRoleSocket("owner");

      const catalogExit = await sendRpcCall(
        ownerSocket,
        "200",
        WS_METHODS.mcpConnectorsCatalog,
        {},
      );
      expect(catalogExit.exit).toMatchObject({
        _tag: "Success",
        value: { source: "bundled" },
      });

      const stableDenied: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        [WS_METHODS.externalChannelsStatus, {}],
        [WS_METHODS.automationExtensionsListWebhooks, {}],
        [WS_METHODS.automationExtensionsListDagLinks, {}],
        [WS_METHODS.voiceDictationHealth, {}],
        [WS_METHODS.externalVaultsListItems, { config: { provider: "onepassword" } }],
        [WS_METHODS.skillsInstallerList, {}],
        [WS_METHODS.providerFailoverStatus, {}],
      ];
      let seq = 210;
      for (const [method, payload] of stableDenied) {
        seq += 1;
        const exitFrame = await sendRpcCall(ownerSocket, String(seq), method, payload);
        expect(JSON.stringify(exitFrame)).toContain("FEATURE_DISABLED");
      }
    } finally {
      await server.close();
    }
  });
});
