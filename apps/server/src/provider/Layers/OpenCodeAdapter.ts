import { randomUUID } from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import {
  type ProviderComposerCapabilities,
  type ProviderRuntimeEvent,
  type ProviderSession,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Ref,
  Scope,
  Stream,
} from "effect";
import * as Semaphore from "effect/Semaphore";

import { takeQooqiHarnessPolicyForProviderSession } from "../../agentGateway/harnessPolicy.ts";
import {
  acquireAgentGatewaySessionLease,
  withAgentGatewayTurnCancellation,
} from "../../agentGateway/sessionLease.ts";
import { AgentGatewayCredentials } from "../../agentGateway/Services/AgentGatewayCredentials.ts";
import { ServerConfig } from "../../config.ts";
import { buildOpenCodeModelContextLimitMap } from "../OpenCodeDiscovery.ts";
import { OpenCodeAdapter, type OpenCodeAdapterShape } from "../Services/OpenCodeAdapter.ts";
import { PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY } from "../Services/ProviderAdapter.ts";
import { appendFileAttachmentsPromptBlock } from "../attachmentProjection.ts";
import { ProviderAdapterRequestError, ProviderAdapterValidationError } from "../Errors.ts";
import {
  abortOpenCodeNativeSession,
  appendOpenCodeAssistantTextDelta,
  buildOpenCodeResumeCursor,
  buildProviderEventBase,
  clearActiveTurnState,
  ensureSessionContext,
  extractHarnessPolicyDelivery,
  extractResumeCwd,
  extractResumeSessionId,
  failOnAnyOpenCodeExitFailure,
  flattenOpenCodeCliModels,
  flattenOpenCodeModels,
  installOpenCodeGatewayMcp,
  isMatchingHarnessPolicyDelivery,
  isOpenCodeNativeAbortError,
  isOpenCodeNativeAbortTargetUnreachableFrom,
  isOpenCodeServerTeardownError,
  mapPermissionDecision,
  markOpenCodeHarnessPolicyDelivered,
  normalizeOpenCodeTokenUsage,
  nowIso,
  OPENCODE_ADAPTER_CONFIG,
  OPENCODE_NATIVE_ABORT_TIMEOUT_MS,
  OPENCODE_PERMISSION_REPLY_ACK_DELAYS_MS,
  OPENCODE_PROMPT_SUBMISSION_INLINE_WAIT_MS,
  OPENCODE_SHELL_LOOKUP_CONCURRENCY,
  type OpenCodeAdapterLiveOptions,
  type OpenCodeNativeAbortState,
  type OpenCodeProcessErrorOptions,
  type OpenCodeSessionContext,
  openCodeDiscoveryEnvironmentKey,
  openCodeNativeAbortDeadline,
  resolveOpenCodePermissionPolicyReply,
  resolveOpenCodeStartInstanceId,
  resolvePreferredOpenCodeModelProviders,
  retryPendingOpenCodeNativeAborts,
  serverPasswordForOpenCodeClient,
  toProcessError,
  toRequestError,
  updateProviderSession,
} from "../openCodeAdapterHelpers.ts";
import { createOpenCodeDiscoveryAndThreadOps } from "../openCodeDiscoveryAndThreadOps.ts";
import { createOpenCodeEventHandling } from "../openCodeEventHandling.ts";
import { OpenCodePartIndex } from "../openCodeMessageState.ts";
import { canUseDefaultOpenCodeServerPassword } from "../openCodeServerPassword.ts";
import { createOpenCodeTurnRecovery } from "../openCodeTurnRecovery.ts";
import { isOpenCodeV2Client } from "../openCodeV2Client.ts";
import {
  buildOpenCodePermissionRules,
  OpenCodeRuntime,
  OpenCodeRuntimeError,
  OpenCodeRuntimeLive,
  openCodeRuntimeErrorDetail,
  parseOpenCodeModelSlug,
  runOpenCodeSdk,
  toOpenCodeFileParts,
  toOpenCodePermissionReply,
  toOpenCodeQuestionAnswers,
} from "../opencodeRuntime.ts";
import { withProviderPlanModePrompt } from "../planMode.ts";
import { resolveProviderAttachmentPath } from "../providerAttachmentPaths.ts";
import { freshMappedRuntimeEvents } from "../providerRuntimeTextBatch.ts";
import { makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";

export {
  appendOpenCodeAssistantTextDelta,
  flattenOpenCodeCliModels,
  flattenOpenCodeModels,
  normalizeOpenCodeTokenUsage,
  type OpenCodeAdapterLiveOptions,
  resolveOpenCodePermissionPolicyReply,
  resolveOpenCodeStartInstanceId,
  resolvePreferredOpenCodeModelProviders,
};

export function makeOpenCodeAdapterLive(options?: OpenCodeAdapterLiveOptions) {
  const adapterConfig = options?.adapterConfig ?? OPENCODE_ADAPTER_CONFIG;
  return Layer.effect(
    OpenCodeAdapter,
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig;
      const openCodeRuntime = yield* OpenCodeRuntime;
      const agentGatewayCredentials = Option.getOrUndefined(
        yield* Effect.serviceOption(AgentGatewayCredentials),
      );
      const provider = adapterConfig.provider;
      const buildEventBase = (
        input: Omit<
          Parameters<typeof buildProviderEventBase>[0],
          "provider" | "runtimeEventSource"
        >,
      ) =>
        buildProviderEventBase({
          provider,
          runtimeEventSource: adapterConfig.runtimeEventSource,
          ...input,
        });
      const toAdapterRequestError = (cause: OpenCodeRuntimeError) =>
        toRequestError(provider, cause);
      const toAdapterProcessError = (
        threadId: ThreadId,
        primaryError: unknown,
        errorOptions?: OpenCodeProcessErrorOptions,
      ) => toProcessError(provider, threadId, primaryError, errorOptions);
      const ensureAdapterSessionContext = (threadId: ThreadId) =>
        ensureSessionContext(provider, sessions, threadId);
      const promptSubmissionInlineWaitMs =
        options?.promptSubmissionInlineWaitMs ?? OPENCODE_PROMPT_SUBMISSION_INLINE_WAIT_MS;
      const nativeAbortTimeoutMs =
        options?.nativeAbortTimeoutMs ?? OPENCODE_NATIVE_ABORT_TIMEOUT_MS;
      const permissionReplyAckDelaysMs =
        options?.permissionReplyAckDelaysMs?.filter(
          (delayMs) => Number.isFinite(delayMs) && delayMs > 0,
        ) ?? OPENCODE_PERMISSION_REPLY_ACK_DELAYS_MS;
      const prematureIdleCompletionGraceMs = options?.prematureIdleCompletionGraceMs ?? 10_000;
      const nativeEventLogger =
        options?.nativeEventLogger ??
        (options?.nativeEventLogPath !== undefined
          ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
              stream: "native",
            })
          : undefined);
      const managedNativeEventLogger =
        options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;
      const runtimeEvents = yield* Queue.bounded<ProviderRuntimeEvent>(
        options?.runtimeEventBufferCapacity ?? PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY,
      );
      const sessions = new Map<ThreadId, OpenCodeSessionContext>();
      const unconfirmedNativeAborts = new Set<OpenCodeNativeAbortState>();

      const emit = (context: OpenCodeSessionContext, event: ProviderRuntimeEvent) =>
        Queue.offer(runtimeEvents, {
          ...event,
          ...(context.subagentRefs
            ? {
                providerRefs: {
                  ...context.subagentRefs,
                  ...event.providerRefs,
                },
              }
            : {}),
          ...(context.session.providerInstanceId &&
          event.providerInstanceId !== context.session.providerInstanceId
            ? { providerInstanceId: context.session.providerInstanceId }
            : {}),
          ...(context.lifecycleGeneration !== undefined
            ? { lifecycleGeneration: context.lifecycleGeneration }
            : {}),
        }).pipe(Effect.asVoid);
      const writeNativeEvent = (
        threadId: ThreadId,
        event: {
          readonly observedAt: string;
          readonly event: Record<string, unknown>;
        },
      ) => (nativeEventLogger ? nativeEventLogger.write(event, threadId) : Effect.void);
      const writeNativeEventBestEffort = (
        threadId: ThreadId,
        event: {
          readonly observedAt: string;
          readonly event: Record<string, unknown>;
        },
      ) => writeNativeEvent(threadId, event).pipe(Effect.catchCause(() => Effect.void));

      const turnRecovery = createOpenCodeTurnRecovery({
        adapterConfig,
        prematureIdleCompletionGraceMs,
        sessions,
        buildEventBase,
        emit,
      });
      const {
        stopOpenCodeContextTree,
        emitGracefulSessionStop,
        settleOpenCodeBackgroundTask,
        settleAllOpenCodeBackgroundTasks,
      } = turnRecovery;

      const eventHandling = createOpenCodeEventHandling({
        adapterConfig,
        buildEventBase,
        emit,
        writeNativeEventBestEffort,
        turnRecovery,
      });
      const {
        settlePendingHumanPermission,
        settlePendingQuestion,
        captureTurnSnapshotWatchdogBaseline,
        startTurnSnapshotWatchdog,
        startEventPump,
      } = eventHandling;

      const {
        readThread,
        readExternalThread,
        rollbackThread,
        compactThread,
        forkThread,
        listModels,
        listAgents,
        listCommands,
      } = createOpenCodeDiscoveryAndThreadOps({
        adapterConfig,
        serverConfig,
        openCodeRuntime,
        sessions,
        ensureAdapterSessionContext,
        toAdapterRequestError,
        ...(options?.resolveServerPassword
          ? { resolveServerPassword: options.resolveServerPassword }
          : {}),
      });

      const stopAllOpenCodeSessions = Effect.fn("stopAllOpenCodeSessions")(function* () {
        const deadlineMs = (yield* Clock.currentTimeMillis) + nativeAbortTimeoutMs;
        const stopLive = Effect.forEach(
          [...sessions.values()],
          (context) =>
            stopOpenCodeContextTree(
              context,
              settleAllOpenCodeBackgroundTasks(context, { status: "stopped" }),
              deadlineMs,
            ).pipe(
              Effect.flatMap((confirmedRetainedAbort) =>
                Effect.gen(function* () {
                  const { threadId } = context.session;
                  if (sessions.get(threadId) !== context) return;
                  sessions.delete(threadId);
                  if (confirmedRetainedAbort) yield* emitGracefulSessionStop(context);
                }),
              ),
              Effect.exit,
            ),
          { concurrency: "unbounded" },
        );
        const retryLeftBehind = Effect.forEach(
          [...unconfirmedNativeAborts],
          (state) =>
            retryPendingOpenCodeNativeAborts(state, deadlineMs).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (state.pending.length === 0) unconfirmedNativeAborts.delete(state);
                }),
              ),
              Effect.exit,
            ),
          { concurrency: "unbounded" },
        );
        const [stopped, leftBehind] = yield* Effect.all([stopLive, retryLeftBehind], {
          concurrency: "unbounded",
        });
        yield* failOnAnyOpenCodeExitFailure([...stopped, ...leftBehind]);
      });

      yield* Effect.addFinalizer(() =>
        stopAllOpenCodeSessions().pipe(
          Effect.ensuring(managedNativeEventLogger?.close() ?? Effect.void),
        ),
      );

      const submitOpenCodePromptAsync = Effect.fn("submitOpenCodePromptAsync")(function* (
        context: OpenCodeSessionContext,
        input: {
          readonly turnId: TurnId;
          readonly promptInput: Parameters<OpencodeClient["session"]["promptAsync"]>[0];
        },
      ) {
        const settled = yield* Deferred.make<ProviderAdapterRequestError | null, never>();
        yield* runOpenCodeSdk("session.promptAsync", (signal) =>
          context.client.session.promptAsync(input.promptInput, { signal }),
        ).pipe(
          Effect.mapError(toAdapterRequestError),
          Effect.tap(() =>
            Effect.sync(() => markOpenCodeHarnessPolicyDelivered(context, input.turnId)),
          ),
          Effect.as(null),
          Effect.catch((requestError) =>
            Effect.gen(function* () {
              if (yield* Ref.get(context.stopped)) {
                return requestError;
              }
              if (context.activeTurnId !== input.turnId) {
                return requestError;
              }
              yield* clearActiveTurnState(context);
              updateProviderSession(
                context,
                {
                  status: "ready",
                  model: context.session.model,
                  lastError: requestError.detail,
                },
                { clearActiveTurnId: true },
              );
              yield* emit(context, {
                ...buildEventBase({ threadId: context.session.threadId, turnId: input.turnId }),
                type: "turn.aborted",
                payload: {
                  reason: requestError.detail,
                },
              });
              return requestError;
            }),
          ),
          Effect.flatMap((result) => Deferred.succeed(settled, result)),
          Effect.forkIn(context.sessionScope),
        );

        const quickResult = yield* Deferred.await(settled).pipe(
          Effect.timeoutOption(promptSubmissionInlineWaitMs),
        );
        if (quickResult._tag === "Some" && quickResult.value) {
          return yield* quickResult.value;
        }
      });

      const applyPermissionInteractionMode = Effect.fn("applyPermissionInteractionMode")(function* (
        context: OpenCodeSessionContext,
        interactionMode: "default" | "plan",
      ) {
        if (context.appliedPermissionInteractionMode === interactionMode) {
          return;
        }
        yield* runOpenCodeSdk("session.update", () =>
          context.client.session.update({
            sessionID: context.openCodeSessionId,
            permission: buildOpenCodePermissionRules(context.session.runtimeMode, interactionMode),
          }),
        ).pipe(Effect.mapError(toAdapterRequestError));
        context.appliedPermissionInteractionMode = interactionMode;
      });

      const startSession: OpenCodeAdapterShape["startSession"] = Effect.fn("startSession")(
        function* (input) {
          const resolvedProviderInstanceId = resolveOpenCodeStartInstanceId(input);
          const providerOptions = input.providerOptions?.[adapterConfig.providerOptionsKey];
          const binaryPath = providerOptions?.binaryPath?.trim() || adapterConfig.defaultBinaryPath;
          const serverUrl = providerOptions?.serverUrl?.trim();
          if (input.enableComputerControl === true && serverUrl) {
            return yield* new ProviderAdapterValidationError({
              provider,
              operation: "session/start",
              issue: `Computer Use requires a Qooqi-managed ${adapterConfig.displayName} server with a thread-scoped gateway. It is unavailable with an external server URL.`,
            });
          }
          const serverPassword =
            providerOptions?.serverPassword?.trim() ||
            (options?.resolveServerPassword &&
            canUseDefaultOpenCodeServerPassword(provider, resolvedProviderInstanceId)
              ? yield* options.resolveServerPassword(provider)
              : undefined);
          const environment = providerOptions?.environment;
          const experimentalWebSockets = providerOptions?.experimentalWebSockets;
          const resumeDirectory = extractResumeCwd(input.resumeCursor);
          const directory = input.cwd ?? resumeDirectory ?? serverConfig.cwd;
          const initialParsedModel =
            input.modelSelection?.provider === adapterConfig.provider
              ? parseOpenCodeModelSlug(input.modelSelection.model)
              : null;
          const initialAgent =
            input.modelSelection?.provider === adapterConfig.provider
              ? input.modelSelection.options?.agent
              : undefined;
          const initialVariant =
            input.modelSelection?.provider === adapterConfig.provider
              ? input.modelSelection.options?.variant
              : undefined;
          const resumedSessionId = extractResumeSessionId(input.resumeCursor);
          const persistedHarnessPolicyDelivery = extractHarnessPolicyDelivery(input.resumeCursor);
          const existing = sessions.get(input.threadId);
          if (existing) {
            // A fresh start can use a new server after the failed pool entry detaches, so resuming the native session needs proof the old process is gone.
            yield* stopOpenCodeContextTree(
              existing,
              settleAllOpenCodeBackgroundTasks(existing, { status: "stopped" }),
            ).pipe(
              // The server-teardown wrapper funnels every teardown exception into one operation; tolerate exactly that and re-propagate other causes.
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  const failure = Cause.squash(cause);
                  const defects = cause.reasons.map((reason) =>
                    Cause.isDieReason(reason) ? reason.defect : undefined,
                  );
                  if (
                    resumedSessionId !== undefined ||
                    !defects.every(
                      (defect) =>
                        isOpenCodeServerTeardownError(defect) || isOpenCodeNativeAbortError(defect),
                    )
                  ) {
                    return yield* Effect.failCause(cause);
                  }
                  const abortUnconfirmed = defects.some(isOpenCodeNativeAbortError);
                  if (abortUnconfirmed) {
                    const unreachable = yield* Effect.forEach(
                      existing.nativeAbort.pending,
                      (target) => isOpenCodeNativeAbortTargetUnreachableFrom(target, serverUrl),
                    );
                    if (unreachable.length === 0 || unreachable.includes(false)) {
                      return yield* Effect.failCause(cause);
                    }
                    unconfirmedNativeAborts.add(existing.nativeAbort);
                  }
                  yield* Effect.logWarning(
                    `${adapterConfig.displayName} could not prove the previous session stopped before restart`,
                    {
                      threadId: input.threadId,
                      cause: isOpenCodeServerTeardownError(failure)
                        ? failure.detail
                        : "The provider did not confirm the native abort.",
                      ...(abortUnconfirmed
                        ? { unconfirmedNativeSessions: existing.nativeAbort.pending.length }
                        : {}),
                    },
                  );
                }),
              ),
            );
            if (sessions.get(input.threadId) === existing) {
              sessions.delete(input.threadId);
            }
          }

          // OpenCode's MCP registry is process/directory scoped, not session scoped; issue a gateway token only for a managed per-thread server.
          const agentGatewaySessionLease = serverUrl
            ? undefined
            : acquireAgentGatewaySessionLease(
                agentGatewayCredentials,
                input.threadId,
                provider,
                input,
              );
          const agentGatewayConnection = agentGatewaySessionLease?.connection;
          if (input.enableComputerControl === true && !agentGatewayConnection) {
            return yield* new ProviderAdapterRequestError({
              provider,
              method: "session/start",
              detail:
                "Computer Use could not start because the thread-scoped Qooqi gateway is unavailable.",
            });
          }
          const poolIsolationKey = agentGatewayConnection ? randomUUID() : undefined;

          let sessionScopeTransferred = false;
          const installed = yield* Effect.acquireUseRelease(
            Scope.make(),
            (sessionScope) =>
              Effect.gen(function* () {
                let acquiredSharedServer = false;
                const startedExit = yield* Effect.exit(
                  Effect.gen(function* () {
                    const server = yield* openCodeRuntime.connectToOpenCodeServer({
                      binaryPath,
                      cliSpec: adapterConfig.cliSpec,
                      cwd: directory,
                      homeDir: serverConfig.homeDir,
                      isolationRootDir: serverConfig.stateDir,
                      ...(resolvedProviderInstanceId !== undefined
                        ? { instanceId: resolvedProviderInstanceId }
                        : {}),
                      ...(serverUrl ? { serverUrl } : {}),
                      ...(environment !== undefined ? { environment } : {}),
                      ...(experimentalWebSockets ? { experimentalWebSockets: true } : {}),
                      ...(poolIsolationKey ? { poolIsolationKey } : {}),
                    });
                    acquiredSharedServer = !server.external && poolIsolationKey === undefined;
                    const clientServerPassword = serverPasswordForOpenCodeClient(
                      server,
                      serverPassword,
                    );
                    const client = openCodeRuntime.createOpenCodeSdkClient({
                      baseUrl: server.url,
                      ...(server.external ? { external: true } : {}),
                      directory,
                      cliSpec: adapterConfig.cliSpec,
                      ...(clientServerPassword ? { serverPassword: clientServerPassword } : {}),
                    });
                    let gatewayControlAvailable = false;
                    if (agentGatewayConnection) {
                      gatewayControlAvailable = yield* installOpenCodeGatewayMcp({
                        client,
                        directory,
                        displayName: adapterConfig.displayName,
                        connection: agentGatewayConnection,
                      }).pipe(
                        Effect.as(true),
                        Effect.mapError((cause) =>
                          input.enableComputerControl === true
                            ? new OpenCodeRuntimeError({
                                operation: "mcp.add",
                                detail: `Computer Use could not start because the thread-scoped Qooqi MCP connection is not ready: ${openCodeRuntimeErrorDetail(cause)}`,
                              })
                            : cause,
                        ),
                        Effect.catchCause((cause) =>
                          input.enableComputerControl === true
                            ? Effect.failCause(cause)
                            : Effect.sync(() => agentGatewaySessionLease?.release()).pipe(
                                Effect.andThen(
                                  Effect.logWarning(
                                    `${adapterConfig.displayName} could not install thread-scoped Qooqi MCP control`,
                                    Cause.squash(cause),
                                  ),
                                ),
                                Effect.as(false),
                              ),
                        ),
                      );
                    }
                    const createSessionId = resumedSessionId
                      ? runOpenCodeSdk("session.update", () =>
                          client.session.update({
                            sessionID: resumedSessionId,
                            permission: buildOpenCodePermissionRules(input.runtimeMode, "plan"),
                          }),
                        ).pipe(
                          Effect.tapError(() =>
                            runOpenCodeSdk("session.abort", () =>
                              client.session.abort({ sessionID: resumedSessionId }),
                            ).pipe(Effect.ignore({ log: true })),
                          ),
                          Effect.as(resumedSessionId),
                        )
                      : runOpenCodeSdk("session.create", () => {
                          const sessionCreateInput = {
                            ...(initialParsedModel
                              ? {
                                  model: {
                                    providerID: initialParsedModel.providerID,
                                    id: initialParsedModel.modelID,
                                    ...(initialVariant ? { variant: initialVariant } : {}),
                                  },
                                }
                              : {}),
                            ...(initialAgent ? { agent: initialAgent } : {}),
                            permission: buildOpenCodePermissionRules(input.runtimeMode),
                            title: `Qooqi ${input.threadId}`,
                          };
                          return client.session.create(
                            sessionCreateInput as unknown as Parameters<
                              typeof client.session.create
                            >[0],
                          );
                        }).pipe(
                          Effect.flatMap((sessionResult) =>
                            sessionResult.data?.id
                              ? Effect.succeed(sessionResult.data.id)
                              : Effect.fail(
                                  new OpenCodeRuntimeError({
                                    operation: "session.create",
                                    detail: `${adapterConfig.displayName} session.create returned no session payload.`,
                                  }),
                                ),
                          ),
                        );
                    const modelContextLimitBySlug = new Map<string, number>();
                    // Context metadata is optional; a slow discovery endpoint must not hold a usable session behind the startup deadline.
                    yield* openCodeRuntime.loadOpenCodeInventory(client).pipe(
                      Effect.map(buildOpenCodeModelContextLimitMap),
                      Effect.timeoutOption("10 seconds"),
                      Effect.map(Option.getOrElse(() => new Map<string, number>())),
                      Effect.catchCause(() => Effect.succeed(new Map<string, number>())),
                      Effect.tap((limits) =>
                        Effect.sync(() => {
                          for (const [slug, limit] of limits) {
                            modelContextLimitBySlug.set(slug, limit);
                          }
                        }),
                      ),
                      Effect.forkIn(sessionScope),
                    );
                    const openCodeSessionId = yield* createSessionId;

                    return {
                      sessionScope,
                      server,
                      client,
                      openCodeSessionId,
                      modelContextLimitBySlug,
                      gatewayControlAvailable,
                    };
                  }).pipe(Effect.provideService(Scope.Scope, sessionScope)),
                );
                if (Exit.isFailure(startedExit)) {
                  if (Cause.hasInterruptsOnly(startedExit.cause)) {
                    return yield* Effect.interrupt;
                  }
                  const startError = Cause.squash(startedExit.cause);
                  const stopped = yield* Effect.exit(Scope.close(sessionScope, Exit.void));
                  if (Exit.isFailure(stopped)) {
                    return yield* toAdapterProcessError(
                      input.threadId,
                      Cause.squash(stopped.cause),
                      { diagnosticCause: Cause.combine(startedExit.cause, stopped.cause) },
                    );
                  }
                  const startupTeardownError = startedExit.cause.reasons
                    .filter(Cause.isDieReason)
                    .map((reason) => reason.defect)
                    .find(isOpenCodeServerTeardownError);
                  if (startupTeardownError) {
                    return yield* toAdapterProcessError(input.threadId, startupTeardownError, {
                      diagnosticCause: startedExit.cause,
                    });
                  }
                  if (
                    resumedSessionId &&
                    OpenCodeRuntimeError.is(startError) &&
                    startError.operation === "session.update"
                  ) {
                    return yield* toAdapterRequestError(startError);
                  }
                  return yield* toAdapterProcessError(input.threadId, startError, {
                    reason:
                      !acquiredSharedServer &&
                      !Cause.hasDies(startedExit.cause) &&
                      !isOpenCodeServerTeardownError(startError)
                        ? "startup-failed"
                        : undefined,
                  });
                }

                const started = startedExit.value;
                const harnessPolicyDelivered =
                  resumedSessionId === started.openCodeSessionId &&
                  isMatchingHarnessPolicyDelivery(persistedHarnessPolicyDelivery, {
                    sessionId: started.openCodeSessionId,
                    gatewayControlAvailable: started.gatewayControlAvailable,
                    enableComputerControl: input.enableComputerControl === true,
                  });
                if (options?.beforeSessionInstall) {
                  yield* options.beforeSessionInstall;
                }

                const raceWinner = sessions.get(input.threadId);
                if (raceWinner) {
                  yield* runOpenCodeSdk("session.abort", () =>
                    started.client.session.abort({
                      sessionID: started.openCodeSessionId,
                    }),
                  ).pipe(Effect.ignore);
                  return {
                    kind: "race-winner" as const,
                    session: raceWinner.session,
                  };
                }

                const createdAt = nowIso();
                const session: ProviderSession = {
                  provider,
                  ...(resolvedProviderInstanceId
                    ? { providerInstanceId: resolvedProviderInstanceId }
                    : {}),
                  status: "ready",
                  runtimeMode: input.runtimeMode,
                  cwd: directory,
                  ...(input.modelSelection ? { model: input.modelSelection.model } : {}),
                  threadId: input.threadId,
                  resumeCursor: buildOpenCodeResumeCursor({
                    openCodeSessionId: started.openCodeSessionId,
                    cwd: directory,
                    harnessPolicyDelivered,
                    gatewayControlAvailable: started.gatewayControlAvailable,
                    enableComputerControl: input.enableComputerControl === true,
                  }),
                  createdAt,
                  updatedAt: createdAt,
                };

                const context: OpenCodeSessionContext = {
                  ...(harnessPolicyDelivered ? { harnessPolicyDelivered: true } : {}),
                  pendingHarnessPolicyTurnId: undefined,
                  session,
                  gatewayControlAvailable: started.gatewayControlAvailable,
                  enableComputerControl: input.enableComputerControl === true,
                  autoApproveQooqiTools: input.autoApproveQooqiTools === true,
                  ...(started.gatewayControlAvailable && agentGatewaySessionLease
                    ? {
                        gatewaySessionLease: agentGatewaySessionLease,
                      }
                    : {}),
                  ...(input.lifecycleGeneration !== undefined
                    ? { lifecycleGeneration: input.lifecycleGeneration }
                    : {}),
                  client: started.client,
                  server: started.server,
                  ownsServerProcess: !started.server.external && poolIsolationKey !== undefined,
                  directory,
                  discoveryEnvironmentKey: openCodeDiscoveryEnvironmentKey(environment),
                  openCodeSessionId: started.openCodeSessionId,
                  pendingPermissions: new Map(),
                  pendingPermissionOwners: new Map(),
                  replyingPermissions: new Map(),
                  settlingPermissions: new Map(),
                  policyResolvedPermissionIds: new Set(),
                  locallyResolvedPermissionIds: new Set(),
                  pendingQuestions: new Map(),
                  pendingQuestionOwners: new Map(),
                  pendingTextDeltasByPartId: new Map(),
                  partById: new OpenCodePartIndex(),
                  partSnapshotKeyById: new Map(),
                  emittedTextByPartId: new Map(),
                  messageRoleById: new Map(),
                  messageSnapshotKeyById: new Map(),
                  completedAssistantPartIds: new Set(),
                  relatedSessionIds: new Set(),
                  backgroundTasks: new Map(),
                  backgroundTaskIdBySessionId: new Map(),
                  backgroundTaskIdAliases: new Map(),
                  pendingShellExits: new Map(),
                  shellLookupPermits: yield* Semaphore.make(OPENCODE_SHELL_LOOKUP_CONCURRENCY),
                  toolInputByCallId: new Map(),
                  subagentSessions: new Map(),
                  modelContextLimitBySlug: started.modelContextLimitBySlug,
                  lastKnownTokenUsage: undefined,
                  lastEmittedTokenUsageKey: undefined,
                  latestTurnCostUsd: undefined,
                  activeTurnId: undefined,
                  activeTurnEventSerial: 0,
                  activeTurnProviderActivitySerial: 0,
                  activeTurnCompletionActivitySerial: 0,
                  activeTurnSawToolCallFinish: false,
                  activeTurnSawFinalAssistant: false,
                  activeTurnFinalAssistantMessageId: undefined,
                  activeTurnToolCallIdleWatchdogStarted: false,
                  activeInteractionMode: undefined,
                  appliedPermissionInteractionMode: resumedSessionId ? "plan" : "default",
                  activeAgent: undefined,
                  activeVariant: undefined,
                  stopped: yield* Ref.make(false),
                  stopOutcome: yield* Deferred.make<void>(),
                  nativeAbort: {
                    pending: [],
                    retryLock: yield* Semaphore.make(1),
                    timeoutMs: nativeAbortTimeoutMs,
                  },
                  sessionScope: started.sessionScope,
                  eventsAbortController: new AbortController(),
                  eventsReady: yield* Deferred.make<void>(),
                  nativeTranscriptNeedsReconciliation: false,
                  allowNativeContinuation: false,
                };
                sessions.set(input.threadId, context);
                sessionScopeTransferred = true;
                return {
                  kind: "installed" as const,
                  session,
                  context,
                };
              }),
            (sessionScope) =>
              sessionScopeTransferred
                ? Effect.void
                : Scope.close(sessionScope, Exit.void).pipe(
                    Effect.ignore,
                    Effect.ensuring(Effect.sync(() => agentGatewaySessionLease?.release())),
                  ),
          );

          if (installed.kind === "race-winner") {
            return installed.session;
          }

          const { context, session } = installed;
          yield* startEventPump(context);

          yield* emit(context, {
            ...buildEventBase({ threadId: input.threadId }),
            type: "session.started",
            payload: {
              message: resumedSessionId
                ? `${adapterConfig.displayName} session resumed`
                : `${adapterConfig.displayName} session started`,
              resume: { openCodeSessionId: context.openCodeSessionId },
            },
          });
          yield* emit(context, {
            ...buildEventBase({ threadId: input.threadId }),
            type: "thread.started",
            payload: {
              providerThreadId: context.openCodeSessionId,
            },
          });

          return session;
        },
      );

      const sendTurnImpl = Effect.fn("sendTurn")(function* (
        input: Parameters<OpenCodeAdapterShape["sendTurn"]>[0],
        turnId: TurnId,
      ) {
        const context = ensureAdapterSessionContext(input.threadId);
        if (isOpenCodeV2Client(context.client)) {
          // V2 admits a prompt asynchronously; subscribe first so a fast execution cannot finish before the session-owned reader exists.
          yield* Deferred.await(context.eventsReady).pipe(
            Effect.timeout("10 seconds"),
            Effect.mapError((cause) =>
              toAdapterRequestError(
                new OpenCodeRuntimeError({
                  operation: "event.subscribe",
                  detail:
                    "OpenCode event subscription is not ready. Retry when the connection recovers.",
                  cause,
                }),
              ),
            ),
          );
        }
        const modelSelection =
          input.modelSelection ??
          (context.session.model ? { provider, model: context.session.model } : undefined);
        const parsedModel = parseOpenCodeModelSlug(modelSelection?.model);
        if (!parsedModel) {
          return yield* new ProviderAdapterValidationError({
            provider,
            operation: "sendTurn",
            issue: `${adapterConfig.displayName} model selection must use the 'provider/model' format.`,
          });
        }

        const baseText = withProviderPlanModePrompt({
          text: input.input?.trim() ?? "",
          interactionMode: input.interactionMode,
        }).trim();
        const text =
          appendFileAttachmentsPromptBlock({
            text: baseText,
            attachments: input.attachments,
            attachmentsDir: serverConfig.attachmentsDir,
            include: "all-files",
          })?.trim() ?? "";
        const fileParts = toOpenCodeFileParts({
          attachments: input.attachments,
          resolveAttachmentPath: (attachment) =>
            resolveProviderAttachmentPath({
              attachmentsDir: serverConfig.attachmentsDir,
              attachment,
            }),
        });
        if ((!text || text.length === 0) && fileParts.length === 0) {
          return yield* new ProviderAdapterValidationError({
            provider,
            operation: "sendTurn",
            issue: `${adapterConfig.displayName} turns require text input or at least one attachment.`,
          });
        }
        const harnessPolicy = takeQooqiHarnessPolicyForProviderSession(
          {
            ...(context.harnessPolicyDelivered ? { harnessPolicyDelivered: true } : {}),
            enableComputerControl: context.enableComputerControl === true,
          },
          {
            provider,
            scopedGatewayConnectionAvailable: context.gatewayControlAvailable,
          },
        );
        const nativeV2 = isOpenCodeV2Client(context.client);
        const providerText = nativeV2 ? text : [harnessPolicy, text].filter(Boolean).join("\n\n");

        const requestedAgent =
          input.modelSelection?.provider === provider
            ? input.modelSelection.options?.agent
            : undefined;
        const variant =
          input.modelSelection?.provider === provider
            ? input.modelSelection.options?.variant
            : undefined;

        const interactionMode = input.interactionMode ?? "default";
        const permissionInteractionMode = interactionMode === "plan" ? "plan" : "default";
        yield* applyPermissionInteractionMode(context, permissionInteractionMode);

        context.activeTurnId = turnId;
        context.allowNativeContinuation = true;
        context.pendingHarnessPolicyTurnId = harnessPolicy === null ? undefined : turnId;
        context.activeTurnEventSerial = 0;
        context.activeTurnProviderActivitySerial = 0;
        context.activeTurnCompletionActivitySerial = 0;
        context.activeTurnSawToolCallFinish = false;
        context.activeTurnSawFinalAssistant = false;
        context.activeTurnFinalAssistantMessageId = undefined;
        context.activeTurnToolCallIdleWatchdogStarted = false;
        context.activeInteractionMode = interactionMode;
        // Always pin Qooqi's interaction mode to OpenCode's primary agent, or a user default agent=plan can trap default turns in plan mode.
        const modePinnedAgent =
          interactionMode === "plan" ? adapterConfig.planAgent : adapterConfig.defaultAgent;
        context.activeAgent =
          interactionMode !== "plan" && requestedAgent === adapterConfig.planAgent
            ? adapterConfig.defaultAgent
            : (requestedAgent ?? modePinnedAgent);
        context.activeVariant = variant;
        updateProviderSession(
          context,
          {
            status: "running",
            activeTurnId: turnId,
            model: modelSelection?.model ?? context.session.model,
            resumeCursor: buildOpenCodeResumeCursor({
              openCodeSessionId: context.openCodeSessionId,
              cwd: context.directory,
              ...(context.harnessPolicyDelivered ? { harnessPolicyDelivered: true } : {}),
              gatewayControlAvailable: context.gatewayControlAvailable,
              enableComputerControl: context.enableComputerControl === true,
            }),
          },
          { clearLastError: true },
        );

        yield* emit(context, {
          ...buildEventBase({ threadId: input.threadId, turnId }),
          type: "turn.started",
          payload: {
            model: modelSelection?.model ?? context.session.model,
            ...(variant ? { effort: variant } : {}),
          },
        });

        const snapshotWatchdogBaseline = yield* captureTurnSnapshotWatchdogBaseline(context);
        yield* submitOpenCodePromptAsync(context, {
          turnId,
          promptInput: {
            sessionID: context.openCodeSessionId,
            ...(nativeV2 && harnessPolicy ? { system: harnessPolicy } : {}),
            model: parsedModel,
            ...(context.activeAgent ? { agent: context.activeAgent } : {}),
            ...(context.activeVariant ? { variant: context.activeVariant } : {}),
            parts: [
              ...(providerText ? [{ type: "text" as const, text: providerText }] : []),
              ...fileParts,
            ],
          },
        });
        if (snapshotWatchdogBaseline.canStartWatchdog) {
          yield* startTurnSnapshotWatchdog(context, turnId, snapshotWatchdogBaseline.messageIds);
        }

        return {
          threadId: input.threadId,
          turnId,
          resumeCursor: buildOpenCodeResumeCursor({
            openCodeSessionId: context.openCodeSessionId,
            cwd: context.directory,
            ...(context.harnessPolicyDelivered ? { harnessPolicyDelivered: true } : {}),
            gatewayControlAvailable: context.gatewayControlAvailable,
            enableComputerControl: context.enableComputerControl === true,
          }),
        };
      });

      const sendTurn: OpenCodeAdapterShape["sendTurn"] = (input) => {
        const turnId = TurnId.makeUnsafe(`${adapterConfig.turnIdPrefix}-${randomUUID()}`);
        return sendTurnImpl(input, turnId).pipe(
          Effect.onError(() => {
            const context = sessions.get(input.threadId);
            if (!context) {
              return Effect.void;
            }
            if (context.activeTurnId === turnId) {
              return clearActiveTurnState(context).pipe(
                Effect.tap(() =>
                  Effect.sync(() =>
                    updateProviderSession(
                      context,
                      { status: "ready" },
                      { clearActiveTurnId: true },
                    ),
                  ),
                ),
              );
            }
            return Effect.void;
          }),
        );
      };

      const interruptTurn: OpenCodeAdapterShape["interruptTurn"] = Effect.fn("interruptTurn")(
        function* (threadId, turnId, providerThreadId) {
          const rootContext = ensureAdapterSessionContext(threadId);
          const context =
            providerThreadId === undefined
              ? rootContext
              : rootContext.subagentSessions.get(providerThreadId);
          if (context === undefined) {
            return yield* new ProviderAdapterRequestError({
              provider,
              method: "session.abort",
              detail: `Unknown OpenCode child session: ${providerThreadId}`,
            });
          }
          if (providerThreadId !== undefined && context.activeTurnId === undefined) return;
          if (turnId !== undefined && turnId !== context.activeTurnId) {
            if (providerThreadId !== undefined) {
              return yield* new ProviderAdapterRequestError({
                provider,
                method: "session.abort",
                detail: `The active turn changed for OpenCode child session ${providerThreadId}.`,
              });
            }
            yield* Effect.logWarning("opencode.stale_interrupt_ignored", {
              provider,
              threadId,
              requestedTurnId: turnId,
              activeTurnId: context.activeTurnId,
            });
            return;
          }
          const activeTurnId = turnId ?? context.activeTurnId;
          const permissions =
            providerThreadId === undefined
              ? []
              : [...context.pendingPermissions.values()].filter(
                  (request) => request.sessionID === providerThreadId,
                );
          const questions =
            providerThreadId === undefined
              ? []
              : [...context.pendingQuestions.values()].filter(
                  (request) => request.sessionID === providerThreadId,
                );
          context.allowNativeContinuation = false;
          const interrupted = yield* withAgentGatewayTurnCancellation(
            rootContext.gatewaySessionLease,
            rootContext.activeTurnId,
            Effect.gen(function* () {
              yield* abortOpenCodeNativeSession(
                context,
                yield* openCodeNativeAbortDeadline(context.nativeAbort),
              ).pipe(Effect.mapError(toAdapterRequestError));
              const turnStillActive = context.activeTurnId === activeTurnId;
              if (turnStillActive) {
                yield* clearActiveTurnState(context, { cancelGatewayTurn: false });
                updateProviderSession(context, { status: "ready" }, { clearActiveTurnId: true });
                if (providerThreadId !== undefined) {
                  const taskId = rootContext.backgroundTaskIdBySessionId.get(providerThreadId);
                  if (taskId !== undefined) {
                    yield* settleOpenCodeBackgroundTask(rootContext, { taskId, status: "stopped" });
                  }
                }
              }
              for (const request of permissions) {
                yield* settlePendingHumanPermission(context, {
                  requestId: request.id,
                  decision: "cancel",
                  suppressLateRuntimeEvents: true,
                });
              }
              for (const request of questions) {
                if (context.pendingQuestions.has(request.id)) {
                  yield* settlePendingQuestion(context, request.id, {});
                }
              }
              return turnStillActive;
            }),
          );
          if (interrupted && activeTurnId) {
            yield* emit(context, {
              ...buildEventBase({ threadId, turnId: activeTurnId }),
              type: "turn.aborted",
              payload: {
                reason: "Interrupted by user.",
              },
            });
          }
        },
      );

      const acknowledgeHumanPermissionReply = Effect.fn("acknowledgeHumanPermissionReply")(
        function* (
          context: OpenCodeSessionContext,
          input: {
            readonly requestId: string;
            readonly reply: "once" | "always" | "reject";
          },
        ) {
          let lastListError: unknown;
          const attemptCount = permissionReplyAckDelaysMs.length + 1;

          for (let attempt = 0; attempt < attemptCount; attempt += 1) {
            if (!context.pendingPermissions.has(input.requestId)) {
              return;
            }
            if (attempt > 0) {
              const delayMs = permissionReplyAckDelaysMs[attempt - 1];
              if (delayMs !== undefined) {
                yield* Effect.sleep(delayMs);
              }
              if (!context.pendingPermissions.has(input.requestId)) {
                return;
              }
            }

            const listExit = yield* Effect.exit(
              runOpenCodeSdk("permission.list", () => context.client.permission.list()),
            );
            if (Exit.isFailure(listExit)) {
              lastListError = Cause.squash(listExit.cause);
              continue;
            }
            lastListError = undefined;
            if (!context.pendingPermissions.has(input.requestId)) {
              return;
            }
            const stillPending = (listExit.value.data ?? []).some(
              (request) => request.id === input.requestId,
            );
            if (stillPending) {
              continue;
            }

            yield* settlePendingHumanPermission(context, {
              requestId: input.requestId,
              decision: mapPermissionDecision(input.reply),
              raw: {
                type: "permission.reply.acknowledged",
                properties: {
                  sessionID: context.openCodeSessionId,
                  requestID: input.requestId,
                  reply: input.reply,
                },
              },
              suppressLateRuntimeEvents: true,
            });
            return;
          }

          if (!context.pendingPermissions.has(input.requestId)) {
            return;
          }

          return yield* new ProviderAdapterRequestError({
            provider,
            method: "permission.reply.acknowledge",
            detail: lastListError
              ? `${adapterConfig.displayName} could not verify that permission ${input.requestId} was resolved: ${openCodeRuntimeErrorDetail(lastListError)}`
              : `${adapterConfig.displayName} still reports permission ${input.requestId} as pending after ${String(attemptCount)} acknowledgement attempts.`,
            ...(lastListError !== undefined ? { cause: lastListError } : {}),
          });
        },
      );

      const respondToRequest: OpenCodeAdapterShape["respondToRequest"] = Effect.fn(
        "respondToRequest",
      )(function* (threadId, requestId, decision) {
        const context = ensureAdapterSessionContext(threadId);
        const reply = toOpenCodePermissionReply(decision);
        const request = context.pendingPermissions.get(requestId);
        if (request === undefined) {
          return yield* new ProviderAdapterRequestError({
            provider,
            method: "permission.reply",
            detail: `Unknown pending permission request: ${requestId}`,
          });
        }
        const responseInFlight = context.replyingPermissions.get(requestId);
        if (responseInFlight !== undefined) {
          return yield* new ProviderAdapterRequestError({
            provider,
            method: "permission.reply",
            detail: `Permission request ${requestId} already has a ${responseInFlight} response in flight.`,
          });
        }
        context.replyingPermissions.set(requestId, reply);
        const acknowledgementContext = context.subagentSessions.get(request.sessionID) ?? context;

        yield* Effect.gen(function* () {
          yield* runOpenCodeSdk("permission.reply", () =>
            context.client.permission.reply({
              requestID: requestId,
              reply,
            }),
          ).pipe(Effect.mapError(toAdapterRequestError));
          yield* acknowledgeHumanPermissionReply(acknowledgementContext, { requestId, reply });
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (context.replyingPermissions.get(requestId) === reply) {
                context.replyingPermissions.delete(requestId);
              }
            }),
          ),
        );
      });

      const respondToUserInput: OpenCodeAdapterShape["respondToUserInput"] = Effect.fn(
        "respondToUserInput",
      )(function* (threadId, requestId, answers) {
        const context = ensureAdapterSessionContext(threadId);
        const request = context.pendingQuestions.get(requestId);
        const isCancellation = Object.keys(answers).length === 0;
        if (!request) {
          return yield* new ProviderAdapterRequestError({
            provider,
            method: isCancellation ? "question.reject" : "question.reply",
            detail: `Unknown pending user-input request: ${requestId}`,
          });
        }

        if (isCancellation) {
          yield* runOpenCodeSdk("question.reject", () =>
            context.client.question.reject({
              requestID: requestId,
              directory: context.directory,
            }),
          ).pipe(Effect.mapError(toAdapterRequestError));
          return;
        }

        yield* runOpenCodeSdk("question.reply", () =>
          context.client.question.reply({
            requestID: requestId,
            directory: context.directory,
            answers: toOpenCodeQuestionAnswers(request, answers),
          }),
        ).pipe(Effect.mapError(toAdapterRequestError));
      });

      const stopSession: OpenCodeAdapterShape["stopSession"] = Effect.fn("stopSession")(
        function* (threadId) {
          const context = sessions.get(threadId);
          if (!context) return;
          const wasStopped = yield* Ref.get(context.stopped);
          const confirmedRetainedAbort = yield* stopOpenCodeContextTree(
            context,
            settleAllOpenCodeBackgroundTasks(context, { status: "stopped" }),
          );
          if (sessions.get(threadId) !== context) return;
          sessions.delete(threadId);
          if (!wasStopped || confirmedRetainedAbort) {
            yield* emitGracefulSessionStop(context);
          }
        },
      );

      const listSessions: OpenCodeAdapterShape["listSessions"] = () =>
        Effect.sync(() => [...sessions.values()].map((context) => context.session));

      const hasSession: OpenCodeAdapterShape["hasSession"] = (threadId) =>
        Effect.sync(() => {
          const context = sessions.get(threadId);
          return context !== undefined && !Ref.getUnsafe(context.stopped);
        });

      const getComposerCapabilities: NonNullable<
        OpenCodeAdapterShape["getComposerCapabilities"]
      > = () =>
        Effect.succeed({
          provider,
          supportsSkillMentions: false,
          supportsSkillDiscovery: false,
          supportsNativeSlashCommandDiscovery: true,
          supportsPluginMentions: false,
          supportsPluginDiscovery: false,
          supportsRuntimeModelList: true,
          supportsThreadCompaction: true,
          supportsThreadImport: true,
        } satisfies ProviderComposerCapabilities);

      const didResumeSession: NonNullable<OpenCodeAdapterShape["didResumeSession"]> = (
        input,
        session,
      ) => {
        const requestedSessionId = extractResumeSessionId(input.resumeCursor);
        return (
          requestedSessionId !== undefined &&
          extractResumeSessionId(session.resumeCursor) === requestedSessionId
        );
      };

      return {
        provider,
        capabilities: {
          sessionModelSwitch: "in-session",
          supportsRuntimeModelList: true,
          supportsNativeSlashCommandDiscovery: true,
        },
        startSession,
        didResumeSession,
        sendTurn,
        interruptTurn,
        respondToRequest,
        respondToUserInput,
        stopSession,
        listSessions,
        hasSession,
        hasRetainedSession: (threadId) => Effect.sync(() => sessions.has(threadId)),
        readThread,
        readExternalThread,
        rollbackThread,
        compactThread,
        forkThread,
        stopAll: stopAllOpenCodeSessions,
        listModels,
        listAgents,
        listCommands,
        getComposerCapabilities,
        ...freshMappedRuntimeEvents(Stream.fromQueue(runtimeEvents), "opencode.sdk.event"),
      } as OpenCodeAdapterShape;
    }),
  ).pipe(
    Layer.provide(
      options?.runtime ? Layer.succeed(OpenCodeRuntime, options.runtime) : OpenCodeRuntimeLive,
    ),
    Layer.provide(NodeServices.layer),
  );
}
