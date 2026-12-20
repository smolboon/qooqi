// FILE: webhookSignature.ts
// Purpose: Zero-trust constant-time HMAC-SHA256 webhook signature verification strictly BEFORE
//   JSON.parse over raw Uint8Array bytes, supporting Qooqi native headers and Standard Webhooks / Svix.
// Layer: Server automation webhooks security

import { createHmac, timingSafeEqual } from "node:crypto";

import {
  AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS,
  WebhookDeliveryId,
  type WebhookSignatureScheme,
} from "@qooqi/contracts";

export const QOOQI_WEBHOOK_SIGNATURE_HEADER = "x-qooqi-signature-256" as const;
export const QOOQI_WEBHOOK_TIMESTAMP_HEADER = "x-qooqi-timestamp" as const;
export const QOOQI_WEBHOOK_DELIVERY_ID_HEADER = "x-qooqi-delivery-id" as const;

export const STANDARD_WEBHOOK_ID_HEADER = "webhook-id" as const;
export const STANDARD_WEBHOOK_TIMESTAMP_HEADER = "webhook-timestamp" as const;
export const STANDARD_WEBHOOK_SIGNATURE_HEADER = "webhook-signature" as const;

export const STANDARD_WEBHOOK_SECRET_PREFIX = "whsec_" as const;

const MAX_SIGNATURE_TOKENS = 16;
const MAX_ACTIVE_SECRETS = 16;
const MAX_SIGNATURE_HEADER_LENGTH = 4_096;
const MAX_V1_BASE64_DIGEST_LENGTH = 48;
const SHA256_DIGEST_BYTES = 32;
const STRICT_TIMESTAMP_PATTERN = /^\d{1,12}$/;
const STRICT_DELIVERY_ID_PATTERN = /^[\x21-\x7e]{1,256}$/;
const STRICT_HEX_SHA256_PATTERN = /^sha256=([0-9a-fA-F]{64})$/;
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export type WebhookHeaderBag =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>;

export type WebhookSignatureErrorCode =
  | "MISSING_HEADER"
  | "MALFORMED_HEADER"
  | "TIMESTAMP_OUT_OF_WINDOW"
  | "INVALID_SECRET"
  | "INVALID_SIGNATURE";

export type WebhookSignatureVerificationResult =
  | {
      readonly ok: true;
      readonly scheme: WebhookSignatureScheme;
      readonly deliveryId: WebhookDeliveryId;
      readonly timestampSeconds: number;
      readonly matchedKeyIndex: number;
    }
  | {
      readonly ok: false;
      readonly code: WebhookSignatureErrorCode;
      readonly message: string;
    };

export interface WebhookSignatureVerificationInput {
  /** Exact raw HTTP body bytes. Never decoded or JSON-parsed before MAC verification. */
  readonly rawBody: Uint8Array;
  readonly headers: WebhookHeaderBag;
  readonly scheme: WebhookSignatureScheme;
  /** Active signing secret(s); multiple secrets enable zero-downtime key rotation. */
  readonly secrets: readonly string[];
  /** Injectable wall-clock time in milliseconds (defaults to `Date.now()`). */
  readonly nowMs?: number | undefined;
  /** Replay window in seconds, clamped to `[1, 300]` (defaults to `300`). */
  readonly replayWindowSeconds?: number | undefined;
}

function decodeStrictBase64(input: string): Buffer | null {
  if (input.length === 0 || !STRICT_BASE64_PATTERN.test(input)) {
    return null;
  }
  const remainder = input.length % 4;
  if (remainder === 1) {
    return null;
  }
  const padded = remainder === 0 ? input : input + "=".repeat(4 - remainder);
  const decoded = Buffer.from(padded, "base64");
  if (decoded.byteLength === 0) {
    return null;
  }
  // Reject non-canonical trailing bits or corrupted padding.
  if (decoded.toString("base64") !== padded) {
    return null;
  }
  return decoded;
}

/**
 * Decodes a Standard Webhooks / Svix secret (`whsec_<base64>` or raw base64) into raw key bytes.
 * Returns `null` if the secret is empty or malformed base64.
 */
export function decodeStandardWebhookSecret(secret: string): Buffer | null {
  if (typeof secret !== "string" || secret.length === 0) {
    return null;
  }
  const body = secret.startsWith(STANDARD_WEBHOOK_SECRET_PREFIX)
    ? secret.slice(STANDARD_WEBHOOK_SECRET_PREFIX.length)
    : secret;
  return decodeStrictBase64(body);
}

interface ExtractedHeader {
  readonly kind: "missing" | "ambiguous" | "present";
  readonly value?: string;
}

function finalizeHeaderMatches(
  matches: readonly string[],
  allowMultiSpaceJoin: boolean,
): ExtractedHeader {
  if (matches.length === 0) {
    return { kind: "missing" };
  }
  if (matches.length === 1) {
    return { kind: "present", value: matches[0]! };
  }
  if (allowMultiSpaceJoin) {
    return { kind: "present", value: matches.join(" ") };
  }
  // Multiple distinct values for a single-valued security header (e.g. timestamp/id)
  // are rejected to prevent HTTP header-smuggling ambiguity.
  const first = matches[0]!;
  if (matches.every((item) => item === first)) {
    return { kind: "present", value: first };
  }
  return { kind: "ambiguous" };
}

function extractThreeHeaders(
  headers: WebhookHeaderBag,
  sigName: string,
  tsName: string,
  idName: string,
): {
  readonly sig: ExtractedHeader;
  readonly ts: ExtractedHeader;
  readonly id: ExtractedHeader;
} {
  if (headers instanceof Headers) {
    const read = (name: string): ExtractedHeader => {
      const value = headers.get(name);
      return value === null ? { kind: "missing" } : { kind: "present", value };
    };
    return { sig: read(sigName), ts: read(tsName), id: read(idName) };
  }

  const sigMatches: string[] = [];
  const tsMatches: string[] = [];
  const idMatches: string[] = [];

  for (const [key, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const lower = key.toLowerCase();
    let target: string[] | null = null;
    if (lower === sigName) target = sigMatches;
    else if (lower === tsName) target = tsMatches;
    else if (lower === idName) target = idMatches;
    if (target === null) continue;

    if (typeof rawValue === "string") {
      target.push(rawValue);
    } else {
      for (const item of rawValue) {
        target.push(item);
      }
    }
  }

  return {
    sig: finalizeHeaderMatches(sigMatches, true),
    ts: finalizeHeaderMatches(tsMatches, false),
    id: finalizeHeaderMatches(idMatches, false),
  };
}

function parseTimestampAndCheckWindow(
  rawTimestamp: string,
  nowMs: number,
  replayWindowSeconds: number,
):
  | { readonly ok: true; readonly timestampSeconds: number }
  | { readonly ok: false; readonly code: WebhookSignatureErrorCode; readonly message: string } {
  const trimmed = rawTimestamp.trim();
  if (!STRICT_TIMESTAMP_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: "Webhook timestamp header must be a valid Unix epoch integer in seconds.",
    };
  }
  const timestampSeconds = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(timestampSeconds)) {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: "Webhook timestamp header is out of safe integer range.",
    };
  }
  const clampedWindow = Math.max(
    1,
    Math.min(Math.floor(replayWindowSeconds), AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS),
  );
  const nowSeconds = Math.floor(nowMs / 1_000);
  if (Math.abs(nowSeconds - timestampSeconds) > clampedWindow) {
    return {
      ok: false,
      code: "TIMESTAMP_OUT_OF_WINDOW",
      message: `Webhook timestamp exceeds the allowed ${clampedWindow}s replay window.`,
    };
  }
  return { ok: true, timestampSeconds };
}

function parseDeliveryId(
  rawDeliveryId: string,
  headerLabel: string,
):
  | { readonly ok: true; readonly deliveryId: WebhookDeliveryId }
  | { readonly ok: false; readonly code: WebhookSignatureErrorCode; readonly message: string } {
  const trimmed = rawDeliveryId.trim();
  if (!STRICT_DELIVERY_ID_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `Webhook header "${headerLabel}" is malformed.`,
    };
  }
  return { ok: true, deliveryId: WebhookDeliveryId.makeUnsafe(trimmed) };
}

function toRawBuffer(rawBody: Uint8Array): Buffer {
  return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
}

/**
 * Constant-time comparison across all active secret keys and provided candidate digests.
 * Evaluates every pair without early return to avoid key-index timing side channels.
 */
function matchDigestsConstantTime(
  keyBuffers: readonly Buffer[],
  signedPrefix: Buffer,
  rawBodyBuffer: Buffer,
  candidateDigests: readonly Buffer[],
): number {
  let matchedIndex = -1;
  for (let keyIndex = 0; keyIndex < keyBuffers.length; keyIndex += 1) {
    const key = keyBuffers[keyIndex]!;
    const expected = createHmac("sha256", key).update(signedPrefix).update(rawBodyBuffer).digest();
    for (const candidate of candidateDigests) {
      if (candidate.byteLength !== SHA256_DIGEST_BYTES) continue;
      if (timingSafeEqual(expected, candidate) && matchedIndex === -1) {
        matchedIndex = keyIndex;
      }
    }
  }
  return matchedIndex;
}

function verifyQooqiNativeSignature(
  input: WebhookSignatureVerificationInput,
  rawBodyBuffer: Buffer,
  nowMs: number,
  replayWindowSeconds: number,
): WebhookSignatureVerificationResult {
  const {
    sig: sigHeader,
    ts: tsHeader,
    id: idHeader,
  } = extractThreeHeaders(
    input.headers,
    QOOQI_WEBHOOK_SIGNATURE_HEADER,
    QOOQI_WEBHOOK_TIMESTAMP_HEADER,
    QOOQI_WEBHOOK_DELIVERY_ID_HEADER,
  );
  if (sigHeader.kind === "missing") {
    return {
      ok: false,
      code: "MISSING_HEADER",
      message: `Missing required header "${QOOQI_WEBHOOK_SIGNATURE_HEADER}".`,
    };
  }
  if (tsHeader.kind === "missing") {
    return {
      ok: false,
      code: "MISSING_HEADER",
      message: `Missing required header "${QOOQI_WEBHOOK_TIMESTAMP_HEADER}".`,
    };
  }
  if (tsHeader.kind === "ambiguous") {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `Conflicting duplicate "${QOOQI_WEBHOOK_TIMESTAMP_HEADER}" headers.`,
    };
  }
  if (idHeader.kind === "missing") {
    return {
      ok: false,
      code: "MISSING_HEADER",
      message: `Missing required header "${QOOQI_WEBHOOK_DELIVERY_ID_HEADER}".`,
    };
  }
  if (idHeader.kind === "ambiguous") {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `Conflicting duplicate "${QOOQI_WEBHOOK_DELIVERY_ID_HEADER}" headers.`,
    };
  }

  const parsedTs = parseTimestampAndCheckWindow(tsHeader.value!, nowMs, replayWindowSeconds);
  if (!parsedTs.ok) return parsedTs;

  const parsedId = parseDeliveryId(idHeader.value!, QOOQI_WEBHOOK_DELIVERY_ID_HEADER);
  if (!parsedId.ok) return parsedId;

  if (sigHeader.value!.length > MAX_SIGNATURE_HEADER_LENGTH) {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `Header "${QOOQI_WEBHOOK_SIGNATURE_HEADER}" exceeds maximum allowed length.`,
    };
  }
  const tokens = sigHeader.value!.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > MAX_SIGNATURE_TOKENS) {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `Malformed "${QOOQI_WEBHOOK_SIGNATURE_HEADER}" header.`,
    };
  }

  const candidateDigests: Buffer[] = [];
  for (const token of tokens) {
    const match = STRICT_HEX_SHA256_PATTERN.exec(token);
    if (!match) {
      return {
        ok: false,
        code: "MALFORMED_HEADER",
        message: `Malformed "${QOOQI_WEBHOOK_SIGNATURE_HEADER}" token; expected sha256=<64-hex>.`,
      };
    }
    const digest = Buffer.from(match[1]!, "hex");
    if (digest.byteLength !== SHA256_DIGEST_BYTES) {
      return {
        ok: false,
        code: "MALFORMED_HEADER",
        message: `Invalid SHA-256 digest length in "${QOOQI_WEBHOOK_SIGNATURE_HEADER}".`,
      };
    }
    candidateDigests.push(digest);
  }

  const keyBuffers: Buffer[] = [];
  for (const secret of input.secrets.slice(0, MAX_ACTIVE_SECRETS)) {
    if (typeof secret === "string" && secret.length > 0) {
      keyBuffers.push(Buffer.from(secret, "utf8"));
    }
  }
  if (keyBuffers.length === 0) {
    return {
      ok: false,
      code: "INVALID_SECRET",
      message: "No valid webhook signing secret is configured.",
    };
  }

  const signedPrefix = Buffer.from(`${parsedTs.timestampSeconds}.${parsedId.deliveryId}.`, "utf8");
  const matchedKeyIndex = matchDigestsConstantTime(
    keyBuffers,
    signedPrefix,
    rawBodyBuffer,
    candidateDigests,
  );
  if (matchedKeyIndex === -1) {
    return {
      ok: false,
      code: "INVALID_SIGNATURE",
      message: "Webhook signature verification failed.",
    };
  }

  return {
    ok: true,
    scheme: "qooqi-hmac-sha256",
    deliveryId: parsedId.deliveryId,
    timestampSeconds: parsedTs.timestampSeconds,
    matchedKeyIndex,
  };
}

function verifyStandardWebhooksSignature(
  input: WebhookSignatureVerificationInput,
  rawBodyBuffer: Buffer,
  nowMs: number,
  replayWindowSeconds: number,
): WebhookSignatureVerificationResult {
  const {
    sig: sigHeader,
    ts: tsHeader,
    id: idHeader,
  } = extractThreeHeaders(
    input.headers,
    STANDARD_WEBHOOK_SIGNATURE_HEADER,
    STANDARD_WEBHOOK_TIMESTAMP_HEADER,
    STANDARD_WEBHOOK_ID_HEADER,
  );
  if (idHeader.kind === "missing") {
    return {
      ok: false,
      code: "MISSING_HEADER",
      message: `Missing required header "${STANDARD_WEBHOOK_ID_HEADER}".`,
    };
  }
  if (idHeader.kind === "ambiguous") {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `Conflicting duplicate "${STANDARD_WEBHOOK_ID_HEADER}" headers.`,
    };
  }
  if (tsHeader.kind === "missing") {
    return {
      ok: false,
      code: "MISSING_HEADER",
      message: `Missing required header "${STANDARD_WEBHOOK_TIMESTAMP_HEADER}".`,
    };
  }
  if (tsHeader.kind === "ambiguous") {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `Conflicting duplicate "${STANDARD_WEBHOOK_TIMESTAMP_HEADER}" headers.`,
    };
  }
  if (sigHeader.kind === "missing") {
    return {
      ok: false,
      code: "MISSING_HEADER",
      message: `Missing required header "${STANDARD_WEBHOOK_SIGNATURE_HEADER}".`,
    };
  }

  const parsedTs = parseTimestampAndCheckWindow(tsHeader.value!, nowMs, replayWindowSeconds);
  if (!parsedTs.ok) return parsedTs;

  const parsedId = parseDeliveryId(idHeader.value!, STANDARD_WEBHOOK_ID_HEADER);
  if (!parsedId.ok) return parsedId;

  if (sigHeader.value!.length > MAX_SIGNATURE_HEADER_LENGTH) {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `Header "${STANDARD_WEBHOOK_SIGNATURE_HEADER}" exceeds maximum allowed length.`,
    };
  }
  const tokens = sigHeader.value!.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > MAX_SIGNATURE_TOKENS) {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `Malformed "${STANDARD_WEBHOOK_SIGNATURE_HEADER}" header.`,
    };
  }

  const candidateDigests: Buffer[] = [];
  for (const token of tokens) {
    const commaIndex = token.indexOf(",");
    if (commaIndex <= 0 || commaIndex === token.length - 1) {
      return {
        ok: false,
        code: "MALFORMED_HEADER",
        message: `Malformed "${STANDARD_WEBHOOK_SIGNATURE_HEADER}" token.`,
      };
    }
    const version = token.slice(0, commaIndex);
    const sigValue = token.slice(commaIndex + 1);
    // Per Standard Webhooks v1 spec, ignore unrecognized versions while verifying v1 signatures.
    if (version !== "v1") {
      continue;
    }
    if (sigValue.length > MAX_V1_BASE64_DIGEST_LENGTH) {
      return {
        ok: false,
        code: "MALFORMED_HEADER",
        message: `Malformed v1 signature digest in "${STANDARD_WEBHOOK_SIGNATURE_HEADER}".`,
      };
    }
    const digest = decodeStrictBase64(sigValue);
    if (!digest || digest.byteLength !== SHA256_DIGEST_BYTES) {
      return {
        ok: false,
        code: "MALFORMED_HEADER",
        message: `Malformed v1 signature digest in "${STANDARD_WEBHOOK_SIGNATURE_HEADER}".`,
      };
    }
    candidateDigests.push(digest);
  }

  if (candidateDigests.length === 0) {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: `No valid v1 signatures found in "${STANDARD_WEBHOOK_SIGNATURE_HEADER}".`,
    };
  }

  const keyBuffers: Buffer[] = [];
  for (const secret of input.secrets.slice(0, MAX_ACTIVE_SECRETS)) {
    const decoded = decodeStandardWebhookSecret(secret);
    if (decoded !== null) {
      keyBuffers.push(decoded);
    }
  }
  if (keyBuffers.length === 0) {
    return {
      ok: false,
      code: "INVALID_SECRET",
      message: "No valid Standard Webhooks signing secret is configured.",
    };
  }

  // Standard Webhooks v1 signed content: `${webhook-id}.${webhook-timestamp}.${raw_body}`
  const signedPrefix = Buffer.from(`${parsedId.deliveryId}.${parsedTs.timestampSeconds}.`, "utf8");
  const matchedKeyIndex = matchDigestsConstantTime(
    keyBuffers,
    signedPrefix,
    rawBodyBuffer,
    candidateDigests,
  );
  if (matchedKeyIndex === -1) {
    return {
      ok: false,
      code: "INVALID_SIGNATURE",
      message: "Standard Webhooks signature verification failed.",
    };
  }

  return {
    ok: true,
    scheme: "standard-webhooks",
    deliveryId: parsedId.deliveryId,
    timestampSeconds: parsedTs.timestampSeconds,
    matchedKeyIndex,
  };
}

/**
 * Verifies an inbound webhook request's cryptographic HMAC-SHA256 signature and replay window
 * strictly over raw bytes BEFORE any JSON parsing occurs.
 */
export function verifyWebhookSignature(
  input: WebhookSignatureVerificationInput,
): WebhookSignatureVerificationResult {
  if (!(input.rawBody instanceof Uint8Array)) {
    return {
      ok: false,
      code: "MALFORMED_HEADER",
      message: "Raw webhook body must be a Uint8Array.",
    };
  }
  const rawBodyBuffer = toRawBuffer(input.rawBody);
  const nowMs = input.nowMs ?? Date.now();
  const replayWindowSeconds = input.replayWindowSeconds ?? AUTOMATION_WEBHOOK_REPLAY_WINDOW_SECONDS;

  if (input.scheme === "standard-webhooks") {
    return verifyStandardWebhooksSignature(input, rawBodyBuffer, nowMs, replayWindowSeconds);
  }
  return verifyQooqiNativeSignature(input, rawBodyBuffer, nowMs, replayWindowSeconds);
}

/** Computes canonical Qooqi native HMAC-SHA256 webhook headers over exact raw bytes. */
export function signQooqiWebhook(input: {
  readonly rawBody: Uint8Array;
  readonly secret: string;
  readonly timestampSeconds: number;
  readonly deliveryId: string;
}): {
  readonly signature: string;
  readonly headers: Record<string, string>;
} {
  const rawBodyBuffer = toRawBuffer(input.rawBody);
  const signedPrefix = Buffer.from(`${input.timestampSeconds}.${input.deliveryId}.`, "utf8");
  const digestHex = createHmac("sha256", Buffer.from(input.secret, "utf8"))
    .update(signedPrefix)
    .update(rawBodyBuffer)
    .digest("hex");
  const signature = `sha256=${digestHex}`;
  return {
    signature,
    headers: {
      [QOOQI_WEBHOOK_SIGNATURE_HEADER]: signature,
      [QOOQI_WEBHOOK_TIMESTAMP_HEADER]: String(input.timestampSeconds),
      [QOOQI_WEBHOOK_DELIVERY_ID_HEADER]: input.deliveryId,
    },
  };
}

/** Computes Standard Webhooks / Svix v1 HMAC-SHA256 headers over exact raw bytes. */
export function signStandardWebhook(input: {
  readonly rawBody: Uint8Array;
  readonly secret: string;
  readonly timestampSeconds: number;
  readonly webhookId: string;
}): {
  readonly signature: string;
  readonly headers: Record<string, string>;
} {
  const key = decodeStandardWebhookSecret(input.secret);
  if (!key) {
    throw new Error("Invalid Standard Webhooks signing secret.");
  }
  const rawBodyBuffer = toRawBuffer(input.rawBody);
  const signedPrefix = Buffer.from(`${input.webhookId}.${input.timestampSeconds}.`, "utf8");
  const digestBase64 = createHmac("sha256", key)
    .update(signedPrefix)
    .update(rawBodyBuffer)
    .digest("base64");
  const signature = `v1,${digestBase64}`;
  return {
    signature,
    headers: {
      [STANDARD_WEBHOOK_ID_HEADER]: input.webhookId,
      [STANDARD_WEBHOOK_TIMESTAMP_HEADER]: String(input.timestampSeconds),
      [STANDARD_WEBHOOK_SIGNATURE_HEADER]: signature,
    },
  };
}
