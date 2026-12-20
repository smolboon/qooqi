// FILE: discordGatewayDriver.ts
// Purpose: Clean-room MIT BYO Discord local Gateway v10 driver: strict host pinning to
//          `wss://gateway.discord.gg/?v=10&encoding=json`, `wss://*.discord.gg` resume URLs,
//          and `https://discord.com/api/v10` (`redirect: "error"`); full Gateway v10 lifecycle
//          (OP 10 Hello, jittered heartbeat, OP 2 minimal-intent Identify, OP 11 ACK zombie
//          watchdog, OP 0 Dispatch, OP 7 Reconnect, OP 9 Invalid Session, OP 6 Resume);
//          fail-closed guild/channel/user allowlist & non-owner `read-triage-only` ceiling;
//          DM -> QooMate and Threads/Forum Channels -> Mate/Hub routing; `trustBoundary.ts`
//          wrapping; mandatory `outboundRedaction.ts`; HTTP `429 retry_after`; <= 2000 chunking.
// Layer: Server external channels driver

import type {
  ExternalChannelId,
  ExternalChannelKind,
  ExternalChannelRouteTarget,
  ExternalInboundMessage,
  RedactedCredentialSummary,
} from "@qooqi/contracts";

import { exponentialBackoffMs, jitterMs } from "../backoff.ts";
import {
  discardResponseBody,
  readResponseJsonWithinLimit,
  withRequestDeadline,
} from "../httpResponseBounds.ts";
import { registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import { clampTimerDelayMs, setBoundedMapEntry, sleepWithAbort } from "./boundedStructures.ts";
import {
  ByoChannelAuditCounter,
  BYO_WS_READY_STATE_OPEN,
  assertByoSlackDiscordChannelsEnabled,
  compileByoChannelAllowlist,
  createNodeByoWebSocket,
  evaluateCompiledByoChannelAccess,
  isByoSlackDiscordChannelsEnabled,
  prepareByoRoutedInboundEnvelope,
  rejectByoExternalHostApproval,
  type ByoCapabilityCeiling,
  type ByoChannelAllowlist,
  type ByoChannelAuditSnapshot,
  type ByoChannelFeatureGateOptions,
  type ByoConnectionState,
  type ByoDropReason,
  type ByoInboundMessage,
  type ByoRoutedInboundEnvelope,
  type ByoWebSocket,
  type ByoWebSocketCloseEvent,
  type ByoWebSocketFactory,
  type CompiledByoChannelAllowlist,
} from "./byoChannelPolicy.ts";
import { chunkMessageText } from "./chunking.ts";
import { ExternalChannelError } from "./errors.ts";
import { readPrivateJsonFile, writePrivateJsonFile } from "./externalChannelPaths.ts";
import { MessageCoalescer, type IngestMessageResult } from "./messageCoalescer.ts";
import {
  credentialFingerprint,
  redactOutboundError,
  redactOutboundText,
} from "./outboundRedaction.ts";
import {
  EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES,
  EXTERNAL_CHANNEL_REQUEST_TIMEOUT_MS,
  type ExternalChannelFetch,
} from "./telegramDriver.ts";
import { isSpoofedHostApprovalDirective } from "./trustBoundary.ts";

export const DISCORD_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
export const DISCORD_API_ORIGIN = "https://discord.com";
export const DISCORD_API_BASE_PATH = "/api/v10";
export const DISCORD_API_BASE_URL = `${DISCORD_API_ORIGIN}${DISCORD_API_BASE_PATH}`;
export const DISCORD_MAX_MESSAGE_LENGTH = 2_000;
export const DISCORD_DEFAULT_BASE_BACKOFF_MS = 1_000;
export const DISCORD_DEFAULT_MAX_BACKOFF_MS = 60_000;
export const DISCORD_MAX_RETRY_AFTER_MS = 300_000;

export const DISCORD_GATEWAY_OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

export const DISCORD_INTENTS = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1, // Privileged
  GUILD_PRESENCES: 1 << 8, // Privileged
  GUILD_MESSAGES: 1 << 9,
  DIRECT_MESSAGES: 1 << 12,
  MESSAGE_CONTENT: 1 << 15, // Privileged
} as const;

/** Minimal non-privileged intents required for DM and guild/thread message delivery. */
export const DISCORD_DEFAULT_MINIMAL_INTENTS =
  DISCORD_INTENTS.GUILDS | DISCORD_INTENTS.GUILD_MESSAGES | DISCORD_INTENTS.DIRECT_MESSAGES;

export const DISCORD_PRIVILEGED_INTENTS_MASK =
  DISCORD_INTENTS.GUILD_MEMBERS | DISCORD_INTENTS.GUILD_PRESENCES | DISCORD_INTENTS.MESSAGE_CONTENT;

export const DISCORD_CHANNEL_TYPE = {
  GUILD_TEXT: 0,
  DM: 1,
  GROUP_DM: 3,
  GUILD_ANNOUNCEMENT: 5,
  ANNOUNCEMENT_THREAD: 10,
  PUBLIC_THREAD: 11,
  PRIVATE_THREAD: 12,
  GUILD_FORUM: 15,
  GUILD_MEDIA: 16,
} as const;

const DISCORD_BOT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{16,}$/;
const DISCORD_SNOWFLAKE_PATTERN = /^\d{1,32}$/;
const DISCORD_RESUME_HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+discord\.gg$/;
const DISCORD_FATAL_CLOSE_CODES = new Set<number>([4004, 4010, 4011, 4012, 4013, 4014]);
const DISCORD_NON_RESUMABLE_CLOSE_CODES = new Set<number>([1000, 1001, 4007, 4009]);
const MAX_CACHED_THREAD_PARENTS = 5_000;
const MAX_PENDING_DISCORD_METADATA = 10_000;

function assertNoUrlTraversal(rawUrl: string, label: string): void {
  const rawBeforeQuery = rawUrl.split(/[?#]/, 1)[0] ?? "";
  let decodedPathPart: string;
  try {
    decodedPathPart = decodeURIComponent(rawBeforeQuery);
  } catch (cause) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `${label} contains malformed percent-encoding.`,
      cause,
    });
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedPathPart) || decodedPathPart.includes("\\")) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `${label} contains disallowed path traversal sequence.`,
    });
  }
}

/**
 * Validates that a Discord REST API v10 URL is strictly pinned to
 * `https://discord.com/api/v10` (HTTPS-only, exact hostname, no custom port,
 * no embedded credentials, no traversal outside `/api/v10`).
 */
export function validateDiscordRestApiUrl(rawUrl: string | URL): URL {
  const rawString = rawUrl instanceof URL ? rawUrl.toString() : rawUrl;
  assertNoUrlTraversal(rawString, "Discord REST API URL");

  let parsed: URL;
  try {
    parsed = new URL(rawString);
  } catch (cause) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "Invalid Discord REST API URL.",
      cause,
    });
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "discord.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `Discord driver refuses non-pinned REST endpoint "${parsed.origin}"; only ${DISCORD_API_BASE_URL} is allowed.`,
    });
  }

  if (
    parsed.pathname !== DISCORD_API_BASE_PATH &&
    !parsed.pathname.startsWith(`${DISCORD_API_BASE_PATH}/`)
  ) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `Discord driver refuses path "${parsed.pathname}"; requests must stay under ${DISCORD_API_BASE_PATH}.`,
    });
  }

  return parsed;
}

/**
 * Validates a Discord Gateway v10 WebSocket URL:
 * - `"initial"` mode pins strictly to `wss://gateway.discord.gg/?v=10&encoding=json`.
 * - `"resume"` mode pins strictly to `wss://*.discord.gg` and ensures `v=10&encoding=json`.
 */
export function validateDiscordGatewayUrl(
  rawUrl: string | URL,
  mode: "initial" | "resume" = "initial",
): URL {
  const rawString = rawUrl instanceof URL ? rawUrl.toString() : rawUrl;
  assertNoUrlTraversal(rawString, "Discord Gateway URL");

  let parsed: URL;
  try {
    parsed = new URL(rawString);
  } catch (cause) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "Invalid Discord Gateway URL.",
      cause,
    });
  }

  const host = parsed.hostname.toLowerCase();
  const hostValid =
    mode === "initial" ? host === "gateway.discord.gg" : DISCORD_RESUME_HOST_PATTERN.test(host);

  if (
    parsed.protocol !== "wss:" ||
    !hostValid ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    const allowedLabel =
      mode === "initial" ? DISCORD_GATEWAY_URL : "wss://*.discord.gg/?v=10&encoding=json";
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `Discord Gateway refuses non-pinned URL "${parsed.protocol}//${host}"; only ${allowedLabel} is allowed.`,
    });
  }

  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `Discord Gateway refuses unexpected path "${parsed.pathname}".`,
    });
  }

  const normalized = new URL(`wss://${host}/`);
  normalized.searchParams.set("v", "10");
  normalized.searchParams.set("encoding", "json");
  return normalized;
}

export interface DiscordGatewayPayload {
  readonly op: number;
  readonly d?: unknown;
  readonly s?: number | null;
  readonly t?: string | null;
}

export interface DiscordReadyEvent {
  readonly v?: number;
  readonly session_id: string;
  readonly resume_gateway_url?: string;
  readonly user?: {
    readonly id: string;
    readonly username?: string;
    readonly bot?: boolean;
  };
}

export interface DiscordThreadCreateEvent {
  readonly id: string;
  readonly parent_id?: string;
  readonly guild_id?: string;
  readonly type?: number;
}

export interface DiscordMessageCreateEvent {
  readonly id: string;
  readonly channel_id: string;
  readonly guild_id?: string;
  readonly parent_id?: string;
  readonly channel_type?: number;
  readonly channel?: {
    readonly id?: string;
    readonly type?: number;
    readonly parent_id?: string;
  };
  readonly thread?: {
    readonly id?: string;
    readonly parent_id?: string;
  };
  readonly author?: {
    readonly id: string;
    readonly username?: string;
    readonly global_name?: string | null;
    readonly bot?: boolean;
  };
  readonly webhook_id?: string;
  readonly content?: string;
  readonly timestamp?: string;
}

interface DiscordRestMessageResponse {
  readonly id?: string;
  readonly message?: string;
  readonly retry_after?: number;
}

interface PersistedDiscordSession {
  readonly version: 1;
  readonly sessionId: string | null;
  readonly resumeGatewayUrl: string | null;
  readonly lastSequence: number | null;
  readonly updatedAt: string;
}

export interface DiscordGatewayDriverOptions {
  readonly channelId: ExternalChannelId;
  readonly botToken: string;
  /** Isolated external-channels storage directory (`<qooqiHome>/userdata/external-channels`). */
  readonly rootDir: string;
  /** Fail-closed guild + channel + user allowlist (plus `allowedDmChannelIds` for guildless DMs). */
  readonly allowlist: ByoChannelAllowlist;
  /** Optional known bot user snowflake for extra self-message filtering before READY. */
  readonly botUserId?: string | undefined;
  /**
   * Gateway intents bitmask. Defaults to `DISCORD_DEFAULT_MINIMAL_INTENTS`
   * (`GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES` — zero privileged intents).
   */
  readonly intents?: number | undefined;
  /** Explicit opt-in required to include `MESSAGE_CONTENT` (or any privileged intent). */
  readonly allowPrivilegedIntents?: boolean | undefined;
  /** Convenience opt-in to add `DISCORD_INTENTS.MESSAGE_CONTENT` when enabled in Discord Portal. */
  readonly enableMessageContentIntent?: boolean | undefined;
  /** Optional feature-gate overrides (Stable `production` is always authoritatively refused). */
  readonly featureGate?: ByoChannelFeatureGateOptions | undefined;
  /** Optional initial Gateway URL override; validated strictly against `wss://gateway.discord.gg/?v=10&encoding=json`. */
  readonly gatewayUrl?: string | undefined;
  /** Optional REST base URL override; validated strictly against `https://discord.com/api/v10`. */
  readonly apiBaseUrl?: string | undefined;
  /** Optional static map of known Discord thread channel IDs -> parent forum/text channel IDs. */
  readonly threadParentIds?: Readonly<Record<string, string>> | undefined;
  /**
   * Channel/thread/forum route map keyed by `"<guildId>:<channelId>"` or `"<channelId>"`
   * targeting a Mate or Hub (DMs route to QooMate by default).
   */
  readonly channelRoutes?: Readonly<Record<string, ExternalChannelRouteTarget>> | undefined;
  /** Optional fallback Mate/Hub route for allowlisted guild channels/threads without an explicit entry. */
  readonly defaultChannelRouteTarget?: ExternalChannelRouteTarget | undefined;
  readonly fetchImpl?: ExternalChannelFetch | undefined;
  readonly webSocketFactory?: ByoWebSocketFactory | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly random?: (() => number) | undefined;
  readonly baseBackoffMs?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
  readonly maxRateLimitRetries?: number | undefined;
  readonly coalesceWindowMs?: number | undefined;
  readonly maxDedupEntries?: number | undefined;
  readonly dedupTtlMs?: number | undefined;
  readonly onInboundMessage: (envelope: ByoRoutedInboundEnvelope) => Promise<void>;
  readonly onDroppedMessage?: (event: {
    readonly channelId: ExternalChannelId;
    readonly workspaceOrGuildId?: string;
    readonly conversationId: string;
    readonly senderId: string;
    readonly reason: ByoDropReason;
  }) => void;
}

export interface DiscordGatewayHandlingResult {
  readonly op: number;
  readonly eventName: string | null;
  readonly outcome:
    | "hello"
    | "heartbeat_sent"
    | "heartbeat_ack"
    | "ready"
    | "resumed"
    | "reconnect"
    | "invalid_session"
    | "processed"
    | "duplicate"
    | "dropped"
    | "ignored";
  readonly dropReason?: ByoDropReason;
}

export interface DiscordSendResult {
  readonly messageIds: readonly string[];
  readonly chunksSent: number;
  readonly redacted: boolean;
}

export interface DiscordGatewayDriverStatusSnapshot {
  readonly channelId: ExternalChannelId;
  readonly channelKind: "discord";
  readonly state: ByoConnectionState;
  readonly intents: number;
  readonly credentials: readonly RedactedCredentialSummary[];
  readonly sessionId: string | null;
  readonly resumeGatewayHost: string | null;
  readonly lastSequence: number | null;
  readonly heartbeatIntervalMs: number | null;
  readonly awaitingHeartbeatAck: boolean;
  readonly heartbeatsSent: number;
  readonly heartbeatAcksReceived: number;
  readonly zombifiedReconnectCount: number;
  readonly reconnectCount: number;
  readonly consecutiveFailures: number;
  readonly lastConnectedAt: string | null;
  readonly lastHeartbeatAckAt: string | null;
  readonly lastMessageAt: string | null;
  readonly nextRetryAt: string | null;
  readonly lastError: string | null;
  readonly audit: ByoChannelAuditSnapshot;
}

interface PendingDiscordMetadata {
  readonly workspaceOrGuildId?: string;
  readonly rawChannelId: string;
  readonly parentChannelId?: string;
  readonly threadKey?: string;
  readonly capabilityCeiling: ByoCapabilityCeiling;
}

function parseDiscordRetryAfterMs(
  response: Response,
  body: DiscordRestMessageResponse | null,
): number | null {
  if (
    typeof body?.retry_after === "number" &&
    Number.isFinite(body.retry_after) &&
    body.retry_after > 0
  ) {
    return Math.min(DISCORD_MAX_RETRY_AFTER_MS, Math.max(50, Math.ceil(body.retry_after * 1_000)));
  }

  for (const headerName of ["x-ratelimit-reset-after", "retry-after"]) {
    const raw = response.headers.get(headerName);
    if (!raw) continue;
    const seconds = Number.parseFloat(raw.trim());
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(DISCORD_MAX_RETRY_AFTER_MS, Math.max(50, Math.ceil(seconds * 1_000)));
    }
  }
  return null;
}

function addDiscordIntentBit(mask: number, bit: number): number {
  return (mask & bit) === 0 ? mask + bit : mask;
}

function resolveDiscordIntents(options: DiscordGatewayDriverOptions): number {
  let resolved = options.intents ?? DISCORD_DEFAULT_MINIMAL_INTENTS;
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: "Discord intents bitmask must be a non-negative integer.",
    });
  }
  if (options.enableMessageContentIntent === true) {
    resolved = addDiscordIntentBit(resolved, DISCORD_INTENTS.MESSAGE_CONTENT);
  }
  const hasPrivileged = (resolved & DISCORD_PRIVILEGED_INTENTS_MASK) !== 0;
  const privilegedExplicitlyAuthorized =
    options.allowPrivilegedIntents === true ||
    (options.enableMessageContentIntent === true &&
      (resolved & (DISCORD_INTENTS.GUILD_MEMBERS | DISCORD_INTENTS.GUILD_PRESENCES)) === 0);

  if (hasPrivileged && !privilegedExplicitlyAuthorized) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message:
        "Privileged Discord intents are disabled by default; set allowPrivilegedIntents or enableMessageContentIntent explicitly.",
    });
  }
  return resolved;
}

function formatDiscordAuthorDisplayName(
  author: DiscordMessageCreateEvent["author"],
): string | undefined {
  if (!author) return undefined;
  const globalName = author.global_name?.trim();
  if (globalName && globalName.length > 0) return globalName.slice(0, 160);
  const username = author.username?.trim();
  if (username && username.length > 0) return username.slice(0, 160);
  return undefined;
}

export class DiscordGatewayDriver {
  readonly channelId: ExternalChannelId;
  readonly channelKind = "discord" as const;

  private readonly botToken: string;
  private readonly rootDir: string;
  private readonly sessionFileName: string;
  private readonly compiledAllowlist: CompiledByoChannelAllowlist;
  private readonly intents: number;
  private readonly featureGate: ByoChannelFeatureGateOptions | undefined;
  private readonly fetchImpl: ExternalChannelFetch;
  private readonly webSocketFactory: ByoWebSocketFactory;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly channelRoutes: ReadonlyMap<string, ExternalChannelRouteTarget>;
  private readonly defaultChannelRouteTarget: ExternalChannelRouteTarget | undefined;
  private readonly threadParentMap = new Map<string, string>();
  private readonly onInboundMessage: (envelope: ByoRoutedInboundEnvelope) => Promise<void>;
  private readonly onDroppedMessage: DiscordGatewayDriverOptions["onDroppedMessage"];
  private readonly auditCounter: ByoChannelAuditCounter;
  private readonly coalescer: MessageCoalescer;
  private readonly pendingMetadata = new Map<string, PendingDiscordMetadata>();
  private readonly credentialSummaries: readonly RedactedCredentialSummary[];

  private botUserId: string | null;
  private state: ByoConnectionState = "idle";
  private socket: ByoWebSocket | null = null;
  private abortController: AbortController | null = null;
  private connectGeneration = 0;
  private startPromise: Promise<void> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectPromise: Promise<void> | null = null;
  private activeInFlightPayloads = new Set<Promise<unknown>>();
  private running = false;
  private sessionLoaded = false;
  private sessionLoadPromise: Promise<void> | null = null;
  private persistSessionQueue: Promise<void> = Promise.resolve();

  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private lastSequence: number | null = null;
  private resumePending = false;
  private heartbeatIntervalMs: number | null = null;
  private awaitingHeartbeatAck = false;
  private heartbeatsSent = 0;
  private heartbeatAcksReceived = 0;
  private zombifiedReconnectCount = 0;
  private reconnectCount = 0;
  private consecutiveFailures = 0;
  private lastConnectedAt: string | null = null;
  private lastHeartbeatAckAt: string | null = null;
  private lastMessageAt: string | null = null;
  private nextRetryAt: string | null = null;
  private lastError: string | null = null;

  constructor(options: DiscordGatewayDriverOptions) {
    // Authoritative fail-closed Stable refusal BEFORE any state/secret/coalescer setup.
    assertByoSlackDiscordChannelsEnabled(options.featureGate);

    const trimmedToken = options.botToken.trim();
    if (!DISCORD_BOT_TOKEN_PATTERN.test(trimmedToken)) {
      throw new ExternalChannelError({
        code: "INVALID_CONFIG",
        message: "Discord bot token has an invalid format.",
      });
    }

    if (options.gatewayUrl !== undefined) {
      validateDiscordGatewayUrl(options.gatewayUrl, "initial");
    }
    if (options.apiBaseUrl !== undefined) {
      validateDiscordRestApiUrl(options.apiBaseUrl);
    }

    this.intents = resolveDiscordIntents(options);
    this.channelId = options.channelId;
    this.botToken = trimmedToken;
    this.rootDir = options.rootDir;
    this.sessionFileName = `discord-${options.channelId}-session.json`;
    this.compiledAllowlist = compileByoChannelAllowlist(options.allowlist);
    this.botUserId = options.botUserId?.trim() || null;
    this.featureGate = options.featureGate;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.webSocketFactory = options.webSocketFactory ?? createNodeByoWebSocket;
    this.sleepFn = options.sleep ?? sleepWithAbort;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.baseBackoffMs = Math.max(20, options.baseBackoffMs ?? DISCORD_DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? DISCORD_DEFAULT_MAX_BACKOFF_MS,
    );
    this.maxRateLimitRetries = Math.max(0, Math.min(5, options.maxRateLimitRetries ?? 2));
    this.channelRoutes = new Map(Object.entries(options.channelRoutes ?? {}));
    this.defaultChannelRouteTarget = options.defaultChannelRouteTarget;
    for (const [threadId, parentId] of Object.entries(options.threadParentIds ?? {})) {
      const cleanThread = threadId.trim();
      const cleanParent = parentId.trim();
      if (cleanThread.length > 0 && cleanParent.length > 0) {
        this.threadParentMap.set(cleanThread, cleanParent);
      }
    }
    this.onInboundMessage = options.onInboundMessage;
    this.onDroppedMessage = options.onDroppedMessage;
    this.auditCounter = new ByoChannelAuditCounter(this.now);

    registerSecretValue(this.botToken);
    this.credentialSummaries = [
      {
        keyId: "discord-bot-token",
        label: "Discord Bot Token",
        fingerprint: credentialFingerprint(this.botToken),
        createdAt: new Date(this.now()).toISOString(),
        enabled: true,
      },
    ];

    this.coalescer = new MessageCoalescer({
      rootDir: options.rootDir,
      now: this.now,
      coalesceWindowMs: options.coalesceWindowMs ?? 0,
      ...(options.maxDedupEntries !== undefined
        ? { maxDedupEntries: options.maxDedupEntries }
        : {}),
      ...(options.dedupTtlMs !== undefined ? { dedupTtlMs: options.dedupTtlMs } : {}),
      onFlush: async (merged: ExternalInboundMessage) => {
        await this.dispatchFlushedMessage(merged);
      },
    });
  }

  private rememberThreadParent(threadId: string, parentId: string): void {
    const cleanThread = threadId.trim();
    const cleanParent = parentId.trim();
    if (cleanThread.length === 0 || cleanParent.length === 0) return;
    if (this.threadParentMap.has(cleanThread)) {
      this.threadParentMap.delete(cleanThread);
    } else if (this.threadParentMap.size >= MAX_CACHED_THREAD_PARENTS) {
      const oldest = this.threadParentMap.keys().next().value;
      if (oldest !== undefined) {
        this.threadParentMap.delete(oldest);
      }
    }
    this.threadParentMap.set(cleanThread, cleanParent);
  }

  private async ensureSessionLoaded(): Promise<void> {
    if (this.sessionLoaded) return;
    if (this.sessionLoadPromise !== null) {
      return this.sessionLoadPromise;
    }
    const load = (async () => {
      const disk = await readPrivateJsonFile<PersistedDiscordSession>(
        this.rootDir,
        this.sessionFileName,
      );
      if (disk && disk.version === 1) {
        if (typeof disk.sessionId === "string" && disk.sessionId.trim().length > 0) {
          this.sessionId = disk.sessionId.trim();
        }
        if (typeof disk.lastSequence === "number" && Number.isInteger(disk.lastSequence)) {
          this.lastSequence = disk.lastSequence;
        }
        if (typeof disk.resumeGatewayUrl === "string" && disk.resumeGatewayUrl.trim().length > 0) {
          try {
            this.resumeGatewayUrl = validateDiscordGatewayUrl(
              disk.resumeGatewayUrl,
              "resume",
            ).toString();
          } catch {
            // Refuse tampered persisted resume URLs and fall back to pinned initial gateway.
            this.resumeGatewayUrl = null;
          }
        }
        if (this.sessionId !== null && this.lastSequence !== null) {
          this.resumePending = true;
        }
      }
      this.sessionLoaded = true;
    })();
    this.sessionLoadPromise = load;
    try {
      await load;
    } catch (error) {
      this.sessionLoadPromise = null;
      throw error;
    }
  }

  private persistSession(): Promise<void> {
    const snapshot: PersistedDiscordSession = {
      version: 1,
      sessionId: this.sessionId,
      resumeGatewayUrl: this.resumeGatewayUrl,
      lastSequence: this.lastSequence,
      updatedAt: new Date(this.now()).toISOString(),
    };
    const next = this.persistSessionQueue.then(
      () => writePrivateJsonFile(this.rootDir, this.sessionFileName, snapshot),
      () => writePrivateJsonFile(this.rootDir, this.sessionFileName, snapshot),
    );
    this.persistSessionQueue = next.catch(() => undefined);
    return next;
  }

  private clearSessionState(): void {
    this.sessionId = null;
    this.resumeGatewayUrl = null;
    this.lastSequence = null;
    this.resumePending = false;
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private detachSocket(closeCode?: number, closeReason?: string): void {
    this.clearHeartbeatTimer();
    const existing = this.socket;
    this.socket = null;
    if (!existing) return;
    existing.removeAllListeners?.();
    if (closeCode !== undefined) {
      try {
        existing.close(closeCode, closeReason);
      } catch {
        // Ignore already-closed transport during teardown.
      }
    }
  }

  private sendGatewayFrame(frame: DiscordGatewayPayload, ws?: ByoWebSocket | null): boolean {
    const target = ws ?? this.socket;
    if (!target || target.readyState !== BYO_WS_READY_STATE_OPEN) {
      return false;
    }
    try {
      target.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      this.lastError = redactOutboundError(error, [this.botToken]);
      return false;
    }
  }

  private scheduleNextHeartbeat(delayMs: number, ws: ByoWebSocket): void {
    this.clearHeartbeatTimer();
    const boundedDelay = clampTimerDelayMs(delayMs, 1);
    const timer = setTimeout(() => {
      this.heartbeatTimer = null;
      if (this.socket !== ws || this.abortController?.signal.aborted) return;

      // OP 11 Heartbeat ACK watchdog: missing ACK before next beat = zombified connection!
      if (this.awaitingHeartbeatAck) {
        this.zombifiedReconnectCount += 1;
        this.awaitingHeartbeatAck = false;
        this.lastError =
          "Discord Gateway heartbeat ACK timeout (zombified connection); reconnecting.";
        this.resumePending = Boolean(this.sessionId && this.lastSequence !== null);
        // Use non-1000 close code (4000) so Discord preserves the session for OP 6 Resume.
        this.detachSocket(4000, "heartbeat_ack_timeout");
        if (this.running && !this.abortController?.signal.aborted) {
          this.scheduleReconnect();
        } else {
          this.state = "backoff";
        }
        return;
      }

      this.awaitingHeartbeatAck = true;
      this.heartbeatsSent += 1;
      const sent = this.sendGatewayFrame(
        { op: DISCORD_GATEWAY_OP.HEARTBEAT, d: this.lastSequence },
        ws,
      );
      if (!sent && ws.readyState !== BYO_WS_READY_STATE_OPEN) {
        this.awaitingHeartbeatAck = false;
        this.resumePending = Boolean(this.sessionId && this.lastSequence !== null);
        this.detachSocket(4000, "heartbeat_send_failed");
        if (this.running && !this.abortController?.signal.aborted) {
          this.scheduleReconnect();
        }
        return;
      }

      if (this.heartbeatIntervalMs !== null && this.socket === ws) {
        this.scheduleNextHeartbeat(this.heartbeatIntervalMs, ws);
      }
    }, boundedDelay);
    timer.unref?.();
    this.heartbeatTimer = timer;
  }

  private sendIdentifyOrResume(ws: ByoWebSocket): void {
    if (this.resumePending && this.sessionId !== null && this.lastSequence !== null) {
      this.sendGatewayFrame(
        {
          op: DISCORD_GATEWAY_OP.RESUME,
          d: {
            token: this.botToken,
            session_id: this.sessionId,
            seq: this.lastSequence,
          },
        },
        ws,
      );
      return;
    }

    this.sendGatewayFrame(
      {
        op: DISCORD_GATEWAY_OP.IDENTIFY,
        d: {
          token: this.botToken,
          intents: this.intents,
          properties: {
            os: process.platform,
            browser: "qooqi",
            device: "qooqi",
          },
        },
      },
      ws,
    );
  }

  private resolveConnectUrl(): URL {
    if (this.resumePending && this.sessionId !== null && this.resumeGatewayUrl !== null) {
      return validateDiscordGatewayUrl(this.resumeGatewayUrl, "resume");
    }
    return validateDiscordGatewayUrl(DISCORD_GATEWAY_URL, "initial");
  }

  private scheduleReconnect(explicitDelayMs?: number): void {
    if (!this.running || this.abortController?.signal.aborted) return;
    if (this.reconnectPromise !== null) return;

    this.consecutiveFailures += 1;
    this.reconnectCount += 1;
    const rawDelay =
      explicitDelayMs ??
      jitterMs(
        exponentialBackoffMs(this.consecutiveFailures, this.baseBackoffMs, this.maxBackoffMs),
        { spread: 0.15, towards: "shorter" },
        this.random,
      );
    const delayMs = Math.max(0, Math.min(this.maxBackoffMs, Math.round(rawDelay)));
    this.state = "backoff";
    this.nextRetryAt = new Date(this.now() + delayMs).toISOString();

    const signal = this.abortController?.signal;
    let currentPromise: Promise<void> | null = null;
    currentPromise = (async () => {
      try {
        await this.sleepFn(delayMs, signal);
        if (!this.running || signal?.aborted) return;
        await this.connect(signal);
      } catch (error) {
        if (!this.running || signal?.aborted) return;
        if (error instanceof ExternalChannelError && error.code === "FEATURE_DISABLED") {
          this.running = false;
          this.state = "disabled";
          this.lastError = redactOutboundError(error, [this.botToken]);
          return;
        }
        this.lastError = redactOutboundError(error, [this.botToken]);
        if (this.reconnectPromise === currentPromise) {
          this.reconnectPromise = null;
        }
        this.scheduleReconnect();
      } finally {
        if (this.reconnectPromise === currentPromise) {
          this.reconnectPromise = null;
        }
      }
    })();

    this.reconnectPromise = currentPromise;
  }

  /**
   * Opens a Discord Gateway v10 WebSocket connection strictly to pinned
   * `wss://gateway.discord.gg/?v=10&encoding=json` (or validated `wss://*.discord.gg`
   * when resuming an existing session).
   */
  async connect(signal?: AbortSignal): Promise<void> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);
    const generation = ++this.connectGeneration;
    await this.ensureSessionLoaded();
    if (signal?.aborted || generation !== this.connectGeneration) {
      this.state = "stopped";
      return;
    }

    this.state = "connecting";
    const targetUrl = this.resolveConnectUrl();
    this.detachSocket();

    const ws = this.webSocketFactory(targetUrl.toString());
    this.socket = ws;

    ws.onOpen(() => {
      if (this.socket !== ws) return;
      this.lastError = null;
      this.nextRetryAt = null;
    });

    ws.onMessage((raw: string) => {
      if (this.socket !== ws) return;
      const task = this.handleRawFrame(raw, ws).catch((error: unknown) => {
        this.lastError = redactOutboundError(error, [this.botToken]);
      });
      this.activeInFlightPayloads.add(task);
      void task.finally(() => {
        this.activeInFlightPayloads.delete(task);
      });
    });

    ws.onError((error: Error) => {
      if (this.socket !== ws) return;
      this.lastError = redactOutboundError(
        `Discord Gateway error on ${targetUrl.hostname}: ${error.message}`,
        [this.botToken],
      );
    });

    ws.onClose((event: ByoWebSocketCloseEvent) => {
      if (this.socket !== ws) return;
      this.clearHeartbeatTimer();
      this.socket = null;
      ws.removeAllListeners?.();
      this.awaitingHeartbeatAck = false;

      if (!this.running || this.abortController?.signal.aborted) {
        this.state = "stopped";
        return;
      }

      if (DISCORD_FATAL_CLOSE_CODES.has(event.code)) {
        this.running = false;
        this.state = "error";
        this.clearSessionState();
        this.lastError = redactOutboundError(
          `Discord Gateway fatal close code ${event.code}${event.reason ? `: ${event.reason}` : ""}.`,
          [this.botToken],
        );
        return;
      }

      if (DISCORD_NON_RESUMABLE_CLOSE_CODES.has(event.code)) {
        this.clearSessionState();
      } else {
        this.resumePending = Boolean(this.sessionId && this.lastSequence !== null);
      }

      this.lastError = redactOutboundError(
        `Discord Gateway closed (code ${event.code}${event.reason ? `: ${event.reason}` : ""}).`,
        [this.botToken],
      );
      this.scheduleReconnect();
    });
  }

  private async handleRawFrame(
    raw: string,
    ws: ByoWebSocket,
  ): Promise<DiscordGatewayHandlingResult> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { op: -1, eventName: null, outcome: "ignored" };
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as { op?: unknown }).op !== "number"
    ) {
      return { op: -1, eventName: null, outcome: "ignored" };
    }
    return this.handleGatewayPayload(parsed as DiscordGatewayPayload, ws);
  }

  private async dispatchFlushedMessage(merged: ExternalInboundMessage): Promise<void> {
    const ids =
      merged.coalescedMessageIds && merged.coalescedMessageIds.length > 0
        ? merged.coalescedMessageIds
        : [merged.externalMessageId];

    let primaryMeta: PendingDiscordMetadata | undefined;
    let effectiveCeiling: ByoCapabilityCeiling =
      merged.trustTier === "owner_verified" ? "owner-routed" : "read-triage-only";

    for (const id of ids) {
      const meta = this.pendingMetadata.get(id);
      this.pendingMetadata.delete(id);
      if (meta) {
        primaryMeta ??= meta;
        if (meta.capabilityCeiling !== "owner-routed") {
          effectiveCeiling = "read-triage-only";
        }
      }
    }

    const inbound: ByoInboundMessage = {
      channelId: this.channelId,
      channelKind: "discord",
      externalMessageId: merged.externalMessageId,
      ...(primaryMeta?.workspaceOrGuildId !== undefined
        ? { workspaceOrGuildId: primaryMeta.workspaceOrGuildId }
        : {}),
      conversationId: primaryMeta?.rawChannelId ?? merged.conversationId,
      ...(primaryMeta?.parentChannelId !== undefined
        ? { parentChannelId: primaryMeta.parentChannelId }
        : {}),
      ...(primaryMeta?.threadKey !== undefined ? { threadKey: primaryMeta.threadKey } : {}),
      senderId: merged.senderId,
      ...(merged.senderDisplayName !== undefined
        ? { senderDisplayName: merged.senderDisplayName }
        : {}),
      text: merged.text,
      receivedAt: merged.receivedAt,
      trustTier: effectiveCeiling === "owner-routed" ? merged.trustTier : "external_untrusted",
      capabilityCeiling: effectiveCeiling,
      routeTarget: merged.routeTarget,
      coalescedMessageIds: ids,
    };

    const envelope = prepareByoRoutedInboundEnvelope(inbound);
    await this.onInboundMessage(envelope);
    this.lastMessageAt = new Date(this.now()).toISOString();
  }

  private resolveRouteTarget(
    guildId: string | undefined,
    channelId: string,
    parentChannelId: string | undefined,
    isDirectMessage: boolean,
  ): ExternalChannelRouteTarget | null {
    if (guildId !== undefined) {
      const exactScoped = this.channelRoutes.get(`${guildId}:${channelId}`);
      if (exactScoped) return exactScoped;
    }
    const exactChannel = this.channelRoutes.get(channelId);
    if (exactChannel) return exactChannel;

    if (parentChannelId !== undefined) {
      if (guildId !== undefined) {
        const parentScoped = this.channelRoutes.get(`${guildId}:${parentChannelId}`);
        if (parentScoped) return parentScoped;
      }
      const parentChannel = this.channelRoutes.get(parentChannelId);
      if (parentChannel) return parentChannel;
    }

    if (isDirectMessage) {
      return { kind: "qoomate" };
    }
    if (this.defaultChannelRouteTarget) {
      return this.defaultChannelRouteTarget;
    }
    return null;
  }

  private async handleMessageCreate(
    event: DiscordMessageCreateEvent,
  ): Promise<DiscordGatewayHandlingResult> {
    const guildId = event.guild_id?.trim() || undefined;
    const targetChannelId = event.channel_id?.trim() ?? "";
    const senderId = event.author?.id?.trim() ?? "";
    const text = (event.content ?? "").trim();

    const explicitParentId =
      event.parent_id?.trim() ||
      event.channel?.parent_id?.trim() ||
      event.thread?.parent_id?.trim() ||
      undefined;
    if (explicitParentId && targetChannelId.length > 0) {
      this.rememberThreadParent(targetChannelId, explicitParentId);
    }
    const parentChannelId = explicitParentId ?? this.threadParentMap.get(targetChannelId);

    const recordDrop = (reason: ByoDropReason): DiscordGatewayHandlingResult => {
      this.auditCounter.recordDrop("discord", reason);
      this.onDroppedMessage?.({
        channelId: this.channelId,
        ...(guildId !== undefined ? { workspaceOrGuildId: guildId } : {}),
        conversationId: targetChannelId || "unknown",
        senderId: senderId || "unknown",
        reason,
      });
      return {
        op: DISCORD_GATEWAY_OP.DISPATCH,
        eventName: "MESSAGE_CREATE",
        outcome: "dropped",
        dropReason: reason,
      };
    };

    // Ignore bot, webhook, and self-authored messages.
    if (
      event.author?.bot === true ||
      Boolean(event.webhook_id) ||
      (this.botUserId !== null && senderId === this.botUserId)
    ) {
      return recordDrop("bot_sender");
    }

    if (targetChannelId.length === 0 || senderId.length === 0 || text.length === 0) {
      return recordDrop("empty_message");
    }

    const channelType = event.channel_type ?? event.channel?.type;
    const isDirectMessage = guildId === undefined || channelType === DISCORD_CHANNEL_TYPE.DM;

    const access = evaluateCompiledByoChannelAccess(
      {
        channelKind: "discord",
        ...(guildId !== undefined ? { workspaceOrGuildId: guildId } : {}),
        channelId: targetChannelId,
        ...(parentChannelId !== undefined ? { parentChannelId } : {}),
        userId: senderId,
        isDirectMessage,
        isBot: false,
      },
      this.compiledAllowlist,
    );

    if (!access.allowed) {
      return recordDrop(access.reason);
    }

    // Hard security boundary: unconditionally refuse spoofed host approval directives.
    if (isSpoofedHostApprovalDirective(text)) {
      const refusal = rejectByoExternalHostApproval({
        channelId: this.channelId,
        channelKind: "discord",
        trustTier: access.trustTier,
      });
      const result = recordDrop("host_approval_spoof");
      if (access.trustTier === "owner_verified") {
        await this.sendMessage(
          {
            channelId: targetChannelId,
            text: refusal.error.message,
            replyToMessageId: event.id,
          },
          this.abortController?.signal,
        ).catch(() => undefined);
      }
      return result;
    }

    const routeTarget = this.resolveRouteTarget(
      guildId,
      targetChannelId,
      parentChannelId,
      isDirectMessage,
    );
    if (!routeTarget) {
      return recordDrop("unmapped_route");
    }

    const isThread =
      parentChannelId !== undefined ||
      channelType === DISCORD_CHANNEL_TYPE.PUBLIC_THREAD ||
      channelType === DISCORD_CHANNEL_TYPE.PRIVATE_THREAD ||
      channelType === DISCORD_CHANNEL_TYPE.ANNOUNCEMENT_THREAD;

    const externalMessageId = event.id?.trim() || `${targetChannelId}:${this.now()}`;
    const receivedAt =
      typeof event.timestamp === "string" && !Number.isNaN(Date.parse(event.timestamp))
        ? new Date(Date.parse(event.timestamp)).toISOString()
        : new Date(this.now()).toISOString();
    const senderDisplayName = formatDiscordAuthorDisplayName(event.author);

    const previousMeta = this.pendingMetadata.get(externalMessageId);
    setBoundedMapEntry(
      this.pendingMetadata,
      externalMessageId,
      {
        ...(guildId !== undefined ? { workspaceOrGuildId: guildId } : {}),
        rawChannelId: targetChannelId,
        ...(parentChannelId !== undefined ? { parentChannelId } : {}),
        ...(isThread ? { threadKey: targetChannelId } : {}),
        capabilityCeiling: access.capabilityCeiling,
      },
      MAX_PENDING_DISCORD_METADATA,
    );

    let ingestResult: IngestMessageResult;
    try {
      ingestResult = await this.coalescer.ingest({
        channelId: this.channelId,
        channelKind: "discord" as unknown as ExternalChannelKind,
        externalMessageId,
        conversationId: targetChannelId,
        senderId,
        ...(senderDisplayName !== undefined ? { senderDisplayName } : {}),
        text,
        receivedAt,
        trustTier: access.trustTier,
        routeTarget,
      });
    } catch (error) {
      if (previousMeta !== undefined) {
        this.pendingMetadata.set(externalMessageId, previousMeta);
      } else {
        this.pendingMetadata.delete(externalMessageId);
      }
      throw error;
    }

    if (ingestResult.duplicate) {
      if (previousMeta !== undefined) {
        this.pendingMetadata.set(externalMessageId, previousMeta);
      } else {
        this.pendingMetadata.delete(externalMessageId);
      }
      this.auditCounter.recordDrop("discord", "duplicate_message");
      return {
        op: DISCORD_GATEWAY_OP.DISPATCH,
        eventName: "MESSAGE_CREATE",
        outcome: "duplicate",
        dropReason: "duplicate_message",
      };
    }

    if (!ingestResult.accepted) {
      if (previousMeta !== undefined) {
        this.pendingMetadata.set(externalMessageId, previousMeta);
      } else {
        this.pendingMetadata.delete(externalMessageId);
      }
      return {
        op: DISCORD_GATEWAY_OP.DISPATCH,
        eventName: "MESSAGE_CREATE",
        outcome: "ignored",
      };
    }

    this.auditCounter.recordAllowed(access.capabilityCeiling);

    return {
      op: DISCORD_GATEWAY_OP.DISPATCH,
      eventName: "MESSAGE_CREATE",
      outcome: "processed",
    };
  }

  /**
   * Processes a decoded Discord Gateway v10 frame across all lifecycle opcodes:
   * OP 10 Hello, OP 1 Heartbeat request, OP 11 Heartbeat ACK, OP 0 Dispatch
   * (`READY`, `RESUMED`, `THREAD_CREATE`, `MESSAGE_CREATE`), OP 7 Reconnect,
   * and OP 9 Invalid Session.
   */
  async handleGatewayPayload(
    payload: DiscordGatewayPayload,
    socketOverride?: ByoWebSocket,
  ): Promise<DiscordGatewayHandlingResult> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);

    const activeSocket = socketOverride ?? this.socket;
    if (typeof payload.s === "number" && Number.isInteger(payload.s)) {
      this.lastSequence = payload.s;
    }

    switch (payload.op) {
      case DISCORD_GATEWAY_OP.HELLO: {
        const helloData = payload.d as { readonly heartbeat_interval?: unknown } | undefined;
        const interval = helloData?.heartbeat_interval;
        if (typeof interval !== "number" || !Number.isFinite(interval) || interval <= 0) {
          throw new ExternalChannelError({
            code: "TRANSPORT_ERROR",
            message: "Discord Gateway OP 10 Hello carried an invalid heartbeat_interval.",
          });
        }
        this.heartbeatIntervalMs = Math.max(10, Math.floor(interval));
        this.awaitingHeartbeatAck = false;

        if (activeSocket && !this.abortController?.signal.aborted) {
          const jitterFactor = Math.min(0.95, Math.max(0.05, this.random()));
          const firstDelayMs = Math.max(1, Math.round(this.heartbeatIntervalMs * jitterFactor));
          this.scheduleNextHeartbeat(firstDelayMs, activeSocket);
          this.sendIdentifyOrResume(activeSocket);
        }

        return { op: payload.op, eventName: null, outcome: "hello" };
      }

      case DISCORD_GATEWAY_OP.HEARTBEAT: {
        // Server-requested immediate heartbeat.
        this.heartbeatsSent += 1;
        this.sendGatewayFrame(
          { op: DISCORD_GATEWAY_OP.HEARTBEAT, d: this.lastSequence },
          activeSocket,
        );
        return { op: payload.op, eventName: null, outcome: "heartbeat_sent" };
      }

      case DISCORD_GATEWAY_OP.HEARTBEAT_ACK: {
        this.awaitingHeartbeatAck = false;
        this.heartbeatAcksReceived += 1;
        this.lastHeartbeatAckAt = new Date(this.now()).toISOString();
        return { op: payload.op, eventName: null, outcome: "heartbeat_ack" };
      }

      case DISCORD_GATEWAY_OP.RECONNECT: {
        this.resumePending = Boolean(this.sessionId && this.lastSequence !== null);
        this.detachSocket(4000, "gateway_reconnect");
        if (this.running && !this.abortController?.signal.aborted) {
          this.scheduleReconnect();
        } else {
          this.state = "backoff";
        }
        return { op: payload.op, eventName: null, outcome: "reconnect" };
      }

      case DISCORD_GATEWAY_OP.INVALID_SESSION: {
        const resumable = payload.d === true;
        if (resumable && this.sessionId !== null && this.lastSequence !== null) {
          this.resumePending = true;
          this.detachSocket(4000, "invalid_session_resumable");
        } else {
          this.clearSessionState();
          await this.persistSession().catch(() => undefined);
          this.detachSocket(1000, "invalid_session");
        }
        if (this.running && !this.abortController?.signal.aborted) {
          this.scheduleReconnect();
        } else if (this.state !== "stopped") {
          this.state = "backoff";
        }
        return { op: payload.op, eventName: null, outcome: "invalid_session" };
      }

      case DISCORD_GATEWAY_OP.DISPATCH: {
        const eventName = typeof payload.t === "string" ? payload.t : null;
        if (eventName === "READY") {
          const ready = payload.d as DiscordReadyEvent | undefined;
          if (
            !ready ||
            typeof ready.session_id !== "string" ||
            ready.session_id.trim().length === 0
          ) {
            throw new ExternalChannelError({
              code: "TRANSPORT_ERROR",
              message: "Discord Gateway READY payload missing session_id.",
            });
          }

          let validatedResumeUrl: string | null = null;
          if (
            typeof ready.resume_gateway_url === "string" &&
            ready.resume_gateway_url.trim().length > 0
          ) {
            validatedResumeUrl = validateDiscordGatewayUrl(
              ready.resume_gateway_url.trim(),
              "resume",
            ).toString();
          }

          this.sessionId = ready.session_id.trim();
          this.resumeGatewayUrl = validatedResumeUrl;
          if (typeof ready.user?.id === "string" && ready.user.id.trim().length > 0) {
            this.botUserId = ready.user.id.trim();
          }
          this.state = "connected";
          this.consecutiveFailures = 0;
          this.resumePending = false;
          this.nextRetryAt = null;
          this.lastError = null;
          this.lastConnectedAt = new Date(this.now()).toISOString();
          await this.persistSession();
          return { op: payload.op, eventName, outcome: "ready" };
        }

        if (eventName === "RESUMED") {
          this.state = "connected";
          this.consecutiveFailures = 0;
          this.resumePending = false;
          this.nextRetryAt = null;
          this.lastError = null;
          this.lastConnectedAt = new Date(this.now()).toISOString();
          await this.persistSession();
          return { op: payload.op, eventName, outcome: "resumed" };
        }

        if (eventName === "THREAD_CREATE") {
          const thread = payload.d as DiscordThreadCreateEvent | undefined;
          if (thread?.id && thread.parent_id) {
            this.rememberThreadParent(thread.id, thread.parent_id);
          }
          return { op: payload.op, eventName, outcome: "ignored" };
        }

        if (eventName === "MESSAGE_CREATE") {
          const messageEvent = payload.d as DiscordMessageCreateEvent | undefined;
          if (!messageEvent) {
            return { op: payload.op, eventName, outcome: "ignored" };
          }
          return this.handleMessageCreate(messageEvent);
        }

        return { op: payload.op, eventName, outcome: "ignored" };
      }

      default:
        return { op: payload.op, eventName: null, outcome: "ignored" };
    }
  }

  /**
   * Sends a Discord reply strictly via `POST https://discord.com/api/v10/channels/{channelId}/messages`
   * (`redirect: "error"`), applying mandatory `outboundRedaction.ts`, `<= 2000` char chunking,
   * ping-injection protection (`allowed_mentions: { parse: [] }`), and HTTP `429 retry_after` handling.
   */
  async sendMessage(
    input: {
      readonly channelId: string;
      readonly text: string;
      readonly replyToMessageId?: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<DiscordSendResult> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);

    const targetChannelId = input.channelId.trim();
    if (!DISCORD_SNOWFLAKE_PATTERN.test(targetChannelId)) {
      throw new ExternalChannelError({
        code: "INVALID_CONFIG",
        message: "Discord channelId must be a numeric snowflake.",
      });
    }

    const scrubbed = redactOutboundText(input.text, [this.botToken]);
    const chunks = chunkMessageText(scrubbed.text, DISCORD_MAX_MESSAGE_LENGTH);
    if (chunks.length === 0) {
      return { messageIds: [], chunksSent: 0, redacted: scrubbed.redacted };
    }

    const endpoint = validateDiscordRestApiUrl(
      `${DISCORD_API_BASE_URL}/channels/${targetChannelId}/messages`,
    );
    const replyRef =
      input.replyToMessageId !== undefined &&
      DISCORD_SNOWFLAKE_PATTERN.test(input.replyToMessageId.trim())
        ? input.replyToMessageId.trim()
        : undefined;

    const messageIds: string[] = [];

    for (const [index, chunk] of chunks.entries()) {
      const payload = {
        content: chunk,
        allowed_mentions: { parse: [] as string[] },
        ...(index === 0 && replyRef !== undefined
          ? { message_reference: { message_id: replyRef } }
          : {}),
      };

      let sent = false;
      for (let attempt = 0; attempt <= this.maxRateLimitRetries; attempt += 1) {
        const response = await this.fetchImpl(endpoint.toString(), {
          method: "POST",
          headers: {
            authorization: `Bot ${this.botToken}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(payload),
          redirect: "error",
          signal: withRequestDeadline(signal, EXTERNAL_CHANNEL_REQUEST_TIMEOUT_MS),
        });

        let body: DiscordRestMessageResponse | null = null;
        try {
          body = (await readResponseJsonWithinLimit(
            response,
            EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES,
          )) as DiscordRestMessageResponse;
        } catch {
          await discardResponseBody(response);
          body = null;
        }

        if (response.status === 429) {
          const retryAfterMs = parseDiscordRetryAfterMs(response, body) ?? this.baseBackoffMs;
          if (attempt < this.maxRateLimitRetries) {
            await this.sleepFn(retryAfterMs, signal);
            continue;
          }
          throw new ExternalChannelError({
            code: "RATE_LIMITED",
            retryAfterMs,
            message: redactOutboundError(
              body?.message ?? "Discord message send rate limited (HTTP 429).",
              [this.botToken],
            ),
          });
        }

        if (!response.ok) {
          throw new ExternalChannelError({
            code: "TRANSPORT_ERROR",
            message: redactOutboundError(
              body?.message ?? `Discord message send failed (HTTP ${response.status}).`,
              [this.botToken],
            ),
          });
        }

        if (typeof body?.id === "string" && body.id.length > 0) {
          messageIds.push(body.id);
        }
        sent = true;
        break;
      }

      if (!sent) {
        throw new ExternalChannelError({
          code: "RATE_LIMITED",
          retryAfterMs: this.baseBackoffMs,
          message: "Discord message send exhausted rate limit retries.",
        });
      }
    }

    return {
      messageIds,
      chunksSent: chunks.length,
      redacted: scrubbed.redacted,
    };
  }

  async flushPendingMessages(): Promise<number> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);
    return this.coalescer.flushAll();
  }

  /**
   * Starts the Discord Gateway v10 transport with automatic bounded reconnect & resume.
   */
  async start(): Promise<void> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);
    if (this.running) return;
    this.running = true;
    const controller = new AbortController();
    this.abortController = controller;

    const runStart = (async () => {
      try {
        await this.connect(controller.signal);
      } catch (error) {
        if (!this.running || controller.signal.aborted) return;
        this.lastError = redactOutboundError(error, [this.botToken]);
        this.scheduleReconnect();
      }
    })();
    this.startPromise = runStart;
    try {
      await runStart;
    } finally {
      if (this.startPromise === runStart) {
        this.startPromise = null;
      }
    }
  }

  /**
   * Stops Gateway transport, clears heartbeat timers, cancels reconnects, drains
   * in-flight events, and disposes the coalescer cleanly.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.connectGeneration += 1;
    this.clearHeartbeatTimer();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.detachSocket(1000, "client_stop");
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
      this.startPromise = null;
    }
    if (this.reconnectPromise) {
      await this.reconnectPromise.catch(() => undefined);
      this.reconnectPromise = null;
    }
    if (this.activeInFlightPayloads.size > 0) {
      await Promise.all(this.activeInFlightPayloads);
    }
    this.detachSocket(1000, "client_stop");
    if (this.sessionId !== null && isByoSlackDiscordChannelsEnabled(this.featureGate)) {
      await this.persistSession().catch(() => undefined);
    }
    await this.persistSessionQueue;
    await this.coalescer.dispose();
    this.pendingMetadata.clear();
    this.state = "stopped";
  }

  getAuditSnapshot(): ByoChannelAuditSnapshot {
    return this.auditCounter.snapshot();
  }

  getStatusSnapshot(): DiscordGatewayDriverStatusSnapshot {
    let resumeGatewayHost: string | null = null;
    if (this.resumeGatewayUrl) {
      try {
        resumeGatewayHost = new URL(this.resumeGatewayUrl).hostname;
      } catch {
        resumeGatewayHost = null;
      }
    }
    return {
      channelId: this.channelId,
      channelKind: "discord",
      state: this.state,
      intents: this.intents,
      credentials: this.credentialSummaries,
      sessionId: this.sessionId,
      resumeGatewayHost,
      lastSequence: this.lastSequence,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      awaitingHeartbeatAck: this.awaitingHeartbeatAck,
      heartbeatsSent: this.heartbeatsSent,
      heartbeatAcksReceived: this.heartbeatAcksReceived,
      zombifiedReconnectCount: this.zombifiedReconnectCount,
      reconnectCount: this.reconnectCount,
      consecutiveFailures: this.consecutiveFailures,
      lastConnectedAt: this.lastConnectedAt,
      lastHeartbeatAckAt: this.lastHeartbeatAckAt,
      lastMessageAt: this.lastMessageAt,
      nextRetryAt: this.nextRetryAt,
      lastError: this.lastError,
      audit: this.auditCounter.snapshot(),
    };
  }
}
