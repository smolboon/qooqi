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

import { BoundedTtlLruSet, clampTimerDelayMs } from "./boundedStructures.ts";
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
export const DEFAULT_MAX_PENDING_BUCKETS = 2_000;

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
  readonly maxPendingBuckets?: number;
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
  private readonly maxPendingBuckets: number;
  private readonly onFlush: (message: ExternalInboundMessage) => Promise<void>;

  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private disposed = false;
  private readonly dedupSet: BoundedTtlLruSet;
  private readonly deliveries = new Map<string, ExternalChannelDeliveryRecord>();
  private readonly buckets = new Map<string, PendingBucket>();
  private persistInFlight: Promise<void> | null = null;
  private pendingPersistWaiters: Array<{
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  private readonly activeFlushes = new Set<Promise<void>>();

  constructor(options: MessageCoalescerOptions) {
    this.rootDir = options.rootDir;
    this.now = options.now ?? (() => Date.now());
    this.maxDedupEntries = Math.max(1, options.maxDedupEntries ?? DEFAULT_DEDUP_MAX_ENTRIES);
    this.dedupTtlMs = Math.max(1, options.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS);
    this.dedupSet = new BoundedTtlLruSet(this.maxDedupEntries, this.dedupTtlMs);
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
    this.maxPendingBuckets = Math.max(1, options.maxPendingBuckets ?? DEFAULT_MAX_PENDING_BUCKETS);
    this.onFlush = options.onFlush;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise !== null) {
      return this.loadPromise;
    }
    const load = (async () => {
      const disk = await readPrivateJsonFile<PersistedDeliveryState>(
        this.rootDir,
        DELIVERY_STATE_FILE,
      );
      if (disk && disk.version === 1) {
        const nowMs = this.now();
        if (Array.isArray(disk.dedupEntries)) {
          const validEntries: Array<readonly [string, number]> = [];
          for (const entry of disk.dedupEntries) {
            if (
              Array.isArray(entry) &&
              typeof entry[0] === "string" &&
              typeof entry[1] === "number"
            ) {
              validEntries.push([entry[0], entry[1]]);
            }
          }
          this.dedupSet.loadEntries(validEntries, nowMs);
        }
        if (Array.isArray(disk.deliveries)) {
          for (const entry of disk.deliveries) {
            if (Array.isArray(entry) && typeof entry[0] === "string" && entry[1]) {
              this.deliveries.set(entry[0], entry[1]);
            }
          }
        }
        this.enforceDeliveryCapacity();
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

  private enforceDeliveryCapacity(): void {
    while (this.deliveries.size > this.maxDeliveryRecords) {
      const oldest = this.deliveries.keys().next().value;
      if (oldest === undefined) break;
      this.deliveries.delete(oldest);
    }
  }

  private writeCurrentSnapshot(): Promise<void> {
    const snapshot: PersistedDeliveryState = {
      version: 1,
      dedupEntries: this.dedupSet.entries(),
      deliveries: [...this.deliveries.entries()],
    };
    return writePrivateJsonFile(this.rootDir, DELIVERY_STATE_FILE, snapshot, process.platform, {
      compact: true,
    });
  }

  private startPersistPass(
    waiters: Array<{ readonly resolve: () => void; readonly reject: (error: unknown) => void }>,
  ): Promise<void> {
    const writePromise = this.writeCurrentSnapshot();
    const run = writePromise
      .then(
        () => {
          for (const waiter of waiters) {
            waiter.resolve();
          }
        },
        (error: unknown) => {
          for (const waiter of waiters) {
            waiter.reject(error);
          }
        },
      )
      .finally(() => {
        if (this.persistInFlight !== run) return;
        this.persistInFlight = null;
        if (this.pendingPersistWaiters.length > 0) {
          const nextBatch = this.pendingPersistWaiters.splice(0);
          this.startPersistPass(nextBatch);
        }
      });
    this.persistInFlight = run;
    return writePromise;
  }

  private schedulePersist(): Promise<void> {
    if (this.persistInFlight === null) {
      return this.startPersistPass([]);
    }
    return new Promise<void>((resolve, reject) => {
      this.pendingPersistWaiters.push({ resolve, reject });
    });
  }

  /**
   * Checks whether `(channelId, externalMessageId)` was already seen within the active
   * bounded LRU/TTL window.
   */
  async isDuplicate(channelId: ExternalChannelId, externalMessageId: string): Promise<boolean> {
    await this.ensureLoaded();
    return this.dedupSet.hasAndTouch(dedupKey(channelId, externalMessageId), this.now());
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
    this.dedupSet.pruneExpired(nowMs);

    const key = dedupKey(message.channelId, message.externalMessageId);
    if (this.dedupSet.hasAndTouch(key, nowMs)) {
      return { accepted: false, duplicate: true, flushed: false };
    }

    this.dedupSet.record(key, nowMs);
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
    this.enforceDeliveryCapacity();
    await this.schedulePersist();

    if (this.disposed) {
      return { accepted: false, duplicate: false, flushed: false };
    }

    const bucketKey = buildCoalesceBucketKey(message);
    if (this.coalesceWindowMs <= 0) {
      await this.dispatchMergedMessages([message]);
      return { accepted: true, duplicate: false, flushed: true, bucketKey };
    }

    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      while (this.buckets.size >= this.maxPendingBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey === undefined) break;
        await this.flushBucket(oldestKey).catch(() => undefined);
        if (this.disposed) {
          return { accepted: false, duplicate: false, flushed: false };
        }
      }
      bucket = this.buckets.get(bucketKey);
    }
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
    const delayMs = clampTimerDelayMs(Math.min(this.coalesceWindowMs, remainingMaxWait), 0);
    const timer = setTimeout(() => {
      if (this.disposed) return;
      void this.flushBucket(bucketKey).then(
        () => undefined,
        () => undefined,
      );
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
    while (this.activeFlushes.size > 0) {
      await Promise.all(this.activeFlushes);
    }
    return flushedCount;
  }

  private dispatchMergedMessages(messages: readonly ExternalInboundMessage[]): Promise<void> {
    const dispatchPromise = this.dispatchMergedMessagesInternal(messages);
    const settledTracker: Promise<void> = dispatchPromise.then(
      () => undefined,
      () => undefined,
    );
    this.activeFlushes.add(settledTracker);
    void settledTracker.finally(() => {
      this.activeFlushes.delete(settledTracker);
    });
    return dispatchPromise;
  }

  private async dispatchMergedMessagesInternal(
    messages: readonly ExternalInboundMessage[],
  ): Promise<void> {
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
    this.enforceDeliveryCapacity();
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
    this.enforceDeliveryCapacity();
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
    this.enforceDeliveryCapacity();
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
    while (this.activeFlushes.size > 0) {
      await Promise.all(this.activeFlushes);
    }
    while (this.persistInFlight !== null) {
      await this.persistInFlight.catch(() => undefined);
    }
  }
}
