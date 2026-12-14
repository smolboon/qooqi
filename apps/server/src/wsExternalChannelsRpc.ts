// FILE: wsExternalChannelsRpc.ts
// Purpose: Owner-only, beta-gated WebSocket RPC handlers for external channels status
//          and owner pairing lifecycle (zero bot tokens or API keys ever serialized).
// Layer: Server RPC handlers

import {
  ExternalChannelsMintPairingCodeInput,
  ExternalChannelsMintPairingCodeResult,
  ExternalChannelsRevokePairingInput,
  ExternalChannelsRevokePairingResult,
  ExternalChannelsStatusInput,
  ExternalChannelsStatusResult,
  WS_METHODS,
  WsRpcError,
  type ExternalChannelPairedOwner,
  type ExternalChannelStatusSnapshot,
  type OwnerPairingChallenge,
  type OwnerPairingIssuedChallenge,
  type RedactedCredentialSummary,
} from "@qooqi/contracts";
import { EXTERNAL_CHANNELS_BETA_FEATURE, isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { Effect } from "effect";
import * as Rpc from "effect/unstable/rpc/Rpc";
import * as RpcGroup from "effect/unstable/rpc/RpcGroup";

import { SERVER_DESKTOP_FLAVOR } from "./betaFeatureGate";
import { ExternalChannelError } from "./externalChannels/errors";
import type { ExternalChannelServiceShape } from "./externalChannels/Services/ExternalChannelService";
import { redactRegisteredSecrets } from "./secrets/runtimeSecretRedaction";
import { requireWsOwnerSession } from "./wsOwnerAuthorization";

export const WsExternalChannelsStatusRpc = Rpc.make(WS_METHODS.externalChannelsStatus, {
  payload: ExternalChannelsStatusInput,
  success: ExternalChannelsStatusResult,
  error: WsRpcError,
});

export const WsExternalChannelsMintPairingCodeRpc = Rpc.make(
  WS_METHODS.externalChannelsMintPairingCode,
  {
    payload: ExternalChannelsMintPairingCodeInput,
    success: ExternalChannelsMintPairingCodeResult,
    error: WsRpcError,
  },
);

export const WsExternalChannelsRevokePairingRpc = Rpc.make(
  WS_METHODS.externalChannelsRevokePairing,
  {
    payload: ExternalChannelsRevokePairingInput,
    success: ExternalChannelsRevokePairingResult,
    error: WsRpcError,
  },
);

export const WsExternalChannelsRpcGroup = RpcGroup.make(
  WsExternalChannelsStatusRpc,
  WsExternalChannelsMintPairingCodeRpc,
  WsExternalChannelsRevokePairingRpc,
);

export interface ExternalChannelsRpcHandlerDeps {
  readonly externalChannels?: ExternalChannelServiceShape | undefined;
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  readonly isFeatureEnabled?: ((feature: string) => boolean) | undefined;
  readonly toRpcError?: ((cause: unknown, fallbackMessage: string) => WsRpcError) | undefined;
}

const featureDisabledError = () =>
  new WsRpcError({
    message: "External channels are unavailable on this server build.",
    code: "FEATURE_DISABLED",
    retryable: false,
  });

const serviceUnavailableError = () =>
  new WsRpcError({
    message: "External channels service is not available on this server.",
    code: "SERVICE_UNAVAILABLE",
    retryable: false,
  });

function projectCredentialSummary(
  credential: RedactedCredentialSummary,
): RedactedCredentialSummary {
  return {
    keyId: credential.keyId,
    ...(credential.label !== undefined ? { label: credential.label } : {}),
    fingerprint: credential.fingerprint,
    createdAt: credential.createdAt,
    enabled: credential.enabled,
  };
}

function projectChannelStatus(
  channel: ExternalChannelStatusSnapshot,
): ExternalChannelStatusSnapshot {
  return {
    channelId: channel.channelId,
    channelKind: channel.channelKind,
    enabled: channel.enabled,
    state: channel.state,
    configured: channel.configured,
    pairedOwnerCount: channel.pairedOwnerCount,
    credentials: channel.credentials.map(projectCredentialSummary),
    lastPollAt: channel.lastPollAt,
    lastMessageAt: channel.lastMessageAt,
    nextRetryAt: channel.nextRetryAt,
    consecutiveFailures: channel.consecutiveFailures,
    lastError:
      channel.lastError === null ? null : redactRegisteredSecrets(channel.lastError, "[redacted]"),
    activePairingChallenges: channel.activePairingChallenges,
    pendingDeliveries: channel.pendingDeliveries,
  };
}

function projectPairedOwner(owner: ExternalChannelPairedOwner): ExternalChannelPairedOwner {
  return {
    channelId: owner.channelId,
    channelKind: owner.channelKind,
    senderId: owner.senderId,
    conversationId: owner.conversationId,
    pairedAt: owner.pairedAt,
    ...(owner.challengeId !== undefined ? { challengeId: owner.challengeId } : {}),
    ...(owner.label !== undefined ? { label: owner.label } : {}),
  };
}

function projectPairingChallenge(challenge: OwnerPairingChallenge): OwnerPairingChallenge {
  return {
    challengeId: challenge.challengeId,
    channelId: challenge.channelId,
    channelKind: challenge.channelKind,
    status: challenge.status,
    createdAt: challenge.createdAt,
    expiresAt: challenge.expiresAt,
    redeemedAt: challenge.redeemedAt,
    redeemedBySenderId: challenge.redeemedBySenderId,
    redeemedConversationId: challenge.redeemedConversationId,
  };
}

function projectIssuedChallenge(issued: OwnerPairingIssuedChallenge): OwnerPairingIssuedChallenge {
  return {
    ...projectPairingChallenge(issued),
    code: issued.code,
  };
}

function mapExternalChannelError(
  cause: unknown,
  fallbackMessage: string,
  toRpcError?: (cause: unknown, fallbackMessage: string) => WsRpcError,
): WsRpcError {
  if (cause instanceof WsRpcError) {
    return cause;
  }
  if (cause instanceof ExternalChannelError) {
    return new WsRpcError({
      message: redactRegisteredSecrets(cause.message, "[redacted]"),
      code: cause.code,
      retryable: cause.code === "RATE_LIMITED" || cause.code === "TRANSPORT_ERROR",
      ...(cause.retryAfterMs !== undefined ? { retryAfterMs: cause.retryAfterMs } : {}),
    });
  }
  if (toRpcError) {
    const mapped = toRpcError(cause, fallbackMessage);
    return new WsRpcError({
      message: redactRegisteredSecrets(mapped.message, "[redacted]"),
      ...(mapped.code !== undefined ? { code: mapped.code } : {}),
      ...(mapped.retryable !== undefined ? { retryable: mapped.retryable } : {}),
      ...(mapped.retryAfterMs !== undefined ? { retryAfterMs: mapped.retryAfterMs } : {}),
    });
  }
  return new WsRpcError({
    message: redactRegisteredSecrets(
      cause instanceof Error && cause.message.length > 0 ? cause.message : fallbackMessage,
      "[redacted]",
    ),
  });
}

export function makeExternalChannelsRpcHandlers({
  externalChannels,
  desktopFlavor,
  isFeatureEnabled,
  toRpcError,
}: ExternalChannelsRpcHandlerDeps = {}) {
  const effectiveFlavor = desktopFlavor ?? SERVER_DESKTOP_FLAVOR;
  const featureAllowed = () => {
    const gateAllowed =
      isFeatureEnabled !== undefined
        ? isFeatureEnabled(EXTERNAL_CHANNELS_BETA_FEATURE)
        : isBetaFeatureEnabled(EXTERNAL_CHANNELS_BETA_FEATURE, effectiveFlavor);
    if (!gateAllowed) {
      return false;
    }
    if (externalChannels !== undefined && !externalChannels.enabled) {
      return false;
    }
    return true;
  };

  /** Enforces owner role, authoritative beta gate (zero I/O on Stable), and service presence. */
  const runOwnerGated = <A>(
    make: (service: ExternalChannelServiceShape) => Effect.Effect<A, ExternalChannelError>,
    fallbackMessage: string,
  ) =>
    requireWsOwnerSession.pipe(
      Effect.andThen(
        Effect.suspend((): Effect.Effect<A, ExternalChannelError | WsRpcError> => {
          if (!featureAllowed()) {
            return Effect.fail(featureDisabledError());
          }
          if (!externalChannels) {
            return Effect.fail(serviceUnavailableError());
          }
          return make(externalChannels);
        }),
      ),
      Effect.mapError((cause) => mapExternalChannelError(cause, fallbackMessage, toRpcError)),
    );

  return {
    [WS_METHODS.externalChannelsStatus]: (input: ExternalChannelsStatusInput) =>
      runOwnerGated(
        (service) =>
          Effect.gen(function* () {
            const [overview, pairedOwners, challenges] = yield* Effect.all([
              service.getStatusSnapshot(),
              service.listPairedOwners(input.channelId),
              service.listOwnerPairingChallenges(input.channelId),
            ]);
            const filteredChannels =
              input.channelId !== undefined
                ? overview.channels.filter((channel) => channel.channelId === input.channelId)
                : overview.channels;
            return {
              featureEnabled: overview.featureEnabled,
              channels: filteredChannels.map(projectChannelStatus),
              pairedOwners: pairedOwners.map(projectPairedOwner),
              pairingChallenges: challenges.map(projectPairingChallenge),
              capturedAt: overview.capturedAt,
            } satisfies ExternalChannelsStatusResult;
          }),
        "Failed to read external channels status.",
      ),

    [WS_METHODS.externalChannelsMintPairingCode]: (input: ExternalChannelsMintPairingCodeInput) =>
      runOwnerGated(
        (service) =>
          service
            .issueOwnerPairingChallenge({
              channelId: input.channelId,
              channelKind: input.channelKind,
              ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
            })
            .pipe(Effect.map(projectIssuedChallenge)),
        "Failed to mint external channel pairing code.",
      ),

    [WS_METHODS.externalChannelsRevokePairing]: (input: ExternalChannelsRevokePairingInput) =>
      runOwnerGated(
        (service) =>
          service.unpairOwner(input.channelId, input.senderId).pipe(
            Effect.map(
              (revoked): ExternalChannelsRevokePairingResult => ({
                channelId: input.channelId,
                senderId: input.senderId,
                revoked,
              }),
            ),
          ),
        "Failed to revoke external channel pairing.",
      ),
  };
}
