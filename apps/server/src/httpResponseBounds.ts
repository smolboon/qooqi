// FILE: httpResponseBounds.ts
// Purpose: Small guards for server call sites that still use a WHATWG `fetch`
//          (often an injected test seam) instead of the origin-pinned
//          `@qooqi/shared/outboundHttp` client: a hard request deadline, a
//          byte-capped body read, and an explicit body discard so an unread
//          undici response never pins its socket.
// Layer: Server runtime utility (plain module, no Effect dependency).

export class ResponseBodyTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Response body exceeded the ${maxBytes}-byte limit.`);
    this.name = "ResponseBodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}

/** Combines an optional caller signal with a hard deadline for the whole exchange. */
export function withRequestDeadline(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** Releases an unread response body. Never throws; safe on consumed or bodiless responses. */
export async function discardResponseBody(response: Response): Promise<void> {
  if (response.bodyUsed || !response.body) return;
  await response.body.cancel().catch(() => undefined);
}

/**
 * Reads at most `maxBytes` of a response body. A larger declared or streamed
 * body cancels the stream (releasing the socket) and throws
 * {@link ResponseBodyTooLargeError} instead of buffering it.
 */
export async function readResponseBytesWithinLimit(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardResponseBody(response);
    throw new ResponseBodyTooLargeError(maxBytes);
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseBodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const UTF8_DECODER = new TextDecoder();

/** UTF-8 text of a response body capped at `maxBytes`. */
export async function readResponseTextWithinLimit(
  response: Response,
  maxBytes: number,
): Promise<string> {
  return UTF8_DECODER.decode(await readResponseBytesWithinLimit(response, maxBytes));
}

/** Parsed JSON of a response body capped at `maxBytes`; throws on overflow or invalid JSON. */
export async function readResponseJsonWithinLimit(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  return JSON.parse(await readResponseTextWithinLimit(response, maxBytes)) as unknown;
}
