// FILE: automationWebhooks.ts
// Purpose: Cross-process Effect Schema contracts for zero-trust signed inbound automation
//   webhooks, RFC 6901 JSON Pointer filter rules, delivery receipts, and stateless relay codes.
// Layer: Shared contracts (schema & pure validation helpers only; zero runtime orchestration)

import { Schema } from "effect";

import {
  AutomationId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas";
import { RuntimeMode } from "./orchestration";

/** Pre-release feature gate key for host-side automation webhooks (refused on Stable). */
export const AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY = "automationWebhooks" as const;

/** Maximum number of JSON Pointer filter rules allowed on a single webhook configuration. */
export const AUTOMATION_WEBHOOK_MAX_FILTER_RULES = 128;

/** Maximum length of a single RFC 6901 JSON Pointer string. */
export const AUTOMATION_WEBHOOK_MAX_POINTER_LENGTH = 512;

/** Maximum depth (segment count) of a single RFC 6901 JSON Pointer. */
export const AUTOMATION_WEBHOOK_MAX_POINTER_SEGMENTS = 64;

/** Maximum number of candidate scalar values in a single `in` filter rule. */
export const AUTOMATION_WEBHOOK_MAX_IN_VALUES = 64;

/** Maximum length of any single string operand inside a filter rule. */
export const AUTOMATION_WEBHOOK_MAX_FILTER_VALUE_LENGTH = 1_024;

/** Hard upper bound on inbound webhook HTTP raw body size (1 MiB). */
export const AUTOMATION_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

/** Raw body byte threshold above which payloads spill to an isolated 0600 file on disk (60 KiB). */
export const AUTOMATION_WEBHOOK_SPILLOVER_THRESHOLD_BYTES = 60 * 1024;

/** Maximum UTF-8 bytes included in an inline preview when a payload spills over to disk (4 KiB). */
export const AUTOMATION_WEBHOOK_PREVIEW_MAX_BYTES = 4 * 1024;

/** Maximum tolerated clock skew / replay window in seconds (5 minutes). */
export const AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS = 300;

/** Delivery deduplication retention window in seconds (7 days). */
export const AUTOMATION_WEBHOOK_DEDUP_RETENTION_SECONDS = 7 * 24 * 60 * 60;

/** Delivery deduplication retention window in milliseconds (7 days). */
export const AUTOMATION_WEBHOOK_DEDUP_RETENTION_MS =
  AUTOMATION_WEBHOOK_DEDUP_RETENTION_SECONDS * 1_000;

/** Safe default execution mode for webhook-triggered automations. */
export const AUTOMATION_WEBHOOK_DEFAULT_RUNTIME_MODE: RuntimeMode = "approval-required";

/** Safe default worktree isolation flag for webhook-triggered automations. */
export const AUTOMATION_WEBHOOK_DEFAULT_USE_WORKTREE = true;

/** Prototype-chain property names strictly forbidden in JSON Pointer traversal. */
export const AUTOMATION_WEBHOOK_FORBIDDEN_POINTER_SEGMENTS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** URL-safe route identifier format accepted by the stateless webhook relay. */
export const WEBHOOK_ROUTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/;

/** Filename-safe identifier format for webhook IDs and receipt IDs. */
const WEBHOOK_SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Visible ASCII delivery ID pattern (no spaces or control characters). */
const WEBHOOK_DELIVERY_ID_PATTERN = /^[\x21-\x7e]{1,256}$/;

const WEBHOOK_ISO_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

const WebhookIsoDateTime = IsoDateTime.check(Schema.isPattern(WEBHOOK_ISO_DATETIME_PATTERN));

/** Validates a webhook relay `routeId` format (4-128 URL-safe chars, no path/traversal chars). */
export function isValidWebhookRouteId(value: string): boolean {
  return WEBHOOK_ROUTE_ID_PATTERN.test(value);
}

/**
 * Unescapes a single RFC 6901 JSON Pointer reference token (`~1` -> `/`, `~0` -> `~`).
 * Per RFC 6901 §4, `~1` MUST be decoded before `~0` so `~01` decodes to `~1`, not `/`.
 */
export function unescapeRfc6901Segment(rawSegment: string): string {
  if (!rawSegment.includes("~")) return rawSegment;
  return rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * Validates strict RFC 6901 JSON Pointer syntax and rejects prototype-pollution segments
 * (`__proto__`, `constructor`, `prototype`), invalid `~` escapes, control characters,
 * and excessive depth/length.
 */
export function isValidRfc6901JsonPointer(pointer: string): boolean {
  const len = pointer.length;
  if (len > AUTOMATION_WEBHOOK_MAX_POINTER_LENGTH) return false;
  if (len === 0) return true;
  if (pointer.charCodeAt(0) !== 0x2f) return false;

  let segments = 1;
  let segStart = 1;
  let hasTilde = false;

  for (let index = 1; index <= len; index += 1) {
    if (index === len || pointer.charCodeAt(index) === 0x2f) {
      const segLen = index - segStart;
      if (hasTilde) {
        const decoded = unescapeRfc6901Segment(pointer.slice(segStart, index));
        if (AUTOMATION_WEBHOOK_FORBIDDEN_POINTER_SEGMENTS.has(decoded)) {
          return false;
        }
        hasTilde = false;
      } else if (segLen === 9 || segLen === 11) {
        if (AUTOMATION_WEBHOOK_FORBIDDEN_POINTER_SEGMENTS.has(pointer.slice(segStart, index))) {
          return false;
        }
      }
      if (index < len) {
        segments += 1;
        if (segments > AUTOMATION_WEBHOOK_MAX_POINTER_SEGMENTS) return false;
        segStart = index + 1;
      }
      continue;
    }

    const code = pointer.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
    if (code === 0x7e) {
      const nextCode = index + 1 < len ? pointer.charCodeAt(index + 1) : -1;
      if (nextCode !== 0x30 && nextCode !== 0x31) {
        return false;
      }
      hasTilde = true;
      index += 1;
    }
  }

  return true;
}

export const AutomationWebhookId = TrimmedNonEmptyString.check(
  Schema.isPattern(WEBHOOK_SAFE_ID_PATTERN),
).pipe(Schema.brand("AutomationWebhookId"));
export type AutomationWebhookId = typeof AutomationWebhookId.Type;

export const WebhookRouteId = TrimmedNonEmptyString.check(
  Schema.isPattern(WEBHOOK_ROUTE_ID_PATTERN),
).pipe(Schema.brand("WebhookRouteId"));
export type WebhookRouteId = typeof WebhookRouteId.Type;

export const WebhookDeliveryId = TrimmedNonEmptyString.check(
  Schema.isPattern(WEBHOOK_DELIVERY_ID_PATTERN),
).pipe(Schema.brand("WebhookDeliveryId"));
export type WebhookDeliveryId = typeof WebhookDeliveryId.Type;

export const WebhookReceiptId = TrimmedNonEmptyString.check(
  Schema.isPattern(WEBHOOK_SAFE_ID_PATTERN),
).pipe(Schema.brand("WebhookReceiptId"));
export type WebhookReceiptId = typeof WebhookReceiptId.Type;

export const WebhookSignatureScheme = Schema.Literals(["qooqi-hmac-sha256", "standard-webhooks"]);
export type WebhookSignatureScheme = typeof WebhookSignatureScheme.Type;

export const WebhookFilterOperator = Schema.Literals([
  "equals",
  "notEquals",
  "in",
  "exists",
  "prefix",
  "contains",
]);
export type WebhookFilterOperator = typeof WebhookFilterOperator.Type;

export const Rfc6901JsonPointer = Schema.String.check(
  Schema.isMaxLength(AUTOMATION_WEBHOOK_MAX_POINTER_LENGTH),
  Schema.makeFilter(isValidRfc6901JsonPointer),
);
export type Rfc6901JsonPointer = typeof Rfc6901JsonPointer.Type;

export const WebhookFilterScalar = Schema.Union([
  Schema.String.check(Schema.isMaxLength(AUTOMATION_WEBHOOK_MAX_FILTER_VALUE_LENGTH)),
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
]);
export type WebhookFilterScalar = typeof WebhookFilterScalar.Type;

export const WebhookJsonPointerFilterRule = Schema.Union([
  Schema.Struct({
    pointer: Rfc6901JsonPointer,
    operator: Schema.Literal("equals"),
    value: WebhookFilterScalar,
  }),
  Schema.Struct({
    pointer: Rfc6901JsonPointer,
    operator: Schema.Literal("notEquals"),
    value: WebhookFilterScalar,
  }),
  Schema.Struct({
    pointer: Rfc6901JsonPointer,
    operator: Schema.Literal("in"),
    values: Schema.Array(WebhookFilterScalar).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(AUTOMATION_WEBHOOK_MAX_IN_VALUES),
    ),
  }),
  Schema.Struct({
    pointer: Rfc6901JsonPointer,
    operator: Schema.Literal("exists"),
    expected: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  }),
  Schema.Struct({
    pointer: Rfc6901JsonPointer,
    operator: Schema.Literal("prefix"),
    value: Schema.String.check(Schema.isMaxLength(AUTOMATION_WEBHOOK_MAX_FILTER_VALUE_LENGTH)),
  }),
  Schema.Struct({
    pointer: Rfc6901JsonPointer,
    operator: Schema.Literal("contains"),
    value: WebhookFilterScalar,
  }),
]);
export type WebhookJsonPointerFilterRule = typeof WebhookJsonPointerFilterRule.Type;

export const WebhookJsonPointerFilterRules = Schema.Array(WebhookJsonPointerFilterRule).check(
  Schema.isMaxLength(AUTOMATION_WEBHOOK_MAX_FILTER_RULES),
);
export type WebhookJsonPointerFilterRules = typeof WebhookJsonPointerFilterRules.Type;

export const WebhookFilterMatchMode = Schema.Literals(["all", "any"]);
export type WebhookFilterMatchMode = typeof WebhookFilterMatchMode.Type;

export const WebhookJsonPointerFilter = Schema.Struct({
  match: WebhookFilterMatchMode.pipe(Schema.withDecodingDefault(() => "all" as const)),
  rules: WebhookJsonPointerFilterRules,
});
export type WebhookJsonPointerFilter = typeof WebhookJsonPointerFilter.Type;

export const DEFAULT_WEBHOOK_JSON_POINTER_FILTER: WebhookJsonPointerFilter = {
  match: "all",
  rules: [],
};

export const AutomationWebhookConfig = Schema.Struct({
  id: AutomationWebhookId,
  automationId: AutomationId,
  projectId: ProjectId,
  routeId: WebhookRouteId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  signatureScheme: WebhookSignatureScheme.pipe(
    Schema.withDecodingDefault(() => "qooqi-hmac-sha256" as const),
  ),
  /** Opaque host-side reference into the isolated 0600 webhook secret store (never raw secret). */
  signingSecretRef: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  filter: WebhookJsonPointerFilter.pipe(
    Schema.withDecodingDefault(() => DEFAULT_WEBHOOK_JSON_POINTER_FILTER),
  ),
  runtimeMode: RuntimeMode.pipe(
    Schema.withDecodingDefault(() => AUTOMATION_WEBHOOK_DEFAULT_RUNTIME_MODE),
  ),
  useWorktree: Schema.Boolean.pipe(
    Schema.withDecodingDefault(() => AUTOMATION_WEBHOOK_DEFAULT_USE_WORKTREE),
  ),
  replayWindowSeconds: PositiveInt.check(
    Schema.isLessThanOrEqualTo(AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS),
  ).pipe(Schema.withDecodingDefault(() => AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS)),
  maxBodyBytes: PositiveInt.check(
    Schema.isLessThanOrEqualTo(AUTOMATION_WEBHOOK_MAX_BODY_BYTES),
  ).pipe(Schema.withDecodingDefault(() => AUTOMATION_WEBHOOK_MAX_BODY_BYTES)),
  createdAt: WebhookIsoDateTime,
  updatedAt: WebhookIsoDateTime,
  revokedAt: Schema.NullOr(WebhookIsoDateTime).pipe(Schema.withDecodingDefault(() => null)),
});
export type AutomationWebhookConfig = typeof AutomationWebhookConfig.Type;

export const WebhookDeliveryOutcome = Schema.Literals([
  "dispatched",
  "filtered",
  "duplicate",
  "rejected",
]);
export type WebhookDeliveryOutcome = typeof WebhookDeliveryOutcome.Type;

export const WebhookDeliveryReceipt = Schema.Struct({
  receiptId: WebhookReceiptId,
  webhookId: AutomationWebhookId,
  deliveryId: WebhookDeliveryId,
  signatureScheme: WebhookSignatureScheme,
  outcome: WebhookDeliveryOutcome,
  payloadBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(AUTOMATION_WEBHOOK_MAX_BODY_BYTES)),
  spilledOver: Schema.Boolean,
  spilloverPath: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(1_024))),
  payloadSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  receivedAt: WebhookIsoDateTime,
  expiresAt: WebhookIsoDateTime,
});
export type WebhookDeliveryReceipt = typeof WebhookDeliveryReceipt.Type;

/** Standardized HTTP status codes produced or forwarded by the stateless webhook relay. */
export const WEBHOOK_RELAY_HTTP_STATUS = {
  OK: 200,
  ACCEPTED: 202,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  GONE: 410,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UNPROCESSABLE_ENTITY: 422,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
} as const;

export const WebhookRelayStatusCode = Schema.Literals([
  200, 202, 204, 400, 401, 403, 404, 409, 410, 413, 415, 422, 429, 500, 502, 503, 504,
]);
export type WebhookRelayStatusCode = typeof WebhookRelayStatusCode.Type;

export const WebhookRelayErrorCode = Schema.Literals([
  "invalid_route_id",
  "payload_too_large",
  "route_not_found",
  "route_revoked",
  "host_offline",
  "upstream_error",
  "feature_disabled",
]);
export type WebhookRelayErrorCode = typeof WebhookRelayErrorCode.Type;

export const WebhookRelayErrorBody = Schema.Struct({
  error: WebhookRelayErrorCode,
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  retryAfterSeconds: Schema.optional(PositiveInt),
});
export type WebhookRelayErrorBody = typeof WebhookRelayErrorBody.Type;

export const WebhookRelayForwardResponse = Schema.Struct({
  accepted: Schema.Boolean,
  status: Schema.Literals(["dispatched", "filtered", "duplicate", "forwarded"]),
  deliveryId: Schema.optional(WebhookDeliveryId),
  receiptId: Schema.optional(WebhookReceiptId),
});
export type WebhookRelayForwardResponse = typeof WebhookRelayForwardResponse.Type;
