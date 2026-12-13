// FILE: providerFailover.ts
// Purpose: Cross-process Effect schemas for multi-account provider pooling,
//          ordered backup model failover, failover decisions, and secret-free audit events.
// Layer: Shared contracts (pure schemas only; no runtime orchestration or I/O)

import { Schema } from "effect";

import {
  boundedTrimmedNonEmptyString,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TurnId,
} from "./baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance";

/** Beta feature key aligned with `BETA_ONLY_FEATURES` in `@qooqi/shared/betaFeatures`. */
export const PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY = "providerAccountPools" as const;

export const ACCOUNT_POOL_MAX_MEMBERS = 100 as const;
export const DEFAULT_SPREAD_HYSTERESIS_RATIO = 1.25 as const;
export const MIN_SPREAD_HYSTERESIS_RATIO = 1 as const;
export const MAX_SPREAD_HYSTERESIS_RATIO = 5 as const;
export const DEFAULT_MIN_REMAINING_QUOTA_PERCENT = 5 as const;
export const MAX_BACKUP_MODEL_SELECTIONS = 8 as const;
export const DEFAULT_MAX_FAILOVER_ATTEMPTS = 16 as const;
export const MAX_FAILOVER_ATTEMPTS_LIMIT = 128 as const;
export const MAX_FAILOVER_REASON_MESSAGE_LENGTH = 512 as const;

function hasNoControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return false;
    }
  }
  return true;
}

const SafeIdentifierString = boundedTrimmedNonEmptyString(128).check(
  Schema.makeFilter(hasNoControlChars),
);

/** Opaque, non-secret pool identifier. */
export const AccountPoolId = SafeIdentifierString;
export type AccountPoolId = typeof AccountPoolId.Type;

/** Opaque, non-secret provider account identifier (never a token, API key, or credential). */
export const ProviderAccountId = SafeIdentifierString;
export type ProviderAccountId = typeof ProviderAccountId.Type;

/** Provider model slug bounded for wire safety. */
export const FailoverModelSlug = boundedTrimmedNonEmptyString(200).check(
  Schema.makeFilter(hasNoControlChars),
);
export type FailoverModelSlug = typeof FailoverModelSlug.Type;

/** Remaining quota headroom percentage in [0, 100]. */
export const QuotaRemainingPercent = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 100 }),
);
export type QuotaRemainingPercent = typeof QuotaRemainingPercent.Type;

/** Anti-thrash hysteresis ratio for `spread` strategy in [1.0, 5.0]. */
export const SpreadHysteresisRatio = Schema.Finite.check(
  Schema.isBetween({
    minimum: MIN_SPREAD_HYSTERESIS_RATIO,
    maximum: MAX_SPREAD_HYSTERESIS_RATIO,
  }),
);
export type SpreadHysteresisRatio = typeof SpreadHysteresisRatio.Type;

/** Positive finite weight multiplier for weighted `spread` headroom comparisons. */
export const AccountPoolMemberWeight = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(1_000),
);
export type AccountPoolMemberWeight = typeof AccountPoolMemberWeight.Type;

export const ACCOUNT_POOL_STRATEGIES = ["fill-first", "spread"] as const;
export const AccountPoolStrategy = Schema.Literals(ACCOUNT_POOL_STRATEGIES);
export type AccountPoolStrategy = typeof AccountPoolStrategy.Type;

/**
 * One account belonging to a same-provider pool.
 * Lower numeric `priority` indicates higher precedence (`0` is primary).
 */
export const ProviderAccountPoolMember = Schema.Struct({
  accountId: ProviderAccountId,
  instanceId: ProviderInstanceId,
  priority: NonNegativeInt,
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  weight: Schema.optional(AccountPoolMemberWeight),
});
export type ProviderAccountPoolMember = typeof ProviderAccountPoolMember.Type;

function hasUniqueAccountIds(members: readonly ProviderAccountPoolMember[]): boolean {
  const seen = new Set<string>();
  for (const member of members) {
    if (seen.has(member.accountId)) {
      return false;
    }
    seen.add(member.accountId);
  }
  return true;
}

export const ProviderAccountPoolMemberList = Schema.Array(ProviderAccountPoolMember).check(
  Schema.isMaxLength(ACCOUNT_POOL_MAX_MEMBERS),
  Schema.makeFilter(hasUniqueAccountIds),
);
export type ProviderAccountPoolMemberList = typeof ProviderAccountPoolMemberList.Type;

/**
 * Configuration for a same-provider multi-account pool (up to 100 unique accounts).
 */
export const ProviderAccountPoolConfig = Schema.Struct({
  poolId: AccountPoolId,
  provider: ProviderDriverKind,
  strategy: AccountPoolStrategy,
  spreadHysteresisRatio: SpreadHysteresisRatio.pipe(
    Schema.withDecodingDefault(() => DEFAULT_SPREAD_HYSTERESIS_RATIO),
  ),
  minRemainingQuotaPercent: QuotaRemainingPercent.pipe(
    Schema.withDecodingDefault(() => DEFAULT_MIN_REMAINING_QUOTA_PERCENT),
  ),
  members: ProviderAccountPoolMemberList,
});
export type ProviderAccountPoolConfig = typeof ProviderAccountPoolConfig.Type;

/**
 * Ordered backup model entry evaluated after primary same-provider pool exhaustion
 * or pre-action transient failure.
 */
export const BackupModelSelection = Schema.Struct({
  provider: ProviderDriverKind,
  model: FailoverModelSlug,
  instanceId: Schema.optional(ProviderInstanceId),
  accountPoolId: Schema.optional(AccountPoolId),
});
export type BackupModelSelection = typeof BackupModelSelection.Type;

/** Ordered list of up to 8 backup model selections. */
export const BackupModelSelectionList = Schema.Array(BackupModelSelection).check(
  Schema.isMaxLength(MAX_BACKUP_MODEL_SELECTIONS),
);
export type BackupModelSelectionList = typeof BackupModelSelectionList.Type;

/** Policy controlling account pooling and ordered backup failover for a turn/thread. */
export const ProviderFailoverPolicy = Schema.Struct({
  primaryAccountPoolId: Schema.optional(AccountPoolId),
  backupModelSelections: BackupModelSelectionList.pipe(Schema.withDecodingDefault(() => [])),
  maxFailoverAttempts: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_FAILOVER_ATTEMPTS_LIMIT }),
  ).pipe(Schema.withDecodingDefault(() => DEFAULT_MAX_FAILOVER_ATTEMPTS)),
  autoReturnToPrimary: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
});
export type ProviderFailoverPolicy = typeof ProviderFailoverPolicy.Type;

export const PROVIDER_ACCOUNT_HEALTH_STATUSES = [
  "healthy",
  "degraded",
  "rate_limited",
  "unhealthy",
  "unauthenticated",
] as const;
export const ProviderAccountHealthStatus = Schema.Literals(PROVIDER_ACCOUNT_HEALTH_STATUSES);
export type ProviderAccountHealthStatus = typeof ProviderAccountHealthStatus.Type;

/** One rolling quota window (e.g. 5-hour or weekly allowance). */
export const ProviderAccountQuotaWindow = Schema.Struct({
  remainingPercent: QuotaRemainingPercent,
  resetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type ProviderAccountQuotaWindow = typeof ProviderAccountQuotaWindow.Type;

/** Live non-secret quota and health snapshot for a single pooled account. */
export const ProviderAccountQuotaSnapshot = Schema.Struct({
  accountId: ProviderAccountId,
  health: ProviderAccountHealthStatus,
  /** Short rolling quota window (e.g. 5-hour window). */
  fiveHourWindow: Schema.optional(Schema.NullOr(ProviderAccountQuotaWindow)),
  /** Long rolling quota window (e.g. 7-day / weekly window). */
  weeklyWindow: Schema.optional(Schema.NullOr(ProviderAccountQuotaWindow)),
  /** Active cooldown expiration timestamp (ISO-8601). */
  cooldownUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** Earliest known quota reset timestamp when rate-limited/exhausted (ISO-8601). */
  resetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** Observation timestamp (ISO-8601). */
  observedAt: Schema.optional(IsoDateTime),
});
export type ProviderAccountQuotaSnapshot = typeof ProviderAccountQuotaSnapshot.Type;

export const FAILOVER_TURN_PHASES = ["pre-action", "post-action"] as const;
export const FailoverTurnPhase = Schema.Literals(FAILOVER_TURN_PHASES);
export type FailoverTurnPhase = typeof FailoverTurnPhase.Type;

export const FAILOVER_TRIGGER_KINDS = [
  "initial_selection",
  "rate_limited",
  "usage_limit",
  "quota_low",
  "transient_startup",
  "transient_network",
  "transient_5xx",
  "account_unhealthy",
  "manual_primary_return",
] as const;
export const FailoverTriggerKind = Schema.Literals(FAILOVER_TRIGGER_KINDS);
export type FailoverTriggerKind = typeof FailoverTriggerKind.Type;

export const FAILOVER_DECISION_KINDS = [
  "stay_primary",
  "stay_current",
  "rotate_account",
  "return_to_primary",
  "failover_backup_model",
  "refuse_post_action",
  "refuse_beta_disabled",
  "exhausted",
] as const;
export const FailoverDecisionKind = Schema.Literals(FAILOVER_DECISION_KINDS);
export type FailoverDecisionKind = typeof FailoverDecisionKind.Type;

/** Concrete provider/model/instance/account target selected for execution (zero secrets). */
export const FailoverCandidateTarget = Schema.Struct({
  provider: ProviderDriverKind,
  model: FailoverModelSlug,
  instanceId: ProviderInstanceId,
  accountId: Schema.optional(ProviderAccountId),
  accountPoolId: Schema.optional(AccountPoolId),
  isPrimary: Schema.Boolean,
  backupIndex: Schema.NullOr(NonNegativeInt),
});
export type FailoverCandidateTarget = typeof FailoverCandidateTarget.Type;

const FailoverReasonCode = boundedTrimmedNonEmptyString(128).check(
  Schema.makeFilter(hasNoControlChars),
);

const FailoverReasonMessage = boundedTrimmedNonEmptyString(
  MAX_FAILOVER_REASON_MESSAGE_LENGTH,
).check(Schema.makeFilter(hasNoControlChars));

/**
 * Deterministic routing/failover outcome produced by the failover coordinator.
 * Contains strictly non-secret metadata safe for orchestration logs and IPC.
 */
export const FailoverDecision = Schema.Struct({
  kind: FailoverDecisionKind,
  allowed: Schema.Boolean,
  switched: Schema.Boolean,
  turnPhase: FailoverTurnPhase,
  trigger: FailoverTriggerKind,
  selected: Schema.NullOr(FailoverCandidateTarget),
  previous: Schema.optional(Schema.NullOr(FailoverCandidateTarget)),
  earliestResetAt: Schema.NullOr(IsoDateTime),
  returnToPrimaryAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  attemptCount: NonNegativeInt,
  reasonCode: FailoverReasonCode,
  reasonMessage: FailoverReasonMessage,
});
export type FailoverDecision = typeof FailoverDecision.Type;

/**
 * Secret-free audit record emitted for every pool routing decision, failover transition,
 * primary restoration, exhaustion, or safety/beta-gate refusal.
 */
export const FailoverAuditEvent = Schema.Struct({
  eventId: SafeIdentifierString,
  timestamp: IsoDateTime,
  threadId: Schema.optional(ThreadId),
  turnId: Schema.optional(TurnId),
  poolId: Schema.optional(AccountPoolId),
  strategy: Schema.optional(AccountPoolStrategy),
  turnPhase: FailoverTurnPhase,
  trigger: FailoverTriggerKind,
  decisionKind: FailoverDecisionKind,
  fromTarget: Schema.optional(Schema.NullOr(FailoverCandidateTarget)),
  toTarget: Schema.optional(Schema.NullOr(FailoverCandidateTarget)),
  earliestResetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  returnToPrimaryAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  attemptCount: NonNegativeInt,
  betaGated: Schema.Boolean,
  reasonCode: FailoverReasonCode,
  reasonMessage: FailoverReasonMessage,
});
export type FailoverAuditEvent = typeof FailoverAuditEvent.Type;
