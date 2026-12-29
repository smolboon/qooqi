import { ProviderStopSessionInput, type ProviderSession, type ThreadId } from "@qooqi/contracts";
import { Cause, Clock, Deferred, Duration, Effect, Fiber, Option } from "effect";

import { AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED } from "../agentGateway/sessionLease.ts";
import {
  type ProviderAdapterError,
  type ProviderUnsupportedError,
  ProviderValidationError,
} from "./Errors.ts";
import type { KeyedLock } from "./keyedLock.ts";
import type { ProviderLifecycleCoordinator } from "./providerLifecycleCoordinator.ts";
import {
  ClearSessionResumeCursorInput,
  decodeInputOrValidationError,
  PRIOR_TRANSCRIPT_BOOTSTRAP_PENDING,
  PROVIDER_SHUTDOWN_EXIT_DRAIN_TIMEOUT,
  type ProviderServiceLiveOptions,
  type ProviderServiceShutdownState,
  runtimeActiveTurnId,
  type RuntimeCursorWriteEntry,
  runtimePayloadRecord,
  stopControlForBinding,
  type StopRuntimeSession,
  type StopRuntimeSessionEffect,
  type StopRuntimeSessionInput,
} from "./providerServiceHelpers.ts";
import type { ProviderAdapterShape } from "./Services/ProviderAdapter.ts";
import type { ProviderServiceShape } from "./Services/ProviderService.ts";
import type {
  ProviderRuntimeBinding,
  ProviderSessionDirectoryShape,
  ProviderSessionDirectoryWriteError,
} from "./Services/ProviderSessionDirectory.ts";
import type { ProviderRuntimeStopControlReceipt } from "./Services/ProviderService.ts";
import { settleConcurrentTeardowns } from "./settleConcurrentTeardowns.ts";

const changedIdleTurn = () =>
  new ProviderValidationError({
    operation: "ProviderService.stopRuntimeSession",
    issue: "The provider turn changed after the idle recovery Stop was requested.",
    reason: "stale-interaction",
  });

export interface ProviderServiceTeardownDeps {
  readonly directory: ProviderSessionDirectoryShape;
  readonly adapters: ReadonlyArray<ProviderAdapterShape<ProviderAdapterError>>;
  readonly options: ProviderServiceLiveOptions | undefined;
  readonly lifecycle: ProviderLifecycleCoordinator;
  readonly withBindingWriteLock: KeyedLock<ThreadId>["withLock"];
  readonly withBindingWriteLockQueued: KeyedLock<ThreadId>["withLockQueued"];
  readonly shutdownState: ProviderServiceShutdownState;
  readonly getAdapterForBinding: (
    binding: ProviderRuntimeBinding,
    options?: { readonly allowDisabled?: boolean },
  ) => Effect.Effect<ProviderAdapterShape<ProviderAdapterError>, ProviderUnsupportedError>;
  readonly flushRuntimeText: (threadId?: ThreadId) => Effect.Effect<void>;
  readonly persistStopControlTarget: (
    binding: ProviderRuntimeBinding,
    receipt: ProviderRuntimeStopControlReceipt,
  ) => Effect.Effect<void, ProviderSessionDirectoryWriteError>;
  readonly stopAcceptingProviderWork: () => void;
  readonly interruptActiveProviderFibers: () => void;
  readonly hasActiveProviderWork: () => boolean;
  readonly providerWorkDrained: Deferred.Deferred<void>;
  readonly resolveRoutableSession: (input: {
    readonly threadId: ThreadId;
    readonly operation: string;
    readonly allowRecovery: boolean;
    readonly allowDisabled?: boolean;
    readonly allowDeleted?: boolean;
  }) => Effect.Effect<
    {
      readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
      readonly providerInstanceId: string;
      readonly isActive: boolean;
      readonly lifecycleGeneration: string | undefined;
    },
    | ProviderAdapterError
    | ProviderValidationError
    | ProviderUnsupportedError
    | ProviderSessionDirectoryWriteError
  >;
  readonly findRetainedAdapter: (
    threadId: ThreadId,
  ) => Effect.Effect<ProviderAdapterShape<ProviderAdapterError> | null>;
  readonly waitForRuntimeIdleStop: (threadId: ThreadId) => Effect.Effect<void>;
  readonly clearRuntimeIdleTimer: (threadId: ThreadId) => void;
  readonly clearLiveRuntimeTasks: (threadId: ThreadId) => void;
  readonly hasLiveRuntimeTasksForThread: (threadId: ThreadId) => boolean;
  readonly retireRuntimeIdleGeneration: (threadId: ThreadId, generation?: symbol) => void;
  readonly isRuntimeIdleGenerationCurrent: (threadId: ThreadId, generation: symbol) => boolean;
  readonly acquireRuntimeIdleStopFence: (threadId: ThreadId) => () => void;
  readonly releaseProviderInterruptionFence: (threadId: ThreadId) => void;
  readonly runOnlyIfIdleSinceStop: (
    rawInput: StopRuntimeSessionInput,
    runStop: (
      input: StopRuntimeSessionInput,
      expectedIdleGeneration?: symbol,
    ) => StopRuntimeSessionEffect,
  ) => StopRuntimeSessionEffect;
  readonly resetIdleAndTasksOnShutdown: () => void;
  readonly forgetRuntimeCursorWrite: (threadId: ThreadId) => void;
  readonly getRuntimeCursorWriteVersion: () => number;
  readonly getLatestRuntimeCursorWrite: (threadId: ThreadId) => RuntimeCursorWriteEntry | undefined;
  readonly hasInFlightTurnDispatch: (threadId: ThreadId) => boolean;
  readonly markThreadStopped: (
    threadId: ThreadId,
    stoppedAt: string,
    session?: ProviderSession,
  ) => Effect.Effect<void, ProviderSessionDirectoryWriteError>;
  readonly initShutdownSessionExits: (
    entries: ReadonlyArray<
      readonly [
        ThreadId,
        {
          readonly provider: ProviderSession["provider"];
          readonly generation: string | undefined;
        },
      ]
    >,
  ) => void;
  readonly releaseStalledRuntimeEventFanout: Effect.Effect<void>;
  readonly awaitShutdownSessionExits: Effect.Effect<void>;
  readonly closeRuntimeEventFanout: Effect.Effect<void>;
}

export function createProviderServiceTeardown(deps: ProviderServiceTeardownDeps) {
  const stopSession: ProviderServiceShape["stopSession"] = (rawInput) =>
    Effect.gen(function* () {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.stopSession",
        schema: ProviderStopSessionInput,
        payload: rawInput,
      });
      yield* deps.waitForRuntimeIdleStop(input.threadId);
      deps.clearRuntimeIdleTimer(input.threadId);
      let hasRoutableBinding = false;
      return yield* deps.lifecycle.run(
        input.threadId,
        (lease) =>
          Effect.gen(function* () {
            deps.clearLiveRuntimeTasks(input.threadId);
            if (hasRoutableBinding) {
              yield* deps.waitForRuntimeIdleStop(input.threadId);
              yield* deps.withBindingWriteLock(
                input.threadId,
                deps.directory.remove(input.threadId),
              );
              deps.releaseProviderInterruptionFence(input.threadId);
            }
            deps.forgetRuntimeCursorWrite(input.threadId);
            lease.retire();
            deps.retireRuntimeIdleGeneration(input.threadId);
          }),
        Effect.gen(function* () {
          const routed = yield* deps
            .resolveRoutableSession({
              threadId: input.threadId,
              operation: "ProviderService.stopSession",
              allowRecovery: false,
              allowDisabled: true,
              allowDeleted: true,
            })
            .pipe(
              Effect.catchTag("ProviderValidationError", (error) =>
                error.issue.includes("no persisted provider binding exists")
                  ? Effect.succeed(null)
                  : Effect.fail(error),
              ),
            );
          const adapter = routed?.adapter ?? (yield* deps.findRetainedAdapter(input.threadId));
          if (adapter === null) return;
          hasRoutableBinding = routed !== null;
          yield* settleConcurrentTeardowns(
            [adapter.stopSession(input.threadId), deps.flushRuntimeText(input.threadId)],
            (teardown) => teardown,
          );
        }),
      );
    });

  const stopRuntimeSessionInternal = (
    rawInput: StopRuntimeSessionInput,
    expectedIdleGeneration?: symbol,
    options?: { readonly requireAgentGatewayCredentialRotation?: boolean },
  ): StopRuntimeSessionEffect =>
    Effect.gen(function* () {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.stopRuntimeSession",
        schema: ProviderStopSessionInput,
        payload: rawInput,
      });
      const requireNoActiveTurn = (binding: ProviderRuntimeBinding | undefined) =>
        !binding ||
        runtimeActiveTurnId(binding.runtimePayload) !== undefined ||
        deps.hasInFlightTurnDispatch(input.threadId)
          ? Effect.fail(changedIdleTurn())
          : Effect.void;
      const isExpectedIdleStopCurrent = () =>
        expectedIdleGeneration === undefined ||
        deps.isRuntimeIdleGenerationCurrent(input.threadId, expectedIdleGeneration);
      if (expectedIdleGeneration === undefined) {
        yield* deps.waitForRuntimeIdleStop(input.threadId);
        if (
          rawInput.expectedLifecycleGeneration === undefined &&
          rawInput.controlRequestId === undefined
        )
          deps.clearRuntimeIdleTimer(input.threadId);
      } else if (!isExpectedIdleStopCurrent()) {
        return;
      }
      let runtimeCursorWriteBaseline = deps.getRuntimeCursorWriteVersion();
      let stoppedState:
        | {
            readonly binding: ProviderRuntimeBinding;
            readonly resumeCursor: unknown;
            readonly controlReceipt?: ProviderRuntimeStopControlReceipt;
          }
        | undefined;
      let releaseIdleStopFence: (() => void) | undefined;
      return yield* deps.lifecycle
        .run(
          input.threadId,
          (lease): StopRuntimeSessionEffect =>
            Effect.gen(function* () {
              if (!stoppedState) return;
              const { binding, resumeCursor } = stoppedState;
              deps.clearLiveRuntimeTasks(input.threadId);
              yield* deps.withBindingWriteLock(
                input.threadId,
                Effect.gen(function* () {
                  const latest = Option.getOrUndefined(
                    yield* deps.directory.getBinding(input.threadId),
                  );
                  const queuedCursorWrite = deps.getLatestRuntimeCursorWrite(input.threadId);
                  const retiredCursor =
                    queuedCursorWrite !== undefined &&
                    queuedCursorWrite.version > runtimeCursorWriteBaseline
                      ? queuedCursorWrite.resumeCursor
                      : resumeCursor;
                  yield* deps.directory.upsert({
                    threadId: input.threadId,
                    provider: binding.provider,
                    providerInstanceId: binding.providerInstanceId,
                    ...(binding.adapterKey !== undefined ? { adapterKey: binding.adapterKey } : {}),
                    ...(binding.runtimeMode !== undefined
                      ? { runtimeMode: binding.runtimeMode }
                      : {}),
                    status: "stopped",
                    lifecycleGeneration: lease.generation,
                    resumeCursor: retiredCursor,
                    runtimePayload: {
                      ...runtimePayloadRecord(latest?.runtimePayload ?? binding.runtimePayload),
                      activeTurnId: null,
                      lastRuntimeEvent:
                        options?.requireAgentGatewayCredentialRotation === true
                          ? "provider.interruptRuntimeFenced"
                          : "provider.stopRuntimeSession",
                      lastRuntimeEventAt: new Date().toISOString(),
                      lifecycleGeneration: lease.generation,
                      ...(options?.requireAgentGatewayCredentialRotation === true
                        ? { [AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED]: true }
                        : {}),
                      ...(stoppedState?.controlReceipt
                        ? {
                            providerStopControlReceipt: {
                              ...stoppedState.controlReceipt,
                              retiredLifecycleGeneration: lease.generation,
                            },
                          }
                        : {}),
                    },
                  });
                  deps.forgetRuntimeCursorWrite(input.threadId);
                }),
              );
              lease.commit();
              deps.retireRuntimeIdleGeneration(input.threadId, expectedIdleGeneration);
            }),
          Effect.gen(function* () {
            if (!isExpectedIdleStopCurrent()) return;
            if (rawInput.onlyIfIdleSince !== undefined || rawInput.onlyIfNoActiveTurn === true) {
              releaseIdleStopFence = deps.acquireRuntimeIdleStopFence(input.threadId);
            }
            const binding = Option.getOrUndefined(yield* deps.directory.getBinding(input.threadId));
            if (
              !binding &&
              rawInput.expectedLifecycleGeneration !== undefined &&
              rawInput.expectedLifecycleGeneration !==
                (deps.lifecycle.currentGeneration(input.threadId) ?? null)
            ) {
              return yield* new ProviderValidationError({
                operation: "ProviderService.stopRuntimeSession",
                issue: "The provider runtime changed after Stop was requested.",
                reason: "stale-interaction",
              });
            }
            if (rawInput.onlyIfNoActiveTurn === true) yield* requireNoActiveTurn(binding);
            if (!binding || !isExpectedIdleStopCurrent()) return;
            const controlReceipt = yield* stopControlForBinding({
              binding,
              generation: deps.lifecycle.currentGeneration(input.threadId) ?? null,
              expectedLifecycleGeneration: rawInput.expectedLifecycleGeneration,
              controlRequestId: rawInput.controlRequestId,
              turnId: runtimeActiveTurnId(binding.runtimePayload),
              operation: "ProviderService.stopRuntimeSession",
            });
            if (
              rawInput.expectedLifecycleGeneration !== undefined ||
              rawInput.controlRequestId !== undefined
            )
              deps.clearRuntimeIdleTimer(input.threadId);
            const adapter = yield* deps.getAdapterForBinding(binding);
            const hasActiveSession = yield* adapter.hasSession(input.threadId);
            const hasRetainedSession = adapter.hasRetainedSession
              ? yield* adapter.hasRetainedSession(input.threadId)
              : hasActiveSession;
            let resumeCursor = binding.resumeCursor;
            if (!isExpectedIdleStopCurrent()) return;
            if (hasRetainedSession) {
              const activeSessions = yield* adapter.listSessions();
              const activeSession = activeSessions.find(
                (session) => session.threadId === input.threadId,
              );
              if (
                controlReceipt &&
                activeSession?.activeTurnId !== undefined &&
                activeSession.activeTurnId !== controlReceipt.turnId
              ) {
                return yield* new ProviderValidationError({
                  operation: "ProviderService.stopRuntimeSession",
                  issue: "The provider turn changed after Stop was requested.",
                  reason: "stale-interaction",
                });
              }
              if (
                rawInput.onlyIfNoActiveTurn === true &&
                hasActiveSession &&
                (!activeSession ||
                  activeSession.status === "running" ||
                  activeSession.status === "connecting" ||
                  activeSession.activeTurnId !== undefined)
              ) {
                return yield* changedIdleTurn();
              }
              if (
                hasActiveSession &&
                rawInput.onlyIfIdleSince !== undefined &&
                (!activeSession ||
                  activeSession.status === "connecting" ||
                  activeSession.status === "running" ||
                  activeSession.activeTurnId !== undefined ||
                  !Number.isFinite(Date.parse(activeSession.updatedAt)) ||
                  Date.parse(activeSession.updatedAt) > Date.parse(rawInput.onlyIfIdleSince))
              )
                return;
              if (activeSession?.resumeCursor !== undefined) {
                resumeCursor = activeSession.resumeCursor;
                runtimeCursorWriteBaseline = deps.getRuntimeCursorWriteVersion();
              }
            }
            if (
              controlReceipt?.retiredLifecycleGeneration !== undefined &&
              !hasActiveSession &&
              !hasRetainedSession
            )
              return;
            if (rawInput.onlyIfNoActiveTurn === true) {
              yield* deps.withBindingWriteLock(
                input.threadId,
                Effect.gen(function* () {
                  const current = Option.getOrUndefined(
                    yield* deps.directory.getBinding(input.threadId),
                  );
                  yield* requireNoActiveTurn(current);
                }),
              );
            }
            if (controlReceipt !== undefined) {
              yield* deps.persistStopControlTarget(binding, controlReceipt);
            }
            if (rawInput.onlyIfIdleSince !== undefined) {
              const current = Option.getOrUndefined(
                yield* deps.directory.getBinding(input.threadId),
              );
              const cutoff = Date.parse(rawInput.onlyIfIdleSince);
              const lastSeen = Date.parse(current?.lastSeenAt ?? "");
              if (
                !current ||
                !Number.isFinite(cutoff) ||
                !Number.isFinite(lastSeen) ||
                lastSeen > cutoff ||
                runtimeActiveTurnId(current.runtimePayload) !== undefined ||
                deps.hasInFlightTurnDispatch(input.threadId) ||
                deps.hasLiveRuntimeTasksForThread(input.threadId)
              )
                return;
            }
            if (!isExpectedIdleStopCurrent()) return;
            yield* settleConcurrentTeardowns(
              [adapter.stopSession(input.threadId), deps.flushRuntimeText(input.threadId)],
              (teardown) => teardown,
            );
            stoppedState = {
              binding,
              resumeCursor,
              ...(controlReceipt ? { controlReceipt } : {}),
            };
          }),
          rawInput.expectedLifecycleGeneration !== undefined ||
            rawInput.controlRequestId !== undefined
            ? Effect.fail(
                new ProviderValidationError({
                  operation: "ProviderService.stopRuntimeSession",
                  issue:
                    "The provider lifecycle is busy; Stop could not acquire its observed runtime.",
                  reason: "stale-interaction",
                }),
              )
            : undefined,
        )
        .pipe(Effect.ensuring(Effect.sync(() => releaseIdleStopFence?.())));
    });

  const stopRuntimeSession: StopRuntimeSession = (rawInput) =>
    rawInput.onlyIfIdleSince === undefined
      ? stopRuntimeSessionInternal(rawInput)
      : deps.runOnlyIfIdleSinceStop(rawInput, stopRuntimeSessionInternal);

  const clearSessionResumeCursor: NonNullable<ProviderServiceShape["clearSessionResumeCursor"]> = (
    rawInput,
  ) =>
    Effect.gen(function* () {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.clearSessionResumeCursor",
        schema: ClearSessionResumeCursorInput,
        payload: rawInput,
      });
      yield* deps.waitForRuntimeIdleStop(input.threadId);
      deps.clearRuntimeIdleTimer(input.threadId);
      yield* deps.lifecycle.run(input.threadId, (lease) =>
        deps.withBindingWriteLock(
          input.threadId,
          Effect.gen(function* () {
            const binding = Option.getOrUndefined(yield* deps.directory.getBinding(input.threadId));
            if (!binding) {
              return undefined;
            }
            const adapter = yield* deps.getAdapterForBinding(binding);
            const hasActiveSession = yield* adapter.hasSession(input.threadId);
            const preserveActive = hasActiveSession && input.preserveActiveRuntime === true;
            const hasRetainedSession = adapter.hasRetainedSession
              ? yield* adapter.hasRetainedSession(input.threadId)
              : hasActiveSession;
            if (hasRetainedSession && !preserveActive) {
              yield* adapter.stopSession(input.threadId);
            }
            if (!preserveActive) {
              deps.clearLiveRuntimeTasks(input.threadId);
            }
            // A preserved runtime keeps stamping its start generation, so clearing the cursor must not relabel the thread with another one.
            const effectiveGeneration = preserveActive
              ? (binding.lifecycleGeneration ?? lease.generation)
              : lease.generation;
            yield* deps.directory.upsert({
              threadId: input.threadId,
              provider: binding.provider,
              providerInstanceId: binding.providerInstanceId,
              ...(binding.adapterKey !== undefined ? { adapterKey: binding.adapterKey } : {}),
              ...(binding.runtimeMode !== undefined ? { runtimeMode: binding.runtimeMode } : {}),
              status: preserveActive ? (binding.status ?? "running") : "stopped",
              lifecycleGeneration: effectiveGeneration,
              resumeCursor: null,
              runtimePayload: {
                ...runtimePayloadRecord(binding.runtimePayload),
                ...(preserveActive ? {} : { activeTurnId: null }),
                ...(input.priorTranscriptBootstrapPending === true
                  ? { [PRIOR_TRANSCRIPT_BOOTSTRAP_PENDING]: true }
                  : {}),
                continuationResetRequested: true,
                lifecycleGeneration: effectiveGeneration,
              },
            });
            lease.adopt(effectiveGeneration);
            return binding.provider;
          }),
        ),
      );
      yield* deps.waitForRuntimeIdleStop(input.threadId);
      deps.retireRuntimeIdleGeneration(input.threadId);
    });

  const runStopAll = () =>
    Effect.gen(function* () {
      const stoppedAt = deps.shutdownState.startedAt ?? new Date().toISOString();
      deps.shutdownState.startedAt = stoppedAt;
      deps.shutdownState.retryDeadline =
        performance.now() + Duration.toMillis(PROVIDER_SHUTDOWN_EXIT_DRAIN_TIMEOUT);
      const runtimeCursorWriteBaseline = deps.getRuntimeCursorWriteVersion();
      const activeSessionByThreadId = new Map(
        (yield* Effect.forEach(deps.adapters, (adapter) =>
          adapter
            .listSessions()
            .pipe(Effect.map((sessions) => sessions.map((session) => ({ adapter, session })))),
        ))
          .flatMap((sessions) => sessions)
          .map(({ adapter, session }) => [session.threadId, { adapter, session }] as const),
      );
      if (deps.options?.persistRuntimeEvent && activeSessionByThreadId.size > 0) {
        deps.initShutdownSessionExits(
          Array.from(activeSessionByThreadId.values(), ({ session }) => [
            session.threadId,
            {
              provider: session.provider,
              generation: deps.lifecycle.currentGeneration(session.threadId),
            },
          ]),
        );
      }
      const activeSessionWrites = yield* Effect.forEach(
        activeSessionByThreadId.values(),
        ({ adapter, session }) =>
          Deferred.make<void>().pipe(Effect.map((started) => ({ adapter, session, started }))),
      );
      const persistActiveSessions = settleConcurrentTeardowns(
        activeSessionWrites,
        ({ adapter, session, started }) =>
          deps.withBindingWriteLockQueued(
            session.threadId,
            Effect.gen(function* () {
              const latestSession = (yield* adapter.listSessions()).find(
                (candidate) => candidate.threadId === session.threadId,
              );
              const queuedCursorWrite = deps.getLatestRuntimeCursorWrite(session.threadId);
              const queuedResumeCursor =
                queuedCursorWrite !== undefined &&
                queuedCursorWrite.version > runtimeCursorWriteBaseline
                  ? queuedCursorWrite.resumeCursor
                  : undefined;
              const stoppedSession = latestSession ?? session;
              const resumeCursor =
                latestSession?.resumeCursor ?? queuedResumeCursor ?? session.resumeCursor;
              yield* deps.markThreadStopped(
                session.threadId,
                stoppedAt,
                resumeCursor !== undefined && resumeCursor !== stoppedSession.resumeCursor
                  ? { ...stoppedSession, resumeCursor }
                  : stoppedSession,
              );
            }),
            started,
          ),
      );
      const persistInactiveSessions = Effect.gen(function* () {
        const bindings = yield* deps.directory.listBindings();
        for (const { threadId, status, runtimePayload } of bindings) {
          if (activeSessionByThreadId.has(threadId)) continue;
          if (status === "stopped" && runtimeActiveTurnId(runtimePayload) === undefined) continue;
          yield* deps.withBindingWriteLock(threadId, deps.markThreadStopped(threadId, stoppedAt));
        }
      });
      const stopAdapters = Effect.forEach(
        activeSessionWrites,
        ({ started }) => Deferred.await(started),
        { concurrency: "unbounded", discard: true },
      ).pipe(
        Effect.andThen(settleConcurrentTeardowns(deps.adapters, (adapter) => adapter.stopAll())),
      );

      const shutdownWork: ReadonlyArray<
        Effect.Effect<void, ProviderAdapterError | ProviderSessionDirectoryWriteError, never>
      > = [persistActiveSessions, persistInactiveSessions, stopAdapters, deps.flushRuntimeText()];
      yield* settleConcurrentTeardowns(shutdownWork, (teardown) => teardown);
    });

  const closeRuntimeEventsWork = Effect.uninterruptible(
    Effect.sync(() => {
      deps.stopAcceptingProviderWork();
      deps.shutdownState.startedAt ??= new Date().toISOString();
      deps.resetIdleAndTasksOnShutdown();
      // Adapter stopAll may need a lock held by one of these children.
      // Request cancellation before teardown, then join them below.
      deps.interruptActiveProviderFibers();
    }).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const watchdog =
            deps.options?.persistRuntimeEvent !== undefined
              ? yield* deps.releaseStalledRuntimeEventFanout.pipe(
                  Effect.forkChild({ startImmediately: true }),
                )
              : undefined;
          const teardown = Effect.suspend(() =>
            deps.hasActiveProviderWork() ? runStopAll() : Effect.void,
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to stop provider sessions", {
                cause: Cause.pretty(cause),
              }),
            ),
            Effect.andThen(
              Effect.gen(function* () {
                if (!deps.hasActiveProviderWork()) return;
                yield* Deferred.await(deps.providerWorkDrained).pipe(
                  Effect.interruptible,
                  Effect.timeoutOrElse({
                    duration: PROVIDER_SHUTDOWN_EXIT_DRAIN_TIMEOUT,
                    onTimeout: () =>
                      Effect.logWarning("provider work did not settle during shutdown"),
                  }),
                  Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
                );
              }),
            ),
            Effect.andThen(
              runStopAll().pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("failed final provider teardown", {
                    cause: Cause.pretty(cause),
                  }),
                ),
              ),
            ),
            Effect.andThen(deps.awaitShutdownSessionExits),
          );
          yield* watchdog ? teardown.pipe(Effect.ensuring(Fiber.interrupt(watchdog))) : teardown;
        }),
      ),
      Effect.andThen(deps.closeRuntimeEventFanout),
    ),
  );

  return {
    stopSession,
    stopRuntimeSessionInternal,
    stopRuntimeSession,
    clearSessionResumeCursor,
    runStopAll,
    closeRuntimeEventsWork,
  };
}
