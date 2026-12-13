// FILE: ProviderFailoverService.ts
// Purpose: Effect ServiceMap tag, error model, and shape for multi-account pooling
//          and ordered backup model failover.
// Layer: Server provider failover service contract

import type {
  FailoverAuditEvent,
  FailoverCandidateTarget,
  FailoverDecision,
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
  ProviderAccountPoolConfig,
  ProviderAccountQuotaSnapshot,
  ProviderFailoverPolicy,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { Data, ServiceMap, type Effect } from "effect";

import type {
  ClassifiedFailoverFailure,
  FailoverAttemptContext,
  PlanFailoverInput,
  PrimaryTargetSelection,
  RecordAccountCooldownInput,
  RecordTargetCooldownInput,
  SelectTargetInput,
} from "../providerFailoverCoordinator.ts";

export type ProviderFailoverErrorCode =
  | "FEATURE_DISABLED"
  | "INVALID_CONFIG"
  | "POST_ACTION_REFUSED"
  | "EXHAUSTED"
  | "EXECUTION_FAILED";

export class ProviderFailoverError extends Data.TaggedError("ProviderFailoverError")<{
  readonly code: ProviderFailoverErrorCode;
  readonly message: string;
  readonly decision?: FailoverDecision | undefined;
  readonly lastTarget?: FailoverCandidateTarget | null | undefined;
  readonly attempts?: number | undefined;
  readonly decisions?: readonly FailoverDecision[] | undefined;
  readonly cause?: unknown;
}> {}

export interface ExecuteWithFailoverEffectInput<A, E, R = never> {
  readonly scopeId?: string | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly turnId?: TurnId | undefined;
  readonly primary: PrimaryTargetSelection;
  readonly policy?: Partial<ProviderFailoverPolicy> | undefined;
  readonly nowMs?: number | undefined;
  readonly quotaOverrides?:
    | ReadonlyMap<string, ProviderAccountQuotaSnapshot>
    | readonly ProviderAccountQuotaSnapshot[]
    | undefined;
  readonly attempt: (
    target: FailoverCandidateTarget,
    context: FailoverAttemptContext,
  ) => Effect.Effect<A, E, R>;
  readonly classifyError?: ((error: E) => ClassifiedFailoverFailure | null) | undefined;
}

export interface ExecuteWithFailoverSuccess<A> {
  readonly value: A;
  readonly target: FailoverCandidateTarget;
  readonly attempts: number;
  readonly decisions: readonly FailoverDecision[];
}

export interface ProviderFailoverServiceShape {
  readonly enabled: boolean;
  readonly desktopFlavor: QooqiDesktopFlavor | "unknown";
  readonly betaFeatureKey: typeof PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY;
  readonly upsertPool: (
    config: ProviderAccountPoolConfig,
  ) => Effect.Effect<ProviderAccountPoolConfig, ProviderFailoverError>;
  readonly removePool: (poolId: string) => Effect.Effect<boolean, ProviderFailoverError>;
  readonly getPool: (poolId: string) => Effect.Effect<ProviderAccountPoolConfig | null>;
  readonly listPools: () => Effect.Effect<readonly ProviderAccountPoolConfig[]>;
  readonly updateAccountQuota: (
    snapshot: ProviderAccountQuotaSnapshot,
  ) => Effect.Effect<void, ProviderFailoverError>;
  readonly getAccountQuota: (
    accountId: string,
  ) => Effect.Effect<ProviderAccountQuotaSnapshot | null>;
  readonly recordAccountCooldown: (input: RecordAccountCooldownInput) => Effect.Effect<void>;
  readonly recordTargetCooldown: (input: RecordTargetCooldownInput) => Effect.Effect<void>;
  readonly selectTarget: (input: SelectTargetInput) => Effect.Effect<FailoverDecision>;
  readonly planFailover: (input: PlanFailoverInput) => Effect.Effect<FailoverDecision>;
  readonly executeWithFailover: <A, E, R>(
    input: ExecuteWithFailoverEffectInput<A, E, R>,
  ) => Effect.Effect<ExecuteWithFailoverSuccess<A>, ProviderFailoverError, R>;
  readonly getAuditEvents: (limit?: number) => Effect.Effect<readonly FailoverAuditEvent[]>;
  readonly clearScopeState: (scopeId: string) => Effect.Effect<void>;
}

export class ProviderFailoverService extends ServiceMap.Service<
  ProviderFailoverService,
  ProviderFailoverServiceShape
>()("qooqi/providerFailover/Services/ProviderFailoverService") {}
