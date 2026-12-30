import {
  type CanvasStreamEvent,
  COMPUTER_WS_CHANNELS,
  COMPUTER_WS_METHODS,
  type ComputerEvent,
  DEVICE_WS_CHANNELS,
  DEVICE_WS_METHODS,
  type DeviceEvent,
  ORCHESTRATION_WS_CHANNELS,
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  WS_CANVAS_LIBRARY_CAPABILITY,
  WS_CHANNELS,
  WS_COMPACT_WIRE_CAPABILITY,
  WS_INBOX_CHAT_RECAPS_CAPABILITY,
  WS_MATES_CAPABILITY,
  WS_METHODS,
  WS_PROJECT_FILE_WATCH_CAPABILITY,
  WS_SHELL_RESUME_CAPABILITY,
  type AutomationStreamEvent,
  type ChatRecapStreamEvent,
  type MateStreamEvent,
  type OrchestrationEvent,
  type OrchestrationShellStreamItem,
  type OrchestrationShellWireStreamItem,
  type OrchestrationThreadStreamItem,
  type OrchestrationThreadWireStreamItem,
  type ProjectAgentStreamEvent,
  type ProjectDevServerEvent,
  type ProjectFileChangeEvent,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerKeepAwakeUpdatedPayload,
  type ServerLifecycleStreamEvent,
  type ServerProviderStatusesUpdatedPayload,
  type ServerSettingsUpdatedPayload,
  type TerminalEvent,
  type TodoStreamEvent,
  type WsBootstrapNegotiateResult,
  type WsPush,
  type WsPushChannel,
} from "@qooqi/contracts";
import {
  createCompactShellStreamDecoder,
  createCompactThreadStreamDecoder,
} from "@qooqi/shared/wsCompactWire";

import { buildThreadSubscribeInput } from "./threadDetailResumeCursors";
import {
  bufferShellPrefetchItem,
  bufferThreadPrefetchItem,
  type WsPrefetchHost,
} from "./wsTransportPrefetch";
import type { RpcClientInstance } from "./wsTransportProtocol";
import {
  isServerLifecyclePushChannel,
  shouldKeepServerLifecycleStream,
  threadStreamInputsEqual,
  type ProjectFileChangeSubscription,
} from "./wsTransportStreamPolicy";
import { isTerminalConnectionFailure } from "./wsTransportUrls";

export interface WsChannelHost extends WsPrefetchHost {
  getSessionVersion(): number;
  isRecoveryTripped(): boolean;
  getCompatibility(): WsBootstrapNegotiateResult | null;
  getServerConfigIncludesInitialSettings(): boolean;
  setServerConfigIncludesInitialSettings(value: boolean): void;
  setLatestServerConfigSnapshot(value: ServerConfig | null): void;
  setLatestServerConfigSnapshotAtMs(value: number): void;
  setServerConfigStreamSettled(value: boolean): void;
  getLatestServerSettingsSnapshot(): ServerSettingsUpdatedPayload["settings"] | null;
  setLatestServerSettingsSnapshot(value: ServerSettingsUpdatedPayload["settings"] | null): void;
  getLatestProviderStatuses(): ServerProviderStatusesUpdatedPayload | null;
  setLatestProviderStatuses(value: ServerProviderStatusesUpdatedPayload | null): void;
  readonly listeners: Map<string, Set<(message: WsPush) => void>>;
  readonly activeThreadStreamInputs: Map<string, unknown>;
  readonly projectFileSubscriptions: Map<string, ProjectFileChangeSubscription>;
  readonly projectAgentSubscriptions: Map<string, unknown>;
  resolveInitialServerConfigWaiters(config: ServerConfig | null): void;
  resolveInitialServerSettingsWaiters(
    settings: ServerSettingsUpdatedPayload["settings"] | null,
  ): void;
  startStream<T>(
    client: RpcClientInstance,
    key: string,
    stream: unknown,
    listener: (event: T) => void,
    restart?: (() => void) | undefined,
  ): void;
  startChannelStream(channel: WsPushChannel): void;
  startLifecycleStream(client: RpcClientInstance): void;
  refreshThreadSubscriptionInput(threadId: string): unknown;
  startProjectFileChangeStream(
    client: RpcClientInstance,
    key: string,
    subscription: ProjectFileChangeSubscription,
  ): void;
  startProjectAgentEventStream(client: RpcClientInstance, projectId: string, params: unknown): void;
}

function shouldKeepLifecycleStream(host: WsChannelHost): boolean {
  return shouldKeepServerLifecycleStream(new Set(host.listeners.keys()));
}

export function startChannelStreamImpl(host: WsChannelHost, channel: WsPushChannel): void {
  if (host.getDisposed() || host.isRecoveryTripped()) return;
  const requestedSessionVersion = host.getSessionVersion();
  void host
    .getClient()
    .then((client) => {
      if (
        host.getDisposed() ||
        host.isRecoveryTripped() ||
        host.getSessionVersion() !== requestedSessionVersion ||
        !host.listeners.has(channel)
      ) {
        return;
      }
      const restartChannel = () => {
        if (host.listeners.has(channel)) {
          host.startChannelStream(channel);
        }
      };

      if (isServerLifecyclePushChannel(channel)) {
        host.startLifecycleStream(client);
      } else if (channel === WS_CHANNELS.serverConfigUpdated) {
        const supportsCompact =
          host.getCompatibility()?.capabilities.includes(WS_COMPACT_WIRE_CAPABILITY) === true;
        const wantsInitialSettings =
          supportsCompact && host.listeners.has(WS_CHANNELS.serverSettingsUpdated);
        host.setServerConfigIncludesInitialSettings(wantsInitialSettings);
        host.startStream(
          client,
          "server.config",
          client[WS_METHODS.subscribeServerConfig](
            wantsInitialSettings ? { includeInitialSettings: true } : {},
          ),
          (event: ServerConfigStreamEvent) => {
            if (event.type === "snapshot") {
              host.setServerConfigStreamSettled(true);
              host.setLatestServerConfigSnapshot(event.config);
              host.setLatestServerConfigSnapshotAtMs(Date.now());
              host.setLatestProviderStatuses({ providers: event.config.providers });
              host.resolveInitialServerConfigWaiters(event.config);
              host.emit(WS_CHANNELS.serverConfigUpdated, {
                issues: event.config.issues,
                providers: event.config.providers,
              });
              if (host.listeners.has(WS_CHANNELS.serverProviderStatusesUpdated)) {
                host.emit(WS_CHANNELS.serverProviderStatusesUpdated, {
                  providers: event.config.providers,
                });
              }
            } else if (event.type === "configUpdated") {
              host.setServerConfigStreamSettled(true);
              host.setLatestServerConfigSnapshot(null);
              host.resolveInitialServerConfigWaiters(null);
              host.emit(WS_CHANNELS.serverConfigUpdated, event.payload);
            } else if (event.type === "providerStatuses") {
              host.setLatestProviderStatuses(event.payload);
              if (host.listeners.has(WS_CHANNELS.serverProviderStatusesUpdated)) {
                host.emit(WS_CHANNELS.serverProviderStatusesUpdated, event.payload);
              }
            } else if (event.type === "settingsUpdated") {
              host.setLatestServerSettingsSnapshot(event.payload.settings);
              host.resolveInitialServerSettingsWaiters(event.payload.settings);
              if (host.listeners.has(WS_CHANNELS.serverSettingsUpdated)) {
                host.emit(WS_CHANNELS.serverSettingsUpdated, event.payload);
              }
            }
          },
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.serverProviderStatusesUpdated) {
        if (host.listeners.has(WS_CHANNELS.serverConfigUpdated)) {
          const latestProviders = host.getLatestProviderStatuses();
          if (latestProviders) {
            host.emit(WS_CHANNELS.serverProviderStatusesUpdated, latestProviders);
          }
          return;
        }
        host.startStream(
          client,
          "server.providers",
          client[WS_METHODS.subscribeServerProviderStatuses]({}),
          (payload: ServerProviderStatusesUpdatedPayload) =>
            host.emit(WS_CHANNELS.serverProviderStatusesUpdated, payload),
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.serverSettingsUpdated) {
        const supportsCompact =
          host.getCompatibility()?.capabilities.includes(WS_COMPACT_WIRE_CAPABILITY) === true;
        if (host.listeners.has(WS_CHANNELS.serverConfigUpdated) && supportsCompact) {
          const latestSettings = host.getLatestServerSettingsSnapshot();
          if (latestSettings) {
            host.emit(WS_CHANNELS.serverSettingsUpdated, {
              settings: latestSettings,
            });
            return;
          }
          if (
            host.getServerConfigIncludesInitialSettings() ||
            !host.streamCleanups.has("server.config")
          ) {
            return;
          }
        }
        host.startStream(
          client,
          "server.settings",
          client[WS_METHODS.subscribeServerSettings]({}),
          (payload: ServerSettingsUpdatedPayload) => {
            host.setLatestServerSettingsSnapshot(payload.settings);
            host.resolveInitialServerSettingsWaiters(payload.settings);
            host.emit(WS_CHANNELS.serverSettingsUpdated, payload);
          },
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.serverKeepAwakeUpdated) {
        host.startStream(
          client,
          "server.keep-awake",
          client[WS_METHODS.subscribeServerKeepAwake]({}),
          (payload: ServerKeepAwakeUpdatedPayload) =>
            host.emit(WS_CHANNELS.serverKeepAwakeUpdated, payload),
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.terminalEvent) {
        host.startStream(
          client,
          "terminal.events",
          client[WS_METHODS.subscribeTerminalEvents]({}),
          (event: TerminalEvent) => host.emit(WS_CHANNELS.terminalEvent, event),
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.projectDevServerEvent) {
        host.startStream(
          client,
          "project.devServers",
          client[WS_METHODS.subscribeProjectDevServerEvents]({}),
          (event: ProjectDevServerEvent) => host.emit(WS_CHANNELS.projectDevServerEvent, event),
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.automationEvent) {
        host.startStream(
          client,
          "automation.events",
          client[WS_METHODS.subscribeAutomationEvents]({}),
          (event: AutomationStreamEvent) => host.emit(WS_CHANNELS.automationEvent, event),
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.matesEvent) {
        if (!host.getCompatibility()?.capabilities.includes(WS_MATES_CAPABILITY)) return;
        host.startStream(
          client,
          "mates.events",
          client[WS_METHODS.subscribeMatesEvents]({}),
          (event: MateStreamEvent) => host.emit(WS_CHANNELS.matesEvent, event),
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.inboxRecapsEvent) {
        if (!host.getCompatibility()?.capabilities.includes(WS_INBOX_CHAT_RECAPS_CAPABILITY))
          return;
        host.startStream(
          client,
          "inbox.recaps.events",
          client[WS_METHODS.subscribeInboxRecapsEvents]({}),
          (event: ChatRecapStreamEvent) => host.emit(WS_CHANNELS.inboxRecapsEvent, event),
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.canvasEvent) {
        if (!host.getCompatibility()?.capabilities.includes(WS_CANVAS_LIBRARY_CAPABILITY)) return;
        host.startStream(
          client,
          "canvas.events",
          client[WS_METHODS.subscribeCanvasEvents]({}),
          (event: CanvasStreamEvent) => host.emit(WS_CHANNELS.canvasEvent, event),
          restartChannel,
        );
      } else if (channel === WS_CHANNELS.todoEvent) {
        host.startStream(
          client,
          "todo.events",
          client[WS_METHODS.subscribeTodoEvents]({}),
          (event: TodoStreamEvent) => host.emit(WS_CHANNELS.todoEvent, event),
          restartChannel,
        );
      } else if (channel === DEVICE_WS_CHANNELS.event) {
        host.startStream(
          client,
          "device.events",
          client[DEVICE_WS_METHODS.subscribeEvents]({}),
          (event: DeviceEvent) => host.emit(DEVICE_WS_CHANNELS.event, event),
          restartChannel,
        );
      } else if (channel === COMPUTER_WS_CHANNELS.event) {
        host.startStream(
          client,
          "computer.events",
          client[COMPUTER_WS_METHODS.subscribeEvents]({}),
          (event: ComputerEvent) => host.emit(COMPUTER_WS_CHANNELS.event, event),
          restartChannel,
        );
      } else if (channel === ORCHESTRATION_WS_CHANNELS.domainEvent) {
        host.startStream(
          client,
          "orchestration.domain",
          client[WS_METHODS.subscribeOrchestrationDomainEvents]({}),
          (event: OrchestrationEvent) => host.emit(ORCHESTRATION_WS_CHANNELS.domainEvent, event),
          restartChannel,
        );
      }
    })
    .catch((error) => {
      if (
        !host.getDisposed() &&
        !host.isRecoveryTripped() &&
        host.getSessionVersion() === requestedSessionVersion &&
        host.listeners.has(channel) &&
        !isTerminalConnectionFailure(error)
      ) {
        console.warn("WebSocket RPC channel failed to start", error);
        window.setTimeout(() => host.startChannelStream(channel), 500);
      }
    });
}

export function stopChannelStreamImpl(host: WsChannelHost, channel: WsPushChannel): void {
  if (isServerLifecyclePushChannel(channel)) {
    if (!shouldKeepLifecycleStream(host)) void host.stopStream("server.lifecycle");
  } else if (channel === WS_CHANNELS.serverConfigUpdated) {
    host.setServerConfigIncludesInitialSettings(false);
    void host.stopStream("server.config");
    if (host.listeners.has(WS_CHANNELS.serverProviderStatusesUpdated)) {
      host.startChannelStream(WS_CHANNELS.serverProviderStatusesUpdated);
    }
    if (host.listeners.has(WS_CHANNELS.serverSettingsUpdated)) {
      host.startChannelStream(WS_CHANNELS.serverSettingsUpdated);
    }
  } else if (channel === WS_CHANNELS.serverProviderStatusesUpdated)
    void host.stopStream("server.providers");
  else if (channel === WS_CHANNELS.serverSettingsUpdated) void host.stopStream("server.settings");
  else if (channel === WS_CHANNELS.serverKeepAwakeUpdated)
    void host.stopStream("server.keep-awake");
  else if (channel === WS_CHANNELS.terminalEvent) void host.stopStream("terminal.events");
  else if (channel === WS_CHANNELS.projectDevServerEvent)
    void host.stopStream("project.devServers");
  else if (channel === WS_CHANNELS.automationEvent) void host.stopStream("automation.events");
  else if (channel === WS_CHANNELS.canvasEvent) void host.stopStream("canvas.events");
  else if (channel === WS_CHANNELS.todoEvent) void host.stopStream("todo.events");
  else if (channel === WS_CHANNELS.matesEvent) void host.stopStream("mates.events");
  else if (channel === WS_CHANNELS.inboxRecapsEvent) void host.stopStream("inbox.recaps.events");
  else if (channel === DEVICE_WS_CHANNELS.event) void host.stopStream("device.events");
  else if (channel === COMPUTER_WS_CHANNELS.event) void host.stopStream("computer.events");
  else if (channel === ORCHESTRATION_WS_CHANNELS.domainEvent)
    void host.stopStream("orchestration.domain");
}

export function startLifecycleStreamImpl(host: WsChannelHost, client: RpcClientInstance): void {
  if (host.getDisposed() || !shouldKeepLifecycleStream(host)) return;
  const restartLifecycle = () => {
    if (!shouldKeepLifecycleStream(host)) return;
    void host
      .getClient()
      .then((nextClient) => host.startLifecycleStream(nextClient))
      .catch((error) => console.warn("WebSocket RPC lifecycle stream failed to restart", error));
  };
  host.startStream(
    client,
    "server.lifecycle",
    client[WS_METHODS.subscribeServerLifecycle]({}),
    (event: ServerLifecycleStreamEvent) => {
      if (event.type === "welcome") {
        host.emit(WS_CHANNELS.serverWelcome, event.payload);
      } else if (event.type === "maintenance") {
        host.emit(WS_CHANNELS.serverMaintenanceUpdated, event);
      }
    },
    restartLifecycle,
  );
}

export async function startShellStreamImpl(
  host: WsChannelHost,
  client: RpcClientInstance,
  forceRestart = false,
  options?: { readonly resetCursor?: boolean },
): Promise<void> {
  if (host.getDisposed() || !host.getShellSubscribed()) return;
  if (options?.resetCursor === true) {
    host.setLastShellSequence(null);
  }
  if (forceRestart) {
    // Restart the shell stream so a fresh fence lands for the caller's current subscription generation.
    const sessionVersion = host.getSessionVersion();
    await host.stopStream("orchestration.shell", { resetCapacityRetry: false });
    if (
      host.getDisposed() ||
      host.getSessionVersion() !== sessionVersion ||
      !host.getShellSubscribed()
    ) {
      return;
    }
  }
  const restartShell = () => {
    if (!host.getShellSubscribed()) return;
    void host
      .getClient()
      .then((nextClient) => host.startShellStream(nextClient))
      .catch((error) => console.warn("WebSocket RPC shell stream failed to restart", error));
  };
  if (!host.streamCleanups.has("orchestration.shell")) {
    host.setShellSnapshotDelivered(false);
  }
  const restartAfterOverflow = () => {
    void host
      .getClient()
      .then((nextClient) => host.startShellStream(nextClient, true, { resetCursor: true }))
      .catch((error) => console.warn("WebSocket RPC shell stream failed to restart", error));
  };
  const compatibility = host.getCompatibility();
  const supportsCompact = compatibility?.capabilities.includes(WS_COMPACT_WIRE_CAPABILITY) === true;
  const supportsResume = compatibility?.capabilities.includes(WS_SHELL_RESUME_CAPABILITY) === true;
  const lastShellSequence = host.getLastShellSequence();
  const canResume = supportsResume && lastShellSequence !== null;
  const shellInput = {
    ...(canResume ? { afterSequence: lastShellSequence, batchReplay: true } : {}),
    ...(supportsCompact ? { compact: true } : {}),
  };
  const shellDecoder = supportsCompact ? createCompactShellStreamDecoder() : null;
  host.startStream(
    client,
    "orchestration.shell",
    client[ORCHESTRATION_WS_METHODS.subscribeShell](shellInput),
    (wireEvent: OrchestrationShellWireStreamItem) => {
      const event: OrchestrationShellStreamItem = shellDecoder
        ? shellDecoder.decode(wireEvent)
        : (wireEvent as OrchestrationShellStreamItem);
      if (bufferShellPrefetchItem(host, event, restartAfterOverflow)) {
        return;
      }
      if (event.kind === "snapshot") {
        host.setShellSnapshotDelivered(true);
        host.setLastShellSequence(event.snapshot.snapshotSequence);
      } else if (event.kind === "replay") {
        host.setShellSnapshotDelivered(true);
        host.setLastShellSequence(
          Math.max(host.getLastShellSequence() ?? 0, event.highWaterSequence),
        );
      } else {
        host.setLastShellSequence(Math.max(host.getLastShellSequence() ?? 0, event.sequence));
      }
      host.emit(ORCHESTRATION_WS_CHANNELS.shellEvent, event);
    },
    restartShell,
  );
}

/** Restarts must not replay the subscribe-time input: a cursorless one would request full snapshots forever, a cleared cursor would be resent. */
export function refreshThreadSubscriptionInputImpl(host: WsChannelHost, threadId: string): unknown {
  if (!host.threadSubscriptions.has(threadId)) return undefined;
  const existingInput = host.threadSubscriptions.get(threadId);
  const rebuiltInput: unknown = buildThreadSubscribeInput(ThreadId.makeUnsafe(threadId));
  const input = threadStreamInputsEqual(existingInput, rebuiltInput) ? existingInput : rebuiltInput;
  host.threadSubscriptions.set(threadId, input);
  return input;
}

export async function startThreadStreamImpl(
  host: WsChannelHost,
  client: RpcClientInstance,
  threadId: string,
  input: unknown,
  forceRestart = false,
): Promise<void> {
  const key = `orchestration.thread:${threadId}`;
  if (host.getDisposed() || host.threadSubscriptions.get(threadId) !== input) {
    return;
  }
  if (
    !forceRestart &&
    host.streamCleanups.has(key) &&
    host.activeThreadStreamInputs.get(key) === input
  ) {
    return;
  }
  const sessionVersion = host.getSessionVersion();
  await host.stopStream(key, { resetCapacityRetry: false });
  if (
    host.getDisposed() ||
    host.getSessionVersion() !== sessionVersion ||
    host.threadSubscriptions.get(threadId) !== input
  ) {
    return;
  }
  const restartThread = () => {
    const desiredInput = host.refreshThreadSubscriptionInput(threadId);
    if (desiredInput === undefined) return;
    void host
      .getClient()
      .then((nextClient) => host.startThreadStream(nextClient, threadId, desiredInput))
      .catch((error) => console.warn("WebSocket RPC thread stream failed to restart", error));
  };
  host.activeThreadStreamInputs.set(key, input);
  const supportsCompact =
    host.getCompatibility()?.capabilities.includes(WS_COMPACT_WIRE_CAPABILITY) === true;
  const wireInput =
    supportsCompact && input && typeof input === "object"
      ? { ...(input as Record<string, unknown>), compact: true }
      : input;
  const threadDecoder = supportsCompact
    ? createCompactThreadStreamDecoder(ThreadId.makeUnsafe(threadId))
    : null;
  host.startStream(
    client,
    key,
    client[ORCHESTRATION_WS_METHODS.subscribeThread](wireInput as never),
    (wireEvent: OrchestrationThreadWireStreamItem) => {
      const event: OrchestrationThreadStreamItem = threadDecoder
        ? threadDecoder.decode(wireEvent)
        : (wireEvent as OrchestrationThreadStreamItem);
      if (bufferThreadPrefetchItem(host, threadId, input, event)) {
        return;
      }
      host.emit(ORCHESTRATION_WS_CHANNELS.threadEvent, event);
    },
    restartThread,
  );
}

export function startProjectFileChangeStreamImpl(
  host: WsChannelHost,
  client: RpcClientInstance,
  key: string,
  subscription: ProjectFileChangeSubscription,
): void {
  if (
    host.getDisposed() ||
    host.projectFileSubscriptions.get(key) !== subscription ||
    !host.getCompatibility()?.capabilities.includes(WS_PROJECT_FILE_WATCH_CAPABILITY)
  ) {
    return;
  }
  const restart = () => {
    if (host.projectFileSubscriptions.get(key) !== subscription) return;
    void host
      .getClient()
      .then((nextClient) => host.startProjectFileChangeStream(nextClient, key, subscription))
      .catch(() => undefined);
  };
  host.startStream<ProjectFileChangeEvent>(
    client,
    key,
    client[WS_METHODS.projectsSubscribeFileChange](subscription.input),
    (event) => {
      for (const subscribedListener of subscription.listeners) {
        try {
          subscribedListener(event);
        } catch {}
      }
    },
    restart,
  );
}

/** The restart closure keeps unexpected-completion and admission retries running through startStream. */
export function startProjectAgentEventStreamImpl(
  host: WsChannelHost,
  client: RpcClientInstance,
  projectId: string,
  params: unknown,
): void {
  const streamKey = `projectAgent.events:${projectId}`;
  host.startStream<ProjectAgentStreamEvent>(
    client,
    streamKey,
    client[WS_METHODS.subscribeProjectAgentEvents](params as never),
    (event) => host.emit(WS_CHANNELS.projectAgentEvent, event),
    () => {
      if (!host.projectAgentSubscriptions.has(projectId)) return;
      void host.getClient().then((nextClient) => {
        if (!host.projectAgentSubscriptions.has(projectId)) return;
        host.startProjectAgentEventStream(nextClient, projectId, params);
      });
    },
  );
}
