// FILE: webhookRelay.ts
// Purpose: Strictly stateless Hono webhook relay route (`POST /api/v1/webhooks/ingress/:routeId`).
//   Validates routeId format (400), enforces 1 MiB body limit (413), checks injectable route
//   resolver & tombstone registry (410 Gone / 404 Not Found), forwards raw bytes + allowlisted
//   signature/content-type headers untouched to the target host tunnel, returns 503 with
//   Retry-After when the host tunnel is offline, and NEVER holds signing secrets, persists
//   request bodies, or logs raw payloads or signature headers.
// Layer: API HTTP routes

import {
  AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  isValidWebhookRouteId,
  type WebhookRelayErrorBody,
} from "@qooqi/contracts";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { discardResponseBody } from "./httpResponseBounds";

export const WEBHOOK_RELAY_DEFAULT_RETRY_AFTER_SECONDS = 30;
export const WEBHOOK_RELAY_DEFAULT_FORWARD_TIMEOUT_MS = 10_000;
const MAX_HEADER_VALUE_LENGTH = 4_096;
const MAX_HOST_RESPONSE_BYTES = 64 * 1024;
const CONTENT_LENGTH_RE = /^\d{1,15}$/;

/**
 * Explicit allowlist of webhook metadata, content-type, and signature headers forwarded
 * untouched from inbound webhook providers to the target Qooqi host tunnel.
 * Hop-by-hop headers, cookies, and API credentials are never forwarded.
 */
export const WEBHOOK_RELAY_FORWARDED_HEADERS: readonly string[] = [
  "content-type",
  "x-qooqi-signature-256",
  "x-qooqi-timestamp",
  "x-qooqi-delivery-id",
  "webhook-id",
  "webhook-timestamp",
  "webhook-signature",
  "svix-id",
  "svix-timestamp",
  "svix-signature",
  "x-webhook-event",
  "x-github-event",
  "x-github-delivery",
  "x-hub-signature-256",
  "x-stripe-signature",
  "x-linear-event",
  "x-linear-delivery",
];

const ALLOWED_PASSTHROUGH_STATUSES: ReadonlySet<number> = new Set([
  200, 202, 204, 400, 401, 403, 404, 409, 410, 413, 415, 422, 429,
]);

export interface WebhookTunnelTarget {
  readonly routeId: string;
  readonly hostId: string;
  readonly endpointUrl: string;
  readonly online?: boolean | undefined;
}

export type WebhookRouteResolution =
  | { readonly status: "active"; readonly target: WebhookTunnelTarget }
  | { readonly status: "revoked"; readonly revokedAt?: string | undefined }
  | { readonly status: "not_found" };

export type WebhookRouteResolver = (
  routeId: string,
) => WebhookRouteResolution | Promise<WebhookRouteResolution>;

export interface WebhookTunnelForwardRequest {
  readonly routeId: string;
  readonly target: WebhookTunnelTarget;
  /** Exact raw request payload bytes, untouched and never JSON-parsed by the relay. */
  readonly rawBody: Uint8Array;
  /** Allowlisted signature and content-type headers forwarded untouched. */
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export type WebhookTunnelForwardResult =
  | {
      readonly kind: "response";
      readonly status: number;
      readonly contentType?: string | undefined;
      readonly body?: string | Uint8Array | undefined;
    }
  | {
      readonly kind: "offline";
      readonly retryAfterSeconds?: number | undefined;
    };

export type WebhookTunnelForwarder = (
  request: WebhookTunnelForwardRequest,
) => Promise<WebhookTunnelForwardResult>;

/** Strictly redacted metadata event; structurally omits request bodies and secret headers. */
export interface WebhookRelayAuditEvent {
  readonly routeId: string;
  readonly outcome:
    | "invalid_route_id"
    | "payload_too_large"
    | "route_not_found"
    | "route_revoked"
    | "host_offline"
    | "forwarded"
    | "upstream_error";
  readonly status: number;
  readonly bodyBytes: number;
  readonly hostId?: string | undefined;
}

export interface WebhookRelayRouteOptions {
  /** Resolves an active tunnel target, tombstone (410), or unknown route (404). */
  readonly resolveRoute?: WebhookRouteResolver | undefined;
  /** Transport adapter that forwards raw bytes + headers to the host tunnel. */
  readonly forwardToHost?: WebhookTunnelForwarder | undefined;
  /** Hard maximum raw body size in bytes (clamped to `<= 1 MiB`). */
  readonly maxBodyBytes?: number | undefined;
  /** Default `Retry-After` header (seconds) returned on `503 Service Unavailable`. */
  readonly retryAfterSeconds?: number | undefined;
  /** Timeout for forwarding to the host tunnel in milliseconds (default 10s). */
  readonly forwardTimeoutMs?: number | undefined;
  /** Optional metadata-only audit hook (never receives bodies or signature headers). */
  readonly onAuditEvent?: ((event: WebhookRelayAuditEvent) => void) | undefined;
}

export const WEBHOOK_REGISTRY_DEFAULT_MAX_ACTIVE = 10_000;
export const WEBHOOK_REGISTRY_DEFAULT_MAX_TOMBSTONES = 50_000;

export interface InMemoryWebhookRouteRegistryOptions {
  readonly maxActive?: number | undefined;
  readonly maxTombstones?: number | undefined;
}

export interface InMemoryWebhookRouteRegistry {
  readonly register: (target: WebhookTunnelTarget) => void;
  readonly setOnline: (routeId: string, online: boolean) => void;
  readonly revoke: (routeId: string, revokedAt?: string) => void;
  readonly resolve: WebhookRouteResolver;
}

function evictOldestIfFull<K, V>(map: Map<K, V>, incomingKey: K, maxSize: number): void {
  if (map.has(incomingKey) || map.size < maxSize) return;
  for (const oldestKey of map.keys()) {
    map.delete(oldestKey);
    if (map.size < maxSize) break;
  }
}

/**
 * Lightweight bounded in-memory route & tombstone registry (stores only routing
 * metadata and revocation tombstones — never signing secrets or request bodies).
 */
export function createInMemoryWebhookRouteRegistry(
  options: InMemoryWebhookRouteRegistryOptions = {},
): InMemoryWebhookRouteRegistry {
  const maxActive = Math.max(
    1,
    Math.floor(options.maxActive ?? WEBHOOK_REGISTRY_DEFAULT_MAX_ACTIVE),
  );
  const maxTombstones = Math.max(
    1,
    Math.floor(options.maxTombstones ?? WEBHOOK_REGISTRY_DEFAULT_MAX_TOMBSTONES),
  );
  const active = new Map<string, WebhookTunnelTarget>();
  const tombstones = new Map<string, string>();

  return {
    register(target) {
      tombstones.delete(target.routeId);
      evictOldestIfFull(active, target.routeId, maxActive);
      active.set(target.routeId, { ...target });
    },
    setOnline(routeId, online) {
      const existing = active.get(routeId);
      if (existing) {
        active.set(routeId, { ...existing, online });
      }
    },
    revoke(routeId, revokedAt = new Date().toISOString()) {
      active.delete(routeId);
      evictOldestIfFull(tombstones, routeId, maxTombstones);
      tombstones.set(routeId, revokedAt);
    },
    resolve(routeId) {
      const revokedAt = tombstones.get(routeId);
      if (revokedAt !== undefined) {
        return { status: "revoked", revokedAt };
      }
      const target = active.get(routeId);
      if (target) {
        return { status: "active", target };
      }
      return { status: "not_found" };
    },
  };
}

function parseContentLengthHeader(rawHeader: string | undefined): number | null {
  if (rawHeader === undefined) return null;
  const trimmed = rawHeader.trim();
  if (!CONTENT_LENGTH_RE.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function readBoundedStream(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false }> {
  if (body === null) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let doneReading = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        doneReading = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        doneReading = true;
        return { ok: false };
      }
      chunks.push(value);
    }
  } catch (error) {
    if (!doneReading) {
      await reader.cancel().catch(() => {});
    }
    throw error;
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  if (chunks.length === 1) {
    return { ok: true, bytes: chunks[0]! };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

/**
 * Reads an HTTP request body into a single `Uint8Array` while enforcing `maxBodyBytes`
 * incrementally over chunks so an oversized streaming body never exhausts memory.
 */
async function readBoundedRawBody(
  request: Request,
  maxBodyBytes: number,
): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false }> {
  return readBoundedStream(request.body, maxBodyBytes);
}

function extractForwardedHeaders(request: Request): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const name of WEBHOOK_RELAY_FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value === null || value.length === 0 || value.length > MAX_HEADER_VALUE_LENGTH) {
      continue;
    }
    // Reject CR/LF header injection attempts cleanly.
    if (value.includes("\r") || value.includes("\n")) {
      continue;
    }
    forwarded[name] = value;
  }
  return forwarded;
}

/**
 * Default stateless HTTP tunnel forwarder: streams exact raw bytes + allowlisted headers
 * over HTTPS with `redirect: "manual"` and maps unreachable/timeout/5xx-offline tunnels
 * to `{ kind: "offline" }` (`503 Service Unavailable`).
 */
export async function defaultWebhookTunnelForwarder(
  request: WebhookTunnelForwardRequest,
): Promise<WebhookTunnelForwardResult> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(request.target.endpointUrl);
  } catch {
    return { kind: "offline" };
  }
  if (targetUrl.protocol !== "https:") {
    return { kind: "offline" };
  }

  try {
    const bodyBuffer: ArrayBuffer =
      request.rawBody.buffer instanceof ArrayBuffer &&
      request.rawBody.byteOffset === 0 &&
      request.rawBody.byteLength === request.rawBody.buffer.byteLength
        ? request.rawBody.buffer
        : (request.rawBody.buffer.slice(
            request.rawBody.byteOffset,
            request.rawBody.byteOffset + request.rawBody.byteLength,
          ) as ArrayBuffer);
    const response = await fetch(targetUrl.toString(), {
      method: "POST",
      headers: request.headers,
      body: bodyBuffer,
      redirect: "manual",
      signal: request.signal,
    });
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      const retryHeader = parseContentLengthHeader(
        response.headers.get("retry-after") ?? undefined,
      );
      await discardResponseBody(response);
      return {
        kind: "offline",
        ...(retryHeader !== null && retryHeader > 0 ? { retryAfterSeconds: retryHeader } : {}),
      };
    }
    const contentType = response.headers.get("content-type") ?? undefined;
    let responseBody: Uint8Array | undefined;
    if (response.status === 204) {
      await discardResponseBody(response);
    } else {
      const declaredResponseLength = parseContentLengthHeader(
        response.headers.get("content-length") ?? undefined,
      );
      if (declaredResponseLength !== null && declaredResponseLength > MAX_HOST_RESPONSE_BYTES) {
        await discardResponseBody(response);
        return { kind: "response", status: 502 };
      }
      const bounded = await readBoundedStream(response.body, MAX_HOST_RESPONSE_BYTES);
      if (!bounded.ok) {
        return { kind: "response", status: 502 };
      }
      responseBody = bounded.bytes;
    }
    return {
      kind: "response",
      status: response.status,
      ...(contentType !== undefined ? { contentType } : {}),
      ...(responseBody !== undefined ? { body: responseBody } : {}),
    };
  } catch {
    return { kind: "offline" };
  }
}

function setSecurityHeaders(c: Context): void {
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
}

function errorResponse(
  c: Context,
  status: ContentfulStatusCode,
  body: WebhookRelayErrorBody,
  retryAfterSeconds?: number,
) {
  setSecurityHeaders(c);
  if (retryAfterSeconds !== undefined) {
    c.header("Retry-After", String(retryAfterSeconds));
  }
  return c.json(body, status);
}

/**
 * Builds the strictly stateless Hono sub-app mounted at `/api/v1/webhooks`.
 * Exposes `POST /ingress/:routeId` (`POST /api/v1/webhooks/ingress/:routeId`).
 */
export function createWebhookRelayRoutes(options: WebhookRelayRouteOptions = {}): Hono {
  const maxBodyBytes = Math.max(
    1,
    Math.min(
      Math.floor(options.maxBodyBytes ?? AUTOMATION_WEBHOOK_MAX_BODY_BYTES),
      AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
    ),
  );
  const defaultRetryAfter = Math.max(
    1,
    Math.floor(options.retryAfterSeconds ?? WEBHOOK_RELAY_DEFAULT_RETRY_AFTER_SECONDS),
  );
  const forwardTimeoutMs = Math.max(
    100,
    Math.floor(options.forwardTimeoutMs ?? WEBHOOK_RELAY_DEFAULT_FORWARD_TIMEOUT_MS),
  );
  const resolveRoute: WebhookRouteResolver =
    options.resolveRoute ?? (() => ({ status: "not_found" }));
  const forwardToHost: WebhookTunnelForwarder =
    options.forwardToHost ?? defaultWebhookTunnelForwarder;

  const emitAudit = (event: WebhookRelayAuditEvent): void => {
    try {
      options.onAuditEvent?.(event);
    } catch {
      // Never allow an audit callback error to break webhook relay handling or leak payload data.
    }
  };

  const routes = new Hono();

  routes.post("/ingress/:routeId", async (c) => {
    const routeId = c.req.param("routeId");

    // 1. Strictly validate routeId format before touching route resolution or body bytes.
    if (!isValidWebhookRouteId(routeId)) {
      emitAudit({ routeId: "<invalid>", outcome: "invalid_route_id", status: 400, bodyBytes: 0 });
      return errorResponse(c, 400, {
        error: "invalid_route_id",
        message: "Invalid webhook route identifier",
      });
    }

    // 2. Reject declared oversized Content-Length up front (413) before buffering.
    const declaredLength = parseContentLengthHeader(c.req.header("content-length"));
    if (declaredLength !== null && declaredLength > maxBodyBytes) {
      emitAudit({ routeId, outcome: "payload_too_large", status: 413, bodyBytes: declaredLength });
      return errorResponse(c, 413, {
        error: "payload_too_large",
        message: `Webhook payload exceeds maximum allowed size of ${maxBodyBytes} bytes`,
      });
    }

    // 3. Resolve route target or revocation tombstone (410 Gone / 404 Not Found).
    const resolution = await resolveRoute(routeId);
    if (resolution.status === "not_found") {
      emitAudit({ routeId, outcome: "route_not_found", status: 404, bodyBytes: 0 });
      return errorResponse(c, 404, {
        error: "route_not_found",
        message: "Webhook route not found",
      });
    }
    if (resolution.status === "revoked") {
      emitAudit({ routeId, outcome: "route_revoked", status: 410, bodyBytes: 0 });
      return errorResponse(c, 410, {
        error: "route_revoked",
        message: "Webhook route has been revoked",
      });
    }

    // 4. Stream raw bytes with hard <= 1 MiB cap (catches chunked/undeclared oversized bodies).
    const bodyResult = await readBoundedRawBody(c.req.raw, maxBodyBytes);
    if (!bodyResult.ok) {
      emitAudit({
        routeId,
        outcome: "payload_too_large",
        status: 413,
        bodyBytes: maxBodyBytes + 1,
        hostId: resolution.target.hostId,
      });
      return errorResponse(c, 413, {
        error: "payload_too_large",
        message: `Webhook payload exceeds maximum allowed size of ${maxBodyBytes} bytes`,
      });
    }

    // 5. Return 503 with Retry-After immediately if target host tunnel is known offline.
    if (resolution.target.online === false) {
      emitAudit({
        routeId,
        outcome: "host_offline",
        status: 503,
        bodyBytes: bodyResult.bytes.byteLength,
        hostId: resolution.target.hostId,
      });
      return errorResponse(
        c,
        503,
        {
          error: "host_offline",
          message: "Target host tunnel is currently offline",
          retryAfterSeconds: defaultRetryAfter,
        },
        defaultRetryAfter,
      );
    }

    // 6. Forward exact raw bytes + allowlisted headers untouched to the target host tunnel.
    const forwardedHeaders = extractForwardedHeaders(c.req.raw);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), forwardTimeoutMs);
    timer.unref?.();

    let forwardResult: WebhookTunnelForwardResult;
    try {
      forwardResult = await forwardToHost({
        routeId,
        target: resolution.target,
        rawBody: bodyResult.bytes,
        headers: forwardedHeaders,
        signal: controller.signal,
      });
    } catch {
      forwardResult = { kind: "offline", retryAfterSeconds: defaultRetryAfter };
    } finally {
      clearTimeout(timer);
    }

    if (forwardResult.kind === "offline") {
      const retryAfter = Math.max(
        1,
        Math.floor(forwardResult.retryAfterSeconds ?? defaultRetryAfter),
      );
      emitAudit({
        routeId,
        outcome: "host_offline",
        status: 503,
        bodyBytes: bodyResult.bytes.byteLength,
        hostId: resolution.target.hostId,
      });
      return errorResponse(
        c,
        503,
        {
          error: "host_offline",
          message: "Target host tunnel is currently offline",
          retryAfterSeconds: retryAfter,
        },
        retryAfter,
      );
    }

    if (!ALLOWED_PASSTHROUGH_STATUSES.has(forwardResult.status)) {
      emitAudit({
        routeId,
        outcome: "upstream_error",
        status: 502,
        bodyBytes: bodyResult.bytes.byteLength,
        hostId: resolution.target.hostId,
      });
      return errorResponse(c, 502, {
        error: "upstream_error",
        message: "Target host tunnel returned an unexpected response",
      });
    }

    setSecurityHeaders(c);
    emitAudit({
      routeId,
      outcome: "forwarded",
      status: forwardResult.status,
      bodyBytes: bodyResult.bytes.byteLength,
      hostId: resolution.target.hostId,
    });

    if (forwardResult.status === 204) {
      return c.body(null, 204);
    }

    const statusCode = forwardResult.status as ContentfulStatusCode;
    if (forwardResult.contentType) {
      c.header("Content-Type", forwardResult.contentType);
    }
    if (forwardResult.body === undefined) {
      return c.body(null, statusCode);
    }
    if (typeof forwardResult.body === "string") {
      return c.body(forwardResult.body, statusCode);
    }
    if (forwardResult.body.buffer instanceof ArrayBuffer) {
      return c.body(forwardResult.body as Uint8Array<ArrayBuffer>, statusCode);
    }
    const copy = new Uint8Array(forwardResult.body.byteLength);
    copy.set(forwardResult.body);
    return c.body(copy, statusCode);
  });

  return routes;
}
