import { freshMappedRuntimeEvents } from "../providerRuntimeTextBatch.ts";
import { snapshotProviderTurns } from "../snapshotProviderTurns.ts";
import {
  ApprovalRequestId,
  type ProviderApprovalDecision,
  type ProviderComposerCapabilities,
  ProviderListCommandsInput,
  type ProviderListCommandsResult,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderUserInputAnswers,
  RuntimeTaskId,
  RuntimeRequestId,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  PubSub,
  Semaphore,
  Scope,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/unstable/process";
import type * as Acp from "@agentclientprotocol/sdk";
import { buildAcpQooqiMcpServers } from "../../agentGateway/mcpInjection.ts";
import { AgentGatewayCredentials } from "../../agentGateway/Services/AgentGatewayCredentials.ts";
import {
  acquireAgentGatewaySessionLease,
  cancelAgentGatewayTurn,
  startAgentGatewaySessionLeaseExitWatcher,
  withAgentGatewayTurnCancellation,
} from "../../agentGateway/sessionLease.ts";
import { isObject } from "effect/Predicate";
import { ServerConfig } from "../../config.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import { AcpRequestError } from "../acp/AcpErrors.ts";
import {
  classifyAcpPromptTurnCompletion,
  mapAcpToAdapterError,
  readAcpFailedToolDetail,
  resolveAcpPermissionPolicy,
  selectAcpPermissionOptionId,
} from "../acp/AcpAdapterSupport.ts";
import {
  finalizeAcpActiveTurnCost,
  forkAcpAdapterTurnIdleWatchdog,
  makeAcpThreadLock,
  makeAcpSessionLookup,
  recordAcpSessionCost,
  resolveAcpSessionCwd,
  resolveAcpTurnInteractionMode,
  scopeAcpRuntimeItemIdForTurn,
  scopeAcpToolCallStateForTurn,
  settleAcpPendingApprovalsAsCancelled,
  settleAcpPendingUserInputsAsEmptyAnswers,
  waitForAcpQueuedTurnEventsDrained,
  setAcpDiscoveryCacheEntry,
  isRenderableAcpAssistantDelta,
  readAcpTurnOutcomeAfterDrain,
} from "../acp/AcpAdapterSessionSupport.ts";
import {
  makeAcpAssistantItemEvent,
  makeAcpContentDeltaEvent,
  makeAcpRequestOpenedEvent,
  makeAcpRequestResolvedEvent,
  makeAcpTokenUsageEvent,
  makeAcpToolCallEvent,
  makeAcpSessionEvents,
  stampAcpRuntimeEventLifecycleGeneration,
} from "../acp/AcpCoreRuntimeEvents.ts";
import {
  type AcpPermissionRequest,
  isProviderGenericToolTitle,
  mergeToolCallState,
  parsePermissionRequest,
} from "../acp/AcpRuntimeModel.ts";
import { makeAcpDebugLoggers, makeAcpNativeLoggers } from "../acp/AcpNativeLogging.ts";
import { isAcpTurnProgressEventTag, turnIdleBudgetMs } from "../acp/AcpTurnIdleWatchdog.ts";
import {
  elicitationQuestionsFromRequest,
  elicitationResponseFromAnswers,
  isFormElicitationRequest,
} from "../acp/AcpElicitationSupport.ts";
import {
  hasDevinApiKeyEnv,
  mapDevinAcpCommands,
  makeDevinAcpRuntime,
  resolveDevinBinaryPath,
  type DevinAcpRuntimeSettings,
} from "../acp/DevinAcpSupport.ts";
import { isAcpStartupTimeoutError } from "../acp/AcpSessionRuntime.ts";
import { makeEventNdjsonLogger, type EventNdjsonLogger } from "./EventNdjsonLogger.ts";
import {
  PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY,
  type ProviderThreadSnapshot,
} from "../Services/ProviderAdapter.ts";
import { DevinAdapter, type DevinAdapterShape } from "../Services/DevinAdapter.ts";

import {
  PROVIDER,
  takeDevinQooqiHarnessPolicyTextPart,
  DEVIN_RESUME_VERSION,
  DEVIN_STALL_WATCH_LOG_PATTERN,
  DEVIN_SPAWN_START_LOG_PATTERN,
  DEVIN_SPAWN_READY_LOG_PATTERN,
  DEVIN_WEDGE_RECOVERY_CONTINUATION_PROMPT,
  DEVIN_WEDGE_RECOVERY_WARNING,
  DEVIN_SUBAGENT_CONTEXT_META,
  resolveDevinWedgeRecoveryOptions,
  type DevinWedgeSignal,
  evaluateDevinWedgeSignal,
  canRecoverDevinWedge,
  DEVIN_COMMAND_DISCOVERY_TIMEOUT_MS,
  DEVIN_COMMAND_DISCOVERY_CACHE_MS,
  DEVIN_ACP_TRANSPORT_DEBUG_MARKER,
  DEVIN_ACP_LOG_PAYLOAD_LIMIT,
  DEVIN_ACP_DEBUG_ENV,
  DEVIN_RESUME_REPLAY_QUIET_MS,
  DEVIN_RESUME_REPLAY_MAX_WAIT_MS,
  DEVIN_RESUME_REPLAY_HARD_TIMEOUT_MS,
  DEVIN_TURN_SETTLE_DRAIN_MAX_WAIT_MS,
  DEVIN_TURN_SETTLE_DRAIN_POLL_MS,
  resolveDevinAdapterTimeouts,
  type DevinAdapterLiveOptions,
  type PendingApproval,
  type PendingUserInput,
  type DevinSubagentState,
  type DevinSessionContext,
  taskReconciliation,
  restoreTaskCorrelation,
  readDevinSubagentContext,
  readDevinSubagentStart,
  readDevinSubagentCompletion,
  readDevinBackgroundShellUpdate,
  readDevinBackgroundShellExitCode,
  asDevinSubagentToolCallState,
  readDevinProviderStartOptions,
  parseDevinResume,
  applyDevinSessionConfiguration,
  devinDiscoveryCacheKey,
  isDevinAcpDebugEnabled,
  buildDevinPromptMeta,
  acpToAdapterError,
  buildDevinPromptParts,
  resolveDevinStartModel,
  resolveDevinToolCallUpdatedTurnId,
  pruneDevinToolCallTurnIds,
  devinSessionApprovalKey,
  summarizeDevinPermissionToolCall,
  settleDevinActiveTurn,
  resolveDevinCurrentIdleTimeoutMs,
  updateDevinToolCallIdleState,
  clearDevinActiveToolCallIdleState,
  devinProviderRefsForAgent,
} from "../devinAdapterHelpers.ts";
import {
  createDevinCompactionController,
  createDevinModelDiscovery,
  createDevinSubagentAndShellEmitters,
} from "../devinAdapterRuntimeHelpers.ts";

export {
  takeDevinQooqiHarnessPolicyTextPart,
  type DevinWedgeRecoveryOptions,
  resolveDevinOptionalTimeoutMs,
  type DevinWedgeSignal,
  evaluateDevinWedgeSignal,
  canRecoverDevinWedge,
  type DevinAdapterTimeouts,
  resolveDevinAdapterTimeouts,
  resolveRequestedModeId,
  applyDevinSessionConfiguration,
  makeCachedDevinModelDiscovery,
  parseDevinCliModelList,
  mergeDevinModelDescriptors,
  buildDevinStaticModelDescriptors,
  buildDevinPromptMeta,
  resolveDevinStartModel,
  resolveDevinToolCallUpdatedTurnId,
  pruneDevinToolCallTurnIds,
  summarizeDevinPermissionToolCall,
} from "../devinAdapterHelpers.ts";

export function makeDevinAdapter(
  devinSettings: DevinAcpRuntimeSettings = {},
  options?: DevinAdapterLiveOptions,
) {
  const timeouts = options?.timeouts ?? resolveDevinAdapterTimeouts();
  const watchdogIntervalMs = Math.min(5_000, timeouts.turnIdleMs, timeouts.toolIdleMs);
  const wedge = options?.wedgeRecovery ?? resolveDevinWedgeRecoveryOptions();

  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const serverConfig = yield* Effect.service(ServerConfig);
    const createAcpRuntime = options?.makeAcpRuntime ?? makeDevinAcpRuntime;
    const agentGatewayCredentials = Option.getOrUndefined(
      yield* Effect.serviceOption(AgentGatewayCredentials),
    );

    let nativeEventLogger = options?.nativeEventLogger;
    let managedNativeEventLogger: EventNdjsonLogger | undefined;
    if (nativeEventLogger === undefined && options?.nativeEventLogPath !== undefined) {
      managedNativeEventLogger = yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
        stream: "native",
      });
      nativeEventLogger = managedNativeEventLogger;
    }

    const sessions = new Map<ThreadId, DevinSessionContext>();
    // Lives at adapter level so the recovery budget survives session restarts.
    const wedgeRecoveryAtByThread = new Map<ThreadId, number[]>();
    const wedgeRecoveries = new Map<
      ThreadId,
      { turnId: TurnId; cancelled: Deferred.Deferred<void> }
    >();
    const cancelWedgeRecovery = (threadId: ThreadId, turnId?: TurnId) =>
      Effect.gen(function* () {
        const recovery = wedgeRecoveries.get(threadId);
        if (!recovery || (turnId !== undefined && recovery.turnId !== turnId)) return false;
        wedgeRecoveries.delete(threadId);
        yield* Deferred.succeed(recovery.cancelled, undefined);
        return true;
      });
    // Recoveries fork here, not in the session scope, which the recovery itself closes when it stops the wedged session.
    const wedgeRecoveryScope = yield* Scope.make("sequential");
    const commandDiscoveryCache = new Map<
      string,
      { readonly expiresAt: number; readonly result: ProviderListCommandsResult }
    >();
    const discoveryLock = yield* Semaphore.make(1);
    const withThreadLock = yield* makeAcpThreadLock();
    const runtimeEventPubSub = yield* PubSub.bounded<ProviderRuntimeEvent>(
      PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY,
    );

    const makeDevinDiscoveryRuntime = (input: {
      readonly binaryPath?: string;
      readonly environment?: Readonly<Record<string, string>>;
      readonly cwd: string;
    }) =>
      createAcpRuntime({
        devinSettings: {
          ...(devinSettings.binaryPath ? { binaryPath: devinSettings.binaryPath } : {}),
          ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
          ...(devinSettings.environment ? { environment: devinSettings.environment } : {}),
          ...(input.environment ? { environment: input.environment } : {}),
        },
        childProcessSpawner,
        cwd: input.cwd,
        runtimeMode: "approval-required",
        clientInfo: { name: "Qooqi Command Discovery", version: "0.0.0" },
      });

    const discoverDevinModels = createDevinModelDiscovery({
      childProcessSpawner,
      discoveryLock,
    });

    const offerRuntimeEvent = (
      lifecycleGeneration: string | undefined,
      event: ProviderRuntimeEvent,
    ) =>
      PubSub.publish(
        runtimeEventPubSub,
        stampAcpRuntimeEventLifecycleGeneration(event, lifecycleGeneration),
      ).pipe(Effect.asVoid);

    const { nowIso, makeEventStamp, logNative, emitPlanUpdate } =
      makeAcpSessionEvents<DevinSessionContext>(PROVIDER, nativeEventLogger, (ctx, event) =>
        offerRuntimeEvent(ctx.lifecycleGeneration, event),
      );

    const {
      emitDevinSubagentStarted,
      emitDevinSubagentCompleted,
      emitDevinSubagentItemUpdate,
      emitDevinBackgroundShellStarted,
      emitDevinBackgroundShellCompleted,
    } = createDevinSubagentAndShellEmitters({
      offerRuntimeEvent,
      makeEventStamp,
    });

    const requireSession = makeAcpSessionLookup(PROVIDER, sessions);

    const closeOwnedChildAssistantItems = (
      ctx: DevinSessionContext,
      owners?: ReadonlySet<string>,
    ) =>
      Effect.gen(function* () {
        for (const [itemId, owner] of ctx.assistantItemOwners) {
          if (!owner.parentAgentId || (owners && !owners.has(owner.parentAgentId))) continue;
          const scopedItemId = owner.turnId
            ? scopeAcpRuntimeItemIdForTurn(PROVIDER, owner.turnId, itemId)
            : itemId;
          if (!ctx.activeAssistantItemsWithContent.has(scopedItemId)) continue;
          yield* offerRuntimeEvent(
            ctx.lifecycleGeneration,
            makeAcpAssistantItemEvent({
              stamp: yield* makeEventStamp(),
              provider: PROVIDER,
              threadId: ctx.threadId,
              turnId: owner.turnId,
              itemId: scopedItemId,
              lifecycle: "item.completed",
              providerRefs: devinProviderRefsForAgent(ctx, owner.parentAgentId),
            }),
          );
          ctx.activeAssistantItemsWithContent.delete(scopedItemId);
          ctx.assistantItemOwners.delete(itemId);
        }
      });

    const stopSessionInternal = (
      ctx: DevinSessionContext,
      preserveTasksForResume = false,
      exitKind: "graceful" | "error" = "graceful",
    ) =>
      Effect.gen(function* () {
        if (ctx.stopped) return;
        if (exitKind === "error") {
          yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
            type: "runtime.error",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            ...(ctx.activeTurnId ? { turnId: ctx.activeTurnId } : {}),
            payload: { message: "Devin runtime exited unexpectedly.", class: "transport_error" },
          });
        }
        ctx.stopped = true;
        clearDevinActiveToolCallIdleState(ctx);
        ctx.devinStallWatchDetectedAt = undefined;
        ctx.devinSpawnStalls.clear();
        for (const subagent of ctx.devinSubagents.values()) {
          if (subagent.status !== "running") continue;
          subagent.status = "stopped";
          if (preserveTasksForResume) {
            subagent.locallyStopped = true;
            ctx.pendingTaskReconciliations.set(
              subagent.agentId,
              taskReconciliation(subagent.agentId, subagent),
            );
          }
          yield* emitDevinSubagentCompleted(
            ctx,
            subagent,
            "stopped",
            subagent.turnId,
            undefined,
            false,
            preserveTasksForResume,
          );
          yield* emitDevinSubagentItemUpdate(ctx, subagent);
        }
        for (const shell of ctx.devinBackgroundShells.values()) {
          if (shell.status !== "running") continue;
          shell.status = "stopped";
          if (preserveTasksForResume) {
            shell.locallyStopped = true;
            ctx.pendingTaskReconciliations.set(
              shell.shellId,
              taskReconciliation(shell.shellId, shell),
            );
          }
          yield* emitDevinBackgroundShellCompleted(
            ctx,
            shell,
            "stopped",
            "Devin session stopped",
            false,
            preserveTasksForResume,
          );
        }
        yield* cancelAgentGatewayTurn(ctx.gatewaySessionLease, ctx.activeTurnId);
        ctx.gatewaySessionLease?.release();
        yield* settleAcpPendingApprovalsAsCancelled(ctx.pendingApprovals);
        yield* settleAcpPendingUserInputsAsEmptyAnswers(ctx.pendingUserInputs);
        if (ctx.sessionConfigReady !== undefined) {
          yield* Deferred.succeed(ctx.sessionConfigReady, undefined);
          ctx.sessionConfigReady = undefined;
        }
        if (ctx.resumeReplayReady !== undefined) {
          yield* Deferred.succeed(ctx.resumeReplayReady, undefined);
          ctx.resumeReplayReady = undefined;
          ctx.resumeReplayLastSuppressedAt = undefined;
        }
        yield* closeOwnedChildAssistantItems(ctx);
        if (ctx.notificationFiber) {
          yield* Fiber.interrupt(ctx.notificationFiber);
        }
        yield* Effect.ignore(Scope.close(ctx.scope, Exit.void));
        sessions.delete(ctx.threadId);
        yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
          type: "session.exited",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: ctx.threadId,
          payload: {
            exitKind,
            ...(exitKind === "error"
              ? { reason: "Devin runtime exited unexpectedly.", recoverable: true }
              : {}),
          },
        });
      });

    const waitForDevinQueuedTurnEventsDrained = (ctx: DevinSessionContext) =>
      waitForAcpQueuedTurnEventsDrained({
        sessionUpdatesEnqueuedCount: ctx.acp.sessionUpdatesEnqueuedCount,
        sessionUpdatesProcessed: () => ctx.sessionUpdatesProcessed,
        maxWaitMs: DEVIN_TURN_SETTLE_DRAIN_MAX_WAIT_MS,
        pollMs: DEVIN_TURN_SETTLE_DRAIN_POLL_MS,
      });

    const noteSuppressedDevinRuntimeEvent = (
      ctx: DevinSessionContext,
      eventTag: string,
      reason: "resume-replay" | "orphan-turn-event",
    ) =>
      Effect.gen(function* () {
        if (reason === "resume-replay") {
          ctx.resumeReplayLastSuppressedAt = Date.now();
        }
        if (!isDevinAcpDebugEnabled()) {
          return;
        }
        yield* Effect.logInfo("devin.acp.runtime_event_suppressed", {
          threadId: ctx.threadId,
          turnId: ctx.activeTurnId,
          eventTag,
          reason,
        });
      });

    const activeTurnIdForDevinRuntimeEvent = (ctx: DevinSessionContext, eventTag: string) =>
      Effect.gen(function* () {
        if (ctx.resumeReplayReady !== undefined) {
          yield* noteSuppressedDevinRuntimeEvent(ctx, eventTag, "resume-replay");
          return undefined;
        }
        if (ctx.compactingThread) {
          return undefined;
        }
        if (ctx.activeTurnId === undefined) {
          yield* noteSuppressedDevinRuntimeEvent(ctx, eventTag, "orphan-turn-event");
          return undefined;
        }
        return ctx.activeTurnId;
      });

    const { waitForAbandonedDevinCompaction, compactThread } = createDevinCompactionController({
      requireSession,
      withThreadLock,
      offerRuntimeEvent,
      makeEventStamp,
      waitForDevinQueuedTurnEventsDrained,
    });

    const registerReplayedDevinTasks = (ctx: DevinSessionContext) =>
      Effect.gen(function* () {
        for (const task of [
          ...ctx.devinSubagents.values(),
          ...ctx.devinBackgroundShells.values(),
        ]) {
          if (task.status !== "running") continue;
          const taskId = "agentId" in task ? task.agentId : task.shellId;
          if (ctx.replayRegisteredTaskIds.has(taskId)) continue;
          ctx.replayRegisteredTaskIds.add(taskId);
          yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
            type: "task.updated",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId: task.turnId,
            providerRefs: devinProviderRefsForAgent(ctx, task.parentAgentId),
            payload: {
              taskId: RuntimeTaskId.makeUnsafe(taskId),
              status: "running",
              reconcilesStop: true,
              isBackgrounded: "agentId" in task ? task.isBackground : true,
              toolUseId: task.toolCallId,
            },
          });
          if ("agentId" in task) yield* emitDevinSubagentItemUpdate(ctx, task);
        }
      });

    // Keep replay suppression until the stream goes quiet; a fixed timeout lets late historical deltas leak into the first turn.
    const settleDevinResumeReplayWhenQuiet = (ctx: DevinSessionContext) =>
      Effect.gen(function* () {
        const ready = ctx.resumeReplayReady;
        if (ready === undefined) {
          return;
        }
        const startedAt = Date.now();
        ctx.resumeReplayLastSuppressedAt = startedAt;
        while (ctx.resumeReplayReady !== undefined) {
          const now = Date.now();
          const lastSuppressedAt = ctx.resumeReplayLastSuppressedAt ?? startedAt;
          const quietForMs = now - lastSuppressedAt;
          const elapsedMs = now - startedAt;
          if (
            quietForMs >= DEVIN_RESUME_REPLAY_QUIET_MS ||
            elapsedMs >= DEVIN_RESUME_REPLAY_HARD_TIMEOUT_MS
          ) {
            const timedOut = elapsedMs >= DEVIN_RESUME_REPLAY_HARD_TIMEOUT_MS;
            yield* registerReplayedDevinTasks(ctx);
            ctx.resumeReplayReady = undefined;
            ctx.resumeReplayLastSuppressedAt = undefined;
            if (timedOut) {
              yield* Effect.logWarning("devin.acp.resume_replay_quiet_wait_timeout", {
                threadId: ctx.threadId,
                elapsedMs,
              });
            }
            yield* Deferred.succeed(ready, undefined);
            return;
          }
          yield* Effect.sleep(Math.min(DEVIN_RESUME_REPLAY_QUIET_MS - quietForMs, 50));
        }
        yield* Deferred.succeed(ready, undefined);
      });

    const startSession: DevinAdapterShape["startSession"] = (input) =>
      cancelWedgeRecovery(input.threadId).pipe(Effect.andThen(startDevinSession(input)));

    const startDevinSession = (
      input: Parameters<DevinAdapterShape["startSession"]>[0],
      recoverySession?: DevinSessionContext,
    ): ReturnType<DevinAdapterShape["startSession"]> =>
      withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          if (input.provider !== undefined && input.provider !== PROVIDER) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
            });
          }

          const cwd = resolveAcpSessionCwd(input.cwd, serverConfig);
          if (cwd === undefined) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: "cwd is required and no server cwd fallback is available.",
            });
          }

          const devinModelSelection =
            input.modelSelection?.provider === PROVIDER ? input.modelSelection : undefined;
          const providerDevinOptions = readDevinProviderStartOptions(input.providerOptions);
          const configuredEnvironment = {
            ...devinSettings.environment,
            ...providerDevinOptions?.environment,
          };
          const providerEnvironment = {
            ...process.env,
            ...configuredEnvironment,
          };

          const existing = sessions.get(input.threadId);
          if (
            recoverySession !== undefined &&
            (existing !== recoverySession ||
              existing.stopped ||
              existing.activeTurnId !== undefined ||
              existing.turnStarting)
          ) {
            return yield* Effect.interrupt;
          }
          const preserveTasksForResume =
            existing !== undefined &&
            parseDevinResume(input.resumeCursor)?.sessionId === existing.acpSessionId;
          if (existing && !existing.stopped) {
            yield* stopSessionInternal(existing, preserveTasksForResume);
          }

          const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
          const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
          const sessionScope = yield* Scope.make("sequential");
          let sessionScopeTransferred = false;

          const gatewaySessionLease = acquireAgentGatewaySessionLease(
            agentGatewayCredentials,
            input.threadId,
            PROVIDER,
            input,
          );

          yield* Effect.addFinalizer(() =>
            sessionScopeTransferred ? Effect.void : Scope.close(sessionScope, Exit.void),
          );
          yield* Effect.addFinalizer(() =>
            sessionScopeTransferred || !gatewaySessionLease
              ? Effect.void
              : Effect.sync(gatewaySessionLease.release),
          );

          let ctx!: DevinSessionContext;
          const resume = parseDevinResume(input.resumeCursor);
          const resumeSessionId = resume?.sessionId;
          const acpNativeLoggers = makeAcpNativeLoggers({
            nativeEventLogger,
            provider: PROVIDER,
            threadId: input.threadId,
          });
          const acpRuntimeLoggers = makeAcpDebugLoggers({
            base: acpNativeLoggers,
            enabled: isDevinAcpDebugEnabled(),
            provider: PROVIDER,
            marker: DEVIN_ACP_TRANSPORT_DEBUG_MARKER,
            payloadLimit: DEVIN_ACP_LOG_PAYLOAD_LIMIT,
            shouldMirrorIncomingRaw: (payload) => payload.includes("devinShell"),
          });
          const effectiveModel = yield* resolveDevinStartModel({
            explicitModel: devinSettings.model,
            modelSelection: devinModelSelection,
            discoverModels: () =>
              Effect.promise(() =>
                resolveDevinBinaryPath(
                  providerDevinOptions?.binaryPath?.trim() || devinSettings.binaryPath,
                  { env: providerEnvironment },
                ),
              ).pipe(
                Effect.flatMap((discoveryBinaryPath) =>
                  discoverDevinModels(discoveryBinaryPath, {
                    ...(input.providerInstanceId ? { instanceId: input.providerInstanceId } : {}),
                    ...(Object.keys(configuredEnvironment).length > 0
                      ? { environment: configuredEnvironment }
                      : {}),
                  }),
                ),
              ),
          });
          const effectiveDevinSettings: DevinAcpRuntimeSettings = {
            ...(devinSettings.binaryPath !== undefined
              ? { binaryPath: devinSettings.binaryPath }
              : {}),
            ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
            ...(providerDevinOptions?.binaryPath !== undefined
              ? { binaryPath: providerDevinOptions.binaryPath }
              : {}),
            ...(Object.keys(configuredEnvironment).length > 0
              ? { environment: configuredEnvironment }
              : {}),
          };

          // `devin acp --model` applies only to new sessions and session/load keeps the old model, so report the cursor unusable for a fresh session.
          if (
            resume !== undefined &&
            effectiveModel !== undefined &&
            resume.model !== effectiveModel
          ) {
            yield* Effect.logInfo("devin.acp.resume.model-mismatch", {
              threadId: input.threadId,
              resumedModel: resume.model,
              model: effectiveModel,
            });
            return yield* new ProviderAdapterProcessError({
              provider: PROVIDER,
              threadId: input.threadId,
              detail: `Devin session '${resume.sessionId}' runs on ${resume.model ? `model '${resume.model}'` : "an unrecorded model"}, not '${effectiveModel}'.`,
              reason: "resume-state-unavailable",
            });
          }

          yield* Effect.logInfo("devin.acp.start", {
            marker: DEVIN_ACP_TRANSPORT_DEBUG_MARKER,
            debugEnv: DEVIN_ACP_DEBUG_ENV,
            threadId: input.threadId,
            cwd,
            resume: resumeSessionId !== undefined,
            model: effectiveDevinSettings.model,
            requestedModel: devinModelSelection?.model,
            modelVariant: devinModelSelection?.options?.modelVariant,
            reasoningEffort: devinModelSelection?.options?.reasoningEffort,
            apiKeyConfigured: hasDevinApiKeyEnv(providerEnvironment),
            alwaysApprove: input.runtimeMode === "full-access",
            binaryPath: effectiveDevinSettings.binaryPath ?? "devin",
          });

          const onChildStderrLine = (line: string) => {
            if (line.includes(DEVIN_STALL_WATCH_LOG_PATTERN)) {
              if (ctx?.activeTurnId !== undefined && ctx.devinStallWatchDetectedAt === undefined) {
                ctx.devinStallWatchDetectedAt = Date.now();
              }
              return;
            }
            const spawnStart = DEVIN_SPAWN_START_LOG_PATTERN.exec(line);
            if (spawnStart) {
              ctx?.devinSpawnStalls.set(spawnStart[1]!, Date.now());
              return;
            }
            const spawnReady = DEVIN_SPAWN_READY_LOG_PATTERN.exec(line);
            if (spawnReady) {
              ctx?.devinSpawnStalls.delete(spawnReady[1]!);
            }
          };

          const acp = yield* createAcpRuntime({
            assistantItemScope: (metadata) => readDevinSubagentContext(metadata)?.parentAgentId,
            loadReplayPolicy: { retainToolState: true },
            devinSettings: effectiveDevinSettings,
            childProcessSpawner,
            cwd,
            runtimeMode: input.runtimeMode,
            clientInfo: { name: "Qooqi", version: "0.0.0" },
            clientCapabilities: {
              elicitation: { form: {} },
              _meta: {
                "cognition.ai/subagentSupport": true,
                "cognition.ai/subagentControl": true,
              },
            },
            ...(resumeSessionId ? { resumeSessionId } : {}),
            // Keep Devin's native config and login paths intact, including APPDATA on Windows.
            ...(gatewaySessionLease && agentGatewayCredentials
              ? {
                  buildMcpServers: (initializeResult: Acp.InitializeResponse) =>
                    buildAcpQooqiMcpServers({
                      connection: gatewaySessionLease.connection,
                      initializeResult,
                      stdioProxy: agentGatewayCredentials.stdioProxy,
                    }),
                }
              : {}),
            onChildStderrLine,
            ...acpRuntimeLoggers,
          }).pipe(
            Effect.provideService(Scope.Scope, sessionScope),
            Effect.mapError(acpToAdapterError(input.threadId)),
          );

          yield* startAgentGatewaySessionLeaseExitWatcher(gatewaySessionLease, acp.awaitExit);

          const started = yield* Effect.gen(function* () {
            yield* acp.handleRequestPermission((params) =>
              Effect.gen(function* () {
                yield* logNative(input.threadId, "session/request_permission", params);

                const parsedRequest = parsePermissionRequest(params);
                const trackedToolCall = ctx?.devinToolCallStateById.get(params.toolCall.toolCallId);
                // A sparse request must keep the tracked shell classification so the coordinator's MCP auto-approval cannot cover execution.
                const permissionRequest: AcpPermissionRequest =
                  trackedToolCall?.kind === "execute"
                    ? { ...parsedRequest, kind: "execute" }
                    : parsedRequest;
                const toolCall =
                  permissionRequest.toolCall === undefined
                    ? trackedToolCall
                    : mergeToolCallState(trackedToolCall, permissionRequest.toolCall);
                const toolCallRawInput = isObject(toolCall?.data.rawInput)
                  ? toolCall.data.rawInput
                  : params.toolCall.rawInput;

                // Sparse permission metadata must not erase a tracked child's policy; explicit identities must agree and ambiguity fails closed.
                let ownerAgentId = ctx?.devinToolCallOwners.get(params.toolCall.toolCallId);
                if (ownerAgentId === null) return { outcome: { outcome: "cancelled" as const } };
                for (const metadata of [
                  trackedToolCall?.metadata,
                  params._meta,
                  params.toolCall._meta,
                ]) {
                  if (!metadata || !Object.hasOwn(metadata, DEVIN_SUBAGENT_CONTEXT_META)) continue;
                  const context = readDevinSubagentContext(metadata);
                  if (
                    !context ||
                    (ownerAgentId !== undefined && ownerAgentId !== context.parentAgentId)
                  ) {
                    ctx?.devinToolCallOwners.set(params.toolCall.toolCallId, null);
                    return { outcome: { outcome: "cancelled" as const } };
                  }
                  ownerAgentId = context.parentAgentId;
                }
                if (ownerAgentId !== undefined) {
                  ctx?.devinToolCallOwners.set(params.toolCall.toolCallId, ownerAgentId);
                }
                const owner = ownerAgentId ? ctx?.devinSubagents.get(ownerAgentId) : undefined;
                const requestTurnId = ownerAgentId ? owner?.turnId : ctx?.activeTurnId;
                const requestInteractionMode = ownerAgentId
                  ? owner?.status === "running"
                    ? owner.interactionMode
                    : undefined
                  : ctx?.activeInteractionMode;
                const policyOutcome = resolveAcpPermissionPolicy({
                  runtimeMode: input.runtimeMode,
                  interactionMode: requestInteractionMode,
                  options: params.options,
                  computerControlEnabled: ctx?.enableComputerControl === true,
                  activeTurn: ownerAgentId
                    ? owner?.status === "running" && requestInteractionMode !== undefined
                    : ctx?.activeTurnId !== undefined,
                  autoApproveQooqiTools: input.autoApproveQooqiTools === true,
                  gatewaySessionActive: gatewaySessionLease !== undefined,
                  toolCall: {
                    kind: permissionRequest.kind,
                    rawInput: toolCallRawInput,
                    metadata: params.toolCall._meta ?? params._meta,
                  },
                });
                if (policyOutcome !== undefined) {
                  return { outcome: policyOutcome };
                }

                const sessionApprovalKey = devinSessionApprovalKey(permissionRequest, toolCall);
                if (
                  sessionApprovalKey !== undefined &&
                  input.runtimeMode !== "auto" &&
                  ctx?.devinSessionApprovedRequestKeys.has(sessionApprovalKey)
                ) {
                  const sessionAllowOptionId = selectAcpPermissionOptionId(
                    "acceptForSession",
                    params.options,
                  );
                  if (sessionAllowOptionId !== undefined) {
                    return {
                      outcome: {
                        outcome: "selected" as const,
                        optionId: sessionAllowOptionId,
                      },
                    };
                  }
                }

                const toolSummary = summarizeDevinPermissionToolCall(toolCall);
                const permissionDetail =
                  permissionRequest.detail !== undefined &&
                  !isProviderGenericToolTitle(permissionRequest.detail, permissionRequest.kind)
                    ? permissionRequest.detail
                    : undefined;
                const requestId = ApprovalRequestId.makeUnsafe(crypto.randomUUID());
                const runtimeRequestId = RuntimeRequestId.makeUnsafe(requestId);
                const decision = yield* Deferred.make<ProviderApprovalDecision>();
                pendingApprovals.set(requestId, {
                  decision,
                  ownerAgentId,
                  kind: permissionRequest.kind,
                });

                yield* offerRuntimeEvent(
                  input.lifecycleGeneration,
                  makeAcpRequestOpenedEvent({
                    stamp: yield* makeEventStamp(),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    turnId: requestTurnId,
                    providerRefs: ctx ? devinProviderRefsForAgent(ctx, ownerAgentId) : undefined,
                    requestId: runtimeRequestId,
                    permissionRequest,
                    detail:
                      toolSummary.detail ??
                      permissionDetail ??
                      (typeof params.sessionId === "string"
                        ? `Session ${params.sessionId}`
                        : JSON.stringify(params).slice(0, 2000)),
                    args: {
                      ...params,
                      ...(toolSummary.toolName !== undefined
                        ? { toolName: toolSummary.toolName }
                        : {}),
                      ...(toolSummary.input !== undefined ? { input: toolSummary.input } : {}),
                    },
                    source: "acp.jsonrpc",
                    method: "session/request_permission",
                    rawPayload: params,
                  }),
                );

                const resolved = yield* Deferred.await(decision);
                pendingApprovals.delete(requestId);

                if (
                  resolved === "acceptForSession" &&
                  input.runtimeMode !== "auto" &&
                  sessionApprovalKey !== undefined
                ) {
                  ctx?.devinSessionApprovedRequestKeys.add(sessionApprovalKey);
                }

                yield* offerRuntimeEvent(
                  input.lifecycleGeneration,
                  makeAcpRequestResolvedEvent({
                    stamp: yield* makeEventStamp(),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    turnId: requestTurnId,
                    providerRefs: ctx ? devinProviderRefsForAgent(ctx, ownerAgentId) : undefined,
                    requestId: runtimeRequestId,
                    permissionRequest,
                    decision: resolved,
                  }),
                );

                if (resolved === "cancel") {
                  return { outcome: { outcome: "cancelled" } as const };
                }

                const selectedOptionId = selectAcpPermissionOptionId(resolved, params.options);
                return selectedOptionId === undefined
                  ? { outcome: { outcome: "cancelled" } as const }
                  : {
                      outcome: {
                        outcome: "selected" as const,
                        optionId: selectedOptionId,
                      },
                    };
              }),
            );

            yield* acp.handleElicitation((params) =>
              Effect.gen(function* () {
                yield* logNative(input.threadId, "session/elicitation", params);

                if (!isFormElicitationRequest(params)) {
                  return {
                    action: "decline",
                  } satisfies Acp.CreateElicitationResponse;
                }

                const ownerAgentId = readDevinSubagentContext(
                  params._meta ?? undefined,
                )?.parentAgentId;
                const owner = ownerAgentId ? ctx?.devinSubagents.get(ownerAgentId) : undefined;
                if (ownerAgentId && owner?.status !== "running")
                  return { action: "decline" } satisfies Acp.CreateElicitationResponse;
                const requestTurnId = ownerAgentId ? owner?.turnId : ctx?.activeTurnId;
                const questions = elicitationQuestionsFromRequest(params);
                const requestId = ApprovalRequestId.makeUnsafe(crypto.randomUUID());
                const runtimeRequestId = RuntimeRequestId.makeUnsafe(requestId);
                const answers = yield* Deferred.make<ProviderUserInputAnswers>();
                pendingUserInputs.set(requestId, { answers, ownerAgentId });

                yield* offerRuntimeEvent(input.lifecycleGeneration, {
                  type: "user-input.requested",
                  ...(yield* makeEventStamp()),
                  provider: PROVIDER,
                  threadId: input.threadId,
                  turnId: requestTurnId,
                  ...(ctx && ownerAgentId
                    ? { providerRefs: devinProviderRefsForAgent(ctx, ownerAgentId) }
                    : {}),
                  requestId: runtimeRequestId,
                  payload: { questions },
                  raw: {
                    source: "acp.jsonrpc",
                    method: "session/elicitation",
                    payload: params,
                  },
                });

                const resolved = yield* Deferred.await(answers);
                pendingUserInputs.delete(requestId);

                yield* offerRuntimeEvent(input.lifecycleGeneration, {
                  type: "user-input.resolved",
                  ...(yield* makeEventStamp()),
                  provider: PROVIDER,
                  threadId: input.threadId,
                  turnId: requestTurnId,
                  ...(ctx && ownerAgentId
                    ? { providerRefs: devinProviderRefsForAgent(ctx, ownerAgentId) }
                    : {}),
                  requestId: runtimeRequestId,
                  payload: { answers: resolved },
                  raw: {
                    source: "acp.jsonrpc",
                    method: "session/elicitation",
                    payload: params,
                  },
                });

                return elicitationResponseFromAnswers(params, resolved);
              }).pipe(
                Effect.catch(() =>
                  Effect.succeed({
                    action: "decline",
                  } as Acp.CreateElicitationResponse),
                ),
              ),
            );

            return yield* acp.start().pipe(
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  if (isAcpStartupTimeoutError(cause)) {
                    // Declare rejection only after the scoped ACP finalizer proves the process tree stopped; a cleanup defect propagates as uncertain delivery.
                    yield* Scope.close(sessionScope, Exit.void);
                    return yield* new ProviderAdapterProcessError({
                      provider: PROVIDER,
                      threadId: input.threadId,
                      detail: cause.message,
                      reason: "startup-failed",
                      cause,
                    });
                  }
                  return yield* resumeSessionId !== undefined &&
                  cause instanceof AcpRequestError &&
                  cause.errorMessage.trim().toLowerCase() === "failed to load session data"
                    ? new ProviderAdapterProcessError({
                        provider: PROVIDER,
                        threadId: input.threadId,
                        detail: cause.message,
                        reason: "resume-state-unavailable",
                        cause,
                      })
                    : acpToAdapterError(input.threadId)(cause);
                }),
              ),
            );
          });

          const resumeReplayReady =
            resumeSessionId !== undefined ? yield* Deferred.make<void>() : undefined;
          const nativeModel =
            resume !== undefined && started.sessionId === resume.sessionId
              ? resume.model
              : effectiveModel;
          const sessionConfigReady = yield* Deferred.make<void>();
          const now = yield* nowIso;
          const session: ProviderSession = {
            provider: PROVIDER,
            ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
            status: "ready",
            runtimeMode: input.runtimeMode,
            cwd,
            // Keep the family slug in the projection; reporting the variant UID would make the reactor restart Devin on every turn.
            model: devinModelSelection?.model ?? effectiveDevinSettings.model,
            threadId: input.threadId,
            resumeCursor: {
              schemaVersion: DEVIN_RESUME_VERSION,
              sessionId: started.sessionId,
              ...(nativeModel !== undefined ? { model: nativeModel } : {}),
            },
            createdAt: now,
            updatedAt: now,
          };

          ctx = {
            enableComputerControl: input.enableComputerControl === true,
            threadId: input.threadId,
            acpSessionId: started.sessionId,
            lifecycleGeneration: input.lifecycleGeneration,
            session,
            scope: sessionScope,
            acp,
            notificationFiber: undefined,
            pendingApprovals,
            pendingUserInputs,
            turns: [],
            activeInteractionMode: undefined,
            activeTurnId: undefined,
            activeTurnHadAssistantContent: false,
            activeAssistantItemsWithContent: new Set(),
            assistantItemOwners: new Map(),
            replayRegisteredTaskIds: new Set(),
            activeTurnFailedToolDetail: undefined,
            activePromptFiber: undefined,
            activePromptResolved: false,
            lastSettledTurnId: undefined,
            lastPlanFingerprint: undefined,
            lastTurnActivityAt: undefined,
            turnToolCallIds: new Map(),
            turnInteractionModes: new Map(),
            devinToolCallStateById: new Map(),
            devinToolCallOwners: new Map(),
            devinToolCallLifecycleById: new Map(),
            devinSubagents: new Map(),
            devinSubagentIdByToolCallId: new Map(),
            devinBackgroundShells: new Map(),
            pendingTaskReconciliations: new Map([
              ...(input.pendingTaskReconciliations ?? []).map(
                (task) => [task.taskId, task] as const,
              ),
              ...(preserveTasksForResume && existing ? existing.pendingTaskReconciliations : []),
            ]),
            devinSessionApprovedRequestKeys: new Set(),
            devinStallWatchDetectedAt: undefined,
            devinSpawnStalls: new Map(),
            devinWedgeRecoveryAttemptedFor: undefined,
            devinWedgeRecoveryInFlight: false,
            devinStartModelSelection: input.modelSelection,
            devinStartProviderOptions: input.providerOptions,
            sessionUpdatesProcessed: 0,
            sessionConfigReady,
            resumeReplayReady,
            resumeReplayLastSuppressedAt: resumeReplayReady !== undefined ? Date.now() : undefined,
            turnStarting: false,
            pendingTurnInterrupted: false,
            compactingThread: false,
            compactionFailedToolDetail: undefined,
            compactionQuietUntil: undefined,
            compactionCancelFiber: undefined,
            latestSessionCostUsd: undefined,
            stopped: false,
            gatewaySessionLease,
          };

          yield* forkDevinWedgeSupervisor(ctx);

          const nf = yield* Stream.runDrain(
            Stream.mapEffect(acp.getEvents(), (event) =>
              Effect.gen(function* () {
                // Only real turn-progress events reset the idle watchdog; mode, config and usage heartbeats must not mask a hung turn.
                if (event._tag !== "ToolCallUpdated" && isAcpTurnProgressEventTag(event._tag)) {
                  ctx.lastTurnActivityAt = Date.now();
                  ctx.devinStallWatchDetectedAt = undefined;
                  // A wedged create_session emits no ACP events, so progress proves a recorded spawn stall was a failed spawn, not a hung one.
                  ctx.devinSpawnStalls.clear();
                }
                switch (event._tag) {
                  case "ModeChanged":
                    return;

                  case "AssistantItemStarted":
                    {
                      const activeTurnId = yield* activeTurnIdForDevinRuntimeEvent(ctx, event._tag);
                      if (activeTurnId === undefined) {
                        return;
                      }
                    }
                    return;

                  case "AssistantItemCompleted":
                    {
                      const owner = ctx.assistantItemOwners.get(event.itemId);
                      const activeTurnId = owner
                        ? owner.turnId
                        : yield* activeTurnIdForDevinRuntimeEvent(ctx, event._tag);
                      if (activeTurnId === undefined && !owner) {
                        return;
                      }
                      const scopedItemId = activeTurnId
                        ? scopeAcpRuntimeItemIdForTurn(PROVIDER, activeTurnId, event.itemId)
                        : event.itemId;
                      if (!ctx.activeAssistantItemsWithContent.has(scopedItemId)) {
                        if (isDevinAcpDebugEnabled()) {
                          yield* Effect.logInfo("devin.acp.empty_assistant_item_suppressed", {
                            threadId: ctx.threadId,
                            turnId: activeTurnId,
                            itemId: scopedItemId,
                          });
                        }
                        return;
                      }
                      ctx.activeAssistantItemsWithContent.delete(scopedItemId);
                      ctx.assistantItemOwners.delete(event.itemId);
                      yield* offerRuntimeEvent(
                        input.lifecycleGeneration,
                        makeAcpAssistantItemEvent({
                          stamp: yield* makeEventStamp(),
                          provider: PROVIDER,
                          threadId: ctx.threadId,
                          turnId: activeTurnId,
                          itemId: scopedItemId,
                          lifecycle: "item.completed",
                          providerRefs: devinProviderRefsForAgent(ctx, owner?.parentAgentId),
                        }),
                      );
                    }
                    return;

                  case "PlanUpdated":
                    {
                      const activeTurnId = yield* activeTurnIdForDevinRuntimeEvent(ctx, event._tag);
                      if (activeTurnId === undefined) {
                        return;
                      }
                      yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                      yield* emitPlanUpdate(ctx, event.payload, event.rawPayload);
                    }
                    return;

                  case "ToolCallUpdated":
                    {
                      const metadata = event.toolCall.metadata;
                      if (metadata && Object.hasOwn(metadata, DEVIN_SUBAGENT_CONTEXT_META)) {
                        const declaredOwner = readDevinSubagentContext(metadata)?.parentAgentId;
                        const knownOwner = ctx.devinToolCallOwners.get(event.toolCall.toolCallId);
                        ctx.devinToolCallOwners.set(
                          event.toolCall.toolCallId,
                          declaredOwner === undefined ||
                            knownOwner === null ||
                            (knownOwner !== undefined && knownOwner !== declaredOwner)
                            ? null
                            : declaredOwner,
                        );
                      }
                      let toolCall = mergeToolCallState(
                        ctx.devinToolCallStateById.get(event.toolCall.toolCallId),
                        event.toolCall,
                      );
                      if (ctx.compactingThread) {
                        ctx.devinToolCallStateById.set(event.toolCall.toolCallId, toolCall);
                        const failedToolDetail = readAcpFailedToolDetail(event.toolCall);
                        if (failedToolDetail !== undefined) {
                          ctx.compactionFailedToolDetail = failedToolDetail;
                        }
                        return;
                      }
                      if (ctx.resumeReplayReady !== undefined || event.replayed) {
                        ctx.devinToolCallStateById.set(event.toolCall.toolCallId, toolCall);
                        const replaySubagentContext = readDevinSubagentContext(toolCall.metadata);
                        const replayStart = readDevinSubagentStart(
                          toolCall,
                          replaySubagentContext?.parentAgentId,
                          ctx.activeTurnId,
                        );
                        if (replayStart) {
                          const previous = ctx.devinSubagents.get(replayStart.agentId);
                          let subagent: DevinSubagentState = previous
                            ? {
                                ...previous,
                                ...replayStart,
                                turnId: previous.turnId ?? replayStart.turnId,
                                ...((previous.parentAgentId ?? replayStart.parentAgentId)
                                  ? {
                                      parentAgentId:
                                        previous.parentAgentId ?? replayStart.parentAgentId,
                                    }
                                  : {}),
                                isBackground: previous.isBackground || replayStart.isBackground,
                                status: previous.status,
                              }
                            : replayStart;
                          subagent = restoreTaskCorrelation(ctx, subagent.agentId, subagent);
                          subagent.interactionMode ??= subagent.turnId
                            ? ctx.turnInteractionModes.get(subagent.turnId)
                            : undefined;
                          ctx.devinSubagents.set(subagent.agentId, subagent);
                          ctx.devinSubagentIdByToolCallId.set(
                            subagent.toolCallId,
                            subagent.agentId,
                          );
                        }
                        const replayCompletion = readDevinSubagentCompletion(toolCall);
                        if (replayCompletion) {
                          const knownId = ctx.devinSubagentIdByToolCallId.get(
                            event.toolCall.toolCallId,
                          );
                          const previous =
                            ctx.devinSubagents.get(replayCompletion.agentId) ??
                            (knownId ? ctx.devinSubagents.get(knownId) : undefined);
                          let subagent: DevinSubagentState = previous ?? {
                            agentId: replayCompletion.agentId,
                            toolCallId: event.toolCall.toolCallId,
                            turnId: ctx.activeTurnId,
                            ...(replaySubagentContext?.parentAgentId
                              ? { parentAgentId: replaySubagentContext.parentAgentId }
                              : {}),
                            isBackground: false,
                            status: "running",
                          };
                          subagent = restoreTaskCorrelation(ctx, subagent.agentId, subagent);
                          if (subagent.status === "running") {
                            subagent.status = replayCompletion.success ? "completed" : "failed";
                            if (replayCompletion.summary)
                              subagent.summary = replayCompletion.summary;
                            if (ctx.pendingTaskReconciliations.delete(subagent.agentId)) {
                              yield* emitDevinSubagentCompleted(
                                ctx,
                                subagent,
                                subagent.status,
                                subagent.turnId,
                                replayCompletion.summary,
                                true,
                              );
                              yield* emitDevinSubagentItemUpdate(ctx, subagent);
                            }
                          }
                          subagent.interactionMode ??= subagent.turnId
                            ? ctx.turnInteractionModes.get(subagent.turnId)
                            : undefined;
                          ctx.devinSubagents.set(subagent.agentId, subagent);
                          ctx.devinSubagentIdByToolCallId.set(
                            subagent.toolCallId,
                            subagent.agentId,
                          );
                        }
                        const replayShell = readDevinBackgroundShellUpdate(toolCall);
                        if (replayShell) {
                          let shell = ctx.devinBackgroundShells.get(replayShell.shellId);
                          if (!shell) {
                            shell = {
                              shellId: replayShell.shellId,
                              toolCallId: event.toolCall.toolCallId,
                              ...(replaySubagentContext?.parentAgentId
                                ? { parentAgentId: replaySubagentContext.parentAgentId }
                                : {}),
                              ...(replayShell.command ? { command: replayShell.command } : {}),
                              turnId: ctx.activeTurnId,
                              status: "running",
                            };
                          } else if (replayShell.command && !shell.command) {
                            shell = { ...shell, command: replayShell.command };
                          }
                          shell = restoreTaskCorrelation(ctx, shell.shellId, shell);
                          if (
                            typeof replayShell.exitCode === "number" &&
                            shell.status === "running"
                          ) {
                            shell.status = replayShell.exitCode === 0 ? "completed" : "failed";
                            if (ctx.pendingTaskReconciliations.delete(shell.shellId)) {
                              yield* emitDevinBackgroundShellCompleted(
                                ctx,
                                shell,
                                shell.status,
                                replayShell.exitCode === 0
                                  ? undefined
                                  : `Exited with code ${replayShell.exitCode}`,
                                true,
                              );
                            }
                          }
                          ctx.devinBackgroundShells.set(shell.shellId, shell);
                        }
                        yield* noteSuppressedDevinRuntimeEvent(ctx, event._tag, "resume-replay");
                        if (ctx.resumeReplayReady === undefined) {
                          yield* registerReplayedDevinTasks(ctx);
                        }
                        return;
                      }
                      const subagentContext = readDevinSubagentContext(toolCall.metadata);
                      const parent = subagentContext?.parentAgentId
                        ? ctx.devinSubagents.get(subagentContext.parentAgentId)
                        : undefined;
                      const toolCallTurnId = ctx.turnToolCallIds.has(event.toolCall.toolCallId)
                        ? ctx.turnToolCallIds.get(event.toolCall.toolCallId)
                        : parent
                          ? parent.turnId
                          : resolveDevinToolCallUpdatedTurnId({
                              toolCallId: event.toolCall.toolCallId,
                              activeTurnId: ctx.activeTurnId,
                              resumeReplayReady: false,
                              toolCallTurnIds: ctx.turnToolCallIds,
                            });
                      const startedSubagent = readDevinSubagentStart(
                        toolCall,
                        subagentContext?.parentAgentId,
                        toolCallTurnId,
                      );
                      if (startedSubagent) {
                        const previous = ctx.devinSubagents.get(startedSubagent.agentId);
                        let subagent = previous
                          ? {
                              ...previous,
                              ...startedSubagent,
                              turnId: previous.turnId,
                              toolCallId: previous.toolCallId,
                              parentAgentId: previous.parentAgentId,
                              isBackground: previous.isBackground || startedSubagent.isBackground,
                              ...(previous.locallyStopped || startedSubagent.locallyStopped
                                ? { locallyStopped: true }
                                : {}),
                              status: previous.status,
                            }
                          : startedSubagent;
                        subagent = restoreTaskCorrelation(ctx, subagent.agentId, subagent);
                        subagent.interactionMode ??= subagent.turnId
                          ? ctx.turnInteractionModes.get(subagent.turnId)
                          : undefined;
                        ctx.devinSubagents.set(subagent.agentId, subagent);
                        ctx.devinSubagentIdByToolCallId.set(subagent.toolCallId, subagent.agentId);
                        if (previous === undefined) {
                          yield* emitDevinSubagentStarted(ctx, subagent, subagent.turnId);
                        }
                      }

                      const completion = readDevinSubagentCompletion(toolCall);
                      if (completion) {
                        const knownId = ctx.devinSubagentIdByToolCallId.get(
                          event.toolCall.toolCallId,
                        );
                        const existingSubagent =
                          ctx.devinSubagents.get(completion.agentId) ??
                          (knownId ? ctx.devinSubagents.get(knownId) : undefined);
                        let subagent: DevinSubagentState = existingSubagent ?? {
                          agentId: completion.agentId,
                          toolCallId: event.toolCall.toolCallId,
                          turnId: toolCallTurnId,
                          ...(subagentContext?.parentAgentId
                            ? { parentAgentId: subagentContext.parentAgentId }
                            : {}),
                          isBackground: false,
                          status: "running" as const,
                        };
                        subagent = restoreTaskCorrelation(ctx, subagent.agentId, subagent);
                        subagent.interactionMode ??= subagent.turnId
                          ? ctx.turnInteractionModes.get(subagent.turnId)
                          : undefined;
                        ctx.devinSubagents.set(subagent.agentId, subagent);
                        ctx.devinSubagentIdByToolCallId.set(subagent.toolCallId, subagent.agentId);
                        if (
                          existingSubagent === undefined &&
                          !ctx.pendingTaskReconciliations.has(subagent.agentId)
                        ) {
                          yield* emitDevinSubagentStarted(ctx, subagent, subagent.turnId);
                        }
                        if (
                          subagent.status === "running" ||
                          subagent.locallyStopped ||
                          ctx.pendingTaskReconciliations.has(subagent.agentId)
                        ) {
                          const locallyStopped = subagent.locallyStopped === true;
                          const awaitingConfirmation = ctx.pendingTaskReconciliations.delete(
                            subagent.agentId,
                          );
                          const reconcilesStop = locallyStopped || awaitingConfirmation;
                          subagent.status = completion.success ? "completed" : "failed";
                          subagent.locallyStopped = false;
                          if (completion.summary) subagent.summary = completion.summary;
                          yield* emitDevinSubagentCompleted(
                            ctx,
                            subagent,
                            subagent.status,
                            subagent.turnId,
                            completion.summary,
                            reconcilesStop,
                          );
                          if (reconcilesStop) yield* emitDevinSubagentItemUpdate(ctx, subagent);
                        }
                      }

                      const shellUpdate = readDevinBackgroundShellUpdate(toolCall);
                      // Devin may send the exit code as a sparse follow-up long after the tool-call snapshot was pruned.
                      let shell = shellUpdate
                        ? ctx.devinBackgroundShells.get(shellUpdate.shellId)
                        : undefined;
                      shell ??= [...ctx.devinBackgroundShells.values()].find(
                        (candidate) => candidate.toolCallId === event.toolCall.toolCallId,
                      );
                      if (shellUpdate && !shell) {
                        shell = {
                          shellId: shellUpdate.shellId,
                          toolCallId: event.toolCall.toolCallId,
                          ...(subagentContext?.parentAgentId
                            ? { parentAgentId: subagentContext.parentAgentId }
                            : {}),
                          ...(shellUpdate.command ? { command: shellUpdate.command } : {}),
                          turnId: toolCallTurnId,
                          status: "running",
                        };
                        shell = restoreTaskCorrelation(ctx, shell.shellId, shell);
                        ctx.devinBackgroundShells.set(shell.shellId, shell);
                        if (!ctx.pendingTaskReconciliations.has(shell.shellId))
                          yield* emitDevinBackgroundShellStarted(ctx, shell);
                      } else if (shell && shellUpdate?.command && !shell.command) {
                        shell = { ...shell, command: shellUpdate.command };
                        ctx.devinBackgroundShells.set(shell.shellId, shell);
                      }
                      const exitCode =
                        shellUpdate?.exitCode ??
                        readDevinBackgroundShellExitCode(toolCall.metadata);
                      // A null exit code means unknown or running in Devin's metadata; only a numeric one settles the task.
                      if (
                        shell &&
                        typeof exitCode === "number" &&
                        (shell.status === "running" ||
                          shell.locallyStopped ||
                          ctx.pendingTaskReconciliations.has(shell.shellId))
                      ) {
                        const locallyStopped = shell.locallyStopped === true;
                        const awaitingConfirmation = ctx.pendingTaskReconciliations.delete(
                          shell.shellId,
                        );
                        const reconcilesStop = locallyStopped || awaitingConfirmation;
                        shell.status = exitCode === 0 ? "completed" : "failed";
                        shell.locallyStopped = false;
                        yield* emitDevinBackgroundShellCompleted(
                          ctx,
                          shell,
                          shell.status,
                          exitCode === 0 ? undefined : `Exited with code ${exitCode}`,
                          reconcilesStop,
                        );
                      }

                      const subagentId =
                        ctx.devinSubagentIdByToolCallId.get(event.toolCall.toolCallId) ??
                        completion?.agentId;
                      const trackedSubagent = subagentId
                        ? ctx.devinSubagents.get(subagentId)
                        : undefined;
                      if (trackedSubagent) {
                        toolCall = asDevinSubagentToolCallState(toolCall, trackedSubagent);
                      }
                      ctx.devinToolCallStateById.set(event.toolCall.toolCallId, toolCall);
                      const recordedTurnId = trackedSubagent
                        ? trackedSubagent.turnId
                        : shell
                          ? shell.turnId
                          : toolCallTurnId;
                      const providerParentAgentId = trackedSubagent
                        ? trackedSubagent.parentAgentId
                        : shell
                          ? shell.parentAgentId
                          : subagentContext?.parentAgentId;
                      if (
                        parent ||
                        ((trackedSubagent || shell || recordedTurnId !== undefined) &&
                          recordedTurnId !== ctx.activeTurnId)
                      ) {
                        yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                        yield* offerRuntimeEvent(
                          input.lifecycleGeneration,
                          makeAcpToolCallEvent({
                            stamp: yield* makeEventStamp(),
                            provider: PROVIDER,
                            threadId: ctx.threadId,
                            turnId: recordedTurnId,
                            toolCall: recordedTurnId
                              ? scopeAcpToolCallStateForTurn(PROVIDER, recordedTurnId, toolCall)
                              : toolCall,
                            providerRefs: devinProviderRefsForAgent(ctx, providerParentAgentId),
                            rawPayload: event.rawPayload,
                          }),
                        );
                        return;
                      }
                      const activeTurnId = yield* activeTurnIdForDevinRuntimeEvent(ctx, event._tag);
                      if (activeTurnId === undefined) {
                        return;
                      }
                      ctx.lastTurnActivityAt = Date.now();
                      ctx.devinStallWatchDetectedAt = undefined;
                      ctx.devinSpawnStalls.clear();
                      updateDevinToolCallIdleState(ctx, toolCall);
                      ctx.turnToolCallIds.set(toolCall.toolCallId, activeTurnId);
                      yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                      const failedToolDetail = readAcpFailedToolDetail(toolCall);
                      if (failedToolDetail !== undefined) {
                        ctx.activeTurnFailedToolDetail = failedToolDetail;
                      }
                      yield* offerRuntimeEvent(
                        input.lifecycleGeneration,
                        makeAcpToolCallEvent({
                          stamp: yield* makeEventStamp(),
                          provider: PROVIDER,
                          threadId: ctx.threadId,
                          turnId: activeTurnId,
                          toolCall: scopeAcpToolCallStateForTurn(PROVIDER, activeTurnId, toolCall),
                          providerRefs: devinProviderRefsForAgent(ctx, providerParentAgentId),
                          rawPayload: event.rawPayload,
                        }),
                      );
                    }
                    return;

                  case "ContentDelta":
                    {
                      const subagentContext = readDevinSubagentContext(event.metadata);
                      const parent = subagentContext?.parentAgentId
                        ? ctx.devinSubagents.get(subagentContext.parentAgentId)
                        : undefined;
                      const activeTurnId = parent
                        ? parent.turnId
                        : yield* activeTurnIdForDevinRuntimeEvent(ctx, event._tag);
                      if (activeTurnId === undefined && !parent) {
                        return;
                      }
                      yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                      const scopedItemId = event.itemId
                        ? activeTurnId
                          ? scopeAcpRuntimeItemIdForTurn(PROVIDER, activeTurnId, event.itemId)
                          : event.itemId
                        : undefined;
                      if (isRenderableAcpAssistantDelta(event)) {
                        if (!parent) ctx.activeTurnHadAssistantContent = true;
                        if (scopedItemId !== undefined) {
                          ctx.activeAssistantItemsWithContent.add(scopedItemId);
                          ctx.assistantItemOwners.set(event.itemId ?? scopedItemId, {
                            turnId: activeTurnId,
                            parentAgentId: subagentContext?.parentAgentId,
                          });
                        }
                      }
                      yield* offerRuntimeEvent(
                        input.lifecycleGeneration,
                        makeAcpContentDeltaEvent({
                          stamp: yield* makeEventStamp(),
                          provider: PROVIDER,
                          threadId: ctx.threadId,
                          turnId: activeTurnId,
                          ...(scopedItemId ? { itemId: scopedItemId } : {}),
                          text: event.text,
                          ...(event.streamKind ? { streamKind: event.streamKind } : {}),
                          providerRefs: devinProviderRefsForAgent(
                            ctx,
                            subagentContext?.parentAgentId,
                          ),
                          rawPayload: event.rawPayload,
                        }),
                      );
                    }
                    return;

                  case "UsageUpdated":
                    {
                      const activeTurnId = yield* activeTurnIdForDevinRuntimeEvent(ctx, event._tag);
                      if (activeTurnId === undefined) {
                        return;
                      }
                      yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                      recordAcpSessionCost(ctx, event.cost);
                      yield* offerRuntimeEvent(
                        input.lifecycleGeneration,
                        makeAcpTokenUsageEvent({
                          stamp: yield* makeEventStamp(),
                          provider: PROVIDER,
                          threadId: ctx.threadId,
                          turnId: activeTurnId,
                          usage: event.usage,
                          method: "session/update",
                          rawPayload: event.rawPayload,
                        }),
                      );
                    }
                    return;
                }
              }).pipe(
                // Bump the processed count only after the handler fully ran so the drain wait cannot see an event consumed while its updates are mid-apply.
                Effect.ensuring(
                  Effect.sync(() => {
                    ctx.sessionUpdatesProcessed += 1;
                    options?.onSessionUpdateProcessed?.();
                  }),
                ),
              ),
            ),
          ).pipe(Effect.forkIn(sessionScope));

          ctx.notificationFiber = nf;
          sessions.set(input.threadId, ctx);
          sessionScopeTransferred = true;

          // The session is registered and the start scope no longer owns it, so any failure or interruption of remaining startup must tear it down.
          yield* Effect.gen(function* () {
            yield* applyDevinSessionConfiguration({
              runtime: acp,
              runtimeMode: input.runtimeMode,
              interactionMode: undefined,
            });
            yield* Deferred.succeed(sessionConfigReady, undefined);
            ctx.sessionConfigReady = undefined;

            if (resumeReplayReady !== undefined) {
              yield* settleDevinResumeReplayWhenQuiet(ctx).pipe(Effect.forkIn(ctx.scope));
              yield* Deferred.await(resumeReplayReady).pipe(
                Effect.timeoutOption(DEVIN_RESUME_REPLAY_MAX_WAIT_MS),
              );
            }

            if (resumeSessionId === undefined) {
              for (const task of ctx.pendingTaskReconciliations.values()) {
                yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
                  type: "task.completed",
                  ...(yield* makeEventStamp()),
                  provider: PROVIDER,
                  threadId: ctx.threadId,
                  turnId: task.turnId,
                  providerRefs: devinProviderRefsForAgent(ctx, task.parentAgentId),
                  payload: {
                    taskId: task.taskId,
                    status: "failed",
                    reconcilesStop: true,
                    ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
                    summary:
                      "The prior Devin session could not be resumed; this task cannot be tracked or controlled.",
                  },
                });
              }
              ctx.pendingTaskReconciliations.clear();
            }
            yield* registerReplayedDevinTasks(ctx);
            yield* offerRuntimeEvent(input.lifecycleGeneration, {
              type: "session.started",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId: input.threadId,
              payload: { resume: started.initializeResult },
            });
            yield* offerRuntimeEvent(input.lifecycleGeneration, {
              type: "session.state.changed",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId: input.threadId,
              payload: { state: "ready", reason: "Devin ACP session ready" },
            });
            yield* offerRuntimeEvent(input.lifecycleGeneration, {
              type: "thread.started",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId: input.threadId,
              payload: { providerThreadId: started.sessionId },
            });
          }).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) ? Effect.void : Effect.ignore(stopSessionInternal(ctx)),
            ),
          );

          yield* acp.awaitExit.pipe(
            Effect.andThen(
              Effect.suspend(() =>
                ctx.stopped ? Effect.void : stopSessionInternal(ctx, true, "error"),
              ),
            ),
            Effect.forkIn(wedgeRecoveryScope),
          );
          return session;
        }).pipe(Effect.scoped),
      );

    const failDevinTurnAsTimedOut = (ctx: DevinSessionContext, turnId: TurnId, idleMs: number) =>
      Effect.gen(function* () {
        const promptFiber = ctx.activePromptFiber;
        if (ctx.activeTurnId !== turnId) {
          return;
        }
        yield* cancelAgentGatewayTurn(ctx.gatewaySessionLease, turnId);
        if (!settleDevinActiveTurn(ctx, turnId)) {
          return;
        }
        const completedCost = finalizeAcpActiveTurnCost(ctx);
        const idleSeconds = Math.round(idleMs / 1000);
        const detail = `Devin stopped responding (no activity for ${idleSeconds}s); the turn was timed out.`;
        ctx.turns.push({
          id: turnId,
          items: [{ prompt: turnId, timedOut: true, idleMs }],
        });
        ctx.session = {
          ...ctx.session,
          status: "error",
          updatedAt: yield* nowIso,
          lastError: detail,
        };
        yield* Effect.logWarning("devin.acp.turn_idle_timeout", {
          threadId: ctx.threadId,
          turnId,
          idleMs,
        });
        yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
          type: "turn.completed",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: ctx.threadId,
          turnId,
          payload: {
            state: "failed",
            stopReason: null,
            errorMessage: detail,
            ...completedCost,
          },
        });
        // The cancel is forked, not awaited: a hung session/cancel on a silent child must not block the prompt-fiber interrupt or leak the watchdog.
        yield* Effect.ignore(ctx.acp.cancel).pipe(Effect.forkIn(ctx.scope));
        if (promptFiber) {
          yield* Fiber.interrupt(promptFiber);
        }
      });

    const recoverDevinWedgedTurn = (ctx: DevinSessionContext, signal: DevinWedgeSignal) =>
      Effect.gen(function* () {
        const turnId = ctx.activeTurnId;
        const stillOwnsTurn = () =>
          !ctx.stopped && sessions.get(ctx.threadId) === ctx && ctx.activeTurnId === turnId;
        if (turnId === undefined || ctx.stopped) return;
        if (ctx.pendingApprovals.size > 0 || ctx.pendingUserInputs.size > 0) return;
        if (ctx.devinWedgeRecoveryAttemptedFor === turnId) return;
        const threadRecoveries = wedgeRecoveryAtByThread.get(ctx.threadId) ?? [];
        if (
          !canRecoverDevinWedge({
            recoveryAt: threadRecoveries,
            now: Date.now(),
            maxPerWindow: wedge.maxPerThread,
            windowMs: wedge.windowMs,
          })
        ) {
          yield* Effect.logWarning("devin.acp.wedge_recovery_budget_exhausted", {
            threadId: ctx.threadId,
            turnId,
            reason: signal.kind,
          });
          yield* failDevinTurnAsTimedOut(
            ctx,
            turnId,
            signal.kind === "stall-watch" ? signal.silentMs : signal.stalledMs,
          );
          return;
        }
        if (!stillOwnsTurn()) return;
        const recovery = { turnId, cancelled: yield* Deferred.make<void>() };
        wedgeRecoveries.set(ctx.threadId, recovery);
        yield* Effect.gen(function* () {
          ctx.devinWedgeRecoveryAttemptedFor = turnId;
          wedgeRecoveryAtByThread.set(ctx.threadId, [...threadRecoveries, Date.now()].slice(-16));
          yield* Effect.logWarning("devin.acp.wedge_recovery_started", {
            threadId: ctx.threadId,
            turnId,
            reason: signal.kind,
          });
          yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
            type: "runtime.warning",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId,
            payload: { message: DEVIN_WEDGE_RECOVERY_WARNING },
          });
          const resumeCursor = ctx.session.resumeCursor;
          const cwd = ctx.session.cwd;
          const runtimeMode = ctx.session.runtimeMode;
          const interactionMode = ctx.activeInteractionMode;
          if (!stillOwnsTurn() || wedgeRecoveries.get(ctx.threadId) !== recovery) return;
          yield* interruptDevinTurn(ctx.threadId, turnId);
          if (
            wedgeRecoveries.get(ctx.threadId) !== recovery ||
            ctx.stopped ||
            sessions.get(ctx.threadId) !== ctx ||
            ctx.activeTurnId !== undefined ||
            ctx.turnStarting
          ) {
            return;
          }
          const started = yield* startDevinSession(
            {
              provider: PROVIDER,
              threadId: ctx.threadId,
              lifecycleGeneration: ctx.lifecycleGeneration,
              cwd,
              runtimeMode,
              ...(ctx.devinStartModelSelection
                ? { modelSelection: ctx.devinStartModelSelection }
                : {}),
              ...(ctx.devinStartProviderOptions
                ? { providerOptions: ctx.devinStartProviderOptions }
                : {}),
              ...(ctx.pendingTaskReconciliations.size > 0
                ? {
                    pendingTaskReconciliations: [...ctx.pendingTaskReconciliations.values()],
                  }
                : {}),
              resumeCursor,
            },
            ctx,
          );
          const restarted = sessions.get(ctx.threadId);
          if (
            wedgeRecoveries.get(ctx.threadId) !== recovery ||
            restarted === undefined ||
            restarted.stopped ||
            restarted.session !== started ||
            restarted.activeTurnId !== undefined ||
            restarted.turnStarting
          ) {
            return;
          }
          yield* sendDevinTurn({
            threadId: ctx.threadId,
            input: DEVIN_WEDGE_RECOVERY_CONTINUATION_PROMPT,
            attachments: [],
            ...(interactionMode ? { interactionMode } : {}),
          });
        }).pipe(
          Effect.raceFirst(
            Deferred.await(recovery.cancelled).pipe(Effect.andThen(Effect.interrupt)),
          ),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause) || wedgeRecoveries.get(ctx.threadId) !== recovery)
                return;
              const detail = `Devin automatic recovery failed: ${Cause.pretty(cause)}`;
              yield* Effect.logError("devin.acp.wedge_recovery_failed", {
                threadId: ctx.threadId,
                reason: signal.kind,
                cause: Cause.pretty(cause),
              });
              yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
                type: "runtime.error",
                ...(yield* makeEventStamp()),
                provider: PROVIDER,
                threadId: ctx.threadId,
                turnId,
                payload: {
                  message: detail,
                  class: "transport_error",
                  detail: { reason: "qooqi-devin.wedge-recovery" },
                },
              });
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (wedgeRecoveries.get(ctx.threadId) === recovery)
                wedgeRecoveries.delete(ctx.threadId);
            }),
          ),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            ctx.devinWedgeRecoveryInFlight = false;
          }),
        ),
      );

    const forkDevinWedgeSupervisor = (ctx: DevinSessionContext) =>
      Effect.gen(function* () {
        const loop = Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(wedge.checkIntervalMs);
            if (ctx.stopped) return;
            if (ctx.devinWedgeRecoveryInFlight) continue;
            const signal = evaluateDevinWedgeSignal({
              activeTurnId: ctx.activeTurnId,
              awaitingHuman: ctx.pendingApprovals.size > 0 || ctx.pendingUserInputs.size > 0,
              stallWatchDetectedAt: ctx.devinStallWatchDetectedAt,
              spawnStalls: ctx.devinSpawnStalls,
              now: Date.now(),
              stallFuseMs: wedge.stallFuseMs,
              spawnStallTimeoutMs: wedge.spawnStallTimeoutMs,
            });
            if (signal === undefined) continue;
            ctx.devinWedgeRecoveryInFlight = true;
            yield* recoverDevinWedgedTurn(ctx, signal).pipe(Effect.forkIn(wedgeRecoveryScope));
          }
        });
        return yield* loop.pipe(Effect.forkIn(ctx.scope));
      });

    const sendTurn: DevinAdapterShape["sendTurn"] = (input) => sendDevinTurn(input, true);

    const sendDevinTurn = (
      input: Parameters<DevinAdapterShape["sendTurn"]>[0],
      userInitiated = false,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(input.threadId);
        // compactThread holds the thread lock but sendTurn does not (turns are long), so reject rather than race a second prompt.
        if (ctx.compactingThread) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "Cannot start a turn while Devin context compaction is in progress.",
          });
        }
        // A second sendTurn during startup would clear pendingTurnInterrupted and race two ACP prompts; reject it.
        if (ctx.turnStarting) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "Another Devin turn is still starting for this thread.",
          });
        }
        if (ctx.activeTurnId !== undefined) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "Another Devin turn is already active for this thread.",
          });
        }
        if (userInitiated) wedgeRecoveries.delete(input.threadId);
        ctx.turnStarting = true;
        ctx.pendingTurnInterrupted = false;
        return yield* startDevinTurn(ctx, input).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              ctx.turnStarting = false;
            }),
          ),
        );
      });

    const startDevinTurn = (
      ctx: DevinSessionContext,
      input: Parameters<DevinAdapterShape["sendTurn"]>[0],
    ) =>
      Effect.gen(function* () {
        if (ctx.sessionConfigReady !== undefined) {
          yield* Deferred.await(ctx.sessionConfigReady);
        }
        if (ctx.resumeReplayReady !== undefined) {
          yield* Deferred.await(ctx.resumeReplayReady);
        }
        yield* waitForAbandonedDevinCompaction(ctx);
        if (ctx.stopped) {
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: PROVIDER,
            threadId: input.threadId,
          });
        }
        const turnId = TurnId.makeUnsafe(crypto.randomUUID());
        const model =
          input.modelSelection?.provider === PROVIDER ? input.modelSelection.model : undefined;
        const interactionMode = resolveAcpTurnInteractionMode(input.interactionMode);
        yield* applyDevinSessionConfiguration({
          runtime: ctx.acp,
          runtimeMode: ctx.session.runtimeMode,
          interactionMode,
        });

        const promptParts = yield* buildDevinPromptParts({
          text: input.input,
          attachments: input.attachments,
          attachmentsDir: serverConfig.attachmentsDir,
          interactionMode,
          fileSystem,
        });

        if (promptParts.length === 0) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "Turn requires non-empty text or attachments.",
          });
        }

        const harnessPolicy = takeDevinQooqiHarnessPolicyTextPart(
          ctx,
          ctx.gatewaySessionLease !== undefined,
        );
        if (harnessPolicy) {
          promptParts.unshift(harnessPolicy);
        }

        // A stop can land during pre-prompt work; opening the turn then would publish turn.started and a phantom cancel for an exited session.
        if (ctx.stopped) {
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: PROVIDER,
            threadId: input.threadId,
          });
        }
        const keptTurnId = ctx.lastSettledTurnId;
        ctx.lastSettledTurnId = undefined;
        ctx.activeTurnId = turnId;
        clearDevinActiveToolCallIdleState(ctx);
        ctx.activeTurnHadAssistantContent = false;
        for (const [itemId, owner] of ctx.assistantItemOwners) {
          if (owner.parentAgentId) continue;
          ctx.assistantItemOwners.delete(itemId);
          ctx.activeAssistantItemsWithContent.delete(
            owner.turnId ? scopeAcpRuntimeItemIdForTurn(PROVIDER, owner.turnId, itemId) : itemId,
          );
        }
        ctx.activeTurnFailedToolDetail = undefined;
        ctx.activePromptResolved = false;
        pruneDevinToolCallTurnIds(ctx.turnToolCallIds, keptTurnId);
        for (const [toolCallId, toolCall] of ctx.devinToolCallStateById) {
          const ownerAgentId = readDevinSubagentContext(toolCall.metadata)?.parentAgentId;
          const hasLiveChildOwner =
            ownerAgentId !== undefined &&
            ctx.devinSubagents.get(ownerAgentId)?.status === "running";
          if (!ctx.turnToolCallIds.has(toolCallId) && !hasLiveChildOwner) {
            ctx.devinToolCallStateById.delete(toolCallId);
          }
        }
        for (const [agentId, subagent] of ctx.devinSubagents) {
          if (
            subagent.status !== "running" &&
            !subagent.locallyStopped &&
            subagent.turnId !== keptTurnId
          ) {
            ctx.devinSubagents.delete(agentId);
          }
        }
        for (const [toolCallId, agentId] of ctx.devinSubagentIdByToolCallId) {
          if (!ctx.devinSubagents.has(agentId)) {
            ctx.devinSubagentIdByToolCallId.delete(toolCallId);
          }
        }
        for (const [shellId, shell] of ctx.devinBackgroundShells) {
          if (shell.status !== "running" && !shell.locallyStopped && shell.turnId !== keptTurnId) {
            ctx.devinBackgroundShells.delete(shellId);
          }
        }
        const retainedPolicyTurns = new Set(
          [...ctx.devinSubagents.values()]
            .filter((task) => task.status === "running")
            .map((task) => task.turnId),
        );
        retainedPolicyTurns.add(keptTurnId);
        retainedPolicyTurns.add(turnId);
        for (const id of ctx.turnInteractionModes.keys())
          if (!retainedPolicyTurns.has(id)) ctx.turnInteractionModes.delete(id);
        ctx.turnInteractionModes.set(turnId, interactionMode);
        ctx.activeInteractionMode = interactionMode;
        ctx.lastPlanFingerprint = undefined;
        ctx.lastTurnActivityAt = Date.now();
        ctx.devinStallWatchDetectedAt = undefined;
        ctx.devinSpawnStalls.clear();

        const { lastError: _lastError, ...sessionWithoutLastError } = ctx.session;
        ctx.session = {
          ...sessionWithoutLastError,
          status: "running",
          activeTurnId: turnId,
          updatedAt: yield* nowIso,
          ...(model ? { model } : {}),
        };

        yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
          type: "turn.started",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: input.threadId,
          turnId,
          payload: model ? { model } : {},
        });

        const runPrompt = Effect.suspend(() =>
          ctx.pendingTurnInterrupted || ctx.stopped
            ? Effect.interrupt
            : ctx.acp.prompt({
                prompt: promptParts,
                _meta: buildDevinPromptMeta(interactionMode),
              }),
        ).pipe(
          Effect.mapError((error) =>
            mapAcpToAdapterError(PROVIDER, input.threadId, "session/prompt", error),
          ),
          Effect.matchEffect({
            onFailure: (error) =>
              Effect.gen(function* () {
                if (ctx.activeTurnId !== turnId) return;
                ctx.activePromptResolved = true;
                yield* waitForDevinQueuedTurnEventsDrained(ctx);
                yield* cancelAgentGatewayTurn(ctx.gatewaySessionLease, turnId);
                if (!settleDevinActiveTurn(ctx, turnId)) return;
                const completedCost = finalizeAcpActiveTurnCost(ctx);
                ctx.turns.push({ id: turnId, items: [{ prompt: turnId, error }] });
                const detail = error.message;
                ctx.session = {
                  ...ctx.session,
                  status: "error",
                  updatedAt: yield* nowIso,
                  ...(model ? { model } : {}),
                  lastError: detail,
                };
                yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
                  type: "turn.completed",
                  ...(yield* makeEventStamp()),
                  provider: PROVIDER,
                  threadId: input.threadId,
                  turnId,
                  payload: {
                    state: "failed",
                    stopReason: null,
                    errorMessage: detail,
                    ...completedCost,
                  },
                });
                yield* stopSessionInternal(ctx);
              }),
            onSuccess: (result) =>
              Effect.gen(function* () {
                if (ctx.activeTurnId !== turnId) return;
                ctx.activePromptResolved = true;
                const { hadAssistantContent, failedToolDetail } =
                  yield* readAcpTurnOutcomeAfterDrain(
                    ctx,
                    waitForDevinQueuedTurnEventsDrained(ctx),
                  );
                yield* cancelAgentGatewayTurn(ctx.gatewaySessionLease, turnId);
                if (!settleDevinActiveTurn(ctx, turnId)) return;
                const completedCost = finalizeAcpActiveTurnCost(ctx);
                ctx.turns.push({ id: turnId, items: [{ prompt: turnId, result }] });
                const { lastError: _lastError, ...sessionWithoutLastError } = ctx.session;
                ctx.session = {
                  ...sessionWithoutLastError,
                  status: "ready",
                  updatedAt: yield* nowIso,
                  ...(model ? { model } : {}),
                };
                if (!hadAssistantContent && result.stopReason !== "cancelled") {
                  yield* Effect.logWarning("devin.acp.turn_completed_without_content", {
                    threadId: input.threadId,
                    turnId,
                    stopReason: result.stopReason ?? null,
                    hasUsage: result.usage !== undefined,
                  });
                }
                const completion = classifyAcpPromptTurnCompletion({
                  stopReason: result.stopReason,
                  ...(failedToolDetail !== undefined ? { failedToolDetail } : {}),
                });
                yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
                  type: "turn.completed",
                  ...(yield* makeEventStamp()),
                  provider: PROVIDER,
                  threadId: input.threadId,
                  turnId,
                  payload: {
                    state: completion.state,
                    stopReason:
                      completion.state === "cancelled" &&
                      wedgeRecoveries.get(input.threadId)?.turnId === turnId
                        ? "qooqi-devin.wedge-recovery"
                        : (result.stopReason ?? null),
                    ...(completion.errorMessage !== undefined
                      ? { errorMessage: completion.errorMessage }
                      : {}),
                    ...(result.usage ? { usage: result.usage } : {}),
                    ...completedCost,
                  },
                });
              }),
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              if (!settleDevinActiveTurn(ctx, turnId)) return;
              const completedCost = finalizeAcpActiveTurnCost(ctx);
              ctx.turns.push({
                id: turnId,
                items: [{ prompt: turnId, interrupted: true }],
              });
              const { lastError: _lastError, ...sessionWithoutLastError } = ctx.session;
              ctx.session = {
                ...sessionWithoutLastError,
                status: "ready",
                updatedAt: yield* nowIso,
                ...(model ? { model } : {}),
              };
              yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
                type: "turn.completed",
                ...(yield* makeEventStamp()),
                provider: PROVIDER,
                threadId: input.threadId,
                turnId,
                payload: {
                  state: "cancelled",
                  stopReason:
                    wedgeRecoveries.get(input.threadId)?.turnId === turnId
                      ? "qooqi-devin.wedge-recovery"
                      : "cancelled",
                  ...completedCost,
                },
              });
            }),
          ),
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(ctx.scope),
        );

        ctx.activePromptFiber = yield* runPrompt;

        const idleTimeoutMs = turnIdleBudgetMs(options, timeouts.turnIdleMs);
        if (Number.isFinite(idleTimeoutMs)) {
          yield* forkAcpAdapterTurnIdleWatchdog({
            context: ctx,
            turnId,
            idleTimeoutMs,
            currentIdleTimeoutMs: () =>
              resolveDevinCurrentIdleTimeoutMs(ctx, {
                ...timeouts,
                turnIdleMs: idleTimeoutMs,
                toolIdleMs:
                  idleTimeoutMs === timeouts.turnIdleMs
                    ? timeouts.toolIdleMs
                    : Math.max(idleTimeoutMs, timeouts.toolIdleMs),
              }),
            checkIntervalMs: watchdogIntervalMs,
            onIdleTimeout: (idleMs) => failDevinTurnAsTimedOut(ctx, turnId, idleMs),
          });
        }

        return {
          threadId: input.threadId,
          turnId,
          resumeCursor: ctx.session.resumeCursor,
        };
      });

    const stopDevinSubagentInternal = (
      ctx: DevinSessionContext,
      agentId: string,
      turnId: TurnId | undefined,
    ) =>
      Effect.gen(function* () {
        const state = ctx.devinSubagents.get(agentId);
        if (
          state?.status === "completed" ||
          state?.status === "failed" ||
          state?.status === "stopped"
        ) {
          return;
        }
        const stoppedOwners = new Set([agentId]);
        for (let changed = true; changed; ) {
          changed = false;
          for (const child of ctx.devinSubagents.values()) {
            if (
              child.parentAgentId &&
              stoppedOwners.has(child.parentAgentId) &&
              !stoppedOwners.has(child.agentId)
            ) {
              stoppedOwners.add(child.agentId);
              changed = true;
            }
          }
        }
        for (const pending of ctx.pendingApprovals.values()) {
          if (pending.ownerAgentId && stoppedOwners.has(pending.ownerAgentId))
            yield* Deferred.succeed(pending.decision, "cancel");
        }
        for (const pending of ctx.pendingUserInputs.values()) {
          if (pending.ownerAgentId && stoppedOwners.has(pending.ownerAgentId))
            yield* Deferred.succeed(pending.answers, {});
        }
        yield* ctx.acp
          .request("_cognition.ai/subagent/cancel", { sessionId: ctx.acpSessionId, agentId })
          .pipe(Effect.mapError(acpToAdapterError(ctx.threadId)), Effect.asVoid);
        yield* waitForDevinQueuedTurnEventsDrained(ctx);
        yield* closeOwnedChildAssistantItems(ctx, stoppedOwners);
        for (const stoppedAgent of stoppedOwners) {
          const current = ctx.devinSubagents.get(stoppedAgent);
          if (current?.status !== "running") continue;
          current.status = "stopped";
          current.locallyStopped = true;
          ctx.pendingTaskReconciliations.set(
            current.agentId,
            taskReconciliation(current.agentId, current),
          );
          yield* emitDevinSubagentCompleted(
            ctx,
            current,
            "stopped",
            current.turnId ?? turnId,
            undefined,
            false,
            true,
          );
          yield* emitDevinSubagentItemUpdate(ctx, current);
        }
      });

    const interruptTurn: DevinAdapterShape["interruptTurn"] = (
      threadId,
      turnId,
      providerThreadId,
    ) =>
      Effect.gen(function* () {
        if (providerThreadId !== undefined) {
          const active = yield* requireSession(threadId);
          yield* stopDevinSubagentInternal(active, providerThreadId, turnId);
          return;
        }
        const cancelledRecovery = yield* cancelWedgeRecovery(threadId, turnId);
        const ctx = sessions.get(threadId);
        if (cancelledRecovery && (!ctx || (turnId !== undefined && ctx.activeTurnId !== turnId)))
          return;
        yield* interruptDevinTurn(threadId, turnId);
      });

    const stopTask: DevinAdapterShape["stopTask"] = (threadId, taskId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const shell = ctx.devinBackgroundShells.get(taskId);
        if (shell !== undefined) {
          if (shell.status !== "running") return;
          yield* ctx.acp
            .request("_cognition.ai/terminal/killBackgroundShell", {
              sessionId: ctx.acpSessionId,
              shellId: taskId,
            })
            .pipe(
              Effect.mapError((error) =>
                mapAcpToAdapterError(PROVIDER, threadId, "terminal/killBackgroundShell", error),
              ),
            );
          yield* waitForDevinQueuedTurnEventsDrained(ctx);
          const current = ctx.devinBackgroundShells.get(taskId);
          if (current?.status !== "running") return;
          current.status = "stopped";
          current.locallyStopped = true;
          ctx.pendingTaskReconciliations.set(
            current.shellId,
            taskReconciliation(current.shellId, current),
          );
          yield* emitDevinBackgroundShellCompleted(
            ctx,
            current,
            "stopped",
            "Background shell stopped",
            false,
            true,
          );
          return;
        }
        const subagent =
          ctx.devinSubagents.get(taskId) ??
          (() => {
            const agentId = ctx.devinSubagentIdByToolCallId.get(taskId);
            return agentId ? ctx.devinSubagents.get(agentId) : undefined;
          })();
        if (!subagent) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "stopTask",
            issue: `Devin task '${taskId}' is not tracked in this session.`,
          });
        }
        yield* stopDevinSubagentInternal(ctx, subagent.agentId, subagent.turnId);
      });

    const backgroundTask: DevinAdapterShape["backgroundTask"] = (threadId, toolUseId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const existingState =
          ctx.devinSubagents.get(toolUseId) ??
          (() => {
            const agentId = ctx.devinSubagentIdByToolCallId.get(toolUseId);
            return agentId ? ctx.devinSubagents.get(agentId) : undefined;
          })();
        const state =
          existingState ??
          ({
            agentId: toolUseId,
            toolCallId: toolUseId,
            turnId: ctx.activeTurnId,
            interactionMode: ctx.activeInteractionMode,
            isBackground: false,
            status: "running",
          } satisfies DevinSubagentState);
        if (state && state.status !== "running") {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "backgroundTask",
            issue: `Devin subagent '${toolUseId}' has already finished.`,
          });
        }
        yield* ctx.acp
          .request("_cognition.ai/subagent/background", {
            sessionId: ctx.acpSessionId,
            agentId: state.agentId,
          })
          .pipe(
            Effect.mapError((error) =>
              mapAcpToAdapterError(PROVIDER, threadId, "subagent/background", error),
            ),
          );
        yield* waitForDevinQueuedTurnEventsDrained(ctx);
        const current =
          ctx.devinSubagents.get(state.agentId) ??
          [...ctx.devinSubagents.values()].find(
            (candidate) => candidate.toolCallId === state.toolCallId,
          ) ??
          (!existingState ? state : undefined);
        if (!current || current.status !== "running") return;
        current.isBackground = true;
        ctx.devinSubagents.set(current.agentId, current);
        ctx.devinSubagentIdByToolCallId.set(current.toolCallId, current.agentId);
        yield* emitDevinSubagentItemUpdate(ctx, current);
        if (ctx.devinSubagents.get(current.agentId)?.status !== "running") return;
        yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
          type: "task.updated",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: ctx.threadId,
          turnId: current.turnId,
          ...(devinProviderRefsForAgent(ctx, current.parentAgentId)
            ? { providerRefs: devinProviderRefsForAgent(ctx, current.parentAgentId) }
            : {}),
          payload: {
            taskId: RuntimeTaskId.makeUnsafe(current.agentId),
            status: "running",
            isBackgrounded: true,
            ...(current.interactionMode ? { interactionMode: current.interactionMode } : {}),
            toolUseId: current.toolCallId,
          },
        });
      });

    const interruptDevinTurn: DevinAdapterShape["interruptTurn"] = (threadId, turnId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        if (turnId !== undefined && turnId !== ctx.activeTurnId) {
          yield* Effect.logWarning("devin.acp.stale_interrupt_ignored", {
            threadId,
            requestedTurnId: turnId,
            activeTurnId: ctx.activeTurnId,
          });
          return;
        }
        const activeTurnId = turnId ?? ctx.activeTurnId;
        if (ctx.turnStarting && ctx.activePromptFiber === undefined) {
          ctx.pendingTurnInterrupted = true;
        }
        yield* withAgentGatewayTurnCancellation(
          ctx.gatewaySessionLease,
          activeTurnId,
          Effect.gen(function* () {
            yield* settleAcpPendingApprovalsAsCancelled(ctx.pendingApprovals);
            yield* settleAcpPendingUserInputsAsEmptyAnswers(ctx.pendingUserInputs);
            const activePromptFiber = ctx.activePromptFiber;
            yield* Effect.ignore(
              ctx.acp.cancel.pipe(
                Effect.mapError((error) =>
                  mapAcpToAdapterError(PROVIDER, threadId, "session/cancel", error),
                ),
              ),
            );
            if (activePromptFiber !== undefined && !ctx.activePromptResolved) {
              yield* Fiber.interrupt(activePromptFiber);
            }
          }),
        );
      });

    const respondToRequest: DevinAdapterShape["respondToRequest"] = (
      threadId,
      requestId,
      decision,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.pendingApprovals.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/request_permission",
            detail: `Unknown pending approval request: ${requestId}`,
          });
        }
        yield* Deferred.succeed(pending.decision, decision);
      });

    const respondToUserInput: DevinAdapterShape["respondToUserInput"] = (
      threadId,
      requestId,
      answers,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.pendingUserInputs.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/elicitation",
            detail: `Unknown pending user-input request: ${requestId}`,
          });
        }
        yield* Deferred.succeed(pending.answers, answers);
      });

    const readThread: DevinAdapterShape["readThread"] = (threadId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        return {
          threadId,
          turns: snapshotProviderTurns(ctx.turns),
          cwd: ctx.session.cwd ?? null,
        } satisfies ProviderThreadSnapshot;
      });

    const rollbackThread: DevinAdapterShape["rollbackThread"] = (threadId, _numTurns) =>
      Effect.gen(function* () {
        yield* requireSession(threadId);
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "rollbackThread",
          issue: "Devin does not support conversation rollback.",
        });
      });

    const stopSession: DevinAdapterShape["stopSession"] = (threadId) =>
      cancelWedgeRecovery(threadId).pipe(
        Effect.andThen(
          withThreadLock(
            threadId,
            Effect.gen(function* () {
              const ctx = sessions.get(threadId);
              if (!ctx) return;
              yield* stopSessionInternal(ctx);
            }),
          ),
        ),
      );

    const listSessions: DevinAdapterShape["listSessions"] = () =>
      Effect.sync(() => Array.from(sessions.values(), (c) => ({ ...c.session })));

    const hasSession: DevinAdapterShape["hasSession"] = (threadId) =>
      Effect.sync(() => {
        const c = sessions.get(threadId);
        return c !== undefined && !c.stopped;
      });

    const getComposerCapabilities: NonNullable<DevinAdapterShape["getComposerCapabilities"]> = () =>
      Effect.succeed({
        provider: PROVIDER,
        supportsSkillMentions: false,
        supportsSkillDiscovery: false,
        supportsNativeSlashCommandDiscovery: true,
        supportsPluginMentions: false,
        supportsPluginDiscovery: false,
        supportsRuntimeModelList: true,
        supportsThreadCompaction: true,
        supportsThreadImport: false,
      } satisfies ProviderComposerCapabilities);

    const listCommands: NonNullable<DevinAdapterShape["listCommands"]> = (
      input: ProviderListCommandsInput,
    ) => {
      const cwd = resolveAcpSessionCwd(input.cwd, serverConfig);
      const cacheKey =
        cwd === undefined
          ? undefined
          : devinDiscoveryCacheKey({
              binaryPath: input.binaryPath?.trim() || devinSettings.binaryPath?.trim() || "devin",
              cwd,
              ...(input.instanceId ? { instanceId: input.instanceId } : {}),
              ...(input.environment ? { environment: input.environment } : {}),
            });
      const cached = cacheKey === undefined ? undefined : commandDiscoveryCache.get(cacheKey);
      if (
        cacheKey !== undefined &&
        input.forceReload !== true &&
        cached &&
        cached.expiresAt > Date.now()
      ) {
        return Effect.succeed({ ...cached.result, cached: true });
      }
      return discoveryLock.withPermits(1)(
        Effect.gen(function* () {
          const cwd = resolveAcpSessionCwd(input.cwd, serverConfig);
          if (!cwd) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "listCommands",
              issue: "cwd is required and no server cwd fallback is available.",
            });
          }
          const binaryPath =
            input.binaryPath?.trim() || devinSettings.binaryPath?.trim() || "devin";
          const cacheKey = devinDiscoveryCacheKey({
            binaryPath,
            cwd,
            ...(input.instanceId ? { instanceId: input.instanceId } : {}),
            ...(input.environment ? { environment: input.environment } : {}),
          });
          const cached = commandDiscoveryCache.get(cacheKey);
          if (input.forceReload !== true && cached && cached.expiresAt > Date.now()) {
            return { ...cached.result, cached: true };
          }

          const runtime = yield* makeDevinDiscoveryRuntime({
            ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
            ...(input.environment ? { environment: input.environment } : {}),
            cwd,
          });
          yield* runtime.start();
          let commands = yield* runtime.getAvailableCommands;
          const startedAt = Date.now();
          while (commands.length === 0 && Date.now() - startedAt < 500) {
            yield* Effect.sleep(25);
            commands = yield* runtime.getAvailableCommands;
          }
          const result = {
            commands: mapDevinAcpCommands(commands),
            source: "devin-acp",
            cached: false,
          } satisfies ProviderListCommandsResult;
          setAcpDiscoveryCacheEntry(commandDiscoveryCache, cacheKey, {
            expiresAt: Date.now() + DEVIN_COMMAND_DISCOVERY_CACHE_MS,
            result,
          });
          return result;
        }).pipe(
          Effect.scoped,
          Effect.mapError((cause) =>
            cause instanceof ProviderAdapterValidationError
              ? cause
              : mapAcpToAdapterError(
                  PROVIDER,
                  ThreadId.makeUnsafe("devin-command-discovery"),
                  "command/list",
                  cause,
                ),
          ),
          Effect.timeoutOption(DEVIN_COMMAND_DISCOVERY_TIMEOUT_MS),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: PROVIDER,
                    method: "command/list",
                    detail: "Timed out while discovering Devin commands over ACP.",
                  }),
                ),
              onSome: (result) => Effect.succeed(result),
            }),
          ),
        ),
      );
    };

    const listModels: NonNullable<DevinAdapterShape["listModels"]> = (input) =>
      Effect.promise(() =>
        resolveDevinBinaryPath(input.binaryPath?.trim() || devinSettings.binaryPath, {
          env: { ...process.env, ...input.environment },
        }),
      ).pipe(
        Effect.flatMap((resolvedBinaryPath) =>
          discoverDevinModels(resolvedBinaryPath, {
            ...(input.instanceId ? { instanceId: input.instanceId } : {}),
            ...(input.environment ? { environment: input.environment } : {}),
          }),
        ),
      );

    const stopAll: DevinAdapterShape["stopAll"] = () =>
      Effect.suspend(() =>
        Effect.forEach(new Set([...sessions.keys(), ...wedgeRecoveries.keys()]), stopSession, {
          discard: true,
        }),
      );

    yield* Effect.addFinalizer(() =>
      Effect.forEach(Array.from(sessions.values()), (ctx) => stopSessionInternal(ctx), {
        discard: true,
      }).pipe(
        Effect.tap(() => PubSub.shutdown(runtimeEventPubSub)),
        Effect.tap(() => managedNativeEventLogger?.close() ?? Effect.void),
      ),
    );
    // Registered after the stopAll finalizer so LIFO teardown closes the recovery scope first, not restarting a session after stopAll.
    yield* Effect.addFinalizer(() => Scope.close(wedgeRecoveryScope, Exit.void));

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "restart-session",
        conversationRollback: "restart-session",
        supportsRuntimeModelList: true,
      },
      startSession,
      sendTurn,
      interruptTurn,
      stopTask,
      backgroundTask,
      readThread,
      rollbackThread,
      respondToRequest,
      respondToUserInput,
      stopSession,
      listSessions,
      getComposerCapabilities,
      listCommands,
      compactThread,
      listModels,
      hasSession,
      stopAll,
      ...freshMappedRuntimeEvents(Stream.fromPubSub(runtimeEventPubSub), "acp.jsonrpc"),
    } satisfies DevinAdapterShape;
  });
}

export const DevinAdapterLive = Layer.effect(DevinAdapter, makeDevinAdapter());

export function makeDevinAdapterLive(
  devinSettings: DevinAcpRuntimeSettings = {},
  options?: DevinAdapterLiveOptions,
) {
  return Layer.effect(DevinAdapter, makeDevinAdapter(devinSettings, options));
}
