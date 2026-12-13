import {
  ACCOUNT_POOL_MAX_MEMBERS,
  type ProviderAccountPoolConfig,
  type ProviderAccountPoolMember,
  type ProviderAccountQuotaSnapshot,
} from "@qooqi/contracts";
import { describe, expect, it } from "vitest";

import { claudeUsageLimitWindows, codexUsageLimitWindows } from "../provider/usageLimit.ts";
import {
  quotaSnapshotFromUsageLimitWindows,
  selectPoolAccount,
  shouldSwitchUnderSpreadHysteresis,
} from "./accountPoolScheduler.ts";

const BASE_NOW_MS = Date.parse("2026-12-14T00:00:00.000Z");

function isoAfterMinutes(minutes: number): string {
  return new Date(BASE_NOW_MS + minutes * 60_000).toISOString();
}

function makePool(overrides: Partial<ProviderAccountPoolConfig> = {}): ProviderAccountPoolConfig {
  return {
    poolId: "pool-codex",
    provider: "codex",
    strategy: "fill-first",
    spreadHysteresisRatio: 1.25,
    minRemainingQuotaPercent: 10,
    members: [
      { accountId: "acct-primary", instanceId: "codex-a", priority: 0, enabled: true },
      { accountId: "acct-secondary", instanceId: "codex-b", priority: 1, enabled: true },
      { accountId: "acct-tertiary", instanceId: "codex-c", priority: 2, enabled: true },
    ],
    ...overrides,
  };
}

function deterministicShuffle<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  let state = seed >>> 0;
  for (let index = copy.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const swapIndex = state % (index + 1);
    const current = copy[index]!;
    copy[index] = copy[swapIndex]!;
    copy[swapIndex] = current;
  }
  return copy;
}

describe("accountPoolScheduler", () => {
  describe("fill-first strategy", () => {
    it("sticks to highest-priority account down to threshold, rotates on drain/cooldown, and returns to primary on reset", () => {
      const pool = makePool({ strategy: "fill-first", minRemainingQuotaPercent: 10 });

      // Initial selection picks primary (priority 0) even when secondary has higher quota.
      const initial = selectPoolAccount({
        pool,
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 40, resetAt: isoAfterMinutes(120) },
          },
          {
            accountId: "acct-secondary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 95, resetAt: isoAfterMinutes(120) },
          },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(initial.selected?.member.accountId).toBe("acct-primary");
      expect(initial.switched).toBe(false);
      expect(initial.reasonCode).toBe("fill_first_initial_selection");

      // At exact threshold (10%), still sticks to primary.
      const atThreshold = selectPoolAccount({
        pool,
        activeAccountId: "acct-primary",
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 10, resetAt: isoAfterMinutes(90) },
          },
          {
            accountId: "acct-secondary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 90, resetAt: isoAfterMinutes(90) },
          },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(atThreshold.selected?.member.accountId).toBe("acct-primary");
      expect(atThreshold.switched).toBe(false);
      expect(atThreshold.reasonCode).toBe("fill_first_stay_active");

      // Below threshold (9.9%), rotates cleanly to secondary and tracks primaryResetAt.
      const primaryResetAt = isoAfterMinutes(60);
      const drained = selectPoolAccount({
        pool,
        activeAccountId: "acct-primary",
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 9.9, resetAt: primaryResetAt },
          },
          {
            accountId: "acct-secondary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 85, resetAt: isoAfterMinutes(120) },
          },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(drained.selected?.member.accountId).toBe("acct-secondary");
      expect(drained.switched).toBe(true);
      expect(drained.returnedToPrimary).toBe(false);
      expect(drained.primaryResetAt).toBe(primaryResetAt);
      expect(drained.reasonCode).toBe("fill_first_rotate_next");

      // Secondary enters cooldown -> rotates to tertiary.
      const secondaryCooldownUntil = isoAfterMinutes(25);
      const onTertiary = selectPoolAccount({
        pool,
        activeAccountId: "acct-secondary",
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 5, resetAt: primaryResetAt },
          },
          {
            accountId: "acct-secondary",
            health: "rate_limited",
            cooldownUntil: secondaryCooldownUntil,
            resetAt: secondaryCooldownUntil,
          },
          {
            accountId: "acct-tertiary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 75, resetAt: isoAfterMinutes(180) },
          },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(onTertiary.selected?.member.accountId).toBe("acct-tertiary");
      expect(onTertiary.switched).toBe(true);

      // Once primary's quota window resets (at t + 60m), automatically restores primary!
      const primaryRestored = selectPoolAccount({
        pool,
        activeAccountId: "acct-tertiary",
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 5, resetAt: primaryResetAt },
          },
          {
            accountId: "acct-secondary",
            health: "rate_limited",
            cooldownUntil: secondaryCooldownUntil,
            resetAt: secondaryCooldownUntil,
          },
          {
            accountId: "acct-tertiary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 70, resetAt: isoAfterMinutes(180) },
          },
        ],
        nowMs: BASE_NOW_MS + 60 * 60_000,
      });
      expect(primaryRestored.selected?.member.accountId).toBe("acct-primary");
      expect(primaryRestored.switched).toBe(true);
      expect(primaryRestored.returnedToPrimary).toBe(true);
      expect(primaryRestored.reasonCode).toBe("fill_first_return_to_primary");
      expect(primaryRestored.primaryResetAt).toBeNull();
    });

    it("enforces weekly bottleneck and computes earliestResetAt across exhausted pool accounts", () => {
      const pool = makePool({ strategy: "fill-first", minRemainingQuotaPercent: 5 });

      // Account 1: 5h resets in 30m, weekly resets in 240m -> account 1 unblocks at 240m.
      // Account 2: only 5h depleted (resets in 45m), weekly healthy (80%) -> account 2 unblocks at 45m.
      // Account 3: cooldown expires in 15m -> earliest across pool is 15m!
      const result = selectPoolAccount({
        pool,
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 0, resetAt: isoAfterMinutes(30) },
            weeklyWindow: { remainingPercent: 0, resetAt: isoAfterMinutes(240) },
          },
          {
            accountId: "acct-secondary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 2, resetAt: isoAfterMinutes(45) },
            weeklyWindow: { remainingPercent: 80, resetAt: isoAfterMinutes(300) },
          },
          {
            accountId: "acct-tertiary",
            health: "rate_limited",
            cooldownUntil: isoAfterMinutes(15),
            resetAt: isoAfterMinutes(15),
          },
        ],
        nowMs: BASE_NOW_MS,
      });

      expect(result.exhausted).toBe(true);
      expect(result.selected).toBeNull();
      expect(result.reasonCode).toBe("pool_exhausted");
      expect(result.earliestResetAt).toBe(isoAfterMinutes(15));
      expect(result.primaryResetAt).toBe(isoAfterMinutes(240));
    });

    it("respects autoReturnToPrimary=false when active secondary account is still healthy", () => {
      const pool = makePool({ strategy: "fill-first", minRemainingQuotaPercent: 5 });
      const result = selectPoolAccount({
        pool,
        activeAccountId: "acct-secondary",
        autoReturnToPrimary: false,
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 100 },
          },
          {
            accountId: "acct-secondary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 50 },
          },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(result.selected?.member.accountId).toBe("acct-secondary");
      expect(result.switched).toBe(false);
    });
  });

  describe("spread strategy and exact anti-thrash hysteresis", () => {
    it("holds at 1.24x and switches at exact 1.25x hysteresis boundary", () => {
      const pool = makePool({
        strategy: "spread",
        spreadHysteresisRatio: 1.25,
        minRemainingQuotaPercent: 5,
      });

      // 49.6 / 40 = 1.24x -> MUST STAY on active!
      const at124 = selectPoolAccount({
        pool,
        activeAccountId: "acct-primary",
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 40 },
          },
          {
            accountId: "acct-secondary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 49.6 },
          },
          {
            accountId: "acct-tertiary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 30 },
          },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(at124.selected?.member.accountId).toBe("acct-primary");
      expect(at124.switched).toBe(false);
      expect(at124.reasonCode).toBe("spread_hysteresis_hold");

      // 50 / 40 = 1.25x -> MUST SWITCH to secondary!
      const at125 = selectPoolAccount({
        pool,
        activeAccountId: "acct-primary",
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 40 },
          },
          {
            accountId: "acct-secondary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 50 },
          },
          {
            accountId: "acct-tertiary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 30 },
          },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(at125.selected?.member.accountId).toBe("acct-secondary");
      expect(at125.switched).toBe(true);
      expect(at125.reasonCode).toBe("spread_hysteresis_switch");
    });

    it("handles IEEE-754 non-dyadic ratios cleanly and prevents thrashing at ratio=1.0", () => {
      // 70 * 1.1 === 77.00000000000001 in JS; exact 77 must still switch cleanly!
      expect(shouldSwitchUnderSpreadHysteresis(70, 77, 1.1)).toBe(true);
      expect(shouldSwitchUnderSpreadHysteresis(70, 76.999, 1.1)).toBe(false);

      // At ratio=1, exact equal headroom must not thrash; strictly greater switches.
      expect(shouldSwitchUnderSpreadHysteresis(50, 50, 1)).toBe(false);
      expect(shouldSwitchUnderSpreadHysteresis(50, 50.1, 1)).toBe(true);
    });

    it("switches immediately away from 0 active headroom and reports earliestResetAt when all accounts hit 0", () => {
      const pool = makePool({
        strategy: "spread",
        spreadHysteresisRatio: 1.25,
        minRemainingQuotaPercent: 0,
      });

      // Active has 0 headroom, secondary has 1% -> switches away immediately.
      const zeroActive = selectPoolAccount({
        pool,
        activeAccountId: "acct-primary",
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 0, resetAt: isoAfterMinutes(40) },
          },
          {
            accountId: "acct-secondary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 1, resetAt: isoAfterMinutes(80) },
          },
          {
            accountId: "acct-tertiary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 0, resetAt: isoAfterMinutes(20) },
          },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(zeroActive.selected?.member.accountId).toBe("acct-secondary");
      expect(zeroActive.switched).toBe(true);
      expect(zeroActive.reasonCode).toBe("spread_zero_headroom_switch");

      // All accounts at 0 headroom -> pool is exhausted and reports earliest reset time.
      const allZero = selectPoolAccount({
        pool,
        activeAccountId: "acct-primary",
        snapshots: [
          {
            accountId: "acct-primary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 0, resetAt: isoAfterMinutes(40) },
          },
          {
            accountId: "acct-secondary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 0, resetAt: isoAfterMinutes(80) },
          },
          {
            accountId: "acct-tertiary",
            health: "healthy",
            fiveHourWindow: { remainingPercent: 0, resetAt: isoAfterMinutes(12) },
          },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(allZero.exhausted).toBe(true);
      expect(allZero.selected).toBeNull();
      expect(allZero.earliestResetAt).toBe(isoAfterMinutes(12));
    });

    it("breaks ties deterministically by priority then accountId and honors member weights", () => {
      const pool = makePool({
        strategy: "spread",
        members: [
          { accountId: "acct-b", instanceId: "codex-b", priority: 1, enabled: true, weight: 1 },
          { accountId: "acct-a", instanceId: "codex-a", priority: 1, enabled: true, weight: 1 },
          { accountId: "acct-heavy", instanceId: "codex-h", priority: 5, enabled: true, weight: 2 },
        ],
      });

      // acct-heavy has 40 * 2 = 80 effective headroom vs 60 * 1 = 60.
      const weighted = selectPoolAccount({
        pool,
        snapshots: [
          { accountId: "acct-a", health: "healthy", fiveHourWindow: { remainingPercent: 60 } },
          { accountId: "acct-b", health: "healthy", fiveHourWindow: { remainingPercent: 60 } },
          { accountId: "acct-heavy", health: "healthy", fiveHourWindow: { remainingPercent: 40 } },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(weighted.selected?.member.accountId).toBe("acct-heavy");

      // When acct-heavy drops to 30 (effective 60), priority 1 beats priority 5, and "acct-a" beats "acct-b".
      const tieBreak = selectPoolAccount({
        pool,
        snapshots: [
          { accountId: "acct-b", health: "healthy", fiveHourWindow: { remainingPercent: 60 } },
          { accountId: "acct-a", health: "healthy", fiveHourWindow: { remainingPercent: 60 } },
          { accountId: "acct-heavy", health: "healthy", fiveHourWindow: { remainingPercent: 30 } },
        ],
        nowMs: BASE_NOW_MS,
      });
      expect(tieBreak.selected?.member.accountId).toBe("acct-a");
    });
  });

  describe("100-account scale and permutation determinism", () => {
    it("produces identical deterministic decisions across shuffled 100-account inputs for both strategies", () => {
      const members: ProviderAccountPoolMember[] = Array.from(
        { length: ACCOUNT_POOL_MAX_MEMBERS },
        (_, index) => ({
          accountId: `acct-${String(index).padStart(3, "0")}`,
          instanceId: `codex-${index}`,
          priority: Math.floor(index / 4),
          enabled: index % 17 !== 0,
          weight: 1,
        }),
      );

      const snapshots: ProviderAccountQuotaSnapshot[] = members.map((member, index) => ({
        accountId: member.accountId,
        health: index < 20 ? "rate_limited" : "healthy",
        cooldownUntil: index < 20 ? isoAfterMinutes(10 + index) : null,
        fiveHourWindow: {
          remainingPercent: index === 73 ? 88 : (index * 13) % 85,
          resetAt: isoAfterMinutes(60 + index),
        },
        weeklyWindow: {
          remainingPercent: index === 73 ? 92 : 90,
          resetAt: isoAfterMinutes(1_440),
        },
      }));

      for (const strategy of ["fill-first", "spread"] as const) {
        const baseline = selectPoolAccount({
          pool: {
            poolId: `pool-100-${strategy}`,
            provider: "codex",
            strategy,
            spreadHysteresisRatio: 1.25,
            minRemainingQuotaPercent: 10,
            members,
          },
          snapshots,
          activeAccountId: "acct-025",
          nowMs: BASE_NOW_MS,
        });

        expect(baseline.evaluatedMembers).toHaveLength(100);
        expect(baseline.selected).not.toBeNull();
        if (strategy === "spread") {
          expect(baseline.selected?.member.accountId).toBe("acct-073");
        } else {
          // Accounts 0..19 are rate-limited; index 20 has remainingPercent (20*13)%85 = 5 < 10;
          // index 21 has remainingPercent (21*13)%85 = 18 >= 10 -> highest-priority eligible!
          expect(baseline.selected?.member.accountId).toBe("acct-021");
        }

        for (const seed of [1, 42, 1337, 99_991]) {
          const permuted = selectPoolAccount({
            pool: {
              poolId: `pool-100-${strategy}`,
              provider: "codex",
              strategy,
              spreadHysteresisRatio: 1.25,
              minRemainingQuotaPercent: 10,
              members: deterministicShuffle(members, seed),
            },
            snapshots: deterministicShuffle(snapshots, seed * 7),
            activeAccountId: "acct-025",
            nowMs: BASE_NOW_MS,
          });

          expect(permuted.selected?.member.accountId).toBe(baseline.selected?.member.accountId);
          expect(permuted.switched).toBe(baseline.switched);
          expect(permuted.reasonCode).toBe(baseline.reasonCode);
          expect(permuted.earliestResetAt).toBe(baseline.earliestResetAt);
          expect(permuted.evaluatedMembers.map((entry) => entry.member.accountId)).toEqual(
            baseline.evaluatedMembers.map((entry) => entry.member.accountId),
          );
        }
      }
    });
  });

  describe("Qooqi usageLimit.ts integration bridge", () => {
    it("translates Codex and Claude UsageLimitWindows into quota snapshots accurately", () => {
      const resetEpochSec = Math.floor((BASE_NOW_MS + 3_600_000) / 1_000);
      const codexEvidence = codexUsageLimitWindows(
        {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 100, resetsAt: resetEpochSec },
            secondary: { usedPercent: 40, resetsAt: resetEpochSec + 86_400 },
          },
        },
        BASE_NOW_MS,
      );
      const codexSnapshot = quotaSnapshotFromUsageLimitWindows({
        accountId: "acct-codex",
        evidence: codexEvidence,
        nowMs: BASE_NOW_MS,
        weeklyRemainingPercent: 60,
      });
      expect(codexSnapshot.health).toBe("rate_limited");
      expect(codexSnapshot.resetAt).toBe(new Date(resetEpochSec * 1_000).toISOString());

      const claudeEvidence = claudeUsageLimitWindows(
        undefined,
        {
          rate_limit_info: {
            status: "rejected",
            rateLimitType: "five_hour",
            resetsAt: resetEpochSec,
          },
        },
        BASE_NOW_MS,
      );
      const claudeSnapshot = quotaSnapshotFromUsageLimitWindows({
        accountId: "acct-claude",
        evidence: claudeEvidence,
        nowMs: BASE_NOW_MS,
      });
      expect(claudeSnapshot.health).toBe("rate_limited");
      expect(claudeSnapshot.fiveHourWindow?.remainingPercent).toBe(0);
      expect(claudeSnapshot.resetAt).toBe(new Date(resetEpochSec * 1_000).toISOString());
    });
  });
});
