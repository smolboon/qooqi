// FILE: externalChannels.ts
// Purpose: Cross-process schemas for zero-relay external channels (Telegram BotFather long-poll
//          and Official WhatsApp Agent Platform long-poll), trust tiers, routing targets,
//          owner pairing challenges, delivery settlement, and redacted channel status snapshots.
// Layer: Contracts (schemas only, no runtime orchestration)

import { Schema } from "effect";

import {
  boundedTrimmedNonEmptyString,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
} from "./baseSchemas";

export const EXTERNAL_CHANNELS_DIR_NAME = "external-channels";
export const EXTERNAL_CHANNEL_ID_MAX_LENGTH = 64;
export const EXTERNAL_MESSAGE_ID_MAX_LENGTH = 256;
export const EXTERNAL_CHANNEL_MAX_TEXT_LENGTH = 32_000;
export const EXTERNAL_CHANNEL_MAX_COALESCED_MESSAGES = 100;
export const EXTERNAL_CHANNEL_LAST_ERROR_MAX_LENGTH = 400;
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4_096;
export const WHATSAPP_AGENT_MAX_MESSAGE_LENGTH = 4_096;
export const WHATSAPP_AGENT_MAX_API_KEYS = 5;
export const OWNER_PAIRING_CODE_LENGTH = 6;
export const OWNER_PAIRING_DEFAULT_TTL_MS = 10 * 60_000;

export const ExternalChannelId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
).pipe(Schema.brand("ExternalChannelId"));
export type ExternalChannelId = typeof ExternalChannelId.Type;

export const ExternalMessageId = boundedTrimmedNonEmptyString(EXTERNAL_MESSAGE_ID_MAX_LENGTH);
export type ExternalMessageId = typeof ExternalMessageId.Type;

export const ExternalSenderId = boundedTrimmedNonEmptyString(256);
export type ExternalSenderId = typeof ExternalSenderId.Type;

export const ExternalConversationId = boundedTrimmedNonEmptyString(256);
export type ExternalConversationId = typeof ExternalConversationId.Type;

export const OwnerPairingChallengeId = boundedTrimmedNonEmptyString(128);
export type OwnerPairingChallengeId = typeof OwnerPairingChallengeId.Type;

/**
 * Six-character unambiguous uppercase pairing code (omits 0, O, 1, I) issued by
 * the local owner host and redeemed once from the external channel.
 */
export const OwnerPairingCode = Schema.String.check(Schema.isPattern(/^[A-HJ-NP-Z2-9]{6}$/));
export type OwnerPairingCode = typeof OwnerPairingCode.Type;

export const ExternalChannelKind = Schema.Literals(["telegram", "whatsapp-agent"]);
export type ExternalChannelKind = typeof ExternalChannelKind.Type;

export const ChannelTrustTier = Schema.Literals(["owner_verified", "external_untrusted"]);
export type ChannelTrustTier = typeof ChannelTrustTier.Type;

export const ExternalChannelConnectionState = Schema.Literals([
  "disabled",
  "idle",
  "polling",
  "backoff",
  "error",
  "stopped",
]);
export type ExternalChannelConnectionState = typeof ExternalChannelConnectionState.Type;

export const ExternalChannelDeliveryDirection = Schema.Literals(["inbound", "outbound"]);
export type ExternalChannelDeliveryDirection = typeof ExternalChannelDeliveryDirection.Type;

export const ExternalChannelDeliveryStatus = Schema.Literals([
  "pending",
  "sent",
  "delivered",
  "failed",
]);
export type ExternalChannelDeliveryStatus = typeof ExternalChannelDeliveryStatus.Type;

export const OwnerPairingChallengeStatus = Schema.Literals([
  "pending",
  "redeemed",
  "expired",
  "revoked",
]);
export type OwnerPairingChallengeStatus = typeof OwnerPairingChallengeStatus.Type;

export const ExternalChannelRouteTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("qoomate"),
    threadId: Schema.optional(ThreadId),
  }),
  Schema.Struct({
    kind: Schema.Literal("mate"),
    mateId: ProjectId,
    threadId: Schema.optional(ThreadId),
    topicId: Schema.optional(PositiveInt),
  }),
  Schema.Struct({
    kind: Schema.Literal("hub"),
    hubId: ProjectId,
    threadId: Schema.optional(ThreadId),
    topicId: Schema.optional(PositiveInt),
  }),
]);
export type ExternalChannelRouteTarget = typeof ExternalChannelRouteTarget.Type;

/**
 * Security metadata propagated transitively with every routed external message.
 * Host tool, exec, and computer-use approvals are permanently disabled over
 * external chat channels (`hostApprovalsAllowed: false`).
 */
export const ExternalChannelRoutedContext = Schema.Struct({
  channelId: ExternalChannelId,
  channelKind: ExternalChannelKind,
  trustTier: ChannelTrustTier,
  senderId: ExternalSenderId,
  conversationId: ExternalConversationId,
  topicId: Schema.optional(PositiveInt),
  hostApprovalsAllowed: Schema.Literal(false),
  untrustedWrapped: Schema.Boolean,
  sourceMessageIds: Schema.Array(ExternalMessageId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(EXTERNAL_CHANNEL_MAX_COALESCED_MESSAGES),
  ),
});
export type ExternalChannelRoutedContext = typeof ExternalChannelRoutedContext.Type;

export const ExternalInboundMessage = Schema.Struct({
  channelId: ExternalChannelId,
  channelKind: ExternalChannelKind,
  externalMessageId: ExternalMessageId,
  conversationId: ExternalConversationId,
  senderId: ExternalSenderId,
  senderDisplayName: Schema.optional(boundedTrimmedNonEmptyString(160)),
  topicId: Schema.optional(PositiveInt),
  text: Schema.String.check(Schema.isMaxLength(EXTERNAL_CHANNEL_MAX_TEXT_LENGTH)),
  receivedAt: IsoDateTime,
  trustTier: ChannelTrustTier,
  routeTarget: ExternalChannelRouteTarget,
  coalescedMessageIds: Schema.optional(
    Schema.Array(ExternalMessageId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(EXTERNAL_CHANNEL_MAX_COALESCED_MESSAGES),
    ),
  ),
});
export type ExternalInboundMessage = typeof ExternalInboundMessage.Type;

export const ExternalOutboundMessage = Schema.Struct({
  outboundId: boundedTrimmedNonEmptyString(128),
  channelId: ExternalChannelId,
  channelKind: ExternalChannelKind,
  conversationId: ExternalConversationId,
  topicId: Schema.optional(PositiveInt),
  replyToExternalMessageId: Schema.optional(ExternalMessageId),
  text: Schema.String.check(Schema.isMaxLength(EXTERNAL_CHANNEL_MAX_TEXT_LENGTH)),
  createdAt: IsoDateTime,
  redacted: Schema.Boolean,
  sourceRouteTarget: Schema.optional(ExternalChannelRouteTarget),
  recapId: Schema.optional(boundedTrimmedNonEmptyString(128)),
});
export type ExternalOutboundMessage = typeof ExternalOutboundMessage.Type;

/**
 * Redacted owner-pairing challenge record safe for status inspection and persistence.
 * Never carries the plaintext pairing code after issuance.
 */
export const OwnerPairingChallenge = Schema.Struct({
  challengeId: OwnerPairingChallengeId,
  channelId: ExternalChannelId,
  channelKind: ExternalChannelKind,
  status: OwnerPairingChallengeStatus,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  redeemedAt: Schema.NullOr(IsoDateTime),
  redeemedBySenderId: Schema.NullOr(ExternalSenderId),
  redeemedConversationId: Schema.NullOr(ExternalConversationId),
});
export type OwnerPairingChallenge = typeof OwnerPairingChallenge.Type;

/** Returned once to the local owner when a new pairing challenge is created. */
export const OwnerPairingIssuedChallenge = Schema.Struct({
  ...OwnerPairingChallenge.fields,
  code: OwnerPairingCode,
});
export type OwnerPairingIssuedChallenge = typeof OwnerPairingIssuedChallenge.Type;

export const ExternalChannelPairedOwner = Schema.Struct({
  channelId: ExternalChannelId,
  channelKind: ExternalChannelKind,
  senderId: ExternalSenderId,
  conversationId: ExternalConversationId,
  pairedAt: IsoDateTime,
  challengeId: Schema.optional(OwnerPairingChallengeId),
  label: Schema.optional(boundedTrimmedNonEmptyString(128)),
});
export type ExternalChannelPairedOwner = typeof ExternalChannelPairedOwner.Type;

export const ExternalChannelDeliveryRecord = Schema.Struct({
  deliveryId: boundedTrimmedNonEmptyString(256),
  direction: ExternalChannelDeliveryDirection,
  channelId: ExternalChannelId,
  externalMessageId: ExternalMessageId,
  conversationId: ExternalConversationId,
  status: ExternalChannelDeliveryStatus,
  attempts: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  settledAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(EXTERNAL_CHANNEL_LAST_ERROR_MAX_LENGTH)),
  ),
});
export type ExternalChannelDeliveryRecord = typeof ExternalChannelDeliveryRecord.Type;

/**
 * Non-reversible credential summary safe for status snapshots.
 * Raw Telegram bot tokens and WhatsApp Agent API keys are never represented here.
 */
export const RedactedCredentialSummary = Schema.Struct({
  keyId: boundedTrimmedNonEmptyString(64),
  label: Schema.optional(boundedTrimmedNonEmptyString(128)),
  fingerprint: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)),
  createdAt: IsoDateTime,
  enabled: Schema.Boolean,
});
export type RedactedCredentialSummary = typeof RedactedCredentialSummary.Type;

export const ExternalChannelStatusSnapshot = Schema.Struct({
  channelId: ExternalChannelId,
  channelKind: ExternalChannelKind,
  enabled: Schema.Boolean,
  state: ExternalChannelConnectionState,
  configured: Schema.Boolean,
  pairedOwnerCount: NonNegativeInt,
  credentials: Schema.Array(RedactedCredentialSummary).check(
    Schema.isMaxLength(WHATSAPP_AGENT_MAX_API_KEYS),
  ),
  lastPollAt: Schema.NullOr(IsoDateTime),
  lastMessageAt: Schema.NullOr(IsoDateTime),
  nextRetryAt: Schema.NullOr(IsoDateTime),
  consecutiveFailures: NonNegativeInt,
  lastError: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(EXTERNAL_CHANNEL_LAST_ERROR_MAX_LENGTH)),
  ),
  activePairingChallenges: NonNegativeInt,
  pendingDeliveries: NonNegativeInt,
});
export type ExternalChannelStatusSnapshot = typeof ExternalChannelStatusSnapshot.Type;

export const ExternalChannelsOverviewSnapshot = Schema.Struct({
  featureEnabled: Schema.Boolean,
  channels: Schema.Array(ExternalChannelStatusSnapshot),
  capturedAt: IsoDateTime,
});
export type ExternalChannelsOverviewSnapshot = typeof ExternalChannelsOverviewSnapshot.Type;
