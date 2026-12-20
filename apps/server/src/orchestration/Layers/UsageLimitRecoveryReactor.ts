// FILE: UsageLimitRecoveryReactor.ts
// Purpose: Restore durable usage-limit waits, optionally evaluate beta-gated account-pool
//          and ordered backup-model failover, and ask the command model to resume due work.
// Layer: Orchestration deadline scheduling; provider execution stays in its delivery lane.

import {
  CommandId,
  defaultInstanceIdForDriver,
  type BackupModelSelection,
  type FailoverCandidateTarget,
  type FailoverDecision,
  type ModelSelection,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
  type ProviderAccountPoolConfig,
  type ProviderAccountQuotaSnapshot,
  type ProviderFailoverPolicy,
  type ProviderKind,
  type ServerSettings,
  type ThreadId,
} from "@qooqi/contracts";
import {
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { Cause, Clock, Duration, Effect, Layer, Option, Queue, Schedule, Stream } from "effect";

import { SERVER_DESKTOP_FLAVOR } from "../../betaFeatureGate.ts";
import type { PrimaryTargetSelection } from "../../providerFailover/providerFailoverCoordinator.ts";
import {
  ProviderFailoverService,
  type ProviderFailoverServiceShape,
} from "../../providerFailover/Services/ProviderFailoverService.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  UsageLimitRecoveryReactor,
  type UsageLimitRecoveryReactorShape,
} from "../Services/UsageLimitRecoveryReactor.ts";

const RECHECK_INTERVAL_MS = 60_000;
const RETRY_INTERVAL_MS = 5_000;
type Recovery = NonNullable<OrchestrationThreadShell["usageLimitRecovery"]>;

export interface UsageLimitFailoverPolicyInput {
  readonly threadId: ThreadId;
  readonly recovery: Recovery;
  readonly settings: ServerSettings;
}

export type UsageLimitFailoverPolicyResolver = (
  input: UsageLimitFailoverPolicyInput,
) =>
  | Partial<ProviderFailoverPolicy>
  | null
  | undefined
  | Effect.Effect<Partial<ProviderFailoverPolicy> | null | undefined>;

export interface UsageLimitFailoverDecisionEvent {
  readonly threadId: ThreadId;
  readonly recovery: Recovery;
  readonly decision: FailoverDecision;
}

export interface UsageLimitRecoveryReactorOptions {
  /** Overrides the active desktop flavor for authoritative Stable beta gating. */
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Optional default failover policy (e.g. primaryAccountPoolId, ordered backupModelSelections). */
  readonly failoverPolicy?: Partial<ProviderFailoverPolicy> | undefined;
  /** Optional per-thread/recovery failover policy resolver. */
  readonly resolveFailoverPolicy?: UsageLimitFailoverPolicyResolver | undefined;
  /** Optional observer called whenever a beta-gated failover decision is evaluated. */
  readonly onFailoverDecision?:
    | ((event: UsageLimitFailoverDecisionEvent) => void | Effect.Effect<void>)
    | undefined;
  /** Optional wall-clock override for deterministic testing (defaults to `Date.now`). */
  readonly nowMs?: (() => number) | undefined;
}

interface ThreadFailoverProgress {
  readonly primary: PrimaryTargetSelection;
  readonly visitedCandidateKeys: Set<string>;
  attemptCount: number;
}

type AccountPoolSchedulerModule = typeof import("../../providerFailover/accountPoolScheduler.ts");
let cachedPoolSchedulerPromise: Promise<AccountPoolSchedulerModule> | undefined;

function loadAccountPoolScheduler(): Effect.Effect<AccountPoolSchedulerModule> {
  return Effect.promise(() => {
    cachedPoolSchedulerPromise ??= import("../../providerFailover/accountPoolScheduler.ts");
    return cachedPoolSchedulerPromise;
  });
}

function recoveryKey(threadId: ThreadId, recoveryId: string): string {
  return JSON.stringify([threadId, recoveryId]);
}

function candidateKey(target: {
  readonly provider: string;
  readonly model: string;
  readonly instanceId: string;
  readonly accountId?: string | undefined;
  readonly accountPoolId?: string | undefined;
}): string {
  return JSON.stringify([
    target.provider,
    target.model,
    target.instanceId,
    target.accountId ?? null,
    target.accountPoolId ?? null,
  ]);
}

function isSameSelectionTarget(
  recovery: Recovery,
  target: Pick<FailoverCandidateTarget, "provider" | "instanceId" | "model">,
): boolean {
  return (
    target.provider === recovery.provider &&
    target.instanceId === recovery.providerInstanceId &&
    target.model === recovery.model
  );
}

/**
 * Resolves the matching same-provider account pool for a rate-limited thread.
 * Prefers an explicit `primaryAccountPoolId` when configured; otherwise matches a
 * registered pool for `provider` that owns `instanceId` (or the first pool for `provider`
 * with an enabled member).
 */
export function resolveMatchingAccountPool(
  pools: ReadonlyArray<ProviderAccountPoolConfig>,
  provider: string,
  instanceId: string,
  explicitPoolId?: string,
): ProviderAccountPoolConfig | null {
  if (explicitPoolId !== undefined) {
    const explicit = pools.find((pool) => pool.poolId === explicitPoolId);
    return explicit !== undefined && explicit.provider === provider ? explicit : null;
  }
  const sameProvider = pools.filter((pool) => pool.provider === provider);
  if (sameProvider.length === 0) return null;
  const owningPool = sameProvider.find((pool) =>
    pool.members.some((member) => member.instanceId === instanceId),
  );
  if (owningPool !== undefined) return owningPool;
  return sameProvider.find((pool) => pool.members.some((member) => member.enabled)) ?? null;
}

function resolveCurrentBackupIndex(
  recovery: Recovery,
  backups: ReadonlyArray<BackupModelSelection>,
  pools: ReadonlyArray<ProviderAccountPoolConfig>,
): number | null {
  for (let index = 0; index < backups.length; index += 1) {
    const backup = backups[index];
    if (!backup || backup.provider !== recovery.provider || backup.model !== recovery.model) {
      continue;
    }
    if (backup.accountPoolId !== undefined) {
      const backupPool = pools.find((pool) => pool.poolId === backup.accountPoolId);
      if (
        backupPool !== undefined &&
        backupPool.members.some((member) => member.instanceId === recovery.providerInstanceId)
      ) {
        return index;
      }
    }
    const backupInstanceId = backup.instanceId ?? defaultInstanceIdForDriver(backup.provider);
    if (backupInstanceId === recovery.providerInstanceId) {
      return index;
    }
  }
  return null;
}

function changesRecovery(event: OrchestrationEvent): boolean {
  return (
    event.type === "thread.archived" ||
    event.type === "thread.deleted" ||
    (event.type === "thread.meta-updated" && event.payload.usageLimitRecovery !== undefined)
  );
}

function toTargetModelSelection(target: FailoverCandidateTarget): ModelSelection {
  return {
    provider: target.provider as ProviderKind,
    instanceId: target.instanceId,
    model: target.model,
  } as ModelSelection;
}

function loadPoolSnapshots(
  failoverService: ProviderFailoverServiceShape,
  pool: ProviderAccountPoolConfig,
): Effect.Effect<Map<string, ProviderAccountQuotaSnapshot>> {
  return Effect.forEach(pool.members, (member) =>
    failoverService
      .getAccountQuota(member.accountId)
      .pipe(Effect.map((snapshot) => [member.accountId, snapshot] as const)),
  ).pipe(
    Effect.map((entries) => {
      const snapshots = new Map<string, ProviderAccountQuotaSnapshot>();
      for (const [accountId, snapshot] of entries) {
        if (snapshot !== null) {
          snapshots.set(accountId, snapshot);
        }
      }
      return snapshots;
    }),
  );
}

export const makeUsageLimitRecoveryReactorLive = (options?: UsageLimitRecoveryReactorOptions) =>
  Layer.effect(
    UsageLimitRecoveryReactor,
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const query = yield* ProjectionSnapshotQuery;
      const serverSettings = yield* ServerSettingsService;
      const providerCommands = yield* Effect.serviceOption(ProviderCommandReactor);
      const providerFailover = yield* Effect.serviceOption(ProviderFailoverService);
      const desktopFlavor = options?.desktopFlavor ?? SERVER_DESKTOP_FLAVOR;
      const getNowMs = options?.nowMs ?? Date.now;

      const isFailoverEnabled = (): boolean =>
        isBetaFeatureEnabled(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE, desktopFlavor) &&
        Option.isSome(providerFailover) &&
        providerFailover.value.enabled;

      const resolvePolicy = (
        input: UsageLimitFailoverPolicyInput,
      ): Effect.Effect<Partial<ProviderFailoverPolicy> | null> => {
        if (options?.resolveFailoverPolicy !== undefined) {
          const resolved = options.resolveFailoverPolicy(input);
          if (Effect.isEffect(resolved)) {
            return resolved.pipe(Effect.map((value) => value ?? options.failoverPolicy ?? null));
          }
          return Effect.succeed(resolved ?? options.failoverPolicy ?? null);
        }
        return Effect.succeed(options?.failoverPolicy ?? null);
      };

      const notifyFailoverDecision = (
        event: UsageLimitFailoverDecisionEvent,
      ): Effect.Effect<void> => {
        if (options?.onFailoverDecision === undefined) return Effect.void;
        return Effect.suspend(() => {
          const result = options.onFailoverDecision!(event);
          return Effect.isEffect(result) ? result : Effect.void;
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            return Effect.logWarning("usage-limit failover observer failed", {
              threadId: event.threadId,
              cause: Cause.pretty(cause),
            });
          }),
        );
      };

      const runSession = Effect.scoped(
        Effect.gen(function* () {
          const recoveries = new Map<ThreadId, Recovery>();
          const retryNotBefore = new Map<string, number>();
          const failoverNotBefore = new Map<string, number>();
          const threadFailover = new Map<ThreadId, ThreadFailoverProgress>();
          const cancellations = new Map<string, { threadId: ThreadId; recovery: Recovery }>();
          const wakeups = yield* Queue.sliding<void>(1);
          // Attach both streams before reading state; settings toggles and new waits
          // cannot fall into the startup snapshot gap.
          const events = yield* engine.subscribeDomainEvents;
          const settingsChanges = yield* serverSettings.subscribeChanges;
          const loadInitialRecoveries = query.listActiveUsageLimitRecoveryThreads
            ? query.listActiveUsageLimitRecoveryThreads()
            : query.getShellSnapshot().pipe(
                Effect.map((shell) => ({
                  snapshotSequence: shell.snapshotSequence,
                  threads: shell.threads.flatMap((thread) =>
                    thread.archivedAt == null && thread.usageLimitRecovery != null
                      ? [{ id: thread.id, usageLimitRecovery: thread.usageLimitRecovery }]
                      : [],
                  ),
                })),
              );
          const snapshot = yield* loadInitialRecoveries.pipe(
            Effect.tapError((error) =>
              Effect.logWarning("failed to restore usage-limit waits", { error }),
            ),
            Effect.retry(Schedule.spaced(Duration.millis(RETRY_INTERVAL_MS))),
          );
          for (const thread of snapshot.threads) {
            recoveries.set(thread.id, thread.usageLimitRecovery);
          }

          const cancelRecovery = (threadId: ThreadId, recovery: Recovery) =>
            cancellations.set(recoveryKey(threadId, recovery.id), { threadId, recovery });

          const isDeliveryBlocked = (threadId: ThreadId): Effect.Effect<boolean> => {
            if (Option.isNone(providerCommands)) return Effect.succeed(false);
            return providerCommands.value.listBlockingDeliveries({ threadId, limit: 1 }).pipe(
              Effect.map((deliveries) => deliveries.length > 0),
              Effect.catch(() => Effect.succeed(true)),
            );
          };

          const dispatchFailoverSwitch = (input: {
            readonly threadId: ThreadId;
            readonly recovery: Recovery;
            readonly target: FailoverCandidateTarget;
            readonly primary: PrimaryTargetSelection;
            readonly current: FailoverCandidateTarget;
            readonly attemptCount: number;
            readonly nowMs: number;
          }): Effect.Effect<boolean> =>
            Effect.gen(function* () {
              const key = recoveryKey(input.threadId, input.recovery.id);
              const switched = yield* engine
                .dispatch({
                  type: "thread.meta.update",
                  commandId: CommandId.makeUnsafe(
                    `server:usage-limit-failover-switch:${crypto.randomUUID()}`,
                  ),
                  threadId: input.threadId,
                  modelSelection: toTargetModelSelection(input.target),
                  ...(input.recovery.goalPausedAt !== undefined ? { goalPaused: false } : {}),
                })
                .pipe(
                  Effect.as(true),
                  Effect.catchTag("OrchestrationCommandInvariantError", () =>
                    Effect.succeed(false),
                  ),
                  Effect.catchCause((cause) => {
                    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
                    return Effect.logWarning("failed to switch thread for usage-limit failover", {
                      threadId: input.threadId,
                      cause: Cause.pretty(cause),
                    }).pipe(Effect.as(false));
                  }),
                );

              if (!switched) {
                return false;
              }

              const existingProgress = threadFailover.get(input.threadId);
              const nextVisited = new Set(existingProgress?.visitedCandidateKeys ?? []);
              nextVisited.add(candidateKey(input.current));
              nextVisited.add(candidateKey(input.target));
              threadFailover.delete(input.threadId);
              threadFailover.set(input.threadId, {
                primary: input.primary,
                visitedCandidateKeys: nextVisited,
                attemptCount: input.attemptCount,
              });
              while (threadFailover.size > 512) {
                const oldest = threadFailover.keys().next();
                if (oldest.done) break;
                threadFailover.delete(oldest.value);
              }

              failoverNotBefore.delete(key);
              retryNotBefore.delete(key);
              if (recoveries.get(input.threadId)?.id === input.recovery.id) {
                recoveries.delete(input.threadId);
              }

              yield* engine
                .dispatch({
                  type: "thread.turn.resume",
                  commandId: CommandId.makeUnsafe(
                    `server:usage-limit-failover-resume:${crypto.randomUUID()}`,
                  ),
                  threadId: input.threadId,
                  createdAt: new Date(input.nowMs).toISOString(),
                })
                .pipe(
                  Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.void),
                  Effect.catchCause((cause) => {
                    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
                    return Effect.logWarning(
                      "failed to resume thread after usage-limit failover switch",
                      {
                        threadId: input.threadId,
                        cause: Cause.pretty(cause),
                      },
                    );
                  }),
                );

              return true;
            });

          const evaluateFailover = (input: {
            readonly threadId: ThreadId;
            readonly recovery: Recovery;
            readonly settings: ServerSettings;
            readonly nowMs: number;
            readonly dueInMs: number;
          }): Effect.Effect<
            | { readonly outcome: "none" }
            | { readonly outcome: "switched" }
            | { readonly outcome: "deferred"; readonly nextDelayMs: number }
          > =>
            Effect.gen(function* () {
              if (!isFailoverEnabled() || Option.isNone(providerFailover)) {
                return { outcome: "none" as const };
              }
              const failoverService = providerFailover.value;
              const { threadId, recovery, settings, nowMs, dueInMs } = input;
              const key = recoveryKey(threadId, recovery.id);

              if (dueInMs > 0) {
                const blockedUntilMs = failoverNotBefore.get(key);
                if (blockedUntilMs !== undefined && blockedUntilMs > nowMs) {
                  return {
                    outcome: "deferred" as const,
                    nextDelayMs: Math.min(dueInMs, blockedUntilMs - nowMs),
                  };
                }
              }

              const retryInMs = (retryNotBefore.get(key) ?? 0) - (yield* Clock.currentTimeMillis);
              if (retryInMs > 0) {
                return {
                  outcome: "deferred" as const,
                  nextDelayMs: dueInMs > 0 ? Math.min(dueInMs, retryInMs) : retryInMs,
                };
              }

              const resolvedPolicy = yield* resolvePolicy({ threadId, recovery, settings });
              const pools = yield* failoverService.listPools();
              const progress = threadFailover.get(threadId);
              const backupModelSelections = resolvedPolicy?.backupModelSelections ?? [];
              const backupIndex =
                progress !== undefined
                  ? resolveCurrentBackupIndex(recovery, backupModelSelections, pools)
                  : null;
              const primaryProvider = progress?.primary.provider ?? recovery.provider;
              const primaryInstanceId = progress?.primary.instanceId ?? recovery.providerInstanceId;
              const matchingPrimaryPool = resolveMatchingAccountPool(
                pools,
                primaryProvider,
                primaryInstanceId,
                resolvedPolicy?.primaryAccountPoolId,
              );

              if (matchingPrimaryPool === null && backupModelSelections.length === 0) {
                return { outcome: "none" as const };
              }

              if (yield* isDeliveryBlocked(threadId)) {
                return {
                  outcome: "deferred" as const,
                  nextDelayMs:
                    dueInMs > 0 ? Math.min(dueInMs, RETRY_INTERVAL_MS) : RETRY_INTERVAL_MS,
                };
              }

              const effectivePolicy: Partial<ProviderFailoverPolicy> = {
                ...resolvedPolicy,
                ...(matchingPrimaryPool !== null &&
                resolvedPolicy?.primaryAccountPoolId === undefined
                  ? { primaryAccountPoolId: matchingPrimaryPool.poolId }
                  : {}),
                backupModelSelections,
              };

              const activeBackupPoolId =
                backupIndex !== null
                  ? backupModelSelections[backupIndex]?.accountPoolId
                  : undefined;
              const currentPool =
                activeBackupPoolId !== undefined
                  ? (pools.find((pool) => pool.poolId === activeBackupPoolId) ?? null)
                  : matchingPrimaryPool;
              const currentMember = currentPool?.members.find(
                (member) => member.instanceId === recovery.providerInstanceId,
              );
              const primary: PrimaryTargetSelection = progress?.primary ?? {
                provider: recovery.provider,
                model: recovery.model,
                instanceId: recovery.providerInstanceId,
                ...(currentMember !== undefined ? { accountId: currentMember.accountId } : {}),
              };
              const current: FailoverCandidateTarget = {
                provider: recovery.provider,
                model: recovery.model,
                instanceId: recovery.providerInstanceId,
                ...(currentMember !== undefined ? { accountId: currentMember.accountId } : {}),
                ...(currentPool !== null ? { accountPoolId: currentPool.poolId } : {}),
                isPrimary: backupIndex === null,
                backupIndex,
              };

              if (dueInMs > 0) {
                const decision = yield* failoverService.planFailover({
                  scopeId: threadId,
                  threadId,
                  turnId: recovery.turnId,
                  primary,
                  current,
                  policy: effectivePolicy,
                  turnPhase: "pre-action",
                  trigger: "usage_limit",
                  resetAt: recovery.resetAt,
                  ...(progress !== undefined
                    ? { visitedCandidateKeys: progress.visitedCandidateKeys }
                    : {}),
                  attemptCount: progress?.attemptCount ?? 0,
                  nowMs,
                });
                yield* notifyFailoverDecision({ threadId, recovery, decision });

                if (
                  decision.allowed &&
                  decision.selected !== null &&
                  !isSameSelectionTarget(recovery, decision.selected)
                ) {
                  retryNotBefore.set(key, (yield* Clock.currentTimeMillis) + RETRY_INTERVAL_MS);
                  const switched = yield* dispatchFailoverSwitch({
                    threadId,
                    recovery,
                    target: decision.selected,
                    primary,
                    current,
                    attemptCount: decision.attemptCount,
                    nowMs,
                  });
                  return switched
                    ? { outcome: "switched" as const }
                    : { outcome: "deferred" as const, nextDelayMs: RETRY_INTERVAL_MS };
                }

                const resetAtMs = Date.parse(recovery.resetAt);
                const earliestResetMs = decision.earliestResetAt
                  ? Date.parse(decision.earliestResetAt)
                  : Number.NaN;
                if (
                  Number.isFinite(earliestResetMs) &&
                  earliestResetMs > nowMs &&
                  earliestResetMs < resetAtMs
                ) {
                  failoverNotBefore.set(key, earliestResetMs);
                  return {
                    outcome: "deferred" as const,
                    nextDelayMs: earliestResetMs - nowMs,
                  };
                }
                failoverNotBefore.set(key, resetAtMs);
                return { outcome: "none" as const };
              }

              // Due wait (`dueInMs <= 0`): honor spread 1.25x hysteresis before switching accounts,
              // or allow fill-first auto-return-to-primary / backup takeover if current is still blocked.
              if (
                matchingPrimaryPool !== null &&
                matchingPrimaryPool.strategy === "spread" &&
                currentMember !== undefined &&
                current.isPrimary
              ) {
                const [scheduler, snapshots] = yield* Effect.all([
                  loadAccountPoolScheduler(),
                  loadPoolSnapshots(failoverService, matchingPrimaryPool),
                ]);
                const poolResult = scheduler.selectPoolAccount({
                  pool: matchingPrimaryPool,
                  snapshots,
                  nowMs,
                  activeAccountId: currentMember.accountId,
                  autoReturnToPrimary: effectivePolicy.autoReturnToPrimary ?? true,
                });
                if (poolResult.selected !== null && !poolResult.switched) {
                  const holdDecision: FailoverDecision = {
                    kind: "stay_current",
                    allowed: true,
                    switched: false,
                    turnPhase: "pre-action",
                    trigger: "initial_selection",
                    selected: current,
                    previous: current,
                    earliestResetAt: poolResult.earliestResetAt,
                    returnToPrimaryAt: poolResult.primaryResetAt,
                    attemptCount: progress?.attemptCount ?? 0,
                    reasonCode: poolResult.reasonCode,
                    reasonMessage: poolResult.reasonMessage,
                  };
                  yield* notifyFailoverDecision({ threadId, recovery, decision: holdDecision });
                  return { outcome: "none" as const };
                }
              }

              const decision = yield* failoverService.selectTarget({
                scopeId: threadId,
                threadId,
                turnId: recovery.turnId,
                primary,
                policy: effectivePolicy,
                nowMs,
              });
              yield* notifyFailoverDecision({ threadId, recovery, decision });

              if (
                decision.allowed &&
                decision.selected !== null &&
                !isSameSelectionTarget(recovery, decision.selected)
              ) {
                retryNotBefore.set(key, (yield* Clock.currentTimeMillis) + RETRY_INTERVAL_MS);
                const switched = yield* dispatchFailoverSwitch({
                  threadId,
                  recovery,
                  target: decision.selected,
                  primary,
                  current,
                  attemptCount: decision.attemptCount,
                  nowMs,
                });
                return switched
                  ? { outcome: "switched" as const }
                  : { outcome: "deferred" as const, nextDelayMs: RETRY_INTERVAL_MS };
              }

              return { outcome: "none" as const };
            });

          const consumeEvents = events.pipe(
            Stream.filter((event) => event.sequence > snapshot.snapshotSequence),
            Stream.filter(changesRecovery),
            Stream.runForEach((event) => {
              if (
                event.type === "thread.meta-updated" &&
                event.payload.usageLimitRecovery != null
              ) {
                const previous = recoveries.get(event.payload.threadId);
                if (previous && previous.id !== event.payload.usageLimitRecovery.id) {
                  const previousKey = recoveryKey(event.payload.threadId, previous.id);
                  retryNotBefore.delete(previousKey);
                  failoverNotBefore.delete(previousKey);
                }
                recoveries.set(event.payload.threadId, event.payload.usageLimitRecovery);
              } else if ("threadId" in event.payload) {
                const previous = recoveries.get(event.payload.threadId);
                if (previous) {
                  const previousKey = recoveryKey(event.payload.threadId, previous.id);
                  retryNotBefore.delete(previousKey);
                  failoverNotBefore.delete(previousKey);
                }
                recoveries.delete(event.payload.threadId);
                if (event.type === "thread.archived" || event.type === "thread.deleted") {
                  threadFailover.delete(event.payload.threadId);
                }
              }
              return Queue.offer(wakeups, undefined).pipe(Effect.asVoid);
            }),
          );
          const consumeSettings = settingsChanges.pipe(
            Stream.runForEach((settings) =>
              Effect.gen(function* () {
                if (!settings.autoResumeAfterUsageLimits) {
                  for (const [threadId, recovery] of recoveries) cancelRecovery(threadId, recovery);
                  // A committed wait may still be buffered in the domain stream.
                  // Retain explicit cancellations even if a later toggle enables the setting.
                  const current = yield* engine.getReadModel();
                  for (const thread of current.threads) {
                    if (thread.usageLimitRecovery != null) {
                      cancelRecovery(thread.id, thread.usageLimitRecovery);
                    }
                  }
                }
                yield* Queue.offer(wakeups, undefined);
              }),
            ),
          );

          const runPass = Effect.gen(function* () {
            let delayMs = RECHECK_INTERVAL_MS;
            const passClockMs = yield* Clock.currentTimeMillis;
            for (const [key, notBeforeMs] of retryNotBefore) {
              if (notBeforeMs <= passClockMs) retryNotBefore.delete(key);
            }
            const passNowMs = getNowMs();
            for (const [key, notBeforeMs] of failoverNotBefore) {
              if (notBeforeMs <= passNowMs) failoverNotBefore.delete(key);
            }
            const settings = yield* serverSettings.getSettings;
            for (const [threadId, recovery] of recoveries) {
              if (
                !settings.autoResumeAfterUsageLimits ||
                recovery.policyEpoch !== settings.usageLimitRecoveryEpoch
              ) {
                cancelRecovery(threadId, recovery);
              }
            }
            // Cancellation is processed before any resume, including a fast off/on toggle.
            for (const [id, { threadId, recovery }] of Array.from(cancellations)) {
              const cancelled = yield* engine
                .dispatch({
                  type: "thread.usage-limit.cancel",
                  commandId: CommandId.makeUnsafe(
                    `server:usage-limit-cancel:${crypto.randomUUID()}`,
                  ),
                  threadId,
                  recoveryId: recovery.id,
                  createdAt: new Date().toISOString(),
                })
                .pipe(
                  Effect.as(true),
                  Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.succeed(true)),
                  Effect.catchCause((cause) => {
                    if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
                    return Effect.logWarning("failed to cancel usage-limit wait", {
                      threadId,
                      cause: Cause.pretty(cause),
                    }).pipe(Effect.as(false));
                  }),
                );
              if (cancelled) {
                cancellations.delete(id);
                retryNotBefore.delete(id);
                failoverNotBefore.delete(id);
                threadFailover.delete(threadId);
                if (recoveries.get(threadId)?.id === recovery.id) recoveries.delete(threadId);
              } else {
                delayMs = Math.min(delayMs, RETRY_INTERVAL_MS);
              }
            }
            if (!settings.autoResumeAfterUsageLimits) return delayMs;
            for (const [threadId, recovery] of Array.from(recoveries)) {
              if (
                cancellations.has(recoveryKey(threadId, recovery.id)) ||
                recovery.state === "resuming"
              ) {
                continue;
              }
              const nowMs = getNowMs();
              const dueInMs = Date.parse(recovery.resetAt) - nowMs;
              if (!Number.isFinite(dueInMs)) continue;

              const failoverOutcome = yield* evaluateFailover({
                threadId,
                recovery,
                settings,
                nowMs,
                dueInMs,
              });
              if (failoverOutcome.outcome === "switched") {
                delayMs = Math.min(delayMs, RETRY_INTERVAL_MS);
                continue;
              }
              if (failoverOutcome.outcome === "deferred") {
                delayMs = Math.min(delayMs, failoverOutcome.nextDelayMs);
                continue;
              }

              if (dueInMs > 0) {
                delayMs = Math.min(delayMs, dueInMs);
                continue;
              }
              const key = recoveryKey(threadId, recovery.id);
              const retryInMs = (retryNotBefore.get(key) ?? 0) - (yield* Clock.currentTimeMillis);
              if (retryInMs > 0) {
                delayMs = Math.min(delayMs, retryInMs);
                continue;
              }
              if (yield* isDeliveryBlocked(threadId)) {
                delayMs = Math.min(delayMs, RETRY_INTERVAL_MS);
                continue;
              }
              // Record before dispatch: an immediate defer event may wake this loop.
              retryNotBefore.set(key, (yield* Clock.currentTimeMillis) + RETRY_INTERVAL_MS);
              yield* engine
                .dispatch({
                  type: "thread.usage-limit.resume",
                  commandId: CommandId.makeUnsafe(
                    `server:usage-limit-resume:${crypto.randomUUID()}`,
                  ),
                  threadId,
                  recoveryId: recovery.id,
                  policyEpoch: settings.usageLimitRecoveryEpoch,
                  createdAt: new Date().toISOString(),
                })
                .pipe(
                  Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.void),
                  Effect.catchCause((cause) => {
                    if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
                    return Effect.logWarning("failed to resume usage-limited task", {
                      threadId,
                      cause: Cause.pretty(cause),
                    });
                  }),
                );
              // The committed event, not dispatch completion, changes the cache.
              // A temporary blocker is reconsidered without a tight due-time loop.
              delayMs = Math.min(delayMs, RETRY_INTERVAL_MS);
            }
            return Math.max(1, delayMs);
          }).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
              return Effect.logWarning("usage-limit scheduler pass failed", {
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(RETRY_INTERVAL_MS));
            }),
          );
          const scheduleDeadlines = Effect.gen(function* () {
            while (true) {
              const delayMs = yield* runPass;
              // Bound wall-time rechecks after system suspension or clock changes.
              yield* Effect.sleep(Duration.millis(delayMs)).pipe(
                Effect.raceFirst(Queue.take(wakeups)),
                Effect.asVoid,
              );
            }
          });
          // A lost consumer invalidates the cache. Restore the subscription/snapshot
          // boundary rather than continuing indefinitely with stale state.
          yield* scheduleDeadlines.pipe(
            Effect.raceFirst(consumeEvents),
            Effect.raceFirst(consumeSettings),
          );
        }),
      );
      const start: UsageLimitRecoveryReactorShape["start"] = () =>
        Effect.forkScoped(
          Effect.forever(
            runSession.pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
                return Effect.logWarning("usage-limit event consumer stopped; restoring waits", {
                  cause: Cause.pretty(cause),
                });
              }),
              Effect.andThen(Effect.sleep(Duration.millis(RETRY_INTERVAL_MS))),
            ),
          ),
        ).pipe(Effect.asVoid);

      return { start } satisfies UsageLimitRecoveryReactorShape;
    }),
  );

export const UsageLimitRecoveryReactorLive = makeUsageLimitRecoveryReactorLive();
