import {
  ORCHESTRATION_WS_METHODS,
  WS_CHANNELS,
  WS_GIT_ACTION_RECOVERY_CAPABILITY,
  WS_METHODS,
  type ClientOrchestrationCommand,
  type GitActionProgressEvent,
  type GitCreateDetachedWorktreeResult,
  type GitHubProjectProvisionProgressEvent,
  type GitHubProjectProvisionResult,
  type GitRunStackedActionResult,
  type GitWorktreeSetupProgressEvent,
  type OrchestrationSettleTurnDispatchResult,
  type WsBootstrapNegotiateResult,
  type WsPushChannel,
  type WsPushMessage,
} from "@qooqi/contracts";
import { Effect, ManagedRuntime, Schema, Stream } from "effect";
import { RpcClient, RpcClientError } from "effect/unstable/rpc";

import {
  awaitWithAbort,
  delayMs,
  isRuntimeInterruptFailure,
  WsTransportRequestInterruptedError,
  WsTransportRpcError,
  type RpcClientInstance,
  type WsRequestOptions,
} from "./wsTransportProtocol";
import { getReconnectRetryDelayMs } from "./wsTransportStreamPolicy";
import { isTerminalConnectionFailure } from "./wsTransportUrls";

export interface WsStreamActionHost {
  getDisposed(): boolean;
  getLifetimeSignal(): AbortSignal;
  getCompatibility(): WsBootstrapNegotiateResult | null;
  isRecoveryTripped(): boolean;
  trippedRecoveryError(): WsTransportRpcError;
  getClient(): Promise<RpcClientInstance>;
  getClientRuntime(
    client: RpcClientInstance,
  ): ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>;
  request<T = unknown>(method: string, params?: unknown, options?: WsRequestOptions): Promise<T>;
  emit<C extends WsPushChannel>(channel: C, data: WsPushMessage<C>["data"]): void;
}

export async function settleTurnDispatchImpl(
  host: WsStreamActionHost,
  command: Extract<ClientOrchestrationCommand, { type: "thread.turn.start" }>,
  callerSignal?: AbortSignal,
): Promise<{ sequence: number }> {
  const lifetimeSignal = host.getLifetimeSignal();
  const signal = callerSignal ? AbortSignal.any([callerSignal, lifetimeSignal]) : lifetimeSignal;
  let attempt = 0;
  for (;;) {
    signal.throwIfAborted();
    let result: OrchestrationSettleTurnDispatchResult;
    try {
      result = await host.request<OrchestrationSettleTurnDispatchResult>(
        ORCHESTRATION_WS_METHODS.settleTurnDispatch,
        { command },
        { signal },
      );
    } catch (error) {
      if (isTerminalConnectionFailure(error)) {
        // Refusing a fresh connection cannot settle a command already written to the previous one.
        throw new WsTransportRequestInterruptedError({
          message:
            "Message delivery could not be checked. Reconnect and check the conversation before sending again.",
          code: "WS_TURN_SETTLEMENT_UNAVAILABLE",
          method: ORCHESTRATION_WS_METHODS.settleTurnDispatch,
          retryable: false,
          delivery: "unknown",
          cause: error,
        });
      }
      if (
        signal.aborted ||
        (error instanceof WsTransportRequestInterruptedError &&
          error.code === "WS_TURN_SETTLEMENT_UNAVAILABLE")
      )
        throw error;
      if (host.isRecoveryTripped()) {
        throw new WsTransportRequestInterruptedError({
          message: `${host.trippedRecoveryError().message} Message delivery could not be checked. Reconnect and check the conversation before sending again.`,
          code: "WS_TURN_SETTLEMENT_UNAVAILABLE",
          method: ORCHESTRATION_WS_METHODS.settleTurnDispatch,
          retryable: false,
          delivery: "unknown",
          cause: error,
        });
      }
      // Repeating settlement is safe: it only reads or rejects the original identity, never starts it.
      await delayMs(Math.max(500, getReconnectRetryDelayMs(attempt++)), signal);
      continue;
    }
    if (result.status === "accepted") return { sequence: result.sequence };
    throw new WsTransportRpcError({ message: result.message });
  }
}

async function runGitActionStreamImpl(
  host: WsStreamActionHost,
  client: RpcClientInstance,
  params: unknown,
  signal?: AbortSignal,
): Promise<GitRunStackedActionResult> {
  let result: GitRunStackedActionResult | null = null;
  try {
    await host.getClientRuntime(client).runPromise(
      Stream.runForEach(client[WS_METHODS.gitRunStackedAction](params as never), (event) =>
        Effect.sync(() => {
          host.emit(WS_CHANNELS.gitActionProgress, event as GitActionProgressEvent);
          if ((event as GitActionProgressEvent).kind === "action_finished") {
            result = (event as Extract<GitActionProgressEvent, { kind: "action_finished" }>).result;
          }
        }),
      ),
      signal ? { signal } : undefined,
    );
  } catch (error) {
    if (!result) throw error;
  }
  if (!result) throw new Error("Git action stream completed without a final result.");
  return result;
}

export async function runRecoverableGitActionImpl(
  host: WsStreamActionHost,
  initialClient: RpcClientInstance,
  params: unknown,
  callerSignal?: AbortSignal,
): Promise<GitRunStackedActionResult> {
  const canRecover = host
    .getCompatibility()
    ?.capabilities.includes(WS_GIT_ACTION_RECOVERY_CAPABILITY);
  const command = canRecover ? { ...(params as object), recoverable: true } : params;
  const lifetimeSignal = host.getLifetimeSignal();
  const signal = callerSignal ? AbortSignal.any([callerSignal, lifetimeSignal]) : lifetimeSignal;
  let client = initialClient;
  let resume = false;
  let attempt = 0;
  for (;;) {
    signal.throwIfAborted();
    try {
      if (resume) {
        client = await awaitWithAbort(host.getClient(), signal);
        // An older server would ignore `resume` and execute the mutation again.
        if (!host.getCompatibility()?.capabilities.includes(WS_GIT_ACTION_RECOVERY_CAPABILITY)) {
          throw new WsTransportRpcError({
            message:
              "This server cannot recover the Git action. Check the repository status before trying again.",
          });
        }
      }
      return await runGitActionStreamImpl(
        host,
        client,
        resume ? { ...(command as object), resume: true } : command,
        signal,
      );
    } catch (error) {
      if (
        !canRecover ||
        signal.aborted ||
        host.getDisposed() ||
        !(isRuntimeInterruptFailure(error) || Schema.is(RpcClientError.RpcClientError)(error))
      ) {
        throw error;
      }
      resume = true;
      await delayMs(Math.max(500, getReconnectRetryDelayMs(attempt++)), signal);
    }
  }
}

export async function runWorktreeSetupStreamImpl(
  host: WsStreamActionHost,
  client: RpcClientInstance,
  params: unknown,
  signal?: AbortSignal,
): Promise<GitCreateDetachedWorktreeResult> {
  let result: GitCreateDetachedWorktreeResult | null = null;
  await host.getClientRuntime(client).runPromise(
    Stream.runForEach(client[WS_METHODS.gitCreateDetachedWorktree](params as never), (event) =>
      Effect.sync(() => {
        const progressEvent = event as GitWorktreeSetupProgressEvent;
        host.emit(WS_CHANNELS.gitWorktreeSetupProgress, progressEvent);
        if (progressEvent.kind === "completed") {
          result = progressEvent.result;
        }
      }),
    ),
    signal ? { signal } : undefined,
  );
  if (!result) throw new Error("Worktree creation completed without a final result.");
  return result;
}

export async function runProjectProvisionStreamImpl(
  host: WsStreamActionHost,
  client: RpcClientInstance,
  params: unknown,
  signal?: AbortSignal,
): Promise<GitHubProjectProvisionResult> {
  let result: GitHubProjectProvisionResult | null = null;
  await host.getClientRuntime(client).runPromise(
    Stream.runForEach(client[WS_METHODS.projectsProvisionFromGitHub](params as never), (event) =>
      Effect.sync(() => {
        const progressEvent = event as GitHubProjectProvisionProgressEvent;
        host.emit(WS_CHANNELS.projectProvisionProgress, progressEvent);
        if (progressEvent.kind === "completed") {
          result = progressEvent.result;
        }
      }),
    ),
    signal ? { signal } : undefined,
  );
  if (!result) throw new Error("Project provisioning completed without a final result.");
  return result;
}
