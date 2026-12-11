import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import { describe, expect, it } from "vitest";

import {
  acknowledgeQooqiStorageSnapshot,
  readQooqiStorageSnapshot,
  QOOQI_STORAGE_SNAPSHOT_MAX_BYTES,
  validateQooqiStorageSnapshot,
} from "./desktopStorageMigration";

const snapshot = () => ({
  version: 1 as const,
  exportedAt: "2026-07-09T00:00:00.000Z",
  entries: {
    "qooqi:theme": "dark",
    "qooqi.openUsage.enabled": "true",
  },
});

describe("desktopStorageMigration", () => {
  it("reads a legacy snapshot and removes it after acknowledgement", async () => {
    const directory = FS.mkdtempSync(Path.join(OS.tmpdir(), "qooqi-storage-migration-"));
    const target = Path.join(directory, "snapshot.json");
    try {
      FS.writeFileSync(target, `${JSON.stringify(snapshot())}\n`);
      expect(readQooqiStorageSnapshot(target)).toEqual(snapshot());

      await acknowledgeQooqiStorageSnapshot(target);
      expect(readQooqiStorageSnapshot(target)).toBeNull();
    } finally {
      FS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects malformed, disallowed, and oversized snapshots", () => {
    expect(validateQooqiStorageSnapshot({ version: 1 })).toBeNull();
    expect(
      validateQooqiStorageSnapshot({
        ...snapshot(),
        entries: { "foreign:theme": "dark" },
      }),
    ).toBeNull();
    expect(
      validateQooqiStorageSnapshot({
        ...snapshot(),
        entries: { "qooqi:large": "x".repeat(QOOQI_STORAGE_SNAPSHOT_MAX_BYTES) },
      }),
    ).toBeNull();
  });

  it("accepts renderer snapshots containing large composer drafts", () => {
    const largeDraft = "x".repeat(2 * 1024 * 1024);

    expect(
      validateQooqiStorageSnapshot({
        ...snapshot(),
        entries: { "qooqi:composer-drafts:v1": largeDraft },
      })?.entries["qooqi:composer-drafts:v1"],
    ).toBe(largeDraft);
  });

  it("treats missing and malformed files as absent", () => {
    const directory = FS.mkdtempSync(Path.join(OS.tmpdir(), "qooqi-storage-migration-"));
    const target = Path.join(directory, "snapshot.json");
    try {
      expect(readQooqiStorageSnapshot(target)).toBeNull();
      FS.writeFileSync(target, "not json");
      expect(readQooqiStorageSnapshot(target)).toBeNull();
    } finally {
      FS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
