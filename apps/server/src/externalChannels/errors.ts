// FILE: errors.ts
// Purpose: Tagged Effect error definitions for the headless External Channels subsystem.
// Layer: Server external channels

import { Data } from "effect";

export type ExternalChannelErrorCode =
  | "FEATURE_DISABLED"
  | "INVALID_CONFIG"
  | "HOST_PIN_VIOLATION"
  | "HOST_APPROVAL_FORBIDDEN"
  | "PAIRING_INVALID"
  | "PAIRING_EXPIRED"
  | "PAIRING_LOCKED_OUT"
  | "PAIRING_ALREADY_USED"
  | "UNAUTHORIZED_SENDER"
  | "CREDENTIAL_LIMIT_EXCEEDED"
  | "STORAGE_ERROR"
  | "TRANSPORT_ERROR"
  | "RATE_LIMITED"
  | "CHANNEL_NOT_FOUND"
  | "DISPATCH_ERROR";

export class ExternalChannelError extends Data.TaggedError("ExternalChannelError")<{
  readonly code: ExternalChannelErrorCode;
  readonly message: string;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}> {}
