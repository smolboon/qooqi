// FILE: blindAutofillGuard.ts
// Purpose: Enforces pre-fetch origin verification, runtime secret registration, no-length-leak
//          maxLength checks, and secret-free outcomes around caller-supplied blind autofill callbacks.
// Layer: Server external password vaults security guard

import {
  BlindAutofillFilledOutcome,
  BlindAutofillRequest,
  ExternalVaultConfig,
  type BlindAutofillRequestInput,
  type ExternalVaultConfigInput,
} from "@qooqi/contracts";
import { Schema } from "effect";

import { registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import {
  createExternalPasswordVaultsDisabledError,
  isExternalPasswordVaultsBetaEnabled,
  type ExternalPasswordVaultDesktopFlavor,
} from "./betaGate.ts";
import type { ExternalVaultConnector } from "./connectorTypes.ts";
import {
  createMaxLengthExceededError,
  ExternalPasswordVaultError,
  scrubVaultDiagnosticText,
} from "./errors.ts";
import { matchAnyItemOrigin, parseStrictOrigin } from "./originMatcher.ts";

/**
 * Caller-supplied blind credential injector (for example, a CDP input-fill handler).
 * Receives the transient secret inside a guarded scope; any return value is ignored.
 */
export type BlindAutofillApplySecret = (secret: string) => Promise<void> | void;

export interface ExecuteBlindAutofillInput {
  readonly connector: ExternalVaultConnector;
  readonly config: ExternalVaultConfigInput;
  readonly request: BlindAutofillRequestInput;
  readonly applySecret: BlindAutofillApplySecret;
  readonly desktopFlavor?: ExternalPasswordVaultDesktopFlavor | undefined;
  readonly enabled?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Executes a guarded blind autofill sequence:
 * 1. Authoritatively enforces the `externalPasswordVaults` Stable beta gate (0 CLI spawns on Stable).
 * 2. Validates `config`, `request`, and strict `targetOrigin` BEFORE spawning any CLI.
 * 3. Reads item metadata ONLY and verifies `targetOrigin` matches allowed item origins BEFORE
 *    fetching the secret.
 * 4. Fetches the transient secret, registers it immediately with `registerSecretValue()`,
 *    re-verifies freshly observed origins (TOCTOU guard), and enforces the no-length-leak
 *    `maxLength` check.
 * 5. Invokes `applySecret(secret)` inside a secret-scrubbed error boundary and returns strictly
 *    `{ filled: true, itemId, origin }` — NEVER exposing the raw secret string.
 */
export async function executeBlindAutofill(
  input: ExecuteBlindAutofillInput,
): Promise<BlindAutofillFilledOutcome> {
  // Strictly monotonic: callers may disable the feature, never override a Stable refusal.
  const enabled =
    isExternalPasswordVaultsBetaEnabled(input.desktopFlavor) && (input.enabled ?? true);
  if (!enabled) {
    throw createExternalPasswordVaultsDisabledError();
  }

  let config: ExternalVaultConfig;
  try {
    config = Schema.decodeUnknownSync(ExternalVaultConfig)(input.config);
  } catch (cause) {
    throw new ExternalPasswordVaultError({
      code: "INVALID_CONFIG",
      message: "Invalid external password vault configuration.",
      cause,
    });
  }

  if (input.connector.provider !== config.provider) {
    throw new ExternalPasswordVaultError({
      code: "INVALID_CONFIG",
      message: `Connector provider "${input.connector.provider}" does not match config provider "${config.provider}".`,
    });
  }

  let request: BlindAutofillRequest;
  try {
    request = Schema.decodeUnknownSync(BlindAutofillRequest)(input.request);
  } catch (cause) {
    throw new ExternalPasswordVaultError({
      code: "INVALID_INPUT",
      message: "Invalid blind autofill request.",
      cause,
    });
  }

  // Requests may only narrow (never weaken) the vault config's origin/loopback security policy.
  const allowLoopbackHttp = config.allowLoopbackHttp && (request.allowLoopbackHttp ?? true);
  const originMatchMode =
    config.originMatchMode === "exact" || request.originMatchMode === "exact"
      ? "exact"
      : "same-registrable-domain";

  // Validate target origin up front before spawning any vault CLI.
  const parsedTarget = parseStrictOrigin(request.targetOrigin, { allowLoopbackHttp });
  if (!parsedTarget.ok) {
    throw new ExternalPasswordVaultError({
      code: "INVALID_ORIGIN",
      message: parsedTarget.message,
      details: { reason: parsedTarget.reason },
    });
  }

  // Step 1: Read metadata ONLY and verify origin BEFORE fetching any secret!
  const summary = await input.connector.getItemSummary(config, request.itemId, input.signal);
  if (summary === null) {
    throw new ExternalPasswordVaultError({
      code: "ITEM_NOT_FOUND",
      message: "Requested item was not found in the configured dedicated vault.",
    });
  }

  const preFetchMatch = matchAnyItemOrigin(summary.origins, request.targetOrigin, {
    mode: originMatchMode,
    allowLoopbackHttp,
  });
  if (!preFetchMatch.matched) {
    throw new ExternalPasswordVaultError({
      code: "ORIGIN_MISMATCH",
      message: preFetchMatch.message,
      details: { reason: preFetchMatch.reason },
    });
  }

  // Step 2: Origin verified — now fetch the transient secret from the scoped vault.
  const retrieved = await input.connector.getItemSecret(
    config,
    request.itemId,
    request.fieldKind,
    input.signal,
  );

  // Defense-in-depth: register immediately even if a custom/injected connector forgot to.
  registerSecretValue(retrieved.secret);

  // Defense-in-depth TOCTOU guard: re-verify freshly observed origins if returned by getItemSecret.
  if (retrieved.origins !== undefined) {
    const postFetchMatch = matchAnyItemOrigin(retrieved.origins, request.targetOrigin, {
      mode: originMatchMode,
      allowLoopbackHttp,
    });
    if (!postFetchMatch.matched) {
      throw new ExternalPasswordVaultError({
        code: "ORIGIN_MISMATCH",
        message: postFetchMatch.message,
        details: { reason: postFetchMatch.reason },
      });
    }
  }

  // Step 3: No-length-leak `maxLength` check.
  // NEVER reveal `secret.length`, `request.maxLength`, or any character count!
  if (request.maxLength !== undefined && retrieved.secret.length > request.maxLength) {
    throw createMaxLengthExceededError();
  }

  // Step 4: Execute caller-supplied blind injector callback inside a scrubbed error scope.
  try {
    await input.applySecret(retrieved.secret);
  } catch (cause) {
    const rawMessage = cause instanceof Error ? cause.message : String(cause);
    const safeMessage = scrubVaultDiagnosticText(rawMessage, retrieved.secret);
    throw new ExternalPasswordVaultError({
      code: "AUTOFILL_FAILED",
      message: `Blind autofill injection failed: ${safeMessage}`,
    });
  }

  // Step 5: Return strictly redacted metadata — NEVER returning the secret value.
  return Schema.decodeUnknownSync(BlindAutofillFilledOutcome)({
    filled: true,
    itemId: request.itemId,
    origin: preFetchMatch.normalizedTargetOrigin,
  });
}
