import type {
  ModelInfo,
  Options as ClaudeQueryOptions,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type ProviderListAgentsResult,
  type ProviderRuntimeEvent,
  ProviderItemId,
  type ThreadId,
} from "@qooqi/contracts";
import { Clock, Duration, Effect, FileSystem, Layer, Option, Queue, Stream } from "effect";

import { acquireAgentGatewaySessionLease } from "../../agentGateway/sessionLease.ts";
import { AgentGatewayCredentials } from "../../agentGateway/Services/AgentGatewayCredentials.ts";
import { ServerConfig } from "../../config.ts";
import { loadClaudeAgentSdk } from "../claudeAgentSdk.ts";
import { nudgeClaudeTokenRefresh } from "../claudeAuthRefreshRetry.ts";
import { isClaudeChatIdentityEnabled } from "../claudeChatIdentity.ts";
import { createClaudeAdapterEventHandling } from "../claudeAdapterEventHandling.ts";
import { createClaudeAdapterEventSupport } from "../claudeAdapterEventSupport.ts";
import {
  DEFAULT_WORKFLOW_RUNTIME_POLL_INTERVAL_MS,
  PROVIDER,
  asCanonicalTurnId,
  buildEmbeddedClaudeSystemPromptAppend,
  didResumeSession,
  isClaudeSafetyRefusalMessage,
  isQuietClaudeSystemSubtype,
  makeEventStamp,
  nativeProviderRefs,
  readInstalledClaudeCliVersion,
  sdkNativeItemId,
  sdkNativeMethod,
} from "../claudeAdapterHelpers.ts";
import { createClaudeAdapterSessionLaunch } from "../claudeAdapterSessionLaunch.ts";
import { createClaudeAdapterTurnAndDiscoveryOps } from "../claudeAdapterTurnAndDiscoveryOps.ts";
import type {
  ClaudeAdapterLiveOptions,
  ClaudeProcessOwner,
  ClaudeQueryRuntime,
  ClaudeSessionContext,
  CreateClaudeQueryFn,
  EmitClaudeRuntimeErrorFn,
  EmitClaudeRuntimeWarningFn,
  ForkNativeSessionFn,
  LogClaudeNativeSdkMessageFn,
  OfferClaudeRuntimeEventFn,
  ReadNativeSessionMessagesFn,
} from "../claudeAdapterTypes.ts";
import { CLAUDE_EDGE_BLOCK_RETRY_DELAYS_MS } from "../claudeEdgeBlock.ts";
import { PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY } from "../Services/ProviderAdapter.ts";
import { ClaudeAdapter, type ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import { ProviderHealth } from "../Services/ProviderHealth.ts";
import { settleConcurrentTeardowns } from "../settleConcurrentTeardowns.ts";
import { stripDiagnosticImages } from "../stripDiagnosticImages.ts";
import { teardownProviderProcessTree } from "../supervisedProcessTeardown.ts";
import { makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";

export { claudeHomeEnvironment } from "../claudeEnvironment.ts";
export {
  buildEmbeddedClaudeSystemPromptAppend,
  isClaudeSafetyRefusalMessage,
  isQuietClaudeSystemSubtype,
  type ClaudeAdapterLiveOptions,
};

function makeClaudeAdapter(options?: ClaudeAdapterLiveOptions) {
  return Effect.gen(function* () {
    const adapterScope = yield* Effect.scope;
    const fileSystem = yield* FileSystem.FileSystem;
    const serverConfig = yield* ServerConfig;
    const providerHealth = Option.getOrUndefined(yield* Effect.serviceOption(ProviderHealth));
    if (isClaudeChatIdentityEnabled()) {
      yield* Effect.logInfo("claude.chat_identity_enabled");
    }
    const agentGatewayCredentials = Option.getOrUndefined(
      yield* Effect.serviceOption(AgentGatewayCredentials),
    );
    const nativeEventLogger =
      options?.nativeEventLogger ??
      (options?.nativeEventLogPath !== undefined
        ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
            stream: "native",
          })
        : undefined);

    // Imported on first query so boots that never open a Claude session skip the cost.
    const createQuery: CreateClaudeQueryFn = async (input: {
      readonly prompt: AsyncIterable<SDKUserMessage>;
      readonly options: ClaudeQueryOptions;
    }): Promise<ClaudeQueryRuntime> => {
      const override = options?.createQuery;
      if (override) {
        return override(input);
      }
      const { query } = await loadClaudeAgentSdk();
      input.options.abortController?.signal.throwIfAborted();
      return query({ prompt: input.prompt, options: input.options }) as ClaudeQueryRuntime;
    };
    const forkNativeSession: ForkNativeSessionFn = async (
      sessionId: string,
      forkOptions?: { readonly dir?: string; readonly upToMessageId?: string },
    ): Promise<{ sessionId: string }> => {
      const override = options?.forkNativeSession;
      if (override) {
        return override(sessionId, forkOptions);
      }
      const { forkSession } = await loadClaudeAgentSdk();
      return forkSession(sessionId, forkOptions);
    };
    const readNativeSessionMessages: ReadNativeSessionMessagesFn = async (
      sessionId,
      readOptions,
    ) => {
      const override = options?.readNativeSessionMessages;
      if (override) {
        return override(sessionId, readOptions);
      }
      const { getSessionMessages } = await loadClaudeAgentSdk();
      return getSessionMessages(sessionId, readOptions);
    };

    const teardownProcessTree = options?.teardownProcessTree ?? teardownProviderProcessTree;
    const readClaudeCliVersion = options?.readClaudeCliVersion ?? readInstalledClaudeCliVersion;
    const edgeBlockRetryDelaysMs =
      options?.edgeBlockRetryDelaysMs ?? CLAUDE_EDGE_BLOCK_RETRY_DELAYS_MS;
    const refreshClaudeCredential =
      options?.refreshClaudeCredential ??
      ((input: {
        readonly binaryPath: string;
        readonly env: NodeJS.ProcessEnv;
        readonly signal: AbortSignal;
      }) => nudgeClaudeTokenRefresh(input.binaryPath, undefined, input.signal, input.env));
    const workflowRuntimePollInterval = Duration.millis(
      options?.workflowRuntimePollIntervalMs ?? DEFAULT_WORKFLOW_RUNTIME_POLL_INTERVAL_MS,
    );

    const sessions = new Map<ThreadId, ClaudeSessionContext>();
    const failedStartupProcessOwners = new Map<ThreadId, ClaudeProcessOwner>();
    const cachedAgentsByKey = new Map<string, ProviderListAgentsResult>();
    const discoveredModelsByKey = new Map<string, ReadonlyArray<ModelInfo>>();
    const runtimeEventQueue = yield* Queue.bounded<ProviderRuntimeEvent>(
      PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY,
    );
    const cacheClock = yield* Clock.Clock;

    const acquireGatewaySessionLease = (input: Parameters<ClaudeAdapterShape["startSession"]>[0]) =>
      acquireAgentGatewaySessionLease(agentGatewayCredentials, input.threadId, PROVIDER, input);

    const offerRuntimeEvent: OfferClaudeRuntimeEventFn = (context, event) =>
      Queue.offer(runtimeEventQueue, {
        ...(stripDiagnosticImages(event) as ProviderRuntimeEvent),
        ...(event.providerInstanceId === undefined && context.session.providerInstanceId
          ? { providerInstanceId: context.session.providerInstanceId }
          : {}),
        ...(context.lifecycleGeneration !== undefined
          ? { lifecycleGeneration: context.lifecycleGeneration }
          : {}),
      }).pipe(Effect.asVoid);

    const logNativeSdkMessage: LogClaudeNativeSdkMessageFn = (
      context: ClaudeSessionContext,
      message: SDKMessage,
    ) =>
      Effect.gen(function* () {
        if (!nativeEventLogger) {
          return;
        }

        const observedAt = new Date().toISOString();
        const itemId = sdkNativeItemId(message);

        yield* nativeEventLogger.write(
          {
            observedAt,
            event: {
              id:
                "uuid" in message && typeof message.uuid === "string"
                  ? message.uuid
                  : crypto.randomUUID(),
              kind: "notification",
              provider: PROVIDER,
              createdAt: observedAt,
              method: sdkNativeMethod(message),
              ...(typeof message.session_id === "string"
                ? { providerThreadId: message.session_id }
                : {}),
              ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
              ...(itemId ? { itemId: ProviderItemId.makeUnsafe(itemId) } : {}),
              payload: message,
            },
          },
          context.session.threadId,
        );
      });

    const emitRuntimeError: EmitClaudeRuntimeErrorFn = (context, message, cause, errorCode) =>
      Effect.gen(function* () {
        if (cause !== undefined) {
          void cause;
        }
        const turnState = context.turnState;
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "runtime.error",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
          payload: {
            message,
            class: "provider_error",
            ...(errorCode ? { errorCode } : {}),
            ...(cause !== undefined ? { detail: cause } : {}),
          },
          providerRefs: nativeProviderRefs(context),
        });
      });

    const emitRuntimeWarning: EmitClaudeRuntimeWarningFn = (context, message, detail) =>
      Effect.gen(function* () {
        const turnState = context.turnState;
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "runtime.warning",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
          payload: {
            message,
            ...(detail !== undefined ? { detail } : {}),
          },
          providerRefs: nativeProviderRefs(context),
        });
      });

    const eventSupport = createClaudeAdapterEventSupport({
      adapterScope,
      fileSystem,
      sessions,
      workflowRuntimePollInterval,
      offerRuntimeEvent,
      emitRuntimeError,
      emitRuntimeWarning,
    });

    const eventHandling = createClaudeAdapterEventHandling({
      adapterScope,
      fileSystem,
      edgeBlockRetryDelaysMs,
      refreshClaudeCredential,
      logNativeSdkMessage,
      eventSupport,
    });

    const sessionLaunch = createClaudeAdapterSessionLaunch({
      serverConfig,
      providerHealth,
      cacheClock,
      options,
      createQuery,
      teardownProcessTree,
      readClaudeCliVersion,
      acquireGatewaySessionLease,
      sessions,
      failedStartupProcessOwners,
      cachedAgentsByKey,
      discoveredModelsByKey,
      eventSupport,
      runSdkStream: eventHandling.runSdkStream,
      handleStreamExit: eventHandling.handleStreamExit,
    });

    eventHandling.bindStopSessionInternal(sessionLaunch.stopSessionInternal);

    const turnAndDiscoveryOps = createClaudeAdapterTurnAndDiscoveryOps({
      adapterScope,
      fileSystem,
      serverConfig,
      options,
      createQuery,
      forkNativeSession,
      readNativeSessionMessages,
      sessions,
      cachedAgentsByKey,
      discoveredModelsByKey,
      eventSupport,
      sessionLaunch,
    });

    const drainSessions = (emitExitEvent: boolean) =>
      settleConcurrentTeardowns(
        [
          settleConcurrentTeardowns([...sessions.values()], (context) =>
            sessionLaunch.stopSessionInternal(context, { emitExitEvent }),
          ),
          settleConcurrentTeardowns([...failedStartupProcessOwners], ([threadId, owner]) =>
            sessionLaunch.teardownFailedStartupProcess(threadId, owner),
          ),
          turnAndDiscoveryOps.stopDiscoveries(),
          sessionLaunch.drainWarmAndRetiring(),
        ],
        (teardown) => teardown,
      );

    const stopAll: ClaudeAdapterShape["stopAll"] = () => drainSessions(true);
    yield* Effect.addFinalizer(() =>
      drainSessions(false).pipe(Effect.ignore, Effect.andThen(Queue.shutdown(runtimeEventQueue))),
    );

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "in-session",
        conversationRollback: "restart-session",
        supportsSkillMentions: false,
        supportsSkillDiscovery: false,
        supportsNativeSlashCommandDiscovery: true,
        supportsPluginMentions: false,
        supportsPluginDiscovery: false,
        supportsRuntimeModelList: true,
        supportsTurnSteering: true,
        supportsLiveTurnDiffPatch: false,
        supportsForkThroughTurn: true,
      },
      startSession: sessionLaunch.startSession,
      prewarmSession: sessionLaunch.prewarmSession,
      releasePrewarmedSession: sessionLaunch.releasePrewarmedSession,
      didResumeSession,
      prepareSessionReplacement: sessionLaunch.prepareSessionReplacement,
      prepareClaudeCompactionSwap: sessionLaunch.prepareClaudeCompactionSwap,
      getClaudeCacheObservation: turnAndDiscoveryOps.getClaudeCacheObservation,
      startClaudeCompaction: turnAndDiscoveryOps.startClaudeCompaction,
      cancelClaudeCompactionDiscovery: turnAndDiscoveryOps.cancelClaudeCompactionDiscovery,
      sendTurn: turnAndDiscoveryOps.sendTurn,
      steerTurn: turnAndDiscoveryOps.steerTurn,
      interruptTurn: turnAndDiscoveryOps.interruptTurn,
      stopTask: turnAndDiscoveryOps.stopTask,
      backgroundTask: turnAndDiscoveryOps.backgroundTask,
      steerSubagent: turnAndDiscoveryOps.steerSubagent,
      readThread: turnAndDiscoveryOps.readThread,
      rollbackThread: turnAndDiscoveryOps.rollbackThread,
      forkThread: turnAndDiscoveryOps.forkThread,
      respondToRequest: turnAndDiscoveryOps.respondToRequest,
      respondToUserInput: turnAndDiscoveryOps.respondToUserInput,
      stopSession: sessionLaunch.stopSession,
      listSessions: turnAndDiscoveryOps.listSessions,
      hasSession: turnAndDiscoveryOps.hasSession,
      stopAll,
      getComposerCapabilities: turnAndDiscoveryOps.getComposerCapabilities,
      listCommands: turnAndDiscoveryOps.listCommands,
      listSkills: turnAndDiscoveryOps.listSkills,
      listModels: turnAndDiscoveryOps.listModels,
      listAgents: turnAndDiscoveryOps.listAgents,
      streamEvents: Stream.fromQueue(runtimeEventQueue),
      runtimeEventDelivery: "fresh-ids-once",
    } satisfies ClaudeAdapterShape;
  });
}

export const ClaudeAdapterLive = Layer.effect(ClaudeAdapter, makeClaudeAdapter());

export function makeClaudeAdapterLive(options?: ClaudeAdapterLiveOptions) {
  return Layer.effect(ClaudeAdapter, makeClaudeAdapter(options));
}
