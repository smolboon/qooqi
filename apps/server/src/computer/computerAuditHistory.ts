import { createHash } from "node:crypto";

import {
  COMPUTER_AUDIT_HISTORY_MAX_LIMIT,
  ComputerAuditEffect,
  type ComputerAuditHistoryEntry,
  type ComputerGetAuditHistoryInput,
  type ComputerGetAuditHistoryResult,
} from "@qooqi/contracts";
import { Schema } from "effect";
import { computerAuditTailLines, readComputerAuditFileTail } from "./computerAuditFile.ts";

/** One request never reads arbitrary paths or scans an unbounded legacy log. */
export const COMPUTER_AUDIT_HISTORY_MAX_BYTES = 2 * 1024 * 1024;
export const COMPUTER_AUDIT_HISTORY_MAX_ROWS = 10_000;
const MAX_LINE_BYTES = 64 * 1024;
const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,128}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const isAuditEffect = Schema.is(ComputerAuditEffect);

interface AuditPosition {
  readonly file: string;
  readonly offset: number;
  readonly fingerprint: string;
}

interface ParsedAuditEntry {
  readonly tsMs: number;
  readonly tool: string;
  readonly effect: ComputerAuditHistoryEntry["effect"];
  readonly threadId?: string;
  readonly turnId?: string;
  readonly gatewayRequestId?: string;
  readonly code?: string;
}

interface PendingAuditRecord {
  readonly file: string;
  readonly offset: number;
  readonly line: Buffer;
  readonly parsed: ParsedAuditEntry;
}

const TS_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const TOOL_NAME_PATTERN = /^computer_[a-z_]{1,80}$/;
const CODE_PATTERN = /^[a-z][a-z0-9_]{0,95}$/;

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function cursorFor(position: AuditPosition): string {
  return Buffer.from(JSON.stringify(position)).toString("base64url");
}

function parseCursor(cursor: string | undefined): AuditPosition | undefined {
  if (cursor === undefined) return undefined;
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new Error("Invalid Computer activity cursor. Refresh the history to continue.");
  }
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      value !== null &&
      typeof value === "object" &&
      "file" in value &&
      typeof value.file === "string" &&
      FINGERPRINT.test(value.file) &&
      "offset" in value &&
      typeof value.offset === "number" &&
      Number.isSafeInteger(value.offset) &&
      value.offset >= 0 &&
      "fingerprint" in value &&
      typeof value.fingerprint === "string" &&
      FINGERPRINT.test(value.fingerprint)
    ) {
      return { file: value.file, offset: value.offset, fingerprint: value.fingerprint };
    }
  } catch {
    // A cursor is a position only; it never supplies a filesystem path.
  }
  throw new Error("Invalid Computer activity cursor. Refresh the history to continue.");
}

function safeIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && IDENTIFIER.test(value) ? value : undefined;
}

function parseValidatedEntry(line: Buffer): ParsedAuditEntry | null {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (
      typeof record.ts !== "string" ||
      !TS_ISO_PATTERN.test(record.ts) ||
      typeof record.tool !== "string" ||
      !TOOL_NAME_PATTERN.test(record.tool) ||
      !isAuditEffect(record.effect)
    ) {
      return null;
    }
    const tsMs = Date.parse(record.ts);
    if (!Number.isFinite(tsMs)) return null;
    const threadId = safeIdentifier(record.threadId);
    const turnId = safeIdentifier(record.turnId);
    const gatewayRequestId = safeIdentifier(record.gatewayRequestId);
    const code =
      typeof record.code === "string" && CODE_PATTERN.test(record.code) ? record.code : undefined;
    return {
      tsMs,
      tool: record.tool,
      effect: record.effect,
      ...(threadId !== undefined ? { threadId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(gatewayRequestId !== undefined ? { gatewayRequestId } : {}),
      ...(code !== undefined ? { code } : {}),
    };
  } catch {
    return null;
  }
}

function materializeEntry(record: PendingAuditRecord): {
  readonly cursor: string;
  readonly entry: ComputerAuditHistoryEntry;
} {
  const position: AuditPosition = {
    file: record.file,
    offset: record.offset,
    fingerprint: digest(record.line),
  };
  const cursor = cursorFor(position);
  const { parsed } = record;
  return {
    cursor,
    entry: {
      id: digest(cursor),
      ts: new Date(parsed.tsMs).toISOString(),
      tool: parsed.tool,
      effect: parsed.effect,
      ...(parsed.threadId !== undefined ? { threadId: parsed.threadId } : {}),
      ...(parsed.turnId !== undefined ? { turnId: parsed.turnId } : {}),
      ...(parsed.gatewayRequestId !== undefined
        ? { gatewayRequestId: parsed.gatewayRequestId }
        : {}),
      ...(parsed.code !== undefined ? { code: parsed.code } : {}),
    },
  };
}

/**
 * Read only the configured local log and two conventional rotations. The
 * writer currently compacts in place; supporting these fixed suffixes also
 * preserves history from existing log rotation without directory enumeration.
 * File identity + byte offset preserves duplicate records during normal
 * appends/rotation. A unique fingerprint can recover a retained cursor after
 * compaction; ambiguous or expired cursors return an explicit truncated page.
 */
export async function readComputerAuditHistory(
  filePath: string | undefined,
  input: ComputerGetAuditHistoryInput,
): Promise<ComputerGetAuditHistoryResult> {
  const limit = input.limit ?? 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > COMPUTER_AUDIT_HISTORY_MAX_LIMIT) {
    throw new Error("Computer activity history supports between 1 and 100 entries per page.");
  }
  const before = parseCursor(input.before);
  if (filePath === undefined) {
    return { entries: [], nextCursor: null, truncated: false, status: "disabled" };
  }

  const records: PendingAuditRecord[] = [];
  const seenFiles = new Set<string>();
  let remainingBytes = COMPUTER_AUDIT_HISTORY_MAX_BYTES;
  let scannedRows = 0;
  let foundFile = false;
  let truncated = false;
  for (const path of [filePath, `${filePath}.1`, `${filePath}.2`]) {
    const tail = await readComputerAuditFileTail(
      path,
      scannedRows < COMPUTER_AUDIT_HISTORY_MAX_ROWS ? remainingBytes : 0,
    );
    if (tail === null) continue;
    remainingBytes -= tail.requestedBytes;
    foundFile = true;
    const fileId = digest(`${tail.device}:${tail.inode}`);
    if (seenFiles.has(fileId)) continue;
    seenFiles.add(fileId);
    truncated ||=
      tail.start > 0 ||
      tail.contents.length !== tail.requestedBytes ||
      (tail.contents.length > 0 && tail.contents.at(-1) !== 10);
    for (const { line: terminatedLine, offset } of computerAuditTailLines(tail)) {
      if (scannedRows >= COMPUTER_AUDIT_HISTORY_MAX_ROWS) {
        truncated = true;
        break;
      }
      scannedRows += 1;
      const line = terminatedLine.subarray(0, -1);
      if (line.length === 0) continue;
      if (line.length > MAX_LINE_BYTES) {
        truncated = true;
        continue;
      }
      const parsed = parseValidatedEntry(line);
      if (parsed) records.push({ file: fileId, offset, line, parsed });
      else truncated = true;
    }
  }

  const status = foundFile ? "available" : "missing";
  let first = 0;
  if (before) {
    // Check exact (file, offset) before hashing lines so normal pagination
    // hashes only the matching cursor row instead of the entire retained log.
    let index = -1;
    for (let i = 0; i < records.length; i += 1) {
      const candidate = records[i]!;
      if (
        candidate.file === before.file &&
        candidate.offset === before.offset &&
        digest(candidate.line) === before.fingerprint
      ) {
        index = i;
        break;
      }
    }
    if (index < 0) {
      let matchIndex = -1;
      let matchCount = 0;
      for (let i = 0; i < records.length; i += 1) {
        if (digest(records[i]!.line) === before.fingerprint) {
          matchIndex = i;
          matchCount += 1;
          if (matchCount > 1) break;
        }
      }
      if (matchCount === 1) index = matchIndex;
    }
    if (index < 0) return { entries: [], nextCursor: null, truncated: true, status };
    first = index + 1;
  }
  const end = Math.min(records.length, first + limit);
  const entries: ComputerAuditHistoryEntry[] = [];
  let lastCursor: string | null = null;
  for (let i = first; i < end; i += 1) {
    const materialized = materializeEntry(records[i]!);
    entries.push(materialized.entry);
    lastCursor = materialized.cursor;
  }
  return {
    entries,
    nextCursor: lastCursor !== null && end < records.length ? lastCursor : null,
    truncated,
    status,
  };
}
