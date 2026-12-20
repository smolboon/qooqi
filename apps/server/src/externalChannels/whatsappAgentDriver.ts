// FILE: whatsappAgentDriver.ts
// Purpose: Clean-room Official WhatsApp Agent Platform (`https://api.whatsapp.com/agent/v1`)
//          direct long-poll driver with strict HTTPS host & base-path pinning, inherently
//          owner-only auth, up to 5 verified API keys stored in `0600` secret storage,
//          cursor persistence, `429 Retry-After` + exponential backoff, and <= 4096 chunking.
// Layer: Server external channels driver

import { randomUUID } from "node:crypto";

import {
  WHATSAPP_AGENT_MAX_API_KEYS,
  WHATSAPP_AGENT_MAX_MESSAGE_LENGTH,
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
  EXTERNAL_CHANNEL_MAX_POLL_RESPONSE_BYTES,
  EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES,
  EXTERNAL_CHANNEL_REQUEST_TIMEOUT_MS,
  externalChannelLongPollDeadlineMs,
  type ExternalChannelFetch,
} from "./telegramDriver.ts";
import { isSpoofedHostApprovalDirective, rejectExternalHostApproval } from "./trustBoundary.ts";

export const WHATSAPP_AGENT_API_ORIGIN = "https://api.whatsapp.com";
export const WHATSAPP_AGENT_API_BASE_PATH = "/agent/v1";
export const WHATSAPP_AGENT_API_BASE_URL = `${WHATSAPP_AGENT_API_ORIGIN}${WHATSAPP_AGENT_API_BASE_PATH}`;
export const WHATSAPP_AGENT_DEFAULT_POLL_TIMEOUT_SECONDS = 30;
export const WHATSAPP_AGENT_DEFAULT_BASE_BACKOFF_MS = 1_000;
export const WHATSAPP_AGENT_DEFAULT_MAX_BACKOFF_MS = 60_000;
export const WHATSAPP_AGENT_MAX_RETRY_AFTER_MS = 300_000;

const WHATSAPP_API_KEY_MIN_LENGTH = 12;
const HEADER_WHITESPACE_PATTERN = /[\r\n\s]/;

/**
 * Validates that a WhatsApp Agent Platform URL is strictly pinned to
 * `https://api.whatsapp.com/agent/v1` (HTTPS-only, exact hostname, no credentials,
 * no custom port, no traversal outside `/agent/v1`).
 */
export function validateWhatsAppAgentApiUrl(rawUrl: string | URL): URL {
  const rawString = rawUrl instanceof URL ? rawUrl.toString() : rawUrl;
  const rawBeforeQuery = rawString.split(/[?#]/, 1)[0] ?? "";
  let decodedPathPart: string;
  try {
    decodedPathPart = decodeURIComponent(rawBeforeQuery);
  } catch (cause) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "WhatsApp Agent API URL contains malformed path encoding.",
      cause,
    });
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedPathPart) || decodedPathPart.includes("\\")) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "WhatsApp Agent API URL contains disallowed traversal sequence.",
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawString);
  } catch (cause) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: "Invalid Official WhatsApp Agent Platform API URL.",
      cause,
    });
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "api.whatsapp.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `WhatsApp Agent driver refuses non-pinned endpoint "${parsed.origin}"; only ${WHATSAPP_AGENT_API_BASE_URL} is allowed.`,
    });
  }

  if (
    parsed.pathname !== WHATSAPP_AGENT_API_BASE_PATH &&
    !parsed.pathname.startsWith(`${WHATSAPP_AGENT_API_BASE_PATH}/`)
  ) {
    throw new ExternalChannelError({
      code: "HOST_PIN_VIOLATION",
      message: `WhatsApp Agent driver refuses path "${parsed.pathname}"; requests must stay under ${WHATSAPP_AGENT_API_BASE_PATH}.`,
    });
  }

  return parsed;
}

interface StoredWhatsAppApiKey {
  readonly keyId: string;
  readonly label?: string;
  readonly apiKey: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  enabled: boolean;
}

interface PersistedWhatsAppKeyFile {
  readonly version: 1;
  keys: StoredWhatsAppApiKey[];
}

interface PersistedWhatsAppCursor {
  readonly version: 1;
  readonly cursor: string | null;
  readonly updatedAt: string;
}

export interface WhatsAppAgentUpdateMessage {
  readonly id: string;
  readonly conversation_id: string;
  readonly from: string;
  readonly sender_name?: string;
  readonly text?: string;
  readonly timestamp?: string;
}

interface WhatsAppAgentPollResponse {
  readonly updates?: readonly WhatsAppAgentUpdateMessage[];
  readonly next_cursor?: string | null;
  readonly retry_after?: number;
  readonly error?: { readonly message?: string };
}

interface WhatsAppAgentSendResponse {
  readonly message_id?: string;
  readonly retry_after?: number;
  readonly error?: { readonly message?: string };
}

/**
 * Isolated `0600` credential store enforcing the Official WhatsApp Agent Platform
 * cap of at most 5 verified API keys per channel, exposing only non-reversible
 * fingerprints in status snapshots.
 */
export class WhatsAppAgentKeyStore {
  private readonly rootDir: string;
  private readonly fileName: string;
  private readonly now: () => number;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private keys: StoredWhatsAppApiKey[] = [];
  private mutex: Promise<void> = Promise.resolve();

  constructor(options: {
    readonly rootDir: string;
    readonly channelId: ExternalChannelId;
    readonly now?: () => number;
  }) {
    this.rootDir = options.rootDir;
    this.fileName = `whatsapp-agent-${options.channelId}-keys.json`;
    this.now = options.now ?? (() => Date.now());
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutex.then(operation, operation);
    this.mutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise !== null) {
      return this.loadPromise;
    }
    const load = (async () => {
      const disk = await readPrivateJsonFile<PersistedWhatsAppKeyFile>(this.rootDir, this.fileName);
      if (disk && disk.version === 1 && Array.isArray(disk.keys)) {
        const loadedKeys: StoredWhatsAppApiKey[] = [];
        for (const entry of disk.keys.slice(0, WHATSAPP_AGENT_MAX_API_KEYS)) {
          registerSecretValue(entry.apiKey);
          loadedKeys.push({ ...entry });
        }
        this.keys = loadedKeys;
      }
      this.loaded = true;
    })();
    this.loadPromise = load;
    try {
      await load;
    } catch (error) {
      this.loadPromise = null;
      throw error;
    }
  }

  private async persist(): Promise<void> {
    await writePrivateJsonFile(this.rootDir, this.fileName, {
      version: 1,
      keys: this.keys,
    } satisfies PersistedWhatsAppKeyFile);
  }

  private toSummary(entry: StoredWhatsAppApiKey): RedactedCredentialSummary {
    return {
      keyId: entry.keyId,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      fingerprint: entry.fingerprint,
      createdAt: entry.createdAt,
      enabled: entry.enabled,
    };
  }

  async addApiKey(input: {
    readonly apiKey: string;
    readonly label?: string;
    readonly keyId?: string;
  }): Promise<RedactedCredentialSummary> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const trimmed = input.apiKey.trim();
      if (
        trimmed.length < WHATSAPP_API_KEY_MIN_LENGTH ||
        trimmed.includes("\0") ||
        HEADER_WHITESPACE_PATTERN.test(trimmed)
      ) {
        throw new ExternalChannelError({
          code: "INVALID_CONFIG",
          message: `WhatsApp Agent API key must be at least ${WHATSAPP_API_KEY_MIN_LENGTH} non-whitespace characters.`,
        });
      }

      const fingerprint = credentialFingerprint(trimmed);
      const existing = this.keys.find((entry) => entry.fingerprint === fingerprint);
      if (existing) {
        const updated: StoredWhatsAppApiKey = {
          ...existing,
          ...(input.label !== undefined ? { label: input.label.trim() } : {}),
          enabled: true,
        };
        this.keys = this.keys.map((entry) => (entry.fingerprint === fingerprint ? updated : entry));
        registerSecretValue(trimmed);
        await this.persist();
        return this.toSummary(updated);
      }

      if (this.keys.length >= WHATSAPP_AGENT_MAX_API_KEYS) {
        throw new ExternalChannelError({
          code: "CREDENTIAL_LIMIT_EXCEEDED",
          message: `WhatsApp Agent Platform supports at most ${WHATSAPP_AGENT_MAX_API_KEYS} verified API keys per channel.`,
        });
      }

      const keyId = input.keyId?.trim() || `wa_key_${randomUUID().slice(0, 8)}`;
      if (this.keys.some((entry) => entry.keyId === keyId)) {
        throw new ExternalChannelError({
          code: "INVALID_CONFIG",
          message: `WhatsApp Agent API keyId "${keyId}" already exists.`,
        });
      }

      const entry: StoredWhatsAppApiKey = {
        keyId,
        ...(input.label !== undefined && input.label.trim().length > 0
          ? { label: input.label.trim() }
          : {}),
        apiKey: trimmed,
        fingerprint,
        createdAt: new Date(this.now()).toISOString(),
        enabled: true,
      };
      this.keys.push(entry);
      registerSecretValue(trimmed);
      await this.persist();
      return this.toSummary(entry);
    });
  }

  async removeApiKey(keyId: string): Promise<boolean> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const before = this.keys.length;
      this.keys = this.keys.filter((entry) => entry.keyId !== keyId);
      if (this.keys.length === before) return false;
      await this.persist();
      return true;
    });
  }

  async setApiKeyEnabled(keyId: string, enabled: boolean): Promise<boolean> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const target = this.keys.find((entry) => entry.keyId === keyId);
      if (!target) return false;
      target.enabled = enabled;
      await this.persist();
      return true;
    });
  }

  async listRedactedKeys(): Promise<RedactedCredentialSummary[]> {
    await this.ensureLoaded();
    return this.keys.map((entry) => this.toSummary(entry));
  }

  async getEnabledSecrets(): Promise<readonly StoredWhatsAppApiKey[]> {
    await this.ensureLoaded();
    return this.keys.filter((entry) => entry.enabled);
  }

  async getAllRawSecrets(): Promise<readonly string[]> {
    await this.ensureLoaded();
    return this.keys.map((entry) => entry.apiKey);
  }
}

export interface WhatsAppAgentDriverOptions {
  readonly channelId: ExternalChannelId;
  readonly rootDir: string;
  readonly apiBaseUrl?: string;
  readonly initialApiKeys?: ReadonlyArray<{
    readonly apiKey: string;
    readonly label?: string;
    readonly keyId?: string;
  }>;
  readonly fetchImpl?: ExternalChannelFetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly pollTimeoutSeconds?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** Optional explicit owner sender allowlist; official Agent Platform keys are inherently owner-only. */
  readonly allowedOwnerSenderIds?: readonly string[];
  /** Optional per-conversation target overrides (default routes to QooMate). */
  readonly conversationRoutes?: Readonly<Record<string, ExternalChannelRouteTarget>>;
  readonly onInboundMessage: (message: ExternalInboundMessage) => Promise<void>;
  readonly onDroppedMessage?: (event: {
    readonly channelId: ExternalChannelId;
    readonly senderId: string;
    readonly conversationId: string;
    readonly reason: "unauthorized_sender" | "host_approval_spoof" | "empty_message";
  }) => void;
}

export interface WhatsAppAgentPollCycleResult {
  readonly ok: boolean;
  readonly processedCount: number;
  readonly droppedCount: number;
  readonly cursor: string | null;
  readonly activeKeyId: string | null;
  readonly retryAfterMs: number | null;
  readonly backoffMs: number | null;
  readonly error: string | null;
}

export interface WhatsAppAgentSendResult {
  readonly messageIds: readonly string[];
  readonly chunksSent: number;
  readonly redacted: boolean;
  readonly keyId: string;
}

function parseRetryAfterMs(response: Response, bodyRetryAfter?: number): number | null {
  if (typeof bodyRetryAfter === "number" && Number.isFinite(bodyRetryAfter) && bodyRetryAfter > 0) {
    return Math.min(WHATSAPP_AGENT_MAX_RETRY_AFTER_MS, Math.ceil(bodyRetryAfter * 1_000));
  }
  const header = response.headers.get("retry-after");
  if (header) {
    const parsedSeconds = Number.parseFloat(header.trim());
    if (Number.isFinite(parsedSeconds) && parsedSeconds > 0) {
      return Math.min(WHATSAPP_AGENT_MAX_RETRY_AFTER_MS, Math.ceil(parsedSeconds * 1_000));
    }
  }
  return null;
}

export class WhatsAppAgentLongPollDriver {
  readonly channelId: ExternalChannelId;
  readonly channelKind = "whatsapp-agent" as const;
  readonly keyStore: WhatsAppAgentKeyStore;

  private readonly apiBaseUrl: string;
  private readonly rootDir: string;
  private readonly cursorFileName: string;
  private readonly fetchImpl: ExternalChannelFetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly pollTimeoutSeconds: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly allowedOwnerSenderIds: ReadonlySet<string>;
  private readonly conversationRoutes: ReadonlyMap<string, ExternalChannelRouteTarget>;
  private readonly onInboundMessage: (message: ExternalInboundMessage) => Promise<void>;
  private readonly onDroppedMessage: WhatsAppAgentDriverOptions["onDroppedMessage"];
  private readonly pendingInitialKeys: NonNullable<WhatsAppAgentDriverOptions["initialApiKeys"]>;

  private initializedKeys = false;
  private cursorLoaded = false;
  private initPromise: Promise<void> | null = null;
  private cursor: string | null = null;
  private activeKeyIndex = 0;
  private state: ExternalChannelConnectionState = "idle";
  private lastPollAt: string | null = null;
  private lastMessageAt: string | null = null;
  private nextRetryAt: string | null = null;
  private consecutiveFailures = 0;
  private lastError: string | null = null;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(options: WhatsAppAgentDriverOptions) {
    const baseUrl = options.apiBaseUrl ?? WHATSAPP_AGENT_API_BASE_URL;
    const validatedBase = validateWhatsAppAgentApiUrl(baseUrl);
    if ((options.initialApiKeys?.length ?? 0) > WHATSAPP_AGENT_MAX_API_KEYS) {
      throw new ExternalChannelError({
        code: "CREDENTIAL_LIMIT_EXCEEDED",
        message: `WhatsApp Agent Platform supports at most ${WHATSAPP_AGENT_MAX_API_KEYS} verified API keys per channel.`,
      });
    }

    this.channelId = options.channelId;
    this.rootDir = options.rootDir;
    this.apiBaseUrl = validatedBase.toString().replace(/\/+$/, "");
    this.cursorFileName = `whatsapp-agent-${options.channelId}-cursor.json`;
    this.now = options.now ?? (() => Date.now());
    this.keyStore = new WhatsAppAgentKeyStore({
      rootDir: options.rootDir,
      channelId: options.channelId,
      now: this.now,
    });
    this.pendingInitialKeys = options.initialApiKeys ?? [];
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.sleepFn = options.sleep ?? sleepWithAbort;
    this.pollTimeoutSeconds = Math.max(
      0,
      Math.min(
        60,
        Math.floor(options.pollTimeoutSeconds ?? WHATSAPP_AGENT_DEFAULT_POLL_TIMEOUT_SECONDS),
      ),
    );
    this.baseBackoffMs = Math.max(
      50,
      options.baseBackoffMs ?? WHATSAPP_AGENT_DEFAULT_BASE_BACKOFF_MS,
    );
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? WHATSAPP_AGENT_DEFAULT_MAX_BACKOFF_MS,
    );
    this.allowedOwnerSenderIds = new Set(options.allowedOwnerSenderIds ?? []);
    this.conversationRoutes = new Map(Object.entries(options.conversationRoutes ?? {}));
    this.onInboundMessage = options.onInboundMessage;
    this.onDroppedMessage = options.onDroppedMessage;
  }

  async ensureInitialized(): Promise<void> {
    if (this.initializedKeys && this.cursorLoaded) return;
    if (this.initPromise !== null) {
      return this.initPromise;
    }
    const init = (async () => {
      if (!this.initializedKeys) {
        await this.keyStore.ensureLoaded();
        for (const item of this.pendingInitialKeys) {
          await this.keyStore.addApiKey(item);
        }
        this.initializedKeys = true;
      }
      if (!this.cursorLoaded) {
        const disk = await readPrivateJsonFile<PersistedWhatsAppCursor>(
          this.rootDir,
          this.cursorFileName,
        );
        if (
          disk &&
          disk.version === 1 &&
          (disk.cursor === null || typeof disk.cursor === "string")
        ) {
          this.cursor = disk.cursor;
        }
        this.cursorLoaded = true;
      }
    })();
    this.initPromise = init;
    try {
      await init;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }

  private async persistCursor(): Promise<void> {
    await writePrivateJsonFile(this.rootDir, this.cursorFileName, {
      version: 1,
      cursor: this.cursor,
      updatedAt: new Date(this.now()).toISOString(),
    } satisfies PersistedWhatsAppCursor);
  }

  private buildEndpointUrl(endpoint: "updates" | "messages", query?: URLSearchParams): URL {
    const suffix = query && query.size > 0 ? `?${query.toString()}` : "";
    return validateWhatsAppAgentApiUrl(`${this.apiBaseUrl}/${endpoint}${suffix}`);
  }

  private selectKey(enabledKeys: readonly StoredWhatsAppApiKey[]): StoredWhatsAppApiKey {
    if (enabledKeys.length === 0) {
      throw new ExternalChannelError({
        code: "INVALID_CONFIG",
        message: "WhatsApp Agent channel has no enabled verified API keys configured.",
      });
    }
    const index = this.activeKeyIndex % enabledKeys.length;
    return enabledKeys[index]!;
  }

  private rotateKey(enabledCount: number): void {
    if (enabledCount > 1) {
      this.activeKeyIndex = (this.activeKeyIndex + 1) % enabledCount;
    }
  }

  async addApiKey(input: {
    readonly apiKey: string;
    readonly label?: string;
    readonly keyId?: string;
  }): Promise<RedactedCredentialSummary> {
    await this.ensureInitialized();
    return this.keyStore.addApiKey(input);
  }

  async removeApiKey(keyId: string): Promise<boolean> {
    await this.ensureInitialized();
    return this.keyStore.removeApiKey(keyId);
  }

  async listRedactedApiKeys(): Promise<RedactedCredentialSummary[]> {
    await this.ensureInitialized();
    return this.keyStore.listRedactedKeys();
  }

  private async handleUpdateMessage(
    item: WhatsAppAgentUpdateMessage,
    signal?: AbortSignal,
  ): Promise<"processed" | "dropped"> {
    const senderId = item.from.trim();
    const conversationId = item.conversation_id.trim();
    const text = (item.text ?? "").trim();

    if (senderId.length === 0 || conversationId.length === 0 || text.length === 0) {
      this.onDroppedMessage?.({
        channelId: this.channelId,
        senderId: senderId || "unknown",
        conversationId: conversationId || "unknown",
        reason: "empty_message",
      });
      return "dropped";
    }

    if (this.allowedOwnerSenderIds.size > 0 && !this.allowedOwnerSenderIds.has(senderId)) {
      this.onDroppedMessage?.({
        channelId: this.channelId,
        senderId,
        conversationId,
        reason: "unauthorized_sender",
      });
      return "dropped";
    }

    if (isSpoofedHostApprovalDirective(text)) {
      const refusal = rejectExternalHostApproval({
        channelId: this.channelId,
        channelKind: "whatsapp-agent",
        trustTier: "owner_verified",
      });
      this.onDroppedMessage?.({
        channelId: this.channelId,
        senderId,
        conversationId,
        reason: "host_approval_spoof",
      });
      await this.sendMessage(
        {
          conversationId,
          replyToMessageId: item.id,
          text: refusal.error.message,
        },
        signal,
      ).catch(() => undefined);
      return "dropped";
    }

    const routeTarget: ExternalChannelRouteTarget = this.conversationRoutes.get(conversationId) ?? {
      kind: "qoomate",
    };

    const inbound: ExternalInboundMessage = {
      channelId: this.channelId,
      channelKind: "whatsapp-agent",
      externalMessageId: item.id,
      conversationId,
      senderId,
      ...(item.sender_name && item.sender_name.trim().length > 0
        ? { senderDisplayName: item.sender_name.trim().slice(0, 160) }
        : {}),
      text,
      receivedAt: item.timestamp ?? new Date(this.now()).toISOString(),
      trustTier: "owner_verified",
      routeTarget,
    };

    await this.onInboundMessage(inbound);
    this.lastMessageAt = new Date(this.now()).toISOString();
    return "processed";
  }

  /**
   * Executes one Official WhatsApp Agent Platform long-poll cycle against
   * `GET https://api.whatsapp.com/agent/v1/updates`.
   */
  async pollOnce(signal?: AbortSignal): Promise<WhatsAppAgentPollCycleResult> {
    await this.ensureInitialized();
    const enabledKeys = await this.keyStore.getEnabledSecrets();
    const allSecrets = await this.keyStore.getAllRawSecrets();
    const selectedKey = this.selectKey(enabledKeys);

    this.state = "polling";
    this.lastPollAt = new Date(this.now()).toISOString();

    const query = new URLSearchParams();
    query.set("timeout", String(this.pollTimeoutSeconds));
    if (this.cursor !== null) {
      query.set("cursor", this.cursor);
    }
    const url = this.buildEndpointUrl("updates", query);

    try {
      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          authorization: `Bearer ${selectedKey.apiKey}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: withRequestDeadline(
          signal,
          externalChannelLongPollDeadlineMs(this.pollTimeoutSeconds),
        ),
      });

      let body: WhatsAppAgentPollResponse | null = null;
      try {
        body = (await readResponseJsonWithinLimit(
          response,
          EXTERNAL_CHANNEL_MAX_POLL_RESPONSE_BYTES,
        )) as WhatsAppAgentPollResponse;
      } catch {
        await discardResponseBody(response);
        body = null;
      }

      if (response.status === 429) {
        this.consecutiveFailures += 1;
        this.rotateKey(enabledKeys.length);
        const retryAfterMs =
          parseRetryAfterMs(response, body?.retry_after) ??
          exponentialBackoffMs(this.consecutiveFailures, this.baseBackoffMs, this.maxBackoffMs);
        this.state = "backoff";
        this.nextRetryAt = new Date(this.now() + retryAfterMs).toISOString();
        this.lastError = redactOutboundError(
          body?.error?.message ?? `WhatsApp Agent rate limited (HTTP 429)`,
          allSecrets,
        );
        return {
          ok: false,
          processedCount: 0,
          droppedCount: 0,
          cursor: this.cursor,
          activeKeyId: selectedKey.keyId,
          retryAfterMs,
          backoffMs: retryAfterMs,
          error: this.lastError,
        };
      }

      if (response.status === 401 || response.status === 403) {
        this.consecutiveFailures += 1;
        this.rotateKey(enabledKeys.length);
        const backoffMs = exponentialBackoffMs(
          this.consecutiveFailures,
          this.baseBackoffMs,
          this.maxBackoffMs,
        );
        this.state = "backoff";
        this.nextRetryAt = new Date(this.now() + backoffMs).toISOString();
        this.lastError = redactOutboundError(
          body?.error?.message ?? `WhatsApp Agent authentication failed (HTTP ${response.status})`,
          allSecrets,
        );
        return {
          ok: false,
          processedCount: 0,
          droppedCount: 0,
          cursor: this.cursor,
          activeKeyId: selectedKey.keyId,
          retryAfterMs: null,
          backoffMs,
          error: this.lastError,
        };
      }

      if (!response.ok || !body || !Array.isArray(body.updates)) {
        this.consecutiveFailures += 1;
        const backoffMs = exponentialBackoffMs(
          this.consecutiveFailures,
          this.baseBackoffMs,
          this.maxBackoffMs,
        );
        this.state = "backoff";
        this.nextRetryAt = new Date(this.now() + backoffMs).toISOString();
        this.lastError = redactOutboundError(
          body?.error?.message ?? `WhatsApp Agent poll failed (HTTP ${response.status})`,
          allSecrets,
        );
        return {
          ok: false,
          processedCount: 0,
          droppedCount: 0,
          cursor: this.cursor,
          activeKeyId: selectedKey.keyId,
          retryAfterMs: null,
          backoffMs,
          error: this.lastError,
        };
      }

      let processedCount = 0;
      let droppedCount = 0;
      for (const update of body.updates) {
        if (signal?.aborted) break;
        const outcome = await this.handleUpdateMessage(update, signal);
        if (outcome === "processed") processedCount += 1;
        else droppedCount += 1;
      }

      if (signal?.aborted) {
        this.state = "stopped";
        return {
          ok: false,
          processedCount,
          droppedCount,
          cursor: this.cursor,
          activeKeyId: selectedKey.keyId,
          retryAfterMs: null,
          backoffMs: null,
          error: null,
        };
      }

      if (typeof body.next_cursor === "string" && body.next_cursor.trim().length > 0) {
        this.cursor = body.next_cursor.trim();
        await this.persistCursor();
      }

      this.consecutiveFailures = 0;
      this.nextRetryAt = null;
      this.lastError = null;
      this.state = "idle";

      return {
        ok: true,
        processedCount,
        droppedCount,
        cursor: this.cursor,
        activeKeyId: selectedKey.keyId,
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
          cursor: this.cursor,
          activeKeyId: selectedKey.keyId,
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
      this.lastError = redactOutboundError(error, allSecrets);
      return {
        ok: false,
        processedCount: 0,
        droppedCount: 0,
        cursor: this.cursor,
        activeKeyId: selectedKey.keyId,
        retryAfterMs: null,
        backoffMs,
        error: this.lastError,
      };
    }
  }

  /**
   * Sends a reply via `POST https://api.whatsapp.com/agent/v1/messages` with
   * mandatory outbound secret redaction and safe `<= 4096`-char chunking.
   */
  async sendMessage(
    input: {
      readonly conversationId: string;
      readonly text: string;
      readonly replyToMessageId?: string;
    },
    signal?: AbortSignal,
  ): Promise<WhatsAppAgentSendResult> {
    await this.ensureInitialized();
    const enabledKeys = await this.keyStore.getEnabledSecrets();
    const allSecrets = await this.keyStore.getAllRawSecrets();
    const selectedKey = this.selectKey(enabledKeys);

    const scrubbed = redactOutboundText(input.text, allSecrets);
    const chunks = chunkMessageText(scrubbed.text, WHATSAPP_AGENT_MAX_MESSAGE_LENGTH);
    if (chunks.length === 0) {
      return {
        messageIds: [],
        chunksSent: 0,
        redacted: scrubbed.redacted,
        keyId: selectedKey.keyId,
      };
    }

    const url = this.buildEndpointUrl("messages");
    const messageIds: string[] = [];

    for (const [index, chunk] of chunks.entries()) {
      const response = await this.fetchImpl(url.toString(), {
        method: "POST",
        headers: {
          authorization: `Bearer ${selectedKey.apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          conversation_id: input.conversationId,
          text: chunk,
          ...(index === 0 && input.replyToMessageId !== undefined
            ? { reply_to_message_id: input.replyToMessageId }
            : {}),
        }),
        redirect: "error",
        signal: withRequestDeadline(signal, EXTERNAL_CHANNEL_REQUEST_TIMEOUT_MS),
      });

      let parsed: WhatsAppAgentSendResponse | null = null;
      try {
        parsed = (await readResponseJsonWithinLimit(
          response,
          EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES,
        )) as WhatsAppAgentSendResponse;
      } catch {
        await discardResponseBody(response);
        parsed = null;
      }

      if (response.status === 429) {
        this.rotateKey(enabledKeys.length);
        const retryAfterMs = parseRetryAfterMs(response, parsed?.retry_after) ?? this.baseBackoffMs;
        throw new ExternalChannelError({
          code: "RATE_LIMITED",
          retryAfterMs,
          message: redactOutboundError(
            parsed?.error?.message ?? "WhatsApp Agent send rate limited.",
            allSecrets,
          ),
        });
      }

      if (!response.ok) {
        throw new ExternalChannelError({
          code: "TRANSPORT_ERROR",
          message: redactOutboundError(
            parsed?.error?.message ?? `WhatsApp Agent send failed (HTTP ${response.status}).`,
            allSecrets,
          ),
        });
      }

      if (typeof parsed?.message_id === "string" && parsed.message_id.length > 0) {
        messageIds.push(parsed.message_id);
      }
    }

    return {
      messageIds,
      chunksSent: chunks.length,
      redacted: scrubbed.redacted,
      keyId: selectedKey.keyId,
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
          const allSecrets = await this.keyStore.getAllRawSecrets().catch(() => []);
          this.consecutiveFailures += 1;
          delayMs = exponentialBackoffMs(
            this.consecutiveFailures,
            this.baseBackoffMs,
            this.maxBackoffMs,
          );
          this.state = "backoff";
          this.nextRetryAt = new Date(this.now() + delayMs).toISOString();
          this.lastError = redactOutboundError(error, allSecrets);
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

  getCursor(): string | null {
    return this.cursor;
  }

  async getStatusSnapshot(pendingDeliveries: number): Promise<ExternalChannelStatusSnapshot> {
    await this.ensureInitialized();
    const credentials = await this.keyStore.listRedactedKeys();
    const enabledCount = credentials.filter((cred) => cred.enabled).length;
    return {
      channelId: this.channelId,
      channelKind: "whatsapp-agent",
      enabled: enabledCount > 0,
      state: this.state,
      configured: enabledCount > 0,
      pairedOwnerCount: enabledCount > 0 ? Math.max(1, this.allowedOwnerSenderIds.size) : 0,
      credentials,
      lastPollAt: this.lastPollAt,
      lastMessageAt: this.lastMessageAt,
      nextRetryAt: this.nextRetryAt,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      activePairingChallenges: 0,
      pendingDeliveries,
    };
  }
}
