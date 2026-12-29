import {
  ProviderForkThreadInput,
  type ProviderInstanceId,
  ProviderKind,
  type ProviderRuntimeEvent,
  type ProviderSession,
  ProviderSessionStartInput,
  type ThreadId as ThreadIdType,
  ThreadId,
} from "@qooqi/contracts";
import {
  type ResolvedProviderInstance,
  resolveModelSelectionInstanceId,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import { Cause, Duration, Effect, Exit, Fiber, Option, Schema, Scope } from "effect";
import * as Semaphore from "effect/Semaphore";

import { AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED } from "../agentGateway/sessionLease.ts";
import type { ServerSettingsShape } from "../serverSettings.ts";
import {
  codexSharedContinuationGeneration,
  parseCodexSharedContinuationIdentity,
  prepareProviderContinuationIdentityForImport,
} from "./continuationIdentity.ts";
import {
  type ProviderAdapterError,
  type ProviderUnsupportedError,
  ProviderValidationError,
} from "./Errors.ts";
import type { KeyedLock } from "./keyedLock.ts";
import type { ProviderLifecycleCoordinator } from "./providerLifecycleCoordinator.ts";
import {
  adapterReportsRetiredGatewayCredential,
  bindingHasExplicitProviderInstance,
  CompletePriorTranscriptBootstrapInput,
  credentialsFingerprintForProvider,
  decodeInputOrValidationError,
  hasResumeCursor,
  ImportExternalThreadInput,
  incompatibleContinuationMessage,
  persistedContinuationMatchesLaunch,
  persistedLaunchMatchesExactly,
  prepareContinuationIdentityForCompatibility,
  PRIOR_TRANSCRIPT_BOOTSTRAP_PENDING,
  PROVIDER_START_SESSION_TIMEOUT,
  PROVIDER_STOP_SESSION_TIMEOUT,
  type ProviderInterruptionFence,
  providerInstanceIdFromBinding,
  providerKindConstraint,
  type ProviderServiceLiveOptions,
  type ProviderServiceShutdownState,
  providerUsesProtectedNativeContinuation,
  readPersistedAdditionalDirectories,
  readPersistedAutoApproveQooqiTools,
  readPersistedComputerControl,
  readPersistedContinuationIdentity,
  readPersistedContinuationResetRequested,
  readPersistedCredentialsFingerprint,
  readPersistedCwd,
  readPersistedModelSelection,
  readPersistedProviderInstanceId,
  readPersistedProviderOptions,
  redactProviderOptionsForPersistence,
  resolveLaunchProviderInstance,
  runtimeActiveTurnId,
  runtimeEventRetiredGatewayTurnAuthority,
  runtimePayloadRecord,
  sessionMatchesProviderInstance,
  startAdapterWithStaleSessionFallback,
  toRuntimeStatus,
  toValidationError,
  validateAutoRuntimeMode,
} from "./providerServiceHelpers.ts";
import {
  observeProviderStartup,
  ProviderStartupLifecycle,
  startupPhaseDurations,
} from "./providerStartupLifecycle.ts";
import type { ProviderAdapterShape, ProviderInteractiveChat } from "./Services/ProviderAdapter.ts";
import type { ProviderAdapterRegistryShape } from "./Services/ProviderAdapterRegistry.ts";
import type { ProviderServiceShape } from "./Services/ProviderService.ts";
import type {
  ProviderRuntimeBinding,
  ProviderSessionDirectoryShape,
  ProviderSessionDirectoryWriteError,
} from "./Services/ProviderSessionDirectory.ts";

const readPersistedInstanceId = (binding: ProviderRuntimeBinding) =>
  binding.providerInstanceId ??
  readPersistedProviderInstanceId(binding.runtimePayload) ??
  binding.provider;

export interface ProviderServiceSessionLifecycleDeps {
  readonly registry: ProviderAdapterRegistryShape;
  readonly directory: ProviderSessionDirectoryShape;
  readonly serverSettings: ServerSettingsShape;
  readonly adapters: ReadonlyArray<ProviderAdapterShape<ProviderAdapterError>>;
  readonly credentialsFingerprintKey: Uint8Array;
  readonly options: ProviderServiceLiveOptions | undefined;
  readonly lifecycle: ProviderLifecycleCoordinator;
  readonly withBindingWriteLock: KeyedLock<ThreadIdType>["withLock"];
  readonly runtimeEventProducerScope: Scope.Closeable;
  readonly inheritedRuntimeGenerations: Map<ThreadIdType, string>;
  readonly shutdownState: ProviderServiceShutdownState;
  readonly withProviderWork: <A, E, R>(
    operation: string,
    work: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderValidationError, R>;
  readonly getAdapterForInstance: (
    instance: ResolvedProviderInstance,
    options?: { readonly allowDisabled?: boolean },
  ) => Effect.Effect<ProviderAdapterShape<ProviderAdapterError>, ProviderUnsupportedError>;
  readonly getAdapterForBinding: (
    binding: ProviderRuntimeBinding,
    options?: { readonly allowDisabled?: boolean },
  ) => Effect.Effect<ProviderAdapterShape<ProviderAdapterError>, ProviderUnsupportedError>;
  readonly waitForLiveRuntimeTasksToSettle: (threadId: ThreadIdType) => Effect.Effect<void>;
  readonly waitForCurrentInterruptionFence: (
    threadId: ThreadIdType,
  ) => Effect.Effect<ProviderInterruptionFence | undefined>;
  readonly clearRuntimeIdleTimer: (threadId: ThreadIdType) => void;
  readonly waitForRuntimeIdleStop: (threadId: ThreadIdType) => Effect.Effect<void>;
  readonly scheduleRuntimeIdleStop: (
    threadId: ThreadIdType,
    options?: { readonly startup?: boolean },
  ) => void;
  readonly releaseProviderInterruptionFence: (
    threadId: ThreadIdType,
    expectedFence?: ProviderInterruptionFence,
  ) => void;
  readonly runIdleSensitiveProviderWork: <A, E, R>(
    threadId: ThreadIdType,
    effect: Effect.Effect<A, E, R>,
    options?: { readonly scheduleIdleStopOnSuccess?: boolean },
  ) => Effect.Effect<A, E | ProviderValidationError, R>;
  readonly upsertSessionBinding: (
    session: ProviderSession,
    threadId: ThreadIdType,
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
  ) => Effect.Effect<void, ProviderSessionDirectoryWriteError>;
}

export function createProviderServiceSessionLifecycle(deps: ProviderServiceSessionLifecycleDeps) {
  // Storage comes from the persisted server binding, never from a resume request.
  const codexImportHomeForBinding = (binding: ProviderRuntimeBinding | undefined) => {
    if (binding?.provider !== "codex") return undefined;
    const identity = parseCodexSharedContinuationIdentity(
      readPersistedContinuationIdentity(binding.runtimePayload),
    );
    return identity?.version === 2 && identity.privateImport
      ? deps.options?.codexImportHome
      : undefined;
  };

  const isMateCoordinator = (threadId: ThreadIdType, operation: string) =>
    deps.options?.isMateCoordinator
      ? deps.options
          .isMateCoordinator(threadId)
          .pipe(
            Effect.mapError((cause) =>
              toValidationError(operation, "Could not verify Mate conversation ownership.", cause),
            ),
          )
      : Effect.succeed(false);

  const ensureProviderEnabled = (provider: ProviderKind, operation: string) =>
    deps.options?.providerIsEnabled
      ? deps.options.providerIsEnabled(provider).pipe(
          Effect.flatMap((enabled) =>
            enabled
              ? Effect.void
              : Effect.fail(
                  new ProviderValidationError({
                    operation,
                    issue: `${provider} is disabled in Settings > Providers.`,
                  }),
                ),
          ),
        )
      : Effect.void;

  const recoverSessionForThread = (input: {
    readonly binding: ProviderRuntimeBinding;
    readonly operation: string;
    readonly interactiveChat?: ProviderInteractiveChat;
  }) =>
    Effect.gen(function* () {
      const threadId = input.binding.threadId;
      const getCurrentBinding = () =>
        deps.directory.getBinding(threadId).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  toValidationError(
                    input.operation,
                    `Cannot recover thread '${threadId}' because its provider binding was removed.`,
                  ),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );

      // Keep the retiring runtime's generation current until its background work settles, or its terminal task event is rejected as stale.
      const renewedAdapter = yield* deps.lifecycle.runCurrent(threadId, () =>
        Effect.gen(function* () {
          let binding = yield* getCurrentBinding();
          let adapter = yield* deps.getAdapterForBinding(binding);
          const requiresCredentialRotation =
            runtimePayloadRecord(binding.runtimePayload)[
              AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED
            ] === true || (yield* adapterReportsRetiredGatewayCredential(adapter, threadId));
          if (!requiresCredentialRotation) {
            return;
          }

          if (!(yield* adapter.hasSession(threadId))) {
            return;
          }

          yield* deps.waitForLiveRuntimeTasksToSettle(threadId);

          binding = yield* getCurrentBinding();
          adapter = yield* deps.getAdapterForBinding(binding);
          if (
            runtimePayloadRecord(binding.runtimePayload)[
              AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED
            ] !== true &&
            !(yield* adapterReportsRetiredGatewayCredential(adapter, threadId))
          ) {
            return;
          }
          if (!(yield* adapter.hasSession(threadId))) {
            return;
          }

          const activeSession = (yield* adapter.listSessions()).find(
            (session) => session.threadId === threadId,
          );
          if (activeSession?.resumeCursor !== undefined) {
            yield* deps.withBindingWriteLock(
              threadId,
              deps.directory.upsert({
                threadId,
                provider: binding.provider,
                providerInstanceId: binding.providerInstanceId,
                resumeCursor: activeSession.resumeCursor,
              }),
            );
          }
          deps.inheritedRuntimeGenerations.delete(threadId);
          if (
            adapter.renewAgentGatewayCredential &&
            (yield* adapter.renewAgentGatewayCredential(threadId))
          ) {
            yield* deps.withBindingWriteLock(
              threadId,
              deps.directory.upsert({
                threadId,
                provider: binding.provider,
                providerInstanceId: binding.providerInstanceId,
                runtimePayload: { [AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED]: false },
              }),
            );
            return adapter;
          }
          yield* adapter.stopSession(threadId);
        }),
      );

      if (renewedAdapter) return renewedAdapter;

      return yield* deps.lifecycle.run(threadId, (lease) =>
        Effect.gen(function* () {
          const binding = yield* getCurrentBinding();
          const hasPersistedResumeCursor = hasResumeCursor(binding.resumeCursor);
          const persistedCwd = readPersistedCwd(binding.runtimePayload);
          const persistedModelSelection = readPersistedModelSelection(binding.runtimePayload);
          const persistedProviderOptions = readPersistedProviderOptions(binding.runtimePayload);
          const persistedPayloadProviderInstanceId = readPersistedProviderInstanceId(
            binding.runtimePayload,
          );
          const persistedProviderInstanceId = providerInstanceIdFromBinding(binding);
          const hasProviderInstanceBinding = bindingHasExplicitProviderInstance({
            binding,
            persistedPayloadProviderInstanceId,
            persistedModelSelection,
          });
          const resolved = yield* resolveLaunchProviderInstance(deps.serverSettings, {
            operation: input.operation,
            ...providerKindConstraint(binding.provider),
            providerInstanceId: persistedProviderInstanceId,
            ...(persistedModelSelection ? { modelSelection: persistedModelSelection } : {}),
            ...(!hasProviderInstanceBinding && persistedProviderOptions
              ? {
                  providerOptions: persistedProviderOptions,
                  providerOptionsPrecedence: "caller" as const,
                }
              : {}),
          });
          const codexImportHome = codexImportHomeForBinding(binding);
          if (
            binding.provider === "codex" &&
            !codexImportHome &&
            (yield* isMateCoordinator(threadId, input.operation))
          ) {
            return yield* toValidationError(
              input.operation,
              "Start the Mate chat before resuming it privately.",
            );
          }
          const currentContinuationIdentity =
            hasPersistedResumeCursor && binding.provider === resolved.instance.driver
              ? yield* prepareContinuationIdentityForCompatibility({
                  operation: input.operation,
                  provider: resolved.instance.driver,
                  providerOptions: resolved.providerOptions,
                  persistedIdentity: readPersistedContinuationIdentity(binding.runtimePayload),
                  ...(codexImportHome ? { codexImportHome } : {}),
                })
              : undefined;
          const canReusePersistedResumeCursor =
            hasPersistedResumeCursor &&
            persistedContinuationMatchesLaunch({
              binding,
              provider: resolved.instance.driver,
              providerInstanceId: resolved.instance.instanceId,
              providerOptions: resolved.providerOptions,
              credentialsFingerprintKey: deps.credentialsFingerprintKey,
              currentIdentity: currentContinuationIdentity,
            });
          const expectedCodexContinuationGeneration = canReusePersistedResumeCursor
            ? codexSharedContinuationGeneration(currentContinuationIdentity)
            : undefined;
          if (
            canReusePersistedResumeCursor &&
            resolved.instance.driver === "codex" &&
            expectedCodexContinuationGeneration === undefined
          ) {
            return yield* toValidationError(
              input.operation,
              "Cannot recover a Codex native thread because the persisted continuation source has no verified generation.",
            );
          }
          if (
            hasPersistedResumeCursor &&
            providerUsesProtectedNativeContinuation(resolved.instance.driver) &&
            !canReusePersistedResumeCursor
          ) {
            return yield* toValidationError(
              input.operation,
              incompatibleContinuationMessage({
                threadId: binding.threadId,
                previousProvider: binding.provider,
                previousInstanceId: providerInstanceIdFromBinding(binding),
                nextProvider: resolved.instance.driver,
                nextInstanceId: resolved.instance.instanceId,
              }),
            );
          }
          const adapter = yield* deps.getAdapterForInstance(resolved.instance);
          const providerAdapter = yield* deps.registry.getByProvider(resolved.instance.driver);
          const requiresCredentialRotation =
            runtimePayloadRecord(binding.runtimePayload)[
              AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED
            ] === true;
          const activeSession = (yield* providerAdapter.listSessions()).find(
            (session) => session.threadId === threadId,
          );

          if (
            activeSession &&
            (yield* providerAdapter.hasSession(threadId)) &&
            !requiresCredentialRotation &&
            sessionMatchesProviderInstance(
              activeSession,
              resolved.instance.instanceId,
              persistedProviderInstanceId,
            )
          ) {
            lease.adopt(binding.lifecycleGeneration ?? "legacy");
            return adapter;
          }

          if (activeSession) {
            yield* providerAdapter.stopSession(threadId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("provider.session.stop-stale-failed", {
                  threadId,
                  provider: providerAdapter.provider,
                  providerInstanceId: activeSession.providerInstanceId,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
          }

          if (
            activeSession &&
            requiresCredentialRotation &&
            (yield* providerAdapter.hasSession(threadId))
          ) {
            return yield* toValidationError(
              input.operation,
              `Cannot recover thread '${threadId}' because its retired provider runtime is still active.`,
            );
          }

          if (!canReusePersistedResumeCursor && !requiresCredentialRotation) {
            return yield* toValidationError(
              input.operation,
              `Cannot recover thread '${threadId}' because no provider resume state is persisted.`,
            );
          }

          const persistedComputerControl = readPersistedComputerControl(binding.runtimePayload);
          const persistedAutoApproveQooqiTools = readPersistedAutoApproveQooqiTools(
            binding.runtimePayload,
          );
          const persistedAdditionalDirectories = readPersistedAdditionalDirectories(
            binding.runtimePayload,
          );
          yield* validateAutoRuntimeMode(
            input.operation,
            resolved.instance.driver,
            binding.runtimeMode ?? "full-access",
          );
          yield* ensureProviderEnabled(resolved.instance.driver, input.operation);

          const resumeStartInput = {
            ...resolved.compactionOptions,
            threadId,
            provider: resolved.instance.driver,
            ...(resolved.instance.driver === "claudeAgent" && input.interactiveChat
              ? { interactiveChat: input.interactiveChat }
              : {}),
            providerInstanceId: resolved.instance.instanceId,
            lifecycleGeneration: lease.generation,
            ...(persistedCwd ? { cwd: persistedCwd } : {}),
            ...(resolved.modelSelection ? { modelSelection: resolved.modelSelection } : {}),
            ...(resolved.providerOptions ? { providerOptions: resolved.providerOptions } : {}),
            ...(persistedComputerControl ? { enableComputerControl: true } : {}),
            ...(persistedAutoApproveQooqiTools ? { autoApproveQooqiTools: true } : {}),
            ...(persistedAdditionalDirectories.length > 0
              ? { additionalDirectories: persistedAdditionalDirectories }
              : {}),
            ...(canReusePersistedResumeCursor ? { resumeCursor: binding.resumeCursor } : {}),
            ...(codexImportHome ? { codexImportHome } : {}),
            ...(expectedCodexContinuationGeneration ? { expectedCodexContinuationGeneration } : {}),
            runtimeMode: binding.runtimeMode ?? "full-access",
          };
          if (deps.shutdownState.startedAt !== undefined) {
            return yield* toValidationError(
              input.operation,
              "The provider service is shutting down.",
            );
          }
          deps.inheritedRuntimeGenerations.delete(threadId);
          const resumed = yield* adapter.startSession(resumeStartInput);
          if (resumed.provider !== adapter.provider) {
            return yield* toValidationError(
              input.operation,
              `Adapter/provider mismatch while recovering thread '${threadId}'. Expected '${adapter.provider}', received '${resumed.provider}'.`,
            );
          }
          const resumedWithInstance: ProviderSession = {
            ...resumed,
            providerInstanceId: resolved.instance.instanceId,
          };

          yield* deps.withBindingWriteLock(
            threadId,
            deps
              .upsertSessionBinding(resumedWithInstance, threadId, {
                lifecycleGeneration: lease.generation,
                ...(resolved.modelSelection ? { modelSelection: resolved.modelSelection } : {}),
                ...(resolved.providerOptions ? { providerOptions: resolved.providerOptions } : {}),
                ...(persistedComputerControl ? { enableComputerControl: true } : {}),
                ...(persistedAutoApproveQooqiTools ? { autoApproveQooqiTools: true } : {}),
                additionalDirectories: persistedAdditionalDirectories,
                launchOptionsAuthoritative: true,
                ...(codexImportHome ? { codexImportHome } : {}),
              })
              .pipe(
                Effect.andThen(
                  requiresCredentialRotation
                    ? deps.directory.upsert({
                        threadId,
                        provider: binding.provider,
                        providerInstanceId: binding.providerInstanceId,
                        runtimePayload: {
                          [AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED]: false,
                          ...(persistedComputerControl ? { enableComputerControl: true } : {}),
                          ...(persistedAutoApproveQooqiTools
                            ? { autoApproveQooqiTools: true }
                            : {}),
                        },
                      })
                    : Effect.void,
                ),
              ),
          );
          lease.commit();
          return adapter;
        }),
      );
    });

  const retiredGatewaySessionRecoveries = new Set<ThreadIdType>();
  const scheduleRetiredGatewaySessionRecovery = (
    event: ProviderRuntimeEvent,
  ): Effect.Effect<void> => {
    if (
      (event.type !== "turn.completed" && event.type !== "turn.aborted") ||
      !runtimeEventRetiredGatewayTurnAuthority(event)
    ) {
      return Effect.void;
    }

    return Effect.suspend(() => {
      if (
        deps.shutdownState.startedAt !== undefined ||
        retiredGatewaySessionRecoveries.has(event.threadId)
      ) {
        return Effect.void;
      }
      retiredGatewaySessionRecoveries.add(event.threadId);

      return Effect.gen(function* () {
        yield* Effect.yieldNow;
        const binding = Option.getOrUndefined(yield* deps.directory.getBinding(event.threadId));
        if (!binding || deps.shutdownState.startedAt !== undefined) return;
        yield* recoverSessionForThread({
          binding,
          operation: "ProviderService.proactiveGatewayCredentialRotation",
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.session.proactive_gateway_rotation_failed", {
            threadId: event.threadId,
            provider: event.provider,
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            retiredGatewaySessionRecoveries.delete(event.threadId);
          }),
        ),
        Effect.forkIn(deps.runtimeEventProducerScope),
        Effect.asVoid,
      );
    });
  };

  const findLiveSession = (threadId: ThreadIdType) =>
    Effect.gen(function* () {
      const matches = yield* Effect.forEach(
        deps.adapters,
        (adapter) =>
          adapter.listSessions().pipe(
            Effect.flatMap((sessions) => {
              const session = sessions.find((candidate) => candidate.threadId === threadId);
              return session
                ? adapter
                    .hasSession(threadId)
                    .pipe(Effect.map((active) => (active ? { adapter, session } : null)))
                : Effect.succeed(null);
            }),
            Effect.orElseSucceed(() => null),
          ),
        { concurrency: "unbounded" },
      );
      return matches.find((match) => match !== null) ?? null;
    });

  const findRetainedAdapter = (threadId: ThreadIdType) =>
    Effect.gen(function* () {
      const matches = yield* Effect.forEach(
        deps.adapters,
        (adapter) =>
          adapter.hasRetainedSession
            ? adapter
                .hasRetainedSession(threadId)
                .pipe(Effect.map((retained) => (retained ? adapter : null)))
            : Effect.succeed(null),
        { concurrency: "unbounded" },
      );
      return matches.find((match) => match !== null) ?? null;
    });

  const stopStaleSessionsForThread = (input: {
    readonly threadId: ThreadIdType;
    readonly provider: ProviderKind;
    readonly providerInstanceId: string;
  }): Effect.Effect<void> =>
    Effect.forEach(
      deps.adapters,
      (adapter) =>
        Effect.gen(function* () {
          const binding = Option.getOrUndefined(
            yield* deps.directory
              .getBinding(input.threadId)
              .pipe(Effect.orElseSucceed(() => Option.none<ProviderRuntimeBinding>())),
          );
          const bindingProviderInstanceId =
            binding?.provider === adapter.provider
              ? providerInstanceIdFromBinding(binding)
              : undefined;
          const activeSessions = yield* adapter.listSessions();
          const staleSession = activeSessions.find((session) => {
            if (session.threadId !== input.threadId) {
              return false;
            }
            if (adapter.provider !== input.provider) {
              return true;
            }
            return !sessionMatchesProviderInstance(
              session,
              input.providerInstanceId,
              bindingProviderInstanceId,
            );
          });
          if (!staleSession) {
            return;
          }
          deps.inheritedRuntimeGenerations.delete(input.threadId);
          yield* adapter.stopSession(input.threadId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("provider.session.stop-stale-failed", {
                threadId: input.threadId,
                provider: adapter.provider,
                providerInstanceId: staleSession.providerInstanceId,
                cause: Cause.pretty(cause),
              }),
            ),
          );
        }),
      { discard: true, concurrency: "unbounded" },
    ).pipe(Effect.asVoid);

  const providerInstanceExists = (input: {
    readonly operation: string;
    readonly instanceId: string;
    readonly provider: string;
  }) =>
    deps.serverSettings.getSettings.pipe(
      Effect.mapError((cause) =>
        toValidationError(input.operation, "Failed to load provider instance settings.", cause),
      ),
      Effect.map((settings) =>
        Boolean(
          resolveProviderInstance(settings, {
            instanceId: input.instanceId,
            ...providerKindConstraint(input.provider),
          }),
        ),
      ),
    );

  const resolveRoutableSession = (input: {
    readonly threadId: ThreadIdType;
    readonly operation: string;
    readonly allowRecovery: boolean;
    readonly interactiveChat?: ProviderInteractiveChat;
    readonly allowDisabled?: boolean;
    readonly allowDeleted?: boolean;
  }) =>
    Effect.gen(function* () {
      const binding = Option.getOrUndefined(yield* deps.directory.getBinding(input.threadId));
      if (!binding) {
        const live = yield* findLiveSession(input.threadId);
        if (live) {
          const liveProviderInstanceId = live.session.providerInstanceId ?? live.session.provider;
          if (input.allowDeleted === true) {
            const exists = yield* providerInstanceExists({
              operation: input.operation,
              instanceId: liveProviderInstanceId,
              provider: live.session.provider,
            });
            if (!exists) {
              return {
                adapter: live.adapter,
                threadId: input.threadId,
                providerInstanceId: liveProviderInstanceId,
                isActive: true,
                lifecycleGeneration: deps.lifecycle.currentGeneration(input.threadId),
              } as const;
            }
          }
          const resolved = yield* resolveLaunchProviderInstance(deps.serverSettings, {
            operation: input.operation,
            provider: live.session.provider,
            providerInstanceId: liveProviderInstanceId,
            ...(input.allowDisabled !== undefined ? { allowDisabled: input.allowDisabled } : {}),
          });
          return {
            adapter: yield* deps.getAdapterForInstance(
              resolved.instance,
              input.allowDisabled !== undefined
                ? { allowDisabled: input.allowDisabled }
                : undefined,
            ),
            threadId: input.threadId,
            providerInstanceId: resolved.instance.instanceId,
            isActive: true,
            lifecycleGeneration: deps.lifecycle.currentGeneration(input.threadId),
          } as const;
        }
        return yield* new ProviderValidationError({
          operation: input.operation,
          issue: `Cannot route thread '${input.threadId}' because no persisted provider binding exists.`,
          reason: "runtime-unavailable",
        });
      }
      const persistedProviderInstanceId = providerInstanceIdFromBinding(binding);
      if (input.allowDeleted === true) {
        const exists = yield* providerInstanceExists({
          operation: input.operation,
          instanceId: persistedProviderInstanceId,
          provider: binding.provider,
        });
        if (!exists) {
          const adapter = yield* deps.getAdapterForBinding(
            binding,
            input.allowDisabled !== undefined ? { allowDisabled: input.allowDisabled } : undefined,
          );
          return {
            adapter,
            threadId: input.threadId,
            providerInstanceId: persistedProviderInstanceId,
            isActive: yield* adapter.hasSession(input.threadId),
            lifecycleGeneration: binding.lifecycleGeneration,
          } as const;
        }
      }
      const resolved = input.allowRecovery
        ? yield* resolveLaunchProviderInstance(deps.serverSettings, {
            operation: input.operation,
            ...providerKindConstraint(binding.provider),
            providerInstanceId: persistedProviderInstanceId,
            ...(input.allowDisabled !== undefined ? { allowDisabled: input.allowDisabled } : {}),
          })
        : undefined;
      const adapter = resolved
        ? yield* deps.getAdapterForInstance(
            resolved.instance,
            input.allowDisabled !== undefined ? { allowDisabled: input.allowDisabled } : undefined,
          )
        : yield* deps.getAdapterForBinding(
            binding,
            input.allowDisabled !== undefined ? { allowDisabled: input.allowDisabled } : undefined,
          );
      const providerAdapter = Schema.is(ProviderKind)(binding.provider)
        ? yield* deps.registry.getByProvider(binding.provider)
        : adapter;
      const routedProviderInstanceId = resolved?.instance.instanceId ?? persistedProviderInstanceId;

      const activeSession = (yield* providerAdapter.listSessions()).find(
        (session) => session.threadId === input.threadId,
      );
      const requiresCredentialRotation =
        runtimePayloadRecord(binding.runtimePayload)[AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED] ===
          true || (yield* adapterReportsRetiredGatewayCredential(providerAdapter, input.threadId));
      // A live session with a stale generation is a zombie whose events are dropped; turn sends must replace it, control calls keep routing.
      const bindingMatchesCurrentGeneration =
        binding.lifecycleGeneration === undefined ||
        binding.lifecycleGeneration === deps.lifecycle.currentGeneration(input.threadId);
      if (
        activeSession !== undefined &&
        (yield* providerAdapter.hasSession(input.threadId)) &&
        sessionMatchesProviderInstance(
          activeSession,
          routedProviderInstanceId,
          persistedProviderInstanceId,
        ) &&
        (!input.allowRecovery || (bindingMatchesCurrentGeneration && !requiresCredentialRotation))
      ) {
        return {
          adapter,
          providerInstanceId: routedProviderInstanceId,
          isActive: true,
          lifecycleGeneration: binding.lifecycleGeneration,
        } as const;
      }

      if (activeSession) {
        yield* stopStaleSessionsForThread({
          threadId: input.threadId,
          provider: adapter.provider,
          providerInstanceId: routedProviderInstanceId,
        });
      }

      if (!input.allowRecovery) {
        return {
          adapter,
          providerInstanceId: routedProviderInstanceId,
          isActive: false,
          lifecycleGeneration: binding.lifecycleGeneration,
        } as const;
      }

      return {
        adapter: yield* recoverSessionForThread({
          binding,
          operation: input.operation,
          ...(input.interactiveChat ? { interactiveChat: input.interactiveChat } : {}),
        }),
        providerInstanceId: routedProviderInstanceId,
        isActive: true,
        lifecycleGeneration: deps.lifecycle.currentGeneration(input.threadId),
      } as const;
    });

  const startSessionWithOutcome: NonNullable<ProviderServiceShape["startSessionWithOutcome"]> = (
    threadId,
    rawInput,
    outcomeOptions,
  ) =>
    Effect.gen(function* () {
      const parsed = yield* decodeInputOrValidationError({
        operation: "ProviderService.startSession",
        schema: ProviderSessionStartInput,
        payload: rawInput,
      });

      const resolvedProvider = parsed.provider ?? parsed.modelSelection?.provider;
      if (resolvedProvider === undefined) {
        return yield* toValidationError(
          "provider.session.start",
          "startSession requires an explicit provider or modelSelection with a provider",
        );
      }
      if (!Schema.is(ProviderKind)(resolvedProvider)) {
        return yield* toValidationError(
          "ProviderService.startSession",
          `Unknown provider '${resolvedProvider}'.`,
        );
      }
      const input = {
        ...parsed,
        threadId,
        provider: resolvedProvider,
      };
      yield* ensureProviderEnabled(resolvedProvider, "ProviderService.startSession");
      const replacementFence = yield* deps.waitForCurrentInterruptionFence(threadId);
      deps.clearRuntimeIdleTimer(threadId);
      yield* deps.waitForRuntimeIdleStop(threadId);
      const requestedProviderInstanceId =
        input.providerInstanceId ?? input.modelSelection?.instanceId ?? input.provider;
      const resolveStartInstance = (binding: ProviderRuntimeBinding | undefined) =>
        Effect.gen(function* () {
          const persistedProviderInstanceId = binding
            ? readPersistedInstanceId(binding)
            : undefined;
          const persistedBindingMatchesRequest =
            binding !== undefined &&
            (parsed.provider === undefined || binding.provider === parsed.provider) &&
            persistedProviderInstanceId === requestedProviderInstanceId;
          const persistedProviderOptions = persistedBindingMatchesRequest
            ? readPersistedProviderOptions(binding.runtimePayload)
            : undefined;
          const resolved = yield* resolveLaunchProviderInstance(deps.serverSettings, {
            operation: "ProviderService.startSession",
            provider: parsed.provider,
            providerInstanceId: requestedProviderInstanceId,
            ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
            ...((input.providerOptions ?? persistedProviderOptions)
              ? { providerOptions: input.providerOptions ?? persistedProviderOptions }
              : {}),
          });
          return { resolved, persistedProviderInstanceId, persistedProviderOptions } as const;
        });
      const { resolved: initialResolved } = yield* resolveStartInstance(
        Option.getOrUndefined(yield* deps.directory.getBinding(threadId)),
      );
      const adapter = yield* deps.getAdapterForInstance(initialResolved.instance);
      yield* ensureProviderEnabled(adapter.provider, "ProviderService.startSession");
      yield* validateAutoRuntimeMode(
        "ProviderService.startSession",
        adapter.provider,
        input.runtimeMode,
      );
      let retiredSession: ProviderSession | undefined;
      let preparedStart: ProviderAdapterShape<ProviderAdapterError>["startSession"] | undefined;
      const prepareReplacement = adapter.prepareSessionReplacement
        ? Effect.gen(function* () {
            const binding = Option.getOrUndefined(yield* deps.directory.getBinding(threadId));
            const { resolved } = yield* resolveStartInstance(binding);
            const prepared = yield* adapter.prepareSessionReplacement!({
              ...input,
              providerInstanceId: resolved.instance.instanceId,
              ...(resolved.providerOptions !== undefined
                ? { providerOptions: resolved.providerOptions }
                : {}),
            });
            retiredSession = prepared?.previousSession;
            preparedStart = prepared?.startSession;
          })
        : undefined;
      return yield* deps.lifecycle.run(
        threadId,
        (lease) =>
          Effect.gen(function* () {
            const persistedBinding = Option.getOrUndefined(
              yield* deps.directory.getBinding(threadId),
            );
            const { resolved, persistedProviderInstanceId } =
              yield* resolveStartInstance(persistedBinding);
            if (
              resolved.instance.instanceId !== initialResolved.instance.instanceId ||
              resolved.instance.driver !== adapter.provider
            ) {
              return yield* toValidationError(
                "ProviderService.startSession",
                `Provider instance '${resolved.instance.instanceId}' changed while its session was starting.`,
              );
            }
            const freshAccountHandoff =
              outcomeOptions?.startFreshForAccountHandoff === true &&
              persistedBinding?.provider === resolved.instance.driver &&
              persistedProviderInstanceId !== resolved.instance.instanceId;
            const boundPrivateHome =
              resolved.instance.driver === "codex"
                ? codexImportHomeForBinding(persistedBinding)
                : undefined;
            const startPrivateMate =
              resolved.instance.driver === "codex" &&
              !boundPrivateHome &&
              (yield* isMateCoordinator(threadId, "ProviderService.startSession"));
            const codexImportHome = startPrivateMate
              ? deps.options?.codexImportHome
              : boundPrivateHome;
            if (startPrivateMate && !codexImportHome) {
              return yield* toValidationError(
                "ProviderService.startSession",
                "Private Codex storage is unavailable.",
              );
            }
            const exactPersistedLaunchMatch =
              persistedBinding !== undefined &&
              persistedLaunchMatchesExactly({
                binding: persistedBinding,
                provider: resolved.instance.driver,
                providerInstanceId: resolved.instance.instanceId,
                providerOptions: resolved.providerOptions,
                credentialsFingerprintKey: deps.credentialsFingerprintKey,
              });
            const freshContinuation =
              freshAccountHandoff || (startPrivateMate && exactPersistedLaunchMatch);
            const hasExplicitResumeCursor = input.resumeCursor !== undefined;
            const currentContinuationIdentity =
              !freshContinuation &&
              ((hasExplicitResumeCursor && resolved.instance.driver === "codex") ||
                persistedBinding?.provider === resolved.instance.driver)
                ? yield* prepareContinuationIdentityForCompatibility({
                    operation: "ProviderService.startSession",
                    provider: resolved.instance.driver,
                    providerOptions: resolved.providerOptions,
                    persistedIdentity: readPersistedContinuationIdentity(
                      persistedBinding?.runtimePayload,
                    ),
                    ...(codexImportHome ? { codexImportHome } : {}),
                    ...(hasExplicitResumeCursor && resolved.instance.driver === "codex"
                      ? { explicitResume: true }
                      : {}),
                  })
                : undefined;
            const bindingMatchesResolvedInstance =
              persistedBinding?.provider === resolved.instance.driver &&
              persistedProviderInstanceId === resolved.instance.instanceId;
            const continuationCompatible =
              persistedBinding !== undefined &&
              persistedContinuationMatchesLaunch({
                binding: persistedBinding,
                provider: resolved.instance.driver,
                providerInstanceId: resolved.instance.instanceId,
                providerOptions: resolved.providerOptions,
                credentialsFingerprintKey: deps.credentialsFingerprintKey,
                currentIdentity: currentContinuationIdentity,
              });
            const hasAvailableResumeCursor =
              input.resumeCursor !== undefined ||
              hasResumeCursor(retiredSession?.resumeCursor) ||
              hasResumeCursor(persistedBinding?.resumeCursor);
            const continuationResetRequested =
              persistedBinding !== undefined &&
              readPersistedContinuationResetRequested(persistedBinding.runtimePayload);
            const abandonsOtherProviderContinuation =
              outcomeOptions?.abandonOtherProviderContinuation === true &&
              persistedBinding !== undefined &&
              persistedBinding.provider !== resolved.instance.driver;
            const canReusePersistedResumeCursor =
              persistedBinding !== undefined &&
              hasResumeCursor(persistedBinding.resumeCursor) &&
              continuationCompatible;
            if (
              persistedBinding !== undefined &&
              !continuationResetRequested &&
              !abandonsOtherProviderContinuation &&
              !freshContinuation &&
              ((!hasAvailableResumeCursor && !exactPersistedLaunchMatch) ||
                (hasAvailableResumeCursor && !continuationCompatible)) &&
              (providerUsesProtectedNativeContinuation(persistedBinding.provider) ||
                providerUsesProtectedNativeContinuation(resolved.instance.driver))
            ) {
              yield* Effect.sync(() => deps.scheduleRuntimeIdleStop(threadId));
              return yield* toValidationError(
                "ProviderService.startSession",
                incompatibleContinuationMessage({
                  threadId,
                  previousProvider: persistedBinding.provider,
                  previousInstanceId: providerInstanceIdFromBinding(persistedBinding),
                  nextProvider: resolved.instance.driver,
                  nextInstanceId: resolved.instance.instanceId,
                }),
              );
            }
            const effectiveResumeCursor =
              freshContinuation || input.forkSourceResumeCursor !== undefined
                ? undefined
                : (input.resumeCursor ??
                  (canReusePersistedResumeCursor ? retiredSession?.resumeCursor : undefined) ??
                  (persistedBinding && canReusePersistedResumeCursor
                    ? persistedBinding.resumeCursor
                    : undefined));
            const expectedCodexContinuationGeneration =
              hasResumeCursor(effectiveResumeCursor) && resolved.instance.driver === "codex"
                ? codexSharedContinuationGeneration(currentContinuationIdentity)
                : undefined;
            if (
              hasResumeCursor(effectiveResumeCursor) &&
              resolved.instance.driver === "codex" &&
              expectedCodexContinuationGeneration === undefined
            ) {
              yield* Effect.sync(() => deps.scheduleRuntimeIdleStop(threadId));
              return yield* toValidationError(
                "ProviderService.startSession",
                "Cannot resume a Codex native thread because the selected continuation source has no verified generation.",
              );
            }
            const persistedPriorTranscriptBootstrapPending =
              persistedBinding !== undefined &&
              bindingMatchesResolvedInstance &&
              runtimePayloadRecord(persistedBinding.runtimePayload)[
                PRIOR_TRANSCRIPT_BOOTSTRAP_PENDING
              ] === true;
            const { resumeCursor: _inputResumeCursor, ...adapterStartInput } = input;
            const effectiveProviderOptions = resolved.providerOptions;
            const effectiveComputerControl =
              input.enableComputerControl ??
              (persistedBinding !== undefined && bindingMatchesResolvedInstance
                ? readPersistedComputerControl(persistedBinding.runtimePayload)
                : false);
            const effectiveAutoApproveQooqiTools =
              input.autoApproveQooqiTools ??
              (persistedBinding?.provider === input.provider
                ? readPersistedAutoApproveQooqiTools(persistedBinding.runtimePayload)
                : false);
            let replacementStarted = false;
            const startupLifecycle = new ProviderStartupLifecycle();
            const startAndPersistReplacement = Effect.gen(function* () {
              yield* ensureProviderEnabled(
                resolved.instance.driver,
                "ProviderService.startSession",
              );
              yield* stopStaleSessionsForThread({
                threadId,
                provider: resolved.instance.driver,
                providerInstanceId: resolved.instance.instanceId,
              });
              const resolvedAdapterStartInput = {
                ...adapterStartInput,
                ...resolved.compactionOptions,
                ...(resolved.instance.driver === "claudeAgent" && outcomeOptions?.interactiveChat
                  ? { interactiveChat: outcomeOptions.interactiveChat }
                  : {}),
                provider: resolved.instance.driver,
                providerInstanceId: resolved.instance.instanceId,
                enableComputerControl: effectiveComputerControl,
                autoApproveQooqiTools: effectiveAutoApproveQooqiTools,
                lifecycleGeneration: lease.generation,
                ...(resolved.modelSelection !== undefined
                  ? { modelSelection: resolved.modelSelection }
                  : {}),
                ...(effectiveProviderOptions !== undefined
                  ? { providerOptions: effectiveProviderOptions }
                  : {}),
                ...(hasResumeCursor(effectiveResumeCursor)
                  ? { resumeCursor: effectiveResumeCursor }
                  : {}),
                ...(codexImportHome ? { codexImportHome } : {}),
                ...(expectedCodexContinuationGeneration
                  ? { expectedCodexContinuationGeneration }
                  : {}),
              };
              startupLifecycle.transition("starting");
              startupLifecycle.transition("handshaking");
              const started = yield* observeProviderStartup(
                startAdapterWithStaleSessionFallback(
                  adapter,
                  resolvedAdapterStartInput,
                  preparedStart,
                ),
                { lifecycle: startupLifecycle, timeout: PROVIDER_START_SESSION_TIMEOUT },
              ).pipe(
                Effect.tapError((cause) =>
                  Effect.logError("provider.session.start_failed", {
                    threadId,
                    provider: input.provider,
                    startup: startupLifecycle.snapshot(),
                    cause: cause instanceof Error ? cause.message : String(cause),
                  }),
                ),
                Effect.onInterrupt(() =>
                  Effect.logInfo("provider.session.start_cancelled", {
                    threadId,
                    provider: input.provider,
                    startup: startupLifecycle.snapshot(),
                  }),
                ),
              );
              if (Option.isNone(started)) {
                yield* Effect.logError("provider session start exceeded its deadline", {
                  threadId,
                  provider: input.provider,
                  timeoutMs: Duration.toMillis(PROVIDER_START_SESSION_TIMEOUT),
                  startup: startupLifecycle.snapshot(),
                });
                yield* adapter.stopSession(threadId).pipe(
                  Effect.timeoutOption(PROVIDER_STOP_SESSION_TIMEOUT),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("failed to retire a timed-out provider session start", {
                      threadId,
                      provider: input.provider,
                      cause: Cause.pretty(cause),
                    }),
                  ),
                );
                return yield* toValidationError(
                  "ProviderService.startSession",
                  `Provider '${input.provider}' did not finish starting within ${Duration.toMillis(
                    PROVIDER_START_SESSION_TIMEOUT,
                  )}ms for thread '${threadId}'.`,
                );
              }
              const { session, staleSessionFallbackOccurred } = started.value;
              startupLifecycle.transition("ready");
              replacementStarted = true;
              const nativeResumeAttempted = hasResumeCursor(effectiveResumeCursor);
              const nativeResumeSucceeded =
                nativeResumeAttempted && !staleSessionFallbackOccurred
                  ? (adapter.didResumeSession?.(resolvedAdapterStartInput, session) ?? true)
                  : false;
              const priorTranscriptBootstrapPending =
                persistedPriorTranscriptBootstrapPending ||
                staleSessionFallbackOccurred ||
                abandonsOtherProviderContinuation ||
                freshContinuation ||
                ((nativeResumeAttempted ||
                  outcomeOptions?.registerPriorTranscriptBootstrapOnFreshStart === true) &&
                  !nativeResumeSucceeded);

              if (session.provider !== adapter.provider) {
                return yield* toValidationError(
                  "ProviderService.startSession",
                  `Adapter/provider mismatch: requested '${adapter.provider}', received '${session.provider}'.`,
                );
              }
              const sessionWithInstance: ProviderSession = {
                ...session,
                providerInstanceId: resolved.instance.instanceId,
                ...(freshContinuation && session.resumeCursor === undefined
                  ? { resumeCursor: null }
                  : {}),
              };

              yield* deps.withBindingWriteLock(
                threadId,
                deps.upsertSessionBinding(sessionWithInstance, threadId, {
                  modelSelection: resolved.modelSelection,
                  providerOptions: effectiveProviderOptions,
                  providerInstanceId: resolved.instance.instanceId,
                  enableComputerControl: effectiveComputerControl,
                  autoApproveQooqiTools: effectiveAutoApproveQooqiTools,
                  additionalDirectories: input.additionalDirectories ?? [],
                  lifecycleGeneration: lease.generation,
                  launchOptionsAuthoritative: true,
                  ...(codexImportHome ? { codexImportHome } : {}),
                  runtimePayload: {
                    [AGENT_GATEWAY_CREDENTIAL_ROTATION_REQUIRED]: false,
                    ...(effectiveComputerControl ? { enableComputerControl: true } : {}),
                    [PRIOR_TRANSCRIPT_BOOTSTRAP_PENDING]: priorTranscriptBootstrapPending,
                  },
                }),
              );
              lease.commit();
              startupLifecycle.transition("running");
              const startupSnapshot = startupLifecycle.snapshot();
              yield* Effect.logDebug("provider.session.started", {
                threadId,
                provider: resolved.instance.driver,
                startup: startupSnapshot,
                startupDurationsMs: startupPhaseDurations(startupSnapshot),
              });
              if (replacementFence !== undefined) {
                deps.releaseProviderInterruptionFence(threadId, replacementFence);
              }

              return {
                session: sessionWithInstance,
                nativeResumeAttempted,
                nativeResumeSucceeded,
                priorTranscriptBootstrapPending,
              };
            });

            if (!persistedBinding || bindingMatchesResolvedInstance) {
              return yield* startAndPersistReplacement;
            }

            const previousAdapter = yield* deps.getAdapterForBinding(persistedBinding);
            const previousSessionLive = yield* previousAdapter.hasSession(threadId);
            const previousSessionRetained = previousAdapter.hasRetainedSession
              ? yield* previousAdapter.hasRetainedSession(threadId)
              : previousSessionLive;
            if (!previousSessionRetained) {
              return yield* startAndPersistReplacement;
            }

            const previousGeneration = persistedBinding.lifecycleGeneration ?? "legacy";
            const previousModelSelection = readPersistedModelSelection(
              persistedBinding.runtimePayload,
            );
            let previousProviderOptions = readPersistedProviderOptions(
              persistedBinding.runtimePayload,
            );
            const previousImportHome = codexImportHomeForBinding(persistedBinding);
            const previousContinuationIdentity = readPersistedContinuationIdentity(
              persistedBinding.runtimePayload,
            );
            const previousCodexGeneration = codexSharedContinuationGeneration(
              previousContinuationIdentity,
            );
            if (previousSessionLive && previousImportHome) {
              const operation = "ProviderService.startSession";
              previousProviderOptions = yield* Effect.gen(function* () {
                const previousResolved = yield* resolveLaunchProviderInstance(deps.serverSettings, {
                  operation,
                  provider: "codex",
                  providerInstanceId: providerInstanceIdFromBinding(persistedBinding),
                  modelSelection: previousModelSelection,
                  providerOptions: previousProviderOptions,
                });
                if (
                  !persistedLaunchMatchesExactly({
                    binding: persistedBinding,
                    provider: "codex",
                    providerInstanceId: previousResolved.instance.instanceId,
                    providerOptions: previousResolved.providerOptions,
                    credentialsFingerprintKey: deps.credentialsFingerprintKey,
                  })
                ) {
                  return yield* toValidationError(
                    operation,
                    "The imported Codex runtime's account settings changed. Restore the account settings before switching providers.",
                  );
                }
                yield* prepareContinuationIdentityForCompatibility({
                  operation,
                  provider: "codex",
                  providerOptions: previousResolved.providerOptions,
                  persistedIdentity: previousContinuationIdentity,
                  codexImportHome: previousImportHome,
                });
                return previousResolved.providerOptions;
              }).pipe(
                Effect.onExit((exit) =>
                  Exit.isFailure(exit)
                    ? Effect.sync(() => deps.scheduleRuntimeIdleStop(threadId))
                    : Effect.void,
                ),
              );
            }
            const previousProviderCredentialsFingerprint = readPersistedCredentialsFingerprint(
              persistedBinding.runtimePayload,
            );
            const previousComputerControl = readPersistedComputerControl(
              persistedBinding.runtimePayload,
            );
            const previousAutoApproveQooqiTools = readPersistedAutoApproveQooqiTools(
              persistedBinding.runtimePayload,
            );
            const previousAdditionalDirectories = readPersistedAdditionalDirectories(
              persistedBinding.runtimePayload,
            );
            const restoredComputerControl = input.enableComputerControl ?? previousComputerControl;
            const restoredAutoApproveQooqiTools =
              input.autoApproveQooqiTools ?? previousAutoApproveQooqiTools;
            const previousCwd = readPersistedCwd(persistedBinding.runtimePayload);
            yield* previousAdapter.stopSession(threadId);

            return yield* startAndPersistReplacement.pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit)
                  ? Effect.void
                  : Effect.gen(function* () {
                      if (replacementStarted) {
                        yield* adapter.stopSession(threadId);
                      }
                      if (!previousSessionLive) return;
                      const restored = yield* previousAdapter.startSession({
                        ...(retiredSession?.backgroundCompactionEnabled
                          ? { backgroundCompactionEnabled: true }
                          : {}),
                        ...(previousImportHome ? { codexImportHome: previousImportHome } : {}),
                        ...(previousImportHome && previousCodexGeneration
                          ? { expectedCodexContinuationGeneration: previousCodexGeneration }
                          : {}),
                        threadId,
                        provider: persistedBinding.provider,
                        ...(persistedProviderInstanceId
                          ? { providerInstanceId: persistedProviderInstanceId }
                          : {}),
                        lifecycleGeneration: previousGeneration,
                        runtimeMode: persistedBinding.runtimeMode ?? "full-access",
                        ...(previousCwd !== undefined ? { cwd: previousCwd } : {}),
                        ...(previousModelSelection !== undefined
                          ? { modelSelection: previousModelSelection }
                          : {}),
                        ...(previousProviderOptions !== undefined
                          ? { providerOptions: previousProviderOptions }
                          : {}),
                        ...(restoredComputerControl ? { enableComputerControl: true } : {}),
                        ...(restoredAutoApproveQooqiTools ? { autoApproveQooqiTools: true } : {}),
                        ...(previousAdditionalDirectories.length > 0
                          ? { additionalDirectories: previousAdditionalDirectories }
                          : {}),
                        ...(persistedBinding.resumeCursor !== undefined
                          ? { resumeCursor: persistedBinding.resumeCursor }
                          : {}),
                      });
                      if (restored.provider !== previousAdapter.provider) {
                        return yield* toValidationError(
                          "ProviderService.startSession",
                          `Adapter/provider mismatch while restoring '${previousAdapter.provider}': received '${restored.provider}'.`,
                        );
                      }
                      const restoredWithInstance: ProviderSession = {
                        ...restored,
                        ...(persistedProviderInstanceId
                          ? { providerInstanceId: persistedProviderInstanceId }
                          : {}),
                      };
                      yield* deps.withBindingWriteLock(
                        threadId,
                        deps.upsertSessionBinding(restoredWithInstance, threadId, {
                          lifecycleGeneration: previousGeneration,
                          modelSelection: previousModelSelection,
                          providerOptions: previousProviderOptions,
                          ...(previousImportHome ? { codexImportHome: previousImportHome } : {}),
                          enableComputerControl: restoredComputerControl,
                          autoApproveQooqiTools: restoredAutoApproveQooqiTools,
                          additionalDirectories: previousAdditionalDirectories,
                          runtimePayload: {
                            ...(previousImportHome && previousContinuationIdentity
                              ? { continuationIdentity: previousContinuationIdentity }
                              : {}),
                            providerOptionsCredentialsFingerprint:
                              previousProviderCredentialsFingerprint ?? null,
                          },
                        }),
                      );
                      lease.adopt(previousGeneration);
                    }),
              ),
            );
          }),
        prepareReplacement,
      );
    });

  const startSession: ProviderServiceShape["startSession"] = (threadId, input) =>
    startSessionWithOutcome(threadId, input).pipe(Effect.map(({ session }) => session));

  const completePriorTranscriptBootstrap: NonNullable<
    ProviderServiceShape["completePriorTranscriptBootstrap"]
  > = (rawInput) =>
    Effect.gen(function* () {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.completePriorTranscriptBootstrap",
        schema: CompletePriorTranscriptBootstrapInput,
        payload: rawInput,
      });
      yield* deps.withBindingWriteLock(
        input.threadId,
        Effect.gen(function* () {
          const binding = Option.getOrUndefined(yield* deps.directory.getBinding(input.threadId));
          if (!binding) {
            return;
          }
          if (
            input.expectedLifecycleGeneration !== undefined &&
            binding.lifecycleGeneration !== input.expectedLifecycleGeneration
          ) {
            return yield* toValidationError(
              "ProviderService.completePriorTranscriptBootstrap",
              "Cannot complete transcript recovery from a replaced provider session.",
            );
          }
          yield* deps.directory.upsert({
            threadId: input.threadId,
            provider: binding.provider,
            providerInstanceId: binding.providerInstanceId,
            runtimePayload: {
              [PRIOR_TRANSCRIPT_BOOTSTRAP_PENDING]: false,
            },
          });
        }),
      );
    });

  const forkThread: NonNullable<ProviderServiceShape["forkThread"]> = (rawInput) =>
    Effect.gen(function* () {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.forkThread",
        schema: ProviderForkThreadInput,
        payload: rawInput,
      });

      const existingTargetBinding = Option.getOrUndefined(
        yield* deps.directory.getBinding(input.threadId),
      );
      if (existingTargetBinding) {
        const existingTargetPayload = runtimePayloadRecord(existingTargetBinding.runtimePayload);
        if (
          existingTargetPayload.lastRuntimeEvent === "provider.thread.forked" &&
          hasResumeCursor(existingTargetBinding.resumeCursor)
        ) {
          return {
            threadId: input.threadId,
            resumeCursor: existingTargetBinding.resumeCursor,
          };
        }
        return null;
      }

      const sourceBinding = Option.getOrUndefined(
        yield* deps.directory.getBinding(input.sourceThreadId),
      );
      if (!sourceBinding) {
        return null;
      }

      const sourcePayloadProviderInstanceId = readPersistedProviderInstanceId(
        sourceBinding.runtimePayload,
      );
      const sourceBoundProviderInstanceId = providerInstanceIdFromBinding(sourceBinding);
      const requestedProviderInstanceId = input.modelSelection
        ? resolveModelSelectionInstanceId(input.modelSelection)
        : undefined;
      const sourceProviderInstanceId = requestedProviderInstanceId ?? sourceBoundProviderInstanceId;
      const hasSourceProviderInstanceBinding = bindingHasExplicitProviderInstance({
        binding: sourceBinding,
        persistedPayloadProviderInstanceId: sourcePayloadProviderInstanceId,
        persistedModelSelection: input.modelSelection,
      });
      const sourcePersistedProviderOptions = readPersistedProviderOptions(
        sourceBinding.runtimePayload,
      );
      const usesPersistedSourceOptions =
        input.providerOptions === undefined &&
        !hasSourceProviderInstanceBinding &&
        sourcePersistedProviderOptions !== undefined;
      const resolvedSource = yield* resolveLaunchProviderInstance(deps.serverSettings, {
        operation: "ProviderService.forkThread",
        providerInstanceId: sourceProviderInstanceId,
        ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
        providerOptions:
          input.providerOptions ??
          (hasSourceProviderInstanceBinding ? undefined : sourcePersistedProviderOptions),
        ...(usesPersistedSourceOptions ? { providerOptionsPrecedence: "caller" as const } : {}),
      });
      if (resolvedSource.instance.driver !== sourceBinding.provider) {
        yield* Effect.logInfo(
          "provider native fork skipped because requested instance uses another provider",
          {
            sourceThreadId: input.sourceThreadId,
            threadId: input.threadId,
            sourceProvider: sourceBinding.provider,
            sourceProviderInstanceId: sourceBoundProviderInstanceId,
            requestedProvider: resolvedSource.instance.driver,
            requestedProviderInstanceId: resolvedSource.instance.instanceId,
          },
        );
        return null;
      }
      const effectiveProviderOptions = resolvedSource.providerOptions;
      if (
        sourceBinding.provider === "codex" &&
        ((yield* isMateCoordinator(input.sourceThreadId, "ProviderService.forkThread")) ||
          (yield* isMateCoordinator(input.threadId, "ProviderService.forkThread")))
      ) {
        return null;
      }
      const codexImportHome = codexImportHomeForBinding(sourceBinding);
      const hasSourceResumeCursor = hasResumeCursor(sourceBinding.resumeCursor);
      const currentContinuationIdentity = hasSourceResumeCursor
        ? yield* prepareContinuationIdentityForCompatibility({
            operation: "ProviderService.forkThread",
            provider: resolvedSource.instance.driver,
            providerOptions: effectiveProviderOptions,
            persistedIdentity: readPersistedContinuationIdentity(sourceBinding.runtimePayload),
            ...(codexImportHome ? { codexImportHome } : {}),
          })
        : undefined;
      const canReuseSourceResumeCursor =
        hasSourceResumeCursor &&
        persistedContinuationMatchesLaunch({
          binding: sourceBinding,
          provider: resolvedSource.instance.driver,
          providerInstanceId: resolvedSource.instance.instanceId,
          providerOptions: effectiveProviderOptions,
          credentialsFingerprintKey: deps.credentialsFingerprintKey,
          currentIdentity: currentContinuationIdentity,
        });
      const expectedCodexContinuationGeneration = canReuseSourceResumeCursor
        ? codexSharedContinuationGeneration(currentContinuationIdentity)
        : undefined;
      if (
        canReuseSourceResumeCursor &&
        resolvedSource.instance.driver === "codex" &&
        expectedCodexContinuationGeneration === undefined
      ) {
        yield* Effect.logInfo(
          "provider native fork skipped because source continuation has no verified generation",
          {
            sourceThreadId: input.sourceThreadId,
            threadId: input.threadId,
            sourceProviderInstanceId: sourceBoundProviderInstanceId,
            requestedProviderInstanceId: resolvedSource.instance.instanceId,
          },
        );
        return null;
      }
      if (
        resolvedSource.instance.instanceId !== sourceBoundProviderInstanceId &&
        !canReuseSourceResumeCursor
      ) {
        yield* Effect.logInfo(
          "provider native fork skipped because requested instance cannot reuse source continuation",
          {
            sourceThreadId: input.sourceThreadId,
            threadId: input.threadId,
            sourceProviderInstanceId: sourceBoundProviderInstanceId,
            requestedProviderInstanceId: resolvedSource.instance.instanceId,
          },
        );
        return null;
      }
      if (
        hasSourceResumeCursor &&
        providerUsesProtectedNativeContinuation(resolvedSource.instance.driver) &&
        !canReuseSourceResumeCursor
      ) {
        yield* Effect.logInfo(
          "provider native fork skipped because source continuation storage is incompatible",
          {
            sourceThreadId: input.sourceThreadId,
            threadId: input.threadId,
            sourceProviderInstanceId: sourceBoundProviderInstanceId,
            requestedProviderInstanceId: resolvedSource.instance.instanceId,
          },
        );
        return null;
      }
      const sourceCwd = readPersistedCwd(sourceBinding.runtimePayload);
      const targetCwd = input.cwd ?? sourceCwd;
      yield* validateAutoRuntimeMode(
        "ProviderService.forkThread",
        resolvedSource.instance.driver,
        input.runtimeMode,
      );

      const adapter = yield* deps.getAdapterForInstance(resolvedSource.instance);
      if (!adapter.forkThread) {
        return null;
      }
      if (
        input.throughTurnId !== undefined &&
        adapter.capabilities.supportsForkThroughTurn !== true
      ) {
        yield* Effect.logInfo(
          "provider native fork skipped because the provider cannot fork at an earlier turn",
          {
            sourceThreadId: input.sourceThreadId,
            threadId: input.threadId,
            provider: resolvedSource.instance.driver,
            throughTurnId: input.throughTurnId,
          },
        );
        return null;
      }

      const forked = yield* adapter
        .forkThread({
          ...input,
          ...resolvedSource.compactionOptions,
          threadId: input.threadId,
          sourceThreadId: input.sourceThreadId,
          ...(resolvedSource.modelSelection !== undefined
            ? { modelSelection: resolvedSource.modelSelection }
            : {}),
          ...(effectiveProviderOptions !== undefined
            ? { providerOptions: effectiveProviderOptions }
            : {}),
          ...(canReuseSourceResumeCursor ? { sourceResumeCursor: sourceBinding.resumeCursor } : {}),
          ...(codexImportHome ? { codexImportHome } : {}),
          ...(expectedCodexContinuationGeneration ? { expectedCodexContinuationGeneration } : {}),
          ...(sourceCwd ? { sourceCwd } : {}),
          runtimeMode: input.runtimeMode,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("provider native fork failed; falling back", {
              sourceThreadId: input.sourceThreadId,
              targetThreadId: input.threadId,
              cause: error instanceof Error ? error.message : String(error),
            }).pipe(Effect.as(null)),
          ),
        );
      if (!forked) {
        return null;
      }

      const forkedSession = (yield* adapter.listSessions()).find(
        (session) => session.threadId === input.threadId,
      );
      // Write the fork binding under the coordinator, or it lands on the "legacy" generation and later adoption diverges from the runtime's.
      yield* deps.lifecycle.run(input.threadId, (lease) =>
        Effect.gen(function* () {
          if (forkedSession) {
            const forkedSessionWithInstance: ProviderSession = {
              ...forkedSession,
              providerInstanceId: resolvedSource.instance.instanceId,
            };
            yield* deps.upsertSessionBinding(forkedSessionWithInstance, input.threadId, {
              lifecycleGeneration: lease.generation,
              providerInstanceId: resolvedSource.instance.instanceId,
              ...(resolvedSource.modelSelection !== undefined
                ? { modelSelection: resolvedSource.modelSelection }
                : {}),
              ...(effectiveProviderOptions !== undefined
                ? { providerOptions: effectiveProviderOptions }
                : {}),
              ...(input.enableComputerControl ? { enableComputerControl: true } : {}),
              ...(input.autoApproveQooqiTools ? { autoApproveQooqiTools: true } : {}),
              additionalDirectories: input.additionalDirectories ?? [],
              lastRuntimeEvent: "provider.thread.forked",
              lastRuntimeEventAt: new Date().toISOString(),
              launchOptionsAuthoritative: true,
              ...(codexImportHome ? { codexImportHome } : {}),
            });
          } else {
            const forkedAt = new Date().toISOString();
            const stoppedForkSession: ProviderSession = {
              threadId: input.threadId,
              provider: adapter.provider,
              providerInstanceId: resolvedSource.instance.instanceId,
              runtimeMode: input.runtimeMode,
              status: "closed",
              ...(targetCwd ? { cwd: targetCwd } : {}),
              ...(resolvedSource.modelSelection?.model
                ? { model: resolvedSource.modelSelection.model }
                : {}),
              ...(forked.resumeCursor !== undefined ? { resumeCursor: forked.resumeCursor } : {}),
              createdAt: forkedAt,
              updatedAt: forkedAt,
            };
            yield* deps.upsertSessionBinding(stoppedForkSession, input.threadId, {
              lifecycleGeneration: lease.generation,
              providerInstanceId: resolvedSource.instance.instanceId,
              ...(resolvedSource.modelSelection !== undefined
                ? { modelSelection: resolvedSource.modelSelection }
                : {}),
              ...(effectiveProviderOptions !== undefined
                ? { providerOptions: effectiveProviderOptions }
                : {}),
              ...(input.enableComputerControl ? { enableComputerControl: true } : {}),
              lastRuntimeEvent: "provider.thread.forked",
              lastRuntimeEventAt: forkedAt,
              launchOptionsAuthoritative: true,
              ...(codexImportHome ? { codexImportHome } : {}),
            });
          }
          lease.commit();
        }),
      );
      return forked;
    });

  const importExternalThread: NonNullable<ProviderServiceShape["importExternalThread"]> = (
    rawInput,
  ) =>
    Effect.gen(function* () {
      const operation = "ProviderService.importExternalThread";
      const input = yield* decodeInputOrValidationError({
        operation,
        schema: ImportExternalThreadInput,
        payload: rawInput,
      });
      if (input.modelSelection.provider !== input.provider) {
        return yield* toValidationError(operation, "Import model and source provider must match.");
      }
      yield* ensureProviderEnabled(input.provider, operation);
      yield* validateAutoRuntimeMode(operation, input.provider, input.runtimeMode);
      yield* deps.waitForCurrentInterruptionFence(input.threadId);
      deps.clearRuntimeIdleTimer(input.threadId);
      yield* deps.waitForRuntimeIdleStop(input.threadId);
      const requestedInstanceId = resolveModelSelectionInstanceId(input.modelSelection);
      const requestedSourceInstanceId = input.sourceProviderInstanceId ?? requestedInstanceId;
      if (requestedSourceInstanceId !== requestedInstanceId && input.provider !== "claudeAgent") {
        return yield* toValidationError(
          operation,
          "Only a Claude conversation can be copied from another account's store.",
        );
      }
      return yield* deps.lifecycle.run(input.threadId, (lease) =>
        Effect.gen(function* () {
          const binding = Option.getOrUndefined(yield* deps.directory.getBinding(input.threadId));
          if (binding) {
            const payload = runtimePayloadRecord(binding.runtimePayload);
            const boundInstanceId = providerInstanceIdFromBinding(binding);
            const recordedSourceInstanceId =
              typeof payload.importSourceProviderInstanceId === "string"
                ? payload.importSourceProviderInstanceId
                : boundInstanceId;
            if (
              binding.provider === input.provider &&
              boundInstanceId === requestedInstanceId &&
              recordedSourceInstanceId === requestedSourceInstanceId &&
              payload.importExternalThreadId === input.externalThreadId &&
              payload.importSourceCwd === input.sourceCwd &&
              hasResumeCursor(binding.resumeCursor)
            ) {
              lease.adopt(binding.lifecycleGeneration ?? "legacy");
              const identity = parseCodexSharedContinuationIdentity(
                readPersistedContinuationIdentity(binding.runtimePayload),
              );
              return {
                threadId: input.threadId,
                resumeCursor: binding.resumeCursor,
                ...(identity?.version === 2 && identity.privateImport
                  ? { codexImportGeneration: identity.generation }
                  : {}),
              };
            }
            return yield* toValidationError(
              operation,
              "The target conversation already has a different provider binding.",
            );
          }
          yield* ensureProviderEnabled(input.provider, operation);
          const codexImportHome =
            input.provider === "codex" ? deps.options?.codexImportHome : undefined;
          if (input.provider === "codex" && (!codexImportHome || !input.codexImportSource)) {
            return yield* toValidationError(
              operation,
              "Qooqi's Codex import storage or the selected rollout is unavailable.",
            );
          }
          const resolved = yield* resolveLaunchProviderInstance(deps.serverSettings, {
            operation,
            provider: input.provider,
            providerInstanceId: resolveModelSelectionInstanceId(input.modelSelection),
            modelSelection: input.modelSelection,
            ...(input.providerOptions !== undefined
              ? { providerOptions: input.providerOptions }
              : {}),
          });
          const importModelSelection = resolved.modelSelection ?? input.modelSelection;
          const importProviderOptions = resolved.providerOptions;
          const importSource =
            requestedSourceInstanceId === resolved.instance.instanceId
              ? undefined
              : yield* resolveLaunchProviderInstance(deps.serverSettings, {
                  operation,
                  provider: input.provider,
                  providerInstanceId: requestedSourceInstanceId,
                  allowDisabled: true,
                }).pipe(
                  Effect.map((source) => ({
                    providerInstanceId: source.instance.instanceId,
                    providerOptions: source.providerOptions,
                  })),
                );
          const adapter = yield* deps.getAdapterForInstance(resolved.instance);
          if (!adapter.forkThread) {
            return yield* toValidationError(
              operation,
              "This provider cannot copy native conversations.",
            );
          }
          yield* adapter.stopSession(input.threadId);
          const importContinuationIdentity = yield* Effect.tryPromise({
            try: () =>
              prepareProviderContinuationIdentityForImport(
                input.provider,
                importProviderOptions,
                codexImportHome,
              ),
            catch: (cause) =>
              toValidationError(
                operation,
                cause instanceof Error
                  ? cause.message
                  : "Provider continuation storage could not be prepared safely.",
                cause,
              ),
          });
          const expectedCodexContinuationGeneration = codexSharedContinuationGeneration(
            importContinuationIdentity,
          );
          if (input.provider === "codex" && expectedCodexContinuationGeneration === undefined) {
            return yield* toValidationError(
              operation,
              "The Codex import source has no verified continuation generation.",
            );
          }
          return yield* Effect.gen(function* () {
            const forkedOption = yield* adapter.forkThread!({
              ...resolved.compactionOptions,
              threadId: input.threadId,
              sourceThreadId: ThreadId.makeUnsafe(input.externalThreadId),
              sourceResumeCursor:
                input.provider === "codex"
                  ? { threadId: input.externalThreadId }
                  : { resume: input.externalThreadId },
              sourceCwd: input.sourceCwd,
              ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
              modelSelection: importModelSelection,
              runtimeMode: input.runtimeMode,
              ...(importProviderOptions !== undefined
                ? { providerOptions: importProviderOptions }
                : {}),
              providerInstanceId: resolved.instance.instanceId,
              lifecycleGeneration: lease.generation,
              ...(expectedCodexContinuationGeneration
                ? { expectedCodexContinuationGeneration }
                : {}),
              ...(importSource ? { importSource } : {}),
              ...(codexImportHome ? { codexImportHome } : {}),
              ...(input.codexImportSource ? { codexImportSource: input.codexImportSource } : {}),
              requireCompletedSource: true,
            }).pipe(Effect.timeoutOption(PROVIDER_START_SESSION_TIMEOUT));
            if (Option.isNone(forkedOption)) {
              return yield* toValidationError(operation, "The native conversation copy timed out.");
            }
            const forked = forkedOption.value;
            const nativeCopyId = runtimePayloadRecord(forked.resumeCursor)[
              input.provider === "codex" ? "threadId" : "resume"
            ];
            if (
              forked.threadId !== input.threadId ||
              typeof nativeCopyId !== "string" ||
              nativeCopyId.length === 0 ||
              nativeCopyId === input.externalThreadId
            ) {
              return yield* toValidationError(
                operation,
                "The provider returned an invalid conversation copy.",
              );
            }
            const session = (yield* adapter.listSessions()).find(
              (candidate) => candidate.threadId === input.threadId,
            );
            if (session && session.provider !== input.provider) {
              return yield* toValidationError(
                operation,
                "The copied session belongs to a different provider.",
              );
            }
            const runtimePayload = {
              importExternalThreadId: input.externalThreadId,
              importSourceCwd: input.sourceCwd,
              ...(importSource
                ? { importSourceProviderInstanceId: importSource.providerInstanceId }
                : {}),
              cwd: input.cwd ?? input.sourceCwd,
              modelSelection: importModelSelection,
              model: importModelSelection.model,
              providerInstanceId: resolved.instance.instanceId,
              providerOptions:
                importProviderOptions !== undefined
                  ? redactProviderOptionsForPersistence(importProviderOptions)
                  : null,
              providerOptionsCredentialsFingerprint:
                credentialsFingerprintForProvider(
                  input.provider,
                  importProviderOptions,
                  deps.credentialsFingerprintKey,
                ) ?? null,
              continuationIdentity: importContinuationIdentity ?? null,
              activeTurnId: null,
              lastError: null,
              lastRuntimeEvent: "provider.thread.imported",
              lastRuntimeEventAt: new Date().toISOString(),
            };
            yield* deps.withBindingWriteLock(
              input.threadId,
              deps.directory.upsert({
                threadId: input.threadId,
                provider: input.provider,
                providerInstanceId: resolved.instance.instanceId,
                runtimeMode: input.runtimeMode,
                status: session ? toRuntimeStatus(session) : "stopped",
                lifecycleGeneration: lease.generation,
                resumeCursor: forked.resumeCursor,
                runtimePayload,
              }),
            );
            lease.commit();
            return {
              ...forked,
              ...(codexImportHome && expectedCodexContinuationGeneration
                ? { codexImportGeneration: expectedCodexContinuationGeneration }
                : {}),
            };
          }).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Effect.void
                : adapter.stopSession(input.threadId).pipe(
                    Effect.timeoutOption(PROVIDER_STOP_SESSION_TIMEOUT),
                    Effect.flatMap((stopped) =>
                      Option.isSome(stopped)
                        ? Effect.void
                        : Effect.fail(
                            toValidationError(
                              operation,
                              "The failed import runtime did not finish stopping.",
                            ),
                          ),
                    ),
                  ),
            ),
          );
        }),
      );
    });

  const draftPrewarmGate = Semaphore.makeUnsafe(1);
  let draftPrewarmHolder:
    | {
        readonly threadId: ThreadIdType;
        readonly instanceId: ProviderInstanceId;
        readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
      }
    | undefined;

  const releaseDraftPrewarmHolder = (
    keep?: Pick<NonNullable<typeof draftPrewarmHolder>, "threadId" | "instanceId">,
  ) =>
    Effect.suspend(() => {
      const holder = draftPrewarmHolder;
      if (
        !holder ||
        (keep !== undefined &&
          holder.threadId === keep.threadId &&
          holder.instanceId === keep.instanceId)
      ) {
        return Effect.void;
      }
      draftPrewarmHolder = undefined;
      return holder.adapter.releasePrewarmedSession?.(holder.threadId) ?? Effect.void;
    }).pipe(Effect.uninterruptible);

  const releaseDraftPrewarm: NonNullable<ProviderServiceShape["releaseDraftPrewarm"]> = (
    threadId,
  ) =>
    draftPrewarmGate.withPermit(
      Effect.suspend(() =>
        draftPrewarmHolder?.threadId === threadId ? releaseDraftPrewarmHolder() : Effect.void,
      ),
    );

  const prewarmDraftSession: NonNullable<ProviderServiceShape["prewarmDraftSession"]> = (
    threadId,
    rawInput,
  ) =>
    Effect.gen(function* () {
      const operation = "ProviderService.prewarmDraftSession";
      const parsed = yield* decodeInputOrValidationError({
        operation,
        schema: ProviderSessionStartInput,
        payload: rawInput,
      });
      const provider = parsed.provider ?? parsed.modelSelection?.provider;
      if (
        provider === undefined ||
        !Schema.is(ProviderKind)(provider) ||
        parsed.resumeCursor !== undefined ||
        Option.isSome(yield* deps.directory.getBinding(threadId)) ||
        (yield* findLiveSession(threadId)) !== null
      ) {
        yield* releaseDraftPrewarm(threadId);
        return false;
      }
      yield* ensureProviderEnabled(provider, operation);
      const resolved = yield* resolveLaunchProviderInstance(deps.serverSettings, {
        operation,
        provider: parsed.provider,
        providerInstanceId:
          parsed.providerInstanceId ?? parsed.modelSelection?.instanceId ?? provider,
        ...(parsed.modelSelection ? { modelSelection: parsed.modelSelection } : {}),
        ...(parsed.providerOptions ? { providerOptions: parsed.providerOptions } : {}),
      });
      const adapter = yield* deps.getAdapterForInstance(resolved.instance);
      const { instanceId, driver } = resolved.instance;
      return yield* draftPrewarmGate.withPermit(
        Effect.gen(function* () {
          yield* releaseDraftPrewarmHolder({ threadId, instanceId });
          if (!adapter.prewarmSession) return false;
          yield* ensureProviderEnabled(adapter.provider, operation);
          yield* validateAutoRuntimeMode(operation, adapter.provider, parsed.runtimeMode);
          draftPrewarmHolder = { threadId, instanceId, adapter };
          return yield* adapter.prewarmSession({
            ...parsed,
            ...resolved.compactionOptions,
            ...(driver === "claudeAgent" ? { interactiveChat: {} } : {}),
            threadId,
            provider: driver,
            providerInstanceId: instanceId,
            enableComputerControl: parsed.enableComputerControl ?? false,
            autoApproveQooqiTools: parsed.autoApproveQooqiTools ?? false,
            ...(resolved.modelSelection !== undefined
              ? { modelSelection: resolved.modelSelection }
              : {}),
            ...(resolved.providerOptions !== undefined
              ? { providerOptions: resolved.providerOptions }
              : {}),
          });
        }),
      );
    });

  const prewarmsInFlight = new Set<ThreadIdType>();
  const prewarmSession: NonNullable<ProviderServiceShape["prewarmSession"]> = (input) =>
    Effect.suspend(() => {
      if (prewarmsInFlight.has(input.threadId)) return Effect.succeed(false);
      prewarmsInFlight.add(input.threadId);
      return Effect.gen(function* () {
        const binding = Option.getOrUndefined(yield* deps.directory.getBinding(input.threadId));
        if (
          !binding ||
          !hasResumeCursor(binding.resumeCursor) ||
          runtimeActiveTurnId(binding.runtimePayload) !== undefined
        ) {
          return false;
        }
        return yield* deps.runIdleSensitiveProviderWork(
          input.threadId,
          Effect.gen(function* () {
            if ((yield* findLiveSession(input.threadId)) !== null) return false;
            yield* resolveRoutableSession({
              threadId: input.threadId,
              operation: "ProviderService.prewarmSession",
              allowRecovery: true,
              interactiveChat: input.projectRoot ? { projectRoot: input.projectRoot } : {},
            });
            return true;
          }),
          { scheduleIdleStopOnSuccess: true },
        );
      }).pipe(Effect.ensuring(Effect.sync(() => prewarmsInFlight.delete(input.threadId))));
    }).pipe(
      (work) => deps.withProviderWork("ProviderService.prewarmSession", work),
      Effect.forkIn(deps.runtimeEventProducerScope),
      Effect.flatMap(Fiber.join),
    );

  return {
    codexImportHomeForBinding,
    isMateCoordinator,
    ensureProviderEnabled,
    providerInstanceExists,
    recoverSessionForThread,
    scheduleRetiredGatewaySessionRecovery,
    findLiveSession,
    findRetainedAdapter,
    stopStaleSessionsForThread,
    resolveRoutableSession,
    startSessionWithOutcome,
    startSession,
    completePriorTranscriptBootstrap,
    forkThread,
    importExternalThread,
    releaseDraftPrewarm,
    prewarmDraftSession,
    prewarmSession,
  };
}
