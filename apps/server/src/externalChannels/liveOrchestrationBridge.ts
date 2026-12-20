// FILE: liveOrchestrationBridge.ts
// Purpose: Clean-room MIT live orchestration bridge connecting Qooqi's ExternalChannelService
//          drivers (Telegram, Official WhatsApp Agent, BYO Slack Socket Mode, Discord Gateway v10)
//          into QooMate / Mate / Hub inbound dispatch, outbound reply settlement, and
//          ChatRecapService digest & Needs-You alerts.
// Layer: Server external channels orchestration bridge

import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  CommandId,
  EXTERNAL_CHANNELS_DIR_NAME,
  MessageId,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  WHATSAPP_AGENT_MAX_MESSAGE_LENGTH,
  type ChannelTrustTier,
  type ChatRecap,
  type ChatRecapStreamEvent,
  type ExternalChannelDeliveryRecord,
  type ExternalChannelId,
  type ExternalChannelKind,
  type ExternalChannelPairedOwner,
  type ExternalChannelRouteTarget,
  type ExternalChannelStatusSnapshot,
  type ExternalInboundMessage,
  type OrchestrationCommand,
  type OwnerPairingChallenge,
  type OwnerPairingIssuedChallenge,
  type ProjectId,
  type RuntimeMode,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import {
  EXTERNAL_CHANNELS_BETA_FEATURE,
  desktopFlavorFromBundleId,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";
import { Effect, Fiber, Layer, ServiceMap, Stream } from "effect";

import type { ChatRecapServiceShape } from "../chatRecaps/Services/ChatRecapService.ts";
import { ServerConfig } from "../config.ts";
import type { MateServiceShape } from "../mates/Services/MateService.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectAgentServiceShape } from "../projectAgent/Services/ProjectAgentService.ts";
import { BoundedRingBuffer, setBoundedMapEntry } from "./boundedStructures.ts";
import {
  buildByoCapabilityRestrictions,
  compileByoChannelAllowlist,
  evaluateCompiledByoChannelAccess,
  isByoCapabilityAllowed,
  isByoSlackDiscordChannelsEnabled,
  prepareByoRoutedInboundEnvelope,
  rejectByoExternalHostApproval,
  type ByoCapabilityCeiling,
  type ByoCapabilityRestrictions,
  type ByoChannelFeatureGateOptions,
  type ByoChannelKind,
  type ByoDropReason,
  type ByoInboundMessage,
  type ByoRoutedInboundEnvelope,
  type ByoToolCapability,
  type CompiledByoChannelAllowlist,
} from "./byoChannelPolicy.ts";
import { formatChatRecapOutboundAlert } from "./chatRecapAlert.ts";
import { chunkMessageText } from "./chunking.ts";
import {
  DISCORD_MAX_MESSAGE_LENGTH,
  DiscordGatewayDriver,
  type DiscordGatewayDriverOptions,
  type DiscordGatewayDriverStatusSnapshot,
} from "./discordGatewayDriver.ts";
import { ExternalChannelError } from "./errors.ts";
import { resolveExternalChannelsRootDir } from "./externalChannelPaths.ts";
import { MessageCoalescer, type IngestMessageResult } from "./messageCoalescer.ts";
import {
  createOutboundTextRedactor,
  redactOutboundError,
  redactOutboundText,
} from "./outboundRedaction.ts";
import { OwnerPairingStore, type OwnerPairingVerifyResult } from "./ownerPairing.ts";
import type {
  ExternalChannelDispatcher,
  RegisterTelegramChannelInput,
  RegisterWhatsAppAgentChannelInput,
} from "./Services/ExternalChannelService.ts";
import {
  SLACK_MAX_MESSAGE_LENGTH,
  SlackSocketModeDriver,
  type SlackSocketDriverOptions,
  type SlackSocketDriverStatusSnapshot,
} from "./slackSocketDriver.ts";
import { TelegramLongPollDriver, type TelegramPollCycleResult } from "./telegramDriver.ts";
import {
  isSpoofedHostApprovalDirective,
  prepareRoutedInboundEnvelope,
  propagateTrustTier,
  rejectExternalHostApproval,
  wrapUntrustedInboundContent,
} from "./trustBoundary.ts";
import {
  WhatsAppAgentLongPollDriver,
  type WhatsAppAgentPollCycleResult,
} from "./whatsappAgentDriver.ts";

export type LiveBridgeChannelKind = ExternalChannelKind | ByoChannelKind;

export const LIVE_BRIDGE_DEFAULT_MAX_AUDIT_EVENTS = 1_000;
export const LIVE_BRIDGE_DEFAULT_MAX_PENDING_REPLIES = 2_000;
export const LIVE_BRIDGE_DEFAULT_MAX_SEEN_RECAPS = 2_000;

const MAX_PENDING_COALESCED_META = 10_000;

export interface LiveBridgeFeatureGateOptions {
  /** Explicit desktop flavor override (defaults to reading `QOOQI_DESKTOP_BUNDLE_ID`). */
  readonly flavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Explicit desktop bundle id override (used when `flavor` is omitted). */
  readonly bundleId?: string | undefined;
  /** Optional operator/test switch; can only disable, NEVER bypass Stable (`production`). */
  readonly enabled?: boolean | undefined;
}

/**
 * Resolves the active desktop flavor from `QOOQI_DESKTOP_BUNDLE_ID` or an explicit bundle id.
 */
export function resolveLiveBridgeDesktopFlavor(
  bundleId: string | undefined = process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV],
): QooqiDesktopFlavor | "unknown" {
  return desktopFlavorFromBundleId(bundleId);
}

/**
 * Authoritative fail-closed gate for the live external channels orchestration bridge.
 * ALWAYS returns `false` on Stable (`production`), performing zero disk/network/timer setup,
 * even when `enabled: true` is passed explicitly.
 */
export function isLiveExternalChannelBridgeEnabled(
  options?: LiveBridgeFeatureGateOptions,
): boolean {
  const flavor =
    options?.flavor ??
    (options?.bundleId !== undefined
      ? desktopFlavorFromBundleId(options.bundleId)
      : resolveLiveBridgeDesktopFlavor());

  if (options?.enabled === false) {
    return false;
  }
  return isBetaFeatureEnabled(EXTERNAL_CHANNELS_BETA_FEATURE, flavor);
}

/**
 * Throws `ExternalChannelError("FEATURE_DISABLED")` whenever the bridge is disabled
 * (including all Stable builds).
 */
export function assertLiveExternalChannelBridgeEnabled(
  options?: LiveBridgeFeatureGateOptions,
): void {
  if (!isLiveExternalChannelBridgeEnabled(options)) {
    throw new ExternalChannelError({
      code: "FEATURE_DISABLED",
      message: "Live external channels orchestration bridge is disabled on this Qooqi build.",
    });
  }
}

/**
 * Returns the maximum per-message UTF-16 chunk length enforced for each channel kind.
 */
export function maxOutboundChunkLengthForChannel(channelKind: LiveBridgeChannelKind): number {
  switch (channelKind) {
    case "telegram":
      return TELEGRAM_MAX_MESSAGE_LENGTH;
    case "whatsapp-agent":
      return WHATSAPP_AGENT_MAX_MESSAGE_LENGTH;
    case "slack":
      return SLACK_MAX_MESSAGE_LENGTH;
    case "discord":
      return DISCORD_MAX_MESSAGE_LENGTH;
  }
}

export type LiveBridgeAuditEventType =
  | "host_approval_refused"
  | "inbound_dispatched"
  | "inbound_dropped"
  | "outbound_sent"
  | "outbound_failed"
  | "recap_alert_sent"
  | "recap_alert_failed"
  | "recap_digest_sent"
  | "capability_denied"
  | "pairing_redeemed";

/**
 * Secret-free audit event recorded by the live bridge (never includes raw credentials
 * or raw untrusted message payloads).
 */
export interface LiveBridgeAuditEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly eventType: LiveBridgeAuditEventType;
  readonly channelId: ExternalChannelId;
  readonly channelKind: LiveBridgeChannelKind;
  readonly senderId?: string;
  readonly conversationId?: string;
  readonly trustTier?: ChannelTrustTier;
  readonly capabilityCeiling?: ByoCapabilityCeiling;
  readonly reason?: string;
  readonly routeTargetKind?: ExternalChannelRouteTarget["kind"];
  readonly threadId?: ThreadId;
  readonly approvalRequestId?: string;
  readonly chunksSent?: number;
  readonly redacted?: boolean;
}

export interface LiveBridgeNormalizedInboundMessage {
  readonly channelId: ExternalChannelId;
  readonly channelKind: LiveBridgeChannelKind;
  readonly externalMessageId: string;
  readonly workspaceOrGuildId?: string;
  readonly conversationId: string;
  readonly parentChannelId?: string;
  readonly topicId?: number;
  readonly threadKey?: string;
  readonly senderId: string;
  readonly senderDisplayName?: string;
  readonly text: string;
  readonly receivedAt: string;
  readonly trustTier: ChannelTrustTier;
  readonly capabilityCeiling: ByoCapabilityCeiling;
  readonly routeTarget: ExternalChannelRouteTarget;
  readonly coalescedMessageIds: readonly string[];
}

export interface LiveBridgeRoutedContext {
  readonly channelId: ExternalChannelId;
  readonly channelKind: LiveBridgeChannelKind;
  readonly workspaceOrGuildId?: string;
  readonly conversationId: string;
  readonly parentChannelId?: string;
  readonly topicId?: number;
  readonly threadKey?: string;
  readonly senderId: string;
  readonly senderDisplayName?: string;
  readonly trustTier: ChannelTrustTier;
  readonly capabilityCeiling: ByoCapabilityCeiling;
  readonly capabilities: ByoCapabilityRestrictions;
  readonly hostApprovalsAllowed: false;
  readonly untrustedWrapped: boolean;
  readonly sourceMessageIds: readonly string[];
  readonly routeTarget: ExternalChannelRouteTarget;
  readonly resolvedThreadId?: ThreadId;
}

export interface LiveBridgeInboundDispatchInput {
  readonly message: LiveBridgeNormalizedInboundMessage;
  readonly routedText: string;
  readonly context: LiveBridgeRoutedContext;
  readonly recommendedRuntimeMode: RuntimeMode;
  readonly recommendedInteractionMode: "plan" | "default";
  readonly enableComputerControl: false;
}

export interface LiveBridgeInboundDispatchOutput {
  readonly replyText?: string | null;
  readonly threadId?: ThreadId;
  readonly turnId?: TurnId;
  /** When true and `replyText` is absent, keeps a pending reply correlation for async settlement. */
  readonly pendingAsyncReply?: boolean;
}

export type LiveBridgeOrchestrationDispatcher = (
  input: LiveBridgeInboundDispatchInput,
) => Promise<LiveBridgeInboundDispatchOutput | void>;

export type LiveBridgeThreadResolver = (
  routeTarget: ExternalChannelRouteTarget,
  context: Omit<LiveBridgeRoutedContext, "resolvedThreadId">,
) => Promise<ThreadId | null | undefined>;

export interface LiveBridgePendingReplyCorrelation {
  readonly correlationId: string;
  readonly threadId: ThreadId;
  readonly turnId?: TurnId;
  readonly channelId: ExternalChannelId;
  readonly channelKind: LiveBridgeChannelKind;
  readonly conversationId: string;
  readonly topicId?: number;
  readonly threadKey?: string;
  readonly replyToExternalMessageId?: string;
  readonly sourceRouteTarget: ExternalChannelRouteTarget;
  readonly trustTier: ChannelTrustTier;
  readonly capabilityCeiling: ByoCapabilityCeiling;
  readonly createdAt: string;
}

export interface LiveBridgeSendOutboundInput {
  readonly outboundId?: string;
  readonly channelId: ExternalChannelId;
  readonly conversationId: string;
  readonly text: string;
  readonly topicId?: number;
  readonly threadKey?: string;
  readonly replyToExternalMessageId?: string;
  readonly replyBroadcast?: boolean;
  readonly sourceRouteTarget?: ExternalChannelRouteTarget;
  readonly recapId?: string;
  readonly extraSecrets?: readonly string[];
}

export interface LiveBridgeOutboundResult {
  readonly outboundId: string;
  readonly channelId: ExternalChannelId;
  readonly channelKind: LiveBridgeChannelKind;
  readonly conversationId: string;
  readonly topicId?: number;
  readonly threadKey?: string;
  readonly replyToExternalMessageId?: string;
  readonly text: string;
  readonly chunks: readonly string[];
  readonly chunksSent: number;
  readonly externalMessageIds: readonly string[];
  readonly createdAt: string;
  readonly redacted: boolean;
  readonly sourceRouteTarget?: ExternalChannelRouteTarget;
  readonly recapId?: string;
}

export interface LiveBridgeSettleReplyInput {
  readonly threadId: ThreadId;
  readonly turnId?: TurnId;
  readonly replyText: string;
  readonly extraSecrets?: readonly string[];
}

export interface LiveBridgeRecapAlertRoute {
  readonly channelId: ExternalChannelId;
  readonly conversationId: string;
  readonly topicId?: number;
  readonly threadKey?: string;
  readonly targetLabel?: string;
  readonly needsYouOnly?: boolean;
  readonly projectIds?: readonly ProjectId[];
  readonly threadIds?: readonly ThreadId[];
}

export interface LiveBridgeDispatchRecapAlertInput {
  readonly channelId: ExternalChannelId;
  readonly conversationId: string;
  readonly topicId?: number;
  readonly threadKey?: string;
  readonly recap: ChatRecap;
  readonly threadTitle?: string;
  readonly targetLabel?: string;
  readonly extraSecrets?: readonly string[];
}

export interface LiveBridgeDispatchRecapDigestInput {
  readonly channelId: ExternalChannelId;
  readonly conversationId: string;
  readonly topicId?: number;
  readonly threadKey?: string;
  readonly recaps?: readonly ChatRecap[];
  readonly limit?: number;
  readonly needsYouOnly?: boolean;
  readonly threadTitles?: Readonly<Record<string, string>>;
  readonly targetLabel?: string;
  readonly heading?: string;
  readonly extraSecrets?: readonly string[];
}

export interface RegisterBridgeSlackChannelInput extends Omit<
  SlackSocketDriverOptions,
  "rootDir" | "onInboundMessage" | "featureGate"
> {
  readonly featureGate?: ByoChannelFeatureGateOptions | undefined;
}

export interface RegisterBridgeDiscordChannelInput extends Omit<
  DiscordGatewayDriverOptions,
  "rootDir" | "onInboundMessage" | "featureGate"
> {
  readonly featureGate?: ByoChannelFeatureGateOptions | undefined;
}

export interface LiveBridgeDirectInboundInput {
  readonly channelId: ExternalChannelId;
  readonly channelKind: LiveBridgeChannelKind;
  readonly externalMessageId: string;
  readonly workspaceOrGuildId?: string;
  readonly conversationId: string;
  readonly parentChannelId?: string;
  readonly topicId?: number;
  readonly threadKey?: string;
  readonly senderId: string;
  readonly senderDisplayName?: string;
  readonly isDirectMessage?: boolean;
  readonly isBot?: boolean;
  readonly text: string;
  readonly receivedAt: string;
  readonly claimedTrustTier?: ChannelTrustTier;
  readonly parentTrustTier?: ChannelTrustTier;
  readonly routeTarget: ExternalChannelRouteTarget;
}

export interface LiveBridgeStatusSnapshot {
  readonly enabled: boolean;
  readonly started: boolean;
  readonly recapSubscriptionActive: boolean;
  readonly pendingReplyCorrelations: number;
  readonly auditEventCount: number;
  readonly channels: readonly (
    | ExternalChannelStatusSnapshot
    | SlackSocketDriverStatusSnapshot
    | DiscordGatewayDriverStatusSnapshot
  )[];
  readonly capturedAt: string;
}

export interface MakeLiveExternalChannelBridgeOptions {
  /** Override Qooqi home directory (resolves `<qooqiHome>/userdata/external-channels`). */
  readonly qooqiHome?: string | undefined;
  /** Override exact external-channels root directory. Takes precedence over `qooqiHome`. */
  readonly rootDir?: string | undefined;
  /** Authoritative beta feature gate options (Stable `production` is always refused). */
  readonly featureGate?: LiveBridgeFeatureGateOptions | undefined;
  /** Optional custom dispatcher; if omitted and `orchestrationEngine` is supplied, dispatches `thread.turn.start`. */
  readonly dispatcher?: LiveBridgeOrchestrationDispatcher | undefined;
  /** Optional Qooqi `OrchestrationEngineShape` for direct `thread.turn.start` dispatch into QooMate/Hub threads. */
  readonly orchestrationEngine?: OrchestrationEngineShape | undefined;
  /** Optional `MateServiceShape` for resolving QooMate and Mate threads dynamically. */
  readonly mateService?: MateServiceShape | undefined;
  /** Optional `ProjectAgentServiceShape` for resolving Hub coordinator threads dynamically. */
  readonly projectAgentService?: ProjectAgentServiceShape | undefined;
  /** Optional `ChatRecapServiceShape` for live recap streaming & digest listing. */
  readonly chatRecapService?: ChatRecapServiceShape | undefined;
  /** Optional custom thread resolver overriding MateService/ProjectAgentService lookup. */
  readonly threadResolver?: LiveBridgeThreadResolver | undefined;
  /** Optional fallback thread ID for QooMate DMs when no MateService/threadResolver is attached. */
  readonly defaultQooMateThreadId?: ThreadId | undefined;
  /** Runtime mode for owner-verified orchestrated turns (default `"approval-required"`). Non-owners are ALWAYS `"approval-required"`. */
  readonly ownerDefaultRuntimeMode?: RuntimeMode | undefined;
  /** Optional automatic alert routes fed by `chatRecapService.streamEvents()` while started. */
  readonly recapAlertRoutes?: readonly LiveBridgeRecapAlertRoute[] | undefined;
  /** Optional audit event observer callback (secret-free metadata only). */
  readonly onAuditEvent?: ((event: LiveBridgeAuditEvent) => void) | undefined;
  /** Injectable wall-clock timestamp provider (ms). */
  readonly now?: (() => number) | undefined;
  /** Coalesce window for rapid bursts per conversation thread (default 750ms; 0 = immediate). */
  readonly coalesceWindowMs?: number | undefined;
  readonly maxBurstMessages?: number | undefined;
  readonly maxBurstChars?: number | undefined;
  readonly maxDedupEntries?: number | undefined;
  readonly dedupTtlMs?: number | undefined;
  readonly pairingMaxFailedAttempts?: number | undefined;
  readonly pairingLockoutDurationMs?: number | undefined;
  readonly maxAuditEvents?: number | undefined;
  readonly maxPendingReplies?: number | undefined;
}

export interface LiveExternalChannelOrchestrationBridgeShape {
  readonly enabled: boolean;
  readonly rootDir: string;

  readonly registerTelegramChannel: (
    input: RegisterTelegramChannelInput,
  ) => Effect.Effect<void, ExternalChannelError>;
  readonly registerWhatsAppAgentChannel: (
    input: RegisterWhatsAppAgentChannelInput,
  ) => Effect.Effect<void, ExternalChannelError>;
  readonly registerSlackChannel: (
    input: RegisterBridgeSlackChannelInput,
  ) => Effect.Effect<void, ExternalChannelError>;
  readonly registerDiscordChannel: (
    input: RegisterBridgeDiscordChannelInput,
  ) => Effect.Effect<void, ExternalChannelError>;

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

  /** Starts all registered drivers and (when configured) subscribes to `ChatRecapService.streamEvents()`. */
  readonly start: () => Effect.Effect<void, ExternalChannelError>;
  /** Cleanly stops all drivers, recap stream fibers, and timers (no-op with zero I/O on Stable). */
  readonly stop: () => Effect.Effect<void>;
  readonly pollChannelOnce: (channelId: ExternalChannelId) => Effect.Effect<
    {
      readonly channelId: ExternalChannelId;
      readonly channelKind: ExternalChannelKind;
      readonly result: TelegramPollCycleResult | WhatsAppAgentPollCycleResult;
    },
    ExternalChannelError
  >;
  readonly flushPendingMessages: () => Effect.Effect<number, ExternalChannelError>;

  /**
   * Direct programmatic inbound ingestion through the full coalescer, trust classifier,
   * approval-spoof blocker, untrusted-data framing, and QooMate/Hub dispatch pipeline.
   */
  readonly ingestInboundMessage: (
    input: LiveBridgeDirectInboundInput,
  ) => Effect.Effect<IngestMessageResult, ExternalChannelError>;

  /** Sends a secret-redacted, channel-chunked outbound message via the registered driver. */
  readonly sendOutboundMessage: (
    input: LiveBridgeSendOutboundInput,
  ) => Effect.Effect<LiveBridgeOutboundResult, ExternalChannelError>;

  /**
   * Settles an asynchronous QooMate/Hub turn reply back to the originating external channel
   * conversation/topic/thread with mandatory redaction and per-channel chunking.
   */
  readonly settleOutboundReply: (
    input: LiveBridgeSettleReplyInput,
  ) => Effect.Effect<LiveBridgeOutboundResult | null, ExternalChannelError>;

  /** Formats and dispatches a single `ChatRecap` or Needs-You alert via `chatRecapAlert`. */
  readonly dispatchChatRecapAlert: (
    input: LiveBridgeDispatchRecapAlertInput,
  ) => Effect.Effect<LiveBridgeOutboundResult, ExternalChannelError>;

  /** Formats and dispatches a multi-recap digest (prioritizing `needsYou` items first). */
  readonly dispatchChatRecapDigest: (
    input: LiveBridgeDispatchRecapDigestInput,
  ) => Effect.Effect<LiveBridgeOutboundResult | null, ExternalChannelError>;

  /** Evaluates whether a tool capability is permitted under a routed context (fail-closed). */
  readonly assertCapabilityAllowed: (
    context: LiveBridgeRoutedContext,
    capability: ByoToolCapability,
  ) => Effect.Effect<void, ExternalChannelError>;

  /**
   * Unconditionally refuses settling host tool/exec/computer-use approvals over any
   * external channel and records an explicit secret-free audit log entry.
   */
  readonly settleExternalHostApproval: (input: {
    readonly channelId: ExternalChannelId;
    readonly channelKind: LiveBridgeChannelKind;
    readonly senderId?: string;
    readonly conversationId?: string;
    readonly trustTier: ChannelTrustTier;
    readonly approvalRequestId: string;
    readonly decision: "approve" | "deny";
  }) => Effect.Effect<never, ExternalChannelError>;

  /** Creates an `ExternalChannelDispatcher` adapter for attaching to `ExternalChannelService`. */
  readonly createExternalChannelDispatcher: () => ExternalChannelDispatcher;

  readonly listDeliveryRecords: (
    channelId?: ExternalChannelId,
  ) => Effect.Effect<readonly ExternalChannelDeliveryRecord[], ExternalChannelError>;
  readonly getAuditLog: () => Effect.Effect<readonly LiveBridgeAuditEvent[]>;
  readonly getPendingReplyCorrelations: () => Effect.Effect<
    readonly LiveBridgePendingReplyCorrelation[]
  >;
  readonly getStatusSnapshot: () => Effect.Effect<LiveBridgeStatusSnapshot, ExternalChannelError>;
}

export class LiveExternalChannelOrchestrationBridge extends ServiceMap.Service<
  LiveExternalChannelOrchestrationBridge,
  LiveExternalChannelOrchestrationBridgeShape
>()("qooqi/externalChannels/LiveExternalChannelOrchestrationBridge") {}

type RegisteredBridgeDriver =
  | {
      readonly kind: "telegram";
      readonly driver: TelegramLongPollDriver;
      readonly allowedOwnerUserIds: ReadonlySet<string>;
      readonly allowedOwnerChatIds: ReadonlySet<string>;
      readonly secrets: readonly string[];
    }
  | {
      readonly kind: "whatsapp-agent";
      readonly driver: WhatsAppAgentLongPollDriver;
      readonly allowedOwnerSenderIds: ReadonlySet<string>;
      readonly secrets: readonly string[];
    }
  | {
      readonly kind: "slack";
      readonly driver: SlackSocketModeDriver;
      readonly compiledAllowlist: CompiledByoChannelAllowlist;
      readonly secrets: readonly string[];
    }
  | {
      readonly kind: "discord";
      readonly driver: DiscordGatewayDriver;
      readonly compiledAllowlist: CompiledByoChannelAllowlist;
      readonly secrets: readonly string[];
    };

interface PendingCoalescedMeta {
  readonly channelKind: LiveBridgeChannelKind;
  readonly workspaceOrGuildId?: string;
  readonly parentChannelId?: string;
  readonly threadKey?: string;
  readonly isDirectMessage?: boolean;
  readonly parentTrustTier?: ChannelTrustTier;
}

function toExternalChannelError(cause: unknown): ExternalChannelError {
  if (cause instanceof ExternalChannelError) return cause;
  return new ExternalChannelError({
    code: "DISPATCH_ERROR",
    message: redactOutboundError(cause),
    cause,
  });
}

function disabledFailure(): Effect.Effect<never, ExternalChannelError> {
  return Effect.fail(
    new ExternalChannelError({
      code: "FEATURE_DISABLED",
      message: "Live external channels orchestration bridge is disabled on this Qooqi build.",
    }),
  );
}

function normalizeIdSet(values?: readonly string[]): ReadonlySet<string> {
  const result = new Set<string>();
  if (!values) return result;
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !trimmed.includes("*")) {
      result.add(trimmed);
    }
  }
  return result;
}

function isByoKind(kind: LiveBridgeChannelKind): kind is ByoChannelKind {
  return kind === "slack" || kind === "discord";
}

function refuseHostApprovalForKind(input: {
  readonly channelId: ExternalChannelId;
  readonly channelKind: LiveBridgeChannelKind;
  readonly trustTier: ChannelTrustTier;
  readonly approvalRequestId?: string;
}) {
  if (isByoKind(input.channelKind)) {
    return rejectByoExternalHostApproval({
      channelId: input.channelId,
      channelKind: input.channelKind,
      trustTier: input.trustTier,
      ...(input.approvalRequestId !== undefined
        ? { approvalRequestId: input.approvalRequestId }
        : {}),
    });
  }
  return rejectExternalHostApproval({
    channelId: input.channelId,
    channelKind: input.channelKind,
    trustTier: input.trustTier,
    ...(input.approvalRequestId !== undefined
      ? { approvalRequestId: input.approvalRequestId }
      : {}),
  });
}

function formatRecapDigestText(
  recaps: readonly ChatRecap[],
  options: {
    readonly heading?: string;
    readonly targetLabel?: string;
    readonly threadTitles?: Readonly<Record<string, string>>;
    readonly extraSecrets?: readonly string[];
  },
): { readonly text: string; readonly redacted: boolean } {
  const ordered = recaps.toSorted((left, right) => {
    if (left.needsYou !== right.needsYou) {
      return left.needsYou ? -1 : 1;
    }
    return right.createdAt.localeCompare(left.createdAt);
  });

  let needsYouCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let interruptedCount = 0;
  for (const item of ordered) {
    if (item.needsYou) needsYouCount += 1;
    if (item.outcome === "completed") completedCount += 1;
    else if (item.outcome === "failed") failedCount += 1;
    else if (item.outcome === "interrupted") interruptedCount += 1;
  }

  const titlePrefix = options.heading?.trim() || "[Qooqi Digest]";
  const targetSuffix = options.targetLabel?.trim() ? ` ${options.targetLabel.trim()}` : "";
  const summaryParts = [
    `${ordered.length} ${ordered.length === 1 ? "update" : "updates"}`,
    ...(needsYouCount > 0 ? [`${needsYouCount} needs you`] : []),
    ...(completedCount > 0 ? [`${completedCount} completed`] : []),
    ...(failedCount > 0 ? [`${failedCount} failed`] : []),
    ...(interruptedCount > 0 ? [`${interruptedCount} interrupted`] : []),
  ];

  const redactText = createOutboundTextRedactor(options.extraSecrets);
  const blocks: string[] = [`${titlePrefix}${targetSuffix} — ${summaryParts.join(" · ")}`];
  let anyRedacted = false;

  for (const recap of ordered) {
    const threadTitle = options.threadTitles?.[recap.threadId];
    const formatted = formatChatRecapOutboundAlert(recap, {
      ...(threadTitle !== undefined ? { threadTitle } : {}),
      ...(options.targetLabel !== undefined ? { targetLabel: options.targetLabel } : {}),
      redactor: redactText,
    });
    if (formatted.redacted) anyRedacted = true;
    blocks.push(formatted.text);
  }

  const finalScrubbed = redactText(blocks.join("\n\n"));
  return {
    text: finalScrubbed.text,
    redacted: anyRedacted || finalScrubbed.redacted,
  };
}

interface CompiledRecapAlertRoute {
  readonly route: LiveBridgeRecapAlertRoute;
  readonly projectIds: ReadonlySet<ProjectId> | null;
  readonly threadIds: ReadonlySet<ThreadId> | null;
}

function compileRecapAlertRoute(route: LiveBridgeRecapAlertRoute): CompiledRecapAlertRoute {
  return {
    route,
    projectIds: route.projectIds && route.projectIds.length > 0 ? new Set(route.projectIds) : null,
    threadIds: route.threadIds && route.threadIds.length > 0 ? new Set(route.threadIds) : null,
  };
}

function matchesCompiledRecapRoute(compiled: CompiledRecapAlertRoute, recap: ChatRecap): boolean {
  if (compiled.route.needsYouOnly === true && !recap.needsYou) {
    return false;
  }
  if (compiled.projectIds !== null && !compiled.projectIds.has(recap.projectId)) {
    return false;
  }
  if (compiled.threadIds !== null && !compiled.threadIds.has(recap.threadId)) {
    return false;
  }
  return true;
}

function buildDriverSubdir(rootDir: string, channelId: ExternalChannelId): string {
  // ExternalChannelId is validated as `/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`,
  // so joining under `drivers/<channelId>` cannot traverse outside `rootDir`.
  const safeSegment = channelId.replace(/[^A-Za-z0-9_-]/g, "_");
  return path.join(rootDir, "drivers", safeSegment);
}

const buildScopedLiveOrchestrationBridge = (
  rootDir: string,
  options: MakeLiveExternalChannelBridgeOptions,
) =>
  Effect.gen(function* () {
    const enabled = isLiveExternalChannelBridgeEnabled(options.featureGate);
    const now = options.now ?? (() => Date.now());
    const maxAuditEvents = Math.max(
      10,
      options.maxAuditEvents ?? LIVE_BRIDGE_DEFAULT_MAX_AUDIT_EVENTS,
    );
    const maxPendingReplies = Math.max(
      10,
      options.maxPendingReplies ?? LIVE_BRIDGE_DEFAULT_MAX_PENDING_REPLIES,
    );

    const auditLog = new BoundedRingBuffer<LiveBridgeAuditEvent>(maxAuditEvents);
    const recordAudit = (
      event: Omit<LiveBridgeAuditEvent, "id" | "timestamp">,
    ): LiveBridgeAuditEvent => {
      const entry: LiveBridgeAuditEvent = {
        id: `aud_${randomUUID()}`,
        timestamp: new Date(now()).toISOString(),
        ...event,
      };
      auditLog.push(entry);
      options.onAuditEvent?.(entry);
      return entry;
    };

    // On Stable builds (`enabled === false`), construct ZERO stores, ZERO drivers,
    // ZERO timers, ZERO fibers, and perform ZERO filesystem/network I/O.
    if (!enabled) {
      return {
        enabled: false,
        rootDir,
        registerTelegramChannel: () => disabledFailure(),
        registerWhatsAppAgentChannel: () => disabledFailure(),
        registerSlackChannel: () => disabledFailure(),
        registerDiscordChannel: () => disabledFailure(),
        issueOwnerPairingChallenge: () => disabledFailure(),
        verifyOwnerPairingCode: () => disabledFailure(),
        listOwnerPairingChallenges: () => disabledFailure(),
        listPairedOwners: () => disabledFailure(),
        unpairOwner: () => disabledFailure(),
        start: () => disabledFailure(),
        stop: () => Effect.void,
        pollChannelOnce: () => disabledFailure(),
        flushPendingMessages: () => Effect.succeed(0),
        ingestInboundMessage: () => disabledFailure(),
        sendOutboundMessage: () => disabledFailure(),
        settleOutboundReply: () => disabledFailure(),
        dispatchChatRecapAlert: () => disabledFailure(),
        dispatchChatRecapDigest: () => disabledFailure(),
        assertCapabilityAllowed: () => disabledFailure(),
        settleExternalHostApproval: (input) =>
          Effect.suspend(() => {
            const refusal = refuseHostApprovalForKind(input);
            recordAudit({
              eventType: "host_approval_refused",
              channelId: input.channelId,
              channelKind: input.channelKind,
              ...(input.senderId !== undefined ? { senderId: input.senderId } : {}),
              ...(input.conversationId !== undefined
                ? { conversationId: input.conversationId }
                : {}),
              trustTier: input.trustTier,
              capabilityCeiling:
                input.trustTier === "owner_verified" ? "owner-routed" : "read-triage-only",
              reason: refusal.reason,
              approvalRequestId: input.approvalRequestId,
            });
            return Effect.fail(refusal.error);
          }),
        createExternalChannelDispatcher: () => async () => {
          throw new ExternalChannelError({
            code: "FEATURE_DISABLED",
            message: "Live external channels orchestration bridge is disabled on this Qooqi build.",
          });
        },
        listDeliveryRecords: () => disabledFailure(),
        getAuditLog: () => Effect.sync(() => auditLog.toArray()),
        getPendingReplyCorrelations: () => Effect.succeed([]),
        getStatusSnapshot: () =>
          Effect.sync(() => ({
            enabled: false,
            started: false,
            recapSubscriptionActive: false,
            pendingReplyCorrelations: 0,
            auditEventCount: auditLog.length,
            channels: [],
            capturedAt: new Date(now()).toISOString(),
          })),
      } satisfies LiveExternalChannelOrchestrationBridgeShape;
    }

    const drivers = new Map<ExternalChannelId, RegisteredBridgeDriver>();
    const pendingMetaByMsgKey = new Map<string, PendingCoalescedMeta>();
    const pendingRepliesByThread = new Map<
      ThreadId,
      {
        readonly items: Array<LiveBridgePendingReplyCorrelation | undefined>;
        head: number;
        count: number;
      }
    >();
    const activePendingReplies = new Set<string>();
    const pendingReplyFifo: Array<
      { readonly correlationId: string; readonly threadId: ThreadId } | undefined
    > = [];
    let pendingReplyFifoHead = 0;
    const seenRecapIds = new Set<string>();
    const compiledRecapAlertRoutes: readonly CompiledRecapAlertRoute[] = (
      options.recapAlertRoutes ?? []
    ).map(compileRecapAlertRoute);

    let started = false;
    let recapFiber: Fiber.Fiber<void, unknown> | null = null;

    const ownerPairing = new OwnerPairingStore({
      rootDir,
      now,
      ...(options.pairingMaxFailedAttempts !== undefined
        ? { maxFailedAttempts: options.pairingMaxFailedAttempts }
        : {}),
      ...(options.pairingLockoutDurationMs !== undefined
        ? { lockoutDurationMs: options.pairingLockoutDurationMs }
        : {}),
    });

    const getDriverOrFail = (channelId: ExternalChannelId): RegisteredBridgeDriver => {
      const entry = drivers.get(channelId);
      if (!entry) {
        throw new ExternalChannelError({
          code: "CHANNEL_NOT_FOUND",
          message: `External channel "${channelId}" is not registered.`,
        });
      }
      return entry;
    };

    const rememberSeenRecap = (recapId: string): boolean => {
      if (seenRecapIds.has(recapId)) {
        return false;
      }
      seenRecapIds.add(recapId);
      while (seenRecapIds.size > LIVE_BRIDGE_DEFAULT_MAX_SEEN_RECAPS) {
        const oldest = seenRecapIds.values().next().value;
        if (oldest === undefined) break;
        seenRecapIds.delete(oldest);
      }
      return true;
    };

    const countPendingCorrelations = (): number => activePendingReplies.size;

    const compactThreadQueue = (
      threadId: ThreadId,
      queue: {
        readonly items: Array<LiveBridgePendingReplyCorrelation | undefined>;
        head: number;
        count: number;
      },
    ): void => {
      while (queue.head < queue.items.length) {
        const current = queue.items[queue.head];
        if (current !== undefined && activePendingReplies.has(current.correlationId)) {
          break;
        }
        queue.items[queue.head] = undefined;
        queue.head += 1;
      }
      if (queue.count <= 0 || queue.head >= queue.items.length) {
        pendingRepliesByThread.delete(threadId);
        return;
      }
      if (queue.head >= 256 && queue.head * 2 >= queue.items.length) {
        queue.items.splice(0, queue.head);
        queue.head = 0;
      }
    };

    const registerPendingReply = (correlation: LiveBridgePendingReplyCorrelation): void => {
      let threadQueue = pendingRepliesByThread.get(correlation.threadId);
      if (!threadQueue) {
        threadQueue = { items: [], head: 0, count: 0 };
        pendingRepliesByThread.set(correlation.threadId, threadQueue);
      }
      threadQueue.items.push(correlation);
      threadQueue.count += 1;
      activePendingReplies.add(correlation.correlationId);
      pendingReplyFifo.push({
        correlationId: correlation.correlationId,
        threadId: correlation.threadId,
      });

      while (
        activePendingReplies.size > maxPendingReplies &&
        pendingReplyFifoHead < pendingReplyFifo.length
      ) {
        const oldest = pendingReplyFifo[pendingReplyFifoHead];
        pendingReplyFifo[pendingReplyFifoHead] = undefined;
        pendingReplyFifoHead += 1;
        if (!oldest || !activePendingReplies.has(oldest.correlationId)) {
          continue;
        }
        activePendingReplies.delete(oldest.correlationId);
        const oldestQueue = pendingRepliesByThread.get(oldest.threadId);
        if (oldestQueue) {
          oldestQueue.count = Math.max(0, oldestQueue.count - 1);
          compactThreadQueue(oldest.threadId, oldestQueue);
        }
      }

      if (pendingReplyFifoHead >= 1_024 && pendingReplyFifoHead * 2 >= pendingReplyFifo.length) {
        pendingReplyFifo.splice(0, pendingReplyFifoHead);
        pendingReplyFifoHead = 0;
      }
    };

    const takePendingReply = (
      threadId: ThreadId,
      turnId?: TurnId,
    ): LiveBridgePendingReplyCorrelation | null => {
      const threadQueue = pendingRepliesByThread.get(threadId);
      if (!threadQueue || threadQueue.count === 0) return null;

      compactThreadQueue(threadId, threadQueue);
      if (threadQueue.head >= threadQueue.items.length) return null;

      let chosenIndex = threadQueue.head;
      if (turnId !== undefined) {
        for (let i = threadQueue.head; i < threadQueue.items.length; i += 1) {
          const candidate = threadQueue.items[i];
          if (
            candidate !== undefined &&
            candidate.turnId === turnId &&
            activePendingReplies.has(candidate.correlationId)
          ) {
            chosenIndex = i;
            break;
          }
        }
      }

      const chosen = threadQueue.items[chosenIndex];
      if (!chosen) return null;
      threadQueue.items[chosenIndex] = undefined;
      threadQueue.count = Math.max(0, threadQueue.count - 1);
      activePendingReplies.delete(chosen.correlationId);
      compactThreadQueue(threadId, threadQueue);
      return chosen;
    };

    const sendOutboundInternal = async (
      input: LiveBridgeSendOutboundInput & { readonly preRedacted?: boolean },
    ): Promise<LiveBridgeOutboundResult> => {
      const entry = getDriverOrFail(input.channelId);
      const outboundId = input.outboundId?.trim() || `out_${randomUUID()}`;
      const combinedSecrets = [...entry.secrets, ...(input.extraSecrets ?? [])];
      const scrubbed = redactOutboundText(input.text, combinedSecrets);
      const maxChunkLen = maxOutboundChunkLengthForChannel(entry.kind);
      const chunks = chunkMessageText(scrubbed.text, maxChunkLen);
      const createdAt = new Date(now()).toISOString();

      await coalescer.recordOutboundPending({
        outboundId,
        channelId: input.channelId,
        conversationId: input.conversationId,
      });

      try {
        let externalMessageIds: readonly string[] = [];
        let driverRedacted = false;

        if (chunks.length > 0) {
          switch (entry.kind) {
            case "telegram": {
              const res = await entry.driver.sendMessage({
                chatId: input.conversationId,
                text: scrubbed.text,
                ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
                ...(input.replyToExternalMessageId !== undefined
                  ? { replyToMessageId: input.replyToExternalMessageId }
                  : {}),
              });
              externalMessageIds = res.messageIds;
              driverRedacted = res.redacted;
              break;
            }
            case "whatsapp-agent": {
              const res = await entry.driver.sendMessage({
                conversationId: input.conversationId,
                text: scrubbed.text,
                ...(input.replyToExternalMessageId !== undefined
                  ? { replyToMessageId: input.replyToExternalMessageId }
                  : {}),
              });
              externalMessageIds = res.messageIds;
              driverRedacted = res.redacted;
              break;
            }
            case "slack": {
              const res = await entry.driver.sendMessage({
                channel: input.conversationId,
                text: scrubbed.text,
                ...(input.threadKey !== undefined ? { threadTs: input.threadKey } : {}),
                ...(input.replyBroadcast !== undefined
                  ? { replyBroadcast: input.replyBroadcast }
                  : {}),
              });
              externalMessageIds = res.messageTimestamps;
              driverRedacted = res.redacted;
              break;
            }
            case "discord": {
              const res = await entry.driver.sendMessage({
                channelId: input.conversationId,
                text: scrubbed.text,
                ...(input.replyToExternalMessageId !== undefined
                  ? { replyToMessageId: input.replyToExternalMessageId }
                  : {}),
              });
              externalMessageIds = res.messageIds;
              driverRedacted = res.redacted;
              break;
            }
          }
        }

        const wasRedacted = Boolean(input.preRedacted) || scrubbed.redacted || driverRedacted;

        await coalescer.recordOutboundSettled({
          outboundId,
          channelId: input.channelId,
          conversationId: input.conversationId,
          status: "sent",
          ...(externalMessageIds[0] !== undefined
            ? { externalMessageId: externalMessageIds[0] }
            : {}),
        });

        recordAudit({
          eventType: "outbound_sent",
          channelId: input.channelId,
          channelKind: entry.kind,
          conversationId: input.conversationId,
          ...(input.sourceRouteTarget !== undefined
            ? { routeTargetKind: input.sourceRouteTarget.kind }
            : {}),
          chunksSent: chunks.length,
          redacted: wasRedacted,
        });

        return {
          outboundId,
          channelId: input.channelId,
          channelKind: entry.kind,
          conversationId: input.conversationId,
          ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
          ...(input.threadKey !== undefined ? { threadKey: input.threadKey } : {}),
          ...(input.replyToExternalMessageId !== undefined
            ? { replyToExternalMessageId: input.replyToExternalMessageId }
            : {}),
          text: scrubbed.text,
          chunks,
          chunksSent: chunks.length,
          externalMessageIds,
          createdAt,
          redacted: wasRedacted,
          ...(input.sourceRouteTarget !== undefined
            ? { sourceRouteTarget: input.sourceRouteTarget }
            : {}),
          ...(input.recapId !== undefined ? { recapId: input.recapId } : {}),
        };
      } catch (error) {
        await coalescer.recordOutboundSettled({
          outboundId,
          channelId: input.channelId,
          conversationId: input.conversationId,
          status: "failed",
          error,
          extraSecrets: combinedSecrets,
        });
        recordAudit({
          eventType: "outbound_failed",
          channelId: input.channelId,
          channelKind: entry.kind,
          conversationId: input.conversationId,
          reason: redactOutboundError(error, combinedSecrets),
        });
        throw toExternalChannelError(error);
      }
    };

    const resolveTargetThreadId = async (
      routeTarget: ExternalChannelRouteTarget,
      context: Omit<LiveBridgeRoutedContext, "resolvedThreadId">,
    ): Promise<ThreadId | undefined> => {
      if (routeTarget.threadId !== undefined) {
        return routeTarget.threadId;
      }

      if (options.threadResolver) {
        const customResolved = await options.threadResolver(routeTarget, context);
        if (customResolved) {
          return customResolved;
        }
      }

      if (routeTarget.kind === "qoomate") {
        if (options.mateService) {
          const snapshot = await Effect.runPromise(options.mateService.snapshot()).catch(
            () => null,
          );
          const mainMate = snapshot?.mates.find((mate) => mate.kind === "main");
          if (mainMate) {
            return mainMate.threadId;
          }
        }
        return options.defaultQooMateThreadId;
      }

      if (routeTarget.kind === "mate") {
        if (options.mateService) {
          const snapshot = await Effect.runPromise(options.mateService.snapshot()).catch(
            () => null,
          );
          const matchedMate = snapshot?.mates.find((mate) => mate.id === routeTarget.mateId);
          if (matchedMate) {
            return matchedMate.threadId;
          }
        }
        return undefined;
      }

      if (routeTarget.kind === "hub" && options.projectAgentService) {
        const overview = await Effect.runPromise(
          options.projectAgentService.getOverview(
            { projectId: routeTarget.hubId },
            { kind: "user" },
          ),
        ).catch(() => null);
        if (overview?.config?.coordinatorThreadId) {
          return overview.config.coordinatorThreadId;
        }
      }

      return undefined;
    };

    const classifyTrustTierForInbound = async (input: {
      readonly channelId: ExternalChannelId;
      readonly channelKind: LiveBridgeChannelKind;
      readonly workspaceOrGuildId?: string;
      readonly conversationId: string;
      readonly parentChannelId?: string;
      readonly senderId: string;
      readonly isDirectMessage?: boolean;
      readonly isBot?: boolean;
      readonly claimedTrustTier?: ChannelTrustTier;
      readonly parentTrustTier?: ChannelTrustTier;
    }): Promise<
      | {
          readonly allowed: true;
          readonly trustTier: ChannelTrustTier;
          readonly capabilityCeiling: ByoCapabilityCeiling;
        }
      | {
          readonly allowed: false;
          readonly reason: string;
        }
    > => {
      const driver = drivers.get(input.channelId);

      // BYO Slack / Discord channels enforce strict fail-closed workspace/guild + channel + user allowlists.
      if (isByoKind(input.channelKind)) {
        if (driver && (driver.kind === "slack" || driver.kind === "discord")) {
          const decision = evaluateCompiledByoChannelAccess(
            {
              channelKind: input.channelKind,
              ...(input.workspaceOrGuildId !== undefined
                ? { workspaceOrGuildId: input.workspaceOrGuildId }
                : {}),
              channelId: input.conversationId,
              ...(input.parentChannelId !== undefined
                ? { parentChannelId: input.parentChannelId }
                : {}),
              userId: input.senderId,
              ...(input.isDirectMessage !== undefined
                ? { isDirectMessage: input.isDirectMessage }
                : {}),
              ...(input.isBot !== undefined ? { isBot: input.isBot } : {}),
            },
            driver.compiledAllowlist,
          );
          if (!decision.allowed) {
            return { allowed: false, reason: decision.reason };
          }
          // Least-trust propagation: never upgrade a message claiming `external_untrusted`
          // or inheriting an `external_untrusted` parent back to `owner_verified`.
          const baseTier =
            input.claimedTrustTier !== undefined
              ? propagateTrustTier(decision.trustTier, input.claimedTrustTier)
              : decision.trustTier;
          const combinedTier =
            input.parentTrustTier !== undefined
              ? propagateTrustTier(input.parentTrustTier, baseTier)
              : baseTier;
          return {
            allowed: true,
            trustTier: combinedTier,
            capabilityCeiling:
              combinedTier === "owner_verified" ? "owner-routed" : "read-triage-only",
          };
        }

        // Unregistered BYO channel falls back to least-trust read-triage-only.
        return {
          allowed: true,
          trustTier: "external_untrusted",
          capabilityCeiling: "read-triage-only",
        };
      }

      // Telegram & Official WhatsApp Agent: verify owner status via OwnerPairingStore or configured owner allowlists.
      let verifiedOwner = false;
      if (input.channelKind === "telegram") {
        // Never grant owner status from `allowedOwnerChatIds` alone: require an explicitly
        // allowlisted owner user ID or paired owner sender, and restrict DM chats when configured.
        const isStaticOwnerUser =
          driver?.kind === "telegram" && driver.allowedOwnerUserIds.has(input.senderId);
        const isPairedSender = await ownerPairing.isOwnerPaired(input.channelId, input.senderId);
        if (input.isDirectMessage === true) {
          if (isStaticOwnerUser) {
            verifiedOwner =
              driver.allowedOwnerChatIds.size === 0 ||
              driver.allowedOwnerChatIds.has(input.conversationId);
          } else if (isPairedSender) {
            verifiedOwner = await ownerPairing.isPairedOwnerConversation(
              input.channelId,
              input.senderId,
              input.conversationId,
            );
          }
        } else if (isStaticOwnerUser) {
          verifiedOwner =
            driver.allowedOwnerChatIds.size === 0 ||
            input.conversationId !== input.senderId ||
            driver.allowedOwnerChatIds.has(input.conversationId);
        } else {
          verifiedOwner = isPairedSender;
        }
      } else {
        const pairedSender = await ownerPairing.isOwnerPaired(input.channelId, input.senderId);
        const staticOwner =
          driver?.kind === "whatsapp-agent" &&
          (driver.allowedOwnerSenderIds.size === 0 ||
            driver.allowedOwnerSenderIds.has(input.senderId));
        verifiedOwner = pairedSender || staticOwner;
      }

      // Never upgrade a message that already claims `external_untrusted` or inherits `external_untrusted`.
      const verifiedTier: ChannelTrustTier = verifiedOwner
        ? "owner_verified"
        : "external_untrusted";
      const claimedTier: ChannelTrustTier = input.claimedTrustTier ?? verifiedTier;
      const baseTier = propagateTrustTier(verifiedTier, claimedTier);
      const effectiveTier =
        input.parentTrustTier !== undefined
          ? propagateTrustTier(input.parentTrustTier, baseTier)
          : baseTier;

      return {
        allowed: true,
        trustTier: effectiveTier,
        capabilityCeiling: effectiveTier === "owner_verified" ? "owner-routed" : "read-triage-only",
      };
    };

    const routeUnifiedInbound = async (
      message: LiveBridgeNormalizedInboundMessage,
      parentTrustTier?: ChannelTrustTier,
    ): Promise<void> => {
      // Transitive least-trust propagation (never upgrades `external_untrusted`).
      const baseTier: ChannelTrustTier =
        message.trustTier === "owner_verified" && message.capabilityCeiling === "owner-routed"
          ? "owner_verified"
          : "external_untrusted";
      const effectiveTrustTier =
        parentTrustTier !== undefined ? propagateTrustTier(parentTrustTier, baseTier) : baseTier;
      const effectiveCeiling: ByoCapabilityCeiling =
        effectiveTrustTier === "owner_verified" ? "owner-routed" : "read-triage-only";
      const capabilities = buildByoCapabilityRestrictions(effectiveCeiling, effectiveTrustTier);

      // Post-coalesce host-approval spoof guard (catches split-burst attempts across ALL 4 drivers).
      if (isSpoofedHostApprovalDirective(message.text)) {
        const refusal = refuseHostApprovalForKind({
          channelId: message.channelId,
          channelKind: message.channelKind,
          trustTier: effectiveTrustTier,
        });
        recordAudit({
          eventType: "host_approval_refused",
          channelId: message.channelId,
          channelKind: message.channelKind,
          senderId: message.senderId,
          conversationId: message.conversationId,
          trustTier: effectiveTrustTier,
          capabilityCeiling: effectiveCeiling,
          reason: refusal.reason,
          routeTargetKind: message.routeTarget.kind,
        });
        if (effectiveTrustTier === "owner_verified" && drivers.has(message.channelId)) {
          await sendOutboundInternal({
            channelId: message.channelId,
            conversationId: message.conversationId,
            ...(message.topicId !== undefined ? { topicId: message.topicId } : {}),
            ...(message.threadKey !== undefined ? { threadKey: message.threadKey } : {}),
            replyToExternalMessageId: message.externalMessageId,
            text: refusal.error.message,
            sourceRouteTarget: message.routeTarget,
          }).catch(() => undefined);
        }
        return;
      }

      // Apply breakout-resistant untrusted-data framing via trustBoundary for every non-owner/untrusted turn.
      const untrustedWrapped = effectiveTrustTier === "external_untrusted";
      const routedText = untrustedWrapped
        ? wrapUntrustedInboundContent(message.text, {
            channelId: message.channelId,
            channelKind: message.channelKind as unknown as ExternalChannelKind,
            senderId: message.senderId,
            conversationId: message.conversationId,
            topicId: message.topicId,
          })
        : message.text;

      const baseContext: Omit<LiveBridgeRoutedContext, "resolvedThreadId"> = {
        channelId: message.channelId,
        channelKind: message.channelKind,
        ...(message.workspaceOrGuildId !== undefined
          ? { workspaceOrGuildId: message.workspaceOrGuildId }
          : {}),
        conversationId: message.conversationId,
        ...(message.parentChannelId !== undefined
          ? { parentChannelId: message.parentChannelId }
          : {}),
        ...(message.topicId !== undefined ? { topicId: message.topicId } : {}),
        ...(message.threadKey !== undefined ? { threadKey: message.threadKey } : {}),
        senderId: message.senderId,
        ...(message.senderDisplayName !== undefined
          ? { senderDisplayName: message.senderDisplayName }
          : {}),
        trustTier: effectiveTrustTier,
        capabilityCeiling: effectiveCeiling,
        capabilities,
        hostApprovalsAllowed: false,
        untrustedWrapped,
        sourceMessageIds: message.coalescedMessageIds,
        routeTarget: message.routeTarget,
      };

      const resolvedThreadId = await resolveTargetThreadId(message.routeTarget, baseContext);
      const context: LiveBridgeRoutedContext = {
        ...baseContext,
        ...(resolvedThreadId !== undefined ? { resolvedThreadId } : {}),
      };

      const normalizedMessage: LiveBridgeNormalizedInboundMessage = {
        ...message,
        trustTier: effectiveTrustTier,
        capabilityCeiling: effectiveCeiling,
      };

      // Non-owners are ALWAYS capped to `approval-required` + `plan` (read-triage-only);
      // computer control is NEVER granted from external channels.
      const recommendedRuntimeMode: RuntimeMode =
        effectiveCeiling === "read-triage-only"
          ? "approval-required"
          : (options.ownerDefaultRuntimeMode ?? "approval-required");
      const recommendedInteractionMode: "plan" | "default" =
        effectiveCeiling === "read-triage-only" ? "plan" : "default";

      let dispatchOutput: LiveBridgeInboundDispatchOutput | void = undefined;
      if (options.dispatcher) {
        dispatchOutput = await options.dispatcher({
          message: normalizedMessage,
          routedText,
          context,
          recommendedRuntimeMode,
          recommendedInteractionMode,
          enableComputerControl: false,
        });
      } else if (options.orchestrationEngine && resolvedThreadId !== undefined) {
        const command: OrchestrationCommand = {
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe(
            `extchan:${message.channelId}:${message.externalMessageId}:${now()}`,
          ),
          threadId: resolvedThreadId,
          message: {
            messageId: MessageId.makeUnsafe(`extmsg_${randomUUID()}`),
            role: "user",
            text: routedText,
            attachments: [],
          },
          enableComputerControl: false,
          dispatchMode: "queue",
          dispatchOrigin: "agent",
          runtimeMode: recommendedRuntimeMode,
          interactionMode: recommendedInteractionMode,
          createdAt: new Date(now()).toISOString(),
        };
        await Effect.runPromise(options.orchestrationEngine.dispatch(command));
        dispatchOutput = {
          threadId: resolvedThreadId,
          pendingAsyncReply: true,
        };
      }

      const correlatedThreadId = dispatchOutput?.threadId ?? resolvedThreadId;

      recordAudit({
        eventType: "inbound_dispatched",
        channelId: message.channelId,
        channelKind: message.channelKind,
        senderId: message.senderId,
        conversationId: message.conversationId,
        trustTier: effectiveTrustTier,
        capabilityCeiling: effectiveCeiling,
        routeTargetKind: message.routeTarget.kind,
        ...(correlatedThreadId !== undefined ? { threadId: correlatedThreadId } : {}),
      });

      const replyText = dispatchOutput?.replyText?.trim();
      if (replyText && replyText.length > 0 && drivers.has(message.channelId)) {
        await sendOutboundInternal({
          channelId: message.channelId,
          conversationId: message.conversationId,
          ...(message.topicId !== undefined ? { topicId: message.topicId } : {}),
          ...(message.threadKey !== undefined ? { threadKey: message.threadKey } : {}),
          replyToExternalMessageId: message.externalMessageId,
          text: replyText,
          sourceRouteTarget: message.routeTarget,
        });
      } else if (
        correlatedThreadId !== undefined &&
        drivers.has(message.channelId) &&
        dispatchOutput?.pendingAsyncReply !== false
      ) {
        registerPendingReply({
          correlationId: `rep_${randomUUID()}`,
          threadId: correlatedThreadId,
          ...(dispatchOutput?.turnId !== undefined ? { turnId: dispatchOutput.turnId } : {}),
          channelId: message.channelId,
          channelKind: message.channelKind,
          conversationId: message.conversationId,
          ...(message.topicId !== undefined ? { topicId: message.topicId } : {}),
          ...(message.threadKey !== undefined ? { threadKey: message.threadKey } : {}),
          replyToExternalMessageId: message.externalMessageId,
          sourceRouteTarget: message.routeTarget,
          trustTier: effectiveTrustTier,
          capabilityCeiling: effectiveCeiling,
          createdAt: new Date(now()).toISOString(),
        });
      }
    };

    const handleByoEnvelope = async (envelope: ByoRoutedInboundEnvelope): Promise<void> => {
      const normalized: LiveBridgeNormalizedInboundMessage = {
        channelId: envelope.message.channelId,
        channelKind: envelope.message.channelKind,
        externalMessageId: envelope.message.externalMessageId,
        ...(envelope.message.workspaceOrGuildId !== undefined
          ? { workspaceOrGuildId: envelope.message.workspaceOrGuildId }
          : {}),
        conversationId: envelope.message.conversationId,
        ...(envelope.message.parentChannelId !== undefined
          ? { parentChannelId: envelope.message.parentChannelId }
          : {}),
        ...(envelope.message.threadKey !== undefined
          ? { threadKey: envelope.message.threadKey }
          : {}),
        senderId: envelope.message.senderId,
        ...(envelope.message.senderDisplayName !== undefined
          ? { senderDisplayName: envelope.message.senderDisplayName }
          : {}),
        text: envelope.message.text,
        receivedAt: envelope.message.receivedAt,
        trustTier: envelope.context.trustTier,
        capabilityCeiling: envelope.context.capabilityCeiling,
        routeTarget: envelope.message.routeTarget,
        coalescedMessageIds: envelope.context.sourceMessageIds,
      };
      await routeUnifiedInbound(normalized);
    };

    const coalescer = new MessageCoalescer({
      rootDir,
      now,
      ...(options.coalesceWindowMs !== undefined
        ? { coalesceWindowMs: options.coalesceWindowMs }
        : {}),
      ...(options.maxBurstMessages !== undefined
        ? { maxBurstMessages: options.maxBurstMessages }
        : {}),
      ...(options.maxBurstChars !== undefined ? { maxBurstChars: options.maxBurstChars } : {}),
      ...(options.maxDedupEntries !== undefined
        ? { maxDedupEntries: options.maxDedupEntries }
        : {}),
      ...(options.dedupTtlMs !== undefined ? { dedupTtlMs: options.dedupTtlMs } : {}),
      onFlush: async (merged: ExternalInboundMessage) => {
        const messageIds = merged.coalescedMessageIds ?? [merged.externalMessageId];
        let combinedParentTier: ChannelTrustTier | undefined;
        let combinedIsDirectMessage: boolean | undefined;
        let firstMeta: PendingCoalescedMeta | undefined;

        for (const msgId of messageIds) {
          const metaKey = `${merged.channelId}:${msgId}`;
          const meta = pendingMetaByMsgKey.get(metaKey);
          pendingMetaByMsgKey.delete(metaKey);
          if (meta) {
            firstMeta ??= meta;
            if (meta.parentTrustTier !== undefined) {
              combinedParentTier =
                combinedParentTier === undefined
                  ? meta.parentTrustTier
                  : propagateTrustTier(combinedParentTier, meta.parentTrustTier);
            }
            if (meta.isDirectMessage !== undefined) {
              combinedIsDirectMessage =
                combinedIsDirectMessage === undefined
                  ? meta.isDirectMessage
                  : combinedIsDirectMessage && meta.isDirectMessage;
            }
          }
        }

        const effectiveChannelKind: LiveBridgeChannelKind =
          firstMeta?.channelKind ?? merged.channelKind;

        const classification = await classifyTrustTierForInbound({
          channelId: merged.channelId,
          channelKind: effectiveChannelKind,
          ...(firstMeta?.workspaceOrGuildId !== undefined
            ? { workspaceOrGuildId: firstMeta.workspaceOrGuildId }
            : {}),
          conversationId: merged.conversationId,
          ...(firstMeta?.parentChannelId !== undefined
            ? { parentChannelId: firstMeta.parentChannelId }
            : {}),
          senderId: merged.senderId,
          ...(combinedIsDirectMessage !== undefined
            ? { isDirectMessage: combinedIsDirectMessage }
            : {}),
          claimedTrustTier: merged.trustTier,
          ...(combinedParentTier !== undefined ? { parentTrustTier: combinedParentTier } : {}),
        });

        if (!classification.allowed) {
          recordAudit({
            eventType: "inbound_dropped",
            channelId: merged.channelId,
            channelKind: effectiveChannelKind,
            senderId: merged.senderId,
            conversationId: merged.conversationId,
            reason: classification.reason,
          });
          return;
        }

        if (isByoKind(effectiveChannelKind)) {
          const byoMessage: ByoInboundMessage = {
            channelId: merged.channelId,
            channelKind: effectiveChannelKind,
            externalMessageId: merged.externalMessageId,
            ...(firstMeta?.workspaceOrGuildId !== undefined
              ? { workspaceOrGuildId: firstMeta.workspaceOrGuildId }
              : {}),
            conversationId: merged.conversationId,
            ...(firstMeta?.parentChannelId !== undefined
              ? { parentChannelId: firstMeta.parentChannelId }
              : {}),
            ...(firstMeta?.threadKey !== undefined ? { threadKey: firstMeta.threadKey } : {}),
            senderId: merged.senderId,
            ...(merged.senderDisplayName !== undefined
              ? { senderDisplayName: merged.senderDisplayName }
              : {}),
            text: merged.text,
            receivedAt: merged.receivedAt,
            trustTier: classification.trustTier,
            capabilityCeiling: classification.capabilityCeiling,
            routeTarget: merged.routeTarget,
            coalescedMessageIds: messageIds,
          };
          const preparedByo = prepareByoRoutedInboundEnvelope(byoMessage, combinedParentTier);
          await handleByoEnvelope(preparedByo);
          return;
        }

        const prepared = prepareRoutedInboundEnvelope(
          {
            ...merged,
            trustTier: classification.trustTier,
          },
          combinedParentTier,
        );

        const normalized: LiveBridgeNormalizedInboundMessage = {
          channelId: merged.channelId,
          channelKind: effectiveChannelKind,
          externalMessageId: merged.externalMessageId,
          conversationId: merged.conversationId,
          ...(merged.topicId !== undefined ? { topicId: merged.topicId } : {}),
          senderId: merged.senderId,
          ...(merged.senderDisplayName !== undefined
            ? { senderDisplayName: merged.senderDisplayName }
            : {}),
          text: merged.text,
          receivedAt: merged.receivedAt,
          trustTier: prepared.context.trustTier,
          capabilityCeiling:
            prepared.context.trustTier === "owner_verified" ? "owner-routed" : "read-triage-only",
          routeTarget: merged.routeTarget,
          coalescedMessageIds: prepared.context.sourceMessageIds,
        };
        await routeUnifiedInbound(normalized, combinedParentTier);
      },
    });

    const dispatchRecapAlertInternal = async (
      input: LiveBridgeDispatchRecapAlertInput,
    ): Promise<LiveBridgeOutboundResult> => {
      const entry = getDriverOrFail(input.channelId);
      const formatted = formatChatRecapOutboundAlert(input.recap, {
        ...(input.threadTitle !== undefined ? { threadTitle: input.threadTitle } : {}),
        ...(input.targetLabel !== undefined ? { targetLabel: input.targetLabel } : {}),
        ...(input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {}),
      });
      try {
        const sent = await sendOutboundInternal({
          channelId: input.channelId,
          conversationId: input.conversationId,
          ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
          ...(input.threadKey !== undefined ? { threadKey: input.threadKey } : {}),
          text: formatted.text,
          recapId: input.recap.id,
          preRedacted: formatted.redacted,
          ...(input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {}),
        });
        recordAudit({
          eventType: "recap_alert_sent",
          channelId: input.channelId,
          channelKind: entry.kind,
          conversationId: input.conversationId,
          threadId: input.recap.threadId,
          chunksSent: sent.chunksSent,
          redacted: sent.redacted,
        });
        return sent;
      } catch (error) {
        recordAudit({
          eventType: "recap_alert_failed",
          channelId: input.channelId,
          channelKind: entry.kind,
          conversationId: input.conversationId,
          threadId: input.recap.threadId,
          reason: redactOutboundError(error, entry.secrets),
        });
        throw error;
      }
    };

    const handleChatRecapStreamEvent = (event: ChatRecapStreamEvent): Effect.Effect<void> => {
      if (event.type === "snapshot") {
        // Seed existing recap IDs so reconnecting to the live stream does not re-alert history.
        for (const existing of event.recaps) {
          rememberSeenRecap(existing.id);
        }
        return Effect.void;
      }
      if (event.type !== "recap-added") {
        return Effect.void;
      }
      if (!rememberSeenRecap(event.recap.id)) {
        return Effect.void;
      }
      const matchingRoutes = compiledRecapAlertRoutes.filter(
        (compiled) =>
          drivers.has(compiled.route.channelId) && matchesCompiledRecapRoute(compiled, event.recap),
      );
      if (matchingRoutes.length === 0) {
        return Effect.void;
      }
      return Effect.forEach(
        matchingRoutes,
        ({ route }) =>
          Effect.tryPromise({
            try: () =>
              dispatchRecapAlertInternal({
                channelId: route.channelId,
                conversationId: route.conversationId,
                ...(route.topicId !== undefined ? { topicId: route.topicId } : {}),
                ...(route.threadKey !== undefined ? { threadKey: route.threadKey } : {}),
                ...(route.targetLabel !== undefined ? { targetLabel: route.targetLabel } : {}),
                recap: event.recap,
              }),
            catch: toExternalChannelError,
          }).pipe(Effect.catch(() => Effect.void)),
        { discard: true },
      );
    };

    const stopInternal = Effect.gen(function* () {
      started = false;
      if (recapFiber !== null) {
        const activeFiber = recapFiber;
        recapFiber = null;
        yield* Fiber.interrupt(activeFiber);
      }
      yield* Effect.promise(async () => {
        await Promise.all([...drivers.values()].map((entry) => entry.driver.stop()));
        await coalescer.dispose();
        pendingMetaByMsgKey.clear();
        pendingRepliesByThread.clear();
        activePendingReplies.clear();
        pendingReplyFifo.length = 0;
        pendingReplyFifoHead = 0;
      });
    });

    yield* Effect.addFinalizer(() =>
      stopInternal.pipe(
        Effect.andThen(
          Effect.sync(() => {
            drivers.clear();
            seenRecapIds.clear();
          }),
        ),
      ),
    );

    const effectiveByoGate = (
      override?: ByoChannelFeatureGateOptions,
    ): ByoChannelFeatureGateOptions | undefined => {
      if (!override && !options.featureGate) return undefined;
      return {
        ...(options.featureGate?.flavor !== undefined
          ? { flavor: options.featureGate.flavor }
          : {}),
        ...(options.featureGate?.bundleId !== undefined
          ? { bundleId: options.featureGate.bundleId }
          : {}),
        ...(options.featureGate?.enabled !== undefined
          ? { enabled: options.featureGate.enabled }
          : {}),
        ...(override?.flavor !== undefined ? { flavor: override.flavor } : {}),
        ...(override?.bundleId !== undefined ? { bundleId: override.bundleId } : {}),
        ...(override?.enabled !== undefined ? { enabled: override.enabled } : {}),
      };
    };

    return {
      enabled: true,
      rootDir,

      registerTelegramChannel: (input) =>
        Effect.tryPromise({
          try: async () => {
            const existing = drivers.get(input.channelId);
            if (existing) {
              await existing.driver.stop();
            }
            const driver = new TelegramLongPollDriver({
              channelId: input.channelId,
              botToken: input.botToken,
              rootDir,
              ownerPairing,
              now,
              ...(input.apiOrigin !== undefined ? { apiOrigin: input.apiOrigin } : {}),
              ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
              ...(input.sleep !== undefined ? { sleep: input.sleep } : {}),
              ...(input.pollTimeoutSeconds !== undefined
                ? { pollTimeoutSeconds: input.pollTimeoutSeconds }
                : {}),
              ...(input.baseBackoffMs !== undefined ? { baseBackoffMs: input.baseBackoffMs } : {}),
              ...(input.maxBackoffMs !== undefined ? { maxBackoffMs: input.maxBackoffMs } : {}),
              ...(input.allowedOwnerUserIds !== undefined
                ? { allowedOwnerUserIds: input.allowedOwnerUserIds }
                : {}),
              ...(input.allowedOwnerChatIds !== undefined
                ? { allowedOwnerChatIds: input.allowedOwnerChatIds }
                : {}),
              ...(input.allowedGroupChatIds !== undefined
                ? { allowedGroupChatIds: input.allowedGroupChatIds }
                : {}),
              ...(input.topicRoutes !== undefined ? { topicRoutes: input.topicRoutes } : {}),
              ...(input.defaultForumRouteTarget !== undefined
                ? { defaultForumRouteTarget: input.defaultForumRouteTarget }
                : {}),
              onDroppedMessage: (event) => {
                recordAudit({
                  eventType:
                    event.reason === "host_approval_spoof"
                      ? "host_approval_refused"
                      : "inbound_dropped",
                  channelId: event.channelId,
                  channelKind: "telegram",
                  senderId: event.senderId,
                  conversationId: event.conversationId,
                  reason: event.reason,
                });
                input.onDroppedMessage?.(event);
              },
              onPairingAttempt: (event) => {
                if (event.result.ok) {
                  recordAudit({
                    eventType: "pairing_redeemed",
                    channelId: event.channelId,
                    channelKind: "telegram",
                    senderId: event.senderId,
                    conversationId: event.conversationId,
                    trustTier: "owner_verified",
                    capabilityCeiling: "owner-routed",
                  });
                }
                input.onPairingAttempt?.(event);
              },
              onInboundMessage: async (message) => {
                await coalescer.ingest(message);
              },
            });
            drivers.set(input.channelId, {
              kind: "telegram",
              driver,
              allowedOwnerUserIds: normalizeIdSet(input.allowedOwnerUserIds),
              allowedOwnerChatIds: normalizeIdSet(input.allowedOwnerChatIds),
              secrets: [input.botToken],
            });
          },
          catch: toExternalChannelError,
        }),

      registerWhatsAppAgentChannel: (input) =>
        Effect.tryPromise({
          try: async () => {
            const existing = drivers.get(input.channelId);
            if (existing) {
              await existing.driver.stop();
            }
            const driver = new WhatsAppAgentLongPollDriver({
              channelId: input.channelId,
              rootDir,
              now,
              ...(input.apiBaseUrl !== undefined ? { apiBaseUrl: input.apiBaseUrl } : {}),
              ...(input.initialApiKeys !== undefined
                ? { initialApiKeys: input.initialApiKeys }
                : {}),
              ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
              ...(input.sleep !== undefined ? { sleep: input.sleep } : {}),
              ...(input.pollTimeoutSeconds !== undefined
                ? { pollTimeoutSeconds: input.pollTimeoutSeconds }
                : {}),
              ...(input.baseBackoffMs !== undefined ? { baseBackoffMs: input.baseBackoffMs } : {}),
              ...(input.maxBackoffMs !== undefined ? { maxBackoffMs: input.maxBackoffMs } : {}),
              ...(input.allowedOwnerSenderIds !== undefined
                ? { allowedOwnerSenderIds: input.allowedOwnerSenderIds }
                : {}),
              ...(input.conversationRoutes !== undefined
                ? { conversationRoutes: input.conversationRoutes }
                : {}),
              onDroppedMessage: (event) => {
                recordAudit({
                  eventType:
                    event.reason === "host_approval_spoof"
                      ? "host_approval_refused"
                      : "inbound_dropped",
                  channelId: event.channelId,
                  channelKind: "whatsapp-agent",
                  senderId: event.senderId,
                  conversationId: event.conversationId,
                  reason: event.reason,
                });
                input.onDroppedMessage?.(event);
              },
              onInboundMessage: async (message) => {
                await coalescer.ingest(message);
              },
            });
            await driver.ensureInitialized();
            drivers.set(input.channelId, {
              kind: "whatsapp-agent",
              driver,
              allowedOwnerSenderIds: normalizeIdSet(input.allowedOwnerSenderIds),
              secrets: (input.initialApiKeys ?? []).map((item) => item.apiKey),
            });
          },
          catch: toExternalChannelError,
        }),

      registerSlackChannel: (input) =>
        Effect.tryPromise({
          try: async () => {
            const gate = effectiveByoGate(input.featureGate);
            if (!isByoSlackDiscordChannelsEnabled(gate)) {
              throw new ExternalChannelError({
                code: "FEATURE_DISABLED",
                message: "BYO Slack channel is disabled on this Qooqi build.",
              });
            }
            const existing = drivers.get(input.channelId);
            if (existing) {
              await existing.driver.stop();
            }
            const driver = new SlackSocketModeDriver({
              ...input,
              rootDir: buildDriverSubdir(rootDir, input.channelId),
              featureGate: gate,
              now: input.now ?? now,
              coalesceWindowMs: input.coalesceWindowMs ?? options.coalesceWindowMs ?? 0,
              onDroppedMessage: (event) => {
                recordAudit({
                  eventType:
                    event.reason === "host_approval_spoof"
                      ? "host_approval_refused"
                      : "inbound_dropped",
                  channelId: event.channelId,
                  channelKind: "slack",
                  senderId: event.senderId,
                  conversationId: event.conversationId,
                  reason: event.reason,
                });
                input.onDroppedMessage?.(event);
              },
              onInboundMessage: handleByoEnvelope,
            });
            drivers.set(input.channelId, {
              kind: "slack",
              driver,
              compiledAllowlist: compileByoChannelAllowlist(input.allowlist),
              secrets: [input.appToken, input.botToken],
            });
          },
          catch: toExternalChannelError,
        }),

      registerDiscordChannel: (input) =>
        Effect.tryPromise({
          try: async () => {
            const gate = effectiveByoGate(input.featureGate);
            if (!isByoSlackDiscordChannelsEnabled(gate)) {
              throw new ExternalChannelError({
                code: "FEATURE_DISABLED",
                message: "BYO Discord channel is disabled on this Qooqi build.",
              });
            }
            const existing = drivers.get(input.channelId);
            if (existing) {
              await existing.driver.stop();
            }
            const driver = new DiscordGatewayDriver({
              ...input,
              rootDir: buildDriverSubdir(rootDir, input.channelId),
              featureGate: gate,
              now: input.now ?? now,
              coalesceWindowMs: input.coalesceWindowMs ?? options.coalesceWindowMs ?? 0,
              onDroppedMessage: (event) => {
                recordAudit({
                  eventType:
                    event.reason === "host_approval_spoof"
                      ? "host_approval_refused"
                      : "inbound_dropped",
                  channelId: event.channelId,
                  channelKind: "discord",
                  senderId: event.senderId,
                  conversationId: event.conversationId,
                  reason: event.reason,
                });
                input.onDroppedMessage?.(event);
              },
              onInboundMessage: handleByoEnvelope,
            });
            drivers.set(input.channelId, {
              kind: "discord",
              driver,
              compiledAllowlist: compileByoChannelAllowlist(input.allowlist),
              secrets: [input.botToken],
            });
          },
          catch: toExternalChannelError,
        }),

      issueOwnerPairingChallenge: (input) =>
        Effect.tryPromise({
          try: () => ownerPairing.issueChallenge(input),
          catch: toExternalChannelError,
        }),

      verifyOwnerPairingCode: (input) =>
        Effect.tryPromise({
          try: async () => {
            const result = await ownerPairing.verifyAndRedeem(input);
            if (result.ok) {
              recordAudit({
                eventType: "pairing_redeemed",
                channelId: input.channelId,
                channelKind: input.channelKind,
                senderId: input.senderId,
                conversationId: input.conversationId,
                trustTier: "owner_verified",
                capabilityCeiling: "owner-routed",
              });
            }
            return result;
          },
          catch: toExternalChannelError,
        }),

      listOwnerPairingChallenges: (channelId) =>
        Effect.tryPromise({
          try: () => ownerPairing.listChallenges(channelId),
          catch: toExternalChannelError,
        }),

      listPairedOwners: (channelId) =>
        Effect.tryPromise({
          try: () => ownerPairing.listPairedOwners(channelId),
          catch: toExternalChannelError,
        }),

      unpairOwner: (channelId, senderId) =>
        Effect.tryPromise({
          try: () => ownerPairing.unpairOwner(channelId, senderId),
          catch: toExternalChannelError,
        }),

      start: () =>
        Effect.gen(function* () {
          if (started) return;
          started = true;
          const startedDrivers: RegisteredBridgeDriver[] = [];
          yield* Effect.tryPromise({
            try: async () => {
              try {
                for (const entry of drivers.values()) {
                  if (entry.kind === "telegram" || entry.kind === "whatsapp-agent") {
                    entry.driver.start();
                  } else {
                    await entry.driver.start();
                  }
                  startedDrivers.push(entry);
                }
              } catch (error) {
                started = false;
                await Promise.all(
                  startedDrivers.map((entry) => entry.driver.stop().catch(() => undefined)),
                );
                throw error;
              }
            },
            catch: toExternalChannelError,
          });

          if (
            options.chatRecapService &&
            compiledRecapAlertRoutes.length > 0 &&
            recapFiber === null
          ) {
            const recapStream = options.chatRecapService.streamEvents().pipe(
              Stream.runForEach((event) => handleChatRecapStreamEvent(event)),
              Effect.catch(() => Effect.void),
            );
            recapFiber = yield* Effect.forkDetach(recapStream);
          }
        }),

      stop: () => stopInternal,

      pollChannelOnce: (channelId) =>
        Effect.tryPromise({
          try: async () => {
            const entry = getDriverOrFail(channelId);
            if (entry.kind === "telegram") {
              const result = await entry.driver.pollOnce();
              return { channelId, channelKind: "telegram" as const, result };
            }
            if (entry.kind === "whatsapp-agent") {
              const result = await entry.driver.pollOnce();
              return { channelId, channelKind: "whatsapp-agent" as const, result };
            }
            throw new ExternalChannelError({
              code: "INVALID_CONFIG",
              message: `Channel "${channelId}" (${entry.kind}) uses WebSocket transport and does not support pollChannelOnce.`,
            });
          },
          catch: toExternalChannelError,
        }),

      flushPendingMessages: () =>
        Effect.tryPromise({
          try: async () => {
            let total = await coalescer.flushAll();
            for (const entry of drivers.values()) {
              if (entry.kind === "slack" || entry.kind === "discord") {
                total += await entry.driver.flushPendingMessages();
              }
            }
            return total;
          },
          catch: toExternalChannelError,
        }),

      ingestInboundMessage: (input) =>
        Effect.tryPromise({
          try: async () => {
            const trimmedText = input.text.trim();
            if (trimmedText.length === 0) {
              recordAudit({
                eventType: "inbound_dropped",
                channelId: input.channelId,
                channelKind: input.channelKind,
                senderId: input.senderId,
                conversationId: input.conversationId,
                reason: "empty_message",
              });
              return { accepted: false, duplicate: false, flushed: false };
            }

            if (input.isBot === true) {
              recordAudit({
                eventType: "inbound_dropped",
                channelId: input.channelId,
                channelKind: input.channelKind,
                senderId: input.senderId,
                conversationId: input.conversationId,
                reason: "bot_sender" satisfies ByoDropReason,
              });
              return { accepted: false, duplicate: false, flushed: false };
            }

            const classification = await classifyTrustTierForInbound(input);
            if (!classification.allowed) {
              recordAudit({
                eventType: "inbound_dropped",
                channelId: input.channelId,
                channelKind: input.channelKind,
                senderId: input.senderId,
                conversationId: input.conversationId,
                reason: classification.reason,
              });
              return { accepted: false, duplicate: false, flushed: false };
            }

            // Pre-coalesce spoofed host-approval refusal (with explicit audit log).
            if (isSpoofedHostApprovalDirective(trimmedText)) {
              const refusal = refuseHostApprovalForKind({
                channelId: input.channelId,
                channelKind: input.channelKind,
                trustTier: classification.trustTier,
              });
              recordAudit({
                eventType: "host_approval_refused",
                channelId: input.channelId,
                channelKind: input.channelKind,
                senderId: input.senderId,
                conversationId: input.conversationId,
                trustTier: classification.trustTier,
                capabilityCeiling: classification.capabilityCeiling,
                reason: refusal.reason,
                routeTargetKind: input.routeTarget.kind,
              });
              if (classification.trustTier === "owner_verified" && drivers.has(input.channelId)) {
                await sendOutboundInternal({
                  channelId: input.channelId,
                  conversationId: input.conversationId,
                  ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
                  ...(input.threadKey !== undefined ? { threadKey: input.threadKey } : {}),
                  replyToExternalMessageId: input.externalMessageId,
                  text: refusal.error.message,
                  sourceRouteTarget: input.routeTarget,
                }).catch(() => undefined);
              }
              return { accepted: false, duplicate: false, flushed: false };
            }

            const metaKey = `${input.channelId}:${input.externalMessageId}`;
            const previousMeta = pendingMetaByMsgKey.get(metaKey);
            setBoundedMapEntry(
              pendingMetaByMsgKey,
              metaKey,
              {
                channelKind: input.channelKind,
                ...(input.workspaceOrGuildId !== undefined
                  ? { workspaceOrGuildId: input.workspaceOrGuildId }
                  : {}),
                ...(input.parentChannelId !== undefined
                  ? { parentChannelId: input.parentChannelId }
                  : {}),
                ...(input.threadKey !== undefined ? { threadKey: input.threadKey } : {}),
                ...(input.isDirectMessage !== undefined
                  ? { isDirectMessage: input.isDirectMessage }
                  : {}),
                ...(input.parentTrustTier !== undefined
                  ? { parentTrustTier: input.parentTrustTier }
                  : {}),
              },
              MAX_PENDING_COALESCED_META,
            );

            let ingestResult: IngestMessageResult;
            try {
              ingestResult = await coalescer.ingest({
                channelId: input.channelId,
                channelKind: input.channelKind as unknown as ExternalChannelKind,
                externalMessageId: input.externalMessageId,
                conversationId: input.conversationId,
                senderId: input.senderId,
                ...(input.senderDisplayName !== undefined
                  ? { senderDisplayName: input.senderDisplayName }
                  : {}),
                ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
                text: trimmedText,
                receivedAt: input.receivedAt,
                trustTier: classification.trustTier,
                routeTarget: input.routeTarget,
              });
            } catch (error) {
              if (previousMeta !== undefined) {
                pendingMetaByMsgKey.set(metaKey, previousMeta);
              } else {
                pendingMetaByMsgKey.delete(metaKey);
              }
              throw error;
            }

            if (ingestResult.duplicate || !ingestResult.accepted) {
              if (previousMeta !== undefined) {
                pendingMetaByMsgKey.set(metaKey, previousMeta);
              } else {
                pendingMetaByMsgKey.delete(metaKey);
              }
              if (ingestResult.duplicate) {
                recordAudit({
                  eventType: "inbound_dropped",
                  channelId: input.channelId,
                  channelKind: input.channelKind,
                  senderId: input.senderId,
                  conversationId: input.conversationId,
                  reason: "duplicate_message",
                });
              }
            }

            return ingestResult;
          },
          catch: toExternalChannelError,
        }),

      sendOutboundMessage: (input) =>
        Effect.tryPromise({
          try: () => sendOutboundInternal(input),
          catch: toExternalChannelError,
        }),

      settleOutboundReply: (input) =>
        Effect.tryPromise({
          try: async () => {
            const correlation = takePendingReply(input.threadId, input.turnId);
            if (!correlation) {
              return null;
            }
            return sendOutboundInternal({
              channelId: correlation.channelId,
              conversationId: correlation.conversationId,
              ...(correlation.topicId !== undefined ? { topicId: correlation.topicId } : {}),
              ...(correlation.threadKey !== undefined ? { threadKey: correlation.threadKey } : {}),
              ...(correlation.replyToExternalMessageId !== undefined
                ? { replyToExternalMessageId: correlation.replyToExternalMessageId }
                : {}),
              text: input.replyText,
              sourceRouteTarget: correlation.sourceRouteTarget,
              ...(input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {}),
            });
          },
          catch: toExternalChannelError,
        }),

      dispatchChatRecapAlert: (input) =>
        Effect.tryPromise({
          try: () => dispatchRecapAlertInternal(input),
          catch: toExternalChannelError,
        }),

      dispatchChatRecapDigest: (input) =>
        Effect.tryPromise({
          try: async () => {
            const entry = getDriverOrFail(input.channelId);
            let sourceRecaps: readonly ChatRecap[];
            if (input.recaps !== undefined) {
              sourceRecaps = input.recaps;
            } else if (options.chatRecapService) {
              const listed = await Effect.runPromise(
                options.chatRecapService.list(
                  input.limit !== undefined ? { limit: input.limit } : {},
                ),
              );
              sourceRecaps = listed.recaps;
            } else {
              sourceRecaps = [];
            }

            const filtered =
              input.needsYouOnly === true
                ? sourceRecaps.filter((item) => item.needsYou)
                : sourceRecaps;
            if (filtered.length === 0) {
              return null;
            }

            const formatted = formatRecapDigestText(filtered, {
              ...(input.heading !== undefined ? { heading: input.heading } : {}),
              ...(input.targetLabel !== undefined ? { targetLabel: input.targetLabel } : {}),
              ...(input.threadTitles !== undefined ? { threadTitles: input.threadTitles } : {}),
              ...(input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {}),
            });

            const sent = await sendOutboundInternal({
              channelId: input.channelId,
              conversationId: input.conversationId,
              ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
              ...(input.threadKey !== undefined ? { threadKey: input.threadKey } : {}),
              text: formatted.text,
              preRedacted: formatted.redacted,
              ...(input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {}),
            });

            recordAudit({
              eventType: "recap_digest_sent",
              channelId: input.channelId,
              channelKind: entry.kind,
              conversationId: input.conversationId,
              chunksSent: sent.chunksSent,
              redacted: sent.redacted,
            });

            return sent;
          },
          catch: toExternalChannelError,
        }),

      assertCapabilityAllowed: (context, capability) =>
        Effect.suspend(() => {
          if (capability === "host_approval") {
            const refusal = refuseHostApprovalForKind({
              channelId: context.channelId,
              channelKind: context.channelKind,
              trustTier: context.trustTier,
            });
            recordAudit({
              eventType: "host_approval_refused",
              channelId: context.channelId,
              channelKind: context.channelKind,
              senderId: context.senderId,
              conversationId: context.conversationId,
              trustTier: context.trustTier,
              capabilityCeiling: context.capabilityCeiling,
              reason: refusal.reason,
              routeTargetKind: context.routeTarget.kind,
            });
            return Effect.fail(refusal.error);
          }

          // Re-derive ceiling from trustTier so tampered contexts can never escalate non-owners.
          const enforcedCeiling: ByoCapabilityCeiling =
            context.trustTier === "owner_verified" && context.capabilityCeiling === "owner-routed"
              ? "owner-routed"
              : "read-triage-only";

          if (!isByoCapabilityAllowed(enforcedCeiling, capability)) {
            recordAudit({
              eventType: "capability_denied",
              channelId: context.channelId,
              channelKind: context.channelKind,
              senderId: context.senderId,
              conversationId: context.conversationId,
              trustTier: context.trustTier,
              capabilityCeiling: enforcedCeiling,
              reason: `capability_${capability}_denied`,
              routeTargetKind: context.routeTarget.kind,
            });
            return Effect.fail(
              new ExternalChannelError({
                code: "UNAUTHORIZED_SENDER",
                message: `Capability "${capability}" is denied under external channel ceiling "${enforcedCeiling}".`,
              }),
            );
          }
          return Effect.void;
        }),

      settleExternalHostApproval: (input) =>
        Effect.suspend(() => {
          const refusal = refuseHostApprovalForKind(input);
          recordAudit({
            eventType: "host_approval_refused",
            channelId: input.channelId,
            channelKind: input.channelKind,
            ...(input.senderId !== undefined ? { senderId: input.senderId } : {}),
            ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
            trustTier: input.trustTier,
            capabilityCeiling:
              input.trustTier === "owner_verified" ? "owner-routed" : "read-triage-only",
            reason: refusal.reason,
            approvalRequestId: input.approvalRequestId,
          });
          return Effect.fail(refusal.error);
        }),

      createExternalChannelDispatcher: (): ExternalChannelDispatcher => async (input) => {
        const normalized: LiveBridgeNormalizedInboundMessage = {
          channelId: input.message.channelId,
          channelKind: input.message.channelKind,
          externalMessageId: input.message.externalMessageId,
          conversationId: input.message.conversationId,
          ...(input.message.topicId !== undefined ? { topicId: input.message.topicId } : {}),
          senderId: input.message.senderId,
          ...(input.message.senderDisplayName !== undefined
            ? { senderDisplayName: input.message.senderDisplayName }
            : {}),
          text: input.message.text,
          receivedAt: input.message.receivedAt,
          trustTier: input.context.trustTier,
          capabilityCeiling:
            input.context.trustTier === "owner_verified" ? "owner-routed" : "read-triage-only",
          routeTarget: input.message.routeTarget,
          coalescedMessageIds: input.context.sourceMessageIds,
        };
        await routeUnifiedInbound(normalized, input.context.trustTier);
        return undefined;
      },

      listDeliveryRecords: (channelId) =>
        Effect.tryPromise({
          try: () => coalescer.listDeliveryRecords(channelId),
          catch: toExternalChannelError,
        }),

      getAuditLog: () => Effect.sync(() => auditLog.toArray()),

      getPendingReplyCorrelations: () =>
        Effect.sync(() => {
          const out: LiveBridgePendingReplyCorrelation[] = [];
          for (const queue of pendingRepliesByThread.values()) {
            for (let i = queue.head; i < queue.items.length; i += 1) {
              const item = queue.items[i];
              if (item !== undefined && activePendingReplies.has(item.correlationId)) {
                out.push(item);
              }
            }
          }
          return out;
        }),

      getStatusSnapshot: () =>
        Effect.tryPromise({
          try: async () => {
            const channels: Array<
              | ExternalChannelStatusSnapshot
              | SlackSocketDriverStatusSnapshot
              | DiscordGatewayDriverStatusSnapshot
            > = [];
            for (const entry of drivers.values()) {
              if (entry.kind === "telegram" || entry.kind === "whatsapp-agent") {
                const pending = await coalescer.countPendingDeliveries(entry.driver.channelId);
                channels.push(await entry.driver.getStatusSnapshot(pending));
              } else {
                channels.push(entry.driver.getStatusSnapshot());
              }
            }
            return {
              enabled: true,
              started,
              recapSubscriptionActive: recapFiber !== null,
              pendingReplyCorrelations: countPendingCorrelations(),
              auditEventCount: auditLog.length,
              channels,
              capturedAt: new Date(now()).toISOString(),
            };
          },
          catch: toExternalChannelError,
        }),
    } satisfies LiveExternalChannelOrchestrationBridgeShape;
  });

export const makeLiveExternalChannelOrchestrationBridge = (
  options: MakeLiveExternalChannelBridgeOptions = {},
) =>
  Effect.gen(function* () {
    const rootDir =
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : options.qooqiHome !== undefined
          ? resolveExternalChannelsRootDir(options.qooqiHome)
          : path.join((yield* ServerConfig).stateDir, EXTERNAL_CHANNELS_DIR_NAME);
    return yield* buildScopedLiveOrchestrationBridge(rootDir, options);
  });

/**
 * Standalone scoped Effect Layer when `rootDir` or `qooqiHome` is supplied explicitly
 * (does not require `ServerConfig`).
 */
export const makeLiveExternalChannelOrchestrationBridgeLayer = (
  options: MakeLiveExternalChannelBridgeOptions &
    ({ readonly rootDir: string } | { readonly qooqiHome: string }),
): Layer.Layer<LiveExternalChannelOrchestrationBridge> =>
  Layer.effect(
    LiveExternalChannelOrchestrationBridge,
    buildScopedLiveOrchestrationBridge(
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : resolveExternalChannelsRootDir(options.qooqiHome!),
      options,
    ),
  );

/** Live layer wired to `ServerConfig` (`<stateDir>/external-channels`). */
export const LiveExternalChannelOrchestrationBridgeLive = Layer.effect(
  LiveExternalChannelOrchestrationBridge,
  makeLiveExternalChannelOrchestrationBridge(),
);
