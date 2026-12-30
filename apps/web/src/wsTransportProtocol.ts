import {
  WS_INBOX_CHAT_RECAPS_CAPABILITY,
  WS_MATES_CAPABILITY,
  WS_METHODS,
  WS_STORAGE_USAGE_CAPABILITY,
  WS_SWARMS_CAPABILITY,
  WsBootstrapRpcGroup,
  WsComputerRpcGroup,
  WsDeviceRpcGroup,
  WsFeatureRpcGroup,
  WsInboxRecapsRpcGroup,
  WsMatesRpcGroup,
  WsProjectAgentRpcGroup,
  WsRpcError,
  WsSwarmRpcGroup,
} from "@qooqi/contracts";
import { Cause, Data, Effect, Layer, ManagedRuntime, Schema, Scope } from "effect";
import { RpcClient, RpcClientError, type RpcGroup, RpcSerialization } from "effect/unstable/rpc";
import * as Socket from "effect/unstable/socket/Socket";

import { t } from "./i18n/bootTranslator";
import { markRequestNotSent } from "./lib/rpcTransportFailure";

type FeatureRpc =
  | RpcGroup.Rpcs<typeof WsFeatureRpcGroup>
  | RpcGroup.Rpcs<typeof WsDeviceRpcGroup>
  | RpcGroup.Rpcs<typeof WsComputerRpcGroup>
  | RpcGroup.Rpcs<typeof WsProjectAgentRpcGroup>
  | RpcGroup.Rpcs<typeof WsMatesRpcGroup>
  | RpcGroup.Rpcs<typeof WsInboxRecapsRpcGroup>
  | RpcGroup.Rpcs<typeof WsSwarmRpcGroup>;

export type RpcClientInstance = RpcClient.RpcClient<FeatureRpc, RpcClientError.RpcClientError>;

export interface FeatureSession {
  readonly id: number;
  failed: boolean;
}

export function settleNothing(): void {}

export class WsTransportRpcError extends Data.TaggedError("WsTransportRpcError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class WsTransportRequestInterruptedError extends Data.TaggedError(
  "WsTransportRequestInterruptedError",
)<{
  readonly message: string;
  readonly code:
    | "WS_REQUEST_TIMEOUT"
    | "WS_REQUEST_ABORTED"
    | "WS_REQUEST_RECONNECTED"
    | "WS_TURN_SETTLEMENT_UNAVAILABLE";
  readonly method: string;
  readonly timeoutMs?: number;
  readonly cause?: unknown;
  readonly retryable?: boolean;
  /** not_sent is only granted by the pre-flight send wrapper; a written request whose result was lost is unknown and not replayed. */
  readonly delivery?: "not_sent" | "unknown";
}> {}

/** Interrupts have no typed channel out of runPromise; they surface as the squashed "All fibers interrupted" Error or disposal defects. */
export function isRuntimeInterruptFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === "All fibers interrupted without error" ||
    error.message === "Missing runtime for WebSocket RPC client" ||
    error.message.includes("ManagedRuntime disposed")
  );
}

export interface WsRequestOptions {
  readonly timeoutMs?: number | null;
  readonly signal?: AbortSignal;
}

export function makeRequestAbortScope(
  options?: WsRequestOptions,
  deadlineStart?: Promise<unknown> | null,
): {
  readonly signal: AbortSignal | undefined;
  readonly didTimeout: () => boolean;
  readonly cleanup: () => void;
} {
  const timeoutMs = options?.timeoutMs;
  if (timeoutMs !== undefined && timeoutMs !== null) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError("WebSocket RPC timeoutMs must be a finite non-negative number or null.");
    }
  }
  if (timeoutMs === undefined || timeoutMs === null) {
    return {
      signal: options?.signal,
      didTimeout: () => false,
      cleanup: () => undefined,
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  let cleanedUp = false;
  const externalSignal = options?.signal;
  const abortFromExternal = () => {
    if (!controller.signal.aborted) controller.abort(externalSignal?.reason);
  };
  if (externalSignal?.aborted) {
    abortFromExternal();
  } else {
    externalSignal?.addEventListener("abort", abortFromExternal, { once: true });
  }
  let timeoutId: ReturnType<typeof globalThis.setTimeout> | undefined;
  const startDeadline = () => {
    if (cleanedUp || controller.signal.aborted) return;
    timeoutId = globalThis.setTimeout(() => {
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };
  if (deadlineStart) void deadlineStart.then(startDeadline, startDeadline);
  else startDeadline();

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (cleanedUp) return;
      cleanedUp = true;
      globalThis.clearTimeout(timeoutId);
      externalSignal?.removeEventListener("abort", abortFromExternal);
    },
  };
}

export function awaitWithAbort<A>(
  promise: Promise<A>,
  signal: AbortSignal | undefined,
): Promise<A> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<A>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

// The device group is macOS-only but the client carries its methods everywhere so the server's refusal renders the pane's blocked state.
const makeRpcClient = RpcClient.make(
  WsFeatureRpcGroup.merge(WsDeviceRpcGroup)
    .merge(WsComputerRpcGroup)
    .merge(WsProjectAgentRpcGroup)
    .merge(WsMatesRpcGroup)
    .merge(WsInboxRecapsRpcGroup)
    .merge(WsSwarmRpcGroup),
);

export function createFeatureRpcClient(
  runtime: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>,
  scope: Scope.Closeable,
): Promise<RpcClientInstance> {
  return runtime.runPromise(Scope.provide(scope)(makeRpcClient));
}

export const makeBootstrapRpcClient = RpcClient.make(WsBootstrapRpcGroup);

export function clearWindowTimeout(timeoutId: number): void {
  window.clearTimeout(timeoutId);
}

export function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    const cleanup = () => {
      window.clearTimeout(timeoutId);
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function delayMs(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal) return delayWithAbort(ms, signal);
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

// A 90s upgrade budget covers observed 45-60s stalls plus startup and transfer overhead.
const SOCKET_OPEN_TIMEOUT_MS = 90_000;
const SOCKET_SILENCE_TIMEOUT_MS = 180_000;
export const FEATURE_CONNECTION_PROBE_TIMEOUT_MS = 180_000;

export function makeProtocolLayer(
  url: string,
  hooks?: {
    readonly onProtocolFailure?: (error: unknown) => void;
    readonly openTimeoutMs?: number;
  },
) {
  const socketLayer = Socket.layerWebSocket(url, {
    openTimeout: hooks?.openTimeoutMs ?? SOCKET_OPEN_TIMEOUT_MS,
  }).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));
  // JSON keeps the wire format symmetric with any server build; web and server are often built independently.
  return Layer.effect(RpcClient.Protocol)(
    RpcClient.Protocol.make(
      Effect.fnUntraced(function* (writeResponse) {
        const socket = yield* Socket.Socket;
        const serialization = yield* RpcSerialization.RpcSerialization;
        const parser = serialization.makeUnsafe();
        const write = yield* socket.writer;
        let currentError: RpcClientError.RpcClientError | undefined;
        let lastServerFrameAt: number | undefined;
        const reportFailure = (error: RpcClientError.RpcClientError) => {
          if (currentError) return Effect.void;
          currentError = error;
          hooks?.onProtocolFailure?.(error);
          return writeResponse({ _tag: "ClientProtocolError", error });
        };

        // The default pinger drops a connection after one missed 5s pong a blocked server cannot answer; any inbound frame proves liveness.
        yield* socket
          .runRaw(
            (message) => {
              lastServerFrameAt = performance.now();
              try {
                const responses = parser.decode(message) as Array<
                  Parameters<Parameters<RpcClient.Protocol["Service"]["run"]>[0]>[0]
                >;
                return Effect.forEach(
                  responses,
                  (response) =>
                    response._tag === "Defect"
                      ? // Effect broadcasts this frame to every in-flight RPC, so treat their delivery as unknown so mutations can reconcile it.
                        reportFailure(
                          new RpcClientError.RpcClientError({
                            reason: new RpcClientError.RpcClientDefect({
                              message: "Server sent a connection-wide RPC defect",
                              cause: undefined,
                            }),
                          }),
                        )
                      : writeResponse(response),
                  { discard: true },
                );
              } catch (cause) {
                return reportFailure(
                  new RpcClientError.RpcClientError({
                    reason: new RpcClientError.RpcClientDefect({
                      message: "Error decoding message",
                      cause,
                    }),
                  }),
                );
              }
            },
            {
              onOpen: Effect.sync(() => {
                lastServerFrameAt = performance.now();
              }),
            },
          )
          .pipe(
            Effect.flatMap(() =>
              reportFailure(
                new RpcClientError.RpcClientError({
                  reason: new Socket.SocketCloseError({ code: 1000 }),
                }),
              ),
            ),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.void;
              const error = Cause.squash(cause);
              return reportFailure(
                new RpcClientError.RpcClientError({
                  reason: Schema.is(Socket.SocketError)(error)
                    ? error.reason
                    : new RpcClientError.RpcClientDefect({
                        message: "Socket protocol failed",
                        cause: error,
                      }),
                }),
              );
            }),
            Effect.forkScoped,
          );
        const SOCKET_PING_INTERVAL_MS = 20_000;
        const hasCurrentError = () => Boolean(currentError);
        yield* Effect.gen(function* () {
          while (!hasCurrentError()) {
            const elapsedMs =
              lastServerFrameAt === undefined
                ? 0
                : Math.max(0, performance.now() - lastServerFrameAt);
            const delayMs =
              lastServerFrameAt === undefined
                ? SOCKET_PING_INTERVAL_MS
                : Math.min(
                    SOCKET_PING_INTERVAL_MS,
                    Math.max(1_000, SOCKET_SILENCE_TIMEOUT_MS - elapsedMs),
                  );
            yield* Effect.sleep(delayMs);
            if (currentError) return;
            if (
              lastServerFrameAt !== undefined &&
              performance.now() - lastServerFrameAt >= SOCKET_SILENCE_TIMEOUT_MS
            ) {
              yield* reportFailure(
                new RpcClientError.RpcClientError({
                  reason: new Socket.SocketReadError({
                    cause: new Error("No server frames received for 180000ms"),
                  }),
                }),
              );
              return;
            }
            const encoded = parser.encode({ _tag: "Ping" });
            if (encoded !== undefined) {
              yield* write(encoded);
            }
          }
        }).pipe(Effect.ignore, Effect.forkScoped);
        return {
          send(request) {
            if (currentError) {
              // Only this pre-flight refusal proves a Request never reached the writer; in-flight calls keep unknown delivery.
              return Effect.fail(
                request._tag === "Request"
                  ? markRequestNotSent(
                      new RpcClientError.RpcClientError({ reason: currentError.reason }),
                    )
                  : currentError,
              );
            }
            const encoded = parser.encode(request);
            return encoded === undefined ? Effect.void : Effect.orDie(write(encoded));
          },
          supportsAck: true,
          supportsTransferables: false,
        };
      }),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(socketLayer, RpcSerialization.layerJson)));
}

const MATES_METHOD_PREFIX = "mates.";
const MATES_HOST_UNAVAILABLE_MESSAGE = "Mates aren't available on this host.";

/** Pre-QooMate hosts answer mates.* with a connection-wide RPC defect that tears down every request, so refuse locally. */
export function matesRefusalForHost(
  method: string,
  capabilities: ReadonlyArray<string> | undefined,
): WsRpcError | null {
  if (!method.startsWith(MATES_METHOD_PREFIX)) return null;
  if (capabilities?.includes(WS_MATES_CAPABILITY)) return null;
  return new WsRpcError({
    message: MATES_HOST_UNAVAILABLE_MESSAGE,
    code: "FEATURE_UNAVAILABLE",
    retryable: false,
  });
}

const SWARM_METHOD_PREFIX = "swarm.";

export function swarmsRefusalForHost(
  method: string,
  capabilities: ReadonlyArray<string> | undefined,
): WsRpcError | null {
  if (!method.startsWith(SWARM_METHOD_PREFIX)) return null;
  if (capabilities?.includes(WS_SWARMS_CAPABILITY)) return null;
  return new WsRpcError({
    message: t("chat:swarm_hostUnavailable"),
    code: "FEATURE_UNAVAILABLE",
    retryable: false,
  });
}

const INBOX_RECAPS_METHOD_PREFIX = "inbox.recaps.";
const INBOX_RECAPS_HOST_UNAVAILABLE_MESSAGE = "Chat recaps are not available on this host.";

export function inboxRecapsRefusalForHost(
  method: string,
  capabilities: ReadonlyArray<string> | undefined,
): WsRpcError | null {
  if (!method.startsWith(INBOX_RECAPS_METHOD_PREFIX)) return null;
  if (capabilities?.includes(WS_INBOX_CHAT_RECAPS_CAPABILITY)) return null;
  return new WsRpcError({
    message: INBOX_RECAPS_HOST_UNAVAILABLE_MESSAGE,
    code: "FEATURE_UNAVAILABLE",
    retryable: false,
  });
}

const STORAGE_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.serverGetStorageUsage,
  WS_METHODS.serverGetWorktreeFolders,
  WS_METHODS.serverCleanStorage,
]);
const STORAGE_HOST_UNAVAILABLE_MESSAGE = "Update Qooqi on that computer to see its storage.";

export function storageRefusalForHost(
  method: string,
  capabilities: ReadonlyArray<string> | undefined,
): WsRpcError | null {
  if (!STORAGE_METHODS.has(method)) return null;
  if (capabilities?.includes(WS_STORAGE_USAGE_CAPABILITY)) return null;
  return new WsRpcError({
    message: STORAGE_HOST_UNAVAILABLE_MESSAGE,
    code: "FEATURE_UNAVAILABLE",
    retryable: false,
  });
}

export function causeToError(cause: Cause.Cause<unknown>): Error {
  const error = Cause.squash(cause);
  return error instanceof Error ? error : new Error(String(error));
}

export function omitNullUserInputAnswers(input: unknown): unknown {
  if (!input || typeof input !== "object") {
    return input;
  }
  const command = input as { type?: unknown; answers?: unknown };
  if (command.type !== "thread.user-input.respond" || !command.answers) {
    return input;
  }
  if (typeof command.answers !== "object") {
    return input;
  }
  return {
    ...command,
    answers: Object.fromEntries(
      Object.entries(command.answers).filter(
        ([, answer]) => answer !== null && answer !== undefined,
      ),
    ),
  };
}
