// FILE: messageCoalescer.ts
// Purpose: Idempotent (channelId, externalMessageId) bounded LRU/TTL deduplication,
//          configurable rapid-burst per-thread message coalescing, and durable delivery
//          settlement tracking persisted atomically (`0600`) under external-channels storage.
// Layer: Server external channels engine

import {
  EXTERNAL_CHANNEL_MAX_COALESCED_MESSAGES,
  EXTERNAL_CHANNEL_MAX_TEXT_LENGTH,
  type ExternalChannelDeliveryRecord,
  type ExternalChannelDeliveryStatus,
  type ExternalChannelId,
  type ExternalChannelRouteTarget,
  type ExternalInboundMessage,
} from "@qooqi/contracts";

import { readPrivateJsonFile, writePrivateJsonFile } from "./externalChannelPaths.ts";
import { redactOutboundError } from "./outboundRedaction.ts";
import { propagateTrustTier } from "./trustBoundary.ts";

export const DEFAULT_DEDUP_MAX_ENTRIES = 10_000;
export const DEFAULT_DEDUP_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_COALESCE_WINDOW_MS = 750;
export const DEFAULT_MAX_COALESCE_WAIT_MS = 3_000;
export const DEFAULT_MAX_BURST_MESSAGES = 20;
export const DEFAULT_MAX_BURST_CHARS = 16_000;
export const DEFAULT_MAX_DELIVERY_RECORDS = 5_000;

const DELIVERY_STATE_FILE = "delivery-state.json";

interface PersistedDeliveryState {
  readonly version: 1;
  dedupEntries: Array<readonly [string, number]>;
  deliveries: Array<readonly [string, ExternalChannelDeliveryRecord]>;
}

interface PendingBucket {
  readonly bucketKey: string;
  readonly firstReceivedAtMs: number;
  readonly messages: ExternalInboundMessage[];
  totalChars: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface MessageCoalescerOptions {
  readonly rootDir: string;
  readonly now?: () => number;
  readonly maxDedupEntries?: number;
  readonly dedupTtlMs?: number;
  readonly coalesceWindowMs?: number;
  readonly maxCoalesceWaitMs?: number;
  readonly maxBurstMessages?: number;
  readonly maxBurstChars?: number;
  readonly maxDeliveryRecords?: number;
  readonly onFlush: (message: ExternalInboundMessage) => Promise<void>;
}

export interface IngestMessageResult {
  readonly accepted: boolean;
  readonly duplicate: boolean;
  readonly flushed: boolean;
  readonly bucketKey?: string;
}

function dedupKey(channelId: ExternalChannelId, externalMessageId: string): string {
  return `${channelId}\u0000${externalMessageId}`;
}

function inboundDeliveryKey(channelId: ExternalChannelId, externalMessageId: string): string {
  return `in:${channelId}:${externalMessageId}`;
}

function outboundDeliveryKey(outboundId: string): string {
  return `out:${outboundId}`;
}

function serializeRouteTarget(target: ExternalChannelRouteTarget): string {
  switch (target.kind) {
    case "qoomate":
      return `qoomate:${target.threadId ?? ""}`;
    case "mate":
      return `mate:${target.mateId}:${target.threadId ?? ""}:${target.topicId ?? ""}`;
    case "hub":
      return `hub:${target.hubId}:${target.threadId ?? ""}:${target.topicId ?? ""}`;
  }
}

export function buildCoalesceBucketKey(message: ExternalInboundMessage): string {
  return [
    message.channelId,
    message.conversationId,
    message.topicId !== undefined ? String(message.topicId) : "root",
    message.senderId,
    serializeRouteTarget(message.routeTarget),
  ].join("|");
}

function mergeCoalescedMessages(
  messages: readonly ExternalInboundMessage[],
): ExternalInboundMessage {
  const first = messages[0]!;
  if (messages.length === 1) {
    return {
      ...first,
      coalescedMessageIds: first.coalescedMessageIds ?? [first.externalMessageId],
    };
  }

  let trustTier = first.trustTier;
  const ids: string[] = [];
  const parts: string[] = [];

  for (const item of messages) {
    trustTier = propagateTrustTier(trustTier, item.trustTier);
    const itemIds = item.coalescedMessageIds ?? [item.externalMessageId];
    for (const id of itemIds) {
      if (ids.length < EXTERNAL_CHANNEL_MAX_COALESCED_MESSAGES) {
        ids.push(id);
      }
    }
    if (item.text.length > 0) {
      parts.push(item.text);
    }
  }

  const combined = parts.join("\n");
  const boundedText =
    combined.length <= EXTERNAL_CHANNEL_MAX_TEXT_LENGTH
      ? combined
      : combined.slice(0, EXTERNAL_CHANNEL_MAX_TEXT_LENGTH);

  return {
    ...first,
    text: boundedText,
    trustTier,
    coalescedMessageIds: ids.length > 0 ? ids : [first.externalMessageId],
  };
}

export class MessageCoalescer {
  private readonly rootDir: string;
  private readonly now: () => number;
  private readonly maxDedupEntries: number;
  private readonly dedupTtlMs: number;
  private readonly coalesceWindowMs: number;
  private readonly maxCoalesceWaitMs: number;
  private readonly maxBurstMessages: number;
  private readonly maxBurstChars: number;
  private readonly maxDeliveryRecords: number;
  private readonly onFlush: (message: ExternalInboundMessage) => Promise<void>;

  private loaded = false;
  private disposed = false;
  private readonly dedupMap = new Map<string, number>();
  private readonly deliveries = new Map<string, ExternalChannelDeliveryRecord>();
  private readonly buckets = new Map<string, PendingBucket>();
  private persistQueue: Promise<void> = Promise.resolve();
  private readonly activeFlushes = new Set<Promise<void>>();

  constructor(options: MessageCoalescerOptions) {
    this.rootDir = options.rootDir;
    this.now = options.now ?? (() => Date.now());
    this.maxDedupEntries = Math.max(1, options.maxDedupEntries ?? DEFAULT_DEDUP_MAX_ENTRIES);
    this.dedupTtlMs = Math.max(1, options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS);
    this.coalesceWindowMs = Math.max(0, options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS);
    this.maxCoalesceWaitMs = Math.max(
      this.coalesceWindowMs,
      options.maxCoalesceWaitMs ??
        Math.max(DEFAULT_MAX_COALESCE_WAIT_MS, this.coalesceWindowMs * 4),
    );
    this.maxBurstMessages = Math.max(
      1,
      Math.min(
        EXTERNAL_CHANNEL_MAX_COALESCED_MESSAGES,
        options.maxBurstMessages ?? DEFAULT_MAX_BURST_MESSAGES,
      ),
    );
    this.maxBurstChars = Math.max(
      1,
      Math.min(EXTERNAL_CHANNEL_MAX_TEXT_LENGTH, options.maxBurstChars ?? DEFAULT_MAX_BURST_CHARS),
    );
    this.maxDeliveryRecords = Math.max(
      1,
      options.maxDeliveryRecords ?? DEFAULT_MAX_DELIVERY_RECORDS,
    );
    this.onFlush = options.onFlush;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const disk = await readPrivateJsonFile<PersistedDeliveryState>(
      this.rootDir,
      DELIVERY_STATE_FILE,
    );
    if (disk && disk.version === 1) {
      const nowMs = this.now();
      if (Array.isArray(disk.dedupEntries)) {
        for (const entry of disk.dedupEntries) {
          if (
            Array.isArray(entry) &&
            typeof entry[0] === "string" &&
            typeof entry[1] === "number" &&
            nowMs - entry[1] < this.dedupTtlMs
          ) {
            this.dedupMap.set(entry[0], entry[1]);
          }
        }
      }
      if (Array.isArray(disk.deliveries)) {
        for (const entry of disk.deliveries) {
          if (Array.isArray(entry) && typeof entry[0] === "string" && entry[1]) {
            this.deliveries.set(entry[0], entry[1]);
          }
        }
      }
      this.enforceCapacity();
    }
    this.loaded = true;
  }

  private pruneExpiredDedup(nowMs: number): void {
    for (const [key, seenAtMs] of this.dedupMap) {
      if (nowMs - seenAtMs >= this.dedupTtlMs) {
        this.dedupMap.delete(key);
      }
    }
  }

  private enforceCapacity(): void {
    while (this.dedupMap.size > this.maxDedupEntries) {
      const oldest = this.dedupMap.keys().next().value;
      if (oldest === undefined) break;
      this.dedupMap.delete(oldest);
    }
    while (this.deliveries.size > this.maxDeliveryRecords) {
      const oldest = this.deliveries.keys().next().value;
      if (oldest === undefined) break;
      this.deliveries.delete(oldest);
    }
  }

  private schedulePersist(): Promise<void> {
    const snapshot: PersistedDeliveryState = {
      version: 1,
      dedupEntries: [...this.dedupMap.entries()],
      deliveries: [...this.deliveries.entries()],
    };
    const next = this.persistQueue.then(
      () => writePrivateJsonFile(this.rootDir, DELIVERY_STATE_FILE, snapshot),
      () => writePrivateJsonFile(this.rootDir, DELIVERY_STATE_FILE, snapshot),
    );
    this.persistQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Checks whether `(channelId, externalMessageId)` was already seen within the active
   * bounded LRU/TTL window.
   */
  async isDuplicate(channelId: ExternalChannelId, externalMessageId: string): Promise<boolean> {
    await this.ensureLoaded();
    const nowMs = this.now();
    const key = dedupKey(channelId, externalMessageId);
    const seenAt = this.dedupMap.get(key);
    if (seenAt === undefined) return false;
    if (nowMs - seenAt >= this.dedupTtlMs) {
      this.dedupMap.delete(key);
      return false;
    }
    // Refresh LRU recency.
    this.dedupMap.delete(key);
    this.dedupMap.set(key, seenAt);
    return true;
  }

  /**
   * Deduplicates an inbound message by `(channelId, externalMessageId)`, tracks its
   * inbound delivery settlement, and buffers or flushes it according to the burst
   * coalescing policy.
   */
  async ingest(message: ExternalInboundMessage): Promise<IngestMessageResult> {
    await this.ensureLoaded();
    if (this.disposed) {
      return { accepted: false, duplicate: false, flushed: false };
    }

    const nowMs = this.now();
    this.pruneExpiredDedup(nowMs);

    const key = dedupKey(message.channelId, message.externalMessageId);
    const existingTs = this.dedupMap.get(key);
    if (existingTs !== undefined && nowMs - existingTs < this.dedupTtlMs) {
      // Refresh LRU recency without re-dispatching.
      this.dedupMap.delete(key);
      this.dedupMap.set(key, existingTs);
      return { accepted: false, duplicate: true, flushed: false };
    }

    this.dedupMap.set(key, nowMs);
    const nowIso = new Date(nowMs).toISOString();
    const deliveryKey = inboundDeliveryKey(message.channelId, message.externalMessageId);
    this.deliveries.set(deliveryKey, {
      deliveryId: deliveryKey,
      direction: "inbound",
      channelId: message.channelId,
      externalMessageId: message.externalMessageId,
      conversationId: message.conversationId,
      status: "pending",
      attempts: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      settledAt: null,
      lastError: null,
    });
    this.enforceCapacity();
    await this.schedulePersist();

    const bucketKey = buildCoalesceBucketKey(message);
    if (this.coalesceWindowMs <= 0) {
      await this.dispatchMergedMessages([message]);
      return { accepted: true, duplicate: false, flushed: true, bucketKey };
    }

    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        bucketKey,
        firstReceivedAtMs: nowMs,
        messages: [],
        totalChars: 0,
        timer: null,
      };
      this.buckets.set(bucketKey, bucket);
    }

    bucket.messages.push(message);
    bucket.totalChars += message.text.length;

    const elapsedMs = nowMs - bucket.firstReceivedAtMs;
    const hitCap =
      bucket.messages.length >= this.maxBurstMessages ||
      bucket.totalChars >= this.maxBurstChars ||
      elapsedMs >= this.maxCoalesceWaitMs;

    if (hitCap) {
      await this.flushBucket(bucketKey);
      return { accepted: true, duplicate: false, flushed: true, bucketKey };
    }

    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    const remainingMaxWait = Math.max(0, this.maxCoalesceWaitMs - elapsedMs);
    const delayMs = Math.min(this.coalesceWindowMs, remainingMaxWait);
    const timer = setTimeout(() => {
      const flushPromise: Promise<void> = this.flushBucket(bucketKey).then(
        () => undefined,
        () => undefined,
      );
      this.activeFlushes.add(flushPromise);
      void flushPromise.finally(() => {
        this.activeFlushes.delete(flushPromise);
      });
    }, delayMs);
    timer.unref?.();
    bucket.timer = timer;

    return { accepted: true, duplicate: false, flushed: false, bucketKey };
  }

  async flushBucket(bucketKey: string): Promise<boolean> {
    const bucket = this.buckets.get(bucketKey);
    if (!bucket) return false;
    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.buckets.delete(bucketKey);
    if (bucket.messages.length === 0) return false;
    await this.dispatchMergedMessages(bucket.messages);
    return true;
  }

  async flushAll(): Promise<number> {
    const keys = [...this.buckets.keys()];
    let flushedCount = 0;
    for (const key of keys) {
      if (await this.flushBucket(key)) {
        flushedCount += 1;
      }
    }
    if (this.activeFlushes.size > 0) {
      await Promise.all(this.activeFlushes);
    }
    return flushedCount;
  }

  private async dispatchMergedMessages(messages: readonly ExternalInboundMessage[]): Promise<void> {
    const merged = mergeCoalescedMessages(messages);
    let deliveryError: unknown = null;
    try {
      await this.onFlush(merged);
    } catch (error) {
      deliveryError = error;
    }

    const nowIso = new Date(this.now()).toISOString();
    const status: ExternalChannelDeliveryStatus = deliveryError === null ? "delivered" : "failed";
    const lastError = deliveryError === null ? null : redactOutboundError(deliveryError);

    for (const item of messages) {
      const deliveryKey = inboundDeliveryKey(item.channelId, item.externalMessageId);
      const existing = this.deliveries.get(deliveryKey);
      this.deliveries.set(deliveryKey, {
        deliveryId: deliveryKey,
        direction: "inbound",
        channelId: item.channelId,
        externalMessageId: item.externalMessageId,
        conversationId: item.conversationId,
        status,
        attempts: existing ? existing.attempts : 1,
        createdAt: existing ? existing.createdAt : nowIso,
        updatedAt: nowIso,
        settledAt: nowIso,
        lastError,
      });
    }
    this.enforceCapacity();
    await this.schedulePersist();

    if (deliveryError !== null) {
      throw deliveryError;
    }
  }

  async recordOutboundPending(input: {
    readonly outboundId: string;
    readonly channelId: ExternalChannelId;
    readonly conversationId: string;
  }): Promise<ExternalChannelDeliveryRecord> {
    await this.ensureLoaded();
    const nowIso = new Date(this.now()).toISOString();
    const key = outboundDeliveryKey(input.outboundId);
    const existing = this.deliveries.get(key);
    const record: ExternalChannelDeliveryRecord = {
      deliveryId: key,
      direction: "outbound",
      channelId: input.channelId,
      externalMessageId: input.outboundId,
      conversationId: input.conversationId,
      status: "pending",
      attempts: existing ? existing.attempts + 1 : 1,
      createdAt: existing ? existing.createdAt : nowIso,
      updatedAt: nowIso,
      settledAt: null,
      lastError: null,
    };
    this.deliveries.set(key, record);
    this.enforceCapacity();
    await this.schedulePersist();
    return record;
  }

  async recordOutboundSettled(input: {
    readonly outboundId: string;
    readonly channelId: ExternalChannelId;
    readonly conversationId: string;
    readonly status: "sent" | "delivered" | "failed";
    readonly externalMessageId?: string;
    readonly error?: unknown;
    readonly extraSecrets?: readonly string[];
  }): Promise<ExternalChannelDeliveryRecord> {
    await this.ensureLoaded();
    const nowIso = new Date(this.now()).toISOString();
    const key = outboundDeliveryKey(input.outboundId);
    const existing = this.deliveries.get(key);
    const record: ExternalChannelDeliveryRecord = {
      deliveryId: key,
      direction: "outbound",
      channelId: input.channelId,
      externalMessageId: input.externalMessageId ?? existing?.externalMessageId ?? input.outboundId,
      conversationId: input.conversationId,
      status: input.status,
      attempts: existing ? existing.attempts : 1,
      createdAt: existing ? existing.createdAt : nowIso,
      updatedAt: nowIso,
      settledAt: nowIso,
      lastError:
        input.error !== undefined ? redactOutboundError(input.error, input.extraSecrets) : null,
    };
    this.deliveries.set(key, record);
    this.enforceCapacity();
    await this.schedulePersist();
    return record;
  }

  async getDeliveryRecord(
    direction: "inbound" | "outbound",
    channelId: ExternalChannelId,
    id: string,
  ): Promise<ExternalChannelDeliveryRecord | null> {
    await this.ensureLoaded();
    const key =
      direction === "inbound" ? inboundDeliveryKey(channelId, id) : outboundDeliveryKey(id);
    return this.deliveries.get(key) ?? null;
  }

  async listDeliveryRecords(
    channelId?: ExternalChannelId,
  ): Promise<ExternalChannelDeliveryRecord[]> {
    await this.ensureLoaded();
    const records: ExternalChannelDeliveryRecord[] = [];
    for (const record of this.deliveries.values()) {
      if (channelId === undefined || record.channelId === channelId) {
        records.push({ ...record });
      }
    }
    return records;
  }

  async countPendingDeliveries(channelId?: ExternalChannelId): Promise<number> {
    await this.ensureLoaded();
    let count = 0;
    for (const record of this.deliveries.values()) {
      if (
        record.status === "pending" &&
        (channelId === undefined || record.channelId === channelId)
      ) {
        count += 1;
      }
    }
    return count;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const bucket of this.buckets.values()) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
        bucket.timer = null;
      }
    }
    this.buckets.clear();
    if (this.activeFlushes.size > 0) {
      await Promise.all(this.activeFlushes);
    }
    await this.persistQueue;
  }
}
