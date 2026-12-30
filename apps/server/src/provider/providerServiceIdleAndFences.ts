import type { ProviderRuntimeEvent, ThreadId } from "@qooqi/contracts";
import { Cause, Effect, Exit, Option } from "effect";

import type {
  ProviderAdapterError,
  ProviderUnsupportedError,
  ProviderValidationError,
} from "./Errors.ts";
import {
  DEFAULT_PROVIDER_RUNTIME_IDLE_STARTUP_GRACE_MS,
  hasResumeCursor,
  MAX_IDLE_PROVIDER_RUNTIMES,
  MAX_TARGETED_CHILD_INTERRUPT_TOMBSTONES,
  PROVIDER_RUNTIME_IDLE_STOP_MS,
  type ProviderInterruptionFence,
  runtimePayloadRecord,
  type StopRuntimeSessionEffect,
  type StopRuntimeSessionInput,
  type TargetedChildInterruptTombstone,
  toValidationError,
} from "./providerServiceHelpers.ts";
import type { ProviderAdapterShape } from "./Services/ProviderAdapter.ts";
import type {
  ProviderRuntimeBinding,
  ProviderSessionDirectoryShape,
} from "./Services/ProviderSessionDirectory.ts";

export interface ProviderRuntimeIdleAndFencesDeps {
  readonly directory: ProviderSessionDirectoryShape;
  readonly getAdapterForBinding: (
    binding: ProviderRuntimeBinding,
    options?: { readonly allowDisabled?: boolean },
  ) => Effect.Effect<ProviderAdapterShape<ProviderAdapterError>, ProviderUnsupportedError>;
  readonly inheritedRuntimeGenerations: Map<ThreadId, string>;
  readonly runtimeIdleStopMs?: number | undefined;
  readonly maxIdleRuntimes?: number | undefined;
  readonly runtimeIdleStartupGraceMs?: number | undefined;
}

export function createProviderRuntimeIdleAndFences(deps: ProviderRuntimeIdleAndFencesDeps) {
  const runtimeIdleTimers = new Map<ThreadId, ReturnType<typeof setTimeout>>();
  const liveRuntimeTaskIds = new Map<ThreadId, Set<string>>();
  const runtimeTaskSettlementWaiters = new Map<ThreadId, Set<() => void>>();
  // Fired idle callbacks outlive their timer map entry, so use generations to
  // invalidate async stop work when new user work starts in that gap.
  const runtimeIdleGenerations = new Map<ThreadId, symbol>();
  const runtimeIdleCleanupGenerations = new Map<ThreadId, symbol>();
  const runtimeIdleStopsInFlight = new Map<ThreadId, Promise<void>>();
  const providerInterruptionFences = new Map<ThreadId, ProviderInterruptionFence>();
  const targetedChildInterruptTombstones = new Map<string, TargetedChildInterruptTombstone>();
  const runtimeIdleStopMs = Math.max(0, deps.runtimeIdleStopMs ?? PROVIDER_RUNTIME_IDLE_STOP_MS);
  const maxIdleProviderRuntimes = Math.max(
    0,
    Math.floor(deps.maxIdleRuntimes ?? MAX_IDLE_PROVIDER_RUNTIMES),
  );
  const runtimeIdleStartupGraceMs = Math.max(
    0,
    deps.runtimeIdleStartupGraceMs ?? DEFAULT_PROVIDER_RUNTIME_IDLE_STARTUP_GRACE_MS,
  );
  const idleReadyRuntimeOrder = new Map<ThreadId, symbol>();
  const idleStartupArmedAt = new Map<ThreadId, number>();
  let idleEvictionRecheckTimer: ReturnType<typeof setTimeout> | undefined;
  let idleEvictionRecheckAt: number | undefined;
  let stopRuntimeSessionInternal:
    | ((
        input: StopRuntimeSessionInput,
        expectedIdleGeneration?: symbol,
      ) => StopRuntimeSessionEffect)
    | null = null;
  let shutdownActive = false;

  const bindStopRuntimeSessionInternal = (
    fn: (
      input: StopRuntimeSessionInput,
      expectedIdleGeneration?: symbol,
    ) => StopRuntimeSessionEffect,
  ): void => {
    stopRuntimeSessionInternal = fn;
  };

  const invalidateRuntimeIdleGeneration = (threadId: ThreadId): symbol => {
    const generation = Symbol(String(threadId));
    runtimeIdleCleanupGenerations.delete(threadId);
    idleReadyRuntimeOrder.delete(threadId);
    idleStartupArmedAt.delete(threadId);
    runtimeIdleGenerations.set(threadId, generation);
    return generation;
  };

  const isRuntimeIdleGenerationCurrent = (threadId: ThreadId, generation: symbol): boolean =>
    runtimeIdleGenerations.get(threadId) === generation;

  const retireRuntimeIdleGeneration = (threadId: ThreadId, generation?: symbol): void => {
    if (generation === undefined || isRuntimeIdleGenerationCurrent(threadId, generation)) {
      runtimeIdleGenerations.delete(threadId);
      runtimeIdleCleanupGenerations.delete(threadId);
      idleReadyRuntimeOrder.delete(threadId);
      idleStartupArmedAt.delete(threadId);
    }
  };

  const clearRuntimeIdleTimer = (threadId: ThreadId): void => {
    invalidateRuntimeIdleGeneration(threadId);
    const timer = runtimeIdleTimers.get(threadId);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    runtimeIdleTimers.delete(threadId);
  };

  const scheduleIdleEvictionRecheck = (at: number): void => {
    if (idleEvictionRecheckAt !== undefined && idleEvictionRecheckAt <= at) return;
    if (idleEvictionRecheckTimer) clearTimeout(idleEvictionRecheckTimer);
    idleEvictionRecheckAt = at;
    idleEvictionRecheckTimer = setTimeout(
      () => {
        idleEvictionRecheckTimer = undefined;
        idleEvictionRecheckAt = undefined;
        evictExcessIdleRuntimes();
      },
      Math.max(0, at - Date.now()),
    );
    idleEvictionRecheckTimer.unref();
  };

  const evictExcessIdleRuntimes = (excludeThreadId?: ThreadId): void => {
    if (runtimeIdleStopMs <= 0 || idleReadyRuntimeOrder.size <= maxIdleProviderRuntimes) {
      return;
    }
    const now = Date.now();
    let graceEndsAt: number | undefined;
    for (const [candidateThreadId, candidateGeneration] of Array.from(
      idleReadyRuntimeOrder.entries(),
    )) {
      if (idleReadyRuntimeOrder.size <= maxIdleProviderRuntimes) {
        break;
      }
      if (candidateThreadId === excludeThreadId) {
        continue;
      }
      const startupArmedAt = idleStartupArmedAt.get(candidateThreadId);
      if (startupArmedAt !== undefined && now - startupArmedAt < runtimeIdleStartupGraceMs) {
        const endsAt = startupArmedAt + runtimeIdleStartupGraceMs;
        graceEndsAt = graceEndsAt === undefined ? endsAt : Math.min(graceEndsAt, endsAt);
        continue;
      }
      idleReadyRuntimeOrder.delete(candidateThreadId);
      idleStartupArmedAt.delete(candidateThreadId);
      const timer = runtimeIdleTimers.get(candidateThreadId);
      if (timer) {
        clearTimeout(timer);
        runtimeIdleTimers.delete(candidateThreadId);
      }
      stopIdleRuntimeSession(candidateThreadId, candidateGeneration);
    }
    if (graceEndsAt !== undefined && idleReadyRuntimeOrder.size > maxIdleProviderRuntimes) {
      scheduleIdleEvictionRecheck(graceEndsAt);
    }
  };

  const scheduleRuntimeIdleStop = (
    threadId: ThreadId,
    options?: { readonly startup?: boolean },
  ): void => {
    const startupArmedAt = idleStartupArmedAt.get(threadId);
    clearRuntimeIdleTimer(threadId);
    if ((liveRuntimeTaskIds.get(threadId)?.size ?? 0) > 0) {
      return;
    }
    if (runtimeIdleStopMs <= 0) {
      retireRuntimeIdleGeneration(threadId);
      return;
    }

    const generation = invalidateRuntimeIdleGeneration(threadId);
    idleReadyRuntimeOrder.set(threadId, generation);
    if (options?.startup === true) {
      idleStartupArmedAt.set(threadId, startupArmedAt ?? Date.now());
    }
    const timer = setTimeout(() => {
      runtimeIdleTimers.delete(threadId);
      idleReadyRuntimeOrder.delete(threadId);
      idleStartupArmedAt.delete(threadId);
      stopIdleRuntimeSession(threadId, generation);
    }, runtimeIdleStopMs);
    timer.unref();
    runtimeIdleTimers.set(threadId, timer);
    evictExcessIdleRuntimes(maxIdleProviderRuntimes > 0 ? threadId : undefined);
  };

  const markRuntimeTaskLive = (threadId: ThreadId, taskId: string): void => {
    const taskIds = liveRuntimeTaskIds.get(threadId) ?? new Set<string>();
    taskIds.add(taskId);
    liveRuntimeTaskIds.set(threadId, taskIds);
    clearRuntimeIdleTimer(threadId);
  };

  const resolveRuntimeTaskSettlementWaiters = (threadId: ThreadId): void => {
    const waiters = runtimeTaskSettlementWaiters.get(threadId);
    runtimeTaskSettlementWaiters.delete(threadId);
    for (const resolve of waiters ?? []) resolve();
  };

  const clearLiveRuntimeTasks = (threadId: ThreadId): void => {
    liveRuntimeTaskIds.delete(threadId);
    resolveRuntimeTaskSettlementWaiters(threadId);
  };

  const hasLiveRuntimeTasksForThread = (threadId: ThreadId): boolean =>
    (liveRuntimeTaskIds.get(threadId)?.size ?? 0) > 0;

  const waitForLiveRuntimeTasksToSettle = (threadId: ThreadId): Effect.Effect<void> =>
    Effect.suspend(() => {
      if ((liveRuntimeTaskIds.get(threadId)?.size ?? 0) === 0) return Effect.void;
      let resolveWaiter!: () => void;
      const settled = new Promise<void>((resolve) => {
        resolveWaiter = resolve;
      });
      const waiters = runtimeTaskSettlementWaiters.get(threadId) ?? new Set<() => void>();
      waiters.add(resolveWaiter);
      runtimeTaskSettlementWaiters.set(threadId, waiters);
      return Effect.promise(() => settled).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const current = runtimeTaskSettlementWaiters.get(threadId);
            current?.delete(resolveWaiter);
            if (current?.size === 0) runtimeTaskSettlementWaiters.delete(threadId);
          }),
        ),
        Effect.andThen(waitForLiveRuntimeTasksToSettle(threadId)),
      );
    });

  const markRuntimeTaskSettled = (threadId: ThreadId, taskId: string): void => {
    const taskIds = liveRuntimeTaskIds.get(threadId);
    taskIds?.delete(taskId);
    if (taskIds && taskIds.size > 0) {
      return;
    }
    clearLiveRuntimeTasks(threadId);
    scheduleRuntimeIdleStop(threadId);
  };

  const waitForRuntimeIdleStop = (threadId: ThreadId): Effect.Effect<void> =>
    Effect.promise(() => runtimeIdleStopsInFlight.get(threadId) ?? Promise.resolve());

  const acquireRuntimeIdleStopFence = (threadId: ThreadId): (() => void) => {
    let release!: () => void;
    const fence = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtimeIdleStopsInFlight.set(threadId, fence);
    return () => {
      if (runtimeIdleStopsInFlight.get(threadId) === fence) {
        runtimeIdleStopsInFlight.delete(threadId);
      }
      release();
    };
  };

  const rememberTargetedChildInterrupt = (
    key: string,
    tombstone: TargetedChildInterruptTombstone,
  ): void => {
    const existing = targetedChildInterruptTombstones.get(key);
    if (existing?.state === "confirmed" && tombstone.state === "uncertain") return;
    targetedChildInterruptTombstones.delete(key);
    targetedChildInterruptTombstones.set(key, tombstone);
    while (targetedChildInterruptTombstones.size > MAX_TARGETED_CHILD_INTERRUPT_TOMBSTONES) {
      const oldest = targetedChildInterruptTombstones.keys().next().value;
      if (oldest === undefined) break;
      targetedChildInterruptTombstones.delete(oldest);
    }
  };

  const getTargetedChildInterrupt = (key: string): TargetedChildInterruptTombstone | undefined =>
    targetedChildInterruptTombstones.get(key);

  const waitForCurrentInterruptionFence = (
    threadId: ThreadId,
  ): Effect.Effect<ProviderInterruptionFence | undefined> =>
    Effect.suspend(() => {
      const fence = providerInterruptionFences.get(threadId);
      if (!fence) return Effect.succeed(undefined);
      return Effect.promise(() => fence.settled).pipe(
        Effect.flatMap(() =>
          providerInterruptionFences.get(threadId) === fence
            ? Effect.succeed(fence)
            : waitForCurrentInterruptionFence(threadId),
        ),
      );
    });

  const acquireProviderInterruptionFence = (
    threadId: ThreadId,
  ): Effect.Effect<ProviderInterruptionFence, ProviderValidationError> =>
    Effect.suspend(() => {
      const existing = providerInterruptionFences.get(threadId);
      if (!existing) {
        let resolveFence!: () => void;
        const fence: ProviderInterruptionFence = {
          settled: new Promise<void>((resolve) => {
            resolveFence = resolve;
          }),
          resolve: () => resolveFence(),
          failure: null,
        };
        providerInterruptionFences.set(threadId, fence);
        return Effect.succeed(fence);
      }
      return Effect.promise(() => existing.settled).pipe(
        Effect.flatMap(() => {
          if (providerInterruptionFences.get(threadId) !== existing) {
            return acquireProviderInterruptionFence(threadId);
          }
          return Effect.fail(
            toValidationError(
              "ProviderService.interruptTurn",
              existing.failure
                ? `Cannot interrupt thread '${threadId}' because its previous runtime could not be retired safely: ${existing.failure}`
                : `Cannot interrupt thread '${threadId}' because its previous interruption did not reconcile safely.`,
            ),
          );
        }),
      );
    });

  const hasProviderInterruptionFence = (threadId: ThreadId): boolean =>
    providerInterruptionFences.has(threadId);

  const releaseProviderInterruptionFence = (
    threadId: ThreadId,
    expectedFence?: ProviderInterruptionFence,
  ): void => {
    if (expectedFence === undefined || providerInterruptionFences.get(threadId) === expectedFence) {
      providerInterruptionFences.delete(threadId);
    }
  };

  const runIdleSensitiveProviderWork = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
    options?: { readonly scheduleIdleStopOnSuccess?: boolean },
  ): Effect.Effect<A, E | ProviderValidationError, R> =>
    Effect.suspend(() => {
      deps.inheritedRuntimeGenerations.delete(threadId);
      const waitForInterruptionFence = waitForCurrentInterruptionFence(threadId).pipe(
        Effect.flatMap((interruptionFence) =>
          interruptionFence?.failure
            ? Effect.fail(
                toValidationError(
                  "ProviderService.turnDispatch",
                  `Cannot start a new provider turn because the interrupted runtime could not be retired safely: ${interruptionFence.failure}`,
                ),
              )
            : Effect.void,
        ),
      );
      const existingIdleStop = runtimeIdleStopsInFlight.get(threadId);
      const displacedIdleStop = existingIdleStop !== undefined || runtimeIdleTimers.has(threadId);
      const claimIdleWork: Effect.Effect<void> = Effect.suspend(() => {
        const stop = runtimeIdleStopsInFlight.get(threadId);
        return stop
          ? Effect.promise(() => stop).pipe(Effect.andThen(claimIdleWork))
          : Effect.sync(() => clearRuntimeIdleTimer(threadId));
      });
      return waitForInterruptionFence.pipe(
        Effect.andThen(claimIdleWork),
        Effect.flatMap(() => effect),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? options?.scheduleIdleStopOnSuccess === true
              ? Effect.sync(() => scheduleRuntimeIdleStop(threadId))
              : Effect.void
            : displacedIdleStop
              ? Effect.sync(() => scheduleRuntimeIdleStop(threadId))
              : Effect.sync(() => retireRuntimeIdleGeneration(threadId)),
        ),
      );
    });

  const reconcileRuntimeIdleTimer = (event: ProviderRuntimeEvent): void => {
    switch (event.type) {
      case "turn.started":
        clearRuntimeIdleTimer(event.threadId);
        return;
      case "task.started":
      case "task.progress":
        markRuntimeTaskLive(event.threadId, event.payload.taskId);
        return;
      case "task.updated":
        if (
          event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "killed" ||
          event.payload.status === "paused"
        ) {
          markRuntimeTaskSettled(event.threadId, event.payload.taskId);
        } else {
          markRuntimeTaskLive(event.threadId, event.payload.taskId);
        }
        return;
      case "task.completed":
        markRuntimeTaskSettled(event.threadId, event.payload.taskId);
        return;
      case "session.started":
      case "thread.started":
        scheduleRuntimeIdleStop(event.threadId, { startup: true });
        return;
      case "turn.completed":
      case "turn.aborted":
        scheduleRuntimeIdleStop(event.threadId);
        return;
      case "thread.state.changed":
        if (
          event.payload.state === "compacted" ||
          event.payload.state === "archived" ||
          event.payload.state === "closed"
        ) {
          if (event.payload.state === "archived" || event.payload.state === "closed") {
            clearLiveRuntimeTasks(event.threadId);
          }
          scheduleRuntimeIdleStop(event.threadId);
        }
        return;
      case "session.exited":
        clearLiveRuntimeTasks(event.threadId);
        if (runtimeIdleCleanupGenerations.has(event.threadId)) {
          return;
        }
        clearRuntimeIdleTimer(event.threadId);
        retireRuntimeIdleGeneration(event.threadId);
        return;
    }
  };

  const stopIdleRuntimeSession = (
    threadId: ThreadId,
    generation: symbol,
    cleanupStarted = false,
  ): void => {
    if (shutdownActive || !stopRuntimeSessionInternal) {
      return;
    }
    const stopInternal = stopRuntimeSessionInternal;
    const stopEffect = Effect.gen(function* () {
      if (!isRuntimeIdleGenerationCurrent(threadId, generation)) {
        return;
      }
      const binding = Option.getOrUndefined(yield* deps.directory.getBinding(threadId));
      if (!binding) {
        retireRuntimeIdleGeneration(threadId, generation);
        return;
      }

      const bindingRuntimePayload = runtimePayloadRecord(binding.runtimePayload);
      if (
        (bindingRuntimePayload.activeTurnId !== null &&
          bindingRuntimePayload.activeTurnId !== undefined) ||
        (liveRuntimeTaskIds.get(threadId)?.size ?? 0) > 0
      ) {
        retireRuntimeIdleGeneration(threadId, generation);
        return;
      }
      if (cleanupStarted) {
        yield* stopInternal({ threadId }, generation);
        return;
      }
      const adapter = yield* deps.getAdapterForBinding(binding);
      const sessions = yield* adapter.listSessions();
      const session = sessions.find((entry) => entry.threadId === threadId);
      const isIdleReadySession =
        session?.status === "ready" ||
        (session?.status === "running" &&
          binding.status === "stopped" &&
          (bindingRuntimePayload.lastRuntimeEvent === "thread.state.changed" ||
            bindingRuntimePayload.lastRuntimeEvent === "provider.compactThread"));
      if (
        !session ||
        !isIdleReadySession ||
        session.activeTurnId !== undefined ||
        (liveRuntimeTaskIds.get(threadId)?.size ?? 0) > 0
      ) {
        retireRuntimeIdleGeneration(threadId, generation);
        return;
      }
      // Live adapter snapshots can temporarily omit cursors even though the
      // directory already persisted one from an earlier runtime event.
      if (!hasResumeCursor(session.resumeCursor) && !hasResumeCursor(binding.resumeCursor)) {
        retireRuntimeIdleGeneration(threadId, generation);
        return;
      }
      if (!isRuntimeIdleGenerationCurrent(threadId, generation)) {
        return;
      }

      cleanupStarted = true;
      runtimeIdleCleanupGenerations.set(threadId, generation);
      yield* stopInternal({ threadId }, generation);
    }).pipe(
      Effect.catchCause((cause) => {
        if (
          !Cause.hasInterruptsOnly(cause) &&
          isRuntimeIdleGenerationCurrent(threadId, generation)
        ) {
          const timer = setTimeout(
            () => {
              runtimeIdleTimers.delete(threadId);
              stopIdleRuntimeSession(threadId, generation, cleanupStarted);
            },
            Math.max(1_000, Math.min(runtimeIdleStopMs, 30_000)),
          );
          timer.unref();
          runtimeIdleTimers.set(threadId, timer);
        }
        return Effect.logWarning("provider.session.idle_stop_failed", {
          threadId,
          cause,
        });
      }),
    );
    const release = acquireRuntimeIdleStopFence(threadId);
    void Effect.runPromise(stopEffect).finally(release);
  };

  const runOnlyIfIdleSinceStop = (
    rawInput: StopRuntimeSessionInput,
    runStop: (
      input: StopRuntimeSessionInput,
      expectedIdleGeneration?: symbol,
    ) => StopRuntimeSessionEffect,
  ): StopRuntimeSessionEffect =>
    Effect.suspend(() => {
      if (runtimeIdleStopsInFlight.has(rawInput.threadId)) {
        return waitForRuntimeIdleStop(rawInput.threadId).pipe(
          Effect.andThen(runOnlyIfIdleSinceStop(rawInput, runStop)),
        );
      }
      const displacedTimer = runtimeIdleTimers.has(rawInput.threadId);
      clearRuntimeIdleTimer(rawInput.threadId);
      const generation = runtimeIdleGenerations.get(rawInput.threadId)!;
      return runStop(rawInput, generation).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (displacedTimer && isRuntimeIdleGenerationCurrent(rawInput.threadId, generation))
              scheduleRuntimeIdleStop(rawInput.threadId);
            else retireRuntimeIdleGeneration(rawInput.threadId, generation);
          }),
        ),
      );
    });

  const resetIdleAndTasksOnShutdown = (): void => {
    shutdownActive = true;
    for (const timer of runtimeIdleTimers.values()) {
      clearTimeout(timer);
    }
    runtimeIdleTimers.clear();
    if (idleEvictionRecheckTimer) clearTimeout(idleEvictionRecheckTimer);
    idleEvictionRecheckTimer = undefined;
    idleEvictionRecheckAt = undefined;
    for (const threadId of new Set([
      ...liveRuntimeTaskIds.keys(),
      ...runtimeTaskSettlementWaiters.keys(),
    ])) {
      clearLiveRuntimeTasks(threadId);
    }
    runtimeIdleGenerations.clear();
    runtimeIdleCleanupGenerations.clear();
    runtimeIdleStopsInFlight.clear();
    stopRuntimeSessionInternal = null;
  };

  return {
    bindStopRuntimeSessionInternal,
    clearRuntimeIdleTimer,
    scheduleRuntimeIdleStop,
    isRuntimeIdleGenerationCurrent,
    retireRuntimeIdleGeneration,
    waitForLiveRuntimeTasksToSettle,
    clearLiveRuntimeTasks,
    hasLiveRuntimeTasksForThread,
    waitForRuntimeIdleStop,
    acquireRuntimeIdleStopFence,
    runOnlyIfIdleSinceStop,
    rememberTargetedChildInterrupt,
    getTargetedChildInterrupt,
    waitForCurrentInterruptionFence,
    acquireProviderInterruptionFence,
    hasProviderInterruptionFence,
    releaseProviderInterruptionFence,
    runIdleSensitiveProviderWork,
    reconcileRuntimeIdleTimer,
    resetIdleAndTasksOnShutdown,
  };
}
