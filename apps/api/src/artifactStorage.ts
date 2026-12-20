import { ARTIFACT_MAX_HTML_BYTES } from "@qooqi/contracts";
import { isArtifactObjectKey } from "./artifactObject";
import { createSignedS3Request, type S3Fetch } from "./avatarStorage";
import { assertArtifactStorageConfig, type ArtifactStorageConfig } from "./config";
import { discardResponseBody } from "./httpResponseBounds";

export interface ArtifactStorage {
  put(key: string, html: string): Promise<void>;
  get(key: string): Promise<string>;
  delete(key: string): Promise<void>;
}

const ARTIFACT_STORAGE_TIMEOUT_MS = 10_000;
const TEXT_ENCODER = new TextEncoder();

async function readHtml(response: Response, signal: AbortSignal): Promise<string> {
  if (Number(response.headers.get("content-length")) > ARTIFACT_MAX_HTML_BYTES) {
    await discardResponseBody(response);
    throw new Error("artifact storage GET exceeds the HTML size limit");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  // The digest covers all bytes, including a leading UTF-8 BOM if present.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const parts: string[] = [];
  let bytes = 0;
  let streamFinished = false;
  let cancelPromise: Promise<void> | undefined;
  const cancelOnce = () => {
    if (!streamFinished && !cancelPromise) {
      cancelPromise = reader.cancel().catch(() => undefined);
    }
    return cancelPromise;
  };
  const onAbort = () => {
    void cancelOnce();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        streamFinished = true;
        parts.push(decoder.decode());
        break;
      }
      bytes += value.byteLength;
      if (bytes > ARTIFACT_MAX_HTML_BYTES) break;
      parts.push(decoder.decode(value, { stream: true }));
    }
  } catch {
    throw new Error(
      signal.aborted ? "artifact storage GET timed out" : "artifact storage GET body is invalid",
    );
  } finally {
    signal.removeEventListener("abort", onAbort);
    await cancelOnce();
    reader.releaseLock();
  }
  if (signal.aborted) throw new Error("artifact storage GET timed out");
  if (bytes > ARTIFACT_MAX_HTML_BYTES) {
    throw new Error("artifact storage GET exceeds the HTML size limit");
  }
  return parts.join("");
}

export function createArtifactStorage(
  config: ArtifactStorageConfig,
  fetchFn: S3Fetch = fetch,
  timeoutMs: number = ARTIFACT_STORAGE_TIMEOUT_MS,
): ArtifactStorage {
  assertArtifactStorageConfig(config);
  const signedRequest = createSignedS3Request({ ...config, region: "auto" }, fetchFn);

  async function request(method: "PUT" | "GET" | "DELETE", key: string, body?: Uint8Array) {
    if (!isArtifactObjectKey(key)) throw new Error("invalid artifact object key");
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await signedRequest(method, key, {
        ...(body !== undefined
          ? {
              body,
              headers: {
                "content-type": "text/html; charset=utf-8",
                "cache-control": "private, no-store",
              },
            }
          : {}),
        redirect: "error",
        signal,
      });
    } catch {
      // Transport failures may include the destination, credentials, or object key.
      throw new Error(
        `artifact storage ${method} ${signal.aborted ? "timed out" : "request failed"}`,
      );
    }
    if (signal.aborted) {
      await discardResponseBody(response);
      throw new Error(`artifact storage ${method} timed out`);
    }
    const success =
      method === "GET"
        ? response.status === 200
        : response.ok || (method === "DELETE" && response.status === 404);
    if (!success) {
      await discardResponseBody(response);
      throw new Error(`artifact storage ${method} failed with status ${response.status}`);
    }
    if (method === "GET") return readHtml(response, signal);
    await discardResponseBody(response);
    return "";
  }

  return {
    async put(key, html) {
      // Every UTF-16 code unit encodes to at least 1 UTF-8 byte, so oversized strings can be
      // rejected before allocating the UTF-8 buffer.
      if (html.length > ARTIFACT_MAX_HTML_BYTES) {
        throw new Error("artifact storage PUT exceeds the HTML size limit");
      }
      const encoded = TEXT_ENCODER.encode(html);
      if (encoded.byteLength > ARTIFACT_MAX_HTML_BYTES) {
        throw new Error("artifact storage PUT exceeds the HTML size limit");
      }
      await request("PUT", key, encoded);
    },
    get(key) {
      return request("GET", key);
    },
    async delete(key) {
      await request("DELETE", key);
    },
  };
}
