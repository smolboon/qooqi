// FILE: slackSocketDriver.ts
// Purpose: Clean-room MIT BYO Slack Socket Mode driver: pinned `https://slack.com/api/apps.connections.open`
//          and `*.slack.com` / `*.slack-msgs.com` `wss://` validation, immediate envelope ACK,
//          `MessageCoalescer` retry deduplication, bounded exponential reconnect backoff on
//          `disconnect` / close, bot/subtype filtering, fail-closed allowlist & non-owner
//          `read-triage-only` ceiling, DM -> QooMate and `thread_ts` -> Mate/Hub routing,
//          `trustBoundary.ts` untrusted wrapping, mandatory `outboundRedaction.ts`, and <= 4000 chunking.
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
import { setBoundedMapEntry, sleepWithAbort } from "./boundedStructures.ts";
import {
  ByoChannelAuditCounter,
  BYO_WS_READY_STATE_OPEN,
  assertByoSlackDiscordChannelsEnabled,
  compileByoChannelAllowlist,
  createNodeByoWebSocket,
  evaluateCompiledByoChannelAccess,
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

export const SLACK_API_ORIGIN = "https://slack.com";
export const SLACK_CONNECTIONS_OPEN_URL = `${SLACK_API_ORIGIN}/api/apps.connections.open`;
export const SLACK_POST_MESSAGE_URL = `${SLACK_API_ORIGIN}/api/chat.postMessage`;
export const SLACK_MAX_MESSAGE_LENGTH = 4_000;
export const SLACK_DEFAULT_BASE_BACKOFF_MS = 1_000;
export const SLACK_DEFAULT_MAX_BACKOFF_MS = 60_000;
export const SLACK_MAX_RETRY_AFTER_MS = 300_000;

const SLACK_APP_TOKEN_PATTERN = /^xapp-[0-9A-Za-z-]{16,}$/;
const SLACK_BOT_TOKEN_PATTERN = /^xoxb-[0-9A-Za-z-]{16,}$/;
const SLACK_SOCKET_HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:slack\.com|slack-msgs\.com)$/;
const ALLOWED_SLACK_API_PATHS = new Set<string>([
  "/api/apps.connections.open",
  "/api/chat.postMessage",
]);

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
 * Validates that a Slack Web API endpoint is strictly pinned to
 * `https://slack.com/api/apps.connections.open` or `https://slack.com/api/chat.postMessage`.
 */
export function validateSlackApiUrl(rawUrl: string | URL): URL {
  const rawString = rawUrl instanceof URL ? rawUrl.toString() : rawUrl;
  assertNoUrlTraversal(rawString, "Slack API URL");

  let parsed: URL;
  try {
    parsed = new URL(rawString);
  } catch (cause) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "Invalid Slack API URL.",
      cause,
    });
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "slack.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `Slack driver refuses non-pinned API origin "${parsed.origin}"; only ${SLACK_API_ORIGIN} is allowed.`,
    });
  }

  if (parsed.pathname !== "/" && !ALLOWED_SLACK_API_PATHS.has(parsed.pathname)) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `Slack driver refuses non-pinned API path "${parsed.pathname}".`,
    });
  }

  return parsed;
}

/**
 * Validates that a Socket Mode WebSocket URL returned by `apps.connections.open`
 * uses `wss:` strictly on `*.slack.com` or `*.slack-msgs.com` with no custom port,
 * no embedded credentials, and no path traversal.
 */
export function validateSlackSocketUrl(rawUrl: string | URL): URL {
  const rawString = rawUrl instanceof URL ? rawUrl.toString() : rawUrl;
  assertNoUrlTraversal(rawString, "Slack Socket Mode URL");

  let parsed: URL;
  try {
    parsed = new URL(rawString);
  } catch (cause) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "Invalid Slack Socket Mode WebSocket URL.",
      cause,
    });
  }

  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "wss:" ||
    !SLACK_SOCKET_HOST_PATTERN.test(host) ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `Slack Socket Mode refuses non-pinned WebSocket host "${parsed.protocol}//${host}"; only wss://*.slack.com and wss://*.slack-msgs.com are allowed.`,
    });
  }

  return parsed;
}

export interface SlackEventMessage {
  readonly type: string;
  readonly channel?: string;
  readonly channel_type?: "im" | "mpim" | "channel" | "group" | string;
  readonly team?: string;
  readonly user?: string;
  readonly text?: string;
  readonly ts?: string;
  readonly thread_ts?: string;
  readonly bot_id?: string;
  readonly bot_profile?: Readonly<Record<string, unknown>>;
  readonly subtype?: string;
}

export interface SlackEventsApiPayload {
  readonly team_id?: string;
  readonly api_app_id?: string;
  readonly event_id?: string;
  readonly event_time?: number;
  readonly event?: SlackEventMessage;
}

export interface SlackSocketModeEnvelope {
  readonly type: string;
  readonly envelope_id?: string;
  readonly accepts_response_payload?: boolean;
  readonly retry_attempt?: number;
  readonly retry_reason?: string;
  readonly reason?: string;
  readonly payload?: SlackEventsApiPayload;
}

interface SlackConnectionsOpenResponse {
  readonly ok: boolean;
  readonly url?: string;
  readonly error?: string;
}

interface SlackPostMessageResponse {
  readonly ok: boolean;
  readonly ts?: string;
  readonly channel?: string;
  readonly error?: string;
}

export interface SlackSocketDriverOptions {
  readonly channelId: ExternalChannelId;
  /** Slack App-Level Socket Mode token (`xapp-*`). */
  readonly appToken: string;
  /** Slack Bot User OAuth token (`xoxb-*`). */
  readonly botToken: string;
  /** Isolated external-channels storage directory (`<qooqiHome>/userdata/external-channels`). */
  readonly rootDir: string;
  /** Fail-closed workspace + channel + user allowlist. Empty denies ALL traffic. */
  readonly allowlist: ByoChannelAllowlist;
  /** Optional bot user ID (`U...`) for additional self-message filtering. */
  readonly botUserId?: string | undefined;
  /** Optional feature-gate overrides (Stable `production` is always authoritatively refused). */
  readonly featureGate?: ByoChannelFeatureGateOptions | undefined;
  /** Optional API origin override; validated strictly against `https://slack.com`. */
  readonly apiOrigin?: string | undefined;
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
  /**
   * Channel/thread route map keyed by `"<channelId>:<thread_ts>"` or `"<channelId>"`
   * targeting a Mate or Hub (DMs route to QooMate by default).
   */
  readonly threadRoutes?: Readonly<Record<string, ExternalChannelRouteTarget>> | undefined;
  /** Optional fallback Mate/Hub route for allowlisted channel messages with no explicit entry. */
  readonly defaultChannelRouteTarget?: ExternalChannelRouteTarget | undefined;
  readonly onInboundMessage: (envelope: ByoRoutedInboundEnvelope) => Promise<void>;
  readonly onDroppedMessage?: (event: {
    readonly channelId: ExternalChannelId;
    readonly workspaceOrGuildId?: string;
    readonly conversationId: string;
    readonly senderId: string;
    readonly reason: ByoDropReason;
  }) => void;
}

export interface SlackEnvelopeHandlingResult {
  readonly type: string;
  readonly acknowledged: boolean;
  readonly outcome: "hello" | "disconnect" | "processed" | "duplicate" | "dropped" | "ignored";
  readonly dropReason?: ByoDropReason;
}

export interface SlackSendResult {
  readonly messageTimestamps: readonly string[];
  readonly chunksSent: number;
  readonly redacted: boolean;
}

export interface SlackSocketDriverStatusSnapshot {
  readonly channelId: ExternalChannelId;
  readonly channelKind: "slack";
  readonly state: ByoConnectionState;
  readonly credentials: readonly RedactedCredentialSummary[];
  readonly acknowledgedEnvelopes: number;
  readonly reconnectCount: number;
  readonly consecutiveFailures: number;
  readonly lastConnectedAt: string | null;
  readonly lastMessageAt: string | null;
  readonly nextRetryAt: string | null;
  readonly lastError: string | null;
  readonly audit: ByoChannelAuditSnapshot;
}

interface PendingSlackMetadata {
  readonly workspaceOrGuildId?: string;
  readonly rawChannelId: string;
  readonly threadKey?: string;
  readonly capabilityCeiling: ByoCapabilityCeiling;
}

const MAX_PENDING_SLACK_METADATA = 10_000;

function parseSlackRetryAfterMs(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number.parseFloat(header.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(SLACK_MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1_000));
}

function extractSlackTicketSecret(socketUrl: URL): string | null {
  const ticket = socketUrl.searchParams.get("ticket")?.trim() ?? "";
  return ticket.length >= 8 ? ticket : null;
}

function sanitizeSocketOriginForDiagnostics(socketUrl: URL): string {
  return `${socketUrl.protocol}//${socketUrl.hostname}${socketUrl.pathname}`;
}

export class SlackSocketModeDriver {
  readonly channelId: ExternalChannelId;
  readonly channelKind = "slack" as const;

  private readonly appToken: string;
  private readonly botToken: string;
  private readonly botUserId: string | undefined;
  private readonly compiledAllowlist: CompiledByoChannelAllowlist;
  private readonly featureGate: ByoChannelFeatureGateOptions | undefined;
  private readonly fetchImpl: ExternalChannelFetch;
  private readonly webSocketFactory: ByoWebSocketFactory;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly threadRoutes: ReadonlyMap<string, ExternalChannelRouteTarget>;
  private readonly defaultChannelRouteTarget: ExternalChannelRouteTarget | undefined;
  private readonly onInboundMessage: (envelope: ByoRoutedInboundEnvelope) => Promise<void>;
  private readonly onDroppedMessage: SlackSocketDriverOptions["onDroppedMessage"];
  private readonly auditCounter: ByoChannelAuditCounter;
  private readonly coalescer: MessageCoalescer;
  private readonly pendingMetadata = new Map<string, PendingSlackMetadata>();
  private readonly credentialSummaries: readonly RedactedCredentialSummary[];

  private state: ByoConnectionState = "idle";
  private socket: ByoWebSocket | null = null;
  private socketTicketSecret: string | null = null;
  private abortController: AbortController | null = null;
  private connectGeneration = 0;
  private startPromise: Promise<void> | null = null;
  private reconnectPromise: Promise<void> | null = null;
  private activeInFlightEnvelopes = new Set<Promise<unknown>>();
  private running = false;
  private acknowledgedEnvelopes = 0;
  private reconnectCount = 0;
  private consecutiveFailures = 0;
  private lastConnectedAt: string | null = null;
  private lastMessageAt: string | null = null;
  private nextRetryAt: string | null = null;
  private lastError: string | null = null;

  constructor(options: SlackSocketDriverOptions) {
    // Authoritative fail-closed Stable refusal BEFORE any state/secret/coalescer setup.
    assertByoSlackDiscordChannelsEnabled(options.featureGate);

    const trimmedAppToken = options.appToken.trim();
    const trimmedBotToken = options.botToken.trim();
    if (!SLACK_APP_TOKEN_PATTERN.test(trimmedAppToken)) {
      throw new ExternalChannelError({
        code: "INVALID_CONFIG",
        message: "Slack Socket Mode appToken must be a valid xapp-* token.",
      });
    }
    if (!SLACK_BOT_TOKEN_PATTERN.test(trimmedBotToken)) {
      throw new ExternalChannelError({
        code: "INVALID_CONFIG",
        message: "Slack botToken must be a valid xoxb-* token.",
      });
    }

    if (options.apiOrigin !== undefined) {
      validateSlackApiUrl(options.apiOrigin);
    }

    this.channelId = options.channelId;
    this.appToken = trimmedAppToken;
    this.botToken = trimmedBotToken;
    this.botUserId = options.botUserId?.trim() || undefined;
    this.compiledAllowlist = compileByoChannelAllowlist(options.allowlist);
    this.featureGate = options.featureGate;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.webSocketFactory = options.webSocketFactory ?? createNodeByoWebSocket;
    this.sleepFn = options.sleep ?? sleepWithAbort;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.baseBackoffMs = Math.max(20, options.baseBackoffMs ?? SLACK_DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? SLACK_DEFAULT_MAX_BACKOFF_MS,
    );
    this.maxRateLimitRetries = Math.max(0, Math.min(5, options.maxRateLimitRetries ?? 2));
    this.threadRoutes = new Map(Object.entries(options.threadRoutes ?? {}));
    this.defaultChannelRouteTarget = options.defaultChannelRouteTarget;
    this.onInboundMessage = options.onInboundMessage;
    this.onDroppedMessage = options.onDroppedMessage;
    this.auditCounter = new ByoChannelAuditCounter(this.now);

    registerSecretValue(this.appToken);
    registerSecretValue(this.botToken);

    const createdAt = new Date(this.now()).toISOString();
    this.credentialSummaries = [
      {
        keyId: "slack-app-token",
        label: "Socket Mode App Token",
        fingerprint: credentialFingerprint(this.appToken),
        createdAt,
        enabled: true,
      },
      {
        keyId: "slack-bot-token",
        label: "Bot User OAuth Token",
        fingerprint: credentialFingerprint(this.botToken),
        createdAt,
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

  private activeSecrets(): readonly string[] {
    return this.socketTicketSecret
      ? [this.appToken, this.botToken, this.socketTicketSecret]
      : [this.appToken, this.botToken];
  }

  private async dispatchFlushedMessage(merged: ExternalInboundMessage): Promise<void> {
    const ids =
      merged.coalescedMessageIds && merged.coalescedMessageIds.length > 0
        ? merged.coalescedMessageIds
        : [merged.externalMessageId];

    let primaryMeta: PendingSlackMetadata | undefined;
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

    const rawChannelId =
      primaryMeta?.rawChannelId ?? merged.conversationId.split(":", 1)[0] ?? merged.conversationId;
    const inbound: ByoInboundMessage = {
      channelId: this.channelId,
      channelKind: "slack",
      externalMessageId: merged.externalMessageId,
      ...(primaryMeta?.workspaceOrGuildId !== undefined
        ? { workspaceOrGuildId: primaryMeta.workspaceOrGuildId }
        : {}),
      conversationId: rawChannelId,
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
    channel: string,
    isDirectMessage: boolean,
    threadTs: string | undefined,
    messageTs: string | undefined,
  ): ExternalChannelRouteTarget | null {
    if (threadTs !== undefined) {
      const scopedThread = this.threadRoutes.get(`${channel}:${threadTs}`);
      if (scopedThread) return scopedThread;
    }
    if (messageTs !== undefined) {
      const scopedMessage = this.threadRoutes.get(`${channel}:${messageTs}`);
      if (scopedMessage) return scopedMessage;
    }
    const scopedChannel = this.threadRoutes.get(channel);
    if (scopedChannel) return scopedChannel;
    if (isDirectMessage) {
      return { kind: "qoomate" };
    }
    if (this.defaultChannelRouteTarget) {
      return this.defaultChannelRouteTarget;
    }
    return null;
  }

  /**
   * Calls pinned `https://slack.com/api/apps.connections.open` (`redirect: "error"`)
   * with the `xapp-*` App-Level token and strictly validates that the returned
   * Socket Mode WebSocket URL is `wss://*.slack.com` or `wss://*.slack-msgs.com`.
   */
  async openConnectionUrl(signal?: AbortSignal): Promise<URL> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);

    const endpoint = validateSlackApiUrl(SLACK_CONNECTIONS_OPEN_URL);
    const response = await this.fetchImpl(endpoint.toString(), {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.appToken}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      redirect: "error",
      signal: withRequestDeadline(signal, EXTERNAL_CHANNEL_REQUEST_TIMEOUT_MS),
    });

    if (response.status === 429) {
      await discardResponseBody(response);
      const retryAfterMs = parseSlackRetryAfterMs(response) ?? this.baseBackoffMs;
      throw new ExternalChannelError({
        code: "RATE_LIMITED",
        retryAfterMs,
        message: "Slack apps.connections.open rate limited.",
      });
    }

    let body: SlackConnectionsOpenResponse | null = null;
    try {
      body = (await readResponseJsonWithinLimit(
        response,
        EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES,
      )) as SlackConnectionsOpenResponse;
    } catch {
      await discardResponseBody(response);
      body = null;
    }

    if (!response.ok || !body?.ok || typeof body.url !== "string" || body.url.trim().length === 0) {
      throw new ExternalChannelError({
        code: "TRANSPORT_ERROR",
        message: redactOutboundError(
          body?.error ?? `Slack apps.connections.open failed (HTTP ${response.status}).`,
          this.activeSecrets(),
        ),
      });
    }

    const validated = validateSlackSocketUrl(body.url.trim());
    const ticket = extractSlackTicketSecret(validated);
    if (ticket !== null) {
      this.socketTicketSecret = ticket;
      registerSecretValue(ticket);
    }
    return validated;
  }

  /**
   * Opens a Socket Mode WebSocket connection once (used directly in tests or by `start()`).
   */
  async connect(signal?: AbortSignal): Promise<void> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);
    const generation = ++this.connectGeneration;
    this.state = "connecting";

    const socketUrl = await this.openConnectionUrl(signal);
    if (signal?.aborted || generation !== this.connectGeneration) {
      this.state = "stopped";
      return;
    }

    this.detachSocket(false);

    const ws = this.webSocketFactory(socketUrl.toString());
    this.socket = ws;

    ws.onOpen(() => {
      if (this.socket !== ws) return;
      this.state = "connected";
      this.consecutiveFailures = 0;
      this.nextRetryAt = null;
      this.lastError = null;
      this.lastConnectedAt = new Date(this.now()).toISOString();
    });

    ws.onMessage((raw: string) => {
      if (this.socket !== ws) return;
      const task = this.handleRawFrame(raw, ws).catch((error: unknown) => {
        this.lastError = redactOutboundError(error, this.activeSecrets());
      });
      this.activeInFlightEnvelopes.add(task);
      void task.finally(() => {
        this.activeInFlightEnvelopes.delete(task);
      });
    });

    ws.onError((error: Error) => {
      if (this.socket !== ws) return;
      this.lastError = redactOutboundError(
        `Slack Socket Mode error on ${sanitizeSocketOriginForDiagnostics(socketUrl)}: ${error.message}`,
        this.activeSecrets(),
      );
    });

    ws.onClose((event: ByoWebSocketCloseEvent) => {
      if (this.socket !== ws) return;
      this.socket = null;
      ws.removeAllListeners?.();
      if (!this.running || this.abortController?.signal.aborted) {
        this.state = "stopped";
        return;
      }
      this.lastError = redactOutboundError(
        `Slack Socket Mode closed (code ${event.code}${event.reason ? `: ${event.reason}` : ""}).`,
        this.activeSecrets(),
      );
      this.scheduleReconnect();
    });
  }

  private detachSocket(closeSocket: boolean): void {
    const existing = this.socket;
    this.socket = null;
    if (!existing) return;
    existing.removeAllListeners?.();
    if (closeSocket) {
      try {
        existing.close(1000, "client_disconnect");
      } catch {
        // Ignore already-closed transport during teardown.
      }
    }
  }

  private acknowledgeEnvelope(envelopeId: string, ws: ByoWebSocket | null): boolean {
    const target = ws ?? this.socket;
    if (!target || target.readyState !== BYO_WS_READY_STATE_OPEN) {
      return false;
    }
    try {
      target.send(JSON.stringify({ envelope_id: envelopeId }));
    } catch (error) {
      this.lastError = redactOutboundError(error, this.activeSecrets());
      return false;
    }
    this.acknowledgedEnvelopes += 1;
    return true;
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
          this.lastError = redactOutboundError(error, this.activeSecrets());
          return;
        }
        this.lastError = redactOutboundError(error, this.activeSecrets());
        const retryAfter =
          error instanceof ExternalChannelError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : undefined;
        if (this.reconnectPromise === currentPromise) {
          this.reconnectPromise = null;
        }
        this.scheduleReconnect(retryAfter);
      } finally {
        if (this.reconnectPromise === currentPromise) {
          this.reconnectPromise = null;
        }
      }
    })();

    this.reconnectPromise = currentPromise;
  }

  private async handleRawFrame(
    raw: string,
    ws: ByoWebSocket,
  ): Promise<SlackEnvelopeHandlingResult> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { type: "invalid_json", acknowledged: false, outcome: "ignored" };
    }
    if (typeof parsed !== "object" || parsed === null) {
      return { type: "invalid_frame", acknowledged: false, outcome: "ignored" };
    }
    return this.handleEnvelope(parsed as SlackSocketModeEnvelope, ws);
  }

  /**
   * Processes a decoded Slack Socket Mode envelope:
   * - Immediately ACKs any envelope carrying `envelope_id`.
   * - Handles `hello`, `disconnect` (triggers bounded reconnect), and `events_api`.
   */
  async handleEnvelope(
    envelope: SlackSocketModeEnvelope,
    socketOverride?: ByoWebSocket,
  ): Promise<SlackEnvelopeHandlingResult> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);

    const activeSocket = socketOverride ?? this.socket;
    let acknowledged = false;
    if (typeof envelope.envelope_id === "string" && envelope.envelope_id.trim().length > 0) {
      acknowledged = this.acknowledgeEnvelope(envelope.envelope_id.trim(), activeSocket);
    }

    if (envelope.type === "hello") {
      this.state = "connected";
      this.consecutiveFailures = 0;
      this.nextRetryAt = null;
      this.lastError = null;
      this.lastConnectedAt = new Date(this.now()).toISOString();
      return { type: "hello", acknowledged, outcome: "hello" };
    }

    if (envelope.type === "disconnect") {
      this.detachSocket(true);
      if (this.running && !this.abortController?.signal.aborted) {
        this.scheduleReconnect();
      } else {
        this.state = "backoff";
      }
      return { type: "disconnect", acknowledged, outcome: "disconnect" };
    }

    const payload = envelope.payload;
    const event = payload?.event;
    if (envelope.type !== "events_api" || !payload || !event) {
      return { type: envelope.type, acknowledged, outcome: "ignored" };
    }
    if (event.type !== "message" && event.type !== "app_mention") {
      return { type: envelope.type, acknowledged, outcome: "ignored" };
    }

    const workspaceId = payload.team_id?.trim() || event.team?.trim() || undefined;
    const slackChannel = event.channel?.trim() ?? "";
    const senderId = event.user?.trim() ?? "";
    const text = (event.text ?? "").trim();

    const recordDrop = (reason: ByoDropReason): SlackEnvelopeHandlingResult => {
      this.auditCounter.recordDrop("slack", reason);
      this.onDroppedMessage?.({
        channelId: this.channelId,
        ...(workspaceId !== undefined ? { workspaceOrGuildId: workspaceId } : {}),
        conversationId: slackChannel || "unknown",
        senderId: senderId || "unknown",
        reason,
      });
      return {
        type: envelope.type,
        acknowledged,
        outcome: "dropped",
        dropReason: reason,
      };
    };

    // Ignore bot's own messages (`bot_id`, `bot_profile`, `botUserId`) and message subtypes.
    const hasSubtype = typeof event.subtype === "string" && event.subtype.trim().length > 0;
    const isBotOrSelf =
      Boolean(event.bot_id) ||
      event.bot_profile !== undefined ||
      (this.botUserId !== undefined && senderId === this.botUserId) ||
      hasSubtype;
    if (isBotOrSelf) {
      return recordDrop("bot_sender");
    }

    if (slackChannel.length === 0 || senderId.length === 0 || text.length === 0) {
      return recordDrop("empty_message");
    }

    const isDirectMessage = event.channel_type === "im" || slackChannel.startsWith("D");
    const access = evaluateCompiledByoChannelAccess(
      {
        channelKind: "slack",
        ...(workspaceId !== undefined ? { workspaceOrGuildId: workspaceId } : {}),
        channelId: slackChannel,
        userId: senderId,
        isDirectMessage,
        isBot: false,
      },
      this.compiledAllowlist,
    );

    if (!access.allowed) {
      return recordDrop(access.reason);
    }

    // Hard trust boundary: unconditionally refuse spoofed host approval directives.
    if (isSpoofedHostApprovalDirective(text)) {
      const refusal = rejectByoExternalHostApproval({
        channelId: this.channelId,
        channelKind: "slack",
        trustTier: access.trustTier,
      });
      const result = recordDrop("host_approval_spoof");
      if (access.trustTier === "owner_verified") {
        await this.sendMessage(
          {
            channel: slackChannel,
            ...(event.thread_ts !== undefined
              ? { threadTs: event.thread_ts }
              : event.ts !== undefined && !isDirectMessage
                ? { threadTs: event.ts }
                : {}),
            text: refusal.error.message,
          },
          this.abortController?.signal,
        ).catch(() => undefined);
      }
      return result;
    }

    const threadTs = event.thread_ts?.trim() || (!isDirectMessage ? event.ts?.trim() : undefined);
    const routeTarget = this.resolveRouteTarget(
      slackChannel,
      isDirectMessage,
      event.thread_ts?.trim(),
      event.ts?.trim(),
    );
    if (!routeTarget) {
      return recordDrop("unmapped_route");
    }

    // Deterministic message ID deduplicates BOTH Socket Mode retries and `message` + `app_mention` pairs.
    const externalMessageId =
      event.ts && event.ts.trim().length > 0
        ? `${slackChannel}:${event.ts.trim()}`
        : (payload.event_id?.trim() ??
          envelope.envelope_id?.trim() ??
          `${slackChannel}:${this.now()}`);

    const coalescerConversationId = threadTs ? `${slackChannel}:${threadTs}` : slackChannel;
    const receivedAt = new Date(
      typeof payload.event_time === "number" &&
        Number.isFinite(payload.event_time) &&
        payload.event_time > 0
        ? payload.event_time * 1_000
        : this.now(),
    ).toISOString();

    const previousMeta = this.pendingMetadata.get(externalMessageId);
    setBoundedMapEntry(
      this.pendingMetadata,
      externalMessageId,
      {
        ...(workspaceId !== undefined ? { workspaceOrGuildId: workspaceId } : {}),
        rawChannelId: slackChannel,
        ...(threadTs !== undefined ? { threadKey: threadTs } : {}),
        capabilityCeiling: access.capabilityCeiling,
      },
      MAX_PENDING_SLACK_METADATA,
    );

    let ingestResult: IngestMessageResult;
    try {
      ingestResult = await this.coalescer.ingest({
        channelId: this.channelId,
        channelKind: "slack" as unknown as ExternalChannelKind,
        externalMessageId,
        conversationId: coalescerConversationId,
        senderId,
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
      this.auditCounter.recordDrop("slack", "duplicate_message");
      return {
        type: envelope.type,
        acknowledged,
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
        type: envelope.type,
        acknowledged,
        outcome: "ignored",
      };
    }

    this.auditCounter.recordAllowed(access.capabilityCeiling);

    return {
      type: envelope.type,
      acknowledged,
      outcome: "processed",
    };
  }

  /**
   * Sends a reply via pinned `https://slack.com/api/chat.postMessage` (`redirect: "error"`)
   * with mandatory `outboundRedaction.ts` scrubbing, `<= 4000` char chunking, and
   * `429 Retry-After` backoff handling.
   */
  async sendMessage(
    input: {
      readonly channel: string;
      readonly text: string;
      readonly threadTs?: string | undefined;
      readonly replyBroadcast?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<SlackSendResult> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);

    const targetChannel = input.channel.trim();
    if (targetChannel.length === 0) {
      throw new ExternalChannelError({
        code: "INVALID_CONFIG",
        message: "Slack channel ID must be non-empty.",
      });
    }

    const scrubbed = redactOutboundText(input.text, this.activeSecrets());
    const chunks = chunkMessageText(scrubbed.text, SLACK_MAX_MESSAGE_LENGTH);
    if (chunks.length === 0) {
      return { messageTimestamps: [], chunksSent: 0, redacted: scrubbed.redacted };
    }

    const endpoint = validateSlackApiUrl(SLACK_POST_MESSAGE_URL);
    const messageTimestamps: string[] = [];

    for (const chunk of chunks) {
      const payload = {
        channel: targetChannel,
        text: chunk,
        ...(input.threadTs !== undefined && input.threadTs.trim().length > 0
          ? { thread_ts: input.threadTs.trim() }
          : {}),
        ...(input.replyBroadcast === true ? { reply_broadcast: true } : {}),
      };

      let sent = false;
      for (let attempt = 0; attempt <= this.maxRateLimitRetries; attempt += 1) {
        const response = await this.fetchImpl(endpoint.toString(), {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.botToken}`,
            "content-type": "application/json; charset=utf-8",
            accept: "application/json",
          },
          body: JSON.stringify(payload),
          redirect: "error",
          signal: withRequestDeadline(signal, EXTERNAL_CHANNEL_REQUEST_TIMEOUT_MS),
        });

        if (response.status === 429) {
          await discardResponseBody(response);
          const retryAfterMs = parseSlackRetryAfterMs(response) ?? this.baseBackoffMs;
          if (attempt < this.maxRateLimitRetries) {
            await this.sleepFn(retryAfterMs, signal);
            continue;
          }
          throw new ExternalChannelError({
            code: "RATE_LIMITED",
            retryAfterMs,
            message: "Slack chat.postMessage rate limited.",
          });
        }

        let body: SlackPostMessageResponse | null = null;
        try {
          body = (await readResponseJsonWithinLimit(
            response,
            EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES,
          )) as SlackPostMessageResponse;
        } catch {
          await discardResponseBody(response);
          body = null;
        }

        if (!response.ok || !body?.ok) {
          throw new ExternalChannelError({
            code: "TRANSPORT_ERROR",
            message: redactOutboundError(
              body?.error ?? `Slack chat.postMessage failed (HTTP ${response.status}).`,
              this.activeSecrets(),
            ),
          });
        }

        if (typeof body.ts === "string" && body.ts.length > 0) {
          messageTimestamps.push(body.ts);
        }
        sent = true;
        break;
      }

      if (!sent) {
        throw new ExternalChannelError({
          code: "RATE_LIMITED",
          retryAfterMs: this.baseBackoffMs,
          message: "Slack chat.postMessage exhausted rate limit retries.",
        });
      }
    }

    return {
      messageTimestamps,
      chunksSent: chunks.length,
      redacted: scrubbed.redacted,
    };
  }

  async flushPendingMessages(): Promise<number> {
    assertByoSlackDiscordChannelsEnabled(this.featureGate);
    return this.coalescer.flushAll();
  }

  /**
   * Starts the Slack Socket Mode connection and automatic bounded reconnect loop.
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
        this.lastError = redactOutboundError(error, this.activeSecrets());
        const retryAfter =
          error instanceof ExternalChannelError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : undefined;
        this.scheduleReconnect(retryAfter);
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
   * Cleanly stops Socket Mode transport, cancels reconnect timers, drains in-flight
   * envelopes, and disposes the coalescer without leaving open timers.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.connectGeneration += 1;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.detachSocket(true);
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
      this.startPromise = null;
    }
    if (this.reconnectPromise) {
      await this.reconnectPromise.catch(() => undefined);
      this.reconnectPromise = null;
    }
    if (this.activeInFlightEnvelopes.size > 0) {
      await Promise.all(this.activeInFlightEnvelopes);
    }
    this.detachSocket(true);
    await this.coalescer.dispose();
    this.pendingMetadata.clear();
    this.state = "stopped";
  }

  getAuditSnapshot(): ByoChannelAuditSnapshot {
    return this.auditCounter.snapshot();
  }

  getStatusSnapshot(): SlackSocketDriverStatusSnapshot {
    return {
      channelId: this.channelId,
      channelKind: "slack",
      state: this.state,
      credentials: this.credentialSummaries,
      acknowledgedEnvelopes: this.acknowledgedEnvelopes,
      reconnectCount: this.reconnectCount,
      consecutiveFailures: this.consecutiveFailures,
      lastConnectedAt: this.lastConnectedAt,
      lastMessageAt: this.lastMessageAt,
      nextRetryAt: this.nextRetryAt,
      lastError: this.lastError,
      audit: this.auditCounter.snapshot(),
    };
  }
}
