// FILE: sshRuntime.ts
// Purpose: Gets the host runtime archive that matches this desktop's version, checked against
//          the SHA-256 published with the same GitHub release, and caches it so each version
//          downloads once. The archive is then copied to SSH hosts, which never download it.
// Layer: Desktop-managed SSH hosts
// Exports: ensureLocalSshRuntime, readPublishedSha256, SshRuntimeProgress

import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  SSH_RUNTIME_MAX_BYTES,
  type SshRuntimeArch,
  type SshRuntimePlatform,
  sshRuntimeAssetName,
  sshRuntimeReleaseUrl,
} from "@qooqi/shared/sshRuntime";
import {
  discardResponseBody,
  readResponseTextWithinLimit,
  ResponseBodyTooLargeError,
} from "../httpResponseBounds";

const SSH_RUNTIME_SHA256_MAX_BYTES = 64 * 1024;
const OPEN_READ_NOFOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WHITESPACE_RE = /\s+/;

const inflight = new Map<string, SharedDownload>();

/** `sha256sum` format: the first token is the hex digest. */
export function readPublishedSha256(text: string): string | undefined {
  const digest = text.trim().split(WHITESPACE_RE)[0]?.toLowerCase();
  return digest && SHA256_HEX_RE.test(digest) ? digest : undefined;
}

async function fileSha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

async function fetchOk(url: string, signal: AbortSignal): Promise<Response> {
  const response = await fetch(url, { signal, redirect: "follow" }).catch(() => {
    signal.throwIfAborted();
    throw new Error("Could not download the Qooqi runtime for the SSH host. Check your network.");
  });
  if (response.status === 404) {
    await discardResponseBody(response);
    throw new Error("This Qooqi version has no published runtime for SSH hosts yet.");
  }
  if (!response.ok) {
    await discardResponseBody(response);
    throw new Error(`Downloading the Qooqi runtime failed (HTTP ${response.status}).`);
  }
  return response;
}

export type SshRuntimeProgress = (doneBytes: number, totalBytes: number | undefined) => void;

/** A cached archive is trusted only while it still hashes to the digest recorded when it was verified. */
async function verifiedCache(file: string): Promise<boolean> {
  try {
    const shaPath = `${file}.sha256`;
    const linkInfo = await lstat(shaPath);
    if (!linkInfo.isFile() || linkInfo.size > SSH_RUNTIME_SHA256_MAX_BYTES) return false;
    const handle = await open(shaPath, OPEN_READ_NOFOLLOW);
    let shaText: string;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > SSH_RUNTIME_SHA256_MAX_BYTES) return false;
      shaText = await handle.readFile("utf8");
    } finally {
      await handle.close().catch(() => undefined);
    }
    const recorded = readPublishedSha256(shaText);
    return recorded !== undefined && (await fileSha256(file)) === recorded;
  } catch {
    return false;
  }
}

async function download(
  file: string,
  version: string,
  asset: string,
  signal: AbortSignal,
  progress: Set<SshRuntimeProgress>,
): Promise<string> {
  const url = sshRuntimeReleaseUrl(version, asset);
  const checksumResponse = await fetchOk(`${url}.sha256`, signal);
  let checksumText: string;
  try {
    checksumText = await readResponseTextWithinLimit(
      checksumResponse,
      SSH_RUNTIME_SHA256_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof ResponseBodyTooLargeError) {
      throw new Error("The published runtime checksum is malformed.", { cause: error });
    }
    throw error;
  }
  const expected = readPublishedSha256(checksumText);
  if (!expected) throw new Error("The published runtime checksum is malformed.");
  const response = await fetchOk(url, signal);
  if (!response.body) throw new Error("The runtime download returned no data.");
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > SSH_RUNTIME_MAX_BYTES) {
    await discardResponseBody(response);
    throw new Error("The runtime download is larger than expected.");
  }
  const total = Number.isSafeInteger(length) && length > 0 ? length : undefined;
  const uniqueSuffix = `${process.pid}.${randomUUID()}`;
  const partial = `${file}.${uniqueSuffix}.partial`;
  const shaTmp = `${file}.${uniqueSuffix}.sha256.tmp`;
  const hash = createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength;
      if (bytes > SSH_RUNTIME_MAX_BYTES) {
        callback(new Error("The runtime download is larger than expected."));
        return;
      }
      hash.update(chunk);
      for (const report of progress) report(bytes, total);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      meter,
      createWriteStream(partial, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    if (hash.digest("hex") !== expected)
      throw new Error("The downloaded runtime failed its SHA-256 check.");
    await rename(partial, file);
    await writeFile(shaTmp, `${expected}\n`, { flag: "wx", mode: 0o600 });
    await rename(shaTmp, `${file}.sha256`);
    return file;
  } finally {
    await rm(partial, { force: true }).catch(() => undefined);
    await rm(shaTmp, { force: true }).catch(() => undefined);
  }
}

interface SharedDownload {
  readonly task: Promise<string>;
  readonly controller: AbortController;
  readonly progress: Set<SshRuntimeProgress>;
  waiters: number;
}

/**
 * Path to a verified runtime archive for this desktop version and the host's architecture.
 * A verified cache is used without the network. Concurrent callers share one download that
 * stops only when every caller has gone. `QOOQI_SSH_RUNTIME_DIR` points at a folder of
 * locally built archives for development builds, which have no published release.
 */
export async function ensureLocalSshRuntime(options: {
  readonly stateDir: string;
  readonly version: string;
  readonly arch: SshRuntimeArch;
  readonly platform: SshRuntimePlatform;
  readonly signal: AbortSignal;
  readonly onProgress?: SshRuntimeProgress;
}): Promise<string> {
  const asset = sshRuntimeAssetName(options.version, options.arch, options.platform);
  const localDir = process.env.QOOQI_SSH_RUNTIME_DIR?.trim();
  if (localDir) {
    const file = join(localDir, asset);
    if (!(await verifiedCache(file)))
      throw new Error(`The local SSH runtime ${asset} is missing or fails its SHA-256 check.`);
    return file;
  }
  const directory = join(options.stateDir, "ssh-runtime", options.version);
  const file = join(directory, asset);
  if (await verifiedCache(file)) return file;
  options.signal.throwIfAborted();
  let shared = inflight.get(file);
  if (!shared) {
    const controller = new AbortController();
    const progress = new Set<SshRuntimeProgress>();
    const task = mkdir(directory, { recursive: true, mode: 0o700 })
      .then(() => download(file, options.version, asset, controller.signal, progress))
      .finally(() => inflight.delete(file));
    // Prevent unhandled rejection when all callers abort before the shared task settles.
    void task.catch(() => {});
    shared = { task, controller, progress, waiters: 0 };
    inflight.set(file, shared);
  }
  const current = shared;
  current.waiters += 1;
  if (options.onProgress) current.progress.add(options.onProgress);
  const { promise: cancelled, reject } = Promise.withResolvers<never>();
  const leave = () => reject(options.signal.reason ?? new Error("Runtime download cancelled."));
  options.signal.addEventListener("abort", leave, { once: true });
  try {
    return await Promise.race([current.task, cancelled]);
  } finally {
    options.signal.removeEventListener("abort", leave);
    if (options.onProgress) current.progress.delete(options.onProgress);
    current.waiters -= 1;
    if (current.waiters === 0 && options.signal.aborted) current.controller.abort();
  }
}
