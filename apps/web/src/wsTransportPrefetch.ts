import {
  ORCHESTRATION_WS_CHANNELS,
  ThreadId,
  type OrchestrationShellStreamItem,
  type OrchestrationThreadStreamItem,
  type WsPushChannel,
  type WsPushMessage,
} from "@qooqi/contracts";

import { buildThreadSubscribeInput } from "./threadDetailResumeCursors";
import type { RpcClientInstance } from "./wsTransportProtocol";
import {
  STARTUP_PREFETCH_COALESCE_WAIT_MS,
  STARTUP_PREFETCH_MAX_HELD_ITEMS,
  STARTUP_THREAD_PREFETCH_EXPIRY_MS,
  threadStreamInputsEqual,
} from "./wsTransportStreamPolicy";

export interface ShellPrefetchBuffer {
  items: OrchestrationShellStreamItem[];
  claimed: boolean;
  coalesceUntil?: number;
}

export interface ThreadPrefetchBuffer {
  threadId: string;
  input: unknown;
  items: OrchestrationThreadStreamItem[];
  claimed: boolean;
  expiryTimer: number | null;
}

export interface WsPrefetchHost {
  getDisposed(): boolean;
  getShellSubscribed(): boolean;
  setShellSubscribed(value: boolean): void;
  setShellSnapshotDelivered(value: boolean): void;
  getLastShellSequence(): number | null;
  setLastShellSequence(value: number | null): void;
  getShellPrefetch(): ShellPrefetchBuffer | null;
  setShellPrefetch(value: ShellPrefetchBuffer | null): void;
  getThreadPrefetch(): ThreadPrefetchBuffer | null;
  setThreadPrefetch(value: ThreadPrefetchBuffer | null): void;
  getPrefetchDeliveryTimer(): number | null;
  setPrefetchDeliveryTimer(value: number | null): void;
  getPrefetchCoalesceTimer(): number | null;
  setPrefetchCoalesceTimer(value: number | null): void;
  readonly streamCleanups: Map<string, () => void>;
  readonly threadSubscriptions: Map<string, unknown>;
  resetStreamCapacityRetry(key: string): void;
  resetStreamCompletionRetry(key: string): void;
  getClient(): Promise<RpcClientInstance>;
  startShellStream(
    client: RpcClientInstance,
    forceRestart?: boolean,
    options?: { readonly resetCursor?: boolean },
  ): Promise<void>;
  startThreadStream(
    client: RpcClientInstance,
    threadId: string,
    input: unknown,
    forceRestart?: boolean,
  ): Promise<void>;
  stopStream(key: string, options?: { readonly resetCapacityRetry?: boolean }): Promise<void>;
  emit<C extends WsPushChannel>(channel: C, data: WsPushMessage<C>["data"]): void;
}

function clearPrefetchTimersImpl(host: WsPrefetchHost): void {
  const deliveryTimer = host.getPrefetchDeliveryTimer();
  if (deliveryTimer != null) {
    window.clearTimeout(deliveryTimer);
    host.setPrefetchDeliveryTimer(null);
  }
  const coalesceTimer = host.getPrefetchCoalesceTimer();
  if (coalesceTimer != null) {
    window.clearTimeout(coalesceTimer);
    host.setPrefetchCoalesceTimer(null);
  }
}

function schedulePrefetchDeliveryImpl(host: WsPrefetchHost): void {
  if (host.getPrefetchDeliveryTimer() != null) return;
  const timer = window.setTimeout(() => {
    host.setPrefetchDeliveryTimer(null);
    deliverClaimedPrefetchesImpl(host, false);
  }, 0);
  host.setPrefetchDeliveryTimer(timer);
}

export function dropShellPrefetchImpl(host: WsPrefetchHost): void {
  host.setShellPrefetch(null);
  clearPrefetchTimersImpl(host);
  const thread = host.getThreadPrefetch();
  if (thread?.claimed && thread.items.length) {
    schedulePrefetchDeliveryImpl(host);
  }
}

export function dropThreadPrefetchImpl(host: WsPrefetchHost): void {
  const prefetch = host.getThreadPrefetch();
  if (!prefetch) return;
  if (prefetch.expiryTimer != null) window.clearTimeout(prefetch.expiryTimer);
  host.setThreadPrefetch(null);
  const shell = host.getShellPrefetch();
  if (shell?.claimed && shell.items.length) {
    schedulePrefetchDeliveryImpl(host);
  }
}

function releaseUnclaimedThreadPrefetchImpl(host: WsPrefetchHost): void {
  const prefetch = host.getThreadPrefetch();
  if (!prefetch || prefetch.claimed) return;
  dropThreadPrefetchImpl(host);
  host.threadSubscriptions.delete(prefetch.threadId);
  void host.stopStream(`orchestration.thread:${prefetch.threadId}`);
}

export function resetStartupPrefetchImpl(host: WsPrefetchHost): void {
  // Speculative streams lose their expiry timer on reconnect and must not become permanent subscriptions.
  const shell = host.getShellPrefetch();
  if (shell && !shell.claimed) host.setShellSubscribed(false);
  releaseUnclaimedThreadPrefetchImpl(host);
  clearPrefetchTimersImpl(host);
  host.setShellPrefetch(null);
  dropThreadPrefetchImpl(host);
}

export function claimShellPrefetchImpl(host: WsPrefetchHost): boolean {
  const prefetch = host.getShellPrefetch();
  if (!prefetch || prefetch.claimed) return false;
  if (!host.getShellSubscribed() || !host.streamCleanups.has("orchestration.shell")) {
    dropShellPrefetchImpl(host);
    return false;
  }
  prefetch.claimed = true;
  schedulePrefetchDeliveryImpl(host);
  return true;
}

export function claimThreadPrefetchImpl(
  host: WsPrefetchHost,
  threadId: string,
  params: unknown,
): boolean {
  const prefetch = host.getThreadPrefetch();
  if (!prefetch || prefetch.claimed || prefetch.threadId !== threadId) return false;
  const key = `orchestration.thread:${threadId}`;
  if (
    !threadStreamInputsEqual(prefetch.input, params) ||
    host.threadSubscriptions.get(threadId) !== prefetch.input ||
    !host.streamCleanups.has(key)
  ) {
    dropThreadPrefetchImpl(host);
    return false;
  }
  prefetch.claimed = true;
  schedulePrefetchDeliveryImpl(host);
  return true;
}

function deliverClaimedPrefetchesImpl(host: WsPrefetchHost, force = false): void {
  if (host.getDisposed()) return;
  const shell = host.getShellPrefetch();
  const thread = host.getThreadPrefetch();

  // Wait for the claimed shell snapshot before retiring the buffer, or shell and thread split into two renders.
  if (shell?.claimed && shell.items.length === 0 && !force) {
    return;
  }
  if (
    shell?.claimed &&
    shell.items.length > 0 &&
    thread?.claimed &&
    thread.items.length === 0 &&
    !(
      shell.items[0]?.kind === "snapshot" &&
      shell.items[0].snapshot.threads?.some((row) => row.id === thread.threadId) === false
    ) &&
    !force
  ) {
    if (host.getPrefetchCoalesceTimer() == null) {
      const remaining = (shell.coalesceUntil ?? 0) - performance.now();
      if (remaining <= 0) {
        deliverClaimedPrefetchesImpl(host, true);
        return;
      }
      const timer = window.setTimeout(() => {
        host.setPrefetchCoalesceTimer(null);
        deliverClaimedPrefetchesImpl(host, true);
      }, remaining);
      host.setPrefetchCoalesceTimer(timer);
    }
    return;
  }
  const coalesceTimer = host.getPrefetchCoalesceTimer();
  if (coalesceTimer != null) {
    window.clearTimeout(coalesceTimer);
    host.setPrefetchCoalesceTimer(null);
  }

  if (shell?.claimed && (shell.items.length > 0 || force)) {
    host.setShellPrefetch(null);
    if (host.getShellSubscribed()) {
      for (const item of shell.items) {
        if (item.kind === "snapshot") {
          host.setShellSnapshotDelivered(true);
          host.setLastShellSequence(item.snapshot.snapshotSequence);
        } else if (item.kind === "replay") {
          host.setLastShellSequence(
            Math.max(host.getLastShellSequence() ?? 0, item.highWaterSequence),
          );
        } else {
          host.setLastShellSequence(Math.max(host.getLastShellSequence() ?? 0, item.sequence));
        }
        host.emit(ORCHESTRATION_WS_CHANNELS.shellEvent, item);
      }
    }
  }
  if (thread?.claimed && (thread.items.length > 0 || force)) {
    dropThreadPrefetchImpl(host);
    if (host.threadSubscriptions.get(thread.threadId) === thread.input) {
      for (const item of thread.items) host.emit(ORCHESTRATION_WS_CHANNELS.threadEvent, item);
    }
  }
}

export function prefetchStartupStreamsImpl(host: WsPrefetchHost, threadId: string | null): void {
  if (host.getDisposed() || host.getShellSubscribed()) return;
  host.setShellSubscribed(true);
  const shell: ShellPrefetchBuffer = { items: [], claimed: false };
  host.setShellPrefetch(shell);
  host.resetStreamCapacityRetry("orchestration.shell");
  host.resetStreamCompletionRetry("orchestration.shell");
  let threadInput: unknown;
  if (threadId !== null && !host.threadSubscriptions.has(threadId)) {
    threadInput = buildThreadSubscribeInput(ThreadId.makeUnsafe(threadId));
    host.threadSubscriptions.set(threadId, threadInput);
    host.setThreadPrefetch({
      threadId,
      input: threadInput,
      items: [],
      claimed: false,
      expiryTimer: window.setTimeout(() => {
        const current = host.getThreadPrefetch();
        if (current?.threadId !== threadId || current.claimed) return;
        releaseUnclaimedThreadPrefetchImpl(host);
      }, STARTUP_THREAD_PREFETCH_EXPIRY_MS),
    });
  }
  void host
    .getClient()
    .then((client) =>
      Promise.all([
        host.startShellStream(client),
        threadId !== null && host.getThreadPrefetch()?.threadId === threadId
          ? host.startThreadStream(client, threadId, threadInput)
          : Promise.resolve(),
      ]),
    )
    .catch(() => {
      if (host.getShellPrefetch() === shell && !shell.claimed) {
        dropShellPrefetchImpl(host);
        host.setShellSubscribed(false);
        void host.stopStream("orchestration.shell");
      }
      if (host.getThreadPrefetch()?.input === threadInput) {
        releaseUnclaimedThreadPrefetchImpl(host);
      }
    });
}

export function bufferShellPrefetchItem(
  host: WsPrefetchHost,
  event: OrchestrationShellStreamItem,
  restartAfterOverflow: () => void,
): boolean {
  const prefetch = host.getShellPrefetch();
  if (!prefetch) return false;
  // The shell can arrive while the bundle is still evaluating; that time already counts toward the thread-snapshot wait.
  prefetch.coalesceUntil ??= performance.now() + STARTUP_PREFETCH_COALESCE_WAIT_MS;
  if (event.kind === "snapshot") {
    prefetch.items = [event];
  } else if (prefetch.items.length < STARTUP_PREFETCH_MAX_HELD_ITEMS) {
    prefetch.items.push(event);
  } else {
    dropShellPrefetchImpl(host);
    if (!prefetch.claimed) {
      host.setShellSubscribed(false);
      host.setLastShellSequence(null);
      void host.stopStream("orchestration.shell");
      return true;
    }
    host.setShellSnapshotDelivered(true);
    restartAfterOverflow();
    return true;
  }
  if (prefetch.claimed && prefetch.items.length > 0) {
    deliverClaimedPrefetchesImpl(host, false);
  }
  return true;
}

export function bufferThreadPrefetchItem(
  host: WsPrefetchHost,
  threadId: string,
  input: unknown,
  event: OrchestrationThreadStreamItem,
): boolean {
  const prefetch = host.getThreadPrefetch();
  if (prefetch?.threadId !== threadId || prefetch.input !== input) return false;
  if (event.kind === "snapshot") {
    prefetch.items = [event];
  } else if (prefetch.items.length < STARTUP_PREFETCH_MAX_HELD_ITEMS) {
    prefetch.items.push(event);
  } else {
    if (!prefetch.claimed) {
      releaseUnclaimedThreadPrefetchImpl(host);
      return true;
    }
    const held = prefetch.items;
    dropThreadPrefetchImpl(host);
    for (const item of held) host.emit(ORCHESTRATION_WS_CHANNELS.threadEvent, item);
    host.emit(ORCHESTRATION_WS_CHANNELS.threadEvent, event);
    return true;
  }
  if (prefetch.claimed && prefetch.items.length > 0) {
    const shell = host.getShellPrefetch();
    if (!shell?.claimed || shell.items.length > 0) {
      deliverClaimedPrefetchesImpl(host, true);
    }
  }
  return true;
}
