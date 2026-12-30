import {
  ORCHESTRATION_WS_CHANNELS,
  ORCHESTRATION_WS_METHODS,
  WS_CHANNELS,
  WS_METHODS,
  WS_PROJECT_IMPORT_LOOKUP_CAPABILITY,
  WS_TURN_DISPATCH_SETTLEMENT_CAPABILITY,
  WsRpcError,
  type ClientOrchestrationCommand,
  type GitCreateDetachedWorktreeResult,
  type GitHubProjectProvisionResult,
  type GitRunStackedActionResult,
  type OrchestrationEvent,
  type OrchestrationThreadStreamItem,
  type ProjectFileChangeEvent,
  type ProjectWatchFileInput,
  type ServerConfig,
  type ServerProviderStatusesUpdatedPayload,
  type ServerSettingsUpdatedPayload,
  type WsBootstrapNegotiateResult,
  type WsCompatibilityError,
  type WsPush,
  type WsPushChannel,
  type WsPushMessage,
} from "@qooqi/contracts";
import { diagnosticIssueReason } from "@qooqi/shared/diagnosticIssue";
import {
  classifyWsRequest,
  makeWsRequestCapacityError,
  WS_REQUEST_CLASS_LIMITS,
  type WsRequestClass,
} from "@qooqi/shared/wsRequestClass";
import { Effect, ManagedRuntime, Schema, Scope } from "effect";
import { RpcClient, RpcClientError } from "effect/unstable/rpc";

import { t } from "./i18n/bootTranslator";
import {
  getRpcCapacityRetryAfterMs,
  getUnaryRpcCapacityRetryDelayMs,
  isRpcCapacityExceededError,
  UNARY_RPC_CAPACITY_QUEUE_WAIT_MS,
} from "./lib/expensiveReadRetry";
import { recordFeedbackError } from "./lib/feedbackLog";
import { readWorkspaceFrame } from "./lib/hosts/workspaceFrame";
import {
  ProductTurnObserver,
  productRpcActivity,
  trackProductAnalytics,
  trackReliabilityIssue,
} from "./lib/productAnalytics";
import { recordRendererActivity, rendererRpcActivity } from "./lib/rendererErrorDiagnostics";
import { isRequestOutcomeUnknown } from "./lib/requestOutcome";
import { RpcRequestQueue, RpcRequestQueueWaitExpiredError } from "./lib/rpcRequestQueue";
import {
  classifyRpcTransportFailure,
  describeTransportFailureForDiagnostics,
  type RpcTransportFailure,
  formatTransportFailureMessage,
} from "./lib/rpcTransportFailure";
import {
  refreshThreadSubscriptionInputImpl,
  startChannelStreamImpl,
  startLifecycleStreamImpl,
  startProjectAgentEventStreamImpl,
  startProjectFileChangeStreamImpl,
  startShellStreamImpl,
  startThreadStreamImpl,
  stopChannelStreamImpl,
  type WsChannelHost,
} from "./wsTransportChannels";
import { trackWsTurnSettlement, type WsTransportState } from "./wsTransportEvents";
import {
  claimShellPrefetchImpl,
  claimThreadPrefetchImpl,
  dropShellPrefetchImpl,
  dropThreadPrefetchImpl,
  prefetchStartupStreamsImpl,
  resetStartupPrefetchImpl,
  type ShellPrefetchBuffer,
  type ThreadPrefetchBuffer,
  type WsPrefetchHost,
} from "./wsTransportPrefetch";
import {
  awaitWithAbort,
  delayMs,
  inboxRecapsRefusalForHost,
  isRuntimeInterruptFailure,
  makeRequestAbortScope,
  matesRefusalForHost,
  omitNullUserInputAnswers,
  storageRefusalForHost,
  swarmsRefusalForHost,
  WsTransportRequestInterruptedError,
  WsTransportRpcError,
  type FeatureSession,
  type RpcClientInstance,
  type WsRequestOptions,
} from "./wsTransportProtocol";
import {
  createInitialWsRecoveryState,
  isWsRecoveryTripped,
  wsRecoveryOnApplicationSuccess,
  wsRecoveryOnEscalationCheck,
  wsRecoveryOnProtocolFailure,
  wsRecoveryOnScheduled,
  wsRecoveryOnScheduledRunStart,
  wsRecoveryOnSessionAdopted,
  wsRecoveryOnTripped,
  type WsRecoveryState,
} from "./wsTransportRecovery";
import {
  adoptNegotiationImpl,
  closeRuntimeImpl,
  createSessionImpl,
  negotiateCompatibilityImpl,
  openReconnectSessionImpl,
  probeFeatureConnectionImpl,
  reconnectImpl,
  takeCurrentRuntimeImpl,
  type WsRemoteConnectionPause,
  type WsRuntimeResources,
  type WsSessionHost,
} from "./wsTransportSession";
import {
  runProjectProvisionStreamImpl,
  runRecoverableGitActionImpl,
  runWorktreeSetupStreamImpl,
  settleTurnDispatchImpl,
  type WsStreamActionHost,
} from "./wsTransportStreamActions";
import {
  projectFileChangeStreamKey,
  threadStreamInputsEqual,
  type ProjectFileChangeSubscription,
  type PushListener,
  type WsShellStreamFailure,
  type WsThreadStreamFailure,
} from "./wsTransportStreamPolicy";
import {
  resetAllTransportStreamRetries,
  resetTransportStreamRetries,
  startTransportStream,
  stopTransportStream,
  type WsStreamRunnerHost,
} from "./wsTransportStreamRunner";
import {
  getTerminalCompatibilityError,
  isTerminalConnectionFailure,
  rawSocketUrl,
  readLocalBackendUncompressedOverride,
  shouldDeclineCompressionForLocalBackend,
} from "./wsTransportUrls";

export {
  inboxRecapsRefusalForHost,
  isRuntimeInterruptFailure,
  makeRequestAbortScope,
  matesRefusalForHost,
  storageRefusalForHost,
  swarmsRefusalForHost,
  WsTransportRequestInterruptedError,
  type WsRequestOptions,
} from "./wsTransportProtocol";
export {
  getProjectFileWatchRetryDelayMs,
  getReconnectRetryDelayMs,
  getResnapshotRetryDelayMs,
  getSnapshotFaultRetryDelayMs,
  getStreamCapacityRetryDelayMs,
  getStreamDuplicateRetryDelayMs,
  getThreadSnapshotBootstrapRetryDelayMs,
  getUnaryRpcCapacityRetryDelayMs,
  getUnexpectedStreamCompletionRetryDelayMs,
  isServerLifecyclePushChannel,
  MAX_PROJECT_FILE_WATCH_RETRY_ATTEMPTS,
  MAX_RESNAPSHOT_RETRY_ATTEMPTS,
  MAX_STREAM_DUPLICATE_RETRY_ATTEMPTS,
  MAX_THREAD_SNAPSHOT_BOOTSTRAP_RETRY_ATTEMPTS,
  MAX_UNARY_RPC_CAPACITY_RETRY_ATTEMPTS,
  projectFileChangeStreamKey,
  resolveStreamAdmissionRetry,
  shouldKeepServerLifecycleStream,
  shouldReconnectAfterStreamFailure,
  SNAPSHOT_FAULT_RETRY_MS,
  threadStreamInputsEqual,
  type StreamAdmissionRetry,
  type WsShellStreamFailure,
  type WsThreadStreamFailure,
} from "./wsTransportStreamPolicy";
export {
  getTerminalCompatibilityError,
  isTerminalCompatibilityFailure,
  LOCAL_BACKEND_UNCOMPRESSED_STORAGE_KEY,
  makeFeatureSocketUrl,
  makeNegotiateHttpUrl,
  makeSocketUrl,
  negotiateOverHttp,
  rawSocketUrl,
  RemoteConnectionUnavailableError,
  serverIdentityChanged,
  shouldDeclineCompressionForLocalBackend,
} from "./wsTransportUrls";

const REQUEST_TIMEOUT_MS = 60_000;
const STREAM_BACKED_REQUEST_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.gitRunStackedAction,
  WS_METHODS.gitCreateDetachedWorktree,
  WS_METHODS.projectsProvisionFromGitHub,
]);
/** A socket-level protocol failure must revive the session: the latched currentError fails every request until the runtime is replaced. */
const DEFECT_CIRCUIT_BREAKER_THRESHOLD = 2;
const RECOVERY_ESCALATION_LOG_MS = 20_000;
const TRIPPED_RECOVERY_MESSAGE =
  "Connection recovery stopped. Reload the app and check the operation's status.";
const SERVER_CONFIG_BOOT_SNAPSHOT_MAX_AGE_MS = 10_000;

export class WsTransport {
  private readonly unaryRequestQueue = new RpcRequestQueue<WsRequestClass>(WS_REQUEST_CLASS_LIMITS);
  private readonly explicitUrl: string | null;
  private readonly productTurns = new ProductTurnObserver();
  private readonly analyticsMode: "local" | "remote";
  private readonly accessErrorListeners = new Map<WsPushChannel, Set<(error: unknown) => void>>();
  private readonly listeners = new Map<string, Set<(message: WsPush) => void>>();
  private readonly stateListeners = new Set<(state: WsTransportState) => void>();
  private readonly compatibilityListeners = new Set<(issue: WsCompatibilityError | null) => void>();
  private readonly compatibilityResultListeners = new Set<
    (compatibility: WsBootstrapNegotiateResult | null) => void
  >();
  private readonly shellStreamFailureListeners = new Set<(failure: WsShellStreamFailure) => void>();
  private readonly threadStreamFailureListeners = new Set<
    (failure: WsThreadStreamFailure) => void
  >();
  private readonly latestPushByChannel = new Map<string, WsPush>();
  private latestServerConfigSnapshot: ServerConfig | null = null;
  private latestServerConfigSnapshotAtMs = 0;
  private serverConfigStreamSettled = false;
  private latestServerSettingsSnapshot: ServerSettingsUpdatedPayload["settings"] | null = null;
  private readonly initialServerConfigWaiters = new Set<(config: ServerConfig | null) => void>();
  private readonly initialServerSettingsWaiters = new Set<
    (settings: ServerSettingsUpdatedPayload["settings"] | null) => void
  >();

  private resolveInitialServerConfigWaiters(config: ServerConfig | null): void {
    if (!this.initialServerConfigWaiters || this.initialServerConfigWaiters.size === 0) return;
    for (const resolve of this.initialServerConfigWaiters) {
      resolve(config);
    }
    this.initialServerConfigWaiters.clear();
  }

  private resolveInitialServerSettingsWaiters(
    settings: ServerSettingsUpdatedPayload["settings"] | null,
  ): void {
    if (!this.initialServerSettingsWaiters || this.initialServerSettingsWaiters.size === 0) return;
    for (const resolve of this.initialServerSettingsWaiters) {
      resolve(settings);
    }
    this.initialServerSettingsWaiters.clear();
  }

  getLatestServerConfigSnapshot(): ServerConfig | null {
    if (this.latestServerConfigSnapshot === null) return null;
    if (Date.now() - this.latestServerConfigSnapshotAtMs > SERVER_CONFIG_BOOT_SNAPSHOT_MAX_AGE_MS) {
      this.latestServerConfigSnapshot = null;
      return null;
    }
    return this.latestServerConfigSnapshot;
  }

  getLatestServerSettingsSnapshot(): ServerSettingsUpdatedPayload["settings"] | null {
    return this.latestServerSettingsSnapshot;
  }

  waitForInitialServerConfigSnapshot(timeoutMs = 1500): Promise<ServerConfig | null> | null {
    const snapshot = this.getLatestServerConfigSnapshot();
    if (snapshot !== null) {
      return Promise.resolve(snapshot);
    }
    if (
      this.disposed ||
      this.serverConfigStreamSettled ||
      !this.listeners.has(WS_CHANNELS.serverConfigUpdated)
    ) {
      return null;
    }
    return new Promise((resolve) => {
      const finish = (config: ServerConfig | null) => {
        window.clearTimeout(timer);
        this.initialServerConfigWaiters.delete(finish);
        resolve(config);
      };
      const timer = window.setTimeout(() => finish(null), timeoutMs);
      this.initialServerConfigWaiters.add(finish);
    });
  }

  waitForInitialServerSettingsSnapshot(
    timeoutMs = 1500,
  ): Promise<ServerSettingsUpdatedPayload["settings"] | null> | null {
    if (this.latestServerSettingsSnapshot !== null) {
      return Promise.resolve(this.latestServerSettingsSnapshot);
    }
    if (this.disposed || !this.listeners.has(WS_CHANNELS.serverSettingsUpdated)) {
      return null;
    }
    return new Promise((resolve) => {
      const finish = (settings: ServerSettingsUpdatedPayload["settings"] | null) => {
        window.clearTimeout(timer);
        this.initialServerSettingsWaiters.delete(finish);
        resolve(settings);
      };
      const timer = window.setTimeout(() => finish(null), timeoutMs);
      this.initialServerSettingsWaiters.add(finish);
    });
  }

  private sequence = 0;
  private sessionVersion = 0;
  private state: WsTransportState = "connecting";
  private openedAtMs = 0;
  private disposed = false;
  private readonly runtimeByClient = new WeakMap<
    RpcClientInstance,
    ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>
  >();
  private runtime: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never> | null = null;
  private clientScope: Scope.Closeable | null = null;
  // Aborted by dispose() so an in-flight negotiation cannot resurrect a runtime after teardown.
  private readonly lifetime = new AbortController();
  private clientPromise: Promise<RpcClientInstance>;
  private reconnectPromise: Promise<RpcClientInstance> | null = null;
  private reconnectFailures = 0;
  private remoteRetryNotBefore = 0;
  private readonly backendReady: Promise<void> | null;
  private backendStarting = false;
  private remoteRecoveryVersion = 0;
  private remoteConnectionPause: WsRemoteConnectionPause | null = null;
  private readonly streamCleanups = new Map<string, () => void>();
  private readonly streamSettled = new Map<string, Promise<void>>();
  private readonly streamCapacityRetries = new Map<string, number>();
  private readonly streamDuplicateRetries = new Map<string, number>();
  private readonly streamThreadBootstrapRetries = new Map<string, number>();
  private readonly streamResnapshotRetries = new Map<string, number>();
  private readonly projectFileWatchRetries = new Map<string, number>();
  private readonly streamCapacityRetryTimers = new Map<string, number>();
  private readonly streamOverflowRetries = new Map<string, number>();
  private readonly streamCompletionRetries = new Map<string, number>();
  private readonly streamCompletionRetryTimers = new Map<string, number>();
  private readonly activeThreadStreamInputs = new Map<string, unknown>();
  private shellSubscribed = false;
  // An explicit subscribeShell needs a restart once the snapshot was delivered; before that the pending snapshot satisfies it.
  private shellSnapshotDelivered = false;
  private lastShellSequence: number | null = null;
  private serverConfigIncludesInitialSettings = false;
  private latestProviderStatuses: ServerProviderStatusesUpdatedPayload | null = null;
  private shellPrefetch: ShellPrefetchBuffer | null = null;
  private threadPrefetch: ThreadPrefetchBuffer | null = null;
  private prefetchDeliveryTimer: number | null = null;
  private prefetchCoalesceTimer: number | null = null;
  private readonly threadSubscriptions = new Map<string, unknown>();
  private readonly projectFileSubscriptions = new Map<string, ProjectFileChangeSubscription>();
  private readonly projectAgentSubscriptions = new Map<string, unknown>();
  private compatibility: WsBootstrapNegotiateResult | null = null;
  private compatibilityIssue: WsCompatibilityError | null = null;
  // Track the last server generation so reconnects across restarts still reset replayed push state after the negotiation cache clears.
  private lastServerInstanceId: string | null = null;
  private featureSessionCounter = 0;
  private currentFeatureSession: FeatureSession | null = null;
  private readonly protocolOpenTimeoutMs: number | undefined;
  private readonly declineCompression: boolean;
  private recovery: WsRecoveryState = createInitialWsRecoveryState();
  private recoveryEscalationTimer: number | null = null;
  private reconnectWakeController: AbortController | null = null;
  private readonly cleanupEnvironmentListeners: () => void;

  constructor(
    url?: string,
    private readonly options: {
      onGenerationChanged?: () => void;
      readonly protocolOpenTimeoutMs?: number;
    } = {},
  ) {
    this.explicitUrl = rawSocketUrl(url ?? null);
    this.declineCompression = shouldDeclineCompressionForLocalBackend({
      constructedWithUrl: url !== undefined,
      socketUrl: this.explicitUrl,
      inWorkspaceFrame: readWorkspaceFrame() !== undefined,
      desktopWsUrl: window.desktopBridge?.getWsUrl?.(),
      browserOverride: readLocalBackendUncompressedOverride(),
    });
    this.analyticsMode = new URL(this.explicitUrl).pathname.startsWith("/ws/remote/")
      ? "remote"
      : "local";
    this.protocolOpenTimeoutMs = options?.protocolOpenTimeoutMs;
    const wakeReconnect = () => {
      if (this.disposed || this.isRecoveryTripped()) return;
      if (this.reconnectWakeController && !this.reconnectWakeController.signal.aborted) {
        if (this.remoteRetryNotBefore > Date.now()) return;
        if (this.analyticsMode === "local") this.reconnectFailures = 0;
        this.reconnectWakeController.abort();
      }
    };
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        wakeReconnect();
      }
    };
    const hasWindowEvents =
      typeof window !== "undefined" && typeof window.addEventListener === "function";
    const hasDocumentEvents =
      typeof document !== "undefined" && typeof document.addEventListener === "function";
    if (hasWindowEvents) window.addEventListener("online", wakeReconnect);
    if (hasDocumentEvents) document.addEventListener("visibilitychange", onVisibilityChange);
    this.cleanupEnvironmentListeners = () => {
      if (hasWindowEvents) window.removeEventListener("online", wakeReconnect);
      if (hasDocumentEvents) document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    // The desktop opens its window before its backend listens; connecting earlier only fails and waits out a backoff step.
    this.backendReady =
      url === undefined
        ? (window.desktopBridge?.whenBackendReady?.().catch(() => undefined) ?? null)
        : null;
    if (this.backendReady) {
      this.backendStarting = true;
      void this.backendReady.then(() => {
        this.backendStarting = false;
      });
    }
    this.clientPromise = this.createSession().clientPromise;
    void this.clientPromise.catch((error) => {
      if (this.disposed || isTerminalConnectionFailure(error)) return;
      void this.reconnect().catch((reconnectError) => {
        if (!this.disposed && !isTerminalConnectionFailure(reconnectError)) {
          console.warn("WebSocket reconnect loop stopped unexpectedly", reconnectError);
        }
      });
    });
  }

  private prefetchHost(): WsPrefetchHost {
    return {
      getDisposed: () => this.disposed,
      getShellSubscribed: () => this.shellSubscribed,
      setShellSubscribed: (value) => {
        this.shellSubscribed = value;
      },
      setShellSnapshotDelivered: (value) => {
        this.shellSnapshotDelivered = value;
      },
      getLastShellSequence: () => this.lastShellSequence,
      setLastShellSequence: (value) => {
        this.lastShellSequence = value;
      },
      getShellPrefetch: () => this.shellPrefetch,
      setShellPrefetch: (value) => {
        this.shellPrefetch = value;
      },
      getThreadPrefetch: () => this.threadPrefetch,
      setThreadPrefetch: (value) => {
        this.threadPrefetch = value;
      },
      getPrefetchDeliveryTimer: () => this.prefetchDeliveryTimer,
      setPrefetchDeliveryTimer: (value) => {
        this.prefetchDeliveryTimer = value;
      },
      getPrefetchCoalesceTimer: () => this.prefetchCoalesceTimer,
      setPrefetchCoalesceTimer: (value) => {
        this.prefetchCoalesceTimer = value;
      },
      streamCleanups: this.streamCleanups,
      threadSubscriptions: this.threadSubscriptions,
      resetStreamCapacityRetry: (key) => this.resetStreamCapacityRetry(key),
      resetStreamCompletionRetry: (key) => this.resetStreamCompletionRetry(key),
      getClient: () => this.getClient(),
      startShellStream: (client, forceRestart, options) =>
        this.startShellStream(client, forceRestart, options),
      startThreadStream: (client, threadId, input, forceRestart) =>
        this.startThreadStream(client, threadId, input, forceRestart),
      stopStream: (key, options) => this.stopStream(key, options),
      emit: (channel, data) => this.emit(channel, data),
    };
  }

  private streamRunnerHost(): WsStreamRunnerHost {
    return {
      getDisposed: () => this.disposed,
      getSessionVersion: () => this.sessionVersion,
      getRecoveryEpisodeRef: () => this.recovery.episodeRef,
      isRecoveryTripped: () => this.isRecoveryTripped(),
      getLastShellSequence: () => this.lastShellSequence,
      setLastShellSequence: (value) => {
        this.lastShellSequence = value;
      },
      streamCleanups: this.streamCleanups,
      streamSettled: this.streamSettled,
      streamCapacityRetries: this.streamCapacityRetries,
      streamDuplicateRetries: this.streamDuplicateRetries,
      streamThreadBootstrapRetries: this.streamThreadBootstrapRetries,
      streamResnapshotRetries: this.streamResnapshotRetries,
      projectFileWatchRetries: this.projectFileWatchRetries,
      streamCapacityRetryTimers: this.streamCapacityRetryTimers,
      streamOverflowRetries: this.streamOverflowRetries,
      streamCompletionRetries: this.streamCompletionRetries,
      streamCompletionRetryTimers: this.streamCompletionRetryTimers,
      activeThreadStreamInputs: this.activeThreadStreamInputs,
      threadSubscriptions: this.threadSubscriptions,
      accessErrorListeners: this.accessErrorListeners,
      getClientRuntime: (client) => this.getClientRuntime(client),
      reconnect: () => this.reconnect(),
      emitThreadStreamFailure: (failure) => this.emitThreadStreamFailure(failure),
      emitShellStreamFailure: (failure) => this.emitShellStreamFailure(failure),
    };
  }

  private streamActionHost(): WsStreamActionHost {
    return {
      getDisposed: () => this.disposed,
      getLifetimeSignal: () => this.lifetime.signal,
      getCompatibility: () => this.compatibility,
      isRecoveryTripped: () => this.isRecoveryTripped(),
      trippedRecoveryError: () => this.trippedRecoveryError(),
      getClient: () => this.getClient(),
      getClientRuntime: (client) => this.getClientRuntime(client),
      request: (method, params, options) => this.request(method, params, options),
      emit: (channel, data) => this.emit(channel, data),
    };
  }

  private channelHost(): WsChannelHost {
    return {
      ...this.prefetchHost(),
      getSessionVersion: () => this.sessionVersion,
      isRecoveryTripped: () => this.isRecoveryTripped(),
      getCompatibility: () => this.compatibility,
      getServerConfigIncludesInitialSettings: () => this.serverConfigIncludesInitialSettings,
      setServerConfigIncludesInitialSettings: (value) => {
        this.serverConfigIncludesInitialSettings = value;
      },
      setLatestServerConfigSnapshot: (value) => {
        this.latestServerConfigSnapshot = value;
      },
      setLatestServerConfigSnapshotAtMs: (value) => {
        this.latestServerConfigSnapshotAtMs = value;
      },
      setServerConfigStreamSettled: (value) => {
        this.serverConfigStreamSettled = value;
      },
      getLatestServerSettingsSnapshot: () => this.latestServerSettingsSnapshot,
      setLatestServerSettingsSnapshot: (value) => {
        this.latestServerSettingsSnapshot = value;
      },
      getLatestProviderStatuses: () => this.latestProviderStatuses,
      setLatestProviderStatuses: (value) => {
        this.latestProviderStatuses = value;
      },
      listeners: this.listeners,
      activeThreadStreamInputs: this.activeThreadStreamInputs,
      projectFileSubscriptions: this.projectFileSubscriptions,
      projectAgentSubscriptions: this.projectAgentSubscriptions,
      resolveInitialServerConfigWaiters: (config) => this.resolveInitialServerConfigWaiters(config),
      resolveInitialServerSettingsWaiters: (settings) =>
        this.resolveInitialServerSettingsWaiters(settings),
      startStream: (client, key, stream, listener, restart) =>
        this.startStream(client, key, stream, listener, restart),
      startChannelStream: (channel) => this.startChannelStream(channel),
      startLifecycleStream: (client) => this.startLifecycleStream(client),
      refreshThreadSubscriptionInput: (threadId) => this.refreshThreadSubscriptionInput(threadId),
      startProjectFileChangeStream: (client, key, subscription) =>
        this.startProjectFileChangeStream(client, key, subscription),
      startProjectAgentEventStream: (client, projectId, params) =>
        this.startProjectAgentEventStream(client, projectId, params),
    };
  }

  private sessionHost(): WsSessionHost {
    return {
      explicitUrl: this.explicitUrl,
      analyticsMode: this.analyticsMode,
      protocolOpenTimeoutMs: this.protocolOpenTimeoutMs,
      declineCompression: this.declineCompression,
      backendReady: this.backendReady,
      getLifetimeSignal: () => this.lifetime.signal,
      notifyGenerationChanged: () => this.options?.onGenerationChanged?.(),
      getDisposed: () => this.disposed,
      getSessionVersion: () => this.sessionVersion,
      setSessionVersion: (value) => {
        this.sessionVersion = value;
      },
      setSequence: (value) => {
        this.sequence = value;
      },
      setLastShellSequence: (value) => {
        this.lastShellSequence = value;
      },
      setLatestProviderStatuses: (value) => {
        this.latestProviderStatuses = value;
      },
      setLatestServerConfigSnapshot: (value) => {
        this.latestServerConfigSnapshot = value;
      },
      setServerConfigStreamSettled: (value) => {
        this.serverConfigStreamSettled = value;
      },
      setLatestServerSettingsSnapshot: (value) => {
        this.latestServerSettingsSnapshot = value;
      },
      getLastServerInstanceId: () => this.lastServerInstanceId,
      setLastServerInstanceId: (value) => {
        this.lastServerInstanceId = value;
      },
      getCompatibility: () => this.compatibility,
      nextFeatureSessionId: () => ++this.featureSessionCounter,
      setCurrentFeatureSession: (value) => {
        this.currentFeatureSession = value;
      },
      getRuntime: () => this.runtime,
      setRuntime: (value) => {
        this.runtime = value;
      },
      getClientScope: () => this.clientScope,
      setClientScope: (value) => {
        this.clientScope = value;
      },
      setClientPromise: (value) => {
        this.clientPromise = value;
      },
      getReconnectPromise: () => this.reconnectPromise,
      setReconnectPromise: (value) => {
        this.reconnectPromise = value;
      },
      getReconnectFailures: () => this.reconnectFailures,
      setReconnectFailures: (value) => {
        this.reconnectFailures = value;
      },
      getRemoteRetryNotBefore: () => this.remoteRetryNotBefore,
      setRemoteRetryNotBefore: (value) => {
        this.remoteRetryNotBefore = value;
      },
      getRemoteRecoveryVersion: () => this.remoteRecoveryVersion,
      getRemoteConnectionPause: () => this.remoteConnectionPause,
      setRemoteConnectionPause: (value) => {
        this.remoteConnectionPause = value;
      },
      getReconnectWakeController: () => this.reconnectWakeController,
      setReconnectWakeController: (value) => {
        this.reconnectWakeController = value;
      },
      getRecovery: () => this.recovery,
      setRecovery: (value) => {
        this.recovery = value;
      },
      getShellSubscribed: () => this.shellSubscribed,
      runtimeByClient: this.runtimeByClient,
      listeners: this.listeners,
      latestPushByChannel: this.latestPushByChannel,
      threadSubscriptions: this.threadSubscriptions,
      projectFileSubscriptions: this.projectFileSubscriptions,
      projectAgentSubscriptions: this.projectAgentSubscriptions,
      streamCleanups: this.streamCleanups,
      activeThreadStreamInputs: this.activeThreadStreamInputs,
      resolveInitialServerConfigWaiters: (config) => this.resolveInitialServerConfigWaiters(config),
      resolveInitialServerSettingsWaiters: (settings) =>
        this.resolveInitialServerSettingsWaiters(settings),
      isRecoveryTripped: () => this.isRecoveryTripped(),
      trippedRecoveryError: () => this.trippedRecoveryError(),
      setState: (state) => this.setState(state),
      setCompatibility: (compatibility) => this.setCompatibility(compatibility),
      setCompatibilityIssue: (issue) => this.setCompatibilityIssue(issue),
      noteProtocolFailure: (session, error) => this.noteProtocolFailure(session, error),
      noteFeatureSessionAdopted: () => this.noteFeatureSessionAdopted(),
      clearRecoveryEscalationTimer: () => this.clearRecoveryEscalationTimer(),
      maybeLogRecoveryEscalation: () => this.maybeLogRecoveryEscalation(),
      resetAllStreamCapacityRetries: () => this.resetAllStreamCapacityRetries(),
      resetAllStreamCompletionRetries: () => this.resetAllStreamCompletionRetries(),
      resetStartupPrefetch: () => this.resetStartupPrefetch(),
      negotiateCompatibility: () => this.negotiateCompatibility(),
      adoptNegotiation: (compatibility) => this.adoptNegotiation(compatibility),
      probeFeatureConnection: (client, runtime) => this.probeFeatureConnection(client, runtime),
      createSession: () => this.createSession(),
      takeCurrentRuntime: () => this.takeCurrentRuntime(),
      closeRuntime: (resources) => this.closeRuntime(resources),
      openReconnectSession: () => this.openReconnectSession(),
      startChannelStream: (channel) => this.startChannelStream(channel),
      startShellStream: (client) => this.startShellStream(client),
      refreshThreadSubscriptionInput: (threadId) => this.refreshThreadSubscriptionInput(threadId),
      startThreadStream: (client, threadId, input) =>
        this.startThreadStream(client, threadId, input),
      startProjectFileChangeStream: (client, key, subscription) =>
        this.startProjectFileChangeStream(client, key, subscription),
      startProjectAgentEventStream: (client, projectId, params) =>
        this.startProjectAgentEventStream(client, projectId, params),
    };
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    options?: WsRequestOptions,
  ): Promise<T> {
    const activity = rendererRpcActivity(method, params);
    const productActivity = productRpcActivity(method, params);
    const startedAt = performance.now();
    if (activity) recordRendererActivity(activity, "started");
    try {
      const result = await this.requestInternal<T>(method, params, options);
      if (activity) recordRendererActivity(activity, "succeeded");
      if (productActivity)
        trackProductAnalytics({
          ...productActivity,
          outcome: "succeeded",
          mode: this.analyticsMode,
          ...(productActivity.event === "feature.used"
            ? {}
            : { durationMs: Math.round(performance.now() - startedAt) }),
        });
      return result;
    } catch (error) {
      const cancelled = options?.signal?.aborted === true;
      if (!cancelled) {
        recordFeedbackError(method, diagnosticIssueReason(error));
        if (activity) recordRendererActivity(activity, "failed");
      }
      if (
        this.analyticsMode === "remote" &&
        method === WS_METHODS.serverGetEnvironment &&
        error instanceof WsTransportRequestInterruptedError &&
        error.code === "WS_REQUEST_TIMEOUT"
      ) {
        trackProductAnalytics({ event: "remote.connection-timeout", outcome: "failed" });
      }
      if (productActivity) {
        trackProductAnalytics({
          ...productActivity,
          outcome: cancelled ? "cancelled" : "failed",
          mode: this.analyticsMode,
          ...(productActivity.event === "feature.used"
            ? {}
            : { durationMs: Math.round(performance.now() - startedAt) }),
          ...(cancelled || productActivity.event === "feature.used"
            ? {}
            : {
                reason:
                  error instanceof WsTransportRequestInterruptedError
                    ? error.code === "WS_REQUEST_TIMEOUT"
                      ? "timeout"
                      : "unreachable"
                    : "other",
              }),
        });
      }
      throw error;
    }
  }

  private async requestInternal<T = unknown>(
    method: string,
    params?: unknown,
    options?: WsRequestOptions,
  ): Promise<T> {
    if (this.disposed) throw new Error("Transport disposed");
    const requestOptions: WsRequestOptions =
      options?.timeoutMs === undefined ? { ...options, timeoutMs: REQUEST_TIMEOUT_MS } : options;
    // A database backup before an upgrade can hold the backend's startup for minutes, so the deadline starts once it is ready.
    const abortScope = makeRequestAbortScope(
      requestOptions,
      this.backendStarting ? this.backendReady : null,
    );
    let uncertainTurn: Extract<ClientOrchestrationCommand, { type: "thread.turn.start" }> | null =
      null;
    let queuedRequestClass: WsRequestClass | null = null;
    let sendAdmitted = false;
    try {
      if (method === ORCHESTRATION_WS_METHODS.unsubscribeShell) {
        this.shellSubscribed = false;
        this.lastShellSequence = null;
        dropShellPrefetchImpl(this.prefetchHost());
        await awaitWithAbort(this.stopStream("orchestration.shell"), abortScope.signal);
        return undefined as T;
      }
      if (method === ORCHESTRATION_WS_METHODS.unsubscribeThread) {
        const threadId = (params as { threadId: string }).threadId;
        if (this.threadPrefetch?.threadId === threadId) dropThreadPrefetchImpl(this.prefetchHost());
        this.threadSubscriptions.delete(threadId);
        await awaitWithAbort(
          this.stopStream(`orchestration.thread:${threadId}`),
          abortScope.signal,
        );
        return undefined as T;
      }

      if (method === ORCHESTRATION_WS_METHODS.subscribeShell) {
        if (claimShellPrefetchImpl(this.prefetchHost())) {
          return undefined as T;
        }
        const wasSubscribed = this.shellSubscribed;
        this.shellSubscribed = true;
        this.resetStreamCapacityRetry("orchestration.shell");
        this.resetStreamCompletionRetry("orchestration.shell");
        const client = await awaitWithAbort(this.getClient(), abortScope.signal);
        await this.startShellStream(client, wasSubscribed && this.shellSnapshotDelivered);
        return undefined as T;
      }
      if (method === ORCHESTRATION_WS_METHODS.subscribeThread) {
        const threadId = (params as { threadId: string }).threadId;
        if (claimThreadPrefetchImpl(this.prefetchHost(), threadId, params)) {
          return undefined as T;
        }
        this.resetStreamCapacityRetry(`orchestration.thread:${threadId}`);
        this.resetStreamCompletionRetry(`orchestration.thread:${threadId}`);
        // Preserve the stored input identity so stale restart callbacks cannot supersede the newly requested stream.
        const existingInput = this.threadSubscriptions.get(threadId);
        const wasSubscribed = existingInput !== undefined;
        const input = threadStreamInputsEqual(existingInput, params) ? existingInput : params;
        this.threadSubscriptions.set(threadId, input);
        const client = await awaitWithAbort(this.getClient(), abortScope.signal);
        await this.startThreadStream(client, threadId, input as never, wasSubscribed);
        return undefined as T;
      }
      if (method === WS_METHODS.subscribeProjectAgentEvents) {
        const projectId = (params as { projectId: string }).projectId;
        const streamKey = `projectAgent.events:${projectId}`;
        this.resetStreamCapacityRetry(streamKey);
        this.resetStreamCompletionRetry(streamKey);
        this.projectAgentSubscriptions.set(projectId, params);
        const client = await awaitWithAbort(this.getClient(), abortScope.signal);
        // An unsubscribe during the connect wait already dropped the registration; only stream if this request is still registered.
        if (this.projectAgentSubscriptions.get(projectId) !== params) {
          return undefined as T;
        }
        this.startProjectAgentEventStream(client, projectId, params);
        return undefined as T;
      }

      // Take the slot before the client: a queued request holds no server lease and joins any reconnect while it waits.
      queuedRequestClass = STREAM_BACKED_REQUEST_METHODS.has(method)
        ? null
        : classifyWsRequest(method);
      const releaseSlot =
        queuedRequestClass === null
          ? undefined
          : await this.unaryRequestQueue
              .acquire(queuedRequestClass, {
                signal: abortScope.signal,
                maxWaitMs: UNARY_RPC_CAPACITY_QUEUE_WAIT_MS,
                // Waiting for a connection is not capacity: the limit expires only once the transport has been open a whole wait budget.
                canExpire: () =>
                  this.state === "open" &&
                  Date.now() - this.openedAtMs >= UNARY_RPC_CAPACITY_QUEUE_WAIT_MS,
              })
              .catch((error: unknown) => {
                throw error instanceof RpcRequestQueueWaitExpiredError && queuedRequestClass
                  ? makeWsRequestCapacityError(queuedRequestClass)
                  : error;
              });
      try {
        sendAdmitted = true;
        const client = await awaitWithAbort(this.getClient(), abortScope.signal);
        const matesRefusal = matesRefusalForHost(method, this.compatibility?.capabilities);
        if (matesRefusal) throw matesRefusal;
        const swarmsRefusal = swarmsRefusalForHost(method, this.compatibility?.capabilities);
        if (swarmsRefusal) throw swarmsRefusal;
        const inboxRecapsRefusal = inboxRecapsRefusalForHost(
          method,
          this.compatibility?.capabilities,
        );
        if (inboxRecapsRefusal) throw inboxRecapsRefusal;
        const storageRefusal = storageRefusalForHost(method, this.compatibility?.capabilities);
        if (storageRefusal) throw storageRefusal;
        if (
          method === ORCHESTRATION_WS_METHODS.settleTurnDispatch &&
          !this.compatibility?.capabilities.includes(WS_TURN_DISPATCH_SETTLEMENT_CAPABILITY)
        ) {
          throw new WsTransportRequestInterruptedError({
            message:
              "This server cannot check message delivery. Reconnect to an updated server and check the conversation before sending again.",
            code: "WS_TURN_SETTLEMENT_UNAVAILABLE",
            method,
            retryable: false,
          });
        }

        if (
          method === ORCHESTRATION_WS_METHODS.findProjectImportSessions &&
          !this.compatibility?.capabilities.includes(WS_PROJECT_IMPORT_LOOKUP_CAPABILITY)
        ) {
          throw new WsTransportRpcError({
            message: "Update the Qooqi host to search its importable conversations.",
          });
        }

        if (method === WS_METHODS.gitRunStackedAction) {
          return (await this.runRecoverableGitAction(client, params, abortScope.signal)) as T;
        }
        if (method === WS_METHODS.gitCreateDetachedWorktree) {
          return (await this.runWorktreeSetupStream(client, params, abortScope.signal)) as T;
        }
        if (method === WS_METHODS.projectsProvisionFromGitHub) {
          return (await this.runProjectProvisionStream(client, params, abortScope.signal)) as T;
        }

        const rpcInput =
          method === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? (params as { command: unknown }).command
            : (params ?? {});
        const normalizedRpcInput = omitNullUserInputAnswers(rpcInput);
        if (
          method === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          this.compatibility?.capabilities.includes(WS_TURN_DISPATCH_SETTLEMENT_CAPABILITY)
        ) {
          const command = normalizedRpcInput as ClientOrchestrationCommand;
          if (command.type === "thread.turn.start") uncertainTurn = command;
        }
        const call = (
          client as unknown as Record<
            string,
            (input: unknown) => Effect.Effect<unknown, WsTransportRpcError, never>
          >
        )[method];
        if (!call) throw new WsTransportRpcError({ message: `Unknown RPC method: ${method}` });
        const clientRuntime = this.getClientRuntime(client);
        const runOptions = abortScope.signal ? { signal: abortScope.signal } : undefined;
        let capacityAttempts = 0;
        while (true) {
          try {
            const result = (await clientRuntime.runPromise(
              call(normalizedRpcInput),
              runOptions,
            )) as T;
            this.noteApplicationSuccess(clientRuntime);
            return result;
          } catch (error) {
            // The server can still reject while it unwinds a cancelled request whose client slot is free; retry in place.
            const retryDelayMs = getUnaryRpcCapacityRetryDelayMs(error, capacityAttempts);
            if (retryDelayMs === null) throw error;
            capacityAttempts += 1;
            await delayMs(retryDelayMs, abortScope.signal);
          }
        }
      } finally {
        releaseSlot?.();
      }
    } catch (error) {
      let failure = error;
      if (abortScope.didTimeout() && queuedRequestClass !== null && !sendAdmitted) {
        failure = makeWsRequestCapacityError(queuedRequestClass);
      } else if (abortScope.didTimeout()) {
        failure = new WsTransportRequestInterruptedError({
          message: `WebSocket RPC ${method} timed out after ${requestOptions.timeoutMs}ms. The server did not finish this request in time. ${method === ORCHESTRATION_WS_METHODS.dispatchCommand ? "Check the result before retrying; the command may have been applied." : "Try again when the server responds."}`,
          code: "WS_REQUEST_TIMEOUT",
          method,
          ...(requestOptions.timeoutMs !== undefined && requestOptions.timeoutMs !== null
            ? { timeoutMs: requestOptions.timeoutMs }
            : {}),
          cause: error,
        });
      } else if (requestOptions.signal?.aborted) {
        failure = new WsTransportRequestInterruptedError({
          message: `WebSocket RPC ${method} was cancelled.`,
          code: "WS_REQUEST_ABORTED",
          method,
          cause: requestOptions.signal.reason ?? error,
        });
      } else {
        const transportFailure = classifyRpcTransportFailure(
          error,
          this.recovery.episodeRef ?? undefined,
        );
        if (transportFailure !== null) {
          recordRendererActivity("transport.reconnect", "started");
          failure = new WsTransportRequestInterruptedError({
            message: formatTransportFailureMessage(transportFailure.ref),
            code: "WS_REQUEST_RECONNECTED",
            method,
            retryable: transportFailure.delivery === "not_sent",
            delivery: transportFailure.delivery,
            cause: error,
          });
        } else if (
          isRuntimeInterruptFailure(error) ||
          Schema.is(RpcClientError.RpcClientError)(error)
        ) {
          recordRendererActivity("transport.reconnect", "started");
          failure = new WsTransportRequestInterruptedError({
            message: `WebSocket RPC ${method} was interrupted by a transport reconnect.`,
            code: "WS_REQUEST_RECONNECTED",
            method,
            cause: error,
            retryable: false,
            delivery: "unknown",
          });
        }
      }
      if (isRpcCapacityExceededError(failure)) {
        failure = new WsRpcError({
          message: t("common:qooqiIsBusyTryAgain"),
          code: failure.code,
          retryable: failure.retryable !== false,
          retryAfterMs: getRpcCapacityRetryAfterMs(failure),
          cause: failure,
        });
      }
      if (
        uncertainTurn &&
        isRequestOutcomeUnknown(failure) &&
        !this.disposed &&
        !requestOptions.signal?.aborted
      ) {
        // Keep composer ownership and staged attachments until the server gives a durable verdict; a failed acknowledgement is not a failed send.
        const finishSettlement = trackWsTurnSettlement(uncertainTurn.threadId);
        try {
          return (await this.settleTurnDispatch(uncertainTurn, requestOptions.signal)) as T;
        } catch (settlementError) {
          if (!(settlementError instanceof WsTransportRpcError))
            trackReliabilityIssue("chat.settlement_unavailable");
          if (
            !(settlementError instanceof WsTransportRpcError) &&
            (this.lifetime.signal.aborted || requestOptions.signal?.aborted)
          ) {
            throw new WsTransportRequestInterruptedError({
              message:
                "Message delivery could not be checked. Reconnect and check the conversation before sending again.",
              code: "WS_TURN_SETTLEMENT_UNAVAILABLE",
              method: ORCHESTRATION_WS_METHODS.settleTurnDispatch,
              retryable: false,
              delivery: "unknown",
              cause: settlementError,
            });
          }
          throw settlementError;
        } finally {
          finishSettlement();
        }
      }
      throw failure;
    } finally {
      abortScope.cleanup();
    }
  }

  private settleTurnDispatch(
    command: Extract<ClientOrchestrationCommand, { type: "thread.turn.start" }>,
    callerSignal?: AbortSignal,
  ): Promise<{ sequence: number }> {
    return settleTurnDispatchImpl(this.streamActionHost(), command, callerSignal);
  }

  subscribe<C extends WsPushChannel>(
    channel: C,
    listener: PushListener<C>,
    options?: {
      readonly replayLatest?: boolean;
      readonly onAccessError?: ((error: unknown) => void) | undefined;
    },
  ): () => void {
    let channelListeners = this.listeners.get(channel);
    if (!channelListeners) {
      channelListeners = new Set<(message: WsPush) => void>();
      this.listeners.set(channel, channelListeners);
      this.startChannelStream(channel);
    }

    const wrappedListener = (message: WsPush) => listener(message as WsPushMessage<C>);
    channelListeners.add(wrappedListener);
    const onAccessError = options?.onAccessError;
    if (onAccessError) {
      const listeners =
        this.accessErrorListeners.get(channel) ?? new Set<(error: unknown) => void>();
      listeners.add(onAccessError);
      this.accessErrorListeners.set(channel, listeners);
    }

    if (options?.replayLatest) {
      const latest = this.latestPushByChannel.get(channel);
      if (latest) wrappedListener(latest);
    }

    return () => {
      if (onAccessError) this.accessErrorListeners.get(channel)?.delete(onAccessError);
      channelListeners?.delete(wrappedListener);
      if (channelListeners?.size === 0) {
        this.listeners.delete(channel);
        this.stopChannelStream(channel);
      }
    };
  }

  subscribeProjectFileChange(
    input: ProjectWatchFileInput,
    listener: (event: ProjectFileChangeEvent) => void,
  ): () => void {
    const key = projectFileChangeStreamKey(input);
    let subscription = this.projectFileSubscriptions.get(key);
    const isNewSubscription = subscription === undefined;
    if (!subscription) {
      subscription = { input, listeners: new Set() };
      this.projectFileSubscriptions.set(key, subscription);
    }
    subscription.listeners.add(listener);
    const desiredSubscription = subscription;
    if (isNewSubscription) {
      void this.getClient()
        .then((client) => this.startProjectFileChangeStream(client, key, desiredSubscription))
        .catch(() => undefined);
    }

    return () => {
      desiredSubscription.listeners.delete(listener);
      if (
        desiredSubscription.listeners.size > 0 ||
        this.projectFileSubscriptions.get(key) !== desiredSubscription
      ) {
        return;
      }
      this.projectFileSubscriptions.delete(key);
      void this.stopStream(key);
    };
  }

  getLatestPush<C extends WsPushChannel>(channel: C): WsPushMessage<C> | null {
    const latest = this.latestPushByChannel.get(channel);
    return latest ? (latest as WsPushMessage<C>) : null;
  }

  onStateChange(
    listener: (state: WsTransportState) => void,
    options?: { readonly replayCurrent?: boolean },
  ): () => void {
    this.stateListeners.add(listener);
    if (options?.replayCurrent) {
      listener(this.state);
    }

    return () => {
      this.stateListeners.delete(listener);
    };
  }

  getState(): WsTransportState {
    return this.state;
  }

  getCompatibility(): WsBootstrapNegotiateResult | null {
    return this.compatibility;
  }

  onCompatibilityChange(
    listener: (compatibility: WsBootstrapNegotiateResult | null) => void,
    options?: { readonly replayCurrent?: boolean },
  ): () => void {
    this.compatibilityResultListeners.add(listener);
    if (options?.replayCurrent) listener(this.compatibility);
    return () => {
      this.compatibilityResultListeners.delete(listener);
    };
  }

  onCompatibilityIssue(
    listener: (issue: WsCompatibilityError | null) => void,
    options?: { readonly replayCurrent?: boolean },
  ): () => void {
    this.compatibilityListeners.add(listener);
    if (options?.replayCurrent) listener(this.compatibilityIssue);
    return () => {
      this.compatibilityListeners.delete(listener);
    };
  }

  onThreadStreamFailure(listener: (failure: WsThreadStreamFailure) => void): () => void {
    this.threadStreamFailureListeners.add(listener);
    return () => {
      this.threadStreamFailureListeners.delete(listener);
    };
  }

  onShellStreamFailure(listener: (failure: WsShellStreamFailure) => void): () => void {
    this.shellStreamFailureListeners.add(listener);
    return () => {
      this.shellStreamFailureListeners.delete(listener);
    };
  }

  private emitThreadStreamFailure(failure: WsThreadStreamFailure): void {
    for (const listener of this.threadStreamFailureListeners) {
      try {
        listener(failure);
      } catch {
        // Listener errors must not break transport streams.
      }
    }
  }

  private emitShellStreamFailure(failure: WsShellStreamFailure): void {
    for (const listener of this.shellStreamFailureListeners) {
      try {
        listener(failure);
      } catch {
        // Listener errors must not break transport streams.
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.cleanupEnvironmentListeners?.();
    this.reconnectWakeController = null;
    this.unaryRequestQueue.close(new Error("Transport disposed"));
    this.clearRecoveryEscalationTimer();
    // Abort pending startup waits and negotiation before either can create a runtime this teardown will not see.
    this.lifetime.abort(new Error("Transport disposed"));
    this.setState("disposed");
    this.resetAllStreamCapacityRetries();
    this.resetAllStreamCompletionRetries();
    this.resetStartupPrefetch();
    for (const cleanup of this.streamCleanups.values()) cleanup();
    this.streamCleanups.clear();
    this.activeThreadStreamInputs.clear();
    this.projectFileSubscriptions.clear();
    this.projectAgentSubscriptions.clear();
    this.threadStreamFailureListeners.clear();
    this.shellStreamFailureListeners.clear();
    this.latestServerConfigSnapshot = null;
    this.serverConfigStreamSettled = false;
    this.latestServerSettingsSnapshot = null;
    this.resolveInitialServerConfigWaiters(null);
    this.resolveInitialServerSettingsWaiters(null);
    this.currentFeatureSession = null;
    // Dispose can race with connect promises; mark them handled so test and browser teardown stay quiet.
    void this.clientPromise.catch(() => undefined);
    void this.reconnectPromise?.catch(() => undefined);
    const resources = this.takeCurrentRuntime();
    if (resources) await this.closeRuntime(resources);
  }

  private negotiateCompatibility(): Promise<WsBootstrapNegotiateResult> {
    return negotiateCompatibilityImpl(this.sessionHost());
  }

  private adoptNegotiation(compatibility: WsBootstrapNegotiateResult): void {
    adoptNegotiationImpl(this.sessionHost(), compatibility);
  }

  /** A cached negotiation skips the round trip; probe with a no-op RPC since a restarted server refuses the stale /ws upgrade (426). */
  private probeFeatureConnection(
    client: RpcClientInstance,
    runtime: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>,
  ): Promise<void> {
    return probeFeatureConnectionImpl(client, runtime);
  }

  private createSession() {
    return createSessionImpl(this.sessionHost());
  }

  resumeRemoteConnection(options?: { readonly automatic?: boolean }): void {
    if (this.disposed || this.analyticsMode !== "remote" || this.isRecoveryTripped()) return;
    const pause = this.remoteConnectionPause;
    // Controller liveness cannot repair this renderer's protocol: a 426 before remote prepare can leave an older relationship marked healthy.
    if (options?.automatic && (!pause || getTerminalCompatibilityError(pause.error))) return;
    this.remoteRecoveryVersion += 1;
    this.remoteRetryNotBefore = 0;
    if (!pause) {
      // An explicit retry already succeeded on the controller; wake a delayed negotiation without interrupting one in flight.
      this.reconnectFailures = 0;
      this.reconnectWakeController?.abort();
      return;
    }
    const resume = () => {
      if (this.disposed || this.remoteConnectionPause !== pause || this.isRecoveryTripped()) return;
      this.remoteConnectionPause = null;
      this.reconnectFailures = 0;
      this.setCompatibilityIssue(null);
      // A terminal candidate can still be disposing; start its successor before releasing bootstrap readers.
      void this.reconnect().catch(() => undefined);
      pause.resume();
    };
    if (this.reconnectPromise) void this.reconnectPromise.then(resume, resume);
    else resume();
  }

  async waitForRemoteConnectionRecovery(error: unknown): Promise<boolean> {
    if (this.analyticsMode !== "remote" || !isTerminalConnectionFailure(error)) return false;
    if (this.disposed) throw new Error("Transport disposed");
    const pause = this.remoteConnectionPause;
    if (pause) await awaitWithAbort(pause.resumed, this.lifetime.signal);
    if (this.disposed) throw new Error("Transport disposed");
    return true;
  }

  private async getClient(): Promise<RpcClientInstance> {
    if (this.remoteConnectionPause) throw this.remoteConnectionPause.error;
    if (this.isRecoveryTripped()) throw this.trippedRecoveryError();
    // Once recovery starts the last fulfilled client belongs to a detached runtime; new work must join the recovery promise.
    if (this.reconnectPromise) return this.reconnectPromise;
    try {
      return await this.clientPromise;
    } catch (error) {
      if (this.disposed) throw new Error("Transport disposed", { cause: error });
      if (this.isRecoveryTripped()) throw this.trippedRecoveryError();
      if (isTerminalConnectionFailure(error)) throw error;
      return this.reconnect();
    }
  }

  private getClientRuntime(
    client: RpcClientInstance,
  ): ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never> {
    const runtime = this.runtimeByClient.get(client);
    if (!runtime) {
      throw new Error("Missing runtime for WebSocket RPC client");
    }
    return runtime;
  }

  private takeCurrentRuntime(): WsRuntimeResources | null {
    return takeCurrentRuntimeImpl(this.sessionHost());
  }

  private closeRuntime(resources: WsRuntimeResources): Promise<void> {
    return closeRuntimeImpl(resources);
  }

  private trippedRecoveryError(): WsTransportRpcError {
    const ref = this.recovery.episodeRef;
    return new WsTransportRpcError({
      message:
        ref === null ? TRIPPED_RECOVERY_MESSAGE : `${TRIPPED_RECOVERY_MESSAGE} (ref: ${ref})`,
    });
  }

  private isRecoveryTripped(): boolean {
    return isWsRecoveryTripped(this.recovery);
  }

  /** Ordering-sensitive steps run synchronously; recovery itself is scheduled out of the Effect fiber that is about to be disposed. */
  private noteProtocolFailure(session: FeatureSession, error: unknown): void {
    if (
      this.disposed ||
      this.isRecoveryTripped() ||
      this.currentFeatureSession !== session ||
      session.failed
    )
      return;
    const failure = classifyRpcTransportFailure(error);
    if (failure === null) return;
    session.failed = true;
    if (this.state !== "open") this.setCompatibility(null);

    const reconnectPromise = this.reconnectPromise;
    const step = wsRecoveryOnProtocolFailure(this.recovery, {
      sessionId: session.id,
      isDefect: failure.reason.tag === "RpcClientDefect",
      reconnectInFlight: reconnectPromise !== null,
      defectThreshold: DEFECT_CIRCUIT_BREAKER_THRESHOLD,
    });
    this.recovery = step.state;
    if (step.decision === "ignore") return;
    if (step.decision === "trip") {
      this.tripRecovery(failure);
      return;
    }

    if (reconnectPromise !== null) {
      // A close can arrive after stream restoration's last check; retry only if this candidate is still current once that settles.
      void reconnectPromise.then(
        () => this.scheduleProtocolRecovery(session, failure),
        () => undefined,
      );
      return;
    }

    this.scheduleProtocolRecovery(session, failure);
  }

  private scheduleProtocolRecovery(session: FeatureSession, failure: RpcTransportFailure): void {
    if (this.disposed || this.currentFeatureSession !== session || !session.failed) return;
    const step = wsRecoveryOnScheduled(this.recovery, {
      sessionId: session.id,
      episodeRef: failure.ref,
      now: Date.now(),
    });
    if (!step.scheduled) return;
    this.recovery = step.state;
    console.warn(
      "[ws-transport] protocol failure",
      describeTransportFailureForDiagnostics(failure),
    );
    const episodeRef = failure.ref;
    queueMicrotask(() => this.runScheduledRecovery(episodeRef));
  }

  private runScheduledRecovery(episodeRef: string): void {
    if (this.disposed) return;
    const step = wsRecoveryOnScheduledRunStart(this.recovery, {
      episodeRef,
      currentSessionId: this.currentFeatureSession?.id,
    });
    if (!step.start) return;
    this.recovery = step.state;
    // A single probe may stay pending longer than the diagnostic threshold, so log on the episode's clock.
    this.clearRecoveryEscalationTimer();
    const firstFailureAt = step.firstFailureAt ?? Date.now();
    this.recoveryEscalationTimer = window.setTimeout(
      () => {
        this.recoveryEscalationTimer = null;
        if (this.recovery.episodeRef === episodeRef) this.maybeLogRecoveryEscalation();
      },
      Math.max(0, RECOVERY_ESCALATION_LOG_MS - (Date.now() - firstFailureAt)),
    );
    void this.reconnect()
      .catch((error) => {
        if (this.disposed || this.isRecoveryTripped() || isTerminalConnectionFailure(error)) {
          return;
        }
        console.warn("[ws-transport] recovery attempt failed", {
          ref: this.recovery.episodeRef,
        });
      })
      .finally(() => {
        if (this.recovery.episodeRef === episodeRef) this.clearRecoveryEscalationTimer();
      });
  }

  private noteFeatureSessionAdopted(): void {
    this.clearRecoveryEscalationTimer();
    // tripped is terminal and only a new transport leaves it; enforced here so no adoption path can revive it.
    this.recovery = wsRecoveryOnSessionAdopted(this.recovery);
  }

  private noteApplicationSuccess(
    runtime: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>,
  ): void {
    if (this.disposed || runtime !== this.runtime || this.currentFeatureSession?.failed !== false)
      return;
    this.recovery = wsRecoveryOnApplicationSuccess(this.recovery);
  }

  private clearRecoveryEscalationTimer(): void {
    if (this.recoveryEscalationTimer === null) return;
    window.clearTimeout(this.recoveryEscalationTimer);
    this.recoveryEscalationTimer = null;
  }

  private maybeLogRecoveryEscalation(): void {
    if (this.disposed) return;
    const step = wsRecoveryOnEscalationCheck(this.recovery, {
      now: Date.now(),
      thresholdMs: RECOVERY_ESCALATION_LOG_MS,
    });
    if (!step.log) return;
    this.recovery = step.state;
    this.clearRecoveryEscalationTimer();
    console.warn("[ws-transport] connection recovery is still running", {
      ref: step.episodeRef,
      durationMs: Date.now() - step.firstFailureAt,
    });
  }

  private tripRecovery(failure: RpcTransportFailure): void {
    if (this.disposed) return;
    const step = wsRecoveryOnTripped(this.recovery, failure.ref);
    if (!step.tripped) return;
    this.recovery = step.state;
    this.clearRecoveryEscalationTimer();
    // Invalidate detached stream continuations before cancelling the runtime so a terminal breaker schedules no retry from teardown.
    this.sessionVersion += 1;
    this.resetAllStreamCapacityRetries();
    this.resetAllStreamCompletionRetries();
    this.resetStartupPrefetch();
    for (const cleanup of this.streamCleanups.values()) cleanup();
    this.streamCleanups.clear();
    this.activeThreadStreamInputs.clear();
    console.warn(
      "[ws-transport] protocol recovery stopped after repeated defects",
      describeTransportFailureForDiagnostics(failure),
    );
    const resources = this.takeCurrentRuntime();
    if (resources) {
      void this.closeRuntime(resources).catch(() => undefined);
    }
    this.setState("closed");
  }

  private reconnect(): Promise<RpcClientInstance> {
    return reconnectImpl(this.sessionHost());
  }

  private setState(state: WsTransportState): void {
    if (this.state === state) return;
    this.state = state;
    if (state === "open") this.openedAtMs = Date.now();
    for (const listener of this.stateListeners) {
      try {
        listener(state);
      } catch {}
    }
  }

  private resetStreamCapacityRetry(key: string): void {
    resetTransportStreamRetries(this.streamRunnerHost(), key, "admission");
  }

  private resetAllStreamCapacityRetries(): void {
    resetAllTransportStreamRetries(this.streamRunnerHost(), "admission");
  }

  private resetStreamCompletionRetry(key: string): void {
    resetTransportStreamRetries(this.streamRunnerHost(), key, "completion");
  }

  private resetAllStreamCompletionRetries(): void {
    resetAllTransportStreamRetries(this.streamRunnerHost(), "completion");
  }

  private setCompatibilityIssue(issue: WsCompatibilityError | null): void {
    if (this.compatibilityIssue === issue) return;
    this.compatibilityIssue = issue;
    for (const listener of this.compatibilityListeners) {
      try {
        listener(issue);
      } catch {}
    }
  }

  private setCompatibility(compatibility: WsBootstrapNegotiateResult | null): void {
    if (this.compatibility === compatibility) return;
    this.compatibility = compatibility;
    for (const listener of this.compatibilityResultListeners) {
      try {
        listener(compatibility);
      } catch {}
    }
  }

  private openReconnectSession(): Promise<RpcClientInstance> {
    return openReconnectSessionImpl(this.sessionHost());
  }

  private emit<C extends WsPushChannel>(channel: C, data: WsPushMessage<C>["data"]): void {
    try {
      if (channel === ORCHESTRATION_WS_CHANNELS.domainEvent) {
        this.productTurns.observe(data as OrchestrationEvent, this.analyticsMode);
      } else if (channel === ORCHESTRATION_WS_CHANNELS.threadEvent) {
        const item = data as OrchestrationThreadStreamItem;
        if (item.kind === "event") this.productTurns.observe(item.event, this.analyticsMode);
      }
    } catch {}
    const message = {
      type: "push" as const,
      sequence: ++this.sequence,
      channel,
      data,
    } as WsPush;
    // Only replay-state server.* channels use getLatestPush; skip caching high-volume transient streams.
    if (channel.startsWith("server.")) {
      this.latestPushByChannel.set(channel, message);
    }
    const listeners = this.listeners.get(channel);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(message);
      } catch {
        // Listener errors must not break transport streams.
      }
    }
  }

  private startChannelStream(channel: WsPushChannel): void {
    startChannelStreamImpl(this.channelHost(), channel);
  }

  private stopChannelStream(channel: WsPushChannel): void {
    stopChannelStreamImpl(this.channelHost(), channel);
  }

  private startLifecycleStream(client: RpcClientInstance): void {
    startLifecycleStreamImpl(this.channelHost(), client);
  }

  private startShellStream(
    client: RpcClientInstance,
    forceRestart = false,
    options?: { readonly resetCursor?: boolean },
  ): Promise<void> {
    return startShellStreamImpl(this.channelHost(), client, forceRestart, options);
  }

  prefetchStartupStreams(threadId: string | null): void {
    prefetchStartupStreamsImpl(this.prefetchHost(), threadId);
  }

  private resetStartupPrefetch(): void {
    resetStartupPrefetchImpl(this.prefetchHost());
  }

  private refreshThreadSubscriptionInput(threadId: string): unknown {
    return refreshThreadSubscriptionInputImpl(this.channelHost(), threadId);
  }

  private startThreadStream(
    client: RpcClientInstance,
    threadId: string,
    input: unknown,
    forceRestart = false,
  ): Promise<void> {
    return startThreadStreamImpl(this.channelHost(), client, threadId, input, forceRestart);
  }

  private startProjectFileChangeStream(
    client: RpcClientInstance,
    key: string,
    subscription: ProjectFileChangeSubscription,
  ): void {
    startProjectFileChangeStreamImpl(this.channelHost(), client, key, subscription);
  }

  private startStream<T>(
    client: RpcClientInstance,
    key: string,
    stream: unknown,
    listener: (event: T) => void,
    restart?: (() => void) | undefined,
  ): void {
    startTransportStream(this.streamRunnerHost(), client, key, stream, listener, restart);
  }

  async unsubscribeProjectAgentEvents(projectId: string): Promise<void> {
    this.projectAgentSubscriptions.delete(projectId);
    await this.stopStream(`projectAgent.events:${projectId}`);
  }

  private startProjectAgentEventStream(
    client: RpcClientInstance,
    projectId: string,
    params: unknown,
  ): void {
    startProjectAgentEventStreamImpl(this.channelHost(), client, projectId, params);
  }

  private stopStream(
    key: string,
    options?: { readonly resetCapacityRetry?: boolean },
  ): Promise<void> {
    return stopTransportStream(this.streamRunnerHost(), key, options);
  }

  private runRecoverableGitAction(
    initialClient: RpcClientInstance,
    params: unknown,
    callerSignal?: AbortSignal,
  ): Promise<GitRunStackedActionResult> {
    return runRecoverableGitActionImpl(
      this.streamActionHost(),
      initialClient,
      params,
      callerSignal,
    );
  }

  private runWorktreeSetupStream(
    client: RpcClientInstance,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<GitCreateDetachedWorktreeResult> {
    return runWorktreeSetupStreamImpl(this.streamActionHost(), client, params, signal);
  }

  private runProjectProvisionStream(
    client: RpcClientInstance,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<GitHubProjectProvisionResult> {
    return runProjectProvisionStreamImpl(this.streamActionHost(), client, params, signal);
  }
}
