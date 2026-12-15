// FILE: remoteWireCompatibility.test.ts
// Purpose: Frozen wire-compatibility contract suite locking canonical JSON
//          fixtures for core Remote RPC requests/responses, WS capability
//          negotiation, and iOS/mobile payload schemas against accidental
//          breaking wire regressions (decode, JSON round-trip, unknown-field
//          tolerance, backward-compat optional omission, and rejection guards).
// Layer: Contracts wire-compatibility test

import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  AccountHost,
  AccountProfile,
  ListHostsResponse,
  RemoteTunnelRequest,
  RemoteTunnelResponse,
} from "./account";
import {
  AccountDevice,
  DEVICE_REGISTER_JWT_TYP,
  DEVICE_USER_CODE_ALPHABET,
  DPOP_JWT_TYP,
  DeviceRegisterClaims,
  DpopProofClaims,
  DpopProofWithCredentialClaims,
  GRANT_JWT_TYP,
  GrantClaims,
  GrantRequest,
  GrantResponse,
  HOST_CONNECT_SCOPE,
  HOST_LINK_JWT_TYP,
  HOST_PROOF_JWT_TYP,
  HostAuthorizationSnapshot,
  HostLinkClaims,
  HostProofClaims,
  MINT_REQUEST_JWT_TYP,
  QOOQI_DEVICE_ISSUER,
  QOOQI_RELAY_AUDIENCE,
  QOOQI_SESSION_AUDIENCE,
  RegisterDeviceRequest,
  RevocationEvent,
  SESSION_CREDENTIAL_JWT_TYP,
  SessionCredentialClaims,
} from "./hostAuth";
import {
  HostConnection,
  HostsConnectInput,
  HostsDisconnectInput,
  ListHostConnectionsResponse,
  RemoteConnectionUnavailable,
} from "./hostConnection";
import {
  GetHostSecretResponse,
  GetSyncKeyWrapResponse,
  HostSecretConflictBody,
  HostSecretEnvelope,
  PutHostSecretRequest,
  PutSyncKeyWrapRequest,
  SyncKeyWrap,
} from "./hostSecrets";
import {
  EndHostSessionInput,
  HOST_SESSION_CLOSE_AUTH_FAILED,
  HOST_SESSION_CLOSE_PROTOCOL_ERROR,
  HOST_SESSION_CLOSE_REVOKED,
  ListHostSessionsResponse,
} from "./hostSessions";
import {
  COMPLETION_PREVIEW_DOMAIN,
  COMPLETION_PREVIEW_PROOF_TYPE,
  CompletionPreviewEnvelope,
  CompletionPreviewHostReport,
  CompletionPreviewWatch,
  LiveActivityHostSnapshot,
  RegisterLiveActivity,
  RegisterTurnNotification,
  RemoveTurnNotifications,
} from "./liveActivities";
import {
  REMOTE_AGENT_GATEWAY_CAPABILITY,
  RemoteAgentCall,
  RemoteAgentResult,
} from "./remoteAgentGateway";
import {
  RedeemRemotePairingCode,
  RemoteAccessInput,
  RemoteAccessResult,
  RemotePairingBundle,
  RemotePairingCodeResult,
} from "./remotePairing";
import { RemoteResourceReference } from "./remoteResources";
import {
  REMOTE_THREAD_HANDOFF_CAPABILITY,
  RemoteThreadHandoffInput,
  RemoteThreadHandoffReceiveInput,
  RemoteThreadHandoffResult,
  RemoteThreadHandoffWorkspaceInput,
  RemoteThreadHandoffWorkspaceResult,
} from "./remoteThreadHandoff";
import {
  WsAgentGatewayCallRpc,
  WsBootstrapNegotiateRpc,
  WsBootstrapRpcGroup,
  WsFeatureRpcGroup,
  WsHostsConnectRpc,
  WsHostsEnrollmentRpc,
  WsHostsListConnectionsRpc,
  WsHostsListSessionsRpc,
  WsHostsRemoteAccessRpc,
  WsOrchestrationSubscribeShellRpc,
} from "./rpc";
import {
  HostsEnrollmentResult,
  HostsRevokeDeviceInput,
  HostsUpdateInput,
  WS_CHANNELS,
  WS_METHODS,
  WebSocketRequest,
  WsResponse,
} from "./ws";
import {
  MAX_WEBSOCKET_MESSAGE_BYTES,
  WS_BOOTSTRAP_METHOD,
  WS_BOOTSTRAP_PATH,
  WS_CLIENT_REQUIRED_CAPABILITIES,
  WS_COMPATIBILITY_QUERY,
  WS_FEATURE_PATH,
  WS_FEATURE_UNCOMPRESSED_QUERY,
  WS_NEGOTIATE_HTTP_PATH,
  WS_NEGOTIATE_QUERY,
  WS_PROTOCOL_EPOCH,
  WS_PROTOCOL_MAX_REVISION,
  WS_PROTOCOL_MIN_REVISION,
  WS_SERVER_CAPABILITIES,
  WS_STREAM_LIMITS,
  WsBootstrapNegotiateInput,
  WsBootstrapNegotiateResult,
  WsCompatibilityError,
} from "./wsCompatibility";

const FIXED_ISO = "2026-12-01T12:00:00.000Z";
const FIXED_EXPIRES_ISO = "2026-12-01T13:00:00.000Z";
const FIXED_UUID_1 = "11111111-1111-4111-8111-111111111111";
const FIXED_UUID_2 = "22222222-2222-4222-8222-222222222222";
const FIXED_UUID_3 = "33333333-3333-4333-8333-333333333333";
const FIXED_SHA256_HEX = "a".repeat(64);
const FIXED_GIT_OID = "b".repeat(40);
const FIXED_APNS_HEX_TOKEN = "c".repeat(64);
const FIXED_X963_P256_KEY = `B${"A".repeat(86)}`;
const FIXED_PAIRING_SECRET = "A".repeat(43);
const FIXED_NONCE_16 = "N".repeat(16);
const FIXED_CIPHERTEXT = "Q".repeat(48);
const FIXED_SYNTHETIC_JWT = ["eyJhbGciOiJFZERTQSJ9", "eyJzdWIiOiJ0ZXN0In0", "c2lnbmF0dXJl"].join(
  ".",
);

const FIXED_ED25519_JWK = {
  kty: "OKP" as const,
  crv: "Ed25519" as const,
  x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
};

const FIXED_ES256_JWK = {
  kty: "EC" as const,
  crv: "P-256" as const,
  x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
  y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
};

type JsonWireSchema = Schema.Top & {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

/**
 * Verifies canonical JSON wire compatibility for a schema + frozen payload:
 * 1. Decodes the exact frozen JSON fixture.
 * 2. Re-encodes and JSON round-trips back to identical wire JSON (unless
 *    `expectExactWireMatch: false` for schemas that apply additive defaults).
 * 3. Decodes identically when unknown forward-compat fields are injected.
 */
function assertWireRoundTripAndUnknownFieldTolerance<S extends JsonWireSchema>(
  schema: S,
  fixture: Record<string, unknown>,
  options?: { readonly expectExactWireMatch?: boolean },
): S["Type"] {
  const codec = Schema.toCodecJson(schema) as Schema.Codec<S["Type"], unknown, never, never>;
  const decodeUnknown = Schema.decodeUnknownSync(codec);
  const encode = Schema.encodeSync(codec);
  const decoded = decodeUnknown(fixture as unknown);
  const encoded = JSON.parse(JSON.stringify(encode(decoded))) as unknown;

  if (options?.expectExactWireMatch !== false) {
    expect(encoded).toEqual(fixture);
  }
  expect(decodeUnknown(encoded)).toEqual(decoded);

  // Forward compatibility: unknown keys added by a newer peer must not break decode.
  const withUnknownFields: unknown = {
    ...fixture,
    __futureWireExtension: "v99-preview",
    __futureNestedMeta: { rolledOut: true, flags: [1, 2, 3] },
  };
  const decodedWithUnknown = decodeUnknown(withUnknownFields);
  expect(decodedWithUnknown).toEqual(decoded);

  return decoded;
}

describe("frozen WS capability negotiation & protocol wire compatibility", () => {
  it("locks protocol epoch, revisions, paths, query headers, and stream limits", () => {
    expect(WS_PROTOCOL_EPOCH).toBe(1);
    expect(WS_PROTOCOL_MIN_REVISION).toBe(3);
    expect(WS_PROTOCOL_MAX_REVISION).toBe(3);
    expect(WS_BOOTSTRAP_METHOD).toBe("bootstrap.negotiate");
    expect(WS_BOOTSTRAP_PATH).toBe("/ws/bootstrap");
    expect(WS_NEGOTIATE_HTTP_PATH).toBe("/ws/negotiate");
    expect(WS_FEATURE_PATH).toBe("/ws");
    expect(MAX_WEBSOCKET_MESSAGE_BYTES).toBe(2 * 1024 * 1024);
    expect(WS_STREAM_LIMITS).toEqual({
      totalPerClient: 28,
      threadPerClient: 8,
    });
    expect(WS_COMPATIBILITY_QUERY).toEqual({
      clientBuild: "x-qooqi-client-build",
      protocolEpoch: "x-qooqi-protocol-epoch",
      protocolRevision: "x-qooqi-protocol-revision",
      serverInstanceId: "x-qooqi-server-instance",
    });
    expect(WS_NEGOTIATE_QUERY).toEqual({
      clientBuild: "x-qooqi-client-build",
      protocolEpoch: "x-qooqi-protocol-epoch",
      minRevision: "x-qooqi-protocol-min-revision",
      maxRevision: "x-qooqi-protocol-max-revision",
      requiredCapability: "x-qooqi-required-capability",
    });
    expect(WS_FEATURE_UNCOMPRESSED_QUERY).toEqual({
      name: "x-qooqi-uncompressed",
      value: "1",
    });
  });

  it("locks required client capabilities and core server capabilities against renames/drops", () => {
    expect(WS_CLIENT_REQUIRED_CAPABILITIES).toEqual([
      "orchestration.cursor-safe-streams",
      "orchestration.thread-detail-snapshot",
      "rpc.typed-errors",
      "git.worktree-setup-progress",
    ]);

    const advertised = new Set<string>(WS_SERVER_CAPABILITIES);
    for (const required of WS_CLIENT_REQUIRED_CAPABILITIES) {
      expect(advertised.has(required)).toBe(true);
    }
    for (const coreCapability of [
      REMOTE_AGENT_GATEWAY_CAPABILITY,
      REMOTE_THREAD_HANDOFF_CAPABILITY,
      "transport.http-negotiate",
      "server.runtime-status",
      "mcp-connectors.paired-approval",
      "mcp-connectors.catalog",
      "external-channels.v1",
      "automation-extensions.v1",
      "voice-and-vaults.v1",
    ]) {
      expect(advertised.has(coreCapability)).toBe(true);
    }
  });

  it("round-trips frozen bootstrap.negotiate requests, responses, and typed errors", () => {
    expect(WsBootstrapRpcGroup.requests.has(WS_BOOTSTRAP_METHOD)).toBe(true);
    expect(WsFeatureRpcGroup.requests.has(WS_BOOTSTRAP_METHOD)).toBe(false);

    assertWireRoundTripAndUnknownFieldTolerance(WsBootstrapNegotiateRpc.payloadSchema, {
      protocolEpoch: 1,
      minRevision: 3,
      maxRevision: 3,
      clientBuild: "ios-1.4.0+420",
      requiredCapabilities: [...WS_CLIENT_REQUIRED_CAPABILITIES],
    });
    assertWireRoundTripAndUnknownFieldTolerance(WsBootstrapNegotiateInput, {
      protocolEpoch: 1,
      minRevision: 3,
      maxRevision: 3,
      clientBuild: "desktop-1.4.0",
      requiredCapabilities: [],
    });

    // Legacy negotiate result omitting optional remoteAttachmentId.
    const legacyResult = assertWireRoundTripAndUnknownFieldTolerance(WsBootstrapNegotiateResult, {
      protocolEpoch: 1,
      negotiatedRevision: 3,
      serverBuild: "server-1.4.0",
      serverInstanceId: "srv-inst-1",
      capabilities: [...WS_SERVER_CAPABILITIES],
    });
    expect(legacyResult.remoteAttachmentId).toBeUndefined();

    // Current negotiate result with remoteAttachmentId controller reservation.
    assertWireRoundTripAndUnknownFieldTolerance(WsBootstrapNegotiateRpc.successSchema, {
      remoteAttachmentId: "att-ctrl-9",
      protocolEpoch: 1,
      negotiatedRevision: 3,
      serverBuild: "server-1.4.0",
      serverInstanceId: "srv-inst-1",
      capabilities: [...WS_SERVER_CAPABILITIES],
    });

    // Every compatibility error code & remediation action round-trips cleanly.
    const errorCodes = [
      ["WS_PROTOCOL_INCOMPATIBLE", "update-client"],
      ["WS_CAPABILITIES_INCOMPATIBLE", "update-server"],
      ["WS_NEGOTIATION_REQUIRED", "reload"],
      ["WS_SERVER_GENERATION_CHANGED", "reload"],
    ] as const;
    for (const [code, action] of errorCodes) {
      assertWireRoundTripAndUnknownFieldTolerance(WsCompatibilityError, {
        _tag: "WsCompatibilityError",
        message: `Negotiation rejected: ${code}`,
        code,
        retryable: false,
        action,
        serverBuild: "server-1.4.0",
        protocolEpoch: 1,
        minRevision: 3,
        maxRevision: 3,
      });
    }
  });
});

describe("frozen core Remote RPC requests & responses wire compatibility", () => {
  it("locks hosts.* RPC registration and RemoteAccess request/response union fixtures", () => {
    for (const method of [
      WS_METHODS.hostsList,
      WS_METHODS.hostsUpdate,
      WS_METHODS.hostsDelete,
      WS_METHODS.hostsListDevices,
      WS_METHODS.hostsRevokeDevice,
      WS_METHODS.hostsRequestGrant,
      WS_METHODS.hostsEnrollment,
      WS_METHODS.hostsListSessions,
      WS_METHODS.hostsEndSession,
      WS_METHODS.hostsRemoteAccess,
      WS_METHODS.hostsConnect,
      WS_METHODS.hostsDisconnect,
      WS_METHODS.hostsListConnections,
      WS_METHODS.agentGatewayCall,
      WS_METHODS.remoteThreadHandoff,
      WS_METHODS.remoteThreadHandoffExport,
      WS_METHODS.remoteThreadHandoffReceive,
      WS_METHODS.remoteThreadHandoffWorkspace,
    ]) {
      expect(WsFeatureRpcGroup.requests.has(method)).toBe(true);
    }

    const requestFixtures: ReadonlyArray<Record<string, unknown>> = [
      { request: { operation: "create-code" } },
      { request: { operation: "redeem-code", code: "ABCD-EFGH" } },
      {
        request: {
          operation: "confirm-code",
          inviteId: FIXED_UUID_1,
          rootFingerprint: FIXED_SHA256_HEX,
        },
      },
      { request: { operation: "list" } },
      {
        request: {
          operation: "approve",
          inviteId: FIXED_UUID_1,
          deviceJkt: "jkt-ios-device-1",
        },
      },
      { request: { operation: "set-allow-connections", enabled: true } },
      { request: { operation: "revoke-device", deviceJkt: "jkt-ios-device-1" } },
      {
        request: {
          operation: "pair",
          bundle: {
            v: 2,
            environmentId: "env-host-1",
            rootFingerprint: FIXED_SHA256_HEX,
            accountAuthority: "https://api.qooqi.si",
            userId: "user-1",
            organizationId: "org-1",
            channel: "stable",
            rootCertificate: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
            hostId: FIXED_UUID_1,
            label: "Mac Studio",
            inviteId: FIXED_UUID_2,
            secret: FIXED_PAIRING_SECRET,
            expiresAt: FIXED_EXPIRES_ISO,
          },
        },
      },
      { request: { operation: "probe-ssh-host", alias: "deploy@192.0.2.10" } },
      { request: { operation: "list-ssh-aliases", only: ["dev-box", "deploy@vps.example.test"] } },
    ];

    for (const fixture of requestFixtures) {
      assertWireRoundTripAndUnknownFieldTolerance(WsHostsRemoteAccessRpc.payloadSchema, fixture);
      assertWireRoundTripAndUnknownFieldTolerance(RemoteAccessInput, fixture);
    }

    // Backward-compat legacy results omitting additive optional fields.
    const legacyPairingCode = assertWireRoundTripAndUnknownFieldTolerance(RemoteAccessResult, {
      kind: "pairing-code",
      code: "ABCD-EFGH",
      inviteId: FIXED_UUID_1,
      expiresAt: FIXED_EXPIRES_ISO,
      rootFingerprint: FIXED_SHA256_HEX,
    });
    expect(legacyPairingCode.kind === "pairing-code" && legacyPairingCode.accountAuthority).toBe(
      undefined,
    );

    const legacyHostState = assertWireRoundTripAndUnknownFieldTolerance(
      WsHostsRemoteAccessRpc.successSchema,
      {
        kind: "host-state",
        invitations: [
          {
            inviteId: FIXED_UUID_1,
            expiresAt: FIXED_EXPIRES_ISO,
            pendingDevice: null,
            approved: false,
            revoked: false,
          },
        ],
        devices: [
          {
            deviceJkt: "jkt-ios-1",
            publicKey: FIXED_ES256_JWK,
            label: "iPhone 17 Pro",
            generation: 1,
            approvedAt: FIXED_ISO,
            revokedAt: null,
          },
        ],
        rootExpiresAt: null,
        rootNeedsRepair: false,
      },
    );
    expect(legacyHostState.kind === "host-state" && legacyHostState.allowConnections).toBe(
      undefined,
    );

    // Current full results with all additive fields populated.
    const fullResults: ReadonlyArray<Record<string, unknown>> = [
      {
        kind: "pairing-code",
        code: "WXYZ-2345",
        inviteId: FIXED_UUID_1,
        expiresAt: FIXED_EXPIRES_ISO,
        rootFingerprint: FIXED_SHA256_HEX,
        accountAuthority: "https://api.qooqi.si",
      },
      {
        kind: "pairing-preview",
        inviteId: FIXED_UUID_1,
        environmentId: "env-host-1",
        label: "Mac Studio",
        rootFingerprint: FIXED_SHA256_HEX,
        expiresAt: FIXED_EXPIRES_ISO,
        deviceJkt: "jkt-ios-1",
      },
      {
        kind: "host-state",
        invitations: [],
        devices: [
          {
            deviceJkt: "jkt-ios-1",
            publicKey: FIXED_ES256_JWK,
            label: "iPhone 17 Pro",
            generation: 2,
            approvedAt: FIXED_ISO,
            revokedAt: null,
            enrolledVia: "qr",
            lastConnectedAt: FIXED_ISO,
          },
        ],
        rootFingerprint: FIXED_SHA256_HEX,
        rootExpiresAt: FIXED_EXPIRES_ISO,
        rootNeedsRepair: false,
        allowConnections: true,
      },
      {
        kind: "paired",
        environmentId: "env-host-1",
        hostId: FIXED_UUID_1,
      },
      {
        kind: "ssh-probe",
        system: "Linux",
        arch: "x86_64",
        osName: "Ubuntu 24.04",
        libc: "glibc 2.39",
        installed: true,
      },
      {
        kind: "ssh-host-versions",
        desktopVersion: "1.4.0",
        hosts: [
          {
            hostId: FIXED_UUID_1,
            running: "1.4.0",
            updateReady: false,
            updating: false,
          },
        ],
      },
      {
        kind: "ssh-runtime-progress",
        phase: "copy",
        doneBytes: 1024,
        totalBytes: 4096,
      },
    ];
    for (const result of fullResults) {
      assertWireRoundTripAndUnknownFieldTolerance(WsHostsRemoteAccessRpc.successSchema, result);
    }
  });

  it("locks host connections, sessions, enrollment, auth claims, and E2E host secrets fixtures", () => {
    expect(HOST_SESSION_CLOSE_PROTOCOL_ERROR).toBe(4500);
    expect(HOST_SESSION_CLOSE_AUTH_FAILED).toBe(4501);
    expect(HOST_SESSION_CLOSE_REVOKED).toBe(4503);

    expect(HOST_LINK_JWT_TYP).toBe("qooqi-host-link+jwt");
    expect(HOST_PROOF_JWT_TYP).toBe("qooqi-host-proof+jwt");
    expect(DEVICE_REGISTER_JWT_TYP).toBe("qooqi-device-register+jwt");
    expect(GRANT_JWT_TYP).toBe("qooqi-grant+jwt");
    expect(MINT_REQUEST_JWT_TYP).toBe("qooqi-mint-request+jwt");
    expect(SESSION_CREDENTIAL_JWT_TYP).toBe("qooqi-session-credential+jwt");
    expect(DPOP_JWT_TYP).toBe("dpop+jwt");
    expect(HOST_CONNECT_SCOPE).toBe("host:connect");
    expect(QOOQI_RELAY_AUDIENCE).toBe("qooqi-relay");
    expect(QOOQI_SESSION_AUDIENCE).toBe("qooqi-session");
    expect(QOOQI_DEVICE_ISSUER).toBe("qooqi-device");
    expect(DEVICE_USER_CODE_ALPHABET).toBe("ABCDEFGHJKLMNPQRSTUVWXYZ23456789");

    assertWireRoundTripAndUnknownFieldTolerance(WsHostsConnectRpc.payloadSchema, {
      hostId: FIXED_UUID_1,
    });
    assertWireRoundTripAndUnknownFieldTolerance(HostsConnectInput, { hostId: FIXED_UUID_1 });
    assertWireRoundTripAndUnknownFieldTolerance(HostsDisconnectInput, { hostId: FIXED_UUID_1 });
    assertWireRoundTripAndUnknownFieldTolerance(HostsUpdateInput, {
      hostId: FIXED_UUID_1,
      discoverable: true,
      name: "Workstation",
    });
    assertWireRoundTripAndUnknownFieldTolerance(HostsRevokeDeviceInput, {
      deviceId: FIXED_UUID_2,
    });

    // Legacy ListHostConnectionsResponse omitting pairedHosts/desiredHosts & optional connection fields.
    assertWireRoundTripAndUnknownFieldTolerance(ListHostConnectionsResponse, {
      connections: [
        {
          hostId: FIXED_UUID_1,
          hostName: "Mac Studio",
          transport: "cloudflare",
          startedAt: FIXED_ISO,
          credentialExpiresAt: FIXED_EXPIRES_ISO,
          wsPath: "/remote/host-1/ws",
        },
      ],
    });

    // Current full ListHostConnectionsResponse.
    assertWireRoundTripAndUnknownFieldTolerance(WsHostsListConnectionsRpc.successSchema, {
      pairedHosts: [{ hostId: FIXED_UUID_1, environmentId: "env-host-1" }],
      desiredHosts: [
        {
          hostId: FIXED_UUID_1,
          environmentId: "env-host-1",
          label: "Mac Studio",
          state: "reconnecting",
          nextRetryAt: FIXED_EXPIRES_ISO,
        },
      ],
      connections: [
        {
          executionScope: {
            environmentId: "env-host-1",
            accountAuthority: "https://api.qooqi.si",
            userId: "user-1",
            organizationId: "org-1",
            channel: "stable",
          },
          state: "connected",
          environmentId: "env-host-1",
          hostId: FIXED_UUID_1,
          hostName: "Mac Studio",
          transport: "tailscale",
          startedAt: FIXED_ISO,
          credentialExpiresAt: FIXED_EXPIRES_ISO,
          wsPath: "/remote/host-1/ws",
        },
      ],
    });

    assertWireRoundTripAndUnknownFieldTolerance(HostConnection, {
      hostId: FIXED_UUID_1,
      hostName: "Mac Studio",
      transport: "lan",
      startedAt: FIXED_ISO,
      credentialExpiresAt: FIXED_EXPIRES_ISO,
      wsPath: "/remote/lan/ws",
    });

    assertWireRoundTripAndUnknownFieldTolerance(RemoteConnectionUnavailable, {
      code: "REMOTE_CONNECTION_REQUIRES_ATTENTION",
      state: "revoked",
    });

    assertWireRoundTripAndUnknownFieldTolerance(WsHostsListSessionsRpc.successSchema, {
      sessions: [
        {
          id: "sess-1",
          userId: "user-1",
          deviceJkt: "jkt-ios-1",
          transport: "cloudflare",
          startedAt: FIXED_ISO,
        },
      ],
    });
    assertWireRoundTripAndUnknownFieldTolerance(ListHostSessionsResponse, { sessions: [] });
    assertWireRoundTripAndUnknownFieldTolerance(EndHostSessionInput, { sessionId: "sess-1" });

    const accountHostFixture = {
      id: FIXED_UUID_1,
      environmentId: "env-host-1",
      name: "Mac Studio",
      platform: "darwin",
      kind: "local",
      endpoints: [{ url: "https://host-1.qooqi.test", transport: "cloudflare" }],
      ownerUserId: "user-1",
      discoverable: true,
      linked: true,
      keyGeneration: 1,
      createdAt: FIXED_ISO,
      lastSeenAt: FIXED_ISO,
    };
    assertWireRoundTripAndUnknownFieldTolerance(AccountHost, accountHostFixture);
    assertWireRoundTripAndUnknownFieldTolerance(ListHostsResponse, {
      hosts: [{ ...accountHostFixture, appVersion: "1.4.0", mine: true }],
    });
    assertWireRoundTripAndUnknownFieldTolerance(WsHostsEnrollmentRpc.successSchema, {
      host: accountHostFixture,
      organizationMemberCount: 3,
      discoverabilityAcknowledged: true,
    });
    assertWireRoundTripAndUnknownFieldTolerance(HostsEnrollmentResult, {
      host: null,
      organizationMemberCount: null,
      discoverabilityAcknowledged: false,
    });

    // Legacy AccountProfile omitting all additive optional fields.
    assertWireRoundTripAndUnknownFieldTolerance(AccountProfile, {
      handle: "ben-dev",
      displayName: "Ben",
      avatarColor: "#2563EB",
    });

    // Legacy HostAuthorizationSnapshot omitting remoteBillingEnforced & pendingRevocationDeviceJkts.
    assertWireRoundTripAndUnknownFieldTolerance(HostAuthorizationSnapshot, {
      discoverable: true,
      ownerUserId: "user-1",
      orgId: "org-1",
      ownerInOrg: true,
      revokedDeviceJkts: ["jkt-old-1"],
    });
    assertWireRoundTripAndUnknownFieldTolerance(HostAuthorizationSnapshot, {
      discoverable: true,
      ownerUserId: "user-1",
      orgId: "org-1",
      ownerInOrg: true,
      remoteBillingEnforced: true,
      revokedDeviceJkts: ["jkt-old-1"],
      pendingRevocationDeviceJkts: ["jkt-pending-2"],
    });
    assertWireRoundTripAndUnknownFieldTolerance(RevocationEvent, {
      id: 42,
      hostId: FIXED_UUID_1,
      kind: "device_revoked",
      subject: "jkt-ios-1",
      createdAt: FIXED_ISO,
    });

    // JWT claims & DPoP proofs.
    assertWireRoundTripAndUnknownFieldTolerance(HostLinkClaims, {
      iss: "qooqi-host",
      sub: "user-1",
      aud: "https://api.qooqi.si",
      iat: 1_764_590_400,
      exp: 1_764_590_700,
      jti: FIXED_UUID_1,
      challengeId: FIXED_UUID_2,
      nonce: "nonceBase64Url_123",
      publicKeyJwk: FIXED_ED25519_JWK,
      name: "Mac Studio",
      platform: "darwin",
    });
    assertWireRoundTripAndUnknownFieldTolerance(HostProofClaims, {
      iss: "qooqi-host",
      sub: FIXED_UUID_1,
      aud: "https://api.qooqi.si",
      iat: 1_764_590_400,
      exp: 1_764_590_460,
      jti: FIXED_UUID_2,
      keyGeneration: 1,
    });
    assertWireRoundTripAndUnknownFieldTolerance(GrantClaims, {
      iss: "https://api.qooqi.si",
      sub: "user-1",
      aud: QOOQI_RELAY_AUDIENCE,
      iat: 1_764_590_400,
      exp: 1_764_590_460,
      jti: FIXED_UUID_1,
      hostId: FIXED_UUID_2,
      environmentId: "env-host-1",
      cnf: { jkt: "jkt-ios-1" },
      scope: [HOST_CONNECT_SCOPE],
    });
    assertWireRoundTripAndUnknownFieldTolerance(SessionCredentialClaims, {
      iss: FIXED_UUID_1,
      sub: "user-1",
      aud: QOOQI_SESSION_AUDIENCE,
      iat: 1_764_590_400,
      exp: 1_764_594_000,
      jti: FIXED_UUID_2,
      trustGeneration: 2,
      cnf: { jkt: "jkt-ios-1" },
      keyGeneration: 1,
      scope: [HOST_CONNECT_SCOPE],
    });
    assertWireRoundTripAndUnknownFieldTolerance(DpopProofClaims, {
      htu: "https://host-1.qooqi.test/mint",
      htm: "POST",
      jti: FIXED_UUID_1,
      iat: 1_764_590_400,
    });
    assertWireRoundTripAndUnknownFieldTolerance(DpopProofWithCredentialClaims, {
      htu: "https://host-1.qooqi.test/ws",
      htm: "GET",
      jti: FIXED_UUID_2,
      iat: 1_764_590_400,
      ath: "accessTokenHashBase64Url",
    });
    assertWireRoundTripAndUnknownFieldTolerance(GrantRequest, { deviceJkt: "jkt-ios-1" });
    assertWireRoundTripAndUnknownFieldTolerance(GrantResponse, { grant: FIXED_SYNTHETIC_JWT });
    assertWireRoundTripAndUnknownFieldTolerance(RemoteTunnelRequest, { originPort: 3773 });
    assertWireRoundTripAndUnknownFieldTolerance(RemoteTunnelResponse, {
      tunnelId: FIXED_UUID_1,
      hostname: "t-1.remote.qooqi.test",
      connectorToken: FIXED_SYNTHETIC_JWT,
    });

    // E2E-encrypted Host Secrets & Sync Key pairing fixtures.
    const envelopeFixture = {
      ciphertext: FIXED_CIPHERTEXT,
      iv: FIXED_NONCE_16,
      version: 1,
    };
    assertWireRoundTripAndUnknownFieldTolerance(HostSecretEnvelope, envelopeFixture);
    assertWireRoundTripAndUnknownFieldTolerance(PutHostSecretRequest, {
      expectedVersion: 0,
      envelope: envelopeFixture,
    });
    assertWireRoundTripAndUnknownFieldTolerance(GetHostSecretResponse, { secret: null });
    assertWireRoundTripAndUnknownFieldTolerance(GetHostSecretResponse, {
      secret: { ...envelopeFixture, updatedAt: FIXED_ISO },
    });
    assertWireRoundTripAndUnknownFieldTolerance(HostSecretConflictBody, {
      error: "host_secret_version_conflict",
      message: "Host secret was modified by another device.",
      currentVersion: 2,
    });

    const syncKeyWrapFixture = {
      ephemeralPublicJwk: FIXED_ES256_JWK,
      recipientPublicJwk: FIXED_ES256_JWK,
      wrapped: "wrappedSyncKeyPayloadBase64Url_1234567890",
    };
    assertWireRoundTripAndUnknownFieldTolerance(SyncKeyWrap, syncKeyWrapFixture);
    assertWireRoundTripAndUnknownFieldTolerance(PutSyncKeyWrapRequest, {
      recipientDeviceId: FIXED_UUID_3,
      wrap: syncKeyWrapFixture,
    });
    assertWireRoundTripAndUnknownFieldTolerance(GetSyncKeyWrapResponse, {
      wrap: syncKeyWrapFixture,
      createdAt: FIXED_ISO,
    });
  });

  it("locks RemoteThreadHandoff, RemoteAgentGateway, RemoteResource, and WS push/envelope fixtures", () => {
    // Legacy RemoteThreadHandoffInput omitting optional mode, model, and controllerScope.
    assertWireRoundTripAndUnknownFieldTolerance(RemoteThreadHandoffInput, {
      operationId: FIXED_UUID_1,
      source: { environmentId: "env-a", threadId: "thread-src-1" },
      destination: { environmentId: "env-b", projectId: "proj-dst-1" },
    });

    const handoffIntent = {
      operationId: FIXED_UUID_1,
      mode: "workspace",
      source: { environmentId: "env-a", threadId: "thread-src-1" },
      destination: {
        environmentId: "env-b",
        projectId: "proj-dst-1",
        model: { provider: "codex", model: "gpt-5.4" },
      },
    };
    assertWireRoundTripAndUnknownFieldTolerance(RemoteThreadHandoffInput, {
      ...handoffIntent,
      controllerScope: {
        accountAuthority: "https://api.qooqi.si",
        userId: "user-1",
        organizationId: "org-1",
        sourceHostId: FIXED_UUID_2,
        destinationHostId: FIXED_UUID_3,
      },
    });
    assertWireRoundTripAndUnknownFieldTolerance(RemoteThreadHandoffResult, {
      operationId: FIXED_UUID_1,
      environmentId: "env-b",
      projectId: "proj-dst-1",
      threadId: "thread-dst-1",
    });

    // Receipt-only handoff receive (transcript omitted) and full transcript receive.
    assertWireRoundTripAndUnknownFieldTolerance(RemoteThreadHandoffReceiveInput, {
      handoff: handoffIntent,
    });
    const transcriptFixture = {
      source: { environmentId: "env-a", threadId: "thread-src-1" },
      title: "Handoff Thread",
      sourceProvider: "codex",
      messages: [
        {
          messageId: "msg-1",
          role: "user",
          text: "Continue from mobile.",
          createdAt: FIXED_ISO,
          updatedAt: FIXED_ISO,
        },
      ],
    };
    assertWireRoundTripAndUnknownFieldTolerance(RemoteThreadHandoffReceiveInput, {
      handoff: handoffIntent,
      transcript: transcriptFixture,
    });
    assertWireRoundTripAndUnknownFieldTolerance(RemoteThreadHandoffWorkspaceInput, {
      handoff: handoffIntent,
      request: {
        kind: "destination-start",
        snapshot: {
          artifact: {
            baseCommit: FIXED_GIT_OID,
            headCommit: FIXED_GIT_OID,
            indexCommit: FIXED_GIT_OID,
            worktreeCommit: FIXED_GIT_OID,
            bytes: 2048,
            sha256: FIXED_SHA256_HEX,
          },
          transcript: transcriptFixture,
          relativeDirectory: "apps/server",
          destinationHead: FIXED_GIT_OID,
        },
      },
    });
    assertWireRoundTripAndUnknownFieldTolerance(RemoteThreadHandoffWorkspaceResult, {
      kind: "base",
      baseCommit: FIXED_GIT_OID,
      baseCandidates: [FIXED_GIT_OID],
    });

    // Remote Agent Gateway RPC fixtures.
    assertWireRoundTripAndUnknownFieldTolerance(WsAgentGatewayCallRpc.payloadSchema, {
      environmentId: "env-host-1",
      caller: {
        environmentId: "env-caller-1",
        threadId: "thread-1",
        turnId: "turn-1",
        provider: "claudeAgent",
        runtimeMode: "full-access",
        envMode: "worktree",
        capabilities: ["thread:read", "diagnostics:read"],
      },
      tool: "threads.summary",
      arguments: { limit: 10 },
    });
    assertWireRoundTripAndUnknownFieldTolerance(RemoteAgentCall, {
      environmentId: "env-host-1",
      caller: {
        environmentId: "env-caller-1",
        threadId: "thread-1",
        turnId: null,
        provider: "codex",
        runtimeMode: "approval-required",
        envMode: "local",
        capabilities: ["thread:read"],
      },
      tool: "threads.list",
      arguments: {},
    });
    assertWireRoundTripAndUnknownFieldTolerance(WsAgentGatewayCallRpc.successSchema, {
      content: [{ type: "text", text: "ok" }],
      isError: false,
      structuredContent: { count: 1 },
    });
    assertWireRoundTripAndUnknownFieldTolerance(RemoteAgentResult, {
      content: [{ type: "text", text: "minimal" }],
    });

    // Remote resources including iOS thread-id format (`ios:<uuid>:thread`) & optional thumbnail variant.
    const resourceFixtures: ReadonlyArray<Record<string, unknown>> = [
      {
        environmentId: "env-host-1",
        resource: { kind: "attachment", attachmentId: "att_123" },
      },
      {
        environmentId: "env-host-1",
        resource: { kind: "attachment", attachmentId: "att_123", variant: "thumbnail" },
      },
      {
        environmentId: "env-host-1",
        resource: {
          kind: "attachment-upload",
          threadId: `ios:${FIXED_UUID_1}:thread`,
          type: "image",
          name: "screenshot.png",
          mimeType: "image/png",
        },
      },
      {
        environmentId: "env-host-1",
        resource: {
          kind: "workspace-preview",
          path: "README.md",
          download: false,
        },
      },
      {
        environmentId: "env-host-1",
        resource: {
          kind: "voice-upload",
          provider: "whisper",
          cwd: "/workspace/app",
          threadId: `ios:${FIXED_UUID_1}:thread`,
          mimeType: "audio/wav",
          sampleRateHz: 16_000,
          durationMs: 4_250,
        },
      },
    ];
    for (const fixture of resourceFixtures) {
      assertWireRoundTripAndUnknownFieldTolerance(RemoteResourceReference, fixture);
    }

    // Core WebSocketRequest / WsResponse wire envelopes & backward-compat shell snapshot defaults.
    assertWireRoundTripAndUnknownFieldTolerance(WebSocketRequest, {
      id: "req-remote-1",
      body: {
        _tag: WS_METHODS.hostsConnect,
        hostId: FIXED_UUID_1,
      },
    });
    assertWireRoundTripAndUnknownFieldTolerance(WsResponse, {
      type: "push",
      sequence: 1,
      channel: WS_CHANNELS.serverWelcome,
      data: {
        cwd: "/workspace/qooqi",
        projectName: "qooqi",
      },
    });

    // Backward-compat: older host shell snapshot omits project.kind, isPinned, additionalFolders.
    const shellSnapshot = assertWireRoundTripAndUnknownFieldTolerance(
      WsOrchestrationSubscribeShellRpc.successSchema.success,
      {
        kind: "snapshot",
        snapshot: {
          snapshotSequence: 12,
          spaces: [],
          projects: [
            {
              id: "proj-1",
              title: "Mobile App",
              workspaceRoot: "/workspace/mobile",
              defaultModelSelection: null,
              scripts: [],
              createdAt: FIXED_ISO,
              updatedAt: FIXED_ISO,
            },
          ],
          threads: [],
          updatedAt: FIXED_ISO,
        },
      },
      { expectExactWireMatch: false },
    );
    expect(shellSnapshot.kind).toBe("snapshot");
    if (shellSnapshot.kind === "snapshot") {
      expect(shellSnapshot.snapshot.projects[0]?.kind).toBe("project");
      expect(shellSnapshot.snapshot.projects[0]?.isPinned).toBe(false);
      expect(shellSnapshot.snapshot.projects[0]?.additionalFolders).toEqual([]);
    }
  });
});

describe("frozen iOS & mobile payload wire compatibility", () => {
  it("locks CompletionPreview constants and iOS LiveActivity / TurnNotification payloads", () => {
    expect(COMPLETION_PREVIEW_PROOF_TYPE).toBe("qooqi-notification-preview+jwt");
    expect(COMPLETION_PREVIEW_DOMAIN).toBe("qooqi-notification-preview/v1");

    const sourceFixture = {
      hostId: FIXED_UUID_1,
      threadId: `ios:${FIXED_UUID_2}:thread`,
      turnId: "turn-ios-1",
      displayId: "host-1:thread-42",
    };

    // RegisterLiveActivity (sandbox + production).
    assertWireRoundTripAndUnknownFieldTolerance(RegisterLiveActivity, {
      activityId: FIXED_UUID_3,
      deviceJkt: "jkt-ios-se-1",
      revision: 1,
      token: FIXED_APNS_HEX_TOKEN,
      environment: "production",
      sources: [sourceFixture],
    });
    assertWireRoundTripAndUnknownFieldTolerance(RegisterLiveActivity, {
      activityId: FIXED_UUID_3,
      deviceJkt: "jkt-ios-se-1",
      revision: 0,
      token: FIXED_APNS_HEX_TOKEN,
      environment: "sandbox",
      sources: [sourceFixture],
    });

    // Legacy LiveActivityHostSnapshot omitting previews, startedAt, usageLimitResetAt, effectiveTurnId.
    const legacySnapshot = assertWireRoundTripAndUnknownFieldTolerance(LiveActivityHostSnapshot, {
      sequence: 7,
      turns: [
        { threadId: "t-1", turnId: "turn-1", state: "running" },
        { threadId: "t-2", turnId: "turn-2", state: "needsApproval" },
        { threadId: "t-3", turnId: "turn-3", state: "needsInput" },
        { threadId: "t-4", turnId: "turn-4", state: "ready" },
        { threadId: "t-5", turnId: "turn-5", state: "failed" },
        { threadId: "t-6", turnId: "turn-6", state: "stopped" },
        { threadId: "t-7", turnId: "turn-7", state: "usageLimit" },
        { threadId: "t-8", turnId: "turn-8", state: "resuming" },
      ],
    });
    expect(legacySnapshot.previews).toBeUndefined();

    // Full LiveActivityHostSnapshot with encrypted CompletionPreviewHostReport.
    const previewEnvelopeFixture = {
      v: 1,
      ephemeralKey: FIXED_X963_P256_KEY,
      nonce: FIXED_NONCE_16,
      ciphertext: FIXED_CIPHERTEXT,
    };
    assertWireRoundTripAndUnknownFieldTolerance(CompletionPreviewEnvelope, previewEnvelopeFixture);

    const previewReportFixture = {
      notificationId: FIXED_UUID_2,
      deviceJkt: "jkt-ios-se-1",
      threadId: `ios:${FIXED_UUID_2}:thread`,
      turnId: "turn-ios-1",
      displayId: "host-1:thread-42",
      effectiveTurnId: "turn-ios-1-recovered",
      recipientKey: FIXED_X963_P256_KEY,
      preview: previewEnvelopeFixture,
    };
    assertWireRoundTripAndUnknownFieldTolerance(CompletionPreviewHostReport, previewReportFixture);

    assertWireRoundTripAndUnknownFieldTolerance(LiveActivityHostSnapshot, {
      sequence: 8,
      turns: [
        {
          threadId: `ios:${FIXED_UUID_2}:thread`,
          turnId: "turn-ios-1",
          state: "usageLimit",
          startedAt: 1_764_590_400_000,
          usageLimitResetAt: 1_764_594_000_000,
          effectiveTurnId: "turn-ios-1-recovered",
        },
      ],
      previews: [previewReportFixture],
    });

    // Legacy RegisterTurnNotification without encrypted preview recipient.
    const legacyNotif = assertWireRoundTripAndUnknownFieldTolerance(RegisterTurnNotification, {
      notificationId: FIXED_UUID_2,
      deviceJkt: "jkt-ios-se-1",
      revision: 1,
      token: FIXED_APNS_HEX_TOKEN,
      environment: "production",
      source: sourceFixture,
    });
    expect(legacyNotif.preview).toBeUndefined();

    // Current RegisterTurnNotification with CompletionPreviewRecipient.
    const recipientFixture = {
      key: FIXED_X963_P256_KEY,
      proof: FIXED_SYNTHETIC_JWT,
    };
    assertWireRoundTripAndUnknownFieldTolerance(RegisterTurnNotification, {
      notificationId: FIXED_UUID_2,
      deviceJkt: "jkt-ios-se-1",
      revision: 2,
      token: FIXED_APNS_HEX_TOKEN,
      environment: "sandbox",
      source: sourceFixture,
      preview: recipientFixture,
    });
    assertWireRoundTripAndUnknownFieldTolerance(CompletionPreviewWatch, {
      notificationId: FIXED_UUID_2,
      deviceJkt: "jkt-ios-se-1",
      threadId: `ios:${FIXED_UUID_2}:thread`,
      turnId: "turn-ios-1",
      displayId: "host-1:thread-42",
      preview: recipientFixture,
    });

    // RemoveTurnNotifications both global (no hostId) and host-scoped.
    assertWireRoundTripAndUnknownFieldTolerance(RemoveTurnNotifications, {
      deviceJkt: "jkt-ios-se-1",
    });
    assertWireRoundTripAndUnknownFieldTolerance(RemoveTurnNotifications, {
      deviceJkt: "jkt-ios-se-1",
      hostId: FIXED_UUID_1,
    });
  });

  it("locks iOS Secure Enclave P-256 device registration, AccountDevice, and pairing code fixtures", () => {
    assertWireRoundTripAndUnknownFieldTolerance(DeviceRegisterClaims, {
      iss: QOOQI_DEVICE_ISSUER,
      sub: "user-1",
      aud: "https://api.qooqi.si",
      iat: 1_764_590_400,
      exp: 1_764_590_460,
      jti: FIXED_UUID_1,
      publicKeyJwk: FIXED_ES256_JWK,
      displayName: "Ben's iPhone",
      platform: "ios",
    });
    assertWireRoundTripAndUnknownFieldTolerance(RegisterDeviceRequest, {
      proof: FIXED_SYNTHETIC_JWT,
    });

    // Legacy AccountDevice omitting revocationDeliveries.
    const legacyDevice = assertWireRoundTripAndUnknownFieldTolerance(AccountDevice, {
      id: FIXED_UUID_1,
      publicKeyJwk: FIXED_ES256_JWK,
      jkt: "jkt-ios-se-1",
      displayName: "Ben's iPhone",
      platform: "ios",
      createdAt: FIXED_ISO,
      lastUsedAt: FIXED_ISO,
      revokedAt: null,
    });
    expect(legacyDevice.revocationDeliveries).toBeUndefined();

    // Current AccountDevice with revocationDeliveries.
    assertWireRoundTripAndUnknownFieldTolerance(AccountDevice, {
      revocationDeliveries: [
        { hostId: FIXED_UUID_2, hostName: "Mac Studio", confirmedAt: FIXED_ISO },
        { hostId: FIXED_UUID_3, hostName: "Linux Box", confirmedAt: null },
      ],
      id: FIXED_UUID_1,
      publicKeyJwk: FIXED_ES256_JWK,
      jkt: "jkt-ios-se-1",
      displayName: "Ben's iPhone",
      platform: "ios",
      createdAt: FIXED_ISO,
      lastUsedAt: null,
      revokedAt: FIXED_EXPIRES_ISO,
    });

    assertWireRoundTripAndUnknownFieldTolerance(RemotePairingCodeResult, {
      code: "ABCD-EFGH",
      inviteId: FIXED_UUID_1,
      expiresAt: FIXED_EXPIRES_ISO,
    });
    assertWireRoundTripAndUnknownFieldTolerance(RedeemRemotePairingCode, {
      code: "WXYZ-2345",
      deviceJkt: "jkt-ios-se-1",
      proof: FIXED_SYNTHETIC_JWT,
    });
  });

  it("rejects breaking/malformed wire payloads so contract drift fails closed", () => {
    const failsDecode = (schema: JsonWireSchema, input: unknown) => {
      const codec = Schema.toCodecJson(schema) as Schema.Codec<unknown, unknown, never, never>;
      expect(() => Schema.decodeUnknownSync(codec)(input)).toThrow();
    };

    // Wrong literal version on RemotePairingBundle (v must be 2).
    failsDecode(RemotePairingBundle, {
      v: 1,
      environmentId: "env-1",
      rootFingerprint: FIXED_SHA256_HEX,
      accountAuthority: "https://api.qooqi.si",
      userId: "user-1",
      organizationId: "org-1",
      channel: "stable",
      rootCertificate: "cert",
      hostId: FIXED_UUID_1,
      label: "Mac",
      inviteId: FIXED_UUID_2,
      secret: FIXED_PAIRING_SECRET,
      expiresAt: FIXED_EXPIRES_ISO,
    });

    // Credential-bearing DPoP proof MUST include ath.
    failsDecode(DpopProofWithCredentialClaims, {
      htu: "https://host.qooqi.test/ws",
      htm: "GET",
      jti: FIXED_UUID_1,
      iat: 1_764_590_400,
    });

    // Ambiguous characters (I, O, 0, 1) are rejected in pairing codes.
    failsDecode(RedeemRemotePairingCode, {
      code: "01IO-ABCD",
      deviceJkt: "jkt-ios-1",
      proof: FIXED_SYNTHETIC_JWT,
    });

    // Invalid APNs token (too short / non-hex) and empty sources rejected.
    failsDecode(RegisterLiveActivity, {
      activityId: FIXED_UUID_3,
      deviceJkt: "jkt-ios-1",
      revision: 1,
      token: "not-a-valid-hex-token",
      environment: "production",
      sources: [],
    });

    // Invalid X9.63 P-256 uncompressed key prefix (must begin with 'B' and be 87 chars).
    failsDecode(CompletionPreviewEnvelope, {
      v: 1,
      ephemeralKey: `A${"A".repeat(86)}`,
      nonce: FIXED_NONCE_16,
      ciphertext: FIXED_CIPHERTEXT,
    });

    // Unknown LiveActivity turn state rejected.
    failsDecode(LiveActivityHostSnapshot, {
      sequence: 1,
      turns: [{ threadId: "t-1", turnId: "turn-1", state: "unknown-state" }],
    });
  });
});
