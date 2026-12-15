import {
  FailoverAuditEvent,
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
  type BackupModelSelection,
  type FailoverDecision,
  type ProviderAccountPoolConfig,
} from "@qooqi/contracts";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_PRODUCTION_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import { Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  classifyProviderFailoverError,
  failoverCandidateKey,
  isProviderAccountPoolsEnabled,
  ProviderFailoverCoordinator,
  sanitizeFailoverReasonMessage,
} from "./providerFailoverCoordinator.ts";

const BASE_NOW_MS = Date.parse("2026-12-14T12:00:00.000Z");
const decodeAuditEvent = Schema.decodeUnknownSync(FailoverAuditEvent);

function isoAfterMinutes(minutes: number): string {
  return new Date(BASE_NOW_MS + minutes * 60_000).toISOString();
}

function makePrimaryPool(
  overrides: Partial<ProviderAccountPoolConfig> = {},
): ProviderAccountPoolConfig {
  return {
    poolId: "pool-codex-main",
    provider: "codex",
    strategy: "fill-first",
    spreadHysteresisRatio: 1.25,
    minRemainingQuotaPercent: 5,
    members: [
      { accountId: "codex-acct-1", instanceId: "codex-1", priority: 0, enabled: true },
      { accountId: "codex-acct-2", instanceId: "codex-2", priority: 1, enabled: true },
    ],
    ...overrides,
  };
}

function makeEightBackups(): BackupModelSelection[] {
  return [
    { provider: "claudeAgent", model: "claude-opus-4-8" },
    { provider: "claudeAgent", model: "claude-sonnet-5-5" },
    { provider: "codex", model: "gpt-6-sol", instanceId: "codex-backup" },
    { provider: "codex", model: "gpt-5.5", instanceId: "codex-backup" },
    { provider: "grok", model: "grok-4.6" },
    { provider: "cursor", model: "claude-opus-4-8" },
    { provider: "droid", model: "claude-fable-5" },
    { provider: "opencode", model: "gpt-6-luna" },
  ];
}

describe("ProviderFailoverCoordinator", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("rotates same-provider pooled accounts first, then traverses all 8 ordered backups, and reports earliestResetAt on exhaustion", () => {
    const backups = makeEightBackups();
    const coordinator = new ProviderFailoverCoordinator({
      desktopFlavor: "remote",
      now: () => BASE_NOW_MS,
      pools: [makePrimaryPool()],
    });

    const primary = { provider: "codex", model: "gpt-6-astra" };
    const policy = {
      primaryAccountPoolId: "pool-codex-main",
      backupModelSelections: backups,
      maxFailoverAttempts: 16,
      autoReturnToPrimary: true,
    };

    const initial = coordinator.selectTarget({ scopeId: "thread-1", primary, policy });
    expect(initial.kind).toBe("stay_primary");
    expect(initial.selected?.accountId).toBe("codex-acct-1");

    let current = initial.selected!;
    const visited = new Set<string>([failoverCandidateKey(current)]);
    let attemptCount = 0;

    // 1. Failover within primary pool from codex-acct-1 to codex-acct-2 (cooldown 30m).
    const poolRotate = coordinator.planFailover({
      scopeId: "thread-1",
      primary,
      current,
      policy,
      turnPhase: "pre-action",
      trigger: "rate_limited",
      resetAt: isoAfterMinutes(30),
      visitedCandidateKeys: visited,
      attemptCount,
    });
    expect(poolRotate.kind).toBe("rotate_account");
    expect(poolRotate.allowed).toBe(true);
    expect(poolRotate.selected?.accountId).toBe("codex-acct-2");
    expect(poolRotate.selected?.isPrimary).toBe(true);
    expect(poolRotate.returnToPrimaryAt).toBe(isoAfterMinutes(30));

    current = poolRotate.selected!;
    visited.add(failoverCandidateKey(current));
    attemptCount = poolRotate.attemptCount;

    // 2. Exhaust codex-acct-2 (cooldown 12m) -> walks ordered backups 0..7 in exact order!
    const backupResetMinutes = [45, 25, 18, 50, 9, 60, 40, 22];
    const observedBackupOrder: Array<{ index: number | null; provider: string; model: string }> =
      [];

    for (let step = 0; step < 8; step += 1) {
      const failureReset =
        step === 0 ? isoAfterMinutes(12) : isoAfterMinutes(backupResetMinutes[step - 1]!);
      const next = coordinator.planFailover({
        scopeId: "thread-1",
        primary,
        current,
        policy,
        turnPhase: "pre-action",
        trigger: "rate_limited",
        resetAt: failureReset,
        visitedCandidateKeys: visited,
        attemptCount,
      });

      expect(next.kind).toBe("failover_backup_model");
      expect(next.allowed).toBe(true);
      expect(next.selected).not.toBeNull();
      expect(next.selected?.isPrimary).toBe(false);
      expect(next.selected?.backupIndex).toBe(step);
      expect(next.selected?.provider).toBe(backups[step]!.provider);
      expect(next.selected?.model).toBe(backups[step]!.model);
      // Primary pool earliest reset is codex-acct-2 at 12m!
      expect(next.returnToPrimaryAt).toBe(isoAfterMinutes(12));

      observedBackupOrder.push({
        index: next.selected!.backupIndex,
        provider: next.selected!.provider,
        model: next.selected!.model,
      });

      current = next.selected!;
      visited.add(failoverCandidateKey(current));
      attemptCount = next.attemptCount;
    }

    expect(observedBackupOrder.map((entry) => entry.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    // 3. Exhaust backup #7 (cooldown 22m) -> all candidates exhausted; earliest reset is backup #4 at 9m!
    const exhausted = coordinator.planFailover({
      scopeId: "thread-1",
      primary,
      current,
      policy,
      turnPhase: "pre-action",
      trigger: "rate_limited",
      resetAt: isoAfterMinutes(backupResetMinutes[7]!),
      visitedCandidateKeys: visited,
      attemptCount,
    });
    expect(exhausted.kind).toBe("exhausted");
    expect(exhausted.allowed).toBe(false);
    expect(exhausted.selected).toBeNull();
    expect(exhausted.earliestResetAt).toBe(isoAfterMinutes(9));
    expect(exhausted.returnToPrimaryAt).toBe(isoAfterMinutes(12));
  });

  it("automatically returns from backup model to primary once primary cooldown expires", () => {
    let nowMs = BASE_NOW_MS;
    const coordinator = new ProviderFailoverCoordinator({
      desktopFlavor: "canary",
      now: () => nowMs,
    });

    const primary = { provider: "codex", model: "gpt-6-astra" };
    const policy = {
      backupModelSelections: [{ provider: "claudeAgent", model: "claude-opus-4-8" }],
      autoReturnToPrimary: true,
    };

    const initial = coordinator.selectTarget({ scopeId: "thread-auto", primary, policy });
    expect(initial.selected?.isPrimary).toBe(true);

    // Primary hits rate limit until +10m -> fails over to backup #0.
    const failedOver = coordinator.planFailover({
      scopeId: "thread-auto",
      primary,
      current: initial.selected!,
      policy,
      turnPhase: "pre-action",
      trigger: "rate_limited",
      resetAt: isoAfterMinutes(10),
    });
    expect(failedOver.kind).toBe("failover_backup_model");
    expect(failedOver.selected?.provider).toBe("claudeAgent");
    expect(failedOver.returnToPrimaryAt).toBe(isoAfterMinutes(10));

    // At +5m, primary is still cooling down -> stays on backup #0.
    nowMs = BASE_NOW_MS + 5 * 60_000;
    const whileCooling = coordinator.selectTarget({ scopeId: "thread-auto", primary, policy });
    expect(whileCooling.kind).toBe("stay_current");
    expect(whileCooling.selected?.provider).toBe("claudeAgent");
    expect(whileCooling.returnToPrimaryAt).toBe(isoAfterMinutes(10));

    // At +10m, primary cooldown expired -> automatically returns to primary!
    nowMs = BASE_NOW_MS + 10 * 60_000;
    const returned = coordinator.selectTarget({ scopeId: "thread-auto", primary, policy });
    expect(returned.kind).toBe("return_to_primary");
    expect(returned.switched).toBe(true);
    expect(returned.selected?.isPrimary).toBe(true);
    expect(returned.selected?.provider).toBe("codex");
    expect(returned.selected?.model).toBe("gpt-6-astra");
    expect(returned.returnToPrimaryAt).toBeNull();
  });

  it("allows transient startup/network/5xx failover strictly in pre-action and hard-refuses in post-action", async () => {
    const coordinator = new ProviderFailoverCoordinator({
      desktopFlavor: "remote",
      now: () => BASE_NOW_MS,
      pools: [makePrimaryPool()],
    });

    const primary = { provider: "codex", model: "gpt-6-astra" };
    const policy = {
      primaryAccountPoolId: "pool-codex-main",
      backupModelSelections: [{ provider: "claudeAgent", model: "claude-opus-4-8" }],
    };

    // PRE-ACTION: transient startup, network, and 5xx failures succeed via rotation & backup failover!
    const preActionTargets: string[] = [];
    const preActionResult = await coordinator.executeWithFailover({
      scopeId: "thread-pre",
      primary,
      policy,
      attempt: async (target) => {
        preActionTargets.push(`${target.provider}:${target.model}:${target.accountId ?? "none"}`);
        if (preActionTargets.length === 1) {
          throw Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" });
        }
        if (preActionTargets.length === 2) {
          throw Object.assign(new Error("503 Service Unavailable"), { httpStatus: 503 });
        }
        return "recovered-pre-action";
      },
    });

    expect(preActionResult.ok).toBe(true);
    if (preActionResult.ok) {
      expect(preActionResult.value).toBe("recovered-pre-action");
      expect(preActionResult.attempts).toBe(3);
      expect(preActionTargets).toEqual([
        "codex:gpt-6-astra:codex-acct-1",
        "codex:gpt-6-astra:codex-acct-2",
        "claudeAgent:claude-opus-4-8:none",
      ]);
    }

    // POST-ACTION: once side-effecting mutations begin (`markPostAction`), transient 5xx is HARD REFUSED!
    const postActionTargets: string[] = [];
    const postActionResult = await coordinator.executeWithFailover({
      scopeId: "thread-post",
      primary,
      policy,
      attempt: async (target, context) => {
        postActionTargets.push(`${target.provider}:${target.model}:${target.accountId ?? "none"}`);
        expect(context.getTurnPhase()).toBe("pre-action");
        context.markPostAction();
        expect(context.getTurnPhase()).toBe("post-action");
        throw Object.assign(new Error("502 Bad Gateway"), { httpStatus: 502 });
      },
    });

    expect(postActionResult.ok).toBe(false);
    if (!postActionResult.ok) {
      expect(postActionResult.attempts).toBe(1);
      expect(postActionTargets).toHaveLength(1);
      expect(postActionResult.finalDecision.kind).toBe("refuse_post_action");
      expect(postActionResult.finalDecision.allowed).toBe(false);
      expect(postActionResult.finalDecision.switched).toBe(false);
      expect(postActionResult.finalDecision.selected).toBeNull();
      expect(postActionResult.finalDecision.reasonCode).toBe("post_action_transient_refused");
    }

    // Explicitly check all transient triggers are refused in post-action.
    const selected = coordinator.selectTarget({
      scopeId: "thread-post-direct",
      primary,
      policy,
    }).selected!;
    for (const trigger of ["transient_startup", "transient_network", "transient_5xx"] as const) {
      const refusal = coordinator.planFailover({
        scopeId: "thread-post-direct",
        primary,
        current: selected,
        policy,
        turnPhase: "post-action",
        trigger,
      });
      expect(refusal.kind).toBe("refuse_post_action");
      expect(refusal.allowed).toBe(false);
      expect(refusal.selected).toBeNull();
    }
  });

  it("records cooldown and return-to-primary schedule on post-action quota exhaustion without mid-turn replay", () => {
    let nowMs = BASE_NOW_MS;
    const coordinator = new ProviderFailoverCoordinator({
      desktopFlavor: "remote",
      now: () => nowMs,
      pools: [makePrimaryPool()],
    });

    const primary = { provider: "codex", model: "gpt-6-astra" };
    const policy = { primaryAccountPoolId: "pool-codex-main" };

    const first = coordinator.selectTarget({ scopeId: "thread-quota", primary, policy });
    expect(first.selected?.accountId).toBe("codex-acct-1");

    const resetAt = isoAfterMinutes(20);
    const postActionQuota = coordinator.planFailover({
      scopeId: "thread-quota",
      primary,
      current: first.selected!,
      policy,
      turnPhase: "post-action",
      trigger: "usage_limit",
      resetAt,
    });
    expect(postActionQuota.kind).toBe("refuse_post_action");
    expect(postActionQuota.allowed).toBe(false);
    expect(postActionQuota.reasonCode).toBe("post_action_quota_cooldown_recorded");
    expect(postActionQuota.earliestResetAt).toBe(resetAt);
    expect(postActionQuota.returnToPrimaryAt).toBe(resetAt);

    // Next turn immediately routes to healthy secondary account while primary cools down.
    const nextTurn = coordinator.selectTarget({ scopeId: "thread-quota", primary, policy });
    expect(nextTurn.selected?.accountId).toBe("codex-acct-2");
    expect(nextTurn.returnToPrimaryAt).toBe(resetAt);

    // Once primary reset passes, automatic return to primary kicks in!
    nowMs = BASE_NOW_MS + 20 * 60_000;
    const restored = coordinator.selectTarget({ scopeId: "thread-quota", primary, policy });
    expect(restored.kind).toBe("return_to_primary");
    expect(restored.selected?.accountId).toBe("codex-acct-1");
  });

  it("prevents failover loops on duplicate/cyclic backups and enforces maxFailoverAttempts cap", () => {
    const coordinator = new ProviderFailoverCoordinator({
      desktopFlavor: "remote",
      now: () => BASE_NOW_MS,
    });

    const primary = { provider: "codex", model: "gpt-6-astra" };
    const cyclicPolicy = {
      backupModelSelections: [
        // Repeats primary!
        { provider: "codex", model: "gpt-6-astra" },
        // Repeated duplicate backup!
        { provider: "claudeAgent", model: "claude-opus-4-8" },
        { provider: "claudeAgent", model: "claude-opus-4-8" },
        { provider: "grok", model: "grok-4.6" },
      ],
      maxFailoverAttempts: 10,
    };

    const start = coordinator.selectTarget({
      scopeId: "thread-loop",
      primary,
      policy: cyclicPolicy,
    }).selected!;
    const visited = new Set<string>([failoverCandidateKey(start)]);

    const step1 = coordinator.planFailover({
      scopeId: "thread-loop",
      primary,
      current: start,
      policy: cyclicPolicy,
      turnPhase: "pre-action",
      trigger: "transient_5xx",
      visitedCandidateKeys: visited,
      attemptCount: 0,
    });
    // Skipped backup #0 (same as primary), selected backup #1 (claude-opus-4-8).
    expect(step1.selected?.provider).toBe("claudeAgent");
    expect(step1.selected?.backupIndex).toBe(1);
    visited.add(failoverCandidateKey(step1.selected!));

    const step2 = coordinator.planFailover({
      scopeId: "thread-loop",
      primary,
      current: step1.selected!,
      policy: cyclicPolicy,
      turnPhase: "pre-action",
      trigger: "transient_5xx",
      visitedCandidateKeys: visited,
      attemptCount: step1.attemptCount,
    });
    // Skipped duplicate backup #2, selected backup #3 (grok-4.6).
    expect(step2.selected?.provider).toBe("grok");
    expect(step2.selected?.backupIndex).toBe(3);
    visited.add(failoverCandidateKey(step2.selected!));

    const step3 = coordinator.planFailover({
      scopeId: "thread-loop",
      primary,
      current: step2.selected!,
      policy: cyclicPolicy,
      turnPhase: "pre-action",
      trigger: "transient_5xx",
      visitedCandidateKeys: visited,
      attemptCount: step2.attemptCount,
    });
    expect(step3.kind).toBe("exhausted");
    expect(step3.allowed).toBe(false);

    // Bounded attempt cap test: stops after 2 failover attempts even with 8 backups.
    const cappedPolicy = {
      backupModelSelections: makeEightBackups(),
      maxFailoverAttempts: 2,
    };
    const capRefusal = coordinator.planFailover({
      scopeId: "thread-cap",
      primary,
      current: start,
      policy: cappedPolicy,
      turnPhase: "pre-action",
      trigger: "transient_5xx",
      attemptCount: 2,
    });
    expect(capRefusal.kind).toBe("exhausted");
    expect(capRefusal.reasonCode).toBe("attempt_cap_reached");
  });

  it("enforces the providerAccountPools beta gate authoritatively on Stable builds", async () => {
    expect(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY).toBe("providerAccountPools");
    expect(isProviderAccountPoolsEnabled({ desktopFlavor: "production" })).toBe(false);
    for (const flavor of ["remote", "canary", "cua", "development", "unknown"] as const) {
      expect(isProviderAccountPoolsEnabled({ desktopFlavor: flavor })).toBe(true);
    }

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    const stableCoordinator = new ProviderFailoverCoordinator({
      now: () => BASE_NOW_MS,
      pools: [makePrimaryPool()],
    });
    expect(stableCoordinator.enabled).toBe(false);
    expect(stableCoordinator.desktopFlavor).toBe("production");

    const primary = { provider: "codex", model: "gpt-6-astra" };
    const policy = {
      primaryAccountPoolId: "pool-codex-main",
      backupModelSelections: makeEightBackups(),
    };

    // Persisted pool/backups stay inert on Stable: initial selection stays on primary without pool binding.
    const initial = stableCoordinator.selectTarget({ scopeId: "stable-thread", primary, policy });
    expect(initial.kind).toBe("stay_primary");
    expect(initial.allowed).toBe(true);
    expect(initial.switched).toBe(false);
    expect(initial.selected?.accountPoolId).toBeUndefined();
    expect(initial.selected?.accountId).toBeUndefined();
    expect(initial.reasonCode).toBe("beta_gate_primary_only");

    // Failover plan is authoritatively refused on Stable, while preserving resetAt for existing recovery.
    const resetAt = isoAfterMinutes(15);
    const refused = stableCoordinator.planFailover({
      scopeId: "stable-thread",
      primary,
      current: initial.selected!,
      policy,
      turnPhase: "pre-action",
      trigger: "rate_limited",
      resetAt,
    });
    expect(refused.kind).toBe("refuse_beta_disabled");
    expect(refused.allowed).toBe(false);
    expect(refused.selected).toBeNull();
    expect(refused.earliestResetAt).toBe(resetAt);

    // executeWithFailover runs primary ONCE and never rotates or uses backups on Stable.
    let calls = 0;
    const execResult = await stableCoordinator.executeWithFailover({
      scopeId: "stable-exec",
      primary,
      policy,
      attempt: async () => {
        calls += 1;
        throw Object.assign(new Error("429 Too Many Requests"), { httpStatus: 429, resetAt });
      },
    });
    expect(calls).toBe(1);
    expect(execResult.ok).toBe(false);
    if (!execResult.ok) {
      expect(execResult.finalDecision.kind).toBe("refuse_beta_disabled");
    }

    const audits = stableCoordinator.getAuditEvents();
    expect(audits.length).toBeGreaterThan(0);
    expect(audits.every((event) => event.betaGated)).toBe(true);
  });

  it("redacts secrets/tokens from reason messages and emits schema-valid secret-free audit events", () => {
    const emitted: unknown[] = [];
    const coordinator = new ProviderFailoverCoordinator({
      desktopFlavor: "remote",
      now: () => BASE_NOW_MS,
      auditSink: (event) => emitted.push(event),
    });

    const sanitized = sanitizeFailoverReasonMessage(
      "Upstream failed Authorization: Bearer sk-proj-superSecretToken999999 and api_key=my_secret_value whsec_abc1234567890",
    );
    expect(sanitized).not.toContain("sk-proj-superSecretToken999999");
    expect(sanitized).not.toContain("my_secret_value");
    expect(sanitized).not.toContain("whsec_abc1234567890");
    expect(sanitized).toContain("[REDACTED]");

    const primary = { provider: "codex", model: "gpt-6-astra" };
    const start = coordinator.selectTarget({ primary }).selected!;
    const decision: FailoverDecision = coordinator.planFailover({
      primary,
      current: start,
      turnPhase: "post-action",
      trigger: "transient_5xx",
      errorMessage: "503 error with Bearer sk-ant-secretvalue12345678 and token=topsecret123",
    });

    expect(decision.reasonMessage).not.toContain("sk-ant-secretvalue12345678");
    expect(decision.reasonMessage).not.toContain("topsecret123");
    expect(emitted.length).toBeGreaterThanOrEqual(2);
    for (const rawEvent of emitted) {
      const parsed = decodeAuditEvent(rawEvent);
      expect(JSON.stringify(parsed)).not.toContain("sk-ant-secretvalue12345678");
      expect(JSON.stringify(parsed)).not.toContain("topsecret123");
    }
  });

  it("classifies Qooqi Codex usage-limit, HTTP 429/5xx, network, and startup errors accurately", () => {
    expect(
      classifyProviderFailoverError({
        codexErrorInfo: "usageLimitExceeded",
        usageLimit: { resetAt: isoAfterMinutes(30) },
      }),
    ).toMatchObject({ trigger: "usage_limit", resetAt: isoAfterMinutes(30) });

    expect(
      classifyProviderFailoverError({
        codexErrorInfo: "rateLimitExceeded",
      }),
    ).toMatchObject({ trigger: "rate_limited" });

    expect(classifyProviderFailoverError({ httpStatus: 429 })).toMatchObject({
      trigger: "rate_limited",
    });
    expect(classifyProviderFailoverError({ httpStatus: 503 })).toMatchObject({
      trigger: "transient_5xx",
    });
    expect(classifyProviderFailoverError({ code: "ETIMEDOUT" })).toMatchObject({
      trigger: "transient_network",
    });
    expect(
      classifyProviderFailoverError({
        _tag: "ProviderAdapterProcessError",
        reason: "startup-failed",
      }),
    ).toMatchObject({ trigger: "transient_startup" });
    expect(classifyProviderFailoverError({ _tag: "ProviderValidationError" })).toBeNull();
  });

  it("rotates accounts inside a pooled backup model before advancing to the next backup and preserves spread hysteresis across turns", () => {
    const backupPool: ProviderAccountPoolConfig = {
      poolId: "pool-claude-backup",
      provider: "claudeAgent",
      strategy: "spread",
      spreadHysteresisRatio: 1.25,
      minRemainingQuotaPercent: 5,
      members: [
        { accountId: "claude-b1", instanceId: "claude-1", priority: 0, enabled: true },
        { accountId: "claude-b2", instanceId: "claude-2", priority: 1, enabled: true },
      ],
    };

    const coordinator = new ProviderFailoverCoordinator({
      desktopFlavor: "remote",
      now: () => BASE_NOW_MS,
      pools: [
        makePrimaryPool({
          strategy: "spread",
          spreadHysteresisRatio: 1.25,
        }),
        backupPool,
      ],
      snapshots: [
        { accountId: "codex-acct-1", health: "healthy", fiveHourWindow: { remainingPercent: 40 } },
        {
          accountId: "codex-acct-2",
          health: "healthy",
          fiveHourWindow: { remainingPercent: 49.6 },
        },
        { accountId: "claude-b1", health: "healthy", fiveHourWindow: { remainingPercent: 80 } },
        { accountId: "claude-b2", health: "healthy", fiveHourWindow: { remainingPercent: 70 } },
      ],
    });

    const primary = { provider: "codex", model: "gpt-6-astra" };
    const policy = {
      primaryAccountPoolId: "pool-codex-main",
      backupModelSelections: [
        {
          provider: "claudeAgent",
          model: "claude-opus-4-8",
          accountPoolId: "pool-claude-backup",
        },
        { provider: "grok", model: "grok-4.6" },
      ],
    };

    // Initial spread picks codex-acct-2 (49.6% > 40%).
    const turn1 = coordinator.selectTarget({ scopeId: "spread-thread", primary, policy });
    expect(turn1.selected?.accountId).toBe("codex-acct-2");

    // Next turn: codex-acct-1 rises to 61.5% (61.5 / 49.6 = 1.2399x < 1.25x) -> holds codex-acct-2!
    coordinator.updateAccountQuota({
      accountId: "codex-acct-1",
      health: "healthy",
      fiveHourWindow: { remainingPercent: 61.5 },
    });
    const turn2 = coordinator.selectTarget({ scopeId: "spread-thread", primary, policy });
    expect(turn2.selected?.accountId).toBe("codex-acct-2");
    expect(turn2.switched).toBe(false);

    // Exhaust both codex accounts -> enters pooled backup #0 on claude-b1 (80%).
    const visited = new Set<string>([failoverCandidateKey(turn2.selected!)]);
    const rot1 = coordinator.planFailover({
      scopeId: "spread-thread",
      primary,
      current: turn2.selected!,
      policy,
      turnPhase: "pre-action",
      trigger: "rate_limited",
      resetAt: isoAfterMinutes(30),
      visitedCandidateKeys: visited,
      attemptCount: 0,
    });
    expect(rot1.selected?.accountId).toBe("codex-acct-1");
    visited.add(failoverCandidateKey(rot1.selected!));

    const toBackup0 = coordinator.planFailover({
      scopeId: "spread-thread",
      primary,
      current: rot1.selected!,
      policy,
      turnPhase: "pre-action",
      trigger: "rate_limited",
      resetAt: isoAfterMinutes(25),
      visitedCandidateKeys: visited,
      attemptCount: rot1.attemptCount,
    });
    expect(toBackup0.kind).toBe("failover_backup_model");
    expect(toBackup0.selected?.accountId).toBe("claude-b1");
    expect(toBackup0.selected?.backupIndex).toBe(0);
    visited.add(failoverCandidateKey(toBackup0.selected!));

    // Failing claude-b1 rotates inside pool-claude-backup to claude-b2 BEFORE moving to grok!
    const backupRotate = coordinator.planFailover({
      scopeId: "spread-thread",
      primary,
      current: toBackup0.selected!,
      policy,
      turnPhase: "pre-action",
      trigger: "transient_5xx",
      visitedCandidateKeys: visited,
      attemptCount: toBackup0.attemptCount,
    });
    expect(backupRotate.kind).toBe("rotate_account");
    expect(backupRotate.selected?.accountId).toBe("claude-b2");
    expect(backupRotate.selected?.backupIndex).toBe(0);
    visited.add(failoverCandidateKey(backupRotate.selected!));

    // Failing claude-b2 then advances cleanly to backup #1 (grok-4.6).
    const toBackup1 = coordinator.planFailover({
      scopeId: "spread-thread",
      primary,
      current: backupRotate.selected!,
      policy,
      turnPhase: "pre-action",
      trigger: "transient_5xx",
      visitedCandidateKeys: visited,
      attemptCount: backupRotate.attemptCount,
    });
    expect(toBackup1.kind).toBe("failover_backup_model");
    expect(toBackup1.selected?.provider).toBe("grok");
    expect(toBackup1.selected?.backupIndex).toBe(1);
  });
});
