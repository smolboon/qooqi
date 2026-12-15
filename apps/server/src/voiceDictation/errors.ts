// FILE: errors.ts
// Purpose: Tagged Effect error definitions for the decoupled offline voice dictation subsystem.
// Layer: Server voice dictation

import type { VoiceDictationAttemptSummary, VoiceDictationProviderKind } from "@qooqi/contracts";
import { Data } from "effect";

export type VoiceDictationErrorCode =
  | "FEATURE_DISABLED"
  | "INVALID_CONFIG"
  | "INVALID_AUDIO"
  | "HOST_PIN_VIOLATION"
  | "PRIVATE_ADDRESS_BLOCKED"
  | "REDIRECT_BLOCKED"
  | "MODEL_NOT_FOUND"
  | "MODEL_NOT_INSTALLED"
  | "MODEL_TOO_LARGE"
  | "CHECKSUM_MISMATCH"
  | "STORAGE_ERROR"
  | "RUNTIME_UNAVAILABLE"
  | "WORKER_SPAWN_ERROR"
  | "WORKER_PROTOCOL_ERROR"
  | "WORKER_TIMEOUT"
  | "WORKER_CRASHED"
  | "PROVIDER_UNCONFIGURED"
  | "PROVIDER_AUTH_ERROR"
  | "PROVIDER_RATE_LIMITED"
  | "PROVIDER_HTTP_ERROR"
  | "PROVIDER_TIMEOUT"
  | "NETWORK_ERROR"
  | "CAPACITY_EXCEEDED"
  | "ABORTED"
  | "ALL_PROVIDERS_FAILED";

export class VoiceDictationError extends Data.TaggedError("VoiceDictationError")<{
  readonly code: VoiceDictationErrorCode;
  readonly message: string;
  readonly provider?: VoiceDictationProviderKind;
  readonly statusCode?: number;
  readonly retryable?: boolean;
  readonly attempts?: readonly VoiceDictationAttemptSummary[];
  readonly cause?: unknown;
}> {}
