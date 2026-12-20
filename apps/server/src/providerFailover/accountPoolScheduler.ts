// FILE: accountPoolScheduler.ts
// Purpose: Pure, deterministic multi-account pool scheduler supporting `fill-first` and
//          `spread` (with anti-thrash hysteresis) over up to 100 accounts.
// Layer: Server provider failover engine (pure logic; explicit `nowMs`, zero side effects)

import type {
  AccountPoolStrategy,
  ProviderAccountPoolConfig,
  ProviderAccountPoolMember,
  ProviderAccountQuotaSnapshot,
  ProviderAccountQuotaWindow,
} from "@qooqi/contracts";

import { usageLimitResetAt, type UsageLimitWindows } from "../provider/usageLimit.ts";

/** Relative tolerance used to absorb IEEE-754 multiplication rounding (e.g. `70 * 1.1`). */
const HYSTERESIS_FLOAT_TOLERANCE = 1e-12;

export type PoolMemberIneligibilityReason =
  | "disabled"
  | "excluded"
  | "cooldown"
  | "rate_limited"
  | "unhealthy"
  | "unauthenticated"
  | "quota_below_threshold"
  | "quota_exhausted";

export interface EvaluatedPoolMember {
  readonly member: ProviderAccountPoolMember;
  readonly eligible: boolean;
  readonly ineligibilityReason: PoolMemberIneligibilityReason | null;
  /** Bottleneck remaining quota percent in [0, 100] across active 5h/weekly windows. */
  readonly remainingQuotaPercent: number;
  /** Weighted remaining headroom: `remainingQuotaPercent * (member.weight ?? 1)`. */
  readonly effectiveHeadroom: number;
  /** Earliest known ISO-8601 timestamp when this account becomes available again, or null. */
  readonly nextAvailableAt: string | null;
  /** Epoch milliseconds for `nextAvailableAt`, or null. */
  readonly nextAvailableAtMs: number | null;
}

export type AccountPoolSelectionReasonCode =
  | "fill_first_initial_selection"
  | "fill_first_stay_active"
  | "fill_first_rotate_next"
  | "fill_first_return_to_primary"
  | "spread_initial_selection"
  | "spread_hysteresis_hold"
  | "spread_hysteresis_switch"
  | "spread_active_ineligible"
  | "spread_zero_headroom_switch"
  | "pool_empty"
  | "pool_exhausted";

export interface AccountPoolSelectionInput {
  readonly pool: ProviderAccountPoolConfig;
  readonly snapshots:
    | ReadonlyMap<string, ProviderAccountQuotaSnapshot>
    | readonly ProviderAccountQuotaSnapshot[];
  readonly nowMs: number;
  /** Currently active account id for this thread/scope, if any. */
  readonly activeAccountId?: string | undefined;
  /** Accounts excluded for the current failover pass (e.g. already failed in this turn). */
  readonly excludedAccountIds?: ReadonlySet<string> | undefined;
  /**
   * For `fill-first`, automatically switch back to a recovered higher-priority account
   * (including primary) when its cooldown expires or quota resets. Defaults to `true`.
   */
  readonly autoReturnToPrimary?: boolean | undefined;
}

export interface AccountPoolSelectionResult {
  readonly poolId: string;
  readonly provider: string;
  readonly strategy: AccountPoolStrategy;
  readonly selected: EvaluatedPoolMember | null;
  readonly previousAccountId: string | null;
  readonly switched: boolean;
  readonly returnedToPrimary: boolean;
  readonly exhausted: boolean;
  /** Earliest future ISO-8601 reset/cooldown timestamp across blocked enabled members, or null. */
  readonly earliestResetAt: string | null;
  /** Future ISO-8601 reset/cooldown timestamp for the highest-priority enabled member, if blocked. */
  readonly primaryResetAt: string | null;
  readonly reasonCode: AccountPoolSelectionReasonCode;
  readonly reasonMessage: string;
  /** All pool members evaluated in canonical deterministic priority order. */
  readonly evaluatedMembers: readonly EvaluatedPoolMember[];
}

function compareAccountIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareMembersByPriority(
  left: ProviderAccountPoolMember,
  right: ProviderAccountPoolMember,
): number {
  if (left.priority !== right.priority) {
    return left.priority - right.priority;
  }
  return compareAccountIds(left.accountId, right.accountId);
}

function compareEvaluatedForSpread(left: EvaluatedPoolMember, right: EvaluatedPoolMember): number {
  if (left.effectiveHeadroom !== right.effectiveHeadroom) {
    return right.effectiveHeadroom - left.effectiveHeadroom;
  }
  return compareMembersByPriority(left.member, right.member);
}

function parseIsoTimestampMs(value: string | null | undefined): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(100, value));
}

function normalizeSnapshotMap(
  snapshots:
    | ReadonlyMap<string, ProviderAccountQuotaSnapshot>
    | readonly ProviderAccountQuotaSnapshot[],
): ReadonlyMap<string, ProviderAccountQuotaSnapshot> {
  if (snapshots instanceof Map) {
    return snapshots;
  }
  if (!Array.isArray(snapshots)) {
    return snapshots as ReadonlyMap<string, ProviderAccountQuotaSnapshot>;
  }
  const map = new Map<string, ProviderAccountQuotaSnapshot>();
  for (const snapshot of snapshots) {
    map.set(snapshot.accountId, snapshot);
  }
  return map;
}

interface EvaluatedWindow {
  readonly remainingPercent: number;
  readonly expired: boolean;
  readonly blocking: boolean;
  readonly blockingResetMs: number | null;
  readonly unknownResetBlock: boolean;
}

function evaluateQuotaWindow(
  window: ProviderAccountQuotaWindow,
  minRemainingQuotaPercent: number,
  nowMs: number,
): EvaluatedWindow {
  const resetMs = parseIsoTimestampMs(window.resetAt);
  if (resetMs !== null && resetMs <= nowMs) {
    return {
      remainingPercent: 100,
      expired: true,
      blocking: false,
      blockingResetMs: null,
      unknownResetBlock: false,
    };
  }
  const remainingPercent = clampPercent(window.remainingPercent);
  const blocking = remainingPercent <= 0 || remainingPercent < minRemainingQuotaPercent;
  return {
    remainingPercent,
    expired: false,
    blocking,
    blockingResetMs: blocking && resetMs !== null && resetMs > nowMs ? resetMs : null,
    unknownResetBlock: blocking && (resetMs === null || resetMs <= nowMs),
  };
}

/**
 * Evaluate one pool member against its live quota snapshot at `nowMs`.
 * Pure and deterministic: never reads wall-clock time.
 */
export function evaluatePoolMember(
  member: ProviderAccountPoolMember,
  snapshot: ProviderAccountQuotaSnapshot | undefined,
  minRemainingQuotaPercent: number,
  nowMs: number,
  excludedAccountIds?: ReadonlySet<string>,
): EvaluatedPoolMember {
  const weight = member.weight ?? 1;

  if (!member.enabled) {
    return {
      member,
      eligible: false,
      ineligibilityReason: "disabled",
      remainingQuotaPercent: 0,
      effectiveHeadroom: 0,
      nextAvailableAt: null,
      nextAvailableAtMs: null,
    };
  }

  const cooldownMs = parseIsoTimestampMs(snapshot?.cooldownUntil);
  const inActiveCooldown = cooldownMs !== null && cooldownMs > nowMs;
  const cooldownExpired = cooldownMs !== null && cooldownMs <= nowMs;
  const topResetMs = parseIsoTimestampMs(snapshot?.resetAt);

  const fiveHour =
    snapshot?.fiveHourWindow != null
      ? evaluateQuotaWindow(snapshot.fiveHourWindow, minRemainingQuotaPercent, nowMs)
      : null;
  const weekly =
    snapshot?.weeklyWindow != null
      ? evaluateQuotaWindow(snapshot.weeklyWindow, minRemainingQuotaPercent, nowMs)
      : null;

  const anyWindowBlocking = (fiveHour?.blocking ?? false) || (weekly?.blocking ?? false);
  const anyWindowExpired = (fiveHour?.expired ?? false) || (weekly?.expired ?? false);
  const anyUnknownWindowReset =
    (fiveHour?.unknownResetBlock ?? false) || (weekly?.unknownResetBlock ?? false);

  // Determine whether a `rate_limited` health flag is still active or has expired.
  const isRateLimited = snapshot?.health === "rate_limited";
  const rateLimitStillActive =
    isRateLimited &&
    (inActiveCooldown ||
      (topResetMs !== null ? topResetMs > nowMs : false) ||
      anyWindowBlocking ||
      (topResetMs === null && !cooldownExpired && !anyWindowExpired));

  let remainingQuotaPercent: number;
  if (fiveHour !== null || weekly !== null) {
    let minRemaining = fiveHour !== null ? fiveHour.remainingPercent : 100;
    if (weekly !== null && weekly.remainingPercent < minRemaining) {
      minRemaining = weekly.remainingPercent;
    }
    remainingQuotaPercent = rateLimitStillActive ? Math.min(minRemaining, 0) : minRemaining;
  } else if (rateLimitStillActive) {
    remainingQuotaPercent = 0;
  } else {
    remainingQuotaPercent = 100;
  }

  const effectiveHeadroom = remainingQuotaPercent * weight;

  if (snapshot?.health === "unauthenticated") {
    return {
      member,
      eligible: false,
      ineligibilityReason: "unauthenticated",
      remainingQuotaPercent,
      effectiveHeadroom,
      nextAvailableAt:
        inActiveCooldown && cooldownMs !== null ? new Date(cooldownMs).toISOString() : null,
      nextAvailableAtMs: inActiveCooldown ? cooldownMs : null,
    };
  }

  if (snapshot?.health === "unhealthy") {
    return {
      member,
      eligible: false,
      ineligibilityReason: "unhealthy",
      remainingQuotaPercent,
      effectiveHeadroom,
      nextAvailableAt:
        inActiveCooldown && cooldownMs !== null ? new Date(cooldownMs).toISOString() : null,
      nextAvailableAtMs: inActiveCooldown ? cooldownMs : null,
    };
  }

  // Compute when this single account becomes available again: ALL active blockers
  // (cooldown + rate limit + every depleted window) must clear.
  let maxBlockingResetMs: number | null = null;
  let hasUnknownBlockerReset = false;

  if (inActiveCooldown && cooldownMs !== null) {
    maxBlockingResetMs = cooldownMs;
  }
  const fiveHourBlockingResetMs = fiveHour?.blockingResetMs ?? null;
  const weeklyBlockingResetMs = weekly?.blockingResetMs ?? null;
  if (rateLimitStillActive) {
    if (topResetMs !== null && topResetMs > nowMs) {
      if (maxBlockingResetMs === null || topResetMs > maxBlockingResetMs) {
        maxBlockingResetMs = topResetMs;
      }
    } else if (
      !inActiveCooldown &&
      fiveHourBlockingResetMs === null &&
      weeklyBlockingResetMs === null
    ) {
      hasUnknownBlockerReset = true;
    }
  }
  if (fiveHourBlockingResetMs !== null) {
    if (maxBlockingResetMs === null || fiveHourBlockingResetMs > maxBlockingResetMs) {
      maxBlockingResetMs = fiveHourBlockingResetMs;
    }
  }
  if (weeklyBlockingResetMs !== null) {
    if (maxBlockingResetMs === null || weeklyBlockingResetMs > maxBlockingResetMs) {
      maxBlockingResetMs = weeklyBlockingResetMs;
    }
  }
  if (anyUnknownWindowReset && !(topResetMs !== null && topResetMs > nowMs) && !inActiveCooldown) {
    hasUnknownBlockerReset = true;
  }

  const nextAvailableAtMs = !hasUnknownBlockerReset ? maxBlockingResetMs : null;
  const formatNextAvailableAt = () =>
    nextAvailableAtMs !== null ? new Date(nextAvailableAtMs).toISOString() : null;

  if (inActiveCooldown) {
    return {
      member,
      eligible: false,
      ineligibilityReason: "cooldown",
      remainingQuotaPercent,
      effectiveHeadroom,
      nextAvailableAt: formatNextAvailableAt(),
      nextAvailableAtMs,
    };
  }

  if (rateLimitStillActive) {
    return {
      member,
      eligible: false,
      ineligibilityReason: "rate_limited",
      remainingQuotaPercent,
      effectiveHeadroom,
      nextAvailableAt: formatNextAvailableAt(),
      nextAvailableAtMs,
    };
  }

  if (remainingQuotaPercent <= 0) {
    return {
      member,
      eligible: false,
      ineligibilityReason: "quota_exhausted",
      remainingQuotaPercent: 0,
      effectiveHeadroom: 0,
      nextAvailableAt: formatNextAvailableAt(),
      nextAvailableAtMs,
    };
  }

  if (remainingQuotaPercent < minRemainingQuotaPercent) {
    return {
      member,
      eligible: false,
      ineligibilityReason: "quota_below_threshold",
      remainingQuotaPercent,
      effectiveHeadroom,
      nextAvailableAt: formatNextAvailableAt(),
      nextAvailableAtMs,
    };
  }

  if (excludedAccountIds?.has(member.accountId)) {
    return {
      member,
      eligible: false,
      ineligibilityReason: "excluded",
      remainingQuotaPercent,
      effectiveHeadroom,
      nextAvailableAt: formatNextAvailableAt(),
      nextAvailableAtMs,
    };
  }

  return {
    member,
    eligible: true,
    ineligibilityReason: null,
    remainingQuotaPercent,
    effectiveHeadroom,
    nextAvailableAt: null,
    nextAvailableAtMs: null,
  };
}

/**
 * Determine whether `spread` mode should switch away from `activeHeadroom` to `candidateHeadroom`
 * under `spreadHysteresisRatio`.
 */
export function shouldSwitchUnderSpreadHysteresis(
  activeHeadroom: number,
  candidateHeadroom: number,
  spreadHysteresisRatio: number,
): boolean {
  if (!Number.isFinite(candidateHeadroom) || candidateHeadroom <= 0) {
    return false;
  }
  if (!Number.isFinite(activeHeadroom) || activeHeadroom <= 0) {
    return true;
  }
  if (spreadHysteresisRatio <= 1) {
    return candidateHeadroom > activeHeadroom + activeHeadroom * HYSTERESIS_FLOAT_TOLERANCE;
  }
  const requiredHeadroom = activeHeadroom * spreadHysteresisRatio;
  return candidateHeadroom + requiredHeadroom * HYSTERESIS_FLOAT_TOLERANCE >= requiredHeadroom;
}

/**
 * Select the deterministic target account for a multi-account provider pool.
 *
 * - **`fill-first`**: Sticks to the highest-priority healthy account until it drops below
 *   `minRemainingQuotaPercent` or enters cooldown/rate-limit; rotates cleanly to the next
 *   eligible member; automatically returns to the primary/higher-priority account once its
 *   cooldown expires or quota resets.
 * - **`spread`**: Computes effective remaining headroom across eligible members and switches
 *   away from the active account strictly when the best candidate's headroom satisfies
 *   `>= activeHeadroom * spreadHysteresisRatio` (default `1.25x` anti-thrash hysteresis),
 *   with deterministic tie-breaking and clean `0` headroom / exhausted pool handling.
 */
export function selectPoolAccount(input: AccountPoolSelectionInput): AccountPoolSelectionResult {
  const { pool, nowMs } = input;
  const activeAccountId = input.activeAccountId ?? null;
  const autoReturnToPrimary = input.autoReturnToPrimary ?? true;
  const snapshotMap = normalizeSnapshotMap(input.snapshots);

  // Sort members in canonical priority order so output is completely independent of input ordering.
  let alreadyOrdered = true;
  for (let index = 1; index < pool.members.length; index += 1) {
    if (compareMembersByPriority(pool.members[index - 1]!, pool.members[index]!) > 0) {
      alreadyOrdered = false;
      break;
    }
  }
  const orderedMembers = alreadyOrdered
    ? pool.members
    : pool.members.toSorted(compareMembersByPriority);

  const memberCount = orderedMembers.length;
  const evaluatedMembers: EvaluatedPoolMember[] = [];
  let primaryMember: EvaluatedPoolMember | null = null;
  let firstEligible: EvaluatedPoolMember | null = null;
  let bestSpreadCandidate: EvaluatedPoolMember | null = null;
  let activeEvaluated: EvaluatedPoolMember | null = null;
  let earliestResetMs: number | null = null;
  const isSpread = pool.strategy === "spread";

  for (let index = 0; index < memberCount; index += 1) {
    const member = orderedMembers[index]!;
    const evaluated = evaluatePoolMember(
      member,
      snapshotMap.get(member.accountId),
      pool.minRemainingQuotaPercent,
      nowMs,
      input.excludedAccountIds,
    );
    evaluatedMembers.push(evaluated);

    if (member.enabled) {
      if (primaryMember === null) {
        primaryMember = evaluated;
      }
      const candidateMs = evaluated.nextAvailableAtMs;
      if (candidateMs !== null && candidateMs > nowMs) {
        if (earliestResetMs === null || candidateMs < earliestResetMs) {
          earliestResetMs = candidateMs;
        }
      }
    }
    if (evaluated.eligible) {
      if (firstEligible === null) {
        firstEligible = evaluated;
      }
      if (
        isSpread &&
        (bestSpreadCandidate === null ||
          compareEvaluatedForSpread(evaluated, bestSpreadCandidate) < 0)
      ) {
        bestSpreadCandidate = evaluated;
      }
    }
    if (activeAccountId !== null && member.accountId === activeAccountId) {
      activeEvaluated = evaluated;
    }
  }

  const primaryResetAt =
    primaryMember !== null &&
    !primaryMember.eligible &&
    primaryMember.nextAvailableAtMs !== null &&
    primaryMember.nextAvailableAtMs > nowMs
      ? primaryMember.nextAvailableAt
      : null;
  const earliestResetAt = earliestResetMs !== null ? new Date(earliestResetMs).toISOString() : null;

  if (primaryMember === null) {
    return {
      poolId: pool.poolId,
      provider: pool.provider,
      strategy: pool.strategy,
      selected: null,
      previousAccountId: activeAccountId,
      switched: false,
      returnedToPrimary: false,
      exhausted: true,
      earliestResetAt: null,
      primaryResetAt: null,
      reasonCode: "pool_empty",
      reasonMessage: `Account pool "${pool.poolId}" has no enabled accounts.`,
      evaluatedMembers,
    };
  }

  if (firstEligible === null) {
    return {
      poolId: pool.poolId,
      provider: pool.provider,
      strategy: pool.strategy,
      selected: null,
      previousAccountId: activeAccountId,
      switched: false,
      returnedToPrimary: false,
      exhausted: true,
      earliestResetAt,
      primaryResetAt,
      reasonCode: "pool_exhausted",
      reasonMessage:
        earliestResetAt !== null
          ? `All accounts in pool "${pool.poolId}" are exhausted or in cooldown until ${earliestResetAt}.`
          : `All accounts in pool "${pool.poolId}" are unavailable or exhausted.`,
      evaluatedMembers,
    };
  }

  if (pool.strategy === "fill-first") {
    const highestPriorityEligible = firstEligible;

    if (activeAccountId === null) {
      return {
        poolId: pool.poolId,
        provider: pool.provider,
        strategy: pool.strategy,
        selected: highestPriorityEligible,
        previousAccountId: null,
        switched: false,
        returnedToPrimary: false,
        exhausted: false,
        earliestResetAt,
        primaryResetAt,
        reasonCode: "fill_first_initial_selection",
        reasonMessage: `Selected highest-priority eligible account "${highestPriorityEligible.member.accountId}" in pool "${pool.poolId}".`,
        evaluatedMembers,
      };
    }

    if (highestPriorityEligible.member.accountId === activeAccountId) {
      return {
        poolId: pool.poolId,
        provider: pool.provider,
        strategy: pool.strategy,
        selected: highestPriorityEligible,
        previousAccountId: activeAccountId,
        switched: false,
        returnedToPrimary: false,
        exhausted: false,
        earliestResetAt,
        primaryResetAt,
        reasonCode: "fill_first_stay_active",
        reasonMessage: `Kept active fill-first account "${activeAccountId}" in pool "${pool.poolId}".`,
        evaluatedMembers,
      };
    }

    if (activeEvaluated !== null && activeEvaluated.eligible) {
      if (!autoReturnToPrimary) {
        return {
          poolId: pool.poolId,
          provider: pool.provider,
          strategy: pool.strategy,
          selected: activeEvaluated,
          previousAccountId: activeAccountId,
          switched: false,
          returnedToPrimary: false,
          exhausted: false,
          earliestResetAt,
          primaryResetAt,
          reasonCode: "fill_first_stay_active",
          reasonMessage: `Kept active fill-first account "${activeAccountId}" because automatic primary return is disabled.`,
          evaluatedMembers,
        };
      }

      const returnedToPrimary =
        primaryMember !== null &&
        highestPriorityEligible.member.accountId === primaryMember.member.accountId;

      return {
        poolId: pool.poolId,
        provider: pool.provider,
        strategy: pool.strategy,
        selected: highestPriorityEligible,
        previousAccountId: activeAccountId,
        switched: true,
        returnedToPrimary,
        exhausted: false,
        earliestResetAt,
        primaryResetAt: returnedToPrimary ? null : primaryResetAt,
        reasonCode: "fill_first_return_to_primary",
        reasonMessage: `Returned from "${activeAccountId}" to higher-priority recovered account "${highestPriorityEligible.member.accountId}" in pool "${pool.poolId}".`,
        evaluatedMembers,
      };
    }

    return {
      poolId: pool.poolId,
      provider: pool.provider,
      strategy: pool.strategy,
      selected: highestPriorityEligible,
      previousAccountId: activeAccountId,
      switched: true,
      returnedToPrimary:
        primaryMember !== null &&
        highestPriorityEligible.member.accountId === primaryMember.member.accountId,
      exhausted: false,
      earliestResetAt,
      primaryResetAt,
      reasonCode: "fill_first_rotate_next",
      reasonMessage: `Rotated fill-first pool "${pool.poolId}" from "${activeAccountId}" (${activeEvaluated?.ineligibilityReason ?? "unknown"}) to "${highestPriorityEligible.member.accountId}".`,
      evaluatedMembers,
    };
  }

  // `spread` strategy: select the eligible account with highest effective headroom,
  // with deterministic priority + accountId tie-breaking (single-pass O(N)).
  const bestCandidate = bestSpreadCandidate!;

  if (activeAccountId === null) {
    return {
      poolId: pool.poolId,
      provider: pool.provider,
      strategy: pool.strategy,
      selected: bestCandidate,
      previousAccountId: null,
      switched: false,
      returnedToPrimary: false,
      exhausted: false,
      earliestResetAt,
      primaryResetAt,
      reasonCode: "spread_initial_selection",
      reasonMessage: `Selected highest-headroom account "${bestCandidate.member.accountId}" (${bestCandidate.remainingQuotaPercent}% remaining) in spread pool "${pool.poolId}".`,
      evaluatedMembers,
    };
  }

  if (activeEvaluated === null || !activeEvaluated.eligible) {
    const isZeroHeadroom = activeEvaluated !== null && activeEvaluated.remainingQuotaPercent <= 0;
    const returnedToPrimary =
      primaryMember !== null && bestCandidate.member.accountId === primaryMember.member.accountId;

    return {
      poolId: pool.poolId,
      provider: pool.provider,
      strategy: pool.strategy,
      selected: bestCandidate,
      previousAccountId: activeAccountId,
      switched: true,
      returnedToPrimary,
      exhausted: false,
      earliestResetAt,
      primaryResetAt: returnedToPrimary ? null : primaryResetAt,
      reasonCode: isZeroHeadroom ? "spread_zero_headroom_switch" : "spread_active_ineligible",
      reasonMessage: isZeroHeadroom
        ? `Switched spread pool "${pool.poolId}" away from zero-headroom account "${activeAccountId}" to "${bestCandidate.member.accountId}".`
        : `Switched spread pool "${pool.poolId}" from ineligible account "${activeAccountId}" (${activeEvaluated?.ineligibilityReason ?? "missing"}) to "${bestCandidate.member.accountId}".`,
      evaluatedMembers,
    };
  }

  if (bestCandidate.member.accountId === activeEvaluated.member.accountId) {
    return {
      poolId: pool.poolId,
      provider: pool.provider,
      strategy: pool.strategy,
      selected: activeEvaluated,
      previousAccountId: activeAccountId,
      switched: false,
      returnedToPrimary: false,
      exhausted: false,
      earliestResetAt,
      primaryResetAt,
      reasonCode: "spread_hysteresis_hold",
      reasonMessage: `Kept active spread account "${activeAccountId}" (already highest headroom in pool "${pool.poolId}").`,
      evaluatedMembers,
    };
  }

  if (
    shouldSwitchUnderSpreadHysteresis(
      activeEvaluated.effectiveHeadroom,
      bestCandidate.effectiveHeadroom,
      pool.spreadHysteresisRatio,
    )
  ) {
    const returnedToPrimary =
      primaryMember !== null && bestCandidate.member.accountId === primaryMember.member.accountId;
    return {
      poolId: pool.poolId,
      provider: pool.provider,
      strategy: pool.strategy,
      selected: bestCandidate,
      previousAccountId: activeAccountId,
      switched: true,
      returnedToPrimary,
      exhausted: false,
      earliestResetAt,
      primaryResetAt: returnedToPrimary ? null : primaryResetAt,
      reasonCode: "spread_hysteresis_switch",
      reasonMessage: `Switched spread pool "${pool.poolId}" from "${activeAccountId}" to "${bestCandidate.member.accountId}" (met ${pool.spreadHysteresisRatio}x hysteresis threshold).`,
      evaluatedMembers,
    };
  }

  return {
    poolId: pool.poolId,
    provider: pool.provider,
    strategy: pool.strategy,
    selected: activeEvaluated,
    previousAccountId: activeAccountId,
    switched: false,
    returnedToPrimary: false,
    exhausted: false,
    earliestResetAt,
    primaryResetAt,
    reasonCode: "spread_hysteresis_hold",
    reasonMessage: `Kept active spread account "${activeAccountId}" in pool "${pool.poolId}" (candidate "${bestCandidate.member.accountId}" below ${pool.spreadHysteresisRatio}x hysteresis threshold).`,
    evaluatedMembers,
  };
}

/**
 * Bridge helper: converts Qooqi's provider-owned `UsageLimitWindows` evidence
 * (`apps/server/src/provider/usageLimit.ts`) into a `ProviderAccountQuotaSnapshot`.
 */
export function quotaSnapshotFromUsageLimitWindows(input: {
  readonly accountId: string;
  readonly evidence: UsageLimitWindows | undefined;
  readonly nowMs: number;
  readonly fiveHourRemainingPercent?: number | undefined;
  readonly weeklyRemainingPercent?: number | undefined;
  readonly cooldownUntil?: string | null | undefined;
}): ProviderAccountQuotaSnapshot {
  const { accountId, evidence, nowMs } = input;
  const resetAt = usageLimitResetAt(evidence, nowMs);
  const windows = evidence?.windows ?? {};

  const fiveHourResetAt = windows.five_hour ?? windows.primary ?? undefined;
  const weeklyResetAt =
    windows.seven_day ??
    windows.secondary ??
    windows.seven_day_opus ??
    windows.seven_day_sonnet ??
    undefined;

  const hasRejectedWindow =
    Object.keys(windows).length > 0 &&
    evidence?.codexAllowed !== true &&
    evidence?.codexCredits?.hasCredits !== true &&
    evidence?.codexCredits?.unlimited !== true;

  const fiveHourWindow: ProviderAccountQuotaWindow | undefined =
    input.fiveHourRemainingPercent !== undefined || fiveHourResetAt !== undefined
      ? {
          remainingPercent: clampPercent(
            input.fiveHourRemainingPercent ?? (fiveHourResetAt !== undefined ? 0 : 100),
          ),
          ...(fiveHourResetAt !== undefined ? { resetAt: fiveHourResetAt } : {}),
        }
      : undefined;

  const weeklyWindow: ProviderAccountQuotaWindow | undefined =
    input.weeklyRemainingPercent !== undefined || weeklyResetAt !== undefined
      ? {
          remainingPercent: clampPercent(
            input.weeklyRemainingPercent ?? (weeklyResetAt !== undefined ? 0 : 100),
          ),
          ...(weeklyResetAt !== undefined ? { resetAt: weeklyResetAt } : {}),
        }
      : undefined;

  return {
    accountId,
    health: hasRejectedWindow ? "rate_limited" : "healthy",
    ...(fiveHourWindow !== undefined ? { fiveHourWindow } : {}),
    ...(weeklyWindow !== undefined ? { weeklyWindow } : {}),
    ...(input.cooldownUntil !== undefined ? { cooldownUntil: input.cooldownUntil } : {}),
    resetAt,
    observedAt: new Date(nowMs).toISOString(),
  };
}
