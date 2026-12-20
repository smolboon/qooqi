import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import {
  ReliabilityInput,
  ReliabilityRecord,
  isReliabilityCodeAllowedForChannel,
  ReliabilityReleaseVersion,
  RELIABILITY_MAX_BODY_BYTES,
  RELIABILITY_MAX_EVENTS_PER_POST,
  RELIABILITY_MAX_RECORD_AGE_DAYS,
  type ProductAnalyticsChannel,
} from "@qooqi/contracts";
import { hostedFetchBlocked } from "@qooqi/shared/hostedServices";
import { discardResponseBody, readBoundedResponseJson } from "./httpResponseBounds";

/** Placeholder. `hostedFetchBlocked` refuses this origin unless hosted services are enabled. */
const ENDPOINT = "https://qooqi.si/v1/reliability-events";
const MAX_RECORDS = 500;
const MAX_RECEIPT_RESPONSE_BYTES = 64 * 1024;
const RETRY_WINDOW_MS = RELIABILITY_MAX_RECORD_AGE_DAYS * 24 * 60 * 60 * 1000;
const decodeRecord = Schema.decodeUnknownSync(ReliabilityRecord);
const isReliabilityInput = Schema.is(ReliabilityInput);
const isReliabilityReleaseVersion = Schema.is(ReliabilityReleaseVersion);

function oldestCurrentDayString(todayStr: string): string {
  return new Date(Date.parse(todayStr) - RETRY_WINDOW_MS).toISOString().slice(0, 10);
}

/** Anonymous technical receipts, owned by the existing product-sharing choice. */
export class ReliabilityReporter {
  private readonly path: string;
  private readonly channel: ProductAnalyticsChannel;
  private readonly appVersion: string;
  private readonly platform: ReliabilityRecord["platform"];
  private readonly fetcher: typeof fetch;
  private enabled = false;
  private disposed = false;
  private epoch = 0;
  private queue: ReliabilityRecord[] = [];
  private serializedQueue: string[] = [];
  private allCurrentForDay: string | null = null;
  private dirEnsured = false;
  private needsPersistence = false;
  private started = false;
  private interval: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private failures = 0;

  constructor(input: {
    homeDir: string;
    channel: ProductAnalyticsChannel;
    appVersion: string;
    platform: string;
    fetcher?: typeof fetch;
  }) {
    this.path = join(input.homeDir, "product-analytics", "reliability.json");
    this.channel = input.channel;
    this.appVersion = isReliabilityReleaseVersion(input.appVersion) ? input.appVersion : "0.0.0";
    this.platform =
      input.platform === "darwin" || input.platform === "win32" || input.platform === "linux"
        ? input.platform
        : "other";
    this.fetcher = input.fetcher ?? fetch;
  }

  setEnabled(enabled: boolean, options?: { restorePending?: boolean }): void {
    if (this.disposed) return;
    this.epoch += 1;
    this.enabled = false;
    this.controller?.abort();
    this.controller = undefined;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
    this.failures = 0;
    this.queue = [];
    this.serializedQueue = [];
    this.allCurrentForDay = null;
    this.dirEnsured = false;
    this.needsPersistence = false;
    this.clearTemporaryFiles();
    if (!enabled) {
      this.removeRegularFile(this.path);
      return;
    }
    if (options?.restorePending) {
      const todayStr = new Date().toISOString().slice(0, 10);
      const oldestDayStr = oldestCurrentDayString(todayStr);
      try {
        const stat = lstatSync(this.path);
        if (stat.isFile() && stat.size <= 1024 * 1024) {
          const raw: unknown = JSON.parse(readFileSync(this.path, "utf8"));
          if (Array.isArray(raw)) {
            for (const row of raw.slice(-MAX_RECORDS)) {
              try {
                const record = decodeRecord(row);
                if (
                  record.channel === this.channel &&
                  record.day <= todayStr &&
                  record.day >= oldestDayStr
                ) {
                  this.queue.push(record);
                  this.serializedQueue.push(JSON.stringify(record));
                }
              } catch {
                // Persisted data has the same strict boundary as network input.
              }
            }
          }
        }
      } catch {
        // A malformed or missing spool is replaced with a sanitized empty queue.
      }
      this.allCurrentForDay = todayStr;
      this.persistBestEffort();
    } else {
      // A new opt-in cannot resurrect a previous consent epoch, even if opt-out
      // cleanup failed. The caller must persist consent only after this succeeds.
      this.persist();
    }
    this.enabled = true;
    this.syncFlushTimer();
    if (enabled && this.started) void this.flush();
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.syncFlushTimer();
    void this.flush();
  }

  private syncFlushTimer(): void {
    const needsTimer =
      this.started &&
      this.enabled &&
      !this.disposed &&
      (this.queue.length > 0 || this.needsPersistence);
    if (!needsTimer) {
      if (this.interval) {
        clearInterval(this.interval);
        this.interval = undefined;
      }
      return;
    }
    if (this.interval) return;
    this.interval = setInterval(() => void this.flush(), 30_000);
    this.interval.unref?.();
  }

  track(input: unknown): void {
    if (this.disposed || !this.enabled) return;
    try {
      if (!isReliabilityInput(input)) return;
      // Filter before spooling so codes reserved for the retired Beta channel are never retained.
      if (!isReliabilityCodeAllowedForChannel(input.code, this.channel)) return;
      const todayStr = new Date().toISOString().slice(0, 10);
      const record: ReliabilityRecord = {
        v: 1,
        id: randomUUID(),
        day: todayStr,
        code: input.code,
        channel: this.channel,
        appVersion: this.appVersion,
        platform: this.platform,
      };
      this.pruneExpired(todayStr);
      this.queue.push(record);
      this.serializedQueue.push(JSON.stringify(record));
      if (this.queue.length > MAX_RECORDS) {
        const overflow = this.queue.length - MAX_RECORDS;
        this.queue.splice(0, overflow);
        this.serializedQueue.splice(0, overflow);
      }
      try {
        this.persist();
      } finally {
        // A report still needs a retry when the spool write fails.
        this.syncFlushTimer();
      }
      if (this.started) void this.flush();
    } catch {
      // Reporting must not change the action being observed.
    }
  }

  async flush(): Promise<void> {
    if (this.disposed || !this.enabled || this.controller || this.retry) return;
    this.pruneExpired();
    if (this.needsPersistence) this.persistBestEffort();
    const batch: ReliabilityRecord[] = [];
    const batchSerialized: string[] = [];
    // `{"events":[` (11 bytes) + `]}` (2 bytes) = 13 bytes.
    let bodyBytes = 13;
    for (let index = 0; index < this.queue.length; index += 1) {
      if (batch.length >= RELIABILITY_MAX_EVENTS_PER_POST) break;
      const serialized = this.serializedQueue[index]!;
      const nextBytes =
        bodyBytes + Buffer.byteLength(serialized, "utf8") + (batch.length > 0 ? 1 : 0);
      if (nextBytes > RELIABILITY_MAX_BODY_BYTES) break;
      batch.push(this.queue[index]!);
      batchSerialized.push(serialized);
      bodyBytes = nextBytes;
    }
    if (batch.length === 0) {
      this.syncFlushTimer();
      return;
    }
    if (hostedFetchBlocked(ENDPOINT)) {
      this.syncFlushTimer();
      return;
    }
    const epoch = this.epoch;
    const controller = new AbortController();
    this.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 8_000);
    timeout.unref?.();
    try {
      const response = await this.fetcher(ENDPOINT, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: `{"events":[${batchSerialized.join(",")}]}`,
        signal: controller.signal,
      });
      // An older Worker may return 404; no status alone acknowledges a receipt.
      if (!response.ok) {
        await discardResponseBody(response);
        throw new Error("Reliability report was not acknowledged");
      }
      const body: unknown = await readBoundedResponseJson(response, MAX_RECEIPT_RESPONSE_BYTES);
      if (
        !body ||
        typeof body !== "object" ||
        !("stored" in body) ||
        body.stored !== true ||
        !("acknowledged" in body) ||
        !Array.isArray(body.acknowledged)
      )
        throw new Error("Reliability receipt missing");
      const sent = new Set(batch.map(({ id }) => id));
      const acknowledged = new Set(
        body.acknowledged.filter((id): id is string => typeof id === "string" && sent.has(id)),
      );
      if (epoch !== this.epoch || !this.enabled || this.disposed) return;
      if (acknowledged.size === 0) throw new Error("Reliability receipt missing");
      const nextQueue: ReliabilityRecord[] = [];
      const nextSerialized: string[] = [];
      for (let index = 0; index < this.queue.length; index += 1) {
        const record = this.queue[index]!;
        if (!acknowledged.has(record.id)) {
          nextQueue.push(record);
          nextSerialized.push(this.serializedQueue[index]!);
        }
      }
      this.queue = nextQueue;
      this.serializedQueue = nextSerialized;
      this.persist();
      this.failures = 0;
      if (acknowledged.size < batch.length) this.scheduleRetry();
    } catch {
      if (epoch === this.epoch && this.enabled && !this.disposed) this.scheduleRetry();
    } finally {
      clearTimeout(timeout);
      if (this.controller === controller) this.controller = undefined;
      if (
        epoch === this.epoch &&
        this.enabled &&
        !this.disposed &&
        !this.retry &&
        this.queue.length
      )
        void this.flush();
      else this.syncFlushTimer();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.started = false;
    this.epoch += 1;
    this.controller?.abort();
    if (this.interval) clearInterval(this.interval);
    if (this.retry) clearTimeout(this.retry);
    this.interval = undefined;
    this.retry = undefined;
  }

  private scheduleRetry(): void {
    this.failures += 1;
    if (this.retry) return;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(this.failures - 1, 6));
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.flush();
    }, delay);
    this.retry.unref?.();
  }

  private pruneExpired(todayStr = new Date().toISOString().slice(0, 10)): void {
    if (this.queue.length === 0) {
      this.allCurrentForDay = todayStr;
      return;
    }
    if (this.allCurrentForDay === todayStr) return;
    const oldestDayStr = oldestCurrentDayString(todayStr);
    let anyExpired = false;
    for (let index = 0; index < this.queue.length; index += 1) {
      const day = this.queue[index]!.day;
      if (day > todayStr || day < oldestDayStr) {
        anyExpired = true;
        break;
      }
    }
    if (anyExpired) {
      const nextQueue: ReliabilityRecord[] = [];
      const nextSerialized: string[] = [];
      for (let index = 0; index < this.queue.length; index += 1) {
        const record = this.queue[index]!;
        if (record.day <= todayStr && record.day >= oldestDayStr) {
          nextQueue.push(record);
          nextSerialized.push(this.serializedQueue[index]!);
        }
      }
      this.queue = nextQueue;
      this.serializedQueue = nextSerialized;
      this.needsPersistence = true;
    }
    this.allCurrentForDay = todayStr;
  }

  private persistBestEffort(): void {
    try {
      this.persist();
    } catch {
      // Leave the write pending for a later flush if storage is unavailable.
    }
  }

  private persist(): void {
    this.needsPersistence = true;
    const dir = dirname(this.path);
    if (!this.dirEnsured) {
      mkdirSync(dir, { recursive: true });
      this.dirEnsured = true;
    }
    const payload = `[${this.serializedQueue.join(",")}]`;
    const temporary = `${this.path}.tmp-${randomUUID()}`;
    let renamed = false;
    try {
      try {
        writeFileSync(temporary, payload, { mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          mkdirSync(dir, { recursive: true });
          writeFileSync(temporary, payload, { mode: 0o600, flag: "wx" });
        } else {
          this.dirEnsured = false;
          throw error;
        }
      }
      renameSync(temporary, this.path);
      renamed = true;
      this.needsPersistence = false;
    } finally {
      if (!renamed) this.removeRegularFile(temporary);
    }
  }

  private removeRegularFile(path: string): void {
    try {
      const stat = lstatSync(path);
      if (stat.isFile() || stat.isSymbolicLink()) rmSync(path);
    } catch {
      // A missing file is already cleared; a failed removal cannot re-enable sharing.
    }
  }

  private clearTemporaryFiles(): void {
    try {
      for (const name of readdirSync(dirname(this.path))) {
        if (/^reliability\.json\.tmp-(?:\d+|[0-9a-f-]{36})$/.test(name))
          this.removeRegularFile(join(dirname(this.path), name));
      }
    } catch {
      // Missing directories and cleanup errors cannot prevent opt-out.
    }
  }
}
