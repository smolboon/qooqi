// FILE: httpResponseBounds.ts
// Purpose: Outbound WHATWG `fetch` safety guards for the Account API: hard
//          request deadlines, byte-capped body reads (rejecting declared or
//          streamed overflows), and explicit unread-body cancellation so
//          undici sockets are never pinned on error or bodiless paths.
// Layer: API support (zero external dependencies).

const utf8Decoder = new TextDecoder();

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
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await discardResponseBody(response);
      throw new ResponseBodyTooLargeError(maxBytes);
    }
  }
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let doneReading = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        doneReading = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        doneReading = true;
        throw new ResponseBodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (!doneReading) {
      await reader.cancel().catch(() => undefined);
    }
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** UTF-8 text of a response body capped at `maxBytes`. */
export async function readResponseTextWithinLimit(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const bytes = await readResponseBytesWithinLimit(response, maxBytes);
  return bytes.byteLength === 0 ? "" : utf8Decoder.decode(bytes);
}

/** Parsed JSON of a response body capped at `maxBytes`; throws on overflow or invalid JSON. */
export async function readResponseJsonWithinLimit(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  return JSON.parse(await readResponseTextWithinLimit(response, maxBytes)) as unknown;
}
