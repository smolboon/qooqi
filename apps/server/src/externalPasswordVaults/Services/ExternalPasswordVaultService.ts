// FILE: ExternalPasswordVaultService.ts
// Purpose: Effect ServiceMap tag and shape for least-privilege external password manager vaults
//          (1Password & Bitwarden) and blind autofill.
// Layer: Server external password vaults service contract

import type {
  BlindAutofillFilledOutcome,
  BlindAutofillRequestInput,
  ExternalVaultConfigInput,
  ExternalVaultItemSummary,
} from "@qooqi/contracts";
import { ServiceMap, type Effect } from "effect";

import type { BlindAutofillApplySecret } from "../blindAutofillGuard.ts";
import type { ResolvedExternalVaultScope } from "../connectorTypes.ts";
import type { ExternalPasswordVaultError } from "../errors.ts";
import type { OriginMatchOptions } from "../originMatcher.ts";

export interface BlindAutofillServiceInput {
  readonly config: ExternalVaultConfigInput;
  readonly request: BlindAutofillRequestInput;
  readonly applySecret: BlindAutofillApplySecret;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Public Effect service shape for external password vaults.
 * By design, NO method on this service returns raw secret values; secrets may only be
 * consumed inside `blindAutofill`'s guarded `applySecret` callback.
 */
export interface ExternalPasswordVaultServiceShape {
  readonly enabled: boolean;

  readonly verifyVaultAccess: (
    config: ExternalVaultConfigInput,
    signal?: AbortSignal,
  ) => Effect.Effect<ResolvedExternalVaultScope, ExternalPasswordVaultError>;

  readonly listItems: (
    config: ExternalVaultConfigInput,
    signal?: AbortSignal,
  ) => Effect.Effect<readonly ExternalVaultItemSummary[], ExternalPasswordVaultError>;

  readonly listItemsForOrigin: (
    config: ExternalVaultConfigInput,
    targetOrigin: string,
    options?: OriginMatchOptions,
    signal?: AbortSignal,
  ) => Effect.Effect<readonly ExternalVaultItemSummary[], ExternalPasswordVaultError>;

  readonly getItemSummary: (
    config: ExternalVaultConfigInput,
    itemId: string,
    signal?: AbortSignal,
  ) => Effect.Effect<ExternalVaultItemSummary | null, ExternalPasswordVaultError>;

  readonly blindAutofill: (
    input: BlindAutofillServiceInput,
  ) => Effect.Effect<BlindAutofillFilledOutcome, ExternalPasswordVaultError>;
}

export class ExternalPasswordVaultService extends ServiceMap.Service<
  ExternalPasswordVaultService,
  ExternalPasswordVaultServiceShape
>()("qooqi/externalPasswordVaults/Services/ExternalPasswordVaultService") {}
