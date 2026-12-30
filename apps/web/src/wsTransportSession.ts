import {
  ORCHESTRATION_WS_METHODS,
  WS_BOOTSTRAP_METHOD,
  WS_BOOTSTRAP_PATH,
  WS_CLIENT_REQUIRED_CAPABILITIES,
  WS_PROTOCOL_EPOCH,
  WS_PROTOCOL_MAX_REVISION,
  WS_PROTOCOL_MIN_REVISION,
  type ServerConfig,
  type ServerProviderStatusesUpdatedPayload,
  type ServerSettingsUpdatedPayload,
  type WsBootstrapNegotiateResult,
  type WsCompatibilityError,
  type WsPush,
  type WsPushChannel,
} from "@qooqi/contracts";
import { Effect, Exit, ManagedRuntime, Scope } from "effect";
import { RpcClient } from "effect/unstable/rpc";

import { APP_VERSION } from "./branding";
import { trackProductAnalytics } from "./lib/productAnalytics";
import type { WsTransportState } from "./wsTransportEvents";
import {
  awaitWithAbort,
  createFeatureRpcClient,
  delayWithAbort,
  FEATURE_CONNECTION_PROBE_TIMEOUT_MS,
  makeBootstrapRpcClient,
  makeProtocolLayer,
  type FeatureSession,
  type RpcClientInstance,
  type WsTransportRpcError,
} from "./wsTransportProtocol";
import {
  isWsRecoveryCandidateFailed,
  wsRecoveryOnReconnectAttempt,
  type WsRecoveryState,
} from "./wsTransportRecovery";
import {
  getReconnectRetryDelayMs,
  type ProjectFileChangeSubscription,
} from "./wsTransportStreamPolicy";
import {
  getTerminalCompatibilityError,
  isTerminalConnectionFailure,
  makeFeatureSocketUrl,
  makeSocketUrl,
  MAX_REMOTE_RECONNECT_RETRY_MS,
  negotiateOverHttp,
  RemoteConnectionUnavailableError,
  RemoteNegotiationCooldownError,
  serverIdentityChanged,
} from "./wsTransportUrls";

export interface WsRuntimeResources {
  readonly runtime: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>;
  readonly clientScope: Scope.Closeable | null;
}

export interface WsRemoteConnectionPause {
  readonly error: unknown;
  readonly resumed: Promise<void>;
  readonly resume: () => void;
}

export interface WsSessionHost {
  readonly explicitUrl: string | null;
  readonly analyticsMode: "local" | "remote";
  readonly protocolOpenTimeoutMs: number | undefined;
  readonly declineCompression: boolean;
  readonly backendReady: Promise<void> | null;
  getLifetimeSignal(): AbortSignal;
  notifyGenerationChanged(): void;
  getDisposed(): boolean;
  getSessionVersion(): number;
  setSessionVersion(value: number): void;
  setSequence(value: number): void;
  setLastShellSequence(value: number | null): void;
  setLatestProviderStatuses(value: ServerProviderStatusesUpdatedPayload | null): void;
  setLatestServerConfigSnapshot(value: ServerConfig | null): void;
  setServerConfigStreamSettled(value: boolean): void;
  setLatestServerSettingsSnapshot(value: ServerSettingsUpdatedPayload["settings"] | null): void;
  getLastServerInstanceId(): string | null;
  setLastServerInstanceId(value: string | null): void;
  getCompatibility(): WsBootstrapNegotiateResult | null;
  nextFeatureSessionId(): number;
  setCurrentFeatureSession(value: FeatureSession | null): void;
  getRuntime(): ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never> | null;
  setRuntime(value: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never> | null): void;
  getClientScope(): Scope.Closeable | null;
  setClientScope(value: Scope.Closeable | null): void;
  setClientPromise(value: Promise<RpcClientInstance>): void;
  getReconnectPromise(): Promise<RpcClientInstance> | null;
  setReconnectPromise(value: Promise<RpcClientInstance> | null): void;
  getReconnectFailures(): number;
  setReconnectFailures(value: number): void;
  getRemoteRetryNotBefore(): number;
  setRemoteRetryNotBefore(value: number): void;
  getRemoteRecoveryVersion(): number;
  getRemoteConnectionPause(): WsRemoteConnectionPause | null;
  setRemoteConnectionPause(value: WsRemoteConnectionPause | null): void;
  getReconnectWakeController(): AbortController | null;
  setReconnectWakeController(value: AbortController | null): void;
  getRecovery(): WsRecoveryState;
  setRecovery(value: WsRecoveryState): void;
  getShellSubscribed(): boolean;
  readonly runtimeByClient: WeakMap<
    RpcClientInstance,
    ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>
  >;
  readonly listeners: Map<string, Set<(message: WsPush) => void>>;
  readonly latestPushByChannel: Map<string, WsPush>;
  readonly threadSubscriptions: Map<string, unknown>;
  readonly projectFileSubscriptions: Map<string, ProjectFileChangeSubscription>;
  readonly projectAgentSubscriptions: Map<string, unknown>;
  readonly streamCleanups: Map<string, () => void>;
  readonly activeThreadStreamInputs: Map<string, unknown>;
  resolveInitialServerConfigWaiters(config: ServerConfig | null): void;
  resolveInitialServerSettingsWaiters(
    settings: ServerSettingsUpdatedPayload["settings"] | null,
  ): void;
  isRecoveryTripped(): boolean;
  trippedRecoveryError(): WsTransportRpcError;
  setState(state: WsTransportState): void;
  setCompatibility(compatibility: WsBootstrapNegotiateResult | null): void;
  setCompatibilityIssue(issue: WsCompatibilityError | null): void;
  noteProtocolFailure(session: FeatureSession, error: unknown): void;
  noteFeatureSessionAdopted(): void;
  clearRecoveryEscalationTimer(): void;
  maybeLogRecoveryEscalation(): void;
  resetAllStreamCapacityRetries(): void;
  resetAllStreamCompletionRetries(): void;
  resetStartupPrefetch(): void;
  negotiateCompatibility(): Promise<WsBootstrapNegotiateResult>;
  adoptNegotiation(compatibility: WsBootstrapNegotiateResult): void;
  probeFeatureConnection(
    client: RpcClientInstance,
    runtime: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>,
  ): Promise<void>;
  createSession(): {
    readonly clientPromise: Promise<RpcClientInstance>;
    readonly featureSession: FeatureSession;
  };
  takeCurrentRuntime(): WsRuntimeResources | null;
  closeRuntime(resources: WsRuntimeResources): Promise<void>;
  openReconnectSession(): Promise<RpcClientInstance>;
  startChannelStream(channel: WsPushChannel): void;
  startShellStream(client: RpcClientInstance): Promise<void>;
  refreshThreadSubscriptionInput(threadId: string): unknown;
  startThreadStream(client: RpcClientInstance, threadId: string, input: unknown): Promise<void>;
  startProjectFileChangeStream(
    client: RpcClientInstance,
    key: string,
    subscription: ProjectFileChangeSubscription,
  ): void;
  startProjectAgentEventStream(client: RpcClientInstance, projectId: string, params: unknown): void;
}

export async function negotiateCompatibilityImpl(
  host: WsSessionHost,
): Promise<WsBootstrapNegotiateResult> {
  const httpResult = await negotiateOverHttp(host.explicitUrl, host.getLifetimeSignal());
  if (httpResult) return httpResult;
  if (new URL(host.explicitUrl!).pathname.startsWith("/ws/remote/"))
    throw new Error("Remote host negotiation unavailable");
  // dispose() may have run mid-request and captured a null runtime, so building one here would strand it.
  if (host.getDisposed()) {
    throw new Error("WebSocket transport was disposed during negotiation.");
  }
  const runtime = ManagedRuntime.make(
    makeProtocolLayer(makeSocketUrl(host.explicitUrl, WS_BOOTSTRAP_PATH)),
  );
  const clientScope = runtime.runSync(Scope.make());
  host.setRuntime(runtime);
  host.setClientScope(clientScope);
  try {
    const bootstrapClient = await runtime.runPromise(
      Scope.provide(clientScope)(makeBootstrapRpcClient),
    );
    return await runtime.runPromise(
      bootstrapClient[WS_BOOTSTRAP_METHOD]({
        protocolEpoch: WS_PROTOCOL_EPOCH,
        minRevision: WS_PROTOCOL_MIN_REVISION,
        maxRevision: WS_PROTOCOL_MAX_REVISION,
        clientBuild: APP_VERSION,
        requiredCapabilities: [...WS_CLIENT_REQUIRED_CAPABILITIES],
      }),
    );
  } finally {
    await runtime.runPromise(Scope.close(clientScope, Exit.void)).catch(() => undefined);
    await runtime.dispose().catch(() => undefined);
    if (host.getRuntime() === runtime) {
      host.setRuntime(null);
      host.setClientScope(null);
    }
  }
}

export function adoptNegotiationImpl(
  host: WsSessionHost,
  compatibility: WsBootstrapNegotiateResult,
): void {
  if (serverIdentityChanged(host.getLastServerInstanceId(), compatibility.serverInstanceId)) {
    host.latestPushByChannel.clear();
    host.setSequence(0);
    host.setLastShellSequence(null);
    host.setLatestProviderStatuses(null);
    host.notifyGenerationChanged();
  }
  host.setLastServerInstanceId(compatibility.serverInstanceId);
  host.setCompatibility(compatibility);
  host.setCompatibilityIssue(null);
}

/** A cached negotiation skips the round trip; probe with a no-op RPC since a restarted server refuses the stale /ws upgrade (426). */
export async function probeFeatureConnectionImpl(
  client: RpcClientInstance,
  runtime: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>,
): Promise<void> {
  const probe = (
    client as unknown as Record<
      string,
      (input: unknown) => Effect.Effect<unknown, WsTransportRpcError>
    >
  )[ORCHESTRATION_WS_METHODS.unsubscribeShell];
  if (!probe) return;
  await runtime.runPromise(probe({}).pipe(Effect.timeout(FEATURE_CONNECTION_PROBE_TIMEOUT_MS)));
}

export function createSessionImpl(host: WsSessionHost): {
  readonly clientPromise: Promise<RpcClientInstance>;
  readonly featureSession: FeatureSession;
} {
  host.setLatestServerConfigSnapshot(null);
  host.setServerConfigStreamSettled(false);
  host.setLatestServerSettingsSnapshot(null);
  host.resolveInitialServerConfigWaiters(null);
  host.resolveInitialServerSettingsWaiters(null);
  const sessionVersion = host.getSessionVersion() + 1;
  host.setSessionVersion(sessionVersion);
  const remoteRecoveryVersion = host.getRemoteRecoveryVersion();
  const analyticsEvent = sessionVersion === 1 ? "connection.connect" : "connection.reconnect";
  const startedAt = performance.now();
  const currentCompatibility = host.getCompatibility();
  const cachedCompatibility = currentCompatibility?.remoteAttachmentId
    ? null
    : currentCompatibility;
  const featureSession: FeatureSession = { id: host.nextFeatureSessionId(), failed: false };
  const clientPromise = (async () => {
    if (host.backendReady) {
      await awaitWithAbort(host.backendReady, host.getLifetimeSignal());
      if (host.getDisposed()) throw new Error("Transport disposed");
    }
    const compatibility = cachedCompatibility ?? (await host.negotiateCompatibility());
    if (host.getDisposed() || host.getSessionVersion() !== sessionVersion) {
      throw new Error("WebSocket session superseded during compatibility negotiation.");
    }
    if (host.isRecoveryTripped()) throw host.trippedRecoveryError();

    host.setCurrentFeatureSession(featureSession);
    const featureRuntime = ManagedRuntime.make(
      makeProtocolLayer(
        makeFeatureSocketUrl(host.explicitUrl, compatibility, {
          declineCompression: host.declineCompression,
        }),
        {
          ...(host.protocolOpenTimeoutMs !== undefined
            ? { openTimeoutMs: host.protocolOpenTimeoutMs }
            : {}),
          onProtocolFailure: (error) => {
            if (host.getSessionVersion() === sessionVersion) {
              host.noteProtocolFailure(featureSession, error);
            }
          },
        },
      ),
    );
    host.setRuntime(featureRuntime);
    const featureScope = featureRuntime.runSync(Scope.make());
    host.setClientScope(featureScope);
    const client = await createFeatureRpcClient(featureRuntime, featureScope);
    host.runtimeByClient.set(client, featureRuntime);
    await host.probeFeatureConnection(client, featureRuntime);
    if (host.isRecoveryTripped()) throw host.trippedRecoveryError();
    if (!host.getDisposed() && host.getSessionVersion() === sessionVersion) {
      if (featureSession.failed) {
        // A protocol failure after the candidate connected must not be adopted even though the socket still looks open.
        throw new Error("Recovery candidate failed before adoption.");
      }
      host.adoptNegotiation(compatibility);
      host.noteFeatureSessionAdopted();
      host.setState("open");
      if (host.analyticsMode === "remote") {
        trackProductAnalytics({
          event:
            sessionVersion === 1 ? "remote.connection-succeeded" : "remote.reconnection-succeeded",
          outcome: "succeeded",
        });
      } else {
        trackProductAnalytics({
          event: analyticsEvent,
          outcome: "succeeded",
          mode: host.analyticsMode,
          durationMs: Math.round(performance.now() - startedAt),
        });
      }
    }
    return client;
  })().catch((error) => {
    if (!host.getDisposed() && host.getSessionVersion() === sessionVersion) {
      const controllerRecovered = remoteRecoveryVersion !== host.getRemoteRecoveryVersion();
      if (error instanceof RemoteNegotiationCooldownError && !controllerRecovered) {
        host.setRemoteRetryNotBefore(Date.now() + error.retryAfterMs);
      }
      if (
        host.analyticsMode === "remote" &&
        isTerminalConnectionFailure(error) &&
        controllerRecovered
      ) {
        error = new Error("Remote host negotiation unavailable");
      }
      const compatibilityError = getTerminalCompatibilityError(error);
      const terminalState = error instanceof RemoteConnectionUnavailableError ? error.state : null;
      if (host.analyticsMode === "remote" && isTerminalConnectionFailure(error)) {
        let resume!: () => void;
        const resumed = new Promise<void>((resolve) => {
          resume = resolve;
        });
        host.setRemoteConnectionPause({ error, resumed, resume });
        host.clearRecoveryEscalationTimer();
      }
      trackProductAnalytics({
        event: analyticsEvent,
        outcome: "failed",
        mode: host.analyticsMode,
        durationMs: Math.round(performance.now() - startedAt),
        reason:
          compatibilityError || terminalState === "incompatible"
            ? "incompatible"
            : terminalState === "stopped"
              ? "not_accepting"
              : terminalState !== null
                ? "pairing_required"
                : "unreachable",
      });
      host.setCompatibility(null);
      if (compatibilityError) {
        host.setCompatibilityIssue(compatibilityError);
        host.setState("incompatible");
      } else {
        host.setState("closed");
      }
    }
    throw error;
  });
  return { clientPromise, featureSession };
}

export function takeCurrentRuntimeImpl(host: WsSessionHost): WsRuntimeResources | null {
  const runtime = host.getRuntime();
  host.setCurrentFeatureSession(null);
  if (!runtime) return null;
  const clientScope = host.getClientScope();
  host.setRuntime(null);
  host.setClientScope(null);
  return { runtime, clientScope };
}

export async function closeRuntimeImpl(resources: WsRuntimeResources): Promise<void> {
  if (resources.clientScope) {
    await resources.runtime
      .runPromise(Scope.close(resources.clientScope, Exit.void))
      .catch(() => undefined);
  }
  await resources.runtime.dispose().catch(() => undefined);
}

export function reconnectImpl(host: WsSessionHost): Promise<RpcClientInstance> {
  if (host.getDisposed()) return Promise.reject(new Error("Transport disposed"));
  const pause = host.getRemoteConnectionPause();
  if (pause) return Promise.reject(pause.error);
  if (host.isRecoveryTripped()) return Promise.reject(host.trippedRecoveryError());
  const existingReconnect = host.getReconnectPromise();
  if (existingReconnect) return existingReconnect;

  host.setSessionVersion(host.getSessionVersion() + 1);
  const oldResources = host.takeCurrentRuntime();
  host.resetAllStreamCapacityRetries();
  host.resetAllStreamCompletionRetries();
  host.resetStartupPrefetch();
  for (const cleanup of host.streamCleanups.values()) cleanup();
  host.streamCleanups.clear();
  host.activeThreadStreamInputs.clear();

  host.setState("connecting");

  const reconnectPromise = (async () => {
    // Await old runtime disposal: un-awaited teardown can leave retry fibers running against an already replaced socket.
    if (oldResources) await host.closeRuntime(oldResources);
    return host.openReconnectSession();
  })().finally(() => {
    host.setReconnectPromise(null);
  });
  host.setReconnectPromise(reconnectPromise);
  return reconnectPromise;
}

export async function openReconnectSessionImpl(host: WsSessionHost): Promise<RpcClientInstance> {
  for (;;) {
    if (host.getDisposed()) throw new Error("Transport disposed");
    if (host.isRecoveryTripped()) throw host.trippedRecoveryError();
    host.maybeLogRecoveryEscalation();
    host.setState("connecting");
    const delayMs =
      host.analyticsMode === "remote"
        ? Math.max(
            getReconnectRetryDelayMs(host.getReconnectFailures(), MAX_REMOTE_RECONNECT_RETRY_MS),
            host.getRemoteRetryNotBefore() - Date.now(),
          )
        : getReconnectRetryDelayMs(host.getReconnectFailures());
    host.setReconnectFailures(host.getReconnectFailures() + 1);
    host.setRecovery(wsRecoveryOnReconnectAttempt(host.getRecovery()));
    const wakeController = new AbortController();
    host.setReconnectWakeController(wakeController);
    const lifetimeSignal = host.getLifetimeSignal();
    try {
      await delayWithAbort(delayMs, AbortSignal.any([lifetimeSignal, wakeController.signal]));
    } catch (error) {
      if (lifetimeSignal.aborted) throw error;
    } finally {
      if (host.getReconnectWakeController() === wakeController) {
        host.setReconnectWakeController(null);
      }
    }

    const session = host.createSession();
    host.setClientPromise(session.clientPromise);
    try {
      const client = await session.clientPromise;
      for (const channel of host.listeners.keys()) {
        host.startChannelStream(channel as WsPushChannel);
      }
      if (host.getShellSubscribed()) {
        await host.startShellStream(client);
      }
      for (const threadId of host.threadSubscriptions.keys()) {
        const input = host.refreshThreadSubscriptionInput(threadId);
        if (input === undefined) continue;
        await host.startThreadStream(client, threadId, input);
      }
      for (const [key, subscription] of host.projectFileSubscriptions) {
        host.startProjectFileChangeStream(client, key, subscription);
      }
      for (const [projectId, params] of host.projectAgentSubscriptions) {
        host.startProjectAgentEventStream(client, projectId, params);
      }
      // A completed probe and stream restore reset backoff even if a close lands at this boundary; the defect budget needs an RPC success.
      host.setReconnectFailures(0);
      if (isWsRecoveryCandidateFailed(host.getRecovery(), session.featureSession.id)) {
        throw new Error("Recovery candidate failed during stream restore.");
      }
      return client;
    } catch (error) {
      const failedResources = host.takeCurrentRuntime();
      if (failedResources) await host.closeRuntime(failedResources);
      if (host.getDisposed()) throw new Error("Transport disposed", { cause: error });
      if (host.isRecoveryTripped()) throw host.trippedRecoveryError();
      if (isTerminalConnectionFailure(error)) throw error;
    }
  }
}
