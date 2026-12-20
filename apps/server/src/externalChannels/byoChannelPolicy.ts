// FILE: byoChannelPolicy.ts
// Purpose: Authoritative beta-feature gating (`byoSlackDiscordChannels`), fail-closed
//          workspace/guild + channel + user allowlist policy, strict non-owner
//          `read-triage-only` capability ceilings, structured drop audit counters,
//          trust-boundary wrapping helpers, and injectable WebSocket transport interface
//          shared by the BYO Slack Socket Mode and Discord Gateway v10 drivers.
// Layer: Server external channels security & policy

import type {
  ChannelTrustTier,
  ExternalChannelId,
  ExternalChannelKind,
  ExternalChannelRouteTarget,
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
import WsWebSocket, { type RawData } from "ws";

import { ExternalChannelError } from "./errors.ts";
import {
  type HostApprovalRefusal,
  isExternalHostApprovalAllowed,
  propagateTrustTier,
  rejectExternalHostApproval,
  wrapUntrustedInboundContent,
} from "./trustBoundary.ts";

/**
 * Beta-only feature flag key for BYO Slack Socket Mode and Discord local Gateway v10
 * channels. Authoritatively refused on Stable (`production`) builds.
 */
export const BYO_SLACK_DISCORD_CHANNELS_BETA_FEATURE_KEY = "byoSlackDiscordChannels" as const;

export type ByoChannelKind = "slack" | "discord";

export type ByoConnectionState =
  | "disabled"
  | "idle"
  | "connecting"
  | "connected"
  | "backoff"
  | "error"
  | "stopped";

export type ByoCapabilityCeiling = "owner-routed" | "read-triage-only";

export type ByoToolCapability =
  | "read"
  | "summarize"
  | "triage"
  | "workspace_mutation"
  | "shell_exec"
  | "file_write"
  | "host_approval"
  | "credential_access";

export const READ_TRIAGE_ONLY_ALLOWED_CAPABILITIES: readonly ByoToolCapability[] = [
  "read",
  "summarize",
  "triage",
];

export const READ_TRIAGE_ONLY_DENIED_CAPABILITIES: readonly ByoToolCapability[] = [
  "workspace_mutation",
  "shell_exec",
  "file_write",
  "host_approval",
  "credential_access",
];

export const OWNER_ROUTED_DENIED_CAPABILITIES: readonly ByoToolCapability[] = ["host_approval"];

const READ_TRIAGE_ALLOWED_SET: ReadonlySet<ByoToolCapability> = new Set(
  READ_TRIAGE_ONLY_ALLOWED_CAPABILITIES,
);

const OWNER_ROUTED_ALLOWED_SET: ReadonlySet<ByoToolCapability> = new Set<ByoToolCapability>([
  "read",
  "summarize",
  "triage",
  "workspace_mutation",
  "shell_exec",
  "file_write",
]);

export interface ByoCapabilityRestrictions {
  readonly capabilityCeiling: ByoCapabilityCeiling;
  readonly trustTier: ChannelTrustTier;
  readonly hostApprovalsAllowed: false;
  readonly allowRead: true;
  readonly allowSummarize: true;
  readonly allowTriage: true;
  readonly allowWorkspaceMutations: boolean;
  readonly allowShellExec: boolean;
  readonly allowFileWrites: boolean;
  readonly allowCredentialTools: false;
  readonly allowedCapabilities: readonly ByoToolCapability[];
  readonly deniedCapabilities: readonly ByoToolCapability[];
}

export interface ByoChannelFeatureGateOptions {
  /** Explicit desktop flavor override (defaults to reading `QOOQI_DESKTOP_BUNDLE_ID`). */
  readonly flavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Explicit desktop bundle id override (used when `flavor` is omitted). */
  readonly bundleId?: string | undefined;
  /** Optional operator/test switch; can only disable, NEVER bypass Stable (`production`). */
  readonly enabled?: boolean | undefined;
}

/**
 * Resolves the active desktop flavor from `QOOQI_DESKTOP_BUNDLE_ID` (or an explicit bundleId).
 */
export function resolveByoChannelDesktopFlavor(
  bundleId: string | undefined = process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV],
): QooqiDesktopFlavor | "unknown" {
  return desktopFlavorFromBundleId(bundleId);
}

/**
 * Authoritative fail-closed feature gate for `byoSlackDiscordChannels`.
 *
 * ALWAYS returns `false` on Stable (`production`), performing zero network,
 * WebSocket, or disk I/O — regardless of whether `enabled: true` is passed or
 * whether `BETA_ONLY_FEATURES` already includes the key in the current checkout.
 */
export function isByoSlackDiscordChannelsEnabled(options?: ByoChannelFeatureGateOptions): boolean {
  const flavor =
    options?.flavor ??
    (options?.bundleId !== undefined
      ? desktopFlavorFromBundleId(options.bundleId)
      : resolveByoChannelDesktopFlavor());

  if (options?.enabled === false) {
    return false;
  }
  if (!isBetaFeatureEnabled(BYO_SLACK_DISCORD_CHANNELS_BETA_FEATURE_KEY, flavor)) {
    return false;
  }
  if (!isBetaFeatureEnabled(EXTERNAL_CHANNELS_BETA_FEATURE, flavor)) {
    return false;
  }
  return true;
}

/**
 * Throws a tagged `ExternalChannelError("FEATURE_DISABLED")` when
 * `byoSlackDiscordChannels` is disabled (including all Stable builds).
 */
export function assertByoSlackDiscordChannelsEnabled(options?: ByoChannelFeatureGateOptions): void {
  if (!isByoSlackDiscordChannelsEnabled(options)) {
    throw new ExternalChannelError({
      code: "FEATURE_DISABLED",
      message: `Feature "${BYO_SLACK_DISCORD_CHANNELS_BETA_FEATURE_KEY}" is disabled on this Qooqi build.`,
    });
  }
}

/**
 * Hard security invariant: host tool, exec, and computer-use approvals are NEVER
 * permitted over BYO Slack or Discord channels, even for `owner_verified` senders.
 * Delegates to Wave 3 `isExternalHostApprovalAllowed`.
 */
export function isByoExternalHostApprovalAllowed(
  trustTier: ChannelTrustTier,
  channelKind: ByoChannelKind,
): false {
  return isExternalHostApprovalAllowed(trustTier, channelKind as unknown as ExternalChannelKind);
}

/**
 * Unconditionally refuses host approval settlement over a BYO Slack/Discord channel.
 */
export function rejectByoExternalHostApproval(input: {
  readonly channelId?: ExternalChannelId | string;
  readonly channelKind: ByoChannelKind;
  readonly trustTier: ChannelTrustTier;
  readonly approvalRequestId?: string;
}): HostApprovalRefusal {
  return rejectExternalHostApproval({
    ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
    channelKind: input.channelKind as unknown as ExternalChannelKind,
    trustTier: input.trustTier,
    ...(input.approvalRequestId !== undefined
      ? { approvalRequestId: input.approvalRequestId }
      : {}),
  });
}

/**
 * Checks whether a specific tool capability is permitted under the given BYO
 * capability ceiling. Fail-closed for unknown capabilities and unconditionally
 * `false` for `host_approval` and `credential_access`.
 */
export function isByoCapabilityAllowed(
  ceiling: ByoCapabilityCeiling,
  capability: ByoToolCapability,
): boolean {
  if (capability === "host_approval" || capability === "credential_access") {
    return false;
  }
  if (ceiling === "read-triage-only") {
    return READ_TRIAGE_ALLOWED_SET.has(capability);
  }
  if (ceiling === "owner-routed") {
    return OWNER_ROUTED_ALLOWED_SET.has(capability);
  }
  return false;
}

/**
 * Derives the explicit, immutable capability restriction set for a trust tier / ceiling.
 */
export function buildByoCapabilityRestrictions(
  ceiling: ByoCapabilityCeiling,
  trustTier: ChannelTrustTier,
): ByoCapabilityRestrictions {
  // Least-trust invariant: `external_untrusted` can NEVER exceed `read-triage-only`.
  const effectiveCeiling: ByoCapabilityCeiling =
    trustTier === "owner_verified" && ceiling === "owner-routed"
      ? "owner-routed"
      : "read-triage-only";
  const effectiveTrustTier: ChannelTrustTier =
    effectiveCeiling === "owner-routed" ? "owner_verified" : "external_untrusted";

  if (effectiveCeiling === "owner-routed") {
    return {
      capabilityCeiling: "owner-routed",
      trustTier: effectiveTrustTier,
      hostApprovalsAllowed: false,
      allowRead: true,
      allowSummarize: true,
      allowTriage: true,
      allowWorkspaceMutations: true,
      allowShellExec: true,
      allowFileWrites: true,
      allowCredentialTools: false,
      allowedCapabilities: [
        "read",
        "summarize",
        "triage",
        "workspace_mutation",
        "shell_exec",
        "file_write",
      ],
      deniedCapabilities: ["host_approval", "credential_access"],
    };
  }

  return {
    capabilityCeiling: "read-triage-only",
    trustTier: "external_untrusted",
    hostApprovalsAllowed: false,
    allowRead: true,
    allowSummarize: true,
    allowTriage: true,
    allowWorkspaceMutations: false,
    allowShellExec: false,
    allowFileWrites: false,
    allowCredentialTools: false,
    allowedCapabilities: [...READ_TRIAGE_ONLY_ALLOWED_CAPABILITIES],
    deniedCapabilities: [...READ_TRIAGE_ONLY_DENIED_CAPABILITIES],
  };
}

export type ByoDropReason =
  | "feature_disabled"
  | "allowlist_empty"
  | "workspace_or_guild_not_allowed"
  | "channel_not_allowed"
  | "user_not_allowed"
  | "bot_sender"
  | "empty_message"
  | "duplicate_message"
  | "host_approval_spoof"
  | "unmapped_route";

export interface ByoChannelAuditSnapshot {
  readonly allowedOwnerCount: number;
  readonly allowedNonOwnerReadTriageCount: number;
  readonly droppedTotal: number;
  readonly droppedByReason: Readonly<Record<ByoDropReason, number>>;
  readonly droppedByChannelKind: Readonly<Record<ByoChannelKind, number>>;
  readonly lastDropAt: string | null;
  readonly lastDropReason: ByoDropReason | null;
}

function createZeroDropReasonCounts(): Record<ByoDropReason, number> {
  return {
    feature_disabled: 0,
    allowlist_empty: 0,
    workspace_or_guild_not_allowed: 0,
    channel_not_allowed: 0,
    user_not_allowed: 0,
    bot_sender: 0,
    empty_message: 0,
    duplicate_message: 0,
    host_approval_spoof: 0,
    unmapped_route: 0,
  };
}

/**
 * Structured, secret-free audit counter tracking allowed and silently dropped
 * BYO Slack/Discord traffic without recording raw message payloads or tokens.
 */
export class ByoChannelAuditCounter {
  private readonly now: () => number;
  private allowedOwnerCount = 0;
  private allowedNonOwnerReadTriageCount = 0;
  private droppedTotal = 0;
  private readonly droppedByReason: Record<ByoDropReason, number> = createZeroDropReasonCounts();
  private readonly droppedByChannelKind: Record<ByoChannelKind, number> = {
    slack: 0,
    discord: 0,
  };
  private lastDropAt: string | null = null;
  private lastDropReason: ByoDropReason | null = null;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  recordAllowed(ceiling: ByoCapabilityCeiling): void {
    if (ceiling === "owner-routed") {
      this.allowedOwnerCount += 1;
    } else {
      this.allowedNonOwnerReadTriageCount += 1;
    }
  }

  recordDrop(channelKind: ByoChannelKind, reason: ByoDropReason): void {
    this.droppedTotal += 1;
    this.droppedByReason[reason] += 1;
    this.droppedByChannelKind[channelKind] += 1;
    this.lastDropAt = new Date(this.now()).toISOString();
    this.lastDropReason = reason;
  }

  snapshot(): ByoChannelAuditSnapshot {
    return {
      allowedOwnerCount: this.allowedOwnerCount,
      allowedNonOwnerReadTriageCount: this.allowedNonOwnerReadTriageCount,
      droppedTotal: this.droppedTotal,
      droppedByReason: { ...this.droppedByReason },
      droppedByChannelKind: { ...this.droppedByChannelKind },
      lastDropAt: this.lastDropAt,
      lastDropReason: this.lastDropReason,
    };
  }
}

/**
 * Explicit fail-closed allowlist for BYO Slack Socket Mode or Discord Gateway v10.
 *
 * Security invariants:
 * - An empty allowlist denies ALL traffic by default.
 * - Wildcard entries (`"*"`) are strictly ignored and never match.
 * - Workspace/guild traffic requires an explicit workspace/guild + channel + user match.
 * - Guildless Discord DMs (where Discord omits `guild_id`) require an explicit match in
 *   `allowedDmChannelIds` AND an explicit user match.
 */
export interface ByoChannelAllowlist {
  readonly allowedWorkspaceOrGuildIds?: readonly string[] | undefined;
  readonly allowedChannelIds?: readonly string[] | undefined;
  readonly allowedDmChannelIds?: readonly string[] | undefined;
  readonly ownerUserIds?: readonly string[] | undefined;
  readonly allowedNonOwnerUserIds?: readonly string[] | undefined;
}

export interface ByoAccessEvaluationInput {
  readonly channelKind: ByoChannelKind;
  readonly workspaceOrGuildId?: string | undefined;
  readonly channelId: string;
  /** Optional parent channel/forum ID for Discord threads and forum posts. */
  readonly parentChannelId?: string | undefined;
  readonly userId: string;
  readonly isDirectMessage?: boolean | undefined;
  readonly isBot?: boolean | undefined;
}

export type ByoAccessDecision =
  | {
      readonly allowed: true;
      readonly trustTier: ChannelTrustTier;
      readonly capabilityCeiling: ByoCapabilityCeiling;
      readonly hostApprovalsAllowed: false;
      readonly capabilities: ByoCapabilityRestrictions;
    }
  | {
      readonly allowed: false;
      readonly reason: ByoDropReason;
    };

export interface CompiledByoChannelAllowlist {
  readonly allowedWorkspaces: ReadonlySet<string>;
  readonly allowedChannels: ReadonlySet<string>;
  readonly allowedDmChannels: ReadonlySet<string>;
  readonly ownerUsers: ReadonlySet<string>;
  readonly nonOwnerUsers: ReadonlySet<string>;
  readonly isEmpty: boolean;
}

function normalizeAllowlistSet(values?: readonly string[]): ReadonlySet<string> {
  const result = new Set<string>();
  if (!values) return result;
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    // Wildcards and blank entries are forbidden in fail-closed allowlists.
    if (trimmed.length === 0 || trimmed === "*" || trimmed.includes("*")) {
      continue;
    }
    result.add(trimmed);
  }
  return result;
}

/**
 * Pre-normalizes a fail-closed BYO allowlist once into O(1) lookup sets so
 * high-throughput message drivers do not rebuild 5 Sets on every inbound event.
 */
export function compileByoChannelAllowlist(
  allowlist: ByoChannelAllowlist,
): CompiledByoChannelAllowlist {
  const allowedWorkspaces = normalizeAllowlistSet(allowlist.allowedWorkspaceOrGuildIds);
  const allowedChannels = normalizeAllowlistSet(allowlist.allowedChannelIds);
  const allowedDmChannels = normalizeAllowlistSet(allowlist.allowedDmChannelIds);
  const ownerUsers = normalizeAllowlistSet(allowlist.ownerUserIds);
  const nonOwnerUsers = normalizeAllowlistSet(allowlist.allowedNonOwnerUserIds);

  const hasAnyUsers = ownerUsers.size > 0 || nonOwnerUsers.size > 0;
  const hasAnyChannels = allowedChannels.size > 0 || allowedDmChannels.size > 0;
  const hasAnyScope = allowedWorkspaces.size > 0 || allowedDmChannels.size > 0;

  return {
    allowedWorkspaces,
    allowedChannels,
    allowedDmChannels,
    ownerUsers,
    nonOwnerUsers,
    isEmpty: !hasAnyUsers || !hasAnyChannels || !hasAnyScope,
  };
}

/**
 * Evaluates inbound Slack/Discord authorization against a pre-compiled allowlist.
 */
export function evaluateCompiledByoChannelAccess(
  input: ByoAccessEvaluationInput,
  compiled: CompiledByoChannelAllowlist,
  auditCounter?: ByoChannelAuditCounter,
): ByoAccessDecision {
  const deny = (reason: ByoDropReason): ByoAccessDecision => {
    auditCounter?.recordDrop(input.channelKind, reason);
    return { allowed: false, reason };
  };

  if (input.isBot === true) {
    return deny("bot_sender");
  }

  if (compiled.isEmpty) {
    return deny("allowlist_empty");
  }

  const workspaceOrGuildId = input.workspaceOrGuildId?.trim() ?? "";
  const channelId = input.channelId.trim();
  const parentChannelId = input.parentChannelId?.trim() ?? "";
  const userId = input.userId.trim();
  const isDm = input.isDirectMessage === true;

  if (channelId.length === 0) {
    return deny("channel_not_allowed");
  }
  if (userId.length === 0) {
    return deny("user_not_allowed");
  }

  // Guildless DMs exist only on Discord (where Discord Gateway omits `guild_id` on DMs)
  // and require explicit `allowedDmChannelIds` opt-in. Every other message MUST match
  // an explicitly allowlisted workspace/guild ID.
  const isGuildlessDiscordDm =
    input.channelKind === "discord" && isDm && workspaceOrGuildId.length === 0;

  if (isGuildlessDiscordDm) {
    if (!compiled.allowedDmChannels.has(channelId)) {
      return deny(
        compiled.allowedDmChannels.size === 0
          ? "workspace_or_guild_not_allowed"
          : "channel_not_allowed",
      );
    }
  } else {
    if (workspaceOrGuildId.length === 0 || !compiled.allowedWorkspaces.has(workspaceOrGuildId)) {
      return deny("workspace_or_guild_not_allowed");
    }

    const channelMatches =
      compiled.allowedChannels.has(channelId) ||
      (isDm && compiled.allowedDmChannels.has(channelId)) ||
      (parentChannelId.length > 0 && compiled.allowedChannels.has(parentChannelId));

    if (!channelMatches) {
      return deny("channel_not_allowed");
    }
  }

  const isOwner = compiled.ownerUsers.has(userId);
  const isAllowlistedNonOwner = compiled.nonOwnerUsers.has(userId);
  if (!isOwner && !isAllowlistedNonOwner) {
    return deny("user_not_allowed");
  }

  // Least-trust tie-breaker: if a user ID is accidentally placed in both owner and
  // non-owner lists, keep the stricter `external_untrusted` + `read-triage-only` tier.
  const trustTier: ChannelTrustTier =
    isOwner && !isAllowlistedNonOwner ? "owner_verified" : "external_untrusted";
  const capabilityCeiling: ByoCapabilityCeiling =
    trustTier === "owner_verified" ? "owner-routed" : "read-triage-only";
  const hostApprovalsAllowed: false = isByoExternalHostApprovalAllowed(
    trustTier,
    input.channelKind,
  );
  const capabilities = buildByoCapabilityRestrictions(capabilityCeiling, trustTier);

  auditCounter?.recordAllowed(capabilityCeiling);
  return {
    allowed: true,
    trustTier,
    capabilityCeiling,
    hostApprovalsAllowed,
    capabilities,
  };
}

/**
 * Evaluates whether an inbound Slack or Discord message is authorized under a
 * fail-closed allowlist and computes its strict `trustTier` and `capabilityCeiling`.
 */
export function evaluateByoChannelAccess(
  input: ByoAccessEvaluationInput,
  allowlist: ByoChannelAllowlist,
  auditCounter?: ByoChannelAuditCounter,
): ByoAccessDecision {
  return evaluateCompiledByoChannelAccess(
    input,
    compileByoChannelAllowlist(allowlist),
    auditCounter,
  );
}

export interface ByoInboundMessage {
  readonly channelId: ExternalChannelId;
  readonly channelKind: ByoChannelKind;
  readonly externalMessageId: string;
  readonly workspaceOrGuildId?: string;
  readonly conversationId: string;
  readonly parentChannelId?: string;
  readonly threadKey?: string;
  readonly senderId: string;
  readonly senderDisplayName?: string;
  readonly text: string;
  readonly receivedAt: string;
  readonly trustTier: ChannelTrustTier;
  readonly capabilityCeiling: ByoCapabilityCeiling;
  readonly routeTarget: ExternalChannelRouteTarget;
  readonly coalescedMessageIds?: readonly string[];
}

export interface ByoRoutedInboundContext {
  readonly channelId: ExternalChannelId;
  readonly channelKind: ByoChannelKind;
  readonly workspaceOrGuildId?: string;
  readonly conversationId: string;
  readonly parentChannelId?: string;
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
}

export interface ByoRoutedInboundEnvelope {
  readonly message: ByoInboundMessage;
  readonly routedText: string;
  readonly context: ByoRoutedInboundContext;
}

/**
 * Prepares a routed BYO Slack/Discord inbound envelope:
 * - Propagates `trustTier` transitively using Wave 3 `propagateTrustTier`.
 * - Downgrades `capabilityCeiling` to `"read-triage-only"` whenever `trustTier` is
 *   `"external_untrusted"`.
 * - Enforces `hostApprovalsAllowed: false` via `isByoExternalHostApprovalAllowed`.
 * - Wraps any `external_untrusted` / `read-triage-only` content in breakout-resistant
 *   delimiters via Wave 3 `wrapUntrustedInboundContent`.
 */
export function prepareByoRoutedInboundEnvelope(
  message: ByoInboundMessage,
  parentTrustTier?: ChannelTrustTier,
): ByoRoutedInboundEnvelope {
  const baseTier: ChannelTrustTier =
    message.trustTier === "owner_verified" && message.capabilityCeiling === "owner-routed"
      ? "owner_verified"
      : "external_untrusted";

  const effectiveTrustTier =
    parentTrustTier !== undefined ? propagateTrustTier(parentTrustTier, baseTier) : baseTier;
  const effectiveCeiling: ByoCapabilityCeiling =
    effectiveTrustTier === "owner_verified" ? "owner-routed" : "read-triage-only";
  const hostApprovalsAllowed: false = isByoExternalHostApprovalAllowed(
    effectiveTrustTier,
    message.channelKind,
  );
  const capabilities = buildByoCapabilityRestrictions(effectiveCeiling, effectiveTrustTier);
  const untrustedWrapped = effectiveTrustTier === "external_untrusted";

  const routedText = untrustedWrapped
    ? wrapUntrustedInboundContent(message.text, {
        channelId: message.channelId,
        channelKind: message.channelKind as unknown as ExternalChannelKind,
        senderId: message.senderId,
        conversationId: message.conversationId,
      })
    : message.text;

  const sourceMessageIds =
    message.coalescedMessageIds && message.coalescedMessageIds.length > 0
      ? [...message.coalescedMessageIds]
      : [message.externalMessageId];

  const normalizedMessage: ByoInboundMessage = {
    ...message,
    trustTier: effectiveTrustTier,
    capabilityCeiling: effectiveCeiling,
    coalescedMessageIds: sourceMessageIds,
  };

  const context: ByoRoutedInboundContext = {
    channelId: message.channelId,
    channelKind: message.channelKind,
    ...(message.workspaceOrGuildId !== undefined
      ? { workspaceOrGuildId: message.workspaceOrGuildId }
      : {}),
    conversationId: message.conversationId,
    ...(message.parentChannelId !== undefined ? { parentChannelId: message.parentChannelId } : {}),
    ...(message.threadKey !== undefined ? { threadKey: message.threadKey } : {}),
    senderId: message.senderId,
    ...(message.senderDisplayName !== undefined
      ? { senderDisplayName: message.senderDisplayName }
      : {}),
    trustTier: effectiveTrustTier,
    capabilityCeiling: effectiveCeiling,
    capabilities,
    hostApprovalsAllowed,
    untrustedWrapped,
    sourceMessageIds,
    routeTarget: message.routeTarget,
  };

  return {
    message: normalizedMessage,
    routedText,
    context,
  };
}

export const BYO_WS_READY_STATE_CONNECTING = 0;
export const BYO_WS_READY_STATE_OPEN = 1;
export const BYO_WS_READY_STATE_CLOSING = 2;
export const BYO_WS_READY_STATE_CLOSED = 3;

export interface ByoWebSocketCloseEvent {
  readonly code: number;
  readonly reason: string;
}

/**
 * Minimal, testable WebSocket client surface satisfied by both Qooqi's `ws`
 * runtime adapter and deterministic in-memory unit-test sockets.
 */
export interface ByoWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onOpen(listener: () => void): void;
  onMessage(listener: (data: string) => void): void;
  onClose(listener: (event: ByoWebSocketCloseEvent) => void): void;
  onError(listener: (error: Error) => void): void;
  removeAllListeners?(): void;
}

export type ByoWebSocketFactory = (url: string) => ByoWebSocket;

function rawDataToUtf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export const BYO_WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
export const BYO_WS_HANDSHAKE_TIMEOUT_MS = 15_000;

/**
 * Production WebSocket factory backed by `ws` with HTTP redirect following disabled
 * (`followRedirects: false`), bounded frame payload size, and a bounded handshake timeout
 * so pinned `wss://` endpoints cannot redirect off-host, OOM, or wedge `connecting`.
 */
export function createNodeByoWebSocket(url: string): ByoWebSocket {
  const socket = new WsWebSocket(url, {
    followRedirects: false,
    maxPayload: BYO_WS_MAX_PAYLOAD_BYTES,
    handshakeTimeout: BYO_WS_HANDSHAKE_TIMEOUT_MS,
  });
  return {
    get readyState() {
      return socket.readyState;
    },
    send(data: string) {
      socket.send(data);
    },
    close(code?: number, reason?: string) {
      socket.close(code, reason);
    },
    onOpen(listener: () => void) {
      socket.on("open", listener);
    },
    onMessage(listener: (data: string) => void) {
      socket.on("message", (raw: RawData) => listener(rawDataToUtf8(raw)));
    },
    onClose(listener: (event: ByoWebSocketCloseEvent) => void) {
      socket.on("close", (code: number, reason: Buffer) => {
        listener({ code, reason: reason.toString("utf8") });
      });
    },
    onError(listener: (error: Error) => void) {
      socket.on("error", (err: Error) => listener(err));
    },
    removeAllListeners() {
      socket.removeAllListeners();
    },
  };
}
