// FILE: telegramDriver.ts
// Purpose: Clean-room zero-relay Telegram BotFather `getUpdates` long-poll driver with
//          strict HTTPS host pinning (`https://api.telegram.org`), cursor persistence,
//          `429 retry_after` + exponential backoff, owner chat allowlist, DM -> QooMate
//          and Forum Topic (`message_thread_id`) -> Mate/Hub routing, and <= 4096 chunking.
// Layer: Server external channels driver

import {
  TELEGRAM_MAX_MESSAGE_LENGTH,
  type ExternalChannelConnectionState,
  type ExternalChannelId,
  type ExternalChannelRouteTarget,
  type ExternalChannelStatusSnapshot,
  type ExternalInboundMessage,
  type RedactedCredentialSummary,
} from "@qooqi/contracts";

import { exponentialBackoffMs } from "../backoff.ts";
import {
  discardResponseBody,
  readResponseJsonWithinLimit,
  withRequestDeadline,
} from "../httpResponseBounds.ts";
import { registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import { sleepWithAbort } from "./boundedStructures.ts";
import { chunkMessageText } from "./chunking.ts";
import { ExternalChannelError } from "./errors.ts";
import { readPrivateJsonFile, writePrivateJsonFile } from "./externalChannelPaths.ts";
import {
  credentialFingerprint,
  redactOutboundError,
  redactOutboundText,
} from "./outboundRedaction.ts";
import {
  extractPairingCodeAttempt,
  type OwnerPairingStore,
  type OwnerPairingVerifyResult,
} from "./ownerPairing.ts";
import { isSpoofedHostApprovalDirective, rejectExternalHostApproval } from "./trustBoundary.ts";

export const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
export const TELEGRAM_DEFAULT_POLL_TIMEOUT_SECONDS = 30;
export const TELEGRAM_DEFAULT_BASE_BACKOFF_MS = 1_000;
export const TELEGRAM_DEFAULT_MAX_BACKOFF_MS = 60_000;
export const TELEGRAM_MAX_RETRY_AFTER_MS = 300_000;

const TELEGRAM_BOT_TOKEN_PATTERN = /^\d{6,16}:[A-Za-z0-9_-]{20,}$/;

export type ExternalChannelFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * Shared bounds for every external-channel REST exchange. A black-holed
 * upstream must not wedge a poll loop or a reply forever, and a hostile or
 * broken endpoint must not make the server buffer an unbounded body.
 */
export const EXTERNAL_CHANNEL_REQUEST_TIMEOUT_MS = 30_000;
/** Headroom added on top of a server-side long-poll `timeout` before the client gives up. */
const EXTERNAL_CHANNEL_LONG_POLL_GRACE_MS = 15_000;
export const EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES = 1024 * 1024;
export const EXTERNAL_CHANNEL_MAX_POLL_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Deadline for a long-poll whose server holds the request for `pollTimeoutSeconds`. */
export function externalChannelLongPollDeadlineMs(pollTimeoutSeconds: number): number {
  return pollTimeoutSeconds * 1_000 + EXTERNAL_CHANNEL_LONG_POLL_GRACE_MS;
}

/**
 * Validates that a Telegram Bot API URL is strictly pinned to `https://api.telegram.org`
 * with no credentials, no custom port, no path traversal, and HTTPS-only transport.
 */
export function validateTelegramApiUrl(rawUrl: string | URL): URL {
  const rawString = rawUrl instanceof URL ? rawUrl.toString() : rawUrl;
  const rawBeforeQuery = rawString.split(/[?#]/, 1)[0] ?? "";
  let decodedPathPart: string;
  try {
    decodedPathPart = decodeURIComponent(rawBeforeQuery);
  } catch (cause) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "Telegram API URL contains malformed percent-encoding.",
      cause,
    });
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedPathPart) || decodedPathPart.includes("\\")) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "Telegram API URL path contains disallowed traversal sequence.",
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawString);
  } catch (cause) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "Invalid Telegram Bot API URL.",
      cause,
    });
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "api.telegram.org" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `Telegram driver refuses non-pinned endpoint "${parsed.origin}"; only ${TELEGRAM_API_ORIGIN} is allowed.`,
    });
  }

  if (parsed.pathname !== "/" && !parsed.pathname.startsWith("/bot")) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `Telegram driver refuses unexpected API path "${parsed.pathname}".`,
    });
  }

  return parsed;
}

export interface TelegramApiChat {
  readonly id: number;
  readonly type: "private" | "group" | "supergroup" | "channel";
  readonly is_forum?: boolean;
  readonly title?: string;
}

export interface TelegramApiUser {
  readonly id: number;
  readonly is_bot?: boolean;
  readonly first_name?: string;
  readonly last_name?: string;
  readonly username?: string;
}

export interface TelegramApiMessage {
  readonly message_id: number;
  readonly date: number;
  readonly chat: TelegramApiChat;
  readonly from?: TelegramApiUser;
  readonly message_thread_id?: number;
  readonly text?: string;
  readonly caption?: string;
}

export interface TelegramApiUpdate {
  readonly update_id: number;
  readonly message?: TelegramApiMessage;
}

interface TelegramApiResponse<T> {
  readonly ok: boolean;
  readonly result?: T;
  readonly error_code?: number;
  readonly description?: string;
  readonly parameters?: {
    readonly retry_after?: number;
  };
}

interface PersistedTelegramCursor {
  readonly version: 1;
  readonly lastUpdateId: number | null;
  readonly updatedAt: string;
}

export interface TelegramDriverOptions {
  readonly channelId: ExternalChannelId;
  readonly botToken: string;
  readonly rootDir: string;
  readonly ownerPairing: OwnerPairingStore;
  readonly apiOrigin?: string;
  readonly fetchImpl?: ExternalChannelFetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly pollTimeoutSeconds?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** Optional static allowlist of pre-verified owner Telegram user IDs (in addition to pairing store). */
  readonly allowedOwnerUserIds?: readonly string[];
  /** Optional static allowlist of pre-verified owner DM chat IDs. */
  readonly allowedOwnerChatIds?: readonly string[];
  /** Optional allowlist of Telegram Forum supergroup chat IDs authorized for topic routing. */
  readonly allowedGroupChatIds?: readonly string[];
  /**
   * Forum Topic route map: keyed by `"<chatId>:<message_thread_id>"` or `"<message_thread_id>"`
   * targeting a Mate or Hub.
   */
  readonly topicRoutes?: Readonly<Record<string, ExternalChannelRouteTarget>>;
  /** Optional fallback route target for allowlisted forum groups whose topic has no explicit mapping. */
  readonly defaultForumRouteTarget?: ExternalChannelRouteTarget;
  readonly onInboundMessage: (message: ExternalInboundMessage) => Promise<void>;
  readonly onDroppedMessage?: (event: {
    readonly channelId: ExternalChannelId;
    readonly senderId: string;
    readonly conversationId: string;
    readonly reason:
      | "unauthorized_sender"
      | "unallowlisted_group"
      | "unmapped_topic"
      | "host_approval_spoof"
      | "bot_sender"
      | "empty_message";
  }) => void;
  readonly onPairingAttempt?: (event: {
    readonly channelId: ExternalChannelId;
    readonly senderId: string;
    readonly conversationId: string;
    readonly result: OwnerPairingVerifyResult;
  }) => void;
}

export interface TelegramPollCycleResult {
  readonly ok: boolean;
  readonly processedCount: number;
  readonly droppedCount: number;
  readonly pairedCount: number;
  readonly lastUpdateId: number | null;
  readonly retryAfterMs: number | null;
  readonly backoffMs: number | null;
  readonly error: string | null;
}

export interface TelegramSendResult {
  readonly messageIds: readonly string[];
  readonly chunksSent: number;
  readonly redacted: boolean;
}

function parseRetryAfterMs(
  response: Response,
  body: TelegramApiResponse<unknown> | null,
): number | null {
  const bodyRetryAfter = body?.parameters?.retry_after;
  if (typeof bodyRetryAfter === "number" && Number.isFinite(bodyRetryAfter) && bodyRetryAfter > 0) {
    return Math.min(TELEGRAM_MAX_RETRY_AFTER_MS, Math.ceil(bodyRetryAfter * 1_000));
  }
  const header = response.headers.get("retry-after");
  if (header) {
    const parsedSeconds = Number.parseFloat(header.trim());
    if (Number.isFinite(parsedSeconds) && parsedSeconds > 0) {
      return Math.min(TELEGRAM_MAX_RETRY_AFTER_MS, Math.ceil(parsedSeconds * 1_000));
    }
  }
  return null;
}

function formatSenderDisplayName(user: TelegramApiUser | undefined): string | undefined {
  if (!user) return undefined;
  const fullName = [user.first_name, user.last_name]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(" ")
    .trim();
  if (fullName.length > 0) return fullName.slice(0, 160);
  if (user.username && user.username.trim().length > 0) {
    return `@${user.username.trim()}`.slice(0, 160);
  }
  return undefined;
}

export class TelegramLongPollDriver {
  readonly channelId: ExternalChannelId;
  readonly channelKind = "telegram" as const;

  private readonly botToken: string;
  private readonly apiOrigin: string;
  private readonly rootDir: string;
  private readonly cursorFileName: string;
  private readonly ownerPairing: OwnerPairingStore;
  private readonly fetchImpl: ExternalChannelFetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly pollTimeoutSeconds: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly allowedOwnerUserIds: ReadonlySet<string>;
  private readonly allowedOwnerChatIds: ReadonlySet<string>;
  private readonly allowedGroupChatIds: ReadonlySet<string>;
  private readonly topicRoutes: ReadonlyMap<string, ExternalChannelRouteTarget>;
  private readonly defaultForumRouteTarget: ExternalChannelRouteTarget | undefined;
  private readonly onInboundMessage: (message: ExternalInboundMessage) => Promise<void>;
  private readonly onDroppedMessage: TelegramDriverOptions["onDroppedMessage"];
  private readonly onPairingAttempt: TelegramDriverOptions["onPairingAttempt"];
  private readonly credentialSummary: RedactedCredentialSummary;

  private cursorLoaded = false;
  private cursorLoadPromise: Promise<void> | null = null;
  private lastUpdateId: number | null = null;
  private state: ExternalChannelConnectionState = "idle";
  private lastPollAt: string | null = null;
  private lastMessageAt: string | null = null;
  private nextRetryAt: string | null = null;
  private consecutiveFailures = 0;
  private lastError: string | null = null;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(options: TelegramDriverOptions) {
    const trimmedToken = options.botToken.trim();
    if (!TELEGRAM_BOT_TOKEN_PATTERN.test(trimmedToken)) {
      throw new ExternalChannelError({
        code: "INVALID_CONFIG",
        message: "Telegram bot token has an invalid format.",
      });
    }

    const origin = options.apiOrigin ?? TELEGRAM_API_ORIGIN;
    validateTelegramApiUrl(origin);

    this.channelId = options.channelId;
    this.botToken = trimmedToken;
    this.apiOrigin = TELEGRAM_API_ORIGIN;
    this.rootDir = options.rootDir;
    this.cursorFileName = `telegram-${options.channelId}-cursor.json`;
    this.ownerPairing = options.ownerPairing;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.sleepFn = options.sleep ?? sleepWithAbort;
    this.now = options.now ?? (() => Date.now());
    this.pollTimeoutSeconds = Math.max(
      0,
      Math.min(60, Math.floor(options.pollTimeoutSeconds ?? TELEGRAM_DEFAULT_POLL_TIMEOUT_SECONDS)),
    );
    this.baseBackoffMs = Math.max(50, options.baseBackoffMs ?? TELEGRAM_DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? TELEGRAM_DEFAULT_MAX_BACKOFF_MS,
    );
    this.allowedOwnerUserIds = new Set(options.allowedOwnerUserIds ?? []);
    this.allowedOwnerChatIds = new Set(options.allowedOwnerChatIds ?? []);
    const groupIds = new Set(options.allowedGroupChatIds ?? []);
    const topicRoutes = new Map<string, ExternalChannelRouteTarget>();
    for (const [key, target] of Object.entries(options.topicRoutes ?? {})) {
      topicRoutes.set(key, target);
      const colonIdx = key.indexOf(":");
      if (colonIdx > 0) {
        groupIds.add(key.slice(0, colonIdx));
      }
    }
    this.allowedGroupChatIds = groupIds;
    this.topicRoutes = topicRoutes;
    this.defaultForumRouteTarget = options.defaultForumRouteTarget;
    this.onInboundMessage = options.onInboundMessage;
    this.onDroppedMessage = options.onDroppedMessage;
    this.onPairingAttempt = options.onPairingAttempt;

    registerSecretValue(this.botToken);
    this.credentialSummary = {
      keyId: "telegram-bot",
      label: "BotFather Token",
      fingerprint: credentialFingerprint(this.botToken),
      createdAt: new Date(this.now()).toISOString(),
      enabled: true,
    };
  }

  private buildMethodUrl(method: "getUpdates" | "sendMessage"): URL {
    return validateTelegramApiUrl(`${this.apiOrigin}/bot${this.botToken}/${method}`);
  }

  private async ensureCursorLoaded(): Promise<void> {
    if (this.cursorLoaded) return;
    if (this.cursorLoadPromise !== null) {
      return this.cursorLoadPromise;
    }
    const load = (async () => {
      const disk = await readPrivateJsonFile<PersistedTelegramCursor>(
        this.rootDir,
        this.cursorFileName,
      );
      if (
        disk &&
        disk.version === 1 &&
        (disk.lastUpdateId === null || Number.isInteger(disk.lastUpdateId))
      ) {
        this.lastUpdateId = disk.lastUpdateId;
      }
      this.cursorLoaded = true;
    })();
    this.cursorLoadPromise = load;
    try {
      await load;
    } catch (error) {
      this.cursorLoadPromise = null;
      throw error;
    }
  }

  private async persistCursor(): Promise<void> {
    await writePrivateJsonFile(this.rootDir, this.cursorFileName, {
      version: 1,
      lastUpdateId: this.lastUpdateId,
      updatedAt: new Date(this.now()).toISOString(),
    } satisfies PersistedTelegramCursor);
  }

  private async isAuthorizedOwner(
    senderId: string,
    chatId: string,
    chatType: TelegramApiChat["type"],
  ): Promise<boolean> {
    const isPairedSender =
      this.allowedOwnerUserIds.has(senderId) ||
      (await this.ownerPairing.isOwnerPaired(this.channelId, senderId));

    if (!isPairedSender) {
      return false;
    }

    if (chatType === "private") {
      if (this.allowedOwnerUserIds.has(senderId)) {
        return this.allowedOwnerChatIds.size === 0 || this.allowedOwnerChatIds.has(chatId);
      }
      return this.ownerPairing.isPairedOwnerConversation(this.channelId, senderId, chatId);
    }

    return false;
  }

  private resolveForumRoute(
    chatId: string,
    topicId: number | undefined,
  ): ExternalChannelRouteTarget | null {
    if (topicId !== undefined) {
      const scoped = this.topicRoutes.get(`${chatId}:${topicId}`);
      if (scoped) {
        return scoped.kind === "qoomate" ? scoped : { ...scoped, topicId };
      }
      const generic = this.topicRoutes.get(String(topicId));
      if (generic) {
        return generic.kind === "qoomate" ? generic : { ...generic, topicId };
      }
    }
    if (this.defaultForumRouteTarget) {
      return this.defaultForumRouteTarget.kind === "qoomate" || topicId === undefined
        ? this.defaultForumRouteTarget
        : { ...this.defaultForumRouteTarget, topicId };
    }
    return null;
  }

  private async handleUpdate(
    update: TelegramApiUpdate,
    signal?: AbortSignal,
  ): Promise<"processed" | "dropped" | "paired"> {
    const message = update.message;
    if (!message) return "dropped";

    const chatId = String(message.chat.id);
    const senderId = message.from ? String(message.from.id) : "";
    const text = (message.text ?? message.caption ?? "").trim();

    if (message.from?.is_bot) {
      this.onDroppedMessage?.({
        channelId: this.channelId,
        senderId: senderId || "bot",
        conversationId: chatId,
        reason: "bot_sender",
      });
      return "dropped";
    }

    if (senderId.length === 0 || text.length === 0) {
      this.onDroppedMessage?.({
        channelId: this.channelId,
        senderId: senderId || "unknown",
        conversationId: chatId,
        reason: "empty_message",
      });
      return "dropped";
    }

    const chatType = message.chat.type;
    const isForumOrGroup = chatType === "supergroup" || chatType === "group";
    const topicId =
      typeof message.message_thread_id === "number" &&
      Number.isInteger(message.message_thread_id) &&
      message.message_thread_id > 0
        ? message.message_thread_id
        : undefined;

    if (isForumOrGroup) {
      const ownerSender =
        this.allowedOwnerUserIds.has(senderId) ||
        (await this.ownerPairing.isOwnerPaired(this.channelId, senderId));
      if (!ownerSender) {
        this.onDroppedMessage?.({
          channelId: this.channelId,
          senderId,
          conversationId: chatId,
          reason: "unauthorized_sender",
        });
        return "dropped";
      }

      const groupAllowed =
        this.allowedGroupChatIds.has(chatId) ||
        (topicId !== undefined && this.topicRoutes.has(`${chatId}:${topicId}`));
      if (!groupAllowed) {
        this.onDroppedMessage?.({
          channelId: this.channelId,
          senderId,
          conversationId: chatId,
          reason: "unallowlisted_group",
        });
        return "dropped";
      }
    } else if (chatType === "private") {
      const authorized = await this.isAuthorizedOwner(senderId, chatId, chatType);
      if (!authorized) {
        const hasPending = await this.ownerPairing.hasActivePendingChallenge(this.channelId);
        const pairingCandidate = extractPairingCodeAttempt(text, hasPending);
        if (pairingCandidate !== null) {
          const senderLabel = formatSenderDisplayName(message.from);
          const result = await this.ownerPairing.verifyAndRedeem({
            channelId: this.channelId,
            channelKind: "telegram",
            senderId,
            conversationId: chatId,
            code: pairingCandidate,
            ...(senderLabel !== undefined ? { label: senderLabel } : {}),
          });
          this.onPairingAttempt?.({
            channelId: this.channelId,
            senderId,
            conversationId: chatId,
            result,
          });
          if (result.ok) {
            await this.sendMessage(
              {
                chatId,
                text: "Owner pairing confirmed for Qooqi. Host tool and exec approvals remain exclusively on Qooqi Desktop and iOS.",
                replyToMessageId: String(message.message_id),
              },
              signal,
            ).catch(() => undefined);
            return "paired";
          }
          return "dropped";
        }

        this.onDroppedMessage?.({
          channelId: this.channelId,
          senderId,
          conversationId: chatId,
          reason: "unauthorized_sender",
        });
        return "dropped";
      }
    } else {
      this.onDroppedMessage?.({
        channelId: this.channelId,
        senderId,
        conversationId: chatId,
        reason: "unauthorized_sender",
      });
      return "dropped";
    }

    // Hard boundary: unconditionally refuse spoofed host approval directives over Telegram.
    if (isSpoofedHostApprovalDirective(text)) {
      const refusal = rejectExternalHostApproval({
        channelId: this.channelId,
        channelKind: "telegram",
        trustTier: "owner_verified",
      });
      this.onDroppedMessage?.({
        channelId: this.channelId,
        senderId,
        conversationId: chatId,
        reason: "host_approval_spoof",
      });
      await this.sendMessage(
        {
          chatId,
          ...(topicId !== undefined ? { topicId } : {}),
          replyToMessageId: String(message.message_id),
          text: refusal.error.message,
        },
        signal,
      ).catch(() => undefined);
      return "dropped";
    }

    let routeTarget: ExternalChannelRouteTarget;
    if (chatType === "private" && topicId === undefined) {
      routeTarget = { kind: "qoomate" };
    } else {
      const forumRoute = this.resolveForumRoute(chatId, topicId);
      if (!forumRoute) {
        this.onDroppedMessage?.({
          channelId: this.channelId,
          senderId,
          conversationId: chatId,
          reason: "unmapped_topic",
        });
        return "dropped";
      }
      routeTarget = forumRoute;
    }

    const receivedAt = new Date(
      Number.isFinite(message.date) && message.date > 0 ? message.date * 1_000 : this.now(),
    ).toISOString();
    const senderDisplayName = formatSenderDisplayName(message.from);

    const inbound: ExternalInboundMessage = {
      channelId: this.channelId,
      channelKind: "telegram",
      externalMessageId: String(message.message_id),
      conversationId: chatId,
      senderId,
      ...(senderDisplayName !== undefined ? { senderDisplayName } : {}),
      ...(topicId !== undefined ? { topicId } : {}),
      text,
      receivedAt,
      trustTier: "owner_verified",
      routeTarget,
    };

    await this.onInboundMessage(inbound);
    this.lastMessageAt = new Date(this.now()).toISOString();
    return "processed";
  }

  /**
   * Executes a single Telegram BotFather `getUpdates` long-poll cycle.
   * Persists the highest processed `update_id` atomically (`0600`) and reports
   * `retryAfterMs` / `backoffMs` on rate limits or transient failures.
   */
  async pollOnce(signal?: AbortSignal): Promise<TelegramPollCycleResult> {
    await this.ensureCursorLoaded();
    this.state = "polling";
    this.lastPollAt = new Date(this.now()).toISOString();

    const url = this.buildMethodUrl("getUpdates");
    const requestPayload = {
      ...(this.lastUpdateId !== null ? { offset: this.lastUpdateId + 1 } : {}),
      timeout: this.pollTimeoutSeconds,
      limit: 100,
      allowed_updates: ["message"],
    };

    try {
      const response = await this.fetchImpl(url.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(requestPayload),
        redirect: "error",
        signal: withRequestDeadline(
          signal,
          externalChannelLongPollDeadlineMs(this.pollTimeoutSeconds),
        ),
      });

      let parsedBody: TelegramApiResponse<TelegramApiUpdate[]> | null = null;
      try {
        parsedBody = (await readResponseJsonWithinLimit(
          response,
          EXTERNAL_CHANNEL_MAX_POLL_RESPONSE_BYTES,
        )) as TelegramApiResponse<TelegramApiUpdate[]>;
      } catch {
        await discardResponseBody(response);
        parsedBody = null;
      }

      if (response.status === 429 || parsedBody?.error_code === 429) {
        this.consecutiveFailures += 1;
        const retryAfterMs =
          parseRetryAfterMs(response, parsedBody) ??
          exponentialBackoffMs(this.consecutiveFailures, this.baseBackoffMs, this.maxBackoffMs);
        this.state = "backoff";
        this.nextRetryAt = new Date(this.now() + retryAfterMs).toISOString();
        this.lastError = redactOutboundError(
          parsedBody?.description ?? `Telegram rate limited (HTTP ${response.status})`,
          [this.botToken],
        );
        return {
          ok: false,
          processedCount: 0,
          droppedCount: 0,
          pairedCount: 0,
          lastUpdateId: this.lastUpdateId,
          retryAfterMs,
          backoffMs: retryAfterMs,
          error: this.lastError,
        };
      }

      if (!response.ok || !parsedBody?.ok || !Array.isArray(parsedBody.result)) {
        this.consecutiveFailures += 1;
        const backoffMs = exponentialBackoffMs(
          this.consecutiveFailures,
          this.baseBackoffMs,
          this.maxBackoffMs,
        );
        this.state = "backoff";
        this.nextRetryAt = new Date(this.now() + backoffMs).toISOString();
        this.lastError = redactOutboundError(
          parsedBody?.description ?? `Telegram getUpdates failed (HTTP ${response.status})`,
          [this.botToken],
        );
        return {
          ok: false,
          processedCount: 0,
          droppedCount: 0,
          pairedCount: 0,
          lastUpdateId: this.lastUpdateId,
          retryAfterMs: null,
          backoffMs,
          error: this.lastError,
        };
      }

      let processedCount = 0;
      let droppedCount = 0;
      let pairedCount = 0;
      let cursorAdvanced = false;

      for (const update of parsedBody.result) {
        if (signal?.aborted) break;
        if (typeof update.update_id !== "number" || !Number.isInteger(update.update_id)) {
          continue;
        }
        if (this.lastUpdateId !== null && update.update_id <= this.lastUpdateId) {
          continue;
        }

        const outcome = await this.handleUpdate(update, signal);
        if (outcome === "processed") processedCount += 1;
        else if (outcome === "paired") pairedCount += 1;
        else droppedCount += 1;

        this.lastUpdateId = update.update_id;
        cursorAdvanced = true;
      }

      if (cursorAdvanced) {
        await this.persistCursor();
      }

      if (signal?.aborted) {
        this.state = "stopped";
        return {
          ok: false,
          processedCount,
          droppedCount,
          pairedCount,
          lastUpdateId: this.lastUpdateId,
          retryAfterMs: null,
          backoffMs: null,
          error: null,
        };
      }

      this.consecutiveFailures = 0;
      this.nextRetryAt = null;
      this.lastError = null;
      this.state = "idle";

      return {
        ok: true,
        processedCount,
        droppedCount,
        pairedCount,
        lastUpdateId: this.lastUpdateId,
        retryAfterMs: null,
        backoffMs: null,
        error: null,
      };
    } catch (error) {
      if (signal?.aborted) {
        this.state = "stopped";
        return {
          ok: false,
          processedCount: 0,
          droppedCount: 0,
          pairedCount: 0,
          lastUpdateId: this.lastUpdateId,
          retryAfterMs: null,
          backoffMs: null,
          error: null,
        };
      }
      this.consecutiveFailures += 1;
      const backoffMs = exponentialBackoffMs(
        this.consecutiveFailures,
        this.baseBackoffMs,
        this.maxBackoffMs,
      );
      this.state = "backoff";
      this.nextRetryAt = new Date(this.now() + backoffMs).toISOString();
      this.lastError = redactOutboundError(error, [this.botToken]);
      return {
        ok: false,
        processedCount: 0,
        droppedCount: 0,
        pairedCount: 0,
        lastUpdateId: this.lastUpdateId,
        retryAfterMs: null,
        backoffMs,
        error: this.lastError,
      };
    }
  }

  /**
   * Sends a reply through Telegram `sendMessage` with mandatory outbound secret
   * redaction and safe `<= 4096`-character chunking.
   */
  async sendMessage(
    input: {
      readonly chatId: string;
      readonly text: string;
      readonly topicId?: number;
      readonly replyToMessageId?: string;
    },
    signal?: AbortSignal,
  ): Promise<TelegramSendResult> {
    const scrubbed = redactOutboundText(input.text, [this.botToken]);
    const chunks = chunkMessageText(scrubbed.text, TELEGRAM_MAX_MESSAGE_LENGTH);
    if (chunks.length === 0) {
      return { messageIds: [], chunksSent: 0, redacted: scrubbed.redacted };
    }

    const url = this.buildMethodUrl("sendMessage");
    const messageIds: string[] = [];

    for (const [index, chunk] of chunks.entries()) {
      const replyId =
        index === 0 && input.replyToMessageId !== undefined
          ? Number.parseInt(input.replyToMessageId, 10)
          : Number.NaN;
      const body = {
        chat_id: input.chatId,
        text: chunk,
        ...(input.topicId !== undefined ? { message_thread_id: input.topicId } : {}),
        ...(Number.isInteger(replyId) && replyId > 0 ? { reply_to_message_id: replyId } : {}),
      };

      const response = await this.fetchImpl(url.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: withRequestDeadline(signal, EXTERNAL_CHANNEL_REQUEST_TIMEOUT_MS),
      });

      let parsed: TelegramApiResponse<{ readonly message_id?: number }> | null = null;
      try {
        parsed = (await readResponseJsonWithinLimit(
          response,
          EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES,
        )) as TelegramApiResponse<{ readonly message_id?: number }>;
      } catch {
        await discardResponseBody(response);
        parsed = null;
      }

      if (response.status === 429 || parsed?.error_code === 429) {
        const retryAfterMs = parseRetryAfterMs(response, parsed) ?? this.baseBackoffMs;
        throw new ExternalChannelError({
          code: "RATE_LIMITED",
          retryAfterMs,
          message: redactOutboundError(
            parsed?.description ?? "Telegram sendMessage rate limited.",
            [this.botToken],
          ),
        });
      }

      if (!response.ok || !parsed?.ok) {
        throw new ExternalChannelError({
          code: "TRANSPORT_ERROR",
          message: redactOutboundError(
            parsed?.description ?? `Telegram sendMessage failed (HTTP ${response.status}).`,
            [this.botToken],
          ),
        });
      }

      if (typeof parsed.result?.message_id === "number") {
        messageIds.push(String(parsed.result.message_id));
      }
    }

    return {
      messageIds,
      chunksSent: chunks.length,
      redacted: scrubbed.redacted,
    };
  }

  start(): void {
    if (this.loopPromise !== null) return;
    const controller = new AbortController();
    this.abortController = controller;
    this.state = "polling";

    this.loopPromise = (async () => {
      while (!controller.signal.aborted) {
        let delayMs = 0;
        try {
          const cycle = await this.pollOnce(controller.signal);
          if (controller.signal.aborted) break;
          delayMs = cycle.retryAfterMs ?? cycle.backoffMs ?? 0;
        } catch (error) {
          if (controller.signal.aborted) break;
          this.consecutiveFailures += 1;
          delayMs = exponentialBackoffMs(
            this.consecutiveFailures,
            this.baseBackoffMs,
            this.maxBackoffMs,
          );
          this.state = "backoff";
          this.nextRetryAt = new Date(this.now() + delayMs).toISOString();
          this.lastError = redactOutboundError(error, [this.botToken]);
        }
        if (delayMs > 0) {
          try {
            await this.sleepFn(delayMs, controller.signal);
          } catch {
            break;
          }
        }
      }
      this.state = "stopped";
    })().finally(() => {
      this.loopPromise = null;
      this.abortController = null;
    });
  }

  async stop(): Promise<void> {
    if (this.abortController) {
      this.abortController.abort();
    }
    if (this.loopPromise) {
      await this.loopPromise;
    }
    this.state = "stopped";
  }

  getLastUpdateId(): number | null {
    return this.lastUpdateId;
  }

  async getStatusSnapshot(pendingDeliveries: number): Promise<ExternalChannelStatusSnapshot> {
    const pairedOwners = await this.ownerPairing.listPairedOwners(this.channelId);
    const uniqueOwnerIds = new Set<string>([
      ...pairedOwners.map((owner) => owner.senderId),
      ...this.allowedOwnerUserIds,
    ]);
    const activePairingChallenges = await this.ownerPairing.countActiveChallenges(this.channelId);
    return {
      channelId: this.channelId,
      channelKind: "telegram",
      enabled: true,
      state: this.state,
      configured: true,
      pairedOwnerCount: uniqueOwnerIds.size,
      credentials: [this.credentialSummary],
      lastPollAt: this.lastPollAt,
      lastMessageAt: this.lastMessageAt,
      nextRetryAt: this.nextRetryAt,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      activePairingChallenges,
      pendingDeliveries,
    };
  }
}
