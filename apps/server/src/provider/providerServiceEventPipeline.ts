import {
  ProviderKind,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ThreadId,
} from "@qooqi/contracts";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Option, PubSub, Schema, Scope } from "effect";

import { AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED } from "../agentGateway/sessionLease.ts";
import { PersistenceDecodeError } from "../persistence/Errors.ts";
import type { PersistedProviderRuntimeEvent } from "../persistence/Services/ProviderRuntimeEvents.ts";
import { reportReliabilityIssue } from "../reliability";
import { ProviderValidationError } from "./Errors.ts";
import type { KeyedLock } from "./keyedLock.ts";
import type { EventNdjsonLogger } from "./Layers/EventNdjsonLogger.ts";
import type { ProviderLifecycleCoordinator } from "./providerLifecycleCoordinator.ts";
import {
  makeProviderRuntimeEventPumpHealthRegistry,
  runProviderRuntimeEventPump,
} from "./providerRuntimeEventPump.ts";
import {
  isStaleSettlingRuntimeEvent,
  isSubagentChildRuntimeEvent,
  isTerminalRuntimeEvent,
  PROVIDER_SHUTDOWN_EXIT_DRAIN_TIMEOUT,
  PROVIDER_SHUTDOWN_FANOUT_STALL_TIMEOUT,
  type ProviderServiceLiveOptions,
  type ProviderServiceShutdownState,
  type PublishedRuntimeEvent,
  readPersistedComputerControl,
  readPersistedProviderInstanceId,
  runtimeActiveTurnId,
  type RuntimeCursorWriteEntry,
  runtimeEventRetiredGatewayTurnAuthority,
  runtimeLastErrorForEvent,
  runtimeStatusForEvent,
  sessionMatchesProviderInstance,
  shouldRefreshResumeCursorForEvent,
  type ShutdownSessionExitsState,
  type StartedTurnPersistenceInput,
  toRuntimePayloadFromSession,
  toRuntimeStatus,
} from "./providerServiceHelpers.ts";
import type { ProviderAdapterError } from "./Errors.ts";
import type { ProviderAdapterShape } from "./Services/ProviderAdapter.ts";
import type { ProviderAdapterRegistryShape } from "./Services/ProviderAdapterRegistry.ts";
import type {
  ProviderSessionDirectoryShape,
  ProviderSessionDirectoryWriteError,
} from "./Services/ProviderSessionDirectory.ts";
import {
  classifyTerminalTurnApplicability,
  isStartedTurnApplicable,
} from "./terminalTurnApplicability.ts";

interface ThreadDispatchState {
  nextGeneration: number;
  latestGeneration: number;
  ownerGeneration: number;
  readonly inFlightGenerations: Set<number>;
  readonly outstandingTurnIds: Set<string>;
  readonly successfulResults: Map<number, StartedTurnPersistenceInput>;
}

export interface ProviderServiceEventPipelineDeps {
  readonly registry: ProviderAdapterRegistryShape;
  readonly directory: ProviderSessionDirectoryShape;
  readonly credentialsFingerprintKey: Uint8Array;
  readonly lifecycle: ProviderLifecycleCoordinator;
  readonly withBindingWriteLock: KeyedLock<ThreadId>["withLock"];
  readonly runtimeEventPubSub: PubSub.PubSub<PublishedRuntimeEvent>;
  readonly runtimeEventBufferCapacity: number;
  readonly runtimeEventProducerScope: Scope.Closeable;
  readonly providers: ReadonlyArray<ProviderKind>;
  readonly adapters: ReadonlyArray<ProviderAdapterShape<ProviderAdapterError>>;
  readonly shutdownState: ProviderServiceShutdownState;
  readonly canonicalEventLogger: EventNdjsonLogger | undefined;
  readonly options: ProviderServiceLiveOptions | undefined;
  readonly sessionWithPersistedProviderInstance: (
    session: ProviderSession,
  ) => Effect.Effect<ProviderSession>;
  readonly onTextBatchFlusher: (
    provider: ProviderKind,
    flush: ((threadId?: ThreadId) => Effect.Effect<void>) | undefined,
  ) => void;
  readonly clearRuntimeIdleTimer: (threadId: ThreadId) => void;
  readonly reconcileRuntimeIdleTimer: (event: ProviderRuntimeEvent) => void;
  readonly runIdleSensitiveProviderWork: <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
    options?: { readonly scheduleIdleStopOnSuccess?: boolean },
  ) => Effect.Effect<A, E | ProviderValidationError, R>;
}

export function createProviderServiceEventPipeline(deps: ProviderServiceEventPipelineDeps) {
  let runtimeEventPublicationVersion = 0;
  let runtimeEventFanoutJournalOnly = false;
  let runtimeCursorWriteVersion = 0;
  let shutdownSessionExits: ShutdownSessionExitsState | undefined;
  const latestRuntimeCursorWriteByThread = new Map<ThreadId, RuntimeCursorWriteEntry>();
  // A turn that settles before sendTurn's running upsert must not be re-marked running; sends overlap, so keep a set per thread.
  const recentlyCompletedTurnsByThread = new Map<ThreadId, Set<string>>();
  const dispatchStateByThread = new Map<ThreadId, ThreadDispatchState>();
  const runtimeEventPumpHealth = makeProviderRuntimeEventPumpHealthRegistry(deps.providers);
  let scheduleRetiredGatewaySessionRecovery = (_event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Effect.void;

  const setScheduleRetiredGatewaySessionRecovery = (
    fn: (event: ProviderRuntimeEvent) => Effect.Effect<void>,
  ): void => {
    scheduleRetiredGatewaySessionRecovery = fn;
  };

  const correlateRuntimeEvent = (
    event: ProviderRuntimeEvent,
  ): Effect.Effect<ProviderRuntimeEvent | null> =>
    deps.directory.getBinding(event.threadId).pipe(
      Effect.flatMap((bindingOption) => {
        const binding = Option.getOrUndefined(bindingOption);
        if (!binding) {
          return Effect.succeed(event);
        }
        if (binding.provider !== event.provider) {
          if (event.type === "task.completed") {
            return Effect.succeed(event);
          }
          return Effect.logWarning("dropping provider event from stale provider binding", {
            threadId: event.threadId,
            eventProvider: event.provider,
            bindingProvider: binding.provider,
            eventType: event.type,
          }).pipe(Effect.as(null));
        }
        const bindingInstanceId =
          binding.providerInstanceId ?? readPersistedProviderInstanceId(binding.runtimePayload);
        if (
          event.providerInstanceId !== undefined &&
          bindingInstanceId !== undefined &&
          event.providerInstanceId !== bindingInstanceId
        ) {
          if (event.type === "task.completed") {
            return Effect.succeed(event);
          }
          return Effect.logWarning("dropping provider event from stale provider instance", {
            threadId: event.threadId,
            provider: event.provider,
            eventInstanceId: event.providerInstanceId,
            bindingInstanceId,
            eventType: event.type,
          }).pipe(Effect.as(null));
        }
        if (event.providerInstanceId === undefined && bindingInstanceId !== undefined) {
          if (event.provider === "codex" && bindingInstanceId !== event.provider) {
            return Effect.logWarning("dropping untagged Codex event for non-default binding", {
              threadId: event.threadId,
              bindingInstanceId,
              eventType: event.type,
            }).pipe(Effect.as(null));
          }
          return Effect.succeed({ ...event, providerInstanceId: bindingInstanceId });
        }
        return Effect.succeed(event);
      }),
      Effect.catch((error) =>
        Effect.logWarning("failed to read provider runtime binding for event correlation", {
          threadId: event.threadId,
          provider: event.provider,
          error,
        }).pipe(Effect.as(event)),
      ),
    );

  const persistCanonicalRuntimeEvent = (
    event: ProviderRuntimeEvent,
  ): Effect.Effect<PersistedProviderRuntimeEvent | undefined, unknown> => {
    const persistence: Effect.Effect<PersistedProviderRuntimeEvent | undefined, unknown> = deps
      .options?.persistRuntimeEvent
      ? deps.options.persistRuntimeEvent(event)
      : Effect.succeed(undefined);

    return Effect.uninterruptible(
      persistence.pipe(
        Effect.tap(() =>
          deps.canonicalEventLogger ? deps.canonicalEventLogger.write(event, null) : Effect.void,
        ),
      ),
    );
  };

  const publishRuntimeEvent = (
    event: ProviderRuntimeEvent,
    persisted: PersistedProviderRuntimeEvent | undefined,
  ): Effect.Effect<void> =>
    PubSub.publish(deps.runtimeEventPubSub, {
      event,
      ...(persisted === undefined ? {} : { persisted }),
    }).pipe(
      Effect.map((published) => {
        if (published) runtimeEventPublicationVersion += 1;
      }),
      Effect.catchCauseIf(
        (cause) =>
          persisted !== undefined &&
          runtimeEventFanoutJournalOnly &&
          PubSub.isShutdownUnsafe(deps.runtimeEventPubSub) &&
          Cause.hasInterruptsOnly(cause),
        () => Effect.void,
      ),
    );

  const upsertSessionBinding = (
    session: ProviderSession,
    threadId: ThreadId,
    extra?: {
      readonly lifecycleGeneration?: string;
      readonly modelSelection?: unknown;
      readonly providerOptions?: unknown;
      readonly codexImportHome?: string;
      readonly enableComputerControl?: boolean;
      readonly autoApproveQooqiTools?: boolean;
      readonly additionalDirectories?: ReadonlyArray<string>;
      readonly providerInstanceId?: string;
      readonly lastRuntimeEvent?: string;
      readonly lastRuntimeEventAt?: string;
      readonly runtimePayload?: Record<string, unknown>;
      readonly launchOptionsAuthoritative?: boolean;
    },
  ) =>
    deps.directory.upsert({
      threadId,
      provider: session.provider,
      providerInstanceId:
        session.providerInstanceId ?? extra?.providerInstanceId ?? session.provider,
      runtimeMode: session.runtimeMode,
      status: toRuntimeStatus(session),
      ...(extra?.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: extra.lifecycleGeneration }
        : {}),
      ...(session.resumeCursor !== undefined ? { resumeCursor: session.resumeCursor } : {}),
      runtimePayload: {
        ...toRuntimePayloadFromSession(session, deps.credentialsFingerprintKey, extra),
        ...extra?.runtimePayload,
      },
    });

  const markThreadStopped = (
    threadId: ThreadId,
    stoppedAt: string,
    session?: ProviderSession,
  ): Effect.Effect<void, ProviderSessionDirectoryWriteError> =>
    session
      ? deps.sessionWithPersistedProviderInstance(session).pipe(
          Effect.flatMap((hydratedSession) =>
            deps.directory.upsert({
              threadId,
              provider: hydratedSession.provider,
              providerInstanceId: hydratedSession.providerInstanceId ?? hydratedSession.provider,
              runtimeMode: hydratedSession.runtimeMode,
              status: "stopped",
              ...(hydratedSession.resumeCursor !== undefined
                ? { resumeCursor: hydratedSession.resumeCursor }
                : {}),
              runtimePayload: {
                ...toRuntimePayloadFromSession(hydratedSession, deps.credentialsFingerprintKey, {
                  lastRuntimeEvent: "provider.stopAll",
                  lastRuntimeEventAt: stoppedAt,
                }),
                activeTurnId: null,
              },
            }),
          ),
        )
      : deps.directory.getBinding(threadId).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new ProviderValidationError({
                    operation: "ProviderService.markThreadStopped",
                    issue: `No persisted provider binding found for thread '${threadId}'.`,
                  }),
                ),
              onSome: (binding) =>
                deps.directory.upsert({
                  threadId,
                  provider: binding.provider,
                  providerInstanceId: binding.providerInstanceId,
                  ...(binding.adapterKey !== undefined ? { adapterKey: binding.adapterKey } : {}),
                  ...(binding.runtimeMode !== undefined
                    ? { runtimeMode: binding.runtimeMode }
                    : {}),
                  status: "stopped",
                  runtimePayload: {
                    activeTurnId: null,
                    lastRuntimeEvent: "provider.stopAll",
                    lastRuntimeEventAt: stoppedAt,
                  },
                }),
            }),
          ),
        );

  const recordShutdownSessionExit = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Effect.sync(() => {
      if (
        event.type !== "session.exited" ||
        isSubagentChildRuntimeEvent(event) ||
        !shutdownSessionExits
      )
        return;
      const expected = shutdownSessionExits.pending.get(event.threadId);
      if (
        !expected ||
        expected.provider !== event.provider ||
        expected.generation !== event.lifecycleGeneration
      ) {
        return;
      }
      shutdownSessionExits.pending.delete(event.threadId);
      if (shutdownSessionExits.pending.size === 0) {
        Deferred.doneUnsafe(shutdownSessionExits.drained, Effect.void);
      }
    });

  const forgetRuntimeCursorWrite = (threadId: ThreadId): void => {
    // Shutdown compares its older session snapshot with these writes, so they must outlive a concurrent stop.
    if (deps.shutdownState.startedAt === undefined)
      latestRuntimeCursorWriteByThread.delete(threadId);
  };

  const getRuntimeCursorWriteVersion = (): number => runtimeCursorWriteVersion;

  const getLatestRuntimeCursorWrite = (threadId: ThreadId): RuntimeCursorWriteEntry | undefined =>
    latestRuntimeCursorWriteByThread.get(threadId);

  const captureResumeCursorFromActiveSession = (
    event: ProviderRuntimeEvent,
  ): Effect.Effect<unknown | null | undefined> => {
    if (!shouldRefreshResumeCursorForEvent(event)) {
      return Effect.succeed(undefined);
    }

    return Effect.gen(function* () {
      if (!Schema.is(ProviderKind)(event.provider)) {
        return undefined;
      }
      const adapter = yield* deps.registry.getByProvider(event.provider);
      const sessions = yield* adapter.listSessions();
      const activeSession = sessions.find(
        (session) =>
          session.threadId === event.threadId &&
          (event.providerInstanceId === undefined ||
            sessionMatchesProviderInstance(session, event.providerInstanceId)),
      );
      return activeSession?.resumeCursor;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider.session.resume_cursor_refresh_failed", {
          threadId: event.threadId,
          provider: event.provider,
          eventType: event.type,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(undefined)),
      ),
    );
  };

  const recordRecentlyCompletedTurn = (threadId: ThreadId, turnId: string): void => {
    let turns = recentlyCompletedTurnsByThread.get(threadId);
    if (turns === undefined) {
      turns = new Set();
      recentlyCompletedTurnsByThread.set(threadId, turns);
    }
    turns.delete(turnId);
    turns.add(turnId);
  };

  const consumeRecentlyCompletedTurn = (threadId: ThreadId, turnId: string): boolean => {
    const turns = recentlyCompletedTurnsByThread.get(threadId);
    if (turns === undefined || !turns.has(turnId)) {
      return false;
    }
    turns.delete(turnId);
    if (turns.size === 0) {
      recentlyCompletedTurnsByThread.delete(threadId);
    }
    return true;
  };

  const getDispatchState = (threadId: ThreadId): ThreadDispatchState => {
    let state = dispatchStateByThread.get(threadId);
    if (!state) {
      state = {
        nextGeneration: 0,
        latestGeneration: 0,
        ownerGeneration: 0,
        inFlightGenerations: new Set(),
        outstandingTurnIds: new Set(),
        successfulResults: new Map(),
      };
      dispatchStateByThread.set(threadId, state);
    }
    return state;
  };

  const beginTurnDispatch = (threadId: ThreadId): number => {
    const state = getDispatchState(threadId);
    const generation = state.nextGeneration + 1;
    state.nextGeneration = generation;
    state.latestGeneration = generation;
    state.inFlightGenerations.add(generation);
    return generation;
  };

  const cleanupDispatchState = (threadId: ThreadId): void => {
    const state = dispatchStateByThread.get(threadId);
    if (
      state &&
      state.inFlightGenerations.size === 0 &&
      state.outstandingTurnIds.size === 0 &&
      state.successfulResults.size === 0
    ) {
      dispatchStateByThread.delete(threadId);
    }
  };

  const rememberSuccessfulTurnDispatch = (input: StartedTurnPersistenceInput): void => {
    const state = getDispatchState(input.threadId);
    state.outstandingTurnIds.add(input.turnId);
    state.successfulResults.set(input.generation, input);
  };

  const hasInFlightTurnDispatch = (threadId: ThreadId): boolean =>
    (dispatchStateByThread.get(threadId)?.inFlightGenerations.size ?? 0) > 0;

  const hasAmbiguousTerminalTurn = (threadId: ThreadId): boolean => {
    const state = dispatchStateByThread.get(threadId);
    return (
      state !== undefined &&
      (state.outstandingTurnIds.size > 1 ||
        state.inFlightGenerations.size > 1 ||
        (state.outstandingTurnIds.size > 0 && state.inFlightGenerations.size > 0))
    );
  };

  const persistStartedTurn = (input: StartedTurnPersistenceInput) => {
    let persistenceAttempted = false;
    const rollbackFailedPersistence = Effect.sync(() => {
      if (!persistenceAttempted) return;
      const state = dispatchStateByThread.get(input.threadId);
      state?.successfulResults.delete(input.generation);
      state?.outstandingTurnIds.delete(input.turnId);
      cleanupDispatchState(input.threadId);
    });
    const markPersistenceSucceeded = (ownsLifecycle: boolean): void => {
      const state = getDispatchState(input.threadId);
      if (ownsLifecycle) state.ownerGeneration = input.generation;
      for (const generation of state.successfulResults.keys()) {
        if (generation <= input.generation) state.successfulResults.delete(generation);
      }
    };

    return deps
      .withBindingWriteLock(
        input.threadId,
        Effect.gen(function* () {
          if (getDispatchState(input.threadId).latestGeneration !== input.generation) {
            return;
          }
          const existingBinding = yield* deps.directory.getBinding(input.threadId);
          const enableComputerControl =
            Option.isSome(existingBinding) &&
            readPersistedComputerControl(existingBinding.value.runtimePayload);
          // Persist only a generation that is still current, so a delayed older dispatch never regresses the row.
          const dispatchLifecycleGeneration =
            input.lifecycleGeneration !== undefined &&
            deps.lifecycle.currentGeneration(input.threadId) === input.lifecycleGeneration
              ? input.lifecycleGeneration
              : undefined;
          const completedBeforePersistence = consumeRecentlyCompletedTurn(
            input.threadId,
            input.turnId,
          );
          if (completedBeforePersistence) {
            getDispatchState(input.threadId).outstandingTurnIds.delete(input.turnId);
          }
          persistenceAttempted = true;
          if (completedBeforePersistence) {
            if (Option.isSome(existingBinding)) {
              markPersistenceSucceeded(false);
              return;
            }
            yield* deps.directory.upsert({
              threadId: input.threadId,
              provider: input.provider,
              ...(input.providerInstanceId !== undefined
                ? { providerInstanceId: input.providerInstanceId }
                : {}),
              status: "stopped",
              ...(dispatchLifecycleGeneration !== undefined
                ? { lifecycleGeneration: dispatchLifecycleGeneration }
                : {}),
              ...(input.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
              ...(input.modelSelection !== undefined || enableComputerControl
                ? {
                    runtimePayload: {
                      ...(input.modelSelection !== undefined
                        ? { modelSelection: input.modelSelection }
                        : {}),
                      ...(enableComputerControl ? { enableComputerControl: true } : {}),
                    },
                  }
                : {}),
            });
            markPersistenceSucceeded(false);
            return;
          }

          deps.clearRuntimeIdleTimer(input.threadId);
          yield* deps.directory.upsert({
            threadId: input.threadId,
            provider: input.provider,
            ...(input.providerInstanceId !== undefined
              ? { providerInstanceId: input.providerInstanceId }
              : {}),
            status: "running",
            ...(dispatchLifecycleGeneration !== undefined
              ? { lifecycleGeneration: dispatchLifecycleGeneration }
              : {}),
            ...(input.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
            runtimePayload: {
              ...(input.modelSelection !== undefined
                ? { modelSelection: input.modelSelection }
                : {}),
              ...(enableComputerControl ? { enableComputerControl: true } : {}),
              activeTurnId: input.turnId,
              lastRuntimeEvent: input.lastRuntimeEvent,
              lastRuntimeEventAt: new Date().toISOString(),
            },
          });
          markPersistenceSucceeded(true);
        }),
      )
      .pipe(Effect.onError(() => rollbackFailedPersistence));
  };

  const finishTurnDispatch = (
    threadId: ThreadId,
    generation: number,
  ): Effect.Effect<void, ProviderSessionDirectoryWriteError> =>
    Effect.gen(function* () {
      const candidate = yield* Effect.sync(() => {
        const state = getDispatchState(threadId);
        state.inFlightGenerations.delete(generation);
        if (state.latestGeneration === generation && !state.successfulResults.has(generation)) {
          state.latestGeneration = Math.max(
            state.ownerGeneration,
            ...state.inFlightGenerations,
            ...state.successfulResults.keys(),
          );
        }
        return state.successfulResults.get(state.latestGeneration);
      });
      if (candidate !== undefined) {
        yield* persistStartedTurn(candidate);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const state = dispatchStateByThread.get(threadId);
          if (state?.inFlightGenerations.size === 0) {
            recentlyCompletedTurnsByThread.delete(threadId);
          }
          cleanupDispatchState(threadId);
        }),
      ),
    );

  const runTurnDispatch = <A, E, R>(
    threadId: ThreadId,
    dispatch: (generation: number) => Effect.Effect<A, E, R>,
  ) =>
    deps.runIdleSensitiveProviderWork(
      threadId,
      Effect.suspend(() => {
        const generation = beginTurnDispatch(threadId);
        return dispatch(generation).pipe(
          Effect.ensuring(finishTurnDispatch(threadId, generation).pipe(Effect.ignore)),
        );
      }),
    );

  const updateSessionBindingFromRuntimeEvent = (
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> => {
    // A subagent's tasks run in the launching thread's runtime and must count as live work, or idle teardown stops that runtime.
    if (event.providerRefs?.providerParentThreadId !== undefined) {
      if (
        event.type === "task.started" ||
        event.type === "task.progress" ||
        event.type === "task.updated" ||
        event.type === "task.completed"
      ) {
        deps.reconcileRuntimeIdleTimer(event);
      }
      return Effect.void;
    }
    switch (event.type) {
      case "session.started":
      case "session.state.changed":
      case "thread.started":
      case "thread.state.changed":
      case "turn.started":
      case "turn.tasks.updated":
      case "model.rerouted":
      case "turn.completed":
      case "turn.aborted":
      case "session.exited":
      case "runtime.error":
        break;
      default:
        return Effect.sync(() => deps.reconcileRuntimeIdleTimer(event));
    }

    return Effect.gen(function* () {
      const liveResumeCursor = yield* captureResumeCursorFromActiveSession(event);
      yield* deps.withBindingWriteLock(
        event.threadId,
        Effect.gen(function* () {
          if (event.type === "turn.started" && event.turnId !== undefined) {
            getDispatchState(event.threadId).outstandingTurnIds.add(String(event.turnId));
          }
          if (
            (event.type === "turn.completed" || event.type === "turn.aborted") &&
            event.turnId !== undefined &&
            (dispatchStateByThread.get(event.threadId)?.inFlightGenerations.size ?? 0) > 0
          ) {
            recordRecentlyCompletedTurn(event.threadId, String(event.turnId));
          }
          const binding = Option.getOrUndefined(yield* deps.directory.getBinding(event.threadId));
          if (!binding) {
            deps.reconcileRuntimeIdleTimer(event);
            return;
          }
          if (binding.provider !== event.provider) {
            return;
          }
          if (
            event.lifecycleGeneration !== undefined &&
            binding.lifecycleGeneration !== event.lifecycleGeneration
          ) {
            // Mirror the pump gate's acceptance here, or the accepted event is published but the binding keeps the dead lifecycle state.
            const boundActiveTurnId = runtimeActiveTurnId(binding.runtimePayload);
            const staleTerminalSettlesThread =
              isTerminalRuntimeEvent(event) &&
              (deps.lifecycle.currentGeneration(event.threadId) === undefined ||
                binding.lifecycleGeneration === event.lifecycleGeneration ||
                (event.turnId !== undefined && boundActiveTurnId === String(event.turnId)));
            if (!staleTerminalSettlesThread) {
              return;
            }
          }

          const currentActiveTurnId = runtimeActiveTurnId(binding.runtimePayload);
          if (
            event.type === "turn.started" &&
            !isStartedTurnApplicable({
              activeTurnId: currentActiveTurnId,
              eventTurnId: event.turnId === undefined ? undefined : String(event.turnId),
              reviewContinuationOf: event.payload.reviewContinuationOf,
            })
          ) {
            return;
          }
          if (event.type === "turn.started" && event.payload.reviewContinuationOf) {
            const previous = event.payload.reviewContinuationOf;
            const dispatch = dispatchStateByThread.get(event.threadId);
            dispatch?.outstandingTurnIds.delete(previous);
            if (dispatch?.inFlightGenerations.size)
              recordRecentlyCompletedTurn(event.threadId, previous);
          }
          if (event.type === "turn.completed" || event.type === "turn.aborted") {
            const applicability = classifyTerminalTurnApplicability({
              activeTurnId: currentActiveTurnId,
              eventTurnId: event.turnId === undefined ? undefined : String(event.turnId),
              hasAmbiguousTurns: hasAmbiguousTerminalTurn(event.threadId),
            });
            if (!applicability.applicable) {
              if (event.turnId !== undefined) {
                dispatchStateByThread
                  .get(event.threadId)
                  ?.outstandingTurnIds.delete(String(event.turnId));
                cleanupDispatchState(event.threadId);
              }
              if (applicability.reason === "ambiguous-missing-turn-id") {
                yield* Effect.logWarning("provider.session.ambiguous_terminal_event_ignored", {
                  threadId: event.threadId,
                  eventType: event.type,
                });
              }
              return;
            }
            if (event.turnId === undefined && applicability.resolvedTurnId !== undefined) {
              recordRecentlyCompletedTurn(event.threadId, applicability.resolvedTurnId);
            }
            if (applicability.resolvedTurnId !== undefined) {
              dispatchStateByThread
                .get(event.threadId)
                ?.outstandingTurnIds.delete(applicability.resolvedTurnId);
              cleanupDispatchState(event.threadId);
            }
          }
          const activeTurnId =
            event.type === "turn.started"
              ? (event.turnId ?? null)
              : event.type === "thread.state.changed" && event.payload.state === "compacted"
                ? (event.turnId ?? currentActiveTurnId)
                : event.type === "turn.completed" ||
                    event.type === "turn.aborted" ||
                    (event.type === "thread.state.changed" &&
                      (event.payload.state === "archived" ||
                        event.payload.state === "closed" ||
                        event.payload.state === "error")) ||
                    event.type === "session.exited" ||
                    event.type === "runtime.error" ||
                    (event.type === "session.state.changed" &&
                      (event.payload.state === "ready" ||
                        event.payload.state === "stopped" ||
                        event.payload.state === "error"))
                  ? null
                  : currentActiveTurnId;
          const lastError = runtimeLastErrorForEvent(event);
          const resumeCursor = liveResumeCursor ?? binding.resumeCursor;
          const eventStatus = runtimeStatusForEvent(event, activeTurnId);
          const preserveShutdownStop =
            deps.shutdownState.startedAt !== undefined && eventStatus === "running";

          yield* deps.directory.upsert({
            threadId: event.threadId,
            provider: binding.provider,
            providerInstanceId: binding.providerInstanceId,
            ...(binding.adapterKey !== undefined ? { adapterKey: binding.adapterKey } : {}),
            ...(binding.runtimeMode !== undefined ? { runtimeMode: binding.runtimeMode } : {}),
            status: preserveShutdownStop ? "stopped" : eventStatus,
            ...(resumeCursor !== undefined ? { resumeCursor } : {}),
            runtimePayload: {
              ...(readPersistedComputerControl(binding.runtimePayload)
                ? { enableComputerControl: true }
                : {}),
              activeTurnId: preserveShutdownStop ? null : activeTurnId,
              lastRuntimeEvent: preserveShutdownStop ? "provider.stopAll" : event.type,
              lastRuntimeEventAt: preserveShutdownStop
                ? deps.shutdownState.startedAt
                : event.createdAt,
              ...(lastError !== undefined ? { lastError } : {}),
              ...(runtimeEventRetiredGatewayTurnAuthority(event)
                ? { [AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED]: true }
                : {}),
            },
          });
          if (liveResumeCursor !== undefined && liveResumeCursor !== null) {
            runtimeCursorWriteVersion += 1;
            latestRuntimeCursorWriteByThread.set(event.threadId, {
              version: runtimeCursorWriteVersion,
              resumeCursor: liveResumeCursor,
            });
          }
          if (event.type === "session.exited") {
            const dispatchState = dispatchStateByThread.get(event.threadId);
            if (dispatchState) {
              dispatchState.latestGeneration = dispatchState.nextGeneration + 1;
              dispatchState.nextGeneration = dispatchState.latestGeneration;
              dispatchState.outstandingTurnIds.clear();
              dispatchState.successfulResults.clear();
            }
            recentlyCompletedTurnsByThread.delete(event.threadId);
            cleanupDispatchState(event.threadId);
          }
          deps.reconcileRuntimeIdleTimer(event);
        }),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider.session.runtime_binding_update_failed", {
          threadId: event.threadId,
          eventType: event.type,
          cause: Cause.pretty(cause),
        }),
      ),
    );
  };

  const processRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void, unknown> =>
    Effect.uninterruptible(
      Effect.suspend(() => {
        const journalAndPublish = (acceptedEvent: ProviderRuntimeEvent) =>
          correlateRuntimeEvent(acceptedEvent).pipe(
            Effect.flatMap((canonicalEvent) => {
              if (canonicalEvent === null) {
                return Effect.void;
              }
              return persistCanonicalRuntimeEvent(canonicalEvent).pipe(
                Effect.flatMap((persisted) =>
                  Effect.sync(() => {
                    if (canonicalEvent.type === "turn.started") {
                      deps.reconcileRuntimeIdleTimer(canonicalEvent);
                    }
                  }).pipe(
                    Effect.andThen(updateSessionBindingFromRuntimeEvent(canonicalEvent)),
                    Effect.andThen(publishRuntimeEvent(canonicalEvent, persisted)),
                    Effect.andThen(recordShutdownSessionExit(canonicalEvent)),
                    Effect.andThen(scheduleRetiredGatewaySessionRecovery(canonicalEvent)),
                  ),
                ),
              );
            }),
          );
        const canonicalEvent = event;
        if (
          event.lifecycleGeneration !== undefined &&
          deps.lifecycle.currentGeneration(event.threadId) !== event.lifecycleGeneration
        ) {
          const currentGeneration = deps.lifecycle.currentGeneration(event.threadId);
          // Stale-generation settling events (terminals, interaction resolutions) must pass, or dead runtimes leave threads working and rows pending.
          const staleEventIsSettling =
            (isStaleSettlingRuntimeEvent(event) || event.type === "item.completed") &&
            (currentGeneration === undefined ||
              event.turnId !== undefined ||
              (isTerminalRuntimeEvent(event) && !isSubagentChildRuntimeEvent(event)));
          if (event.type === "task.completed") {
            return Effect.logInfo("provider.session.stale_generation_terminal_event_accepted", {
              threadId: event.threadId,
              provider: event.provider,
              eventType: event.type,
              eventLifecycleGeneration: event.lifecycleGeneration,
              currentLifecycleGeneration: currentGeneration,
            }).pipe(Effect.andThen(() => journalAndPublish(canonicalEvent)));
          }
          if (
            currentGeneration !== undefined &&
            isSubagentChildRuntimeEvent(event) &&
            staleEventIsSettling
          ) {
            return Effect.logInfo("provider.session.stale_generation_terminal_event_accepted", {
              threadId: event.threadId,
              provider: event.provider,
              eventType: event.type,
              eventLifecycleGeneration: event.lifecycleGeneration,
              currentLifecycleGeneration: currentGeneration,
            }).pipe(Effect.andThen(() => journalAndPublish(canonicalEvent)));
          }
          if (!staleEventIsSettling) {
            // Warn, not debug: a persistent generation mismatch silently drops every runtime event for the thread.
            return Effect.logWarning("provider.session.stale_generation_event_ignored", {
              threadId: event.threadId,
              provider: event.provider,
              eventType: event.type,
              eventLifecycleGeneration: event.lifecycleGeneration,
              currentLifecycleGeneration: currentGeneration,
            });
          }
          if (currentGeneration !== undefined) {
            return deps.directory.getBinding(event.threadId).pipe(
              Effect.flatMap((maybeBinding) => {
                const binding = Option.getOrUndefined(maybeBinding);
                const boundActiveTurnId = binding
                  ? runtimeActiveTurnId(binding.runtimePayload)
                  : undefined;
                const canSettleBinding =
                  binding !== undefined &&
                  ((isTerminalRuntimeEvent(event) &&
                    binding.lifecycleGeneration === event.lifecycleGeneration) ||
                    (event.turnId !== undefined && boundActiveTurnId === String(event.turnId)));
                if (!canSettleBinding) {
                  return Effect.logWarning("provider.session.stale_generation_event_ignored", {
                    threadId: event.threadId,
                    provider: event.provider,
                    eventType: event.type,
                    eventLifecycleGeneration: event.lifecycleGeneration,
                    currentLifecycleGeneration: currentGeneration,
                  });
                }
                return Effect.logInfo("provider.session.stale_generation_terminal_event_accepted", {
                  threadId: event.threadId,
                  provider: event.provider,
                  eventType: event.type,
                  eventLifecycleGeneration: event.lifecycleGeneration,
                  currentLifecycleGeneration: currentGeneration,
                }).pipe(Effect.andThen(() => journalAndPublish(canonicalEvent)));
              }),
            );
          }
        }
        return journalAndPublish(canonicalEvent);
      }),
    );

  const attachAdapterEventPumps = () =>
    Effect.forEach(deps.adapters, (adapter) =>
      runProviderRuntimeEventPump({
        provider: adapter.provider,
        stream: adapter.streamEvents,
        batchAssistantText:
          deps.options?.persistRuntimeEvent !== undefined &&
          adapter.runtimeEventDelivery === "fresh-ids-once",
        onTextBatchFlusher: (flush) => deps.onTextBatchFlusher(adapter.provider, flush),
        processEvent: processRuntimeEvent,
        updateHealth: runtimeEventPumpHealth.update,
        shutdownRetryDeadline: () => deps.shutdownState.retryDeadline,
        isPermanentFailure: (cause) =>
          Option.match(Cause.findErrorOption(cause), {
            onNone: () => false,
            onSome: (error) => error instanceof PersistenceDecodeError,
          }),
        ...(deps.options?.quarantineRuntimeEvent !== undefined
          ? { quarantineEvent: deps.options.quarantineRuntimeEvent }
          : {}),
        ...(deps.options?.runtimeEventRetryBaseDelayMs !== undefined
          ? { retryBaseDelayMs: deps.options.runtimeEventRetryBaseDelayMs }
          : {}),
        ...(deps.options?.runtimeEventRetryMaxDelayMs !== undefined
          ? { retryMaxDelayMs: deps.options.runtimeEventRetryMaxDelayMs }
          : {}),
      }).pipe(Effect.forkIn(deps.runtimeEventProducerScope)),
    ).pipe(Effect.asVoid);

  const initShutdownSessionExits = (
    entries: ReadonlyArray<
      readonly [
        ThreadId,
        {
          readonly provider: ProviderSession["provider"];
          readonly generation: string | undefined;
        },
      ]
    >,
  ): void => {
    const pending = new Map(shutdownSessionExits?.pending);
    for (const [threadId, entry] of entries) {
      pending.set(threadId, entry);
    }
    shutdownSessionExits = { pending, drained: Deferred.makeUnsafe<void>() };
  };

  const releaseStalledRuntimeEventFanout = Effect.gen(function* () {
    let lastFullPublicationVersion: number | undefined;
    while (!PubSub.isShutdownUnsafe(deps.runtimeEventPubSub)) {
      const full = PubSub.sizeUnsafe(deps.runtimeEventPubSub) === deps.runtimeEventBufferCapacity;
      const publicationVersion = runtimeEventPublicationVersion;
      if (full && lastFullPublicationVersion === publicationVersion) {
        yield* Effect.sync(() => {
          runtimeEventFanoutJournalOnly = true;
        }).pipe(
          Effect.andThen(PubSub.shutdown(deps.runtimeEventPubSub)),
          Effect.andThen(Effect.logWarning("provider live event fanout stalled during teardown")),
          Effect.uninterruptible,
        );
        return;
      }
      lastFullPublicationVersion = full ? publicationVersion : undefined;
      yield* Effect.sleep(PROVIDER_SHUTDOWN_FANOUT_STALL_TIMEOUT);
    }
  }).pipe(Effect.interruptible, Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()));

  const awaitShutdownSessionExits = Effect.suspend(() => {
    const exits = shutdownSessionExits;
    if (!exits || exits.pending.size === 0) return Effect.void;
    return Deferred.await(exits.drained).pipe(
      Effect.interruptible,
      Effect.timeoutOption(PROVIDER_SHUTDOWN_EXIT_DRAIN_TIMEOUT),
      // This is a process shutdown deadline, measured against the desktop
      // watchdog's real time even when the application clock is controlled.
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
      Effect.flatMap((outcome) =>
        Option.isNone(outcome)
          ? Effect.logWarning("provider session exit events did not finish during shutdown", {
              remaining: exits.pending.size,
            }).pipe(
              Effect.tap(() =>
                Effect.sync(() => reportReliabilityIssue("recovery.shutdown_event_timeout")),
              ),
            )
          : Effect.void,
      ),
    );
  });

  const awaitRuntimeEventFanoutDrained: Effect.Effect<void> = Effect.suspend(() =>
    PubSub.isEmpty(deps.runtimeEventPubSub).pipe(
      Effect.flatMap((empty) =>
        empty ? Effect.void : Effect.yieldNow.pipe(Effect.andThen(awaitRuntimeEventFanoutDrained)),
      ),
    ),
  );

  const closeRuntimeEventFanout = Effect.gen(function* () {
    const producers = yield* Scope.close(deps.runtimeEventProducerScope, Exit.void).pipe(
      Effect.forkChild,
    );
    const drained = yield* Fiber.await(producers).pipe(
      Effect.andThen(awaitRuntimeEventFanoutDrained),
      Effect.interruptible,
      Effect.timeoutOption(PROVIDER_SHUTDOWN_EXIT_DRAIN_TIMEOUT),
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
    );
    if (Option.isNone(drained)) {
      yield* Effect.logWarning("provider event fanout did not drain during shutdown");
    }
    yield* PubSub.shutdown(deps.runtimeEventPubSub);
    yield* Fiber.join(producers);
  });

  return {
    setScheduleRetiredGatewaySessionRecovery,
    correlateRuntimeEvent,
    persistCanonicalRuntimeEvent,
    publishRuntimeEvent,
    upsertSessionBinding,
    markThreadStopped,
    forgetRuntimeCursorWrite,
    getRuntimeCursorWriteVersion,
    getLatestRuntimeCursorWrite,
    hasInFlightTurnDispatch,
    rememberSuccessfulTurnDispatch,
    persistStartedTurn,
    runTurnDispatch,
    updateSessionBindingFromRuntimeEvent,
    processRuntimeEvent,
    attachAdapterEventPumps,
    initShutdownSessionExits,
    releaseStalledRuntimeEventFanout,
    awaitShutdownSessionExits,
    awaitRuntimeEventFanoutDrained,
    closeRuntimeEventFanout,
    getRuntimeEventPumpHealth: () => runtimeEventPumpHealth.snapshot(),
  };
}
