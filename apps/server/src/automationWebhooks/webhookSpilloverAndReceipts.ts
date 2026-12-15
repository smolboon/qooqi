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

/**
 * Reads an existing private regular file without following symlinks (`O_NOFOLLOW`).
 * Returns `null` when the file does not exist.
 */
export async function readPrivateWebhookFileUtf8(filePath: string): Promise<string | null> {
  const posix = supportsPosixPermissions();
  const flags = posix ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW : fsConstants.O_RDONLY;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, flags);
  } catch (error) {
    if (isEnoent(error)) return null;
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
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new WebhookStorageError(
        "PATH_CONTAINMENT_VIOLATION",
        `Webhook storage target is not a regular file: ${filePath}`,
      );
    }
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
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

/** Removes a spilled payload file if and only if it is safely contained under `<rootDir>/payloads`. */
export async function removeContainedSpilloverFile(
  rootDir: string,
  spilloverPath: string,
): Promise<void> {
  try {
    const realRootDir = await fs.realpath(path.resolve(rootDir));
    const realPayloadsDir = await fs.realpath(
      path.join(realRootDir, AUTOMATION_WEBHOOKS_PAYLOADS_DIR_NAME),
    );
    const resolvedTarget = path.resolve(spilloverPath);
    if (path.dirname(resolvedTarget) !== realPayloadsDir) {
      return;
    }
    const stat = await fs.lstat(resolvedTarget);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return;
    }
    await fs.rm(resolvedTarget, { force: true });
  } catch {
    // Best-effort cleanup of expired or rolled-back spillover artifacts.
  }
}

const PersistedReceiptsFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  receipts: Schema.Array(WebhookDeliveryReceipt),
});

function dedupKey(webhookId: AutomationWebhookId, deliveryId: WebhookDeliveryId): string {
  return `${webhookId}\u0000${deliveryId}`;
}

function isReceiptExpired(receipt: WebhookDeliveryReceipt, nowMs: number): boolean {
  const expiresAtMs = Date.parse(receipt.expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    const receivedAtMs = Date.parse(receipt.receivedAt);
    if (!Number.isFinite(receivedAtMs)) return true;
    return nowMs - receivedAtMs > AUTOMATION_WEBHOOK_DEDUP_RETENTION_MS;
  }
  return nowMs > expiresAtMs;
}

/**
 * Atomic, isolated 7-day delivery deduplication store persisted at
 * `<rootDir>/receipts.json` (`0600` via `atomicWrite.ts`, `0700` dir).
 * Never touches Qooqi's main `state.sqlite` database.
 */
export class WebhookReceiptStore {
  private readonly rootDir: string;
  private readonly retentionMs: number;
  private lockTail: Promise<void> = Promise.resolve();

  constructor(options: { readonly rootDir: string; readonly retentionMs?: number | undefined }) {
    this.rootDir = path.resolve(options.rootDir);
    this.retentionMs = options.retentionMs ?? AUTOMATION_WEBHOOK_DEDUP_RETENTION_MS;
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

  private async loadReceiptMap(): Promise<Map<string, WebhookDeliveryReceipt>> {
    const filePath = await this.receiptsFilePath();
    const raw = await readPrivateWebhookFileUtf8(filePath);
    const map = new Map<string, WebhookDeliveryReceipt>();
    if (raw === null || raw.trim().length === 0) {
      return map;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new WebhookStorageError(
        "STORAGE_IO_ERROR",
        `Corrupted webhook receipts store at ${filePath}.`,
        cause,
      );
    }

    const decoded = Schema.decodeUnknownSync(PersistedReceiptsFileSchema)(parsed);
    for (const receipt of decoded.receipts) {
      map.set(dedupKey(receipt.webhookId, receipt.deliveryId), receipt);
    }
    return map;
  }

  private async saveReceiptMap(map: Map<string, WebhookDeliveryReceipt>): Promise<void> {
    const filePath = await this.receiptsFilePath();
    const receipts = Array.from(map.values());
    const bounded =
      receipts.length > MAX_ACTIVE_RECEIPTS
        ? receipts.slice(receipts.length - MAX_ACTIVE_RECEIPTS)
        : receipts;
    const serialized = JSON.stringify({ version: 1 as const, receipts: bounded }, null, 2);
    await writePrivateWebhookFileAtomically(filePath, serialized);
  }

  private async pruneMap(map: Map<string, WebhookDeliveryReceipt>, nowMs: number): Promise<number> {
    let prunedCount = 0;
    const expiredSpillovers: string[] = [];

    for (const [key, receipt] of map.entries()) {
      if (isReceiptExpired(receipt, nowMs)) {
        map.delete(key);
        prunedCount += 1;
        if (receipt.spilledOver && receipt.spilloverPath !== null) {
          expiredSpillovers.push(receipt.spilloverPath);
        }
      }
    }

    for (const spilloverPath of expiredSpillovers) {
      await removeContainedSpilloverFile(this.rootDir, spilloverPath);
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
      const map = await this.loadReceiptMap();
      const pruned = await this.pruneMap(map, nowMs);
      if (pruned > 0) {
        await this.saveReceiptMap(map);
      }
      return map.get(dedupKey(webhookId, deliveryId)) ?? null;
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
      const map = await this.loadReceiptMap();
      const pruned = await this.pruneMap(map, nowMs);
      const key = dedupKey(receipt.webhookId, receipt.deliveryId);
      const existing = map.get(key);
      if (existing) {
        if (pruned > 0) {
          await this.saveReceiptMap(map);
        }
        return { inserted: false, receipt: existing };
      }

      map.set(key, receipt);
      await this.saveReceiptMap(map);
      return { inserted: true, receipt };
    });
  }

  /** Prunes all receipts older than the 7-day retention window and deletes their spillover files. */
  async pruneExpired(nowMs: number = Date.now()): Promise<number> {
    return this.withLock(async () => {
      const map = await this.loadReceiptMap();
      const pruned = await this.pruneMap(map, nowMs);
      if (pruned > 0) {
        await this.saveReceiptMap(map);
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
      const map = await this.loadReceiptMap();
      const pruned = await this.pruneMap(map, nowMs);
      if (pruned > 0) {
        await this.saveReceiptMap(map);
      }
      const all = Array.from(map.values());
      return webhookId ? all.filter((entry) => entry.webhookId === webhookId) : all;
    });
  }
}
