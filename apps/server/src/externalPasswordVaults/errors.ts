// FILE: errors.ts
// Purpose: Structured tagged errors and no-length-leak / secret-scrubbing helpers for
//          external password manager vault connectors and blind autofill.
// Layer: Server external password vaults

import {
  EXTERNAL_VAULT_MAX_LENGTH_EXCEEDED_MESSAGE,
  type ExternalVaultErrorCode,
} from "@qooqi/contracts";
import { Data } from "effect";

import { redactRegisteredSecrets } from "../secrets/runtimeSecretRedaction.ts";

export type ExternalPasswordVaultErrorCode = ExternalVaultErrorCode;

/**
 * Fixed generic error message for `maxLength` refusal.
 * Never includes `secret.length`, `maxLength`, or any digits.
 */
export const MAX_LENGTH_EXCEEDED_ERROR_MESSAGE = EXTERNAL_VAULT_MAX_LENGTH_EXCEEDED_MESSAGE;

export class ExternalPasswordVaultError extends Data.TaggedError("ExternalPasswordVaultError")<{
  readonly code: ExternalPasswordVaultErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
  readonly cause?: unknown;
}> {}

/**
 * Constructs a fixed, zero-oracle `MAX_LENGTH_EXCEEDED` error with no details or length metadata.
 */
export function createMaxLengthExceededError(): ExternalPasswordVaultError {
  return new ExternalPasswordVaultError({
    code: "MAX_LENGTH_EXCEEDED",
    message: MAX_LENGTH_EXCEEDED_ERROR_MESSAGE,
  });
}

/**
 * Scrubs both process-registered runtime secrets and an optional explicit transient secret
 * (including short values below the global registry threshold) from diagnostic error text.
 */
export function scrubVaultDiagnosticText(text: string, transientSecret?: string): string {
  if (text.length === 0) return text;
  let scrubbed = redactRegisteredSecrets(text, "[redacted]");
  if (transientSecret !== undefined && transientSecret.length > 0) {
    scrubbed = scrubbed.replaceAll(transientSecret, "[redacted]");
    const encoded = encodeURIComponent(transientSecret);
    if (encoded !== transientSecret) {
      scrubbed = scrubbed.replaceAll(encoded, "[redacted]");
    }
  }
  return scrubbed;
}
