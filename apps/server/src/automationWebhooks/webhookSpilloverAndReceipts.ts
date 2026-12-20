// FILE: webhookSpilloverAndReceipts.ts
// Purpose: Isolated host-side storage under `<qooqiHome>/userdata/automation-webhooks/` (`0700`
//   dirs, `0600` files via `atomicWrite.ts`, `O_NOFOLLOW`) for 7-day idempotent delivery
//   deduplication receipts (auto-pruning >7d expired entries) and >60 KiB payload spillover.
// Layer: Server automation webhooks storage (zero main DB migrations, zero sync fs)

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import {
  AUTOMATION_WEBHOOK_DEDUP_RETENTION_MS,
  AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  AUTOMATION_WEBHOOK_PREVIEW_MAX_BYTES,
  AUTOMATION_WEBHOOK_SPILLOVER_THRESHOLD_BYTES,
  WebhookDeliveryReceipt,
  type AutomationWebhookId,
  type WebhookDeliveryId,
  type WebhookReceiptId,
} from "@qooqi/contracts";
import { Effect, Schema } from "effect";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  supportsPosixPermissions,
} from "../privatePathPermissions.ts";
import { redactWebhookJsonValue, truncateUtf8Safely } from "./webhookSanitization.ts";

export const AUTOMATION_WEBHOOKS_DIR_NAME = "automation-webhooks" as const;
export const AUTOMATION_WEBHOOKS_PAYLOADS_DIR_NAME = "payloads" as const;
export const AUTOMATION_WEBHOOKS_RECEIPTS_FILE = "receipts.json" as const;

const SAFE_RECEIPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_ACTIVE_RECEIPTS = 50_000;
const MAX_WEBHOOK_STORAGE_FILE_BYTES = 64 * 1024 * 1024;

export type WebhookStorageErrorCode =
  | "INVALID_RECEIPT_ID"
  | "PATH_CONTAINMENT_VIOLATION"
  | "PAYLOAD_TOO_LARGE"
  | "STORAGE_IO_ERROR";

export class WebhookStorageError extends Error {
  readonly code: WebhookStorageErrorCode;

  constructor(code: WebhookStorageErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "WebhookStorageError";
    this.code = code;
  }
}

export function resolveAutomationWebhooksRootDir(qooqiHome: string): string {
  return path.resolve(qooqiHome, "userdata", AUTOMATION_WEBHOOKS_DIR_NAME);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

async function assertPathNotSymlink(targetPath: string, label: string): Promise<void> {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      throw new WebhookStorageError(
        "PATH_CONTAINMENT_VIOLATION",
        `Refusing to follow symbolic link for ${label}.`,
      );
    }
  } catch (error) {
    if (error instanceof WebhookStorageError) throw error;
    if (isEnoent(error)) return;
    throw new WebhookStorageError(
      "STORAGE_IO_ERROR",
      `Failed to inspect ${label}: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/**
 * Ensures a private webhook directory exists with `0700` permissions (never following a
 * symlinked target) and returns its canonical realpath.
 */
export async function ensurePrivateWebhookDirectory(directoryPath: string): Promise<string> {
  const resolved = path.resolve(directoryPath);
  await assertPathNotSymlink(resolved, "webhook directory");
  await fs.mkdir(resolved, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });

  const posix = supportsPosixPermissions();
  const flags = posix
    ? fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
    : fsConstants.O_RDONLY;

  const handle = await fs.open(resolved, flags).catch((cause: unknown) => {
    throw new WebhookStorageError(
      "PATH_CONTAINMENT_VIOLATION",
      `Unable to securely open webhook directory without following symlinks: ${resolved}`,
      cause,
    );
  });

  try {
    const stat = await handle.stat();
    if (!stat.isDirectory()) {
      throw new WebhookStorageError(
        "PATH_CONTAINMENT_VIOLATION",
        `Webhook storage path is not a directory: ${resolved}`,
      );
    }
    if (posix) {
      await handle.chmod(PRIVATE_DIRECTORY_MODE);
    }
  } finally {
    await handle.close();
  }

  return fs.realpath(resolved);
}

export type PrivateWebhookFileReadResult =
  | { readonly kind: "missing" }
  | { readonly kind: "unchanged"; readonly fingerprint: string }
  | { readonly kind: "loaded"; readonly content: string; readonly fingerprint: string };

function formatFileStatFingerprint(stat: {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * Opens an existing private regular file with `O_NOFOLLOW`, validates regular-file and size
 * bounds, and skips reading file bytes when `cachedFingerprint` matches the current stat identity.
 */
export async function readPrivateWebhookFileUtf8WithStat(
  filePath: string,
  cachedFingerprint?: string | null,
): Promise<PrivateWebhookFileReadResult> {
  const posix = supportsPosixPermissions();
  const flags = posix ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW : fsConstants.O_RDONLY;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, flags);
  } catch (error) {
    if (isEnoent(error)) return { kind: "missing" };
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === "ELOOP"
    ) {
      throw new WebhookStorageError(
        "PATH_CONTAINMENT_VIOLATION",
        `Refusing to follow symbolic link when reading ${filePath}.`,
        error,
      );
    }
    throw new WebhookStorageError(
      "STORAGE_IO_ERROR",
      `Failed to open private webhook file: ${filePath}`,
      error,
    );
  }

  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      throw new WebhookStorageError(
        "PATH_CONTAINMENT_VIOLATION",
        `Webhook storage target is not a regular file: ${filePath}`,
      );
    }
    if (stat.size > BigInt(MAX_WEBHOOK_STORAGE_FILE_BYTES)) {
      throw new WebhookStorageError(
        "PAYLOAD_TOO_LARGE",
        `Webhook storage file exceeds hard limit of ${MAX_WEBHOOK_STORAGE_FILE_BYTES} bytes: ${filePath}`,
      );
    }
    const fingerprint = formatFileStatFingerprint(stat);
    if (cachedFingerprint != null && fingerprint === cachedFingerprint) {
      return { kind: "unchanged", fingerprint };
    }
    const content = await handle.readFile({ encoding: "utf8" });
    return { kind: "loaded", content, fingerprint };
  } finally {
    await handle.close();
  }
}

export async function statPrivateWebhookFileFingerprint(filePath: string): Promise<string | null> {
  const posix = supportsPosixPermissions();
  const flags = posix ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW : fsConstants.O_RDONLY;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, flags);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    return stat.isFile() ? formatFileStatFingerprint(stat) : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * Reads an existing private regular file without following symlinks (`O_NOFOLLOW`).
 * Returns `null` when the file does not exist.
 */
export async function readPrivateWebhookFileUtf8(filePath: string): Promise<string | null> {
  const result = await readPrivateWebhookFileUtf8WithStat(filePath);
  return result.kind === "loaded" ? result.content : null;
}

/**
 * Writes a private regular file atomically (`0600`, `O_NOFOLLOW`) via `atomicWrite.ts`
 * after refusing any pre-existing symlink at the final path.
 */
export async function writePrivateWebhookFileAtomically(
  filePath: string,
  contents: string | Uint8Array,
): Promise<void> {
  await assertPathNotSymlink(filePath, "webhook storage file");
  await Effect.runPromise(
    writeFileStringAtomically({
      filePath,
      contents,
      mode: PRIVATE_FILE_MODE,
      beforeCommit: async () => {
        await assertPathNotSymlink(filePath, "webhook storage file");
      },
    }),
  ).catch((cause: unknown) => {
    if (cause instanceof WebhookStorageError) throw cause;
    throw new WebhookStorageError(
      "STORAGE_IO_ERROR",
      `Atomic write failed for webhook storage file: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      cause,
    );
  });
}

export interface SpillWebhookPayloadInput {
  readonly rootDir: string;
  readonly receiptId: WebhookReceiptId;
  readonly rawBody: Uint8Array;
  readonly maxBodyBytes?: number | undefined;
}

/**
 * Persists a verified raw webhook payload (`<= 1 MiB`) into
 * `<rootDir>/payloads/<receiptId>.json` with `0700` directory, `0600` file mode,
 * `O_NOFOLLOW`, and strict realpath containment.
 */
export async function spillWebhookPayloadToDisk(input: SpillWebhookPayloadInput): Promise<string> {
  const maxBodyBytes = Math.min(
    input.maxBodyBytes ?? AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
    AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  );
  if (input.rawBody.byteLength > maxBodyBytes) {
    throw new WebhookStorageError(
      "PAYLOAD_TOO_LARGE",
      `Webhook payload size (${input.rawBody.byteLength} bytes) exceeds hard limit of ${maxBodyBytes} bytes.`,
    );
  }
  if (!SAFE_RECEIPT_ID_PATTERN.test(input.receiptId)) {
    throw new WebhookStorageError(
      "INVALID_RECEIPT_ID",
      `Invalid webhook receiptId "${input.receiptId}".`,
    );
  }

  const realRootDir = await ensurePrivateWebhookDirectory(input.rootDir);
  const realPayloadsDir = await ensurePrivateWebhookDirectory(
    path.join(realRootDir, AUTOMATION_WEBHOOKS_PAYLOADS_DIR_NAME),
  );

  const fileName = `${input.receiptId}.json`;
  const targetPath = path.resolve(realPayloadsDir, fileName);
  const relative = path.relative(realPayloadsDir, targetPath);
  if (
    relative !== fileName ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    path.dirname(targetPath) !== realPayloadsDir
  ) {
    throw new WebhookStorageError(
      "PATH_CONTAINMENT_VIOLATION",
      `Spillover payload path escaped containment directory for receiptId "${input.receiptId}".`,
    );
  }

  await writePrivateWebhookFileAtomically(targetPath, input.rawBody);
  return targetPath;
}

export interface PrepareWebhookPayloadInput {
  readonly rootDir: string;
  readonly receiptId: WebhookReceiptId;
  readonly rawBody: Uint8Array;
  readonly parsedPayload: unknown;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly spilloverThresholdBytes?: number | undefined;
  readonly previewMaxBytes?: number | undefined;
  readonly maxBodyBytes?: number | undefined;
}

export interface PreparedWebhookPayload {
  readonly payloadBytes: number;
  readonly spilledOver: boolean;
  readonly spilloverPath: string | null;
  readonly inlineContent: string;
  readonly previewTruncated: boolean;
  readonly redactedPayload: unknown;
}

/**
 * Applies `<= 1 MiB` enforcement, `> 60 KiB` isolated `0600` spillover, secret redaction,
 * and safe bounded UTF-8 preview generation for inline automation prompt injection.
 */
export async function prepareWebhookPayloadForPrompt(
  input: PrepareWebhookPayloadInput,
): Promise<PreparedWebhookPayload> {
  const maxBodyBytes = Math.min(
    input.maxBodyBytes ?? AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
    AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  );
  const spilloverThresholdBytes = Math.min(
    input.spilloverThresholdBytes ?? AUTOMATION_WEBHOOK_SPILLOVER_THRESHOLD_BYTES,
    maxBodyBytes,
  );
  const previewMaxBytes = input.previewMaxBytes ?? AUTOMATION_WEBHOOK_PREVIEW_MAX_BYTES;
  const payloadBytes = input.rawBody.byteLength;

  if (payloadBytes > maxBodyBytes) {
    throw new WebhookStorageError(
      "PAYLOAD_TOO_LARGE",
      `Webhook payload size (${payloadBytes} bytes) exceeds hard limit of ${maxBodyBytes} bytes.`,
    );
  }

  const redactedPayload = redactWebhookJsonValue(input.parsedPayload, input.extraSecrets);
  const serializedRedacted = JSON.stringify(redactedPayload, null, 2) ?? "null";

  if (payloadBytes > spilloverThresholdBytes) {
    const spilloverPath = await spillWebhookPayloadToDisk({
      rootDir: input.rootDir,
      receiptId: input.receiptId,
      rawBody: input.rawBody,
      maxBodyBytes,
    });
    const preview = truncateUtf8Safely(serializedRedacted, previewMaxBytes);
    const inlineContent = preview.truncated
      ? `${preview.text}\n[... truncated preview; see spillover file ...]`
      : preview.text;
    return {
      payloadBytes,
      spilledOver: true,
      spilloverPath,
      inlineContent,
      previewTruncated: preview.truncated,
      redactedPayload,
    };
  }

  return {
    payloadBytes,
    spilledOver: false,
    spilloverPath: null,
    inlineContent: serializedRedacted,
    previewTruncated: false,
    redactedPayload,
  };
}

async function removeContainedSpilloverFiles(
  rootDir: string,
  spilloverPaths: readonly string[],
): Promise<void> {
  if (spilloverPaths.length === 0) return;
  let realPayloadsDir: string;
  try {
    const realRootDir = await fs.realpath(path.resolve(rootDir));
    realPayloadsDir = await fs.realpath(
      path.join(realRootDir, AUTOMATION_WEBHOOKS_PAYLOADS_DIR_NAME),
    );
  } catch {
    return;
  }

  for (const spilloverPath of spilloverPaths) {
    try {
      const resolvedTarget = path.resolve(spilloverPath);
      if (path.dirname(resolvedTarget) !== realPayloadsDir) {
        continue;
      }
      const stat = await fs.lstat(resolvedTarget);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      await fs.rm(resolvedTarget, { force: true });
    } catch {
      // Best-effort cleanup of expired or rolled-back spillover artifacts.
    }
  }
}

/** Removes a spilled payload file if and only if it is safely contained under `<rootDir>/payloads`. */
export async function removeContainedSpilloverFile(
  rootDir: string,
  spilloverPath: string,
): Promise<void> {
  await removeContainedSpilloverFiles(rootDir, [spilloverPath]);
}

const PersistedReceiptsFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  receipts: Schema.Array(WebhookDeliveryReceipt),
});

interface CachedReceiptEntry {
  readonly receipt: WebhookDeliveryReceipt;
  readonly expiresAtMs: number;
}

function dedupKey(webhookId: AutomationWebhookId, deliveryId: WebhookDeliveryId): string {
  return `${webhookId}\u0000${deliveryId}`;
}

function resolveReceiptExpiresAtMs(receipt: WebhookDeliveryReceipt): number {
  const expiresAtMs = Date.parse(receipt.expiresAt);
  if (Number.isFinite(expiresAtMs)) {
    return expiresAtMs;
  }
  const receivedAtMs = Date.parse(receipt.receivedAt);
  if (Number.isFinite(receivedAtMs)) {
    return receivedAtMs + AUTOMATION_WEBHOOK_DEDUP_RETENTION_MS;
  }
  return Number.NEGATIVE_INFINITY;
}

/**
 * Atomic, isolated 7-day delivery deduplication store persisted at
 * `<rootDir>/receipts.json` (`0600` via `atomicWrite.ts`, `0700` dir).
 * Never touches Qooqi's main `state.sqlite` database.
 */
export class WebhookReceiptStore {
  private readonly rootDir: string;
  private readonly retentionMs: number;
  private readonly maxActiveReceipts: number;
  private lockTail: Promise<void> = Promise.resolve();
  private cachedEntries: Map<string, CachedReceiptEntry> | null = null;
  private cachedFingerprint: string | null = null;
  private minExpiresAtMs = Number.POSITIVE_INFINITY;

  constructor(options: {
    readonly rootDir: string;
    readonly retentionMs?: number | undefined;
    readonly maxActiveReceipts?: number | undefined;
  }) {
    this.rootDir = path.resolve(options.rootDir);
    this.retentionMs = options.retentionMs ?? AUTOMATION_WEBHOOK_DEDUP_RETENTION_MS;
    const requestedMax = options.maxActiveReceipts;
    this.maxActiveReceipts =
      requestedMax !== undefined && Number.isFinite(requestedMax)
        ? Math.max(1, Math.min(Math.floor(requestedMax), MAX_ACTIVE_RECEIPTS))
        : MAX_ACTIVE_RECEIPTS;
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async receiptsFilePath(): Promise<string> {
    const realRootDir = await ensurePrivateWebhookDirectory(this.rootDir);
    return path.join(realRootDir, AUTOMATION_WEBHOOKS_RECEIPTS_FILE);
  }

  private recomputeMinExpiresAtMs(map: ReadonlyMap<string, CachedReceiptEntry>): void {
    let min = Number.POSITIVE_INFINITY;
    for (const entry of map.values()) {
      if (entry.expiresAtMs < min) {
        min = entry.expiresAtMs;
      }
    }
    this.minExpiresAtMs = min;
  }

  private invalidateCache(): void {
    this.cachedEntries = null;
    this.cachedFingerprint = null;
    this.minExpiresAtMs = Number.POSITIVE_INFINITY;
  }

  private async loadReceiptMap(): Promise<{
    readonly filePath: string;
    readonly map: Map<string, CachedReceiptEntry>;
  }> {
    const filePath = await this.receiptsFilePath();
    const cached = this.cachedEntries;
    const readResult = await readPrivateWebhookFileUtf8WithStat(
      filePath,
      cached !== null ? this.cachedFingerprint : null,
    );
    if (readResult.kind === "unchanged" && cached !== null) {
      return { filePath, map: cached };
    }
    if (readResult.kind !== "loaded" || readResult.content.trim().length === 0) {
      const empty = new Map<string, CachedReceiptEntry>();
      this.cachedEntries = empty;
      this.cachedFingerprint = readResult.kind === "loaded" ? readResult.fingerprint : null;
      this.minExpiresAtMs = Number.POSITIVE_INFINITY;
      return { filePath, map: empty };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readResult.content);
    } catch (cause) {
      this.invalidateCache();
      throw new WebhookStorageError(
        "STORAGE_IO_ERROR",
        `Corrupted webhook receipts store at ${filePath}.`,
        cause,
      );
    }

    const decoded = Schema.decodeUnknownSync(PersistedReceiptsFileSchema)(parsed);
    const map = new Map<string, CachedReceiptEntry>();
    let min = Number.POSITIVE_INFINITY;
    for (const receipt of decoded.receipts) {
      const expiresAtMs = resolveReceiptExpiresAtMs(receipt);
      if (expiresAtMs < min) {
        min = expiresAtMs;
      }
      map.set(dedupKey(receipt.webhookId, receipt.deliveryId), { receipt, expiresAtMs });
    }
    this.cachedEntries = map;
    this.cachedFingerprint = readResult.fingerprint;
    this.minExpiresAtMs = min;
    return { filePath, map };
  }

  private async saveReceiptMap(
    filePath: string,
    map: Map<string, CachedReceiptEntry>,
  ): Promise<void> {
    const evictedSpillovers: string[] = [];
    if (map.size > this.maxActiveReceipts) {
      let overflow = map.size - this.maxActiveReceipts;
      for (const [key, entry] of map.entries()) {
        if (overflow <= 0) break;
        map.delete(key);
        overflow -= 1;
        if (entry.receipt.spilledOver && entry.receipt.spilloverPath !== null) {
          evictedSpillovers.push(entry.receipt.spilloverPath);
        }
      }
      this.recomputeMinExpiresAtMs(map);
    }

    const receipts: WebhookDeliveryReceipt[] = [];
    for (const entry of map.values()) {
      receipts.push(entry.receipt);
    }
    const serialized = JSON.stringify({ version: 1 as const, receipts }, null, 2);
    try {
      await writePrivateWebhookFileAtomically(filePath, serialized);
    } catch (error) {
      this.invalidateCache();
      throw error;
    }

    this.cachedEntries = map;
    this.cachedFingerprint = await statPrivateWebhookFileFingerprint(filePath);
    if (evictedSpillovers.length > 0) {
      await removeContainedSpilloverFiles(this.rootDir, evictedSpillovers);
    }
  }

  private async pruneMap(map: Map<string, CachedReceiptEntry>, nowMs: number): Promise<number> {
    if (map.size === 0 || nowMs <= this.minExpiresAtMs) {
      return 0;
    }

    let prunedCount = 0;
    let nextMin = Number.POSITIVE_INFINITY;
    const expiredSpillovers: string[] = [];

    for (const [key, entry] of map.entries()) {
      if (nowMs > entry.expiresAtMs) {
        map.delete(key);
        prunedCount += 1;
        if (entry.receipt.spilledOver && entry.receipt.spilloverPath !== null) {
          expiredSpillovers.push(entry.receipt.spilloverPath);
        }
      } else if (entry.expiresAtMs < nextMin) {
        nextMin = entry.expiresAtMs;
      }
    }
    this.minExpiresAtMs = nextMin;

    if (expiredSpillovers.length > 0) {
      await removeContainedSpilloverFiles(this.rootDir, expiredSpillovers);
    }
    return prunedCount;
  }

  /**
   * Computes canonical ISO `receivedAt` and `expiresAt` (+7 days) timestamps for a new receipt.
   */
  computeReceiptTimestamps(nowMs: number = Date.now()): {
    readonly receivedAt: string;
    readonly expiresAt: string;
  } {
    return {
      receivedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.retentionMs).toISOString(),
    };
  }

  /**
   * Checks whether `(webhookId, deliveryId)` already has an active (<= 7d) receipt.
   * Automatically prunes any expired receipts encountered.
   */
  async findActiveReceipt(
    webhookId: AutomationWebhookId,
    deliveryId: WebhookDeliveryId,
    nowMs: number = Date.now(),
  ): Promise<WebhookDeliveryReceipt | null> {
    return this.withLock(async () => {
      const { filePath, map } = await this.loadReceiptMap();
      const pruned = await this.pruneMap(map, nowMs);
      if (pruned > 0) {
        await this.saveReceiptMap(filePath, map);
      }
      return map.get(dedupKey(webhookId, deliveryId))?.receipt ?? null;
    });
  }

  /**
   * Atomically records a delivery receipt if `(webhookId, deliveryId)` is not already active.
   * Auto-prunes expired (>7d) receipts before insertion.
   */
  async recordReceipt(
    receipt: WebhookDeliveryReceipt,
    nowMs: number = Date.now(),
  ): Promise<{ readonly inserted: boolean; readonly receipt: WebhookDeliveryReceipt }> {
    return this.withLock(async () => {
      const { filePath, map } = await this.loadReceiptMap();
      const pruned = await this.pruneMap(map, nowMs);
      const key = dedupKey(receipt.webhookId, receipt.deliveryId);
      const existing = map.get(key);
      if (existing) {
        if (pruned > 0) {
          await this.saveReceiptMap(filePath, map);
        }
        return { inserted: false, receipt: existing.receipt };
      }

      const expiresAtMs = resolveReceiptExpiresAtMs(receipt);
      if (expiresAtMs < this.minExpiresAtMs) {
        this.minExpiresAtMs = expiresAtMs;
      }
      map.set(key, { receipt, expiresAtMs });
      await this.saveReceiptMap(filePath, map);
      return { inserted: true, receipt };
    });
  }

  /** Prunes all receipts older than the 7-day retention window and deletes their spillover files. */
  async pruneExpired(nowMs: number = Date.now()): Promise<number> {
    return this.withLock(async () => {
      const { filePath, map } = await this.loadReceiptMap();
      const pruned = await this.pruneMap(map, nowMs);
      if (pruned > 0) {
        await this.saveReceiptMap(filePath, map);
      }
      return pruned;
    });
  }

  /** Lists all active (non-expired) receipts, optionally scoped to a single `webhookId`. */
  async listReceipts(
    webhookId?: AutomationWebhookId,
    nowMs: number = Date.now(),
  ): Promise<readonly WebhookDeliveryReceipt[]> {
    return this.withLock(async () => {
      const { filePath, map } = await this.loadReceiptMap();
      const pruned = await this.pruneMap(map, nowMs);
      if (pruned > 0) {
        await this.saveReceiptMap(filePath, map);
      }
      const result: WebhookDeliveryReceipt[] = [];
      for (const entry of map.values()) {
        if (!webhookId || entry.receipt.webhookId === webhookId) {
          result.push(entry.receipt);
        }
      }
      return result;
    });
  }
}
