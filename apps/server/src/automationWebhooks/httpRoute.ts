// FILE: httpRoute.ts
// Purpose: Live host HTTP ingress route for signed inbound automation webhooks
//          (`POST /api/webhooks/ingress/:webhookId`), enforcing the authoritative
//          `automationWebhooks` beta gate first, streaming <= 1 MiB raw Uint8Array
//          bytes with immediate 413 cutoff, delegating constant-time HMAC-SHA256
//          verification strictly before JSON.parse, and mapping typed outcomes
//          with zero secret or payload echo.
// Layer: Server automation webhooks HTTP transport

import {
  AUTOMATION_WEBHOOK_MAX_BODY_BYTES,
  AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY,
  AutomationWebhookId,
} from "@qooqi/contracts";
import { desktopFlavorFromBundleId, isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";
import { Cause, Effect, Option, Schema, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import { toServerUserErrorPayload } from "../serverUserErrorBridge.ts";
import {
  AutomationWebhookError,
  AutomationWebhookService,
  type WebhookIngressResult,
} from "./Services/AutomationWebhookService.ts";
import type { WebhookHeaderBag } from "./webhookSignature.ts";

export const AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX = "/api/webhooks/ingress" as const;
export const AUTOMATION_WEBHOOK_INGRESS_ROUTE_PATH =
  `${AUTOMATION_WEBHOOK_INGRESS_ROUTE_PREFIX}/:webhookId` as const;

const WEBHOOK_BODY_TOO_LARGE = Symbol("AutomationWebhookBodyTooLarge");

const WEBHOOK_RESPONSE_SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

export interface AutomationWebhookHttpRouteOptions {
  /** Explicit boolean override (takes highest precedence over flavor/env). */
  readonly enabled?: boolean | undefined;
  /** Injectable beta-feature gate compatible with `isServerBetaFeatureEnabled`. */
  readonly isFeatureEnabled?: ((feature: string) => boolean) | undefined;
  /** Optional desktop flavor override (defaults to `QOOQI_DESKTOP_BUNDLE_ID` env). */
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Optional body byte cap override (strictly clamped to `<= 1 MiB`). */
  readonly maxBodyBytes?: number | undefined;
}

export type RawWebhookBodyReadResult =
  | { readonly kind: "ok"; readonly rawBody: Uint8Array }
  | { readonly kind: "too-large" }
  | { readonly kind: "read-error" };

/**
 * Authoritative route-level beta gate for `automationWebhooks`.
 * Refuses execution on Stable (`production`) fail-closed before reading any request
 * bytes or touching disk.
 */
export function isAutomationWebhookHttpRouteEnabled(
  options: AutomationWebhookHttpRouteOptions = {},
): boolean {
  if (options.enabled !== undefined) {
    return options.enabled;
  }
  if (options.isFeatureEnabled !== undefined) {
    return options.isFeatureEnabled(AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY);
  }
  const flavor =
    options.desktopFlavor ?? desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
  return isBetaFeatureEnabled(AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY, flavor);
}

function clampMaxBodyBytes(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return AUTOMATION_WEBHOOK_MAX_BODY_BYTES;
  }
  return Math.max(1, Math.min(Math.floor(requested), AUTOMATION_WEBHOOK_MAX_BODY_BYTES));
}

function jsonWebhookResponse(
  body: unknown,
  status: number,
  extraHeaders?: Readonly<Record<string, string>>,
): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: {
      ...WEBHOOK_RESPONSE_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function normalizeWebhookHeaders(
  headers: HttpServerRequest.HttpServerRequest["headers"],
): WebhookHeaderBag {
  const normalized: Record<string, string | readonly string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

function parseDeclaredContentLength(
  headers: HttpServerRequest.HttpServerRequest["headers"],
):
  | { readonly kind: "none" }
  | { readonly kind: "valid"; readonly bytes: number }
  | { readonly kind: "overflow" } {
  const raw = headers["content-length"];
  if (raw === undefined) return { kind: "none" };
  const rawValues = Array.isArray(raw) ? raw : [raw];
  let maxDeclared = -1;
  for (const entry of rawValues) {
    if (typeof entry !== "string") continue;
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length === 0 || !/^\d+$/u.test(trimmed)) continue;
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed)) {
        return { kind: "overflow" };
      }
      if (parsed > maxDeclared) {
        maxDeclared = parsed;
      }
    }
  }
  return maxDeclared >= 0 ? { kind: "valid", bytes: maxDeclared } : { kind: "none" };
}

/**
 * Streams raw request body bytes as an exact `Uint8Array` while enforcing a hard
 * `<= 1 MiB` byte cap. Fails immediately on the first chunk that crosses the cap
 * so oversized or chunked DoS payloads are never buffered in memory.
 */
export function readRawWebhookBody(
  request: HttpServerRequest.HttpServerRequest,
  maxBytesInput?: number,
): Effect.Effect<RawWebhookBodyReadResult> {
  const maxBytes = clampMaxBodyBytes(maxBytesInput);
  const declared = parseDeclaredContentLength(request.headers);
  if (declared.kind === "overflow" || (declared.kind === "valid" && declared.bytes > maxBytes)) {
    return Effect.succeed({ kind: "too-large" });
  }

  return request.stream.pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Uint8Array[], totalBytes: 0 }),
      (state, chunk) => {
        const nextTotal = state.totalBytes + chunk.byteLength;
        if (nextTotal > maxBytes) {
          return Effect.fail(WEBHOOK_BODY_TOO_LARGE);
        }
        if (chunk.byteLength > 0) {
          // Copy chunk bytes so pooled transport buffers cannot mutate raw bytes before HMAC.
          const copy = new Uint8Array(chunk.byteLength);
          copy.set(chunk);
          state.chunks.push(copy);
        }
        state.totalBytes = nextTotal;
        return Effect.succeed(state);
      },
    ),
    Effect.map(({ chunks, totalBytes }): RawWebhookBodyReadResult => {
      if (totalBytes === 0) {
        return { kind: "ok", rawBody: new Uint8Array(0) };
      }
      if (chunks.length === 1) {
        return { kind: "ok", rawBody: chunks[0]! };
      }
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { kind: "ok", rawBody: combined };
    }),
    Effect.catch((error) =>
      Effect.succeed<RawWebhookBodyReadResult>(
        error === WEBHOOK_BODY_TOO_LARGE ? { kind: "too-large" } : { kind: "read-error" },
      ),
    ),
  );
}

function mapIngressSuccessToHttpResponse(
  result: WebhookIngressResult,
): HttpServerResponse.HttpServerResponse {
  switch (result.status) {
    case "dispatched":
      return jsonWebhookResponse(
        {
          accepted: true,
          status: "dispatched",
          deliveryId: result.deliveryId,
          receiptId: result.receipt.receiptId,
        },
        202,
      );
    case "duplicate":
      return jsonWebhookResponse(
        {
          accepted: true,
          status: "duplicate",
          deliveryId: result.deliveryId,
          receiptId: result.receipt.receiptId,
        },
        200,
      );
    case "filtered":
      return jsonWebhookResponse(
        {
          accepted: true,
          status: "filtered",
          deliveryId: result.deliveryId,
          receiptId: result.receipt.receiptId,
        },
        200,
      );
  }
}

function mapIngressErrorToHttpResponse(
  error: AutomationWebhookError,
): HttpServerResponse.HttpServerResponse {
  switch (error.code) {
    case "FEATURE_DISABLED":
      return jsonWebhookResponse(
        {
          error: "feature_disabled",
          message: "Automation webhooks are not enabled on this server build.",
        },
        403,
      );
    case "WEBHOOK_DISABLED":
      return jsonWebhookResponse(
        {
          error: "webhook_disabled",
          message: "Webhook is disabled.",
        },
        403,
      );
    case "WEBHOOK_NOT_FOUND":
      return jsonWebhookResponse(
        {
          error: "webhook_not_found",
          message: "Webhook was not found.",
        },
        404,
      );
    case "WEBHOOK_REVOKED":
      return jsonWebhookResponse(
        {
          error: "webhook_revoked",
          message: "Webhook has been revoked.",
        },
        410,
      );
    case "PAYLOAD_TOO_LARGE":
      return jsonWebhookResponse(
        {
          error: "payload_too_large",
          message: "Webhook payload exceeds the maximum allowed size.",
        },
        413,
        { Connection: "close" },
      );
    case "MISSING_HEADER":
    case "MALFORMED_HEADER":
    case "TIMESTAMP_OUT_OF_WINDOW":
    case "INVALID_SECRET":
    case "INVALID_SIGNATURE":
      return jsonWebhookResponse(
        {
          error: "unauthorized",
          message: "Webhook signature verification failed.",
        },
        401,
      );
    case "INVALID_JSON":
      return jsonWebhookResponse(
        {
          error: "invalid_json",
          message: "Webhook request body must be valid UTF-8 JSON.",
        },
        422,
      );
    case "INVALID_FILTER":
    case "INVALID_CONFIG":
      return jsonWebhookResponse(
        {
          error: "invalid_webhook_config",
          message: "Webhook configuration is invalid.",
        },
        400,
      );
    case "DISPATCH_FAILED":
    case "STORAGE_ERROR": {
      const safe = toServerUserErrorPayload(error, {
        preferGenericMessage: true,
        fallbackMessage: "Webhook delivery failed.",
      });
      return jsonWebhookResponse(
        {
          error: "internal_error",
          refId: safe.refId,
          message: safe.message,
        },
        500,
        { "X-Qooqi-Error-Ref": safe.refId },
      );
    }
  }
}

/**
 * Handles `POST /api/webhooks/ingress/:webhookId` without requiring a Qooqi browser
 * session cookie — external senders authenticate via raw-byte HMAC-SHA256 signature.
 */
export function handleAutomationWebhookHttpRequest(
  options: AutomationWebhookHttpRouteOptions = {},
) {
  return Effect.gen(function* () {
    // Step 1: Authoritative beta gate FIRST — refuse Stable with zero body reads or disk I/O.
    if (!isAutomationWebhookHttpRouteEnabled(options)) {
      return jsonWebhookResponse(
        {
          error: "feature_disabled",
          message: "Automation webhooks are not enabled on this server build.",
        },
        403,
      );
    }

    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method !== "POST") {
      return jsonWebhookResponse(
        {
          error: "method_not_allowed",
          message: "Only POST requests are accepted for webhook ingress.",
        },
        405,
        { Allow: "POST" },
      );
    }

    // Step 2: Optional AutomationWebhookService lookup (keeps legacy HTTP route stacks working).
    const serviceOption = yield* Effect.serviceOption(AutomationWebhookService);
    if (Option.isNone(serviceOption)) {
      return jsonWebhookResponse(
        {
          error: "webhook_not_found",
          message: "Automation webhook ingress is not available.",
        },
        404,
      );
    }
    const service = serviceOption.value;
    if (!service.enabled) {
      return jsonWebhookResponse(
        {
          error: "feature_disabled",
          message: "Automation webhooks are not enabled on this server build.",
        },
        403,
      );
    }

    // Step 3: Validate `:webhookId` strictly before reading body bytes or touching disk.
    const params = yield* HttpRouter.params;
    const rawWebhookId = params.webhookId ?? "";
    if (!Schema.is(AutomationWebhookId)(rawWebhookId)) {
      return jsonWebhookResponse(
        {
          error: "webhook_not_found",
          message: "Webhook was not found.",
        },
        404,
      );
    }

    // Step 4: Stream raw Uint8Array bytes with a hard <= 1 MiB ceiling (zero buffering DoS).
    const bodyResult = yield* readRawWebhookBody(request, options.maxBodyBytes);
    if (bodyResult.kind === "too-large") {
      return jsonWebhookResponse(
        {
          error: "payload_too_large",
          message: "Webhook payload exceeds the maximum allowed size.",
        },
        413,
        { Connection: "close" },
      );
    }
    if (bodyResult.kind === "read-error") {
      return jsonWebhookResponse(
        {
          error: "invalid_body",
          message: "Could not read webhook request body.",
        },
        400,
      );
    }

    // Step 5: Delegate raw bytes + headers directly to AutomationWebhookService.handleIngress
    // (verifying constant-time HMAC-SHA256 strictly BEFORE JSON.parse).
    return yield* service
      .handleIngress({
        webhookId: rawWebhookId,
        rawBody: bodyResult.rawBody,
        headers: normalizeWebhookHeaders(request.headers),
      })
      .pipe(
        Effect.map(mapIngressSuccessToHttpResponse),
        Effect.catch((error) =>
          Effect.succeed(
            error instanceof AutomationWebhookError
              ? mapIngressErrorToHttpResponse(error)
              : (() => {
                  const safe = toServerUserErrorPayload(error, {
                    preferGenericMessage: true,
                    fallbackMessage: "Webhook delivery failed.",
                  });
                  return jsonWebhookResponse(
                    {
                      error: "internal_error",
                      refId: safe.refId,
                      message: safe.message,
                    },
                    500,
                    { "X-Qooqi-Error-Ref": safe.refId },
                  );
                })(),
          ),
        ),
      );
  }).pipe(
    Effect.catchCause((cause) => {
      const safe = toServerUserErrorPayload(Cause.squash(cause), {
        preferGenericMessage: true,
        fallbackMessage: "Webhook delivery failed.",
      });
      return Effect.succeed(
        jsonWebhookResponse(
          {
            error: "internal_error",
            refId: safe.refId,
            message: safe.message,
          },
          500,
          { "X-Qooqi-Error-Ref": safe.refId },
        ),
      );
    }),
  );
}

/**
 * Creates the Effect HttpRouter layer mounting `POST /api/webhooks/ingress/:webhookId`.
 * `AutomationWebhookService` is resolved optionally via `Effect.serviceOption`, so route
 * stacks without the service continue working seamlessly.
 */
export function makeAutomationWebhookEffectRouteLayer(
  options: AutomationWebhookHttpRouteOptions = {},
) {
  return HttpRouter.add(
    "*",
    AUTOMATION_WEBHOOK_INGRESS_ROUTE_PATH,
    handleAutomationWebhookHttpRequest(options),
  );
}

export const automationWebhookEffectRouteLayer = makeAutomationWebhookEffectRouteLayer();
