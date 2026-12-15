// FILE: index.ts
// Purpose: Public entrypoint for Qooqi's least-privilege external password manager vault engine
//          (1Password & Bitwarden connectors, strict origin matching, and blind autofill guard).
// Layer: Server external password vaults

export {
  EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY,
  createExternalPasswordVaultsDisabledError,
  isExternalPasswordVaultsBetaEnabled,
  resolveExternalPasswordVaultDesktopFlavor,
  type ExternalPasswordVaultDesktopFlavor,
} from "./betaGate.ts";
export {
  createMaxLengthExceededError,
  ExternalPasswordVaultError,
  MAX_LENGTH_EXCEEDED_ERROR_MESSAGE,
  scrubVaultDiagnosticText,
  type ExternalPasswordVaultErrorCode,
} from "./errors.ts";
export {
  getRegistrableDomain,
  matchAnyItemOrigin,
  matchOrigin,
  normalizeItemOrigins,
  parseStrictOrigin,
  type OriginMatchKind,
  type OriginMatchOptions,
  type OriginMatchResult,
  type OriginParseOptions,
  type OriginRejectReason,
  type ParsedOriginResult,
  type ParsedStrictOrigin,
} from "./originMatcher.ts";
export {
  buildVaultCliEnvironment,
  clampVaultCliTimeoutMs,
  defaultVaultCliRunner,
  EXTERNAL_VAULT_MAX_STDERR_BYTES,
  EXTERNAL_VAULT_MAX_STDOUT_BYTES,
  formatRedactedStderrSnippet,
  type VaultCliRunner,
  type VaultCliRunRequest,
  type VaultCliRunResult,
} from "./cliProcessRunner.ts";
export type {
  ExternalVaultConnector,
  ExternalVaultConnectorOptions,
  ResolvedExternalVaultScope,
  RetrievedVaultSecret,
} from "./connectorTypes.ts";
export { createOnePasswordConnector } from "./onePasswordConnector.ts";
export { createBitwardenConnector } from "./bitwardenConnector.ts";
export {
  executeBlindAutofill,
  type BlindAutofillApplySecret,
  type ExecuteBlindAutofillInput,
} from "./blindAutofillGuard.ts";
export {
  ExternalPasswordVaultService,
  type BlindAutofillServiceInput,
  type ExternalPasswordVaultServiceShape,
} from "./Services/ExternalPasswordVaultService.ts";
export {
  ExternalPasswordVaultServiceLive,
  makeExternalPasswordVaultService,
  makeExternalPasswordVaultServiceLayer,
  type MakeExternalPasswordVaultServiceOptions,
} from "./Layers/ExternalPasswordVaultService.ts";
