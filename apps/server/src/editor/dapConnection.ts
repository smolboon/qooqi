import net from "node:net";

export type DapObject = Record<string, unknown>;
export const dapObject = (value: unknown): DapObject =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as DapObject) : {};
export const dapNumber = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
export const dapString = (value: unknown): string => (typeof value === "string" ? value : "");
export const dapArray = (value: unknown): DapObject[] =>
  Array.isArray(value) ? value.slice(0, 2_000).map(dapObject) : [];
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_HEADER_BYTES = 8_192;
const HEADER_SEPARATOR = "\r\n\r\n";

/** Bounded DAP framing. Adapter replies cannot hang a client or grow an unbounded receive buffer. */
export class DapConnection {
  private socket: net.Socket;
  private chunks: Buffer[] = [];
  private headChunkIndex = 0;
  private headOffset = 0;
  private bufferedBytes = 0;
  private expectedBodyBytes: number | null = null;
  private sequence = 0;
  private closed = false;
  private pending = new Map<
    number,
    {
      resolve: (body: DapObject) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  onEvent: (event: string, body: DapObject) => void = () => undefined;
  onRequest: (command: string, args: DapObject) => Promise<DapObject> = async () => {
    throw new Error("Unsupported reverse debug request.");
  };
  onClose: (error: Error) => void = () => undefined;

  constructor(port: number) {
    this.socket = net.createConnection({ host: "127.0.0.1", port });
    this.socket.setNoDelay(true);
    this.socket.on("data", (chunk: Buffer) => {
      try {
        this.receive(chunk);
      } catch (cause) {
        this.dispose(cause instanceof Error ? cause : new Error("Invalid DAP message."));
      }
    });
    this.socket.on("error", (error) => this.dispose(error));
    this.socket.on("close", () => this.dispose(new Error("The debug adapter connection closed.")));
  }
  private send(message: DapObject) {
    if (this.closed) throw new Error("The debug adapter connection is closed.");
    const json = JSON.stringify({ ...message, seq: ++this.sequence });
    const bytes = Buffer.byteLength(json);
    if (bytes > MAX_MESSAGE_BYTES || this.socket.writableLength > MAX_MESSAGE_BYTES)
      throw new Error("Debug adapter send queue exceeded its limit.");
    this.socket.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    return this.sequence;
  }
  request(command: string, args: DapObject = {}, timeout = 15_000): Promise<DapObject> {
    if (this.pending.size >= 64)
      return Promise.reject(new Error("Too many pending debugger commands."));
    return new Promise((resolve, reject) => {
      try {
        const id = this.send({ type: "request", command, arguments: args });
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Debugger command ${command} timed out.`));
        }, timeout);
        timer.unref?.();
        this.pending.set(id, { resolve, reject, timer });
      } catch (error) {
        reject(error);
      }
    });
  }
  private peekBytes(maxBytes: number): Buffer {
    const length = Math.min(this.bufferedBytes, maxBytes);
    if (length === 0) return Buffer.alloc(0);
    const first = this.chunks[this.headChunkIndex]!;
    const firstAvailable = first.length - this.headOffset;
    if (firstAvailable >= length) {
      return first.subarray(this.headOffset, this.headOffset + length);
    }
    const out = Buffer.allocUnsafe(length);
    let written = first.copy(out, 0, this.headOffset, first.length);
    for (let i = this.headChunkIndex + 1; written < length && i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!;
      const toCopy = Math.min(chunk.length, length - written);
      chunk.copy(out, written, 0, toCopy);
      written += toCopy;
    }
    return out;
  }
  private consumeBytes(length: number): Buffer {
    if (length === 0) return Buffer.alloc(0);
    const first = this.chunks[this.headChunkIndex]!;
    const firstAvailable = first.length - this.headOffset;
    let out: Buffer;
    if (firstAvailable >= length) {
      out = first.subarray(this.headOffset, this.headOffset + length);
      this.headOffset += length;
      this.bufferedBytes -= length;
      if (this.headOffset === first.length) {
        this.headChunkIndex += 1;
        this.headOffset = 0;
      }
    } else {
      out = Buffer.allocUnsafe(length);
      let written = first.copy(out, 0, this.headOffset, first.length);
      this.headChunkIndex += 1;
      this.headOffset = 0;
      while (written < length) {
        const chunk = this.chunks[this.headChunkIndex]!;
        const toCopy = Math.min(chunk.length, length - written);
        chunk.copy(out, written, 0, toCopy);
        written += toCopy;
        if (toCopy === chunk.length) {
          this.headChunkIndex += 1;
          this.headOffset = 0;
        } else {
          this.headOffset = toCopy;
        }
      }
      this.bufferedBytes -= length;
    }
    if (this.headChunkIndex === this.chunks.length) {
      this.chunks = [];
      this.headChunkIndex = 0;
      this.headOffset = 0;
    } else if (this.headChunkIndex > 64) {
      this.chunks = this.chunks.slice(this.headChunkIndex);
      this.headChunkIndex = 0;
    }
    return out;
  }
  private receive(chunk: Buffer) {
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.length;
    }
    for (;;) {
      if (this.expectedBodyBytes === null) {
        const headerView = this.peekBytes(MAX_HEADER_BYTES + HEADER_SEPARATOR.length);
        const end = headerView.indexOf(HEADER_SEPARATOR);
        if (end < 0) {
          if (this.bufferedBytes > MAX_HEADER_BYTES)
            throw new Error("Invalid debugger protocol header.");
          return;
        }
        if (end > MAX_HEADER_BYTES) throw new Error("Debugger protocol header is too large.");
        const header = headerView.subarray(0, end).toString("ascii");
        const lengths = [...header.matchAll(/^Content-Length:\s*(\d+)\s*$/gim)];
        const size = lengths.length === 1 ? Number(lengths[0]?.[1]) : NaN;
        if (!Number.isSafeInteger(size) || size < 0 || size > MAX_MESSAGE_BYTES)
          throw new Error("Invalid debugger message length.");
        this.consumeBytes(end + HEADER_SEPARATOR.length);
        this.expectedBodyBytes = size;
      }
      if (this.bufferedBytes < this.expectedBodyBytes) return;
      const body = this.consumeBytes(this.expectedBodyBytes);
      this.expectedBodyBytes = null;
      const message = dapObject(JSON.parse(body.toString("utf8")));
      if (message.type === "response") {
        const id = dapNumber(message.request_seq, -1),
          pending = this.pending.get(id);
        if (!pending) continue;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        if (message.success === true) pending.resolve(dapObject(message.body));
        else
          pending.reject(
            new Error(
              dapString(message.message) ||
                `Debugger command ${dapString(message.command)} failed.`,
            ),
          );
      } else if (message.type === "event")
        this.onEvent(dapString(message.event), dapObject(message.body));
      else if (message.type === "request") {
        void this.onRequest(dapString(message.command), dapObject(message.arguments))
          .then(
            (body) => {
              this.send({
                type: "response",
                request_seq: message.seq,
                command: message.command,
                success: true,
                body,
              });
            },
            (error: unknown) => {
              this.send({
                type: "response",
                request_seq: message.seq,
                command: message.command,
                success: false,
                message: error instanceof Error ? error.message : "Reverse request failed.",
              });
            },
          )
          .catch(() => undefined);
      }
    }
  }
  dispose(error = new Error("Debugger connection disposed.")) {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.chunks = [];
    this.headChunkIndex = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;
    this.expectedBodyBytes = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onClose(error);
  }
}
