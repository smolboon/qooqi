import * as FS from "node:fs";
import * as Net from "node:net";
import * as OS from "node:os";

import type { BrowserToolName, ProviderKind, ThreadId } from "@qooqi/contracts";

const FRAME_HEADER_BYTES = 4;
// A bounded 8 MiB PNG expands to roughly 10.7 MiB as base64 inside the
// snapshot host envelope. Leave protocol overhead while keeping the private
// transport capped well below arbitrary-memory framing.
const MAX_FRAME_BYTES = 12 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 64;
const MIN_CAPABILITY_BYTES = 32;
const MAX_CAPABILITY_BYTES = 4 * 1024;
const CONNECT_TIMEOUT_MS = 5_000;
const INFO_TIMEOUT_MS = 5_000;
const MIN_DESKTOP_TIMEOUT_MS = 100;
const IS_LITTLE_ENDIAN = OS.endianness() === "LE";

interface MonotonicDeadline {
  readonly expiresAt: number;
}

function makeDeadline(timeoutMs: number): MonotonicDeadline {
  return { expiresAt: performance.now() + Math.max(0, timeoutMs) };
}

function remainingMs(deadline: MonotonicDeadline): number {
  return Math.max(0, deadline.expiresAt - performance.now());
}

function remainingOrThrow(deadline: MonotonicDeadline, phase: string): number {
  const remaining = remainingMs(deadline);
  if (remaining <= 0) {
    throw new BrowserHostRpcError("timeout", `Browser host ${phase} timed out.`);
  }
  return remaining;
}

type RpcId = number;

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export type BrowserHostRpcFailureKind =
  | "unavailable"
  | "timeout"
  | "transport"
  | "remote"
  | "malformed";

export class BrowserHostRpcError extends Error {
  readonly kind: BrowserHostRpcFailureKind;
  readonly data?: unknown;

  constructor(kind: BrowserHostRpcFailureKind, message: string, data?: unknown) {
    super(message);
    this.name = "BrowserHostRpcError";
    this.kind = kind;
    this.data = data;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function encodeFrame(message: unknown): Buffer {
  const json = JSON.stringify(message);
  const payloadBytes = Buffer.byteLength(json, "utf8");
  if (payloadBytes > MAX_FRAME_BYTES) {
    throw new BrowserHostRpcError("malformed", "Browser host request exceeds 12 MiB.");
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payloadBytes);
  if (IS_LITTLE_ENDIAN) frame.writeUInt32LE(payloadBytes, 0);
  else frame.writeUInt32BE(payloadBytes, 0);
  frame.write(json, FRAME_HEADER_BYTES, payloadBytes, "utf8");
  return frame;
}

function readFrameLength(buffer: Buffer): number {
  return IS_LITTLE_ENDIAN ? buffer.readUInt32LE(0) : buffer.readUInt32BE(0);
}

class BrowserHostRpcConnection {
  private readonly socket: Net.Socket;
  private readonly pending = new Map<RpcId, PendingRequest>();
  private readonly chunks: Array<Buffer | undefined> = [];
  private chunkHead = 0;
  private headOffset = 0;
  private bufferedBytes = 0;
  private nextId = 1;
  private terminalError: Error | null = null;

  private constructor(socket: Net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (error) => this.fail(new BrowserHostRpcError("transport", error.message)));
    socket.on("close", () =>
      this.fail(new BrowserHostRpcError("transport", "Browser host connection closed.")),
    );
  }

  static connect(
    path: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BrowserHostRpcConnection> {
    return new Promise((resolve, reject) => {
      const socket = Net.createConnection(path);
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeListener("error", onError);
        socket.removeListener("connect", onConnect);
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(
        () => {
          cleanup();
          socket.destroy();
          reject(new BrowserHostRpcError("timeout", "Browser host connection timed out."));
        },
        Math.min(timeoutMs, CONNECT_TIMEOUT_MS),
      );
      timer.unref?.();
      const onError = (error: Error) => {
        cleanup();
        socket.destroy();
        reject(new BrowserHostRpcError("unavailable", error.message));
      };
      const onAbort = () => {
        cleanup();
        socket.destroy();
        reject(new BrowserHostRpcError("timeout", "Browser host connection was cancelled."));
      };
      const onConnect = () => {
        cleanup();
        resolve(new BrowserHostRpcConnection(socket));
      };
      socket.once("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      socket.once("connect", onConnect);
    });
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (signal?.aborted) {
      return Promise.reject(
        new BrowserHostRpcError("timeout", `Browser host ${method} was cancelled.`),
      );
    }
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      return Promise.reject(
        new BrowserHostRpcError(
          "transport",
          `Browser host request queue exceeded ${MAX_PENDING_REQUESTS} pending calls.`,
        ),
      );
    }
    const id = this.nextId++;
    let frame: Buffer;
    try {
      frame = encodeFrame({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(new BrowserHostRpcError("timeout", `Browser host ${method} timed out.`));
        this.socket.destroy();
      }, timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(new BrowserHostRpcError("timeout", `Browser host ${method} was cancelled.`));
        this.socket.destroy();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      this.socket.write(frame, (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        this.pending.delete(id);
        pending?.reject(new BrowserHostRpcError("transport", error.message));
      });
    });
  }

  close(): void {
    if (!this.terminalError && this.pending.size > 0) {
      this.fail(new BrowserHostRpcError("transport", "Browser host connection closed."));
      return;
    }
    this.terminalError ??= new BrowserHostRpcError("transport", "Browser host connection closed.");
    this.resetChunks();
    this.socket.removeAllListeners("data");
    this.socket.end();
    this.socket.unref();
  }

  private resetChunks(): void {
    this.chunks.length = 0;
    this.chunkHead = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;
  }

  private advanceChunkHead(): void {
    this.chunks[this.chunkHead] = undefined;
    this.chunkHead += 1;
    this.headOffset = 0;
    if (this.chunkHead >= this.chunks.length) {
      this.chunks.length = 0;
      this.chunkHead = 0;
    } else if (this.chunkHead >= 64 && this.chunkHead * 2 >= this.chunks.length) {
      this.chunks.copyWithin(0, this.chunkHead);
      this.chunks.length -= this.chunkHead;
      this.chunkHead = 0;
    }
  }

  private peekHeaderLength(): number {
    const head = this.chunks[this.chunkHead]!;
    const headRemaining = head.byteLength - this.headOffset;
    if (headRemaining >= FRAME_HEADER_BYTES) {
      return IS_LITTLE_ENDIAN
        ? head.readUInt32LE(this.headOffset)
        : head.readUInt32BE(this.headOffset);
    }
    const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
    let copied = 0;
    for (let i = this.chunkHead; i < this.chunks.length && copied < FRAME_HEADER_BYTES; i += 1) {
      const chunk = this.chunks[i]!;
      const start = i === this.chunkHead ? this.headOffset : 0;
      const take = Math.min(chunk.byteLength - start, FRAME_HEADER_BYTES - copied);
      chunk.copy(header, copied, start, start + take);
      copied += take;
    }
    return readFrameLength(header);
  }

  private consumeBytes(byteLength: number): Buffer {
    const head = this.chunks[this.chunkHead]!;
    const headRemaining = head.byteLength - this.headOffset;
    if (headRemaining >= byteLength) {
      const slice = head.subarray(this.headOffset, this.headOffset + byteLength);
      this.headOffset += byteLength;
      this.bufferedBytes -= byteLength;
      if (this.headOffset === head.byteLength) {
        this.advanceChunkHead();
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(byteLength);
    let copied = 0;
    while (copied < byteLength) {
      const current = this.chunks[this.chunkHead]!;
      const start = this.headOffset;
      const available = current.byteLength - start;
      const take = Math.min(available, byteLength - copied);
      current.copy(out, copied, start, start + take);
      copied += take;
      this.bufferedBytes -= take;
      if (take === available) {
        this.advanceChunkHead();
      } else {
        this.headOffset += take;
      }
    }
    return out;
  }

  private discardBytes(byteLength: number): void {
    let remaining = byteLength;
    while (remaining > 0) {
      const current = this.chunks[this.chunkHead]!;
      const available = current.byteLength - this.headOffset;
      const take = Math.min(available, remaining);
      remaining -= take;
      this.bufferedBytes -= take;
      if (take === available) {
        this.advanceChunkHead();
      } else {
        this.headOffset += take;
      }
    }
  }

  private onData(chunk: Buffer): void {
    if (this.terminalError || chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.byteLength;
    while (!this.terminalError && this.bufferedBytes >= FRAME_HEADER_BYTES) {
      const length = this.peekHeaderLength();
      if (length === 0 || length > MAX_FRAME_BYTES) {
        this.fail(
          new BrowserHostRpcError(
            "malformed",
            length === 0
              ? "Browser host sent an empty frame."
              : "Browser host frame exceeds 12 MiB.",
          ),
        );
        return;
      }
      const frameLength = FRAME_HEADER_BYTES + length;
      if (this.bufferedBytes < frameLength) return;
      this.discardBytes(FRAME_HEADER_BYTES);
      const payload = this.consumeBytes(length).toString("utf8");
      this.onMessage(payload);
    }
  }

  private onMessage(payload: string): void {
    let value: unknown;
    try {
      value = JSON.parse(payload) as unknown;
    } catch {
      this.fail(new BrowserHostRpcError("malformed", "Browser host returned invalid JSON."));
      return;
    }
    const record = asRecord(value);
    if (!record || typeof record.id !== "number") return;
    const pending = this.pending.get(record.id);
    if (!pending) return;
    this.pending.delete(record.id);
    if ("error" in record) {
      const error = asRecord(record.error);
      pending.reject(
        new BrowserHostRpcError(
          "remote",
          typeof error?.message === "string" && error.message.length > 0
            ? error.message
            : "Browser host rejected the request.",
          error?.data,
        ),
      );
      return;
    }
    if (!("result" in record)) {
      pending.reject(new BrowserHostRpcError("malformed", "Browser host response is incomplete."));
      return;
    }
    pending.resolve(record.result);
  }

  private fail(error: Error): void {
    if (this.terminalError) return;
    this.terminalError = error;
    this.resetChunks();
    const pendingEntries = Array.from(this.pending.values());
    this.pending.clear();
    this.socket.destroy();
    for (const pending of pendingEntries) pending.reject(error);
  }
}

export interface BrowserHostToolCall {
  readonly pipePath: string;
  readonly capability: string;
  readonly sessionKey: string;
  readonly provider: ProviderKind;
  readonly threadId: ThreadId;
  readonly name: BrowserToolName;
  readonly arguments: Record<string, unknown>;
  /** Server-resolved authenticated thread workspace. Never sourced from MCP arguments. */
  readonly workspaceRoot?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

function assertCompatibleHostInfo(value: unknown, expectedSessionId: string): void {
  const info = asRecord(value);
  const metadata = asRecord(info?.metadata);
  const protocolVersion = metadata?.protocolVersion ?? info?.protocolVersion;
  const sessionId = metadata?.sessionId;
  const methods = metadata?.methods;
  if (
    protocolVersion !== 1 ||
    (info?.type !== undefined && info.type !== "qooqi-browser-host") ||
    (sessionId !== undefined && sessionId !== expectedSessionId) ||
    (methods !== undefined && (!Array.isArray(methods) || !methods.includes("executeTool")))
  ) {
    throw new BrowserHostRpcError(
      "malformed",
      "The visible browser host uses an incompatible protocol.",
    );
  }
}

export async function callBrowserHostTool(input: BrowserHostToolCall): Promise<unknown> {
  const deadline = makeDeadline(input.timeoutMs);
  const connection = await BrowserHostRpcConnection.connect(
    input.pipePath,
    remainingOrThrow(deadline, "connection"),
    input.signal,
  );
  try {
    const hostInfo = await connection.request(
      "getInfo",
      { session_id: input.sessionKey, capability: input.capability },
      Math.min(remainingOrThrow(deadline, "getInfo"), INFO_TIMEOUT_MS),
      input.signal,
    );
    assertCompatibleHostInfo(hostInfo, input.sessionKey);
    const executeBudget = Math.floor(remainingOrThrow(deadline, "executeTool"));
    // The desktop validates the public timeout lower bound. If transport/auth
    // overhead consumed all but a sub-action quantum, fail here instead of
    // manufacturing a fresh desktop budget beyond the caller's deadline.
    if (executeBudget < MIN_DESKTOP_TIMEOUT_MS) {
      throw new BrowserHostRpcError("timeout", "Browser host executeTool timed out.");
    }
    return await connection.request(
      "executeTool",
      {
        session_id: input.sessionKey,
        provider: input.provider,
        thread_id: input.threadId,
        name: input.name,
        arguments: { ...input.arguments, timeoutMs: executeBudget },
        ...(input.workspaceRoot === undefined ? {} : { workspace_root: input.workspaceRoot }),
      },
      remainingOrThrow(deadline, "executeTool"),
      input.signal,
    );
  } finally {
    connection.close();
  }
}

export function resolveBrowserHostPipePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured =
    env.QOOQI_BROWSER_HOST_PIPE_PATH?.trim() || env.QOOQI_BROWSER_USE_PIPE_PATH?.trim();
  return configured || null;
}

const inheritedCapabilityCache = new WeakMap<
  NodeJS.ProcessEnv,
  { readonly fd: number; readonly promise: Promise<string | null> }
>();

function isBoundedCapability(value: string | null): value is string {
  if (!value) return false;
  const byteLength = Buffer.byteLength(value, "utf8");
  return byteLength >= MIN_CAPABILITY_BYTES && byteLength <= MAX_CAPABILITY_BYTES;
}

/** The capability passed directly in the environment; never touches a descriptor. */
export function resolveDirectBrowserHostCapability(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const direct = env.QOOQI_BROWSER_HOST_CAPABILITY?.trim() ?? null;
  return isBoundedCapability(direct) ? direct : null;
}

function readInheritedCapability(fd: number): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    // Bound reads from inherited descriptors so an unexpected stream or oversized file
    // cannot exhaust memory. One extra byte detects truncation/overflow cleanly.
    const buffer = Buffer.allocUnsafe(MAX_CAPABILITY_BYTES + 1);
    let offset = 0;
    const finish = (value: string | null) => {
      // The inherited one-shot descriptor may already have been closed by the runtime.
      FS.close(fd, () => {
        resolve(isBoundedCapability(value) ? value : null);
      });
    };
    const readNext = () => {
      const remaining = buffer.byteLength - offset;
      if (remaining <= 0) {
        finish(null);
        return;
      }
      FS.read(fd, buffer, offset, remaining, null, (readError, bytesRead) => {
        if (readError) {
          finish(null);
          return;
        }
        if (bytesRead === 0) {
          finish(buffer.subarray(0, offset).toString("utf8").trim());
          return;
        }
        offset += bytesRead;
        if (offset > MAX_CAPABILITY_BYTES) {
          finish(null);
          return;
        }
        readNext();
      });
    };
    readNext();
  });
}

export function resolveBrowserHostCapability(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const direct = resolveDirectBrowserHostCapability(env);
  if (direct) return Promise.resolve(direct);

  const rawFd = env.QOOQI_BROWSER_HOST_CAPABILITY_FD?.trim();
  if (!rawFd || !/^\d+$/.test(rawFd)) return Promise.resolve(null);
  const fd = Number(rawFd);
  if (!Number.isSafeInteger(fd) || fd < 3 || fd > 255) return Promise.resolve(null);
  // One-shot descriptor: concurrent and repeated callers on the same env share the single read,
  // while isolated test env objects do not leak cached state across recycled fd numbers.
  const cached = inheritedCapabilityCache.get(env);
  if (cached?.fd === fd) {
    return cached.promise;
  }
  const promise = readInheritedCapability(fd);
  inheritedCapabilityCache.set(env, { fd, promise });
  return promise;
}
