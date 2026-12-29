import {
  EventId,
  ProviderBackgroundTaskInput,
  ProviderCompactThreadInput,
  ProviderInterruptTurnInput,
  ProviderKind,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderSendTurnInput,
  ProviderStartReviewInput,
  ProviderSteerSubagentInput,
  ProviderSteerTurnInput,
  ProviderStopTaskInput,
  type ProviderSession,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import type { ResolvedProviderInstance } from "@qooqi/shared/providerInstances";
import { randomUUID } from "node:crypto";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  PubSub,
  Schema,
  Scope,
  Stream,
} from "effect";

import { AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED } from "../../agentGateway/sessionLease.ts";
import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { computerApprovalGate } from "../../computer/ComputerApprovalGate.ts";
import { ProviderRuntimeEventRepository } from "../../persistence/Services/ProviderRuntimeEvents.ts";
import type { PersistedProviderRuntimeEvent } from "../../persistence/Services/ProviderRuntimeEvents.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  type ProviderAdapterError,
  type ProviderServiceError,
  ProviderUnsupportedError,
  ProviderValidationError,
} from "../Errors.ts";
import { makeKeyedLock } from "../keyedLock.ts";
import { carryProviderAttachmentPaths } from "../providerAttachmentPaths.ts";
import { makeProviderLifecycleCoordinator } from "../providerLifecycleCoordinator.ts";
import { createProviderServiceEventPipeline } from "../providerServiceEventPipeline.ts";
import {
  credentialsFingerprintForProvider,
  decodeInputOrValidationError,
  hasResumeCursor,
  type InteractionResponse,
  isNativeClaudeCompaction,
  modelSelectionForRoute,
  PRIOR_TRANSCRIPT_BOOTSTRAP_PENDING,
  PROVIDER_OPTIONS_FINGERPRINT_HMAC_SECRET,
  PROVIDER_RUNTIME_EVENT_BUFFER_CAPACITY,
  PROVIDER_RUNTIME_QUARANTINE_CAUSE_MAX_BYTES,
  ProviderRollbackConversationInput,
  type ProviderServiceLiveOptions,
  type ProviderServiceShutdownState,
  providerInstanceIdFromBinding,
  type PublishedRuntimeEvent,
  readPersistedAdditionalDirectories,
  readPersistedComputerControl,
  readPersistedModelSelection,
  readPersistedProviderInstanceId,
  runtimeActiveTurnId,
  runtimePayloadRecord,
  runtimeStopControlReceipt,
  type StartedTurnPersistenceInput,
  stopControlForBinding,
  summarizeProviderRuntimeQuarantineCause,
  targetedChildInterruptKey,
  toValidationError,
  validateModelSelectionMatchesRoute,
} from "../providerServiceHelpers.ts";
import { createProviderRuntimeIdleAndFences } from "../providerServiceIdleAndFences.ts";
import { createProviderServiceSessionLifecycle } from "../providerServiceSessionLifecycle.ts";
import { createProviderServiceTeardown } from "../providerServiceTeardown.ts";
import type {
  ProviderAdapterShape,
  ProviderTurnDispatchOptions,
} from "../Services/ProviderAdapter.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import {
  ProviderService,
  type ProviderRuntimeSessionStopTarget,
  type ProviderRuntimeStopControlReceipt,
  type ProviderServiceShape,
} from "../Services/ProviderService.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../Services/ProviderSessionDirectory.ts";
import { makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";

export {
  credentialsFingerprintForProvider,
  PROVIDER_RUNTIME_EVENT_BUFFER_CAPACITY,
  PROVIDER_RUNTIME_QUARANTINE_CAUSE_MAX_BYTES,
  type ProviderServiceLiveOptions,
  summarizeProviderRuntimeQuarantineCause,
};

function requireClaudeCompactionPreparationActive(
  text: string | undefined,
  options: ProviderTurnDispatchOptions | undefined,
  operation: string,
) {
  return Effect.gen(function* () {
    if (
      options?.claudeCompactionCancellation &&
      /^\/compact(?:\s|$)/.test(text?.trim() ?? "") &&
      (yield* Deferred.isDone(options.claudeCompactionCancellation))
    ) {
      return yield* toValidationError(
        operation,
        "Claude compaction preparation was cancelled. Try again.",
      );
    }
  });
}

const makeProviderService = (options?: ProviderServiceLiveOptions) =>
  Effect.gen(function* () {
    const canonicalEventLogger =
      options?.canonicalEventLogger ??
      (options?.canonicalEventLogPath !== undefined
        ? yield* makeEventNdjsonLogger(options.canonicalEventLogPath, {
            stream: "canonical",
          })
        : undefined);

    const registry = yield* ProviderAdapterRegistry;
    const directory = yield* ProviderSessionDirectory;
    const serverSettings = yield* ServerSettingsService;
    const secretStore = yield* ServerSecretStore;
    const credentialsFingerprintKey = yield* secretStore.getOrCreateRandom(
      PROVIDER_OPTIONS_FINGERPRINT_HMAC_SECRET,
      32,
    );
    const getAdapterForInstance = (
      instance: ResolvedProviderInstance,
      adapterOptions?: { readonly allowDisabled?: boolean },
    ) =>
      registry.getByInstance
        ? registry.getByInstance(instance.instanceId, adapterOptions)
        : registry.getByProvider(instance.driver);
    const getAdapterForBinding = (
      binding: ProviderRuntimeBinding,
      adapterOptions?: { readonly allowDisabled?: boolean },
    ) => {
      const provider = Schema.is(ProviderKind)(binding.provider) ? binding.provider : undefined;
      if (registry.getByInstance) {
        return registry.getByInstance(providerInstanceIdFromBinding(binding), adapterOptions).pipe(
          Effect.flatMap((adapter) =>
            provider && adapter.provider !== provider
              ? registry.getByProvider(provider)
              : Effect.succeed(adapter),
          ),
          Effect.catch(() =>
            provider
              ? registry.getByProvider(provider)
              : Effect.fail(new ProviderUnsupportedError({ provider: binding.provider })),
          ),
        );
      }
      return provider
        ? registry.getByProvider(provider)
        : Effect.fail(new ProviderUnsupportedError({ provider: binding.provider }));
    };
    const sessionWithPersistedProviderInstance = (
      session: ProviderSession,
    ): Effect.Effect<ProviderSession> =>
      Effect.gen(function* () {
        if (session.providerInstanceId !== undefined) return session;
        const binding = Option.getOrUndefined(
          yield* directory
            .getBinding(session.threadId)
            .pipe(Effect.orElseSucceed(() => Option.none<ProviderRuntimeBinding>())),
        );
        return {
          ...session,
          providerInstanceId:
            binding?.provider === session.provider
              ? providerInstanceIdFromBinding(binding)
              : session.provider,
        };
      });

    const textBatchFlushers = new Map<ProviderKind, (threadId?: ThreadId) => Effect.Effect<void>>();
    const flushRuntimeText = (threadId?: ThreadId) =>
      Effect.suspend(() =>
        Effect.forEach(Array.from(textBatchFlushers.values()), (flush) => flush(threadId), {
          discard: true,
        }),
      );
    const inheritedRuntimeGenerations = new Map<ThreadId, string>();
    const lifecycleCoordinator = makeProviderLifecycleCoordinator();
    const lifecycle: typeof lifecycleCoordinator = {
      ...lifecycleCoordinator,
      run: (threadId, operation, prepare, onLockTimeout) =>
        lifecycleCoordinator.run(
          threadId,
          operation,
          Effect.sync(() => inheritedRuntimeGenerations.delete(threadId)).pipe(
            Effect.andThen(prepare ?? Effect.void),
            Effect.andThen(flushRuntimeText(threadId)),
          ),
          onLockTimeout,
        ),
    };
    for (const binding of yield* directory.listBindings()) {
      if (binding.lifecycleGeneration !== undefined) {
        lifecycle.adoptCurrent(binding.threadId, binding.lifecycleGeneration);
        inheritedRuntimeGenerations.set(binding.threadId, binding.lifecycleGeneration);
      }
    }

    const runtimeEventBufferCapacity = Math.max(
      1,
      Math.floor(options?.runtimeEventBufferCapacity ?? PROVIDER_RUNTIME_EVENT_BUFFER_CAPACITY),
    );
    const runtimeEventPubSub = yield* PubSub.bounded<PublishedRuntimeEvent>(
      runtimeEventBufferCapacity,
    );
    const runtimeEventProducerScope = yield* Scope.make("sequential");
    const shutdownState: ProviderServiceShutdownState = {
      startedAt: undefined,
      retryDeadline: undefined,
    };

    let acceptingProviderWork = true;
    let activeProviderWork = 0;
    const activeProviderFibers = new Set<Fiber.Fiber<unknown, unknown>>();
    const providerWorkDrained = yield* Deferred.make<void>();
    const withProviderWork = <A, E, R>(
      operation: string,
      work: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | ProviderValidationError, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend<A, E | ProviderValidationError, R>(() => {
          if (!acceptingProviderWork)
            return Effect.fail(toValidationError(operation, "Provider runtime is closing"));
          activeProviderWork += 1;
          return Effect.gen(function* () {
            const fiber = yield* work.pipe(Effect.interruptible, Effect.forkChild);
            activeProviderFibers.add(fiber);
            if (!acceptingProviderWork) yield* Fiber.interrupt(fiber);
            return yield* restore(Fiber.join(fiber)).pipe(
              Effect.ensuring(Fiber.interrupt(fiber)),
              Effect.ensuring(Effect.sync(() => activeProviderFibers.delete(fiber))),
            );
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                activeProviderWork -= 1;
                if (!acceptingProviderWork && activeProviderWork === 0)
                  yield* Deferred.succeed(providerWorkDrained, undefined);
              }),
            ),
          );
        }),
      );

    // Serializes binding writes so a terminal event cannot land between sendTurn's settled check and its running upsert.
    const bindingWriteLock = makeKeyedLock<ThreadId>();
    const withBindingWriteLock = bindingWriteLock.withLock;

    const persistStopControlTarget = (
      binding: ProviderRuntimeBinding,
      receipt: ProviderRuntimeStopControlReceipt,
    ) =>
      withBindingWriteLock(
        binding.threadId,
        directory.upsert({
          threadId: binding.threadId,
          provider: binding.provider,
          providerInstanceId: binding.providerInstanceId,
          runtimePayload: { providerStopControlReceipt: receipt },
        }),
      ).pipe(
        Effect.mapError((cause) =>
          runtimeStopControlReceipt(binding.runtimePayload)?.controlRequestId ===
          receipt.controlRequestId
            ? cause
            : new ProviderValidationError({
                operation: "ProviderService.recordStopTarget",
                issue: "Stop was not sent because its target could not be saved. Try Stop again.",
                reason: "runtime-unavailable",
                cause,
              }),
        ),
      );

    const providers = yield* registry.listProviders();
    const adapters = yield* Effect.forEach(providers, (provider) =>
      registry.getByProvider(provider),
    );

    const idleAndFences = createProviderRuntimeIdleAndFences({
      directory,
      getAdapterForBinding,
      inheritedRuntimeGenerations,
      runtimeIdleStopMs: options?.runtimeIdleStopMs,
      maxIdleRuntimes: options?.maxIdleRuntimes,
      runtimeIdleStartupGraceMs: options?.runtimeIdleStartupGraceMs,
    });

    const eventPipeline = createProviderServiceEventPipeline({
      registry,
      directory,
      credentialsFingerprintKey,
      lifecycle,
      withBindingWriteLock,
      runtimeEventPubSub,
      runtimeEventBufferCapacity,
      runtimeEventProducerScope,
      providers,
      adapters,
      shutdownState,
      canonicalEventLogger,
      options,
      sessionWithPersistedProviderInstance,
      onTextBatchFlusher: (provider, flush) => {
        if (flush === undefined) textBatchFlushers.delete(provider);
        else textBatchFlushers.set(provider, flush);
      },
      clearRuntimeIdleTimer: idleAndFences.clearRuntimeIdleTimer,
      reconcileRuntimeIdleTimer: idleAndFences.reconcileRuntimeIdleTimer,
      runIdleSensitiveProviderWork: idleAndFences.runIdleSensitiveProviderWork,
    });

    const sessionLifecycle = createProviderServiceSessionLifecycle({
      registry,
      directory,
      serverSettings,
      adapters,
      credentialsFingerprintKey,
      options,
      lifecycle,
      withBindingWriteLock,
      runtimeEventProducerScope,
      inheritedRuntimeGenerations,
      shutdownState,
      withProviderWork,
      getAdapterForInstance,
      getAdapterForBinding,
      waitForLiveRuntimeTasksToSettle: idleAndFences.waitForLiveRuntimeTasksToSettle,
      waitForCurrentInterruptionFence: idleAndFences.waitForCurrentInterruptionFence,
      clearRuntimeIdleTimer: idleAndFences.clearRuntimeIdleTimer,
      waitForRuntimeIdleStop: idleAndFences.waitForRuntimeIdleStop,
      scheduleRuntimeIdleStop: idleAndFences.scheduleRuntimeIdleStop,
      releaseProviderInterruptionFence: idleAndFences.releaseProviderInterruptionFence,
      runIdleSensitiveProviderWork: idleAndFences.runIdleSensitiveProviderWork,
      upsertSessionBinding: eventPipeline.upsertSessionBinding,
    });

    const teardown = createProviderServiceTeardown({
      directory,
      adapters,
      options,
      lifecycle,
      withBindingWriteLock,
      withBindingWriteLockQueued: bindingWriteLock.withLockQueued,
      shutdownState,
      getAdapterForBinding,
      flushRuntimeText,
      persistStopControlTarget,
      stopAcceptingProviderWork: () => {
        acceptingProviderWork = false;
      },
      interruptActiveProviderFibers: () => {
        for (const fiber of activeProviderFibers) fiber.interruptUnsafe();
      },
      hasActiveProviderWork: () => activeProviderWork > 0,
      providerWorkDrained,
      resolveRoutableSession: sessionLifecycle.resolveRoutableSession,
      findRetainedAdapter: sessionLifecycle.findRetainedAdapter,
      waitForRuntimeIdleStop: idleAndFences.waitForRuntimeIdleStop,
      clearRuntimeIdleTimer: idleAndFences.clearRuntimeIdleTimer,
      clearLiveRuntimeTasks: idleAndFences.clearLiveRuntimeTasks,
      hasLiveRuntimeTasksForThread: idleAndFences.hasLiveRuntimeTasksForThread,
      retireRuntimeIdleGeneration: idleAndFences.retireRuntimeIdleGeneration,
      isRuntimeIdleGenerationCurrent: idleAndFences.isRuntimeIdleGenerationCurrent,
      acquireRuntimeIdleStopFence: idleAndFences.acquireRuntimeIdleStopFence,
      releaseProviderInterruptionFence: idleAndFences.releaseProviderInterruptionFence,
      runOnlyIfIdleSinceStop: idleAndFences.runOnlyIfIdleSinceStop,
      resetIdleAndTasksOnShutdown: idleAndFences.resetIdleAndTasksOnShutdown,
      forgetRuntimeCursorWrite: eventPipeline.forgetRuntimeCursorWrite,
      getRuntimeCursorWriteVersion: eventPipeline.getRuntimeCursorWriteVersion,
      getLatestRuntimeCursorWrite: eventPipeline.getLatestRuntimeCursorWrite,
      hasInFlightTurnDispatch: eventPipeline.hasInFlightTurnDispatch,
      markThreadStopped: eventPipeline.markThreadStopped,
      initShutdownSessionExits: eventPipeline.initShutdownSessionExits,
      releaseStalledRuntimeEventFanout: eventPipeline.releaseStalledRuntimeEventFanout,
      awaitShutdownSessionExits: eventPipeline.awaitShutdownSessionExits,
      closeRuntimeEventFanout: eventPipeline.closeRuntimeEventFanout,
    });

    idleAndFences.bindStopRuntimeSessionInternal(teardown.stopRuntimeSessionInternal);
    eventPipeline.setScheduleRetiredGatewaySessionRecovery(
      sessionLifecycle.scheduleRetiredGatewaySessionRecovery,
    );

    // Start the pumps only after proactive recovery is installed so a queued terminal event can schedule credential rotation.
    yield* eventPipeline.attachAdapterEventPumps();

    const getPersistedSessionProfile: ProviderServiceShape["getPersistedSessionProfile"] = (
      threadId,
    ) =>
      directory.getBinding(threadId).pipe(
        Effect.map((bindingOption) => {
          const binding = Option.getOrUndefined(bindingOption);
          if (!binding || !hasResumeCursor(binding.resumeCursor)) return undefined;
          const provider = Schema.is(ProviderKind)(binding.provider) ? binding.provider : undefined;
          if (!provider) return undefined;
          const modelSelection = readPersistedModelSelection(binding.runtimePayload);
          return {
            provider,
            ...(modelSelection ? { modelSelection } : {}),
            ...(binding.runtimeMode !== undefined ? { runtimeMode: binding.runtimeMode } : {}),
            enableComputerControl: readPersistedComputerControl(binding.runtimePayload),
          };
        }),
      );

    // Verify the copy under the old generation. Persist its new cursor before
    // dispatch so a restart can't replay the prompt on the original session.
    const usePreparedClaudeCompaction = (
      adapter: ProviderAdapterShape<ProviderAdapterError>,
      input: ProviderSendTurnInput,
      expected: string,
    ) =>
      Effect.gen(function* () {
        const claim = adapter.prepareClaudeCompactionSwap;
        const { threadId } = input;
        if (adapter.provider !== "claudeAgent" || !claim) return expected;
        const enabled = yield* serverSettings.getSettings.pipe(
          Effect.map((settings) => settings.backgroundCompactionEnabled),
          Effect.orElseSucceed(() => false),
        );
        if (!enabled) return expected;

        let start: Effect.Success<ReturnType<typeof claim>>;
        const prepare = Effect.gen(function* () {
          if (
            expected !== lifecycle.currentGeneration(threadId) ||
            shutdownState.startedAt !== undefined ||
            idleAndFences.hasProviderInterruptionFence(threadId)
          ) {
            return;
          }
          const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
          if (
            !binding ||
            binding.lifecycleGeneration !== expected ||
            binding.provider !== "claudeAgent" ||
            providerInstanceIdFromBinding(binding) !== input.modelSelection?.instanceId ||
            runtimeActiveTurnId(binding.runtimePayload) ||
            runtimePayloadRecord(binding.runtimePayload)[PRIOR_TRANSCRIPT_BOOTSTRAP_PENDING] ===
              true
          ) {
            return;
          }
          start = yield* claim(input, expected);
        });
        return yield* lifecycle
          .run(
            threadId,
            (lease) =>
              Effect.gen(function* () {
                if (!start) return expected;
                const session = yield* start(lease.generation);
                yield* withBindingWriteLock(
                  threadId,
                  directory.upsert({
                    threadId,
                    provider: session.provider,
                    ...(session.providerInstanceId
                      ? { providerInstanceId: session.providerInstanceId }
                      : {}),
                    lifecycleGeneration: lease.generation,
                    resumeCursor: session.resumeCursor,
                  }),
                ).pipe(Effect.onError(() => adapter.stopSession(threadId).pipe(Effect.ignore)));
                lease.commit();
                return lease.generation;
              }),
            prepare,
          )
          .pipe(
            Effect.onInterrupt(() =>
              start ? adapter.stopSession(threadId).pipe(Effect.ignore) : Effect.void,
            ),
          );
      });

    const sendTurn: ProviderServiceShape["sendTurn"] = (rawInput, dispatchOptions) =>
      Effect.gen(function* () {
        const parsed = yield* decodeInputOrValidationError({
          operation: "ProviderService.sendTurn",
          schema: ProviderSendTurnInput,
          payload: rawInput,
        });

        const input = {
          ...parsed,
          attachments: carryProviderAttachmentPaths(rawInput, parsed.attachments ?? []),
        };
        if (!input.input && input.attachments.length === 0) {
          return yield* toValidationError(
            "ProviderService.sendTurn",
            "Either input text or at least one attachment is required",
          );
        }
        return yield* eventPipeline.runTurnDispatch(input.threadId, (generation) =>
          Effect.gen(function* () {
            yield* requireClaudeCompactionPreparationActive(
              input.input,
              dispatchOptions,
              "ProviderService.sendTurn",
            );
            const routed = yield* sessionLifecycle.resolveRoutableSession({
              threadId: input.threadId,
              operation: "ProviderService.sendTurn",
              allowRecovery: true,
              ...(dispatchOptions?.interactiveChat
                ? { interactiveChat: dispatchOptions.interactiveChat }
                : {}),
            });
            const routeValidationError = validateModelSelectionMatchesRoute({
              operation: "ProviderService.sendTurn",
              modelSelection: input.modelSelection,
              provider: routed.adapter.provider,
              providerInstanceId: routed.providerInstanceId,
            });
            if (routeValidationError) {
              return yield* routeValidationError;
            }
            const routedModelSelection = modelSelectionForRoute(
              input.modelSelection,
              routed.adapter.provider,
              routed.providerInstanceId,
            );
            const routedInput = {
              ...input,
              ...(routedModelSelection !== undefined
                ? { modelSelection: routedModelSelection }
                : {}),
            };
            const lifecycleGeneration =
              dispatchOptions?.usePreparedClaudeCompaction && routed.lifecycleGeneration
                ? yield* usePreparedClaudeCompaction(
                    routed.adapter,
                    routedInput,
                    routed.lifecycleGeneration,
                  )
                : routed.lifecycleGeneration;
            const turn = yield* dispatchOptions
              ? routed.adapter.sendTurn(routedInput, dispatchOptions)
              : routed.adapter.sendTurn(routedInput);
            const persistenceInput: StartedTurnPersistenceInput = {
              threadId: input.threadId,
              provider: routed.adapter.provider,
              providerInstanceId: routed.providerInstanceId,
              turnId: String(turn.turnId),
              generation,
              ...(lifecycleGeneration !== undefined ? { lifecycleGeneration } : {}),
              ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
              ...(routedModelSelection !== undefined &&
              !isNativeClaudeCompaction(routed.adapter.provider, input.input)
                ? { modelSelection: routedModelSelection }
                : {}),
              lastRuntimeEvent: "provider.sendTurn",
            };
            eventPipeline.rememberSuccessfulTurnDispatch(persistenceInput);
            // A turn can settle before this write lands; re-marking it running would strand a stale active turn, so check under the binding lock.
            yield* eventPipeline.persistStartedTurn(persistenceInput);
            return turn;
          }),
        );
      });

    const steerTurn: ProviderServiceShape["steerTurn"] = (rawInput, dispatchOptions) =>
      Effect.gen(function* () {
        const parsed = yield* decodeInputOrValidationError({
          operation: "ProviderService.steerTurn",
          schema: ProviderSteerTurnInput,
          payload: rawInput,
        });

        const input = {
          ...parsed,
          attachments: carryProviderAttachmentPaths(rawInput, parsed.attachments ?? []),
        };
        if (!input.input && input.attachments.length === 0) {
          return yield* toValidationError(
            "ProviderService.steerTurn",
            "Either input text or at least one attachment is required",
          );
        }
        return yield* eventPipeline.runTurnDispatch(input.threadId, (generation) =>
          Effect.gen(function* () {
            yield* requireClaudeCompactionPreparationActive(
              input.input,
              dispatchOptions,
              "ProviderService.steerTurn",
            );
            const routed = yield* sessionLifecycle.resolveRoutableSession({
              threadId: input.threadId,
              operation: "ProviderService.steerTurn",
              allowRecovery: dispatchOptions?.expectedTurnId === undefined,
              ...(dispatchOptions?.interactiveChat
                ? { interactiveChat: dispatchOptions.interactiveChat }
                : {}),
            });
            if (
              !routed.adapter.steerTurn ||
              routed.adapter.capabilities.supportsTurnSteering !== true
            ) {
              return yield* toValidationError(
                "ProviderService.steerTurn",
                `Provider '${routed.adapter.provider}' does not support steering an active turn.`,
              );
            }
            const routeValidationError = validateModelSelectionMatchesRoute({
              operation: "ProviderService.steerTurn",
              modelSelection: input.modelSelection,
              provider: routed.adapter.provider,
              providerInstanceId: routed.providerInstanceId,
            });
            if (routeValidationError) {
              return yield* routeValidationError;
            }
            const routedModelSelection = modelSelectionForRoute(
              input.modelSelection,
              routed.adapter.provider,
              routed.providerInstanceId,
            );
            const routedInput = {
              ...input,
              ...(routedModelSelection !== undefined
                ? { modelSelection: routedModelSelection }
                : {}),
            };
            const turn = yield* dispatchOptions
              ? routed.adapter.steerTurn(routedInput, dispatchOptions)
              : routed.adapter.steerTurn(routedInput);
            const persistenceInput: StartedTurnPersistenceInput = {
              threadId: input.threadId,
              provider: routed.adapter.provider,
              providerInstanceId: routed.providerInstanceId,
              turnId: String(turn.turnId),
              generation,
              ...(routed.lifecycleGeneration !== undefined
                ? { lifecycleGeneration: routed.lifecycleGeneration }
                : {}),
              ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
              ...(routedModelSelection !== undefined &&
              !isNativeClaudeCompaction(routed.adapter.provider, input.input)
                ? { modelSelection: routedModelSelection }
                : {}),
              lastRuntimeEvent: "provider.steerTurn",
            };
            eventPipeline.rememberSuccessfulTurnDispatch(persistenceInput);
            yield* eventPipeline.persistStartedTurn(persistenceInput);
            return turn;
          }),
        );
      });

    const startReview: ProviderServiceShape["startReview"] = (rawInput) =>
      Effect.gen(function* () {
        const input = yield* decodeInputOrValidationError({
          operation: "ProviderService.startReview",
          schema: ProviderStartReviewInput,
          payload: rawInput,
        });

        return yield* eventPipeline.runTurnDispatch(input.threadId, (generation) =>
          Effect.gen(function* () {
            const routed = yield* sessionLifecycle.resolveRoutableSession({
              threadId: input.threadId,
              operation: "ProviderService.startReview",
              allowRecovery: true,
            });
            if (!routed.adapter.startReview) {
              return yield* toValidationError(
                "ProviderService.startReview",
                `Provider '${routed.adapter.provider}' does not support native review.`,
              );
            }

            const turn = yield* routed.adapter.startReview(input);
            const persistenceInput: StartedTurnPersistenceInput = {
              threadId: input.threadId,
              provider: routed.adapter.provider,
              providerInstanceId: routed.providerInstanceId,
              turnId: String(turn.turnId),
              generation,
              ...(routed.lifecycleGeneration !== undefined
                ? { lifecycleGeneration: routed.lifecycleGeneration }
                : {}),
              ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
              lastRuntimeEvent: "provider.startReview",
            };
            eventPipeline.rememberSuccessfulTurnDispatch(persistenceInput);
            yield* eventPipeline.persistStartedTurn(persistenceInput);
            return turn;
          }),
        );
      });

    const interruptTurn: ProviderServiceShape["interruptTurn"] = (rawInput) =>
      Effect.gen(function* () {
        const input = yield* decodeInputOrValidationError({
          operation: "ProviderService.interruptTurn",
          schema: ProviderInterruptTurnInput,
          payload: rawInput,
        });
        let rotationStarted = false;
        const runInterrupt: typeof lifecycle.runCurrentUrgent =
          input.providerThreadId === undefined ||
          rawInput.expectedLifecycleGeneration !== undefined ||
          rawInput.controlRequestId !== undefined
            ? lifecycle.runCurrentUrgent
            : lifecycle.runCurrent;
        const interruptActiveTurn = runInterrupt(
          input.threadId,
          (currentGeneration) =>
            Effect.gen(function* () {
              const stopBinding = Option.getOrUndefined(
                yield* directory.getBinding(input.threadId),
              );
              if (
                !stopBinding &&
                rawInput.expectedLifecycleGeneration !== undefined &&
                rawInput.expectedLifecycleGeneration !== (currentGeneration ?? null)
              ) {
                return yield* new ProviderValidationError({
                  operation: "ProviderService.interruptTurn",
                  issue: "The provider runtime changed after Stop was requested.",
                  reason: "stale-interaction",
                });
              }
              let controlReceipt = stopBinding
                ? yield* stopControlForBinding({
                    binding: stopBinding,
                    generation: currentGeneration ?? null,
                    expectedLifecycleGeneration: rawInput.expectedLifecycleGeneration,
                    controlRequestId: rawInput.controlRequestId,
                    providerThreadId: input.providerThreadId,
                    turnId:
                      input.providerThreadId !== undefined
                        ? input.turnId
                        : runtimeActiveTurnId(stopBinding.runtimePayload),
                    operation: "ProviderService.interruptTurn",
                  })
                : undefined;
              if (controlReceipt?.retiredLifecycleGeneration !== undefined) return;
              const routed = yield* sessionLifecycle.resolveRoutableSession({
                threadId: input.threadId,
                operation: "ProviderService.interruptTurn",
                allowRecovery: false,
              });
              if (!routed.isActive) {
                return yield* toValidationError(
                  "ProviderService.interruptTurn",
                  `Cannot interrupt thread '${input.threadId}' because its provider runtime is not active.`,
                );
              }

              const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
              if (!binding) {
                return yield* toValidationError(
                  "ProviderService.interruptTurn",
                  `Cannot interrupt thread '${input.threadId}' without a persisted provider binding.`,
                );
              }
              const bindingGeneration = binding.lifecycleGeneration ?? currentGeneration;
              if (
                currentGeneration !== undefined &&
                bindingGeneration !== undefined &&
                bindingGeneration !== currentGeneration
              ) {
                return yield* toValidationError(
                  "ProviderService.interruptTurn",
                  `Cannot interrupt stale provider generation '${bindingGeneration}' for thread '${input.threadId}'.`,
                );
              }

              const boundActiveTurnId = runtimeActiveTurnId(binding.runtimePayload);
              if (
                rawInput.exactTurnId === true &&
                input.providerThreadId === undefined &&
                (input.turnId === undefined || input.turnId !== boundActiveTurnId)
              ) {
                return yield* new ProviderValidationError({
                  operation: "ProviderService.interruptTurn",
                  issue: "The provider turn changed after the exact Stop was requested.",
                  reason: "stale-interaction",
                });
              }

              controlReceipt = yield* stopControlForBinding({
                binding,
                generation: currentGeneration ?? null,
                expectedLifecycleGeneration: rawInput.expectedLifecycleGeneration,
                controlRequestId: rawInput.controlRequestId,
                providerThreadId: input.providerThreadId,
                turnId:
                  input.providerThreadId !== undefined
                    ? input.turnId
                    : runtimeActiveTurnId(binding.runtimePayload),
                operation: "ProviderService.interruptTurn",
              });
              inheritedRuntimeGenerations.delete(input.threadId);
              const providerTurnId =
                input.providerThreadId !== undefined ? input.turnId : boundActiveTurnId;
              if (controlReceipt !== undefined) {
                yield* persistStopControlTarget(binding, controlReceipt);
              }
              if (providerTurnId === undefined) {
                return yield* new ProviderValidationError({
                  operation: "ProviderService.interruptTurn",
                  issue: `Cannot interrupt thread '${input.threadId}' because no exact active provider turn is bound.`,
                  reason: "active-turn-unavailable",
                });
              }
              if (
                input.providerThreadId === undefined &&
                input.turnId !== undefined &&
                input.turnId !== providerTurnId
              ) {
                yield* Effect.logWarning(
                  "provider interrupt received stale projection turn; using authoritative active turn",
                  {
                    threadId: input.threadId,
                    requestedTurnId: input.turnId,
                    activeTurnId: providerTurnId,
                    provider: routed.adapter.provider,
                  },
                );
              }

              const targetedInterruptKey =
                input.providerThreadId === undefined
                  ? undefined
                  : targetedChildInterruptKey(
                      input.threadId,
                      TurnId.makeUnsafe(providerTurnId),
                      input.providerThreadId,
                    );
              if (targetedInterruptKey !== undefined) {
                const previousTargetedInterrupt =
                  idleAndFences.getTargetedChildInterrupt(targetedInterruptKey);
                if (
                  previousTargetedInterrupt?.state === "confirmed" ||
                  (previousTargetedInterrupt?.state === "uncertain" &&
                    previousTargetedInterrupt.lifecycleGeneration !== bindingGeneration)
                ) {
                  return;
                }
              }

              if (input.providerThreadId !== undefined && routed.adapter.provider !== "devin") {
                yield* withBindingWriteLock(
                  input.threadId,
                  directory.upsert({
                    threadId: input.threadId,
                    provider: binding.provider,
                    providerInstanceId: binding.providerInstanceId,
                    runtimePayload: {
                      [AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED]: true,
                      lastRuntimeEvent: "provider.subagentInterruptedCredentialRotationRequired",
                      lastRuntimeEventAt: new Date().toISOString(),
                    },
                  }),
                );
                if (targetedInterruptKey !== undefined) {
                  idleAndFences.rememberTargetedChildInterrupt(targetedInterruptKey, {
                    lifecycleGeneration: bindingGeneration,
                    state: "uncertain",
                  });
                }
              }

              rotationStarted = input.providerThreadId === undefined;
              yield* routed.adapter.interruptTurn(
                input.threadId,
                TurnId.makeUnsafe(providerTurnId),
                input.providerThreadId,
              );
              yield* flushRuntimeText(input.threadId);
              if (targetedInterruptKey !== undefined) {
                idleAndFences.rememberTargetedChildInterrupt(targetedInterruptKey, {
                  lifecycleGeneration: bindingGeneration,
                  state: "confirmed",
                });
              }
            }),
          rawInput.exactTurnId === true ||
            rawInput.expectedLifecycleGeneration !== undefined ||
            rawInput.controlRequestId !== undefined
            ? Effect.fail(
                new ProviderValidationError({
                  operation: "ProviderService.interruptTurn",
                  issue:
                    "The provider lifecycle is busy; Stop could not acquire its observed runtime.",
                  reason: rawInput.exactTurnId === true ? "lifecycle-busy" : "stale-interaction",
                }),
              )
            : undefined,
        );
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const fence = yield* idleAndFences.acquireProviderInterruptionFence(input.threadId);
            const rotationExit = yield* Effect.exit(
              input.providerThreadId === undefined
                ? interruptActiveTurn.pipe(
                    Effect.andThen(
                      teardown.stopRuntimeSessionInternal(
                        {
                          threadId: input.threadId,
                          ...(rawInput.expectedLifecycleGeneration !== undefined
                            ? { expectedLifecycleGeneration: rawInput.expectedLifecycleGeneration }
                            : {}),
                          ...(rawInput.controlRequestId !== undefined
                            ? { controlRequestId: rawInput.controlRequestId }
                            : {}),
                        },
                        undefined,
                        { requireAgentGatewayCredentialRotation: true },
                      ),
                    ),
                  )
                : interruptActiveTurn,
            );
            if (Exit.isFailure(rotationExit)) {
              if (rotationStarted) {
                fence.failure = Cause.pretty(rotationExit.cause);
              } else {
                idleAndFences.releaseProviderInterruptionFence(input.threadId, fence);
              }
              fence.resolve();
              return yield* Effect.failCause(rotationExit.cause);
            }
            idleAndFences.releaseProviderInterruptionFence(input.threadId, fence);
            fence.resolve();
          }),
        );
      });

    const stopTask: ProviderServiceShape["stopTask"] = (rawInput) =>
      decodeInputOrValidationError({
        operation: "ProviderService.stopTask",
        schema: ProviderStopTaskInput,
        payload: rawInput,
      }).pipe(
        Effect.flatMap((input) =>
          lifecycle.runCurrent(input.threadId, () =>
            Effect.gen(function* () {
              const routed = yield* sessionLifecycle.resolveRoutableSession({
                threadId: input.threadId,
                operation: "ProviderService.stopTask",
                allowRecovery: false,
              });
              if (!routed.isActive) {
                return yield* toValidationError(
                  "ProviderService.stopTask",
                  `Cannot stop provider task '${input.taskId}' because the provider runtime is not active.`,
                );
              }
              if (!routed.adapter.stopTask) {
                return yield* toValidationError(
                  "ProviderService.stopTask",
                  `Provider '${routed.adapter.provider}' does not support stopping a provider task.`,
                );
              }
              inheritedRuntimeGenerations.delete(input.threadId);
              yield* routed.adapter.stopTask(input.threadId, input.taskId);
            }),
          ),
        ),
      );

    const backgroundTask: ProviderServiceShape["backgroundTask"] = (rawInput) =>
      decodeInputOrValidationError({
        operation: "ProviderService.backgroundTask",
        schema: ProviderBackgroundTaskInput,
        payload: rawInput,
      }).pipe(
        Effect.flatMap((input) =>
          lifecycle.runCurrent(input.threadId, () =>
            Effect.gen(function* () {
              const routed = yield* sessionLifecycle.resolveRoutableSession({
                threadId: input.threadId,
                operation: "ProviderService.backgroundTask",
                allowRecovery: false,
              });
              if (!routed.isActive) {
                return yield* toValidationError(
                  "ProviderService.backgroundTask",
                  `Cannot background provider task '${input.toolUseId}' because the provider runtime is not active.`,
                );
              }
              if (!routed.adapter.backgroundTask) {
                return yield* toValidationError(
                  "ProviderService.backgroundTask",
                  `Provider '${routed.adapter.provider}' does not support backgrounding a provider task.`,
                );
              }
              inheritedRuntimeGenerations.delete(input.threadId);
              yield* routed.adapter.backgroundTask(input.threadId, input.toolUseId);
            }),
          ),
        ),
      );

    const steerSubagent: ProviderServiceShape["steerSubagent"] = (rawInput) =>
      decodeInputOrValidationError({
        operation: "ProviderService.steerSubagent",
        schema: ProviderSteerSubagentInput,
        payload: rawInput,
      }).pipe(
        Effect.flatMap((input) =>
          lifecycle.runCurrent(input.threadId, () =>
            Effect.gen(function* () {
              const routed = yield* sessionLifecycle.resolveRoutableSession({
                threadId: input.threadId,
                operation: "ProviderService.steerSubagent",
                allowRecovery: false,
              });
              if (!routed.isActive) {
                return yield* toValidationError(
                  "ProviderService.steerSubagent",
                  `Cannot message subagent '${input.providerThreadId}' because the provider runtime is not active.`,
                );
              }
              if (!routed.adapter.steerSubagent) {
                return yield* toValidationError(
                  "ProviderService.steerSubagent",
                  `Provider '${routed.adapter.provider}' does not support messaging a running subagent.`,
                );
              }
              const attachments = carryProviderAttachmentPaths(rawInput, input.attachments ?? []);
              inheritedRuntimeGenerations.delete(input.threadId);
              yield* routed.adapter.steerSubagent(input.threadId, input.providerThreadId, {
                input: input.input ?? "",
                ...(attachments.length > 0 ? { attachments } : {}),
                ...(input.skills !== undefined ? { skills: input.skills } : {}),
                ...(input.mentions !== undefined ? { mentions: input.mentions } : {}),
              });
            }),
          ),
        ),
      );

    const respondToInteraction = (response: InteractionResponse) => {
      const { input } = response;
      if (response.kind === "approval" && input.requestId.startsWith("computer:")) {
        return Effect.gen(function* () {
          if (
            !computerApprovalGate.respond(input.threadId, input.requestId, response.input.decision)
          ) {
            return yield* toValidationError(
              "ProviderService.respondToRequest",
              "This computer approval expired or belongs to another conversation.",
            );
          }
        });
      }
      const operation =
        response.kind === "approval"
          ? "ProviderService.respondToRequest"
          : "ProviderService.respondToUserInput";
      return lifecycle.runCurrent(input.threadId, (currentGeneration) =>
        Effect.gen(function* () {
          const routed = yield* sessionLifecycle.resolveRoutableSession({
            threadId: input.threadId,
            operation,
            allowRecovery: false,
          });
          if (!routed.isActive) {
            return yield* new ProviderValidationError({
              operation,
              issue: `Cannot respond to request '${input.requestId}' because the provider runtime is not active.`,
              reason: "runtime-unavailable",
            });
          }
          const routedGeneration = routed.lifecycleGeneration ?? currentGeneration;
          if (
            routedGeneration !== undefined &&
            routedGeneration !== "legacy" &&
            input.lifecycleGeneration === undefined
          ) {
            return yield* toValidationError(
              operation,
              `Cannot respond to request '${input.requestId}' without its provider lifecycle generation.`,
            );
          }
          if (
            input.lifecycleGeneration !== undefined &&
            input.lifecycleGeneration !== routedGeneration
          ) {
            return yield* new ProviderValidationError({
              operation,
              issue: `Cannot respond to stale request '${input.requestId}' from provider generation '${input.lifecycleGeneration}'.`,
              reason: "stale-interaction",
            });
          }
          inheritedRuntimeGenerations.delete(input.threadId);
          if (response.kind === "approval") {
            yield* routed.adapter.respondToRequest(
              input.threadId,
              input.requestId,
              response.input.decision,
            );
            return;
          }
          yield* routed.adapter.respondToUserInput(
            input.threadId,
            input.requestId,
            response.input.answers,
          );
        }),
      );
    };

    const respondToRequest: ProviderServiceShape["respondToRequest"] = (rawInput) =>
      decodeInputOrValidationError({
        operation: "ProviderService.respondToRequest",
        schema: ProviderRespondToRequestInput,
        payload: rawInput,
      }).pipe(Effect.flatMap((input) => respondToInteraction({ kind: "approval", input })));

    const respondToUserInput: ProviderServiceShape["respondToUserInput"] = (rawInput) =>
      decodeInputOrValidationError({
        operation: "ProviderService.respondToUserInput",
        schema: ProviderRespondToUserInputInput,
        payload: rawInput,
      }).pipe(Effect.flatMap((input) => respondToInteraction({ kind: "userInput", input })));

    const readRuntimeSessionStopTarget = (
      input: { readonly threadId: ThreadId },
      generation: string | undefined,
    ) =>
      Effect.gen(function* () {
        const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
        const adapter = binding ? yield* getAdapterForBinding(binding) : null;
        const activeSession =
          adapter && (yield* adapter.hasSession(input.threadId))
            ? (yield* adapter.listSessions()).find((session) => session.threadId === input.threadId)
            : undefined;
        const target: ProviderRuntimeSessionStopTarget = {
          session: activeSession
            ? yield* sessionWithPersistedProviderInstance(activeSession)
            : null,
          lifecycleGeneration: generation ?? null,
          ...(generation !== undefined &&
          inheritedRuntimeGenerations.get(input.threadId) === generation
            ? { inheritedLifecycleGeneration: generation }
            : {}),
          ...(binding && runtimeStopControlReceipt(binding.runtimePayload)
            ? { stopControlReceipt: runtimeStopControlReceipt(binding.runtimePayload)! }
            : {}),
        };
        return target;
      });

    const getRuntimeSessionStopTarget: NonNullable<
      ProviderServiceShape["getRuntimeSessionStopTarget"]
    > = (input) =>
      lifecycle.runCurrent(input.threadId, (generation) =>
        readRuntimeSessionStopTarget(input, generation),
      );

    const withRuntimeSessionStopTarget: NonNullable<
      ProviderServiceShape["withRuntimeSessionStopTarget"]
    > = <A, E, R>(
      input: { readonly threadId: ThreadId },
      use: (target: ProviderRuntimeSessionStopTarget) => Effect.Effect<A, E, R>,
    ) =>
      lifecycle.runCurrentUrgent<A, E | ProviderServiceError, R>(
        input.threadId,
        (generation) => readRuntimeSessionStopTarget(input, generation).pipe(Effect.flatMap(use)),
        Effect.fail(
          toValidationError(
            "ProviderService.withRuntimeSessionStopTarget",
            "Runtime ownership is busy; delivery reconciliation was not attempted.",
          ),
        ),
      );

    const hasLiveRuntimeTasks: NonNullable<ProviderServiceShape["hasLiveRuntimeTasks"]> = (input) =>
      Effect.sync(() => idleAndFences.hasLiveRuntimeTasksForThread(input.threadId));

    const getSessionAdditionalDirectories: NonNullable<
      ProviderServiceShape["getSessionAdditionalDirectories"]
    > = (threadId) =>
      directory.getBinding(threadId).pipe(
        Effect.map((bindingOption) => {
          const binding = Option.getOrUndefined(bindingOption);
          return binding ? readPersistedAdditionalDirectories(binding.runtimePayload) : undefined;
        }),
      );

    const listSessions: ProviderServiceShape["listSessions"] = () =>
      Effect.gen(function* () {
        const activeSessions = (yield* Effect.forEach(adapters, (adapter) =>
          adapter
            .listSessions()
            .pipe(
              Effect.flatMap((sessions) =>
                adapter.hasRetainedSession
                  ? Effect.filter(sessions, (session) => adapter.hasSession(session.threadId))
                  : Effect.succeed(sessions),
              ),
            ),
        )).flatMap((sessions) => sessions);
        const persistedBindings = yield* directory
          .listBindings()
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProviderRuntimeBinding>));
        const bindingsByThreadId = new Map(
          persistedBindings.map((binding) => [binding.threadId, binding] as const),
        );

        return activeSessions.map((session) => {
          const binding = bindingsByThreadId.get(session.threadId);
          if (!binding || binding.provider !== session.provider) {
            return session;
          }
          const bindingProviderInstanceId =
            binding.providerInstanceId ?? readPersistedProviderInstanceId(binding.runtimePayload);
          if (
            session.providerInstanceId !== undefined &&
            bindingProviderInstanceId !== undefined &&
            session.providerInstanceId !== bindingProviderInstanceId
          ) {
            return session;
          }

          const overrides: {
            resumeCursor?: ProviderSession["resumeCursor"];
            runtimeMode?: ProviderSession["runtimeMode"];
            providerInstanceId?: ProviderSession["providerInstanceId"];
          } = {};
          if (session.resumeCursor === undefined && binding.resumeCursor !== undefined) {
            overrides.resumeCursor = binding.resumeCursor;
          }
          if (binding.runtimeMode !== undefined) {
            overrides.runtimeMode = binding.runtimeMode;
          }
          if (bindingProviderInstanceId !== undefined) {
            overrides.providerInstanceId = bindingProviderInstanceId;
          }
          return Object.assign({}, session, overrides);
        });
      });

    const listRetainedSessions: NonNullable<ProviderServiceShape["listRetainedSessions"]> = () =>
      Effect.forEach(adapters, (adapter) =>
        adapter.hasRetainedSession
          ? Effect.flatMap(adapter.listSessions(), (sessions) =>
              Effect.filter(sessions, (session) =>
                adapter.hasSession(session.threadId).pipe(Effect.map((live) => !live)),
              ),
            )
          : Effect.succeed<ReadonlyArray<ProviderSession>>([]),
      ).pipe(Effect.map((sessions) => sessions.flatMap((entries) => entries)));

    const startClaudeCompaction: NonNullable<ProviderServiceShape["startClaudeCompaction"]> = (
      input,
    ) =>
      eventPipeline.runTurnDispatch(input.threadId, (generation) =>
        Effect.gen(function* () {
          if (input.cancellation && (yield* Deferred.isDone(input.cancellation))) {
            return yield* toValidationError(
              "ProviderService.startClaudeCompaction",
              "Claude compaction preparation was cancelled. Try again.",
            );
          }
          const routed = yield* sessionLifecycle.resolveRoutableSession({
            threadId: input.threadId,
            operation: "ProviderService.startClaudeCompaction",
            allowRecovery: true,
          });
          if (!routed.adapter.startClaudeCompaction) {
            return yield* toValidationError(
              "ProviderService.startClaudeCompaction",
              "Native Claude compaction is unavailable.",
            );
          }
          const turn = yield* routed.adapter.startClaudeCompaction(input);
          const persistenceInput: StartedTurnPersistenceInput = {
            threadId: input.threadId,
            provider: routed.adapter.provider,
            turnId: String(turn.turnId),
            generation,
            ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
            lastRuntimeEvent: "provider.startClaudeCompaction",
          };
          eventPipeline.rememberSuccessfulTurnDispatch(persistenceInput);
          yield* eventPipeline.persistStartedTurn(persistenceInput);
          return turn;
        }),
      );

    const cancelClaudeCompactionDiscovery: NonNullable<
      ProviderServiceShape["cancelClaudeCompactionDiscovery"]
    > = (threadId) =>
      registry
        .getByProvider("claudeAgent")
        .pipe(
          Effect.flatMap(
            (adapter) => adapter.cancelClaudeCompactionDiscovery?.(threadId) ?? Effect.void,
          ),
        );

    const getClaudeCacheObservation: NonNullable<
      ProviderServiceShape["getClaudeCacheObservation"]
    > = (threadId) =>
      Effect.gen(function* () {
        const routed = yield* sessionLifecycle.resolveRoutableSession({
          threadId,
          operation: "ProviderService.getClaudeCacheObservation",
          allowRecovery: false,
        });
        if (!routed.adapter.getClaudeCacheObservation) return undefined;
        if (routed.isActive) inheritedRuntimeGenerations.delete(threadId);
        return yield* routed.adapter.getClaudeCacheObservation(threadId);
      });

    const getCapabilities: ProviderServiceShape["getCapabilities"] = (provider) =>
      registry.getByProvider(provider).pipe(Effect.map((adapter) => adapter.capabilities));

    const rollbackConversation: ProviderServiceShape["rollbackConversation"] = (rawInput) =>
      Effect.gen(function* () {
        const input = yield* decodeInputOrValidationError({
          operation: "ProviderService.rollbackConversation",
          schema: ProviderRollbackConversationInput,
          payload: rawInput,
        });
        if (input.numTurns === 0) {
          return;
        }
        yield* idleAndFences.runIdleSensitiveProviderWork(
          input.threadId,
          Effect.gen(function* () {
            const routed = yield* sessionLifecycle.resolveRoutableSession({
              threadId: input.threadId,
              operation: "ProviderService.rollbackConversation",
              allowRecovery: false,
            });
            if (routed.adapter.capabilities.conversationRollback === "restart-session") {
              yield* teardown.clearSessionResumeCursor({
                threadId: input.threadId,
                priorTranscriptBootstrapPending: true,
              });
            } else {
              const active = routed.isActive
                ? routed
                : yield* sessionLifecycle.resolveRoutableSession({
                    threadId: input.threadId,
                    operation: "ProviderService.rollbackConversation",
                    allowRecovery: true,
                  });
              yield* active.adapter.rollbackThread(input.threadId, input.numTurns);
            }
          }),
          { scheduleIdleStopOnSuccess: true },
        );
      });

    const compactThread: ProviderServiceShape["compactThread"] = (rawInput) =>
      Effect.gen(function* () {
        const input = yield* decodeInputOrValidationError({
          operation: "ProviderService.compactThread",
          schema: ProviderCompactThreadInput,
          payload: rawInput,
        });
        yield* idleAndFences.runIdleSensitiveProviderWork(
          input.threadId,
          Effect.gen(function* () {
            const routed = yield* sessionLifecycle.resolveRoutableSession({
              threadId: input.threadId,
              operation: "ProviderService.compactThread",
              allowRecovery: true,
            });
            if (!routed.adapter.compactThread) {
              return yield* toValidationError(
                "ProviderService.compactThread",
                `Context compaction is unavailable for provider '${routed.adapter.provider}'.`,
              );
            }
            yield* routed.adapter.compactThread(input.threadId);
            const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
            if (binding) {
              yield* directory.upsert({
                threadId: input.threadId,
                provider: binding.provider,
                providerInstanceId: binding.providerInstanceId,
                ...(binding.adapterKey !== undefined ? { adapterKey: binding.adapterKey } : {}),
                ...(binding.runtimeMode !== undefined ? { runtimeMode: binding.runtimeMode } : {}),
                status: "stopped",
                resumeCursor: binding.resumeCursor,
                runtimePayload: {
                  ...runtimePayloadRecord(binding.runtimePayload),
                  activeTurnId: null,
                  lastRuntimeEvent: "provider.compactThread",
                  lastRuntimeEventAt: new Date().toISOString(),
                },
              });
            }
          }),
          { scheduleIdleStopOnSuccess: true },
        );
      });

    const closeRuntimeEvents = yield* Effect.cached(teardown.closeRuntimeEventsWork);

    yield* Effect.addFinalizer(() => closeRuntimeEvents);

    return {
      startSession: (...args) =>
        withProviderWork("ProviderService.startSession", sessionLifecycle.startSession(...args)),
      startSessionWithOutcome: (...args) =>
        withProviderWork(
          "ProviderService.startSessionWithOutcome",
          sessionLifecycle.startSessionWithOutcome(...args),
        ),
      getPersistedSessionProfile,
      completePriorTranscriptBootstrap: sessionLifecycle.completePriorTranscriptBootstrap,
      forkThread: (...args) =>
        withProviderWork("ProviderService.forkThread", sessionLifecycle.forkThread(...args)),
      importExternalThread: (...args) =>
        withProviderWork(
          "ProviderService.importExternalThread",
          sessionLifecycle.importExternalThread(...args),
        ),
      sendTurn: (...args) => withProviderWork("ProviderService.sendTurn", sendTurn(...args)),
      steerTurn: (...args) => withProviderWork("ProviderService.steerTurn", steerTurn(...args)),
      startReview: (...args) =>
        withProviderWork("ProviderService.startReview", startReview(...args)),
      interruptTurn,
      stopTask,
      backgroundTask,
      steerSubagent: (...args) =>
        withProviderWork("ProviderService.steerSubagent", steerSubagent(...args)),
      respondToRequest,
      respondToUserInput,
      stopSession: teardown.stopSession,
      stopRuntimeSession: teardown.stopRuntimeSession,
      getRuntimeSessionStopTarget,
      withRuntimeSessionStopTarget,
      hasLiveRuntimeTasks,
      getSessionAdditionalDirectories,
      clearSessionResumeCursor: teardown.clearSessionResumeCursor,
      listSessions,
      listRetainedSessions,
      getCapabilities,
      getClaudeCacheObservation,
      startClaudeCompaction: (...args) =>
        withProviderWork("ProviderService.startClaudeCompaction", startClaudeCompaction(...args)),
      cancelClaudeCompactionDiscovery,
      rollbackConversation: (...args) =>
        withProviderWork("ProviderService.rollbackConversation", rollbackConversation(...args)),
      compactThread: (...args) =>
        withProviderWork("ProviderService.compactThread", compactThread(...args)),
      prewarmSession: sessionLifecycle.prewarmSession,
      prewarmDraftSession: (...args) =>
        withProviderWork(
          "ProviderService.prewarmDraftSession",
          sessionLifecycle.prewarmDraftSession(...args),
        ),
      releaseDraftPrewarm: sessionLifecycle.releaseDraftPrewarm,
      closeRuntimeEvents,
      getRuntimeEventPumpHealth: () => Effect.sync(eventPipeline.getRuntimeEventPumpHealth),
      get streamEvents(): ProviderServiceShape["streamEvents"] {
        return Stream.fromPubSub(runtimeEventPubSub).pipe(Stream.map(({ event }) => event));
      },
      ...(options?.persistRuntimeEvent === undefined
        ? {}
        : {
            get streamPersistedEvents(): NonNullable<
              ProviderServiceShape["streamPersistedEvents"]
            > {
              return Stream.fromPubSub(runtimeEventPubSub).pipe(
                Stream.filter(
                  (
                    published,
                  ): published is PublishedRuntimeEvent & {
                    readonly persisted: PersistedProviderRuntimeEvent;
                  } => published.persisted !== undefined,
                ),
                Stream.map(({ persisted }) => persisted),
              );
            },
          }),
    } satisfies ProviderServiceShape;
  });

export const ProviderServiceLive = Layer.effect(ProviderService, makeProviderService());

export function makeProviderServiceLive(options?: ProviderServiceLiveOptions) {
  return Layer.effect(ProviderService, makeProviderService(options));
}

export function makeDurableProviderServiceLive(options?: ProviderServiceLiveOptions) {
  return Layer.effect(
    ProviderService,
    Effect.gen(function* () {
      const runtimeEvents = yield* ProviderRuntimeEventRepository;
      return yield* makeProviderService({
        ...options,
        persistRuntimeEvent: (event) => runtimeEvents.append(event),
        quarantineRuntimeEvent: (event, cause) =>
          runtimeEvents
            .append({
              type: "runtime.warning",
              eventId: EventId.makeUnsafe(randomUUID()),
              provider: event.provider,
              threadId: event.threadId,
              createdAt: new Date().toISOString(),
              ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
              ...(event.lifecycleGeneration !== undefined
                ? { lifecycleGeneration: event.lifecycleGeneration }
                : {}),
              payload: {
                message: `Quarantined provider runtime event '${event.type}' after a permanent journal failure.`,
                detail: {
                  originalEventId: event.eventId,
                  originalEventType: event.type,
                  ...summarizeProviderRuntimeQuarantineCause(cause),
                },
              },
            })
            .pipe(Effect.asVoid),
      });
    }),
  );
}
