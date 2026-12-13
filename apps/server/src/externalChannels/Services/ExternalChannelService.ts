// FILE: ExternalChannelService.ts
// Purpose: Effect ServiceMap tag and shape for Qooqi's zero-relay External Channels engine.
// Layer: Server external channels service contract

import type {
  ChannelTrustTier,
  ChatRecap,
  ExternalChannelDeliveryRecord,
  ExternalChannelId,
  ExternalChannelKind,
  ExternalChannelPairedOwner,
  ExternalChannelRoutedContext,
  ExternalChannelRouteTarget,
  ExternalChannelsOverviewSnapshot,
  ExternalInboundMessage,
  ExternalOutboundMessage,
  OwnerPairingChallenge,
  OwnerPairingIssuedChallenge,
  RedactedCredentialSummary,
} from "@qooqi/contracts";
import { ServiceMap, type Effect } from "effect";

import type { ExternalChannelError } from "../errors.ts";
import type { IngestMessageResult } from "../messageCoalescer.ts";
import type { OwnerPairingVerifyResult } from "../ownerPairing.ts";
import type {
  ExternalChannelFetch,
  TelegramDriverOptions,
  TelegramPollCycleResult,
} from "../telegramDriver.ts";
import type {
  WhatsAppAgentDriverOptions,
  WhatsAppAgentPollCycleResult,
} from "../whatsappAgentDriver.ts";

export interface ExternalChannelDispatchInput {
  readonly message: ExternalInboundMessage;
  readonly routedText: string;
  readonly context: ExternalChannelRoutedContext;
}

export interface ExternalChannelDispatchOutput {
  readonly replyText?: string | null;
}

/**
 * Injectable router callback connecting verified external channel messages into
 * QooMate, Mates, or Hubs without coupling the transport layer to orchestration internals.
 */
export type ExternalChannelDispatcher = (
  input: ExternalChannelDispatchInput,
) => Promise<ExternalChannelDispatchOutput | void>;

export interface RegisterTelegramChannelInput {
  readonly channelId: ExternalChannelId;
  readonly botToken: string;
  readonly apiOrigin?: string;
  readonly fetchImpl?: ExternalChannelFetch;
  readonly sleep?: TelegramDriverOptions["sleep"];
  readonly pollTimeoutSeconds?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly allowedOwnerUserIds?: readonly string[];
  readonly allowedOwnerChatIds?: readonly string[];
  readonly allowedGroupChatIds?: readonly string[];
  readonly topicRoutes?: Readonly<Record<string, ExternalChannelRouteTarget>>;
  readonly defaultForumRouteTarget?: ExternalChannelRouteTarget;
  readonly onDroppedMessage?: TelegramDriverOptions["onDroppedMessage"];
  readonly onPairingAttempt?: TelegramDriverOptions["onPairingAttempt"];
}

export interface RegisterWhatsAppAgentChannelInput {
  readonly channelId: ExternalChannelId;
  readonly apiBaseUrl?: string;
  readonly initialApiKeys?: WhatsAppAgentDriverOptions["initialApiKeys"];
  readonly fetchImpl?: ExternalChannelFetch;
  readonly sleep?: WhatsAppAgentDriverOptions["sleep"];
  readonly pollTimeoutSeconds?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly allowedOwnerSenderIds?: readonly string[];
  readonly conversationRoutes?: Readonly<Record<string, ExternalChannelRouteTarget>>;
  readonly onDroppedMessage?: WhatsAppAgentDriverOptions["onDroppedMessage"];
}

export interface SendExternalOutboundInput {
  readonly outboundId?: string;
  readonly channelId: ExternalChannelId;
  readonly conversationId: string;
  readonly text: string;
  readonly topicId?: number;
  readonly replyToExternalMessageId?: string;
  readonly sourceRouteTarget?: ExternalChannelRouteTarget;
  readonly recapId?: string;
}

export interface SendChatRecapAlertInput {
  readonly channelId: ExternalChannelId;
  readonly conversationId: string;
  readonly topicId?: number;
  readonly recap: ChatRecap;
  readonly threadTitle?: string;
  readonly targetLabel?: string;
}

export interface ExternalChannelPollResult {
  readonly channelId: ExternalChannelId;
  readonly channelKind: ExternalChannelKind;
  readonly result: TelegramPollCycleResult | WhatsAppAgentPollCycleResult;
}

export interface ExternalChannelServiceShape {
  readonly enabled: boolean;
  readonly rootDir: string;

  readonly registerTelegramChannel: (
    input: RegisterTelegramChannelInput,
  ) => Effect.Effect<void, ExternalChannelError>;
  readonly registerWhatsAppAgentChannel: (
    input: RegisterWhatsAppAgentChannelInput,
  ) => Effect.Effect<void, ExternalChannelError>;
  readonly addWhatsAppApiKey: (input: {
    readonly channelId: ExternalChannelId;
    readonly apiKey: string;
    readonly label?: string;
    readonly keyId?: string;
  }) => Effect.Effect<RedactedCredentialSummary, ExternalChannelError>;
  readonly removeWhatsAppApiKey: (input: {
    readonly channelId: ExternalChannelId;
    readonly keyId: string;
  }) => Effect.Effect<boolean, ExternalChannelError>;

  readonly issueOwnerPairingChallenge: (input: {
    readonly channelId: ExternalChannelId;
    readonly channelKind: ExternalChannelKind;
    readonly ttlMs?: number;
  }) => Effect.Effect<OwnerPairingIssuedChallenge, ExternalChannelError>;
  readonly verifyOwnerPairingCode: (input: {
    readonly channelId: ExternalChannelId;
    readonly channelKind: ExternalChannelKind;
    readonly senderId: string;
    readonly conversationId: string;
    readonly code: string;
    readonly label?: string;
  }) => Effect.Effect<OwnerPairingVerifyResult, ExternalChannelError>;
  readonly listOwnerPairingChallenges: (
    channelId?: ExternalChannelId,
  ) => Effect.Effect<readonly OwnerPairingChallenge[], ExternalChannelError>;
  readonly listPairedOwners: (
    channelId?: ExternalChannelId,
  ) => Effect.Effect<readonly ExternalChannelPairedOwner[], ExternalChannelError>;
  readonly unpairOwner: (
    channelId: ExternalChannelId,
    senderId: string,
  ) => Effect.Effect<boolean, ExternalChannelError>;

  readonly startChannel: (
    channelId: ExternalChannelId,
  ) => Effect.Effect<void, ExternalChannelError>;
  readonly stopChannel: (channelId: ExternalChannelId) => Effect.Effect<void, ExternalChannelError>;
  readonly pollChannelOnce: (
    channelId: ExternalChannelId,
  ) => Effect.Effect<ExternalChannelPollResult, ExternalChannelError>;
  readonly flushPendingMessages: () => Effect.Effect<number, ExternalChannelError>;

  readonly dispatchInboundMessage: (
    message: ExternalInboundMessage,
    parentTrustTier?: ChannelTrustTier,
  ) => Effect.Effect<IngestMessageResult, ExternalChannelError>;
  readonly sendOutboundMessage: (
    input: SendExternalOutboundInput,
  ) => Effect.Effect<ExternalOutboundMessage, ExternalChannelError>;
  readonly sendChatRecapAlert: (
    input: SendChatRecapAlertInput,
  ) => Effect.Effect<ExternalOutboundMessage, ExternalChannelError>;

  /**
   * Unconditionally refuses settling host tool/exec/computer-use approvals over
   * external chat channels — approvals remain exclusively on Desktop/iOS APNs.
   */
  readonly settleExternalHostApproval: (input: {
    readonly channelId: ExternalChannelId;
    readonly channelKind: ExternalChannelKind;
    readonly trustTier: ChannelTrustTier;
    readonly approvalRequestId: string;
    readonly decision: "approve" | "deny";
  }) => Effect.Effect<never, ExternalChannelError>;

  readonly listDeliveryRecords: (
    channelId?: ExternalChannelId,
  ) => Effect.Effect<readonly ExternalChannelDeliveryRecord[], ExternalChannelError>;
  readonly getStatusSnapshot: () => Effect.Effect<
    ExternalChannelsOverviewSnapshot,
    ExternalChannelError
  >;
}

export class ExternalChannelService extends ServiceMap.Service<
  ExternalChannelService,
  ExternalChannelServiceShape
>()("qooqi/externalChannels/Services/ExternalChannelService") {}
