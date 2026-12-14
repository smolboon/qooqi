// FILE: connectorTypes.ts
// Purpose: Internal least-privilege connector interface shared by 1Password and Bitwarden adapters.
// Layer: Server external password vaults

import type {
  BlindAutofillFieldKind,
  ExternalVaultConfigInput,
  ExternalVaultItemId,
  ExternalVaultItemSummary,
  ExternalVaultName,
  ExternalVaultProviderKind,
} from "@qooqi/contracts";

import type { VaultCliRunner } from "./cliProcessRunner.ts";

export interface ResolvedExternalVaultScope {
  readonly provider: ExternalVaultProviderKind;
  readonly vaultName: ExternalVaultName;
  readonly vaultId: string;
}

/**
 * Transient secret retrieved strictly inside the blind-autofill guard.
 * Never exposed on public service interfaces or returned to LLM/agent tool outputs.
 */
export interface RetrievedVaultSecret {
  readonly itemId: ExternalVaultItemId;
  readonly fieldKind: BlindAutofillFieldKind;
  readonly secret: string;
  /** Freshly observed canonical origins for defense-in-depth TOCTOU verification. */
  readonly origins?: readonly string[] | undefined;
}

export interface ExternalVaultConnectorOptions {
  readonly cliRunner?: VaultCliRunner | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export interface ExternalVaultConnector {
  readonly provider: ExternalVaultProviderKind;
  readonly verifyVaultAccess: (
    config: ExternalVaultConfigInput,
    signal?: AbortSignal,
  ) => Promise<ResolvedExternalVaultScope>;
  readonly listItems: (
    config: ExternalVaultConfigInput,
    signal?: AbortSignal,
  ) => Promise<readonly ExternalVaultItemSummary[]>;
  readonly getItemSummary: (
    config: ExternalVaultConfigInput,
    itemId: string,
    signal?: AbortSignal,
  ) => Promise<ExternalVaultItemSummary | null>;
  readonly getItemSecret: (
    config: ExternalVaultConfigInput,
    itemId: string,
    fieldKind: BlindAutofillFieldKind,
    signal?: AbortSignal,
  ) => Promise<RetrievedVaultSecret>;
}
