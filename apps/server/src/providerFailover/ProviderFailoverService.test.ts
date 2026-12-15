import {
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
  type ProviderAccountPoolConfig,
} from "@qooqi/contracts";
import { Cause, Effect, Exit, Fiber, Result } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeProviderFailoverServiceLayer } from "./Layers/ProviderFailoverService.ts";
import { ProviderFailoverService } from "./Services/ProviderFailoverService.ts";

const BASE_NOW_MS = Date.parse("2026-12-14T15:00:00.000Z");

const SAMPLE_POOL: ProviderAccountPoolConfig = {
  poolId: "pool-claude",
  provider: "claudeAgent",
  strategy: "spread",
  spreadHysteresisRatio: 1.25,
  minRemainingQuotaPercent: 5,
  members: [
    { accountId: "claude-a", instanceId: "claude-1", priority: 0, enabled: true },
    { accountId: "claude-b", instanceId: "claude-2", priority: 1, enabled: true },
  ],
};

describe("ProviderFailoverService (Effect layer)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("supports pool registration, pre-action failover, and post-action refusal on pre-release flavors", async () => {
    const layer = makeProviderFailoverServiceLayer({
      desktopFlavor: "remote",
      now: () => BASE_NOW_MS,
    });

    const program = Effect.gen(function* () {
      const service = yield* ProviderFailoverService;
      expect(service.enabled).toBe(true);
      expect(service.betaFeatureKey).toBe(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY);

      yield* service.upsertPool(SAMPLE_POOL);
      yield* service.updateAccountQuota({
        accountId: "claude-a",
        health: "healthy",
        fiveHourWindow: { remainingPercent: 80 },
      });
      yield* service.updateAccountQuota({
        accountId: "claude-b",
        health: "healthy",
        fiveHourWindow: { remainingPercent: 75 },
      });

      const primary = { provider: "claudeAgent", model: "claude-opus-4-8" };
      const policy = {
        primaryAccountPoolId: "pool-claude",
        backupModelSelections: [{ provider: "codex", model: "gpt-6-astra" }],
      };

      // Pre-action 429 rotates cleanly from claude-a to claude-b.
      const seenAccounts: string[] = [];
      const success = yield* service.executeWithFailover({
        scopeId: "effect-pre",
        primary,
        policy,
        attempt: (target) =>
          Effect.gen(function* () {
            seenAccounts.push(`${target.provider}:${target.accountId ?? "none"}`);
            if (seenAccounts.length === 1) {
              return yield* Effect.fail({
                httpStatus: 429,
                resetAt: new Date(BASE_NOW_MS + 600_000).toISOString(),
              });
            }
            return `ok:${target.accountId}`;
          }),
      });
      expect(success.value).toBe("ok:claude-b");
      expect(success.attempts).toBe(2);
      expect(seenAccounts).toEqual(["claudeAgent:claude-a", "claudeAgent:claude-b"]);

      // Post-action transient error is refused with POST_ACTION_REFUSED.
      const postFailure = yield* service
        .executeWithFailover({
          scopeId: "effect-post",
          primary,
          policy,
          attempt: (_target, context) =>
            Effect.gen(function* () {
              context.markPostAction();
              return yield* Effect.fail({ httpStatus: 503 });
            }),
        })
        .pipe(Effect.result);

      expect(Result.isFailure(postFailure)).toBe(true);
      if (Result.isFailure(postFailure)) {
        expect(postFailure.failure.code).toBe("POST_ACTION_REFUSED");
        expect(postFailure.failure.attempts).toBe(1);
      }

      const audits = yield* service.getAuditEvents();
      expect(audits.length).toBeGreaterThanOrEqual(4);
    });

    await Effect.runPromise(program.pipe(Effect.provide(layer)));
  });

  it("refuses pool mutations and failover authoritatively on Stable builds", async () => {
    const layer = makeProviderFailoverServiceLayer({
      desktopFlavor: "production",
      now: () => BASE_NOW_MS,
      pools: [SAMPLE_POOL],
    });

    const program = Effect.gen(function* () {
      const service = yield* ProviderFailoverService;
      expect(service.enabled).toBe(false);

      // Persisted pools are inert/hidden on Stable, and mutations fail with FEATURE_DISABLED.
      expect(yield* service.getPool("pool-claude")).toBeNull();
      expect(yield* service.listPools()).toEqual([]);

      const upsertOutcome = yield* service.upsertPool(SAMPLE_POOL).pipe(Effect.result);
      expect(Result.isFailure(upsertOutcome)).toBe(true);
      if (Result.isFailure(upsertOutcome)) {
        expect(upsertOutcome.failure.code).toBe("FEATURE_DISABLED");
      }

      const execOutcome = yield* service
        .executeWithFailover({
          scopeId: "stable-effect",
          primary: { provider: "claudeAgent", model: "claude-opus-4-8" },
          policy: {
            primaryAccountPoolId: "pool-claude",
            backupModelSelections: [{ provider: "codex", model: "gpt-6-astra" }],
          },
          attempt: () => Effect.fail({ httpStatus: 503 }),
        })
        .pipe(Effect.result);

      expect(Result.isFailure(execOutcome)).toBe(true);
      if (Result.isFailure(execOutcome)) {
        expect(execOutcome.failure.code).toBe("FEATURE_DISABLED");
        expect(execOutcome.failure.attempts).toBe(1);
        expect(execOutcome.failure.decision?.kind).toBe("refuse_beta_disabled");
      }
    });

    await Effect.runPromise(program.pipe(Effect.provide(layer)));
  });

  it("propagates Effect fiber interruption without triggering failover retries", async () => {
    const layer = makeProviderFailoverServiceLayer({
      desktopFlavor: "remote",
      now: () => BASE_NOW_MS,
      pools: [SAMPLE_POOL],
    });

    let attempts = 0;
    const program = Effect.gen(function* () {
      const service = yield* ProviderFailoverService;
      const fiber = yield* Effect.forkChild(
        service.executeWithFailover({
          scopeId: "interrupt-test",
          primary: { provider: "claudeAgent", model: "claude-opus-4-8" },
          policy: {
            primaryAccountPoolId: "pool-claude",
            backupModelSelections: [{ provider: "codex", model: "gpt-6-astra" }],
          },
          attempt: () =>
            Effect.suspend(() => {
              attempts += 1;
              return Effect.never;
            }),
        }),
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }
      expect(attempts).toBe(1);
    });

    await Effect.runPromise(program.pipe(Effect.provide(layer)));
  });
});
