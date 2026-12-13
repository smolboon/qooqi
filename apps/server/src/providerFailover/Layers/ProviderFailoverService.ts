// FILE: ProviderFailoverService.ts
// Purpose: Effect Layer wrapping `ProviderFailoverCoordinator` with authoritative beta-gate
//          enforcement and interrupt-preserving failover execution.
// Layer: Server provider failover service implementation

import {
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
  type FailoverDecision,
  type FailoverTurnPhase,
} from "@qooqi/contracts";
import { Effect, Layer, Result } from "effect";

import {
  classifyProviderFailoverError,
  failoverCandidateKey,
  ProviderFailoverCoordinator,
  sanitizeFailoverReasonMessage,
  type ProviderFailoverCoordinatorOptions,
} from "../providerFailoverCoordinator.ts";
import {
  ProviderFailoverError,
  ProviderFailoverService,
  type ExecuteWithFailoverEffectInput,
  type ExecuteWithFailoverSuccess,
  type ProviderFailoverServiceShape,
} from "../Services/ProviderFailoverService.ts";

export type MakeProviderFailoverServiceOptions = ProviderFailoverCoordinatorOptions;

function featureDisabledError(operation: string): ProviderFailoverError {
  return new ProviderFailoverError({
    code: "FEATURE_DISABLED",
    message: `Provider account pools (${PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY}) are disabled on Stable builds (${operation}).`,
  });
}

function invalidConfigError(operation: string, cause: unknown): ProviderFailoverError {
  return new ProviderFailoverError({
    code: "INVALID_CONFIG",
    message: sanitizeFailoverReasonMessage(
      cause instanceof Error ? cause.message : String(cause),
      `Invalid provider failover configuration in ${operation}.`,
    ),
    cause,
  });
}

function mapFailureCode(decision: FailoverDecision): ProviderFailoverError["code"] {
  switch (decision.kind) {
    case "refuse_beta_disabled":
      return "FEATURE_DISABLED";
    case "refuse_post_action":
      return "POST_ACTION_REFUSED";
    case "exhausted":
      return "EXHAUSTED";
    default:
      return "EXECUTION_FAILED";
  }
}

export const makeProviderFailoverService = (
  options: MakeProviderFailoverServiceOptions = {},
): Effect.Effect<ProviderFailoverServiceShape> =>
  Effect.sync(() => {
    const coordinator = new ProviderFailoverCoordinator(options);

    const executeWithFailover = <A, E, R>(
      input: ExecuteWithFailoverEffectInput<A, E, R>,
    ): Effect.Effect<ExecuteWithFailoverSuccess<A>, ProviderFailoverError, R> =>
      Effect.gen(function* () {
        const classify = input.classifyError ?? classifyProviderFailoverError;
        const decisions: FailoverDecision[] = [];

        const initialDecision = coordinator.selectTarget({
          scopeId: input.scopeId,
          threadId: input.threadId,
          turnId: input.turnId,
          primary: input.primary,
          policy: input.policy,
          nowMs: input.nowMs,
          quotaOverrides: input.quotaOverrides,
        });
        decisions.push(initialDecision);

        if (!initialDecision.allowed || initialDecision.selected === null) {
          return yield* Effect.fail(
            new ProviderFailoverError({
              code: mapFailureCode(initialDecision),
              message: initialDecision.reasonMessage,
              decision: initialDecision,
              lastTarget: null,
              attempts: 0,
              decisions,
            }),
          );
        }

        let currentTarget = initialDecision.selected;
        const visited = new Set<string>([failoverCandidateKey(currentTarget)]);
        let failoverAttempts = initialDecision.attemptCount;
        let executionAttempts = 0;

        while (true) {
          executionAttempts += 1;
          let turnPhase: FailoverTurnPhase = "pre-action";
          const context = {
            attemptNumber: executionAttempts,
            markPostAction: () => {
              turnPhase = "post-action";
            },
            getTurnPhase: () => turnPhase,
          };

          // `Effect.result` catches typed failures `E` while preserving fiber interrupts and defects.
          const outcome = yield* Effect.result(input.attempt(currentTarget, context));
          if (Result.isSuccess(outcome)) {
            return {
              value: outcome.success,
              target: currentTarget,
              attempts: executionAttempts,
              decisions,
            } satisfies ExecuteWithFailoverSuccess<A>;
          }

          const activeTurnPhase = context.getTurnPhase();
          const failure = outcome.failure;
          const classified = classify(failure);
          if (classified === null) {
            const nonRetryableDecision: FailoverDecision = {
              kind: activeTurnPhase === "post-action" ? "refuse_post_action" : "exhausted",
              allowed: false,
              switched: false,
              turnPhase: activeTurnPhase,
              trigger: "account_unhealthy",
              selected: null,
              previous: currentTarget,
              earliestResetAt: null,
              returnToPrimaryAt: null,
              attemptCount: failoverAttempts,
              reasonCode: "non_failoverable_error",
              reasonMessage: sanitizeFailoverReasonMessage(
                failure instanceof Error ? failure.message : String(failure),
                "Execution failed with a non-failoverable error.",
              ),
            };
            decisions.push(nonRetryableDecision);
            return yield* Effect.fail(
              new ProviderFailoverError({
                code: "EXECUTION_FAILED",
                message: nonRetryableDecision.reasonMessage,
                decision: nonRetryableDecision,
                lastTarget: currentTarget,
                attempts: executionAttempts,
                decisions,
                cause: failure,
              }),
            );
          }

          const nextDecision = coordinator.planFailover({
            scopeId: input.scopeId,
            threadId: input.threadId,
            turnId: input.turnId,
            primary: input.primary,
            current: currentTarget,
            policy: input.policy,
            turnPhase: activeTurnPhase,
            trigger: classified.trigger,
            resetAt: classified.resetAt,
            errorMessage: classified.errorMessage,
            visitedCandidateKeys: visited,
            attemptCount: failoverAttempts,
            nowMs: input.nowMs,
            quotaOverrides: input.quotaOverrides,
          });
          decisions.push(nextDecision);

          if (!nextDecision.allowed || nextDecision.selected === null) {
            return yield* Effect.fail(
              new ProviderFailoverError({
                code: mapFailureCode(nextDecision),
                message: nextDecision.reasonMessage,
                decision: nextDecision,
                lastTarget: currentTarget,
                attempts: executionAttempts,
                decisions,
                cause: failure,
              }),
            );
          }

          currentTarget = nextDecision.selected;
          visited.add(failoverCandidateKey(currentTarget));
          failoverAttempts = nextDecision.attemptCount;
        }
      });

    return {
      enabled: coordinator.enabled,
      desktopFlavor: coordinator.desktopFlavor,
      betaFeatureKey: PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
      upsertPool: (config) =>
        coordinator.enabled
          ? Effect.try({
              try: () => coordinator.upsertPool(config),
              catch: (cause) => invalidConfigError("upsertPool", cause),
            })
          : Effect.fail(featureDisabledError("upsertPool")),
      removePool: (poolId) =>
        coordinator.enabled
          ? Effect.sync(() => coordinator.removePool(poolId))
          : Effect.fail(featureDisabledError("removePool")),
      getPool: (poolId) =>
        Effect.sync(() => (coordinator.enabled ? coordinator.getPool(poolId) : null)),
      listPools: () => Effect.sync(() => (coordinator.enabled ? coordinator.listPools() : [])),
      updateAccountQuota: (snapshot) =>
        Effect.try({
          try: () => coordinator.updateAccountQuota(snapshot),
          catch: (cause) => invalidConfigError("updateAccountQuota", cause),
        }),
      getAccountQuota: (accountId) => Effect.sync(() => coordinator.getAccountQuota(accountId)),
      recordAccountCooldown: (input) => Effect.sync(() => coordinator.recordAccountCooldown(input)),
      recordTargetCooldown: (input) => Effect.sync(() => coordinator.recordTargetCooldown(input)),
      selectTarget: (input) => Effect.sync(() => coordinator.selectTarget(input)),
      planFailover: (input) => Effect.sync(() => coordinator.planFailover(input)),
      executeWithFailover,
      getAuditEvents: (limit) => Effect.sync(() => coordinator.getAuditEvents(limit)),
      clearScopeState: (scopeId) => Effect.sync(() => coordinator.clearScopeState(scopeId)),
    } satisfies ProviderFailoverServiceShape;
  });

export const makeProviderFailoverServiceLayer = (
  options: MakeProviderFailoverServiceOptions = {},
): Layer.Layer<ProviderFailoverService> =>
  Layer.effect(ProviderFailoverService, makeProviderFailoverService(options));

/** Live layer using the host's runtime desktop flavor / beta feature gate. */
export const ProviderFailoverServiceLive = makeProviderFailoverServiceLayer();
