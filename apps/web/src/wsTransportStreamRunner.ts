import {
  ALTO_ACCESS_ERROR_CODES,
  ORCHESTRATION_STREAM_OVERFLOW_CODE,
  ThreadId,
  WS_CHANNELS,
  type WsPushChannel,
} from "@qooqi/contracts";
import { Cause, Effect, Exit, ManagedRuntime, Stream } from "effect";
import type { RpcClient } from "effect/unstable/rpc";

import {
  classifyRpcTransportFailure,
  describeTransportFailureForDiagnostics,
  formatTransportFailureMessage,
} from "./lib/rpcTransportFailure";
import { clearThreadDetailResumeCursor } from "./threadDetailResumeCursors";
import {
  causeToError,
  clearWindowTimeout,
  settleNothing,
  type RpcClientInstance,
  type WsTransportRpcError,
} from "./wsTransportProtocol";
import {
  getProjectFileWatchRetryDelayMs,
  getSnapshotFaultRetryDelayMs,
  getStreamFailureCode,
  getUnexpectedStreamCompletionRetryDelayMs,
  MAX_STREAM_CAPACITY_RETRY_MS,
  MAX_STREAM_OVERFLOW_RETRIES,
  resolveStreamAdmissionRetry,
  shouldReconnectAfterStreamFailure,
  SNAPSHOT_FAULT_RETRY_MS,
  STABLE_STREAM_LIFETIME_MS,
  threadIdFromStreamKey,
  type WsShellStreamFailure,
  type WsThreadStreamFailure,
} from "./wsTransportStreamPolicy";
import {
  resetAllStreamRetries,
  resetStreamRetryKey,
  type StreamRetryField,
  type StreamRetryReset,
} from "./wsTransportStreamRetries";

export interface WsStreamRunnerHost {
  getDisposed(): boolean;
  getSessionVersion(): number;
  getRecoveryEpisodeRef(): string | null;
  isRecoveryTripped(): boolean;
  getLastShellSequence(): number | null;
  setLastShellSequence(value: number | null): void;
  readonly streamCleanups: Map<string, () => void>;
  readonly streamSettled: Map<string, Promise<void>>;
  readonly streamCapacityRetries: Map<string, number>;
  readonly streamDuplicateRetries: Map<string, number>;
  readonly streamThreadBootstrapRetries: Map<string, number>;
  readonly streamResnapshotRetries: Map<string, number>;
  readonly projectFileWatchRetries: Map<string, number>;
  readonly streamCapacityRetryTimers: Map<string, number>;
  readonly streamOverflowRetries: Map<string, number>;
  readonly streamCompletionRetries: Map<string, number>;
  readonly streamCompletionRetryTimers: Map<string, number>;
  readonly activeThreadStreamInputs: Map<string, unknown>;
  readonly threadSubscriptions: Map<string, unknown>;
  readonly accessErrorListeners: Map<WsPushChannel, Set<(error: unknown) => void>>;
  getClientRuntime(
    client: RpcClientInstance,
  ): ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>;
  reconnect(): Promise<RpcClientInstance>;
  emitThreadStreamFailure(failure: WsThreadStreamFailure): void;
  emitShellStreamFailure(failure: WsShellStreamFailure): void;
}

function streamRetryMapForHost(
  host: WsStreamRunnerHost,
  field: StreamRetryField,
): Map<string, number> {
  switch (field) {
    case "capacity":
      return host.streamCapacityRetries;
    case "duplicate":
      return host.streamDuplicateRetries;
    case "threadBootstrap":
      return host.streamThreadBootstrapRetries;
    case "resnapshot":
      return host.streamResnapshotRetries;
    case "projectFileWatch":
      return host.projectFileWatchRetries;
    case "overflow":
      return host.streamOverflowRetries;
    case "completion":
      return host.streamCompletionRetries;
    case "admissionTimer":
      return host.streamCapacityRetryTimers;
    case "completionTimer":
      return host.streamCompletionRetryTimers;
  }
}

export function resetTransportStreamRetries(
  host: WsStreamRunnerHost,
  key: string,
  reset: StreamRetryReset,
): void {
  resetStreamRetryKey(
    (field) => streamRetryMapForHost(host, field),
    key,
    reset,
    clearWindowTimeout,
  );
}

export function resetAllTransportStreamRetries(
  host: WsStreamRunnerHost,
  reset: "admission" | "completion",
): void {
  resetAllStreamRetries((field) => streamRetryMapForHost(host, field), reset, clearWindowTimeout);
}

function clearStreamCapacityRetryTimerForHost(host: WsStreamRunnerHost, key: string): void {
  const timeoutId = host.streamCapacityRetryTimers.get(key);
  if (timeoutId === undefined) return;
  window.clearTimeout(timeoutId);
  host.streamCapacityRetryTimers.delete(key);
}

function clearStreamCompletionRetryTimerForHost(host: WsStreamRunnerHost, key: string): void {
  const timeoutId = host.streamCompletionRetryTimers.get(key);
  if (timeoutId === undefined) return;
  window.clearTimeout(timeoutId);
  host.streamCompletionRetryTimers.delete(key);
}

function scheduleUnexpectedStreamCompletionReconnectForHost(
  host: WsStreamRunnerHost,
  key: string,
  streamSessionVersion: number,
  streamStartedAt: number,
  restart: () => void,
): void {
  if (
    host.getDisposed() ||
    host.isRecoveryTripped() ||
    host.getSessionVersion() !== streamSessionVersion
  )
    return;

  // Streams send an initial snapshot, so an event does not prove health; only a stream alive for a meaningful interval resets backoff.
  const streamLifetimeMs = performance.now() - streamStartedAt;
  const previousAttempt =
    streamLifetimeMs >= STABLE_STREAM_LIFETIME_MS
      ? 0
      : (host.streamCompletionRetries.get(key) ?? 0);
  const attempt = previousAttempt + 1;
  host.streamCompletionRetries.set(key, attempt);
  clearStreamCompletionRetryTimerForHost(host, key);

  const timeoutId = window.setTimeout(() => {
    if (host.streamCompletionRetryTimers.get(key) !== timeoutId) return;
    host.streamCompletionRetryTimers.delete(key);
    if (
      host.getDisposed() ||
      host.getSessionVersion() !== streamSessionVersion ||
      host.streamCleanups.has(key)
    ) {
      return;
    }

    // An infinite subscription completing usually means a zombie socket; reopening on the same client can complete forever.
    void host.reconnect().catch((error) => {
      if (!host.getDisposed() && !host.isRecoveryTripped() && !host.streamCleanups.has(key)) {
        console.warn("WebSocket RPC stream reconnect failed", error);
        restart();
      }
    });
  }, getUnexpectedStreamCompletionRetryDelayMs(attempt));
  host.streamCompletionRetryTimers.set(key, timeoutId);
}

export function startTransportStream<T>(
  host: WsStreamRunnerHost,
  client: RpcClientInstance,
  key: string,
  stream: unknown,
  listener: (event: T) => void,
  restart?: (() => void) | undefined,
): void {
  if (host.getDisposed() || host.isRecoveryTripped() || host.streamCleanups.has(key)) return;
  resetTransportStreamRetries(host, key, "streamStart");
  const streamSessionVersion = host.getSessionVersion();
  const streamStartedAt = performance.now();
  const runnableStream = stream as Stream.Stream<T, WsTransportRpcError, never>;
  let resolveSettled: () => void = settleNothing;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const cancel = host.getClientRuntime(client).runCallback(
    Stream.runForEach(runnableStream, (event) =>
      Effect.sync(() => {
        resetTransportStreamRetries(host, key, "streamEvent");
        listener(event);
      }),
    ),
    {
      onExit: (exit) => {
        if (host.streamSettled.get(key) === settled) {
          host.streamSettled.delete(key);
        }
        resolveSettled();
        const wasReplacedOrStopped = host.streamCleanups.get(key) !== cancel;
        if (!wasReplacedOrStopped) {
          host.streamCleanups.delete(key);
          host.activeThreadStreamInputs.delete(key);
        }
        if (
          wasReplacedOrStopped ||
          host.getDisposed() ||
          host.isRecoveryTripped() ||
          host.getSessionVersion() !== streamSessionVersion
        ) {
          return;
        }
        if (Exit.isSuccess(exit) && restart) {
          scheduleUnexpectedStreamCompletionReconnectForHost(
            host,
            key,
            streamSessionVersion,
            streamStartedAt,
            restart,
          );
          return;
        }
        if (Exit.isFailure(exit)) {
          resetTransportStreamRetries(host, key, "streamFailure");
          // Deliver access changes even after the initial list succeeded; a local refusal must never reconnect other streams or replay a write.
          const channel =
            key === "mates.events"
              ? WS_CHANNELS.matesEvent
              : key === "inbox.recaps.events"
                ? WS_CHANNELS.inboxRecapsEvent
                : null;
          if (channel) {
            const code = getStreamFailureCode(exit.cause);
            if (Object.values(ALTO_ACCESS_ERROR_CODES).some((value) => value === code)) {
              const error = Cause.squash(exit.cause);
              for (const notify of host.accessErrorListeners.get(channel) ?? []) notify(error);
              return;
            }
          }
        }
        if (restart && Exit.isFailure(exit)) {
          const admissionRetry = resolveStreamAdmissionRetry(
            exit.cause,
            host.streamCapacityRetries.get(key) ?? 0,
            host.streamDuplicateRetries.get(key) ?? 0,
            host.streamThreadBootstrapRetries.get(key) ?? 0,
            host.streamResnapshotRetries.get(key) ?? 0,
          );
          if (admissionRetry !== null) {
            const retries =
              admissionRetry.kind === "capacity"
                ? host.streamCapacityRetries
                : admissionRetry.kind === "duplicate"
                  ? host.streamDuplicateRetries
                  : admissionRetry.kind === "thread-bootstrap"
                    ? host.streamThreadBootstrapRetries
                    : host.streamResnapshotRetries;
            retries.set(key, admissionRetry.attempt);
            if (admissionRetry.kind === "resnapshot") {
              if (key === "orchestration.shell") host.setLastShellSequence(null);
              const threadId = threadIdFromStreamKey(key);
              if (threadId !== null) {
                clearThreadDetailResumeCursor(ThreadId.makeUnsafe(threadId));
              }
            }
            clearStreamCapacityRetryTimerForHost(host, key);
            const timeoutId = window.setTimeout(
              () => {
                if (host.streamCapacityRetryTimers.get(key) !== timeoutId) return;
                host.streamCapacityRetryTimers.delete(key);
                if (!host.getDisposed() && !host.streamCleanups.has(key)) {
                  restart();
                }
              },
              Math.min(
                admissionRetry.delayMs * admissionRetry.attempt,
                MAX_STREAM_CAPACITY_RETRY_MS,
              ),
            );
            host.streamCapacityRetryTimers.set(key, timeoutId);
            return;
          }

          if (getStreamFailureCode(exit.cause) === ORCHESTRATION_STREAM_OVERFLOW_CODE) {
            const attempt =
              performance.now() - streamStartedAt >= STABLE_STREAM_LIFETIME_MS
                ? 0
                : (host.streamOverflowRetries.get(key) ?? 0);
            if (attempt < MAX_STREAM_OVERFLOW_RETRIES) {
              host.streamOverflowRetries.set(key, attempt + 1);
              const delay = Math.min(16_000, 250 * 2 ** Math.min(attempt, 6));
              clearStreamCapacityRetryTimerForHost(host, key);
              const timeoutId = window.setTimeout(() => {
                if (host.streamCapacityRetryTimers.get(key) !== timeoutId) return;
                host.streamCapacityRetryTimers.delete(key);
                if (
                  !host.getDisposed() &&
                  host.getSessionVersion() === streamSessionVersion &&
                  !host.streamCleanups.has(key)
                )
                  restart();
              }, delay);
              host.streamCapacityRetryTimers.set(key, timeoutId);
              return;
            }
          }

          const previousFileWatchAttempts =
            performance.now() - streamStartedAt >= STABLE_STREAM_LIFETIME_MS
              ? 0
              : (host.projectFileWatchRetries.get(key) ?? 0);
          const fileWatchRetryDelayMs = getProjectFileWatchRetryDelayMs(
            exit.cause,
            previousFileWatchAttempts,
          );
          if (fileWatchRetryDelayMs !== null) {
            host.projectFileWatchRetries.set(key, previousFileWatchAttempts + 1);
            clearStreamCapacityRetryTimerForHost(host, key);
            const timeoutId = window.setTimeout(() => {
              if (host.streamCapacityRetryTimers.get(key) !== timeoutId) return;
              host.streamCapacityRetryTimers.delete(key);
              if (!host.getDisposed() && !host.streamCleanups.has(key)) {
                restart();
              }
            }, fileWatchRetryDelayMs);
            host.streamCapacityRetryTimers.set(key, timeoutId);
            return;
          }
        }
        if (restart && Exit.isFailure(exit) && shouldReconnectAfterStreamFailure(exit.cause)) {
          window.setTimeout(
            () => {
              if (
                !host.getDisposed() &&
                host.getSessionVersion() === streamSessionVersion &&
                !host.streamCleanups.has(key)
              ) {
                void host
                  .reconnect()
                  .then(() => restart())
                  .catch((error) => {
                    if (!host.getDisposed()) {
                      console.warn("WebSocket RPC stream reconnect failed", error);
                    }
                  });
              }
            },
            Cause.hasInterruptsOnly(exit.cause) ? 0 : 500,
          );
          return;
        }
        if (Exit.isFailure(exit) && !host.getDisposed() && !Cause.hasInterruptsOnly(exit.cause)) {
          const rawError = causeToError(exit.cause);
          const failure = classifyRpcTransportFailure(
            rawError,
            host.getRecoveryEpisodeRef() ?? undefined,
          );
          const error =
            failure === null ? rawError : new Error(formatTransportFailureMessage(failure.ref));
          if (failure === null) {
            console.warn("WebSocket RPC stream failed", rawError);
          } else {
            console.warn(
              "[ws-transport] stream failed",
              describeTransportFailureForDiagnostics(failure),
            );
          }
          const threadId = threadIdFromStreamKey(key);
          if (threadId !== null && host.threadSubscriptions.has(threadId)) {
            host.emitThreadStreamFailure({
              threadId,
              code: getStreamFailureCode(exit.cause),
              error,
            });
          }
          if (
            key === "orchestration.shell" &&
            getStreamFailureCode(exit.cause) === ORCHESTRATION_STREAM_OVERFLOW_CODE
          ) {
            // Retry updates resets the router's shell sequence, and a replay cannot initialize that empty state.
            host.setLastShellSequence(null);
            host.emitShellStreamFailure({ code: ORCHESTRATION_STREAM_OVERFLOW_CODE, error });
          }
          // Snapshot faults clear only when the server heals; keep a slow in-place retry for streams with no route fallback (the shell).
          if (restart && getSnapshotFaultRetryDelayMs(exit.cause) !== null) {
            clearStreamCapacityRetryTimerForHost(host, key);
            const timeoutId = window.setTimeout(() => {
              if (host.streamCapacityRetryTimers.get(key) !== timeoutId) return;
              host.streamCapacityRetryTimers.delete(key);
              if (!host.getDisposed() && !host.streamCleanups.has(key)) {
                restart();
              }
            }, SNAPSHOT_FAULT_RETRY_MS);
            host.streamCapacityRetryTimers.set(key, timeoutId);
          }
        }
      },
    },
  );
  host.streamCleanups.set(key, cancel);
  host.streamSettled.set(key, settled);
}

export function stopTransportStream(
  host: WsStreamRunnerHost,
  key: string,
  options?: { readonly resetCapacityRetry?: boolean },
): Promise<void> {
  resetTransportStreamRetries(
    host,
    key,
    options?.resetCapacityRetry !== false ? "stop" : "stopKeepingAdmission",
  );
  host.activeThreadStreamInputs.delete(key);
  const cleanup = host.streamCleanups.get(key);
  const settled = host.streamSettled.get(key) ?? Promise.resolve();
  if (!cleanup) return settled;
  host.streamCleanups.delete(key);
  cleanup();
  return settled;
}
