// FILE: index.ts
// Purpose: Public entrypoint for Qooqi's multi-account provider pooling and ordered backup
//          model failover subsystem.
// Layer: Server provider failover

export {
  evaluatePoolMember,
  quotaSnapshotFromUsageLimitWindows,
  selectPoolAccount,
  shouldSwitchUnderSpreadHysteresis,
  type AccountPoolSelectionInput,
  type AccountPoolSelectionReasonCode,
  type AccountPoolSelectionResult,
  type EvaluatedPoolMember,
  type PoolMemberIneligibilityReason,
} from "./accountPoolScheduler.ts";
export {
  classifyProviderFailoverError,
  failoverCandidateKey,
  isProviderAccountPoolsEnabled,
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
  ProviderFailoverCoordinator,
  resolveFailoverDesktopFlavor,
  sanitizeFailoverReasonMessage,
  type BetaFeatureGateOptions,
  type ClassifiedFailoverFailure,
  type ExecuteWithFailoverInput,
  type ExecuteWithFailoverResult,
  type FailoverAttemptContext,
  type PlanFailoverInput,
  type PrimaryTargetSelection,
  type ProviderFailoverCoordinatorOptions,
  type RecordAccountCooldownInput,
  type RecordTargetCooldownInput,
  type SelectTargetInput,
} from "./providerFailoverCoordinator.ts";
export {
  ProviderFailoverError,
  ProviderFailoverService,
  type ExecuteWithFailoverEffectInput,
  type ExecuteWithFailoverSuccess,
  type ProviderFailoverErrorCode,
  type ProviderFailoverServiceShape,
} from "./Services/ProviderFailoverService.ts";
export {
  makeProviderFailoverService,
  makeProviderFailoverServiceLayer,
  ProviderFailoverServiceLive,
  type MakeProviderFailoverServiceOptions,
} from "./Layers/ProviderFailoverService.ts";
