import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  ACCOUNT_POOL_MAX_MEMBERS,
  AccountPoolStrategy,
  BackupModelSelection,
  BackupModelSelectionList,
  DEFAULT_MIN_REMAINING_QUOTA_PERCENT,
  DEFAULT_SPREAD_HYSTERESIS_RATIO,
  FailoverAuditEvent,
  FailoverDecision,
  MAX_BACKUP_MODEL_SELECTIONS,
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
  ProviderAccountPoolConfig,
  ProviderAccountPoolMember,
  ProviderAccountQuotaSnapshot,
  ProviderFailoverPolicy,
} from "./providerFailover";

const decodeStrategy = Schema.decodeUnknownSync(AccountPoolStrategy);
const decodeMember = Schema.decodeUnknownSync(ProviderAccountPoolMember);
const decodePool = Schema.decodeUnknownSync(ProviderAccountPoolConfig);
const decodeBackup = Schema.decodeUnknownSync(BackupModelSelection);
const decodeBackupList = Schema.decodeUnknownSync(BackupModelSelectionList);
const decodePolicy = Schema.decodeUnknownSync(ProviderFailoverPolicy);
const decodeSnapshot = Schema.decodeUnknownSync(ProviderAccountQuotaSnapshot);
const decodeDecision = Schema.decodeUnknownSync(FailoverDecision);
const decodeAuditEvent = Schema.decodeUnknownSync(FailoverAuditEvent);

describe("providerFailover contracts", () => {
  it("exports the expected beta feature key", () => {
    expect(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY).toBe("providerAccountPools");
  });

  it("decodes supported AccountPoolStrategy literals and rejects unknown values", () => {
    expect(decodeStrategy("fill-first")).toBe("fill-first");
    expect(decodeStrategy("spread")).toBe("spread");
    expect(() => decodeStrategy("round-robin")).toThrow();
    expect(() => decodeStrategy("")).toThrow();
  });

  it("decodes ProviderAccountPoolMember with default enabled=true and optional weight", () => {
    const member = decodeMember({
      accountId: "acct-primary",
      instanceId: "codex",
      priority: 0,
    });
    expect(member).toEqual({
      accountId: "acct-primary",
      instanceId: "codex",
      priority: 0,
      enabled: true,
    });

    const weighted = decodeMember({
      accountId: "acct-secondary",
      instanceId: "codex-work",
      priority: 2,
      enabled: false,
      weight: 2.5,
    });
    expect(weighted.weight).toBe(2.5);
    expect(weighted.enabled).toBe(false);

    expect(() =>
      decodeMember({
        accountId: "acct-bad-weight",
        instanceId: "codex",
        priority: 0,
        weight: 0,
      }),
    ).toThrow();
    expect(() =>
      decodeMember({
        accountId: "acct-neg-priority",
        instanceId: "codex",
        priority: -1,
      }),
    ).toThrow();
    expect(() =>
      decodeMember({
        accountId: "acct\nctrl",
        instanceId: "codex",
        priority: 0,
      }),
    ).toThrow();
  });

  it("defaults spreadHysteresisRatio to 1.25 and constrains it to [1.0, 5.0]", () => {
    const pool = decodePool({
      poolId: "pool-codex",
      provider: "codex",
      strategy: "spread",
      members: [{ accountId: "acct-1", instanceId: "codex", priority: 0 }],
    });
    expect(pool.spreadHysteresisRatio).toBe(DEFAULT_SPREAD_HYSTERESIS_RATIO);
    expect(pool.minRemainingQuotaPercent).toBe(DEFAULT_MIN_REMAINING_QUOTA_PERCENT);

    expect(
      decodePool({
        poolId: "pool-min",
        provider: "codex",
        strategy: "spread",
        spreadHysteresisRatio: 1,
        members: [],
      }).spreadHysteresisRatio,
    ).toBe(1);

    expect(
      decodePool({
        poolId: "pool-max",
        provider: "codex",
        strategy: "spread",
        spreadHysteresisRatio: 5,
        members: [],
      }).spreadHysteresisRatio,
    ).toBe(5);

    for (const invalidRatio of [0.99, 0, -1.25, 5.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        decodePool({
          poolId: "pool-invalid-ratio",
          provider: "codex",
          strategy: "spread",
          spreadHysteresisRatio: invalidRatio,
          members: [],
        }),
      ).toThrow();
    }
  });

  it("enforces max 100 members and unique accountId values in ProviderAccountPoolConfig", () => {
    const maxMembers = Array.from({ length: ACCOUNT_POOL_MAX_MEMBERS }, (_, index) => ({
      accountId: `acct-${index}`,
      instanceId: "codex",
      priority: index,
      enabled: true,
    }));

    const validPool = decodePool({
      poolId: "pool-100",
      provider: "codex",
      strategy: "fill-first",
      minRemainingQuotaPercent: 10,
      members: maxMembers,
    });
    expect(validPool.members).toHaveLength(100);

    expect(() =>
      decodePool({
        poolId: "pool-101",
        provider: "codex",
        strategy: "fill-first",
        members: [
          ...maxMembers,
          { accountId: "acct-100", instanceId: "codex", priority: 100, enabled: true },
        ],
      }),
    ).toThrow();

    expect(() =>
      decodePool({
        poolId: "pool-dup",
        provider: "codex",
        strategy: "fill-first",
        members: [
          { accountId: "acct-same", instanceId: "codex-a", priority: 0 },
          { accountId: "acct-same", instanceId: "codex-b", priority: 1 },
        ],
      }),
    ).toThrow();

    expect(() =>
      decodePool({
        poolId: "pool-dup-trimmed",
        provider: "codex",
        strategy: "fill-first",
        members: [
          { accountId: "acct-same", instanceId: "codex-a", priority: 0 },
          { accountId: "  acct-same  ", instanceId: "codex-b", priority: 1 },
        ],
      }),
    ).toThrow();
  });

  it("validates minRemainingQuotaPercent within [0, 100]", () => {
    expect(
      decodePool({
        poolId: "pool-q0",
        provider: "claudeAgent",
        strategy: "fill-first",
        minRemainingQuotaPercent: 0,
        members: [],
      }).minRemainingQuotaPercent,
    ).toBe(0);

    expect(
      decodePool({
        poolId: "pool-q100",
        provider: "claudeAgent",
        strategy: "fill-first",
        minRemainingQuotaPercent: 100,
        members: [],
      }).minRemainingQuotaPercent,
    ).toBe(100);

    for (const invalid of [-0.1, 100.1, Number.NaN]) {
      expect(() =>
        decodePool({
          poolId: "pool-q-bad",
          provider: "claudeAgent",
          strategy: "fill-first",
          minRemainingQuotaPercent: invalid,
          members: [],
        }),
      ).toThrow();
    }
  });

  it("validates BackupModelSelection and caps BackupModelSelectionList at 8 entries", () => {
    const single = decodeBackup({
      provider: "claudeAgent",
      model: "claude-opus-4-8",
      instanceId: "claude-work",
      accountPoolId: "pool-claude",
    });
    expect(single.accountPoolId).toBe("pool-claude");

    const eightBackups = Array.from({ length: MAX_BACKUP_MODEL_SELECTIONS }, (_, index) => ({
      provider: "codex",
      model: `gpt-backup-${index}`,
    }));
    expect(decodeBackupList(eightBackups)).toHaveLength(8);

    expect(() =>
      decodeBackupList([...eightBackups, { provider: "grok", model: "grok-4.6" }]),
    ).toThrow();

    const policy = decodePolicy({
      primaryAccountPoolId: "pool-primary",
      backupModelSelections: eightBackups,
    });
    expect(policy.backupModelSelections).toHaveLength(8);
    expect(policy.autoReturnToPrimary).toBe(true);
    expect(policy.maxFailoverAttempts).toBe(16);
  });

  it("decodes ProviderAccountQuotaSnapshot, FailoverDecision, and secret-free FailoverAuditEvent", () => {
    const snapshot = decodeSnapshot({
      accountId: "acct-1",
      health: "healthy",
      fiveHourWindow: {
        remainingPercent: 64.5,
        resetAt: "2026-12-14T04:00:00.000Z",
      },
      weeklyWindow: {
        remainingPercent: 82,
        resetAt: "2026-12-20T00:00:00.000Z",
      },
      cooldownUntil: null,
      resetAt: null,
    });
    expect(snapshot.fiveHourWindow?.remainingPercent).toBe(64.5);

    const decision = decodeDecision({
      kind: "failover_backup_model",
      allowed: true,
      switched: true,
      turnPhase: "pre-action",
      trigger: "rate_limited",
      selected: {
        provider: "claudeAgent",
        model: "claude-opus-4-8",
        instanceId: "claudeAgent",
        accountId: "acct-claude-1",
        accountPoolId: "pool-claude",
        isPrimary: false,
        backupIndex: 0,
      },
      previous: {
        provider: "codex",
        model: "gpt-6-astra",
        instanceId: "codex",
        accountId: "acct-codex-1",
        accountPoolId: "pool-codex",
        isPrimary: true,
        backupIndex: null,
      },
      earliestResetAt: "2026-12-14T01:00:00.000Z",
      returnToPrimaryAt: "2026-12-14T01:00:00.000Z",
      attemptCount: 1,
      reasonCode: "backup_model_selected",
      reasonMessage: "Primary pool exhausted; routed to ordered backup #1.",
    });
    expect(decision.selected?.backupIndex).toBe(0);

    const audit = decodeAuditEvent({
      eventId: "evt-failover-1",
      timestamp: "2026-12-14T00:00:00.000Z",
      poolId: "pool-codex",
      strategy: "spread",
      turnPhase: "pre-action",
      trigger: "rate_limited",
      decisionKind: "failover_backup_model",
      fromTarget: decision.previous,
      toTarget: decision.selected,
      earliestResetAt: decision.earliestResetAt,
      returnToPrimaryAt: decision.returnToPrimaryAt,
      attemptCount: 1,
      betaGated: false,
      reasonCode: decision.reasonCode,
      reasonMessage: decision.reasonMessage,
    });
    expect(audit.betaGated).toBe(false);
    expect(Object.keys(audit)).not.toContain("token");
    expect(Object.keys(audit)).not.toContain("apiKey");
    expect(Object.keys(audit)).not.toContain("secret");
    expect(Object.keys(audit)).not.toContain("authorization");
  });
});
