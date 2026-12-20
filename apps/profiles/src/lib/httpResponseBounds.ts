/**
 * Dependency-free bounded Fetch `Response` helpers for the profiles Worker/SSR
 * runtime. Enforces response byte caps and releases unread sockets on error or
 * early-exit paths.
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

function checkDeclaredLength(response: Response, maxBytes: number): boolean {
  const header = response.headers?.get?.("content-length");
  if (header === null || header === undefined) return true;
  const declared = Number(header);
  return !Number.isFinite(declared) || declared <= maxBytes;
}

export async function readBoundedArrayBuffer(
  response: Response,
  maxBytes: number,
): Promise<ArrayBuffer> {
  if (!checkDeclaredLength(response, maxBytes)) {
    await discardResponseBody(response);
    throw new ResponseBodyTooLargeError(maxBytes);
  }

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new ResponseBodyTooLargeError(maxBytes);
    }
    return buffer;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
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
      chunks.push(part.value);
    }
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

  const output = new ArrayBuffer(totalBytes);
  const view = new Uint8Array(output);
  let offset = 0;
  for (const chunk of chunks) {
    view.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!checkDeclaredLength(response, maxBytes)) {
    await discardResponseBody(response);
    throw new ResponseBodyTooLargeError(maxBytes);
  }

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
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

export async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  if (
    (!response.body || typeof response.body.getReader !== "function") &&
    typeof response.text !== "function"
  ) {
    return await response.json();
  }
  const text = await readBoundedText(response, maxBytes);
  return JSON.parse(text) as unknown;
}
