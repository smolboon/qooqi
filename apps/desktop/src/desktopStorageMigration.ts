// FILE: desktopStorageMigration.ts
// Purpose: Reads and acknowledges a validated browser-storage handoff from older desktop builds.
// Layer: Desktop main-process utility

import * as FS from "node:fs";
import * as Path from "node:path";

import type { QooqiStorageSnapshot } from "@qooqi/contracts";

export const QOOQI_STORAGE_SNAPSHOT_FILE_NAME = "qooqi-storage-origin-v1.json";
export const QOOQI_STORAGE_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;
export const QOOQI_STORAGE_SNAPSHOT_MAX_ENTRIES = 2_048;
export const QOOQI_STORAGE_SNAPSHOT_MAX_KEY_LENGTH = 512;
export const QOOQI_STORAGE_SNAPSHOT_MAX_VALUE_LENGTH = 16 * 1024 * 1024;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isQooqiStorageKey(key: string): boolean {
  return key.startsWith("qooqi:") || key.startsWith("qooqi.");
}

export function validateQooqiStorageSnapshot(value: unknown): QooqiStorageSnapshot | null {
  if (!isPlainRecord(value) || value.version !== 1 || !isPlainRecord(value.entries)) {
    return null;
  }
  if (typeof value.exportedAt !== "string" || !Number.isFinite(Date.parse(value.exportedAt))) {
    return null;
  }

  const entries = Object.entries(value.entries);
  if (entries.length > QOOQI_STORAGE_SNAPSHOT_MAX_ENTRIES) {
    return null;
  }
  for (const [key, entryValue] of entries) {
    if (
      !isQooqiStorageKey(key) ||
      key.length === 0 ||
      key.length > QOOQI_STORAGE_SNAPSHOT_MAX_KEY_LENGTH ||
      typeof entryValue !== "string" ||
      entryValue.length > QOOQI_STORAGE_SNAPSHOT_MAX_VALUE_LENGTH
    ) {
      return null;
    }
  }

  const snapshot = value as unknown as QooqiStorageSnapshot;
  try {
    if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > QOOQI_STORAGE_SNAPSHOT_MAX_BYTES) {
      return null;
    }
  } catch {
    return null;
  }
  return snapshot;
}

export function resolveQooqiStorageSnapshotPath(userDataPath: string): string {
  return Path.join(userDataPath, QOOQI_STORAGE_SNAPSHOT_FILE_NAME);
}

export function readQooqiStorageSnapshot(snapshotPath: string): QooqiStorageSnapshot | null {
  try {
    const stats = FS.statSync(snapshotPath);
    if (!stats.isFile() || stats.size > QOOQI_STORAGE_SNAPSHOT_MAX_BYTES) {
      return null;
    }
    return validateQooqiStorageSnapshot(JSON.parse(FS.readFileSync(snapshotPath, "utf8")));
  } catch {
    return null;
  }
}

export async function acknowledgeQooqiStorageSnapshot(snapshotPath: string): Promise<void> {
  await FS.promises.rm(snapshotPath, { force: true }).catch(() => undefined);
}
