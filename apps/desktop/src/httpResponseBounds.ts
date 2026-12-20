/**
 * Shared bounded Fetch `Response` readers and socket-release helpers for
 * desktop main-process callers. Prevents unbounded memory growth from
 * oversized or hostile HTTP responses and releases keep-alive sockets when
 * response bodies are discarded.
 */

export class ResponseBodyTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`HTTP response body exceeded ${maxBytes} bytes`);
    this.name = "ResponseBodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort socket release for unread response bodies.
  }
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLengthHeader = response.headers?.get?.("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await discardResponseBody(response);
      throw new ResponseBodyTooLargeError(maxBytes);
    }
  }

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ResponseBodyTooLargeError(maxBytes);
    }
    return text;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";
  let completed = false;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) {
        completed = true;
        break;
      }
      totalBytes += part.value.byteLength;
      if (totalBytes > maxBytes) {
        throw new ResponseBodyTooLargeError(maxBytes);
      }
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => undefined);
    } else {
      try {
        reader.releaseLock();
      } catch {
        // Ignore already-released reader locks.
      }
    }
  }
}

export async function readBoundedResponseJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  if (
    (!response.body || typeof response.body.getReader !== "function") &&
    typeof response.text !== "function"
  ) {
    return await response.json();
  }
  const text = await readBoundedResponseText(response, maxBytes);
  return JSON.parse(text) as unknown;
}
