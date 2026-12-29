import { createHash, randomUUID } from "node:crypto";

import {
  ApprovalRequestId,
  EventId,
  ThreadId,
  TurnId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderSession,
} from "@qooqi/contracts";
import { approvalSessionGrantWidensSessionPolicy } from "@qooqi/shared/approvalSessionGrant";
import {
  isCodexMultiAgentDeprecationWarning,
  isIgnorableCodexProcessLine,
  normalizeCodexProcessLine,
  normalizeCodexUserVisibleErrorMessage,
} from "@qooqi/shared/codexStderr";
import { JsonRpcStdioRequestRegistry } from "@qooqi/shared/jsonrpc-stdio";
import { decodeSubagentReceiverThreadIds } from "@qooqi/shared/subagents";

import {
  isQooqiGatewayToolName,
  shouldAllowQooqiComputerProviderTool,
} from "./agentGateway/computerToolPermission.ts";
import { callAgentGatewayMcpTool, QOOQI_MCP_SERVER_NAME } from "./agentGateway/mcpInjection.ts";
import { AGENT_GATEWAY_TURN_AUTHORITY_RETIRED } from "./agentGateway/sessionLease.ts";
import {
  asObject,
  classifyCodexStderrLine,
  CODEX_COLLAB_RECEIVER_MAX_ENTRIES,
  CODEX_RECENT_PARENT_TURNS,
  CodexSteerRejectedError,
  isCodexProtocolEnvelope,
  isExitedReviewModeNotification,
  isMcpToolCallApprovalRequest,
  isResponse,
  isServerNotification,
  isServerRequest,
  logIgnoredCodexStdout,
  MCP_SERVER_ELICITATION_REQUEST_METHOD,
  normalizeProviderThreadId,
  parseCodexUserInputQuestions,
  readBoolean,
  readObject,
  readProviderConversationId,
  readQooqiMcpApprovalToolName,
  readResumeCursorThreadId,
  readResumeThreadId,
  readRouteFields,
  readString,
  requestKindForMethod,
  setRecentCacheEntry,
  shouldSuppressChildConversationNotification,
  toTurnId,
  type CodexSessionContext,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type PendingApprovalRequest,
  type ResolvedCollaborationRoute,
} from "./codexAppServerHelpers.ts";
import { CodexAppServerTransportError } from "./codexAppServerTransport.ts";
import { isNonFatalCodexErrorMessage } from "./codexErrorClassification.ts";
import { createLogger } from "./logger.ts";
import {
  codexComputerToolFailure,
  codexComputerToolResult,
  isCodexEagerComputerTool,
} from "./provider/codexComputerTools.ts";
import {
  classifyTerminalTurnApplicability,
  isStartedTurnApplicable,
} from "./provider/terminalTurnApplicability.ts";

const log = createLogger("codex");

function rejectPendingRequests(context: CodexSessionContext, error: Error): void {
  context.pendingNativeStart?.observed.resolve();
  delete context.pendingNativeStart;
  if (context.rpcRequests) {
    context.rpcRequests.rejectAll(error);
    return;
  }
  for (const pending of context.pending.values()) {
    clearTimeout(pending.timeout);
    pending.reject(error);
  }
  context.pending.clear();
}

function clearTaskCompleteFallback(context: CodexSessionContext, turnId?: TurnId): void {
  const pending = context.taskCompleteFallback;
  if (!pending || (turnId !== undefined && pending.turnId !== turnId)) {
    return;
  }
  clearTimeout(pending.timeout);
  context.taskCompleteFallback = undefined;
}

export interface CodexAppServerProtocolDeps {
  readonly sessions: Map<ThreadId, CodexSessionContext>;
  readonly discoverySessions: Map<string, CodexSessionContext>;
  readonly previouslyBoundThreadIds: Set<ThreadId>;
  readonly taskCompleteFallbackGraceMs: number;
  readonly emitEvent: (event: ProviderEvent) => void;
  readonly emitLifecycleEvent: (
    context: CodexSessionContext,
    method: string,
    message: string,
  ) => void;
  readonly emitErrorEvent: (context: CodexSessionContext, method: string, message: string) => void;
  readonly updateSession: (context: CodexSessionContext, updates: Partial<ProviderSession>) => void;
  readonly isContextAuthCurrent: (context: CodexSessionContext) => boolean;
  readonly assertContextAuthCurrent: (context: CodexSessionContext) => void;
  readonly isContextRoutable: (context: CodexSessionContext) => boolean;
  readonly stopSessionContext: (
    context: CodexSessionContext,
    emitClosedLifecycle?: boolean,
  ) => Promise<void>;
  readonly stopDiscoverySessionContext: (context: CodexSessionContext) => Promise<void>;
  readonly settlePendingHumanRequests: (
    context: CodexSessionContext,
    reason: string,
    owner?: { readonly providerThreadId: string; readonly turnId?: TurnId },
  ) => Promise<void>;
  readonly resolveApprovalRequest: (
    context: CodexSessionContext,
    pendingRequest: PendingApprovalRequest,
    decision: ProviderApprovalDecision,
  ) => Promise<void>;
  readonly retireGatewayTurn: (context: CodexSessionContext, turnId: TurnId) => Promise<void>;
  readonly restartDiscoverySessionIdleTimer: (context: CodexSessionContext) => void;
  readonly clearTaskCompleteFallback: (context: CodexSessionContext, turnId?: TurnId) => void;
  readonly settleTrackedReview: (
    context: CodexSessionContext,
    input: { readonly completedTurnId?: TurnId; readonly reason: string },
  ) => void;
  readonly handleTransportFailure: (context: CodexSessionContext, cause: unknown) => void;
  readonly handleStdoutLine: (context: CodexSessionContext, rawLine: string) => void;
  readonly handleServerNotification: (
    context: CodexSessionContext,
    notification: JsonRpcNotification,
    rawLine?: string,
  ) => void;
  readonly handleServerRequest: (
    context: CodexSessionContext,
    request: JsonRpcRequest,
  ) => Promise<void>;
  readonly handleResponse: (context: CodexSessionContext, response: JsonRpcResponse) => void;
  readonly sendRequest: <TResponse>(
    context: CodexSessionContext,
    method: string,
    params: unknown,
    timeoutMs?: number,
  ) => Promise<TResponse>;
  readonly writeMessage: (context: CodexSessionContext, message: unknown) => Promise<void>;
}

export function createCodexAppServerProtocol(deps: CodexAppServerProtocolDeps) {
  /** Codex acknowledges turn/interrupt before it sends the turn's ending, which stopping the session would discard. */
  function settleAcknowledgedInterrupt(context: CodexSessionContext): void {
    const turnId = context.acknowledgedInterruptTurnId;
    if (turnId === undefined || context.session.activeTurnId !== turnId) return;
    deps.handleServerNotification(context, {
      method: "turn/completed",
      params: {
        threadId: readResumeThreadId({ resumeCursor: context.session.resumeCursor }),
        turn: { id: turnId, status: "interrupted" },
      },
    });
  }

  function requestRegistry(context: CodexSessionContext): JsonRpcStdioRequestRegistry {
    if (!context.rpcRequests) {
      context.rpcRequests = new JsonRpcStdioRequestRegistry({
        pending: context.pending,
        responseError: ({ method, error }) => {
          const message = `${method} failed: ${String(error.message)}`;
          // A negative RPC reply is distinct from a timeout or transport close.
          return method === "turn/steer"
            ? new CodexSteerRejectedError(message)
            : new Error(message);
        },
      });
    }
    return context.rpcRequests;
  }

  function stopFailedContext(context: CodexSessionContext): void {
    context.failureStopping = true;
    const stopping = context.discovery
      ? deps.stopDiscoverySessionContext(context)
      : deps.stopSessionContext(context, false);
    void stopping.catch((stopError) => {
      log.error("failed to stop Codex session after process or transport failure", {
        threadId: context.session.threadId,
        error: stopError,
      });
    });
  }

  function attachProcessListeners(context: CodexSessionContext): void {
    requestRegistry(context).processStarted();
    const onStdoutData = (chunk: Buffer) => {
      if (context.stopping) return;
      try {
        for (const line of context.stdoutFramer.push(chunk)) {
          deps.handleStdoutLine(context, line);
        }
      } catch (cause) {
        deps.handleTransportFailure(context, cause);
      }
    };
    const onStdoutEnd = () => {
      if (context.stopping) return;
      try {
        context.stdoutFramer.finish();
        deps.handleTransportFailure(
          context,
          new CodexAppServerTransportError({
            reason: "read-closed",
            maxBytes: context.stdoutFramer.maxFrameBytes,
            observedBytes: 0,
          }),
        );
      } catch (cause) {
        deps.handleTransportFailure(context, cause);
      }
    };
    context.child.stdout.on("data", onStdoutData);
    context.child.stdout.once("end", onStdoutEnd);
    context.detachStdout = () => {
      context.child.stdout.off("data", onStdoutData);
      context.child.stdout.off("end", onStdoutEnd);
      context.stdoutFramer.close();
      delete context.detachStdout;
    };

    context.child.stderr.on("data", (chunk: Buffer) => {
      if (context.stopping) {
        return;
      }
      const raw = chunk.toString();
      const lines = raw.split(/\r?\n/g);
      for (const rawLine of lines) {
        const classified = classifyCodexStderrLine(rawLine, context.authTracking?.sourceConfigPath);
        if (!classified) {
          continue;
        }

        if (classified.configWarning) {
          deps.handleServerNotification(context, {
            method: "configWarning",
            params: { summary: classified.message, details: null },
          });
          continue;
        }
        if (classified.mcpSubscriptionError) {
          const reported = (context.reportedMcpSubscriptionErrors ??= new Set());
          if (reported.has(classified.mcpSubscriptionError)) continue;
          if (reported.size < 32) reported.add(classified.mcpSubscriptionError);
        }

        deps.emitErrorEvent(context, "process/stderr", classified.message);
      }
    });

    context.child.on("error", (error) => deps.handleTransportFailure(context, error));

    context.child.on("exit", (code, signal) => {
      if (context.stopping && context.failureStopping !== true) {
        return;
      }

      const message = `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"}).`;
      const exitError = new Error(message);
      const ownedContext = context.discovery
        ? deps.discoverySessions.get(context.discoveryKey ?? "") === context
        : deps.sessions.get(context.session.threadId) === context;
      context.stdinWriter.close(exitError);
      requestRegistry(context).processExited(exitError);
      void deps.settlePendingHumanRequests(context, "session exited");
      deps.updateSession(context, {
        status: "closed",
        activeTurnId: undefined,
        lastError: code === 0 ? context.session.lastError : message,
      });
      if (ownedContext) {
        deps.emitLifecycleEvent(context, "session/exited", message);
      }
      stopFailedContext(context);
    });
  }

  function handleTransportFailure(context: CodexSessionContext, cause: unknown): void {
    if (context.stopping || context.terminalFailure) return;
    const error =
      cause instanceof Error ? cause : new Error("Codex app-server transport failed", { cause });
    const baseMessage =
      error instanceof CodexAppServerTransportError
        ? error.message
        : `Codex app-server transport failed: ${error.message}`;
    const pendingMethods = Array.from(
      new Set(Array.from(context.pending.values(), (pending) => pending.method)),
    );
    const operation =
      pendingMethods.find((method) => method === "thread/resume" || method === "thread/fork") ??
      (pendingMethods.length === 1 ? pendingMethods[0] : undefined);
    const message = operation ? `${baseMessage} Operation: ${operation}.` : baseMessage;
    const terminalError = message === error.message ? error : new Error(message, { cause: error });
    context.terminalFailure = {
      kind: error instanceof CodexAppServerTransportError ? error.reason : "transport-error",
      error: terminalError,
      message,
      ...(operation ? { operation } : {}),
      ...(error instanceof CodexAppServerTransportError
        ? { observedBytes: error.observedBytes, limitBytes: error.maxBytes }
        : {}),
      capturedAt: new Date().toISOString(),
      source: "transport",
      sessionAttemptId: context.sessionAttemptId,
    };
    context.transportError = error;
    deps.updateSession(context, { status: "error", lastError: message });
    deps.emitErrorEvent(context, "protocol/transportError", message);

    stopFailedContext(context);
  }

  function handleStdoutLine(context: CodexSessionContext, rawLine: string): void {
    const line = normalizeCodexProcessLine(rawLine);
    if (isIgnorableCodexProcessLine(line)) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      // App-server stdout is JSONL but subprocesses and hooks can leak output onto the pipe; ignore unparseable lines and let the request time out.
      logIgnoredCodexStdout(rawLine, line, "invalid JSON fragment");
      return;
    }

    const protocolEnvelope = asObject(parsed);
    if (!protocolEnvelope || !isCodexProtocolEnvelope(protocolEnvelope)) {
      logIgnoredCodexStdout(rawLine, line, "valid JSON without a JSON-RPC envelope");
      return;
    }

    if (isServerRequest(parsed)) {
      void deps
        .handleServerRequest(context, parsed)
        .catch((cause) => deps.handleTransportFailure(context, cause));
      return;
    }

    if (isServerNotification(parsed)) {
      deps.handleServerNotification(context, parsed, rawLine);
      return;
    }

    if (isResponse(parsed)) {
      deps.handleResponse(context, parsed);
      return;
    }

    deps.emitErrorEvent(
      context,
      "protocol/unrecognizedMessage",
      "Received protocol message in an unknown shape.",
    );
  }

  function readChildParentTurnId(
    context: CodexSessionContext,
    params: unknown,
  ): TurnId | undefined {
    const providerConversationId = readProviderConversationId(params);
    if (!providerConversationId) {
      return undefined;
    }
    return context.collabReceiverTurns.get(providerConversationId);
  }

  function readChildParentProviderThreadId(
    context: CodexSessionContext,
    params: unknown,
  ): string | undefined {
    const providerConversationId = readProviderConversationId(params);
    if (!providerConversationId) {
      return undefined;
    }
    return context.collabReceiverParents.get(providerConversationId);
  }

  function rememberChildConversation(
    context: CodexSessionContext,
    childProviderThreadId: string,
    parentProviderThreadId: string | undefined,
    parentTurnId: TurnId | undefined,
  ): void {
    if (childProviderThreadId === parentProviderThreadId) {
      return;
    }
    if (parentTurnId) {
      setRecentCacheEntry(
        context.collabReceiverTurns,
        childProviderThreadId,
        parentTurnId,
        CODEX_COLLAB_RECEIVER_MAX_ENTRIES,
      );
    }
    if (parentProviderThreadId) {
      setRecentCacheEntry(
        context.collabReceiverParents,
        childProviderThreadId,
        parentProviderThreadId,
        CODEX_COLLAB_RECEIVER_MAX_ENTRIES,
      );
    }
  }

  function rememberCollabReceiverTurns(
    context: CodexSessionContext,
    params: unknown,
    parentTurnId: TurnId | undefined,
  ): void {
    if (!parentTurnId) {
      return;
    }
    const payload = readObject(params);
    const item = readObject(payload, "item") ?? payload;
    const itemType = readString(item, "type") ?? readString(item, "kind");
    const parentProviderThreadId = normalizeProviderThreadId(readProviderConversationId(params));
    // Multi-agent v2 announces a spawned child with a subAgentActivity item (agentThreadId), not a collab tool call naming receivers.
    if (itemType === "subAgentActivity") {
      const agentThreadId = normalizeProviderThreadId(readString(item, "agentThreadId"));
      if (agentThreadId) {
        rememberChildConversation(context, agentThreadId, parentProviderThreadId, parentTurnId);
      }
      return;
    }
    if (itemType !== "collabAgentToolCall" && itemType !== "collabToolCall") {
      return;
    }

    const receiverThreadIds = decodeSubagentReceiverThreadIds(item);
    for (const receiverThreadId of receiverThreadIds) {
      rememberChildConversation(context, receiverThreadId, parentProviderThreadId, parentTurnId);
    }
  }

  function resolveCollaborationRoute(
    context: CodexSessionContext,
    params: unknown,
  ): ResolvedCollaborationRoute {
    const providerThreadId = normalizeProviderThreadId(readProviderConversationId(params));
    const activeProviderThreadId = normalizeProviderThreadId(
      readResumeThreadId({
        resumeCursor: context.session.resumeCursor,
      }),
    );
    // Receiver maps outlive parent turns, so a stale entry must never reroute the active root conversation as a child.
    const isActiveRootConversation =
      providerThreadId !== undefined && providerThreadId === activeProviderThreadId;
    const mappedParentTurnId = isActiveRootConversation
      ? undefined
      : readChildParentTurnId(context, params);
    const mappedProviderParentThreadId = isActiveRootConversation
      ? undefined
      : readChildParentProviderThreadId(context, params);
    const isUnmappedChildConversation =
      mappedProviderParentThreadId === undefined &&
      context.session.status === "running" &&
      context.session.activeTurnId !== undefined &&
      providerThreadId !== undefined &&
      activeProviderThreadId !== undefined &&
      providerThreadId !== activeProviderThreadId;
    const providerParentThreadId =
      mappedProviderParentThreadId ??
      (isUnmappedChildConversation ? activeProviderThreadId : undefined);
    let parentTurnId = mappedParentTurnId;
    if (isUnmappedChildConversation) {
      // Codex often spawns children without a collab tool-call item; remember the child so later notifications still route as a child.
      parentTurnId ??= context.session.activeTurnId;
      rememberChildConversation(context, providerThreadId, activeProviderThreadId, parentTurnId);
    }

    return {
      ...(parentTurnId ? { parentTurnId } : {}),
      ...(providerThreadId ? { providerThreadId } : {}),
      ...(providerParentThreadId ? { providerParentThreadId } : {}),
      isChildConversation:
        parentTurnId !== undefined ||
        providerParentThreadId !== undefined ||
        isUnmappedChildConversation,
    };
  }

  function scheduleTaskCompleteFallback(context: CodexSessionContext, turnId: TurnId): void {
    if (
      context.stopping ||
      context.session.status !== "running" ||
      (context.session.activeTurnId !== undefined && context.session.activeTurnId !== turnId)
    ) {
      return;
    }

    deps.clearTaskCompleteFallback(context);
    const timeout = setTimeout(() => {
      if (context.taskCompleteFallback?.turnId !== turnId) {
        return;
      }
      context.taskCompleteFallback = undefined;
      if (
        context.stopping ||
        context.session.status !== "running" ||
        (context.session.activeTurnId !== undefined && context.session.activeTurnId !== turnId)
      ) {
        return;
      }

      context.reviewTurnIds.delete(turnId);
      const gatewayTurnAuthorityRetired = context.gatewaySessionLease !== undefined;
      if (gatewayTurnAuthorityRetired) {
        void deps.retireGatewayTurn(context, turnId);
      }
      deps.updateSession(context, {
        status: "ready",
        activeTurnId: undefined,
        lastError: undefined,
      });
      deps.emitEvent({
        id: EventId.makeUnsafe(randomUUID()),
        kind: "notification",
        provider: "codex",
        threadId: context.session.threadId,
        createdAt: new Date().toISOString(),
        ...(context.lifecycleGeneration !== undefined
          ? { lifecycleGeneration: context.lifecycleGeneration }
          : {}),
        method: "turn/completed",
        turnId,
        message: "Recovered a missing turn/completed notification after task_complete.",
        payload: {
          turn: {
            id: turnId,
            status: "completed",
          },
          recoveredFrom: "codex/event/task_complete",
          ...(gatewayTurnAuthorityRetired ? { [AGENT_GATEWAY_TURN_AUTHORITY_RETIRED]: true } : {}),
        },
      });
    }, deps.taskCompleteFallbackGraceMs);
    timeout.unref();
    context.taskCompleteFallback = { turnId, timeout };
  }

  function settleTrackedReview(
    context: CodexSessionContext,
    input: {
      readonly completedTurnId?: TurnId;
      readonly reason: string;
    },
  ): void {
    const terminalTurnId =
      context.session.activeTurnId !== undefined &&
      context.reviewTurnIds.has(context.session.activeTurnId)
        ? context.session.activeTurnId
        : input.completedTurnId !== undefined && context.reviewTurnIds.has(input.completedTurnId)
          ? input.completedTurnId
          : context.reviewTurnIds.values().next().value;

    deps.updateSession(context, {
      status: "ready",
      activeTurnId: undefined,
      lastError: undefined,
    });

    context.reviewTurnIds.clear();

    if (!terminalTurnId) {
      return;
    }

    deps.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "notification",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      ...(context.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: context.lifecycleGeneration }
        : {}),
      method: "turn/completed",
      turnId: terminalTurnId,
      message: input.reason,
      payload: {
        turn: {
          id: terminalTurnId,
          status: "completed",
        },
        ...(context.gatewayCredentialRetired === true
          ? { [AGENT_GATEWAY_TURN_AUTHORITY_RETIRED]: true }
          : {}),
      },
    });
  }

  function handleServerNotification(
    context: CodexSessionContext,
    notification: JsonRpcNotification,
    rawLine?: string,
  ): void {
    if (context.ignoresNotifications) return;
    const configSummary =
      notification.method === "configWarning"
        ? readString(notification.params, "summary")
        : notification.method === "warning"
          ? readString(notification.params, "message")
          : undefined;
    if (
      configSummary &&
      isCodexMultiAgentDeprecationWarning(configSummary) &&
      !readString(notification.params, "details") &&
      !readString(notification.params, "path") &&
      readObject(notification.params)?.range == null
    ) {
      if (context.reportedMultiAgentDeprecation) return;
      context.reportedMultiAgentDeprecation = true;
      const threadId = readString(notification.params, "threadId");
      notification = {
        method: "configWarning",
        params: { summary: configSummary, details: null, ...(threadId ? { threadId } : {}) },
      };
    }
    if (notification.method === "mcpServer/startupStatus/updated") {
      const name = readString(notification.params, "name");
      const status = readString(notification.params, "status");
      if (name && status) {
        const servers = (context.mcpStartupServers ??= new Set());
        const key = `${readString(notification.params, "threadId") ?? ""}:${name}`;
        if (status === "ready" || (status === "starting" && servers.has(key))) {
          context.reportedMcpSubscriptionErrors?.clear();
        }
        if (servers.size < 32) servers.add(key);
      }
    }
    const rawRoute = readRouteFields(notification.params);
    rememberCollabReceiverTurns(context, notification.params, rawRoute.turnId);
    const resolvedCollaborationRoute = resolveCollaborationRoute(context, notification.params);
    const {
      parentTurnId: childParentTurnId,
      providerThreadId,
      providerParentThreadId,
      isChildConversation,
    } = resolvedCollaborationRoute;
    if (
      context.gatewayRenewalInProgress &&
      !isChildConversation &&
      (notification.method === "thread/closed" ||
        notification.method === "thread/started" ||
        notification.method === "thread/status/changed")
    )
      return;
    if (isChildConversation && notification.method === "thread/closed" && providerThreadId) {
      context.collabReceiverTurns.delete(providerThreadId);
      context.collabReceiverParents.delete(providerThreadId);
    }
    if (isChildConversation && shouldSuppressChildConversationNotification(notification.method)) {
      return;
    }
    const textDelta =
      notification.method === "item/agentMessage/delta"
        ? readString(notification.params, "delta")
        : undefined;
    const terminalErrorMessageRaw =
      notification.method === "error"
        ? readString(readObject(notification.params)?.error, "message")
        : undefined;
    const terminalErrorMessage =
      terminalErrorMessageRaw !== undefined
        ? normalizeCodexUserVisibleErrorMessage(terminalErrorMessageRaw)
        : undefined;
    const terminalErrorWillRetry =
      notification.method === "error"
        ? readBoolean(notification.params, "willRetry") === true
        : false;
    const isTerminalError =
      notification.method === "error" &&
      !terminalErrorWillRetry &&
      !(terminalErrorMessage !== undefined && isNonFatalCodexErrorMessage(terminalErrorMessage));
    const isTerminalParentTurn =
      !isChildConversation &&
      (notification.method === "turn/completed" ||
        notification.method === "turn/aborted" ||
        isTerminalError);
    let alreadySettled = false;
    let reviewContinuationOf: TurnId | undefined;
    if (
      !isChildConversation &&
      rawRoute.turnId &&
      (notification.method === "turn/started" || isTerminalParentTurn)
    ) {
      const recent = (context.recentParentTurns ??= new Map<TurnId, string | null>());
      if (context.pendingNativeStart?.turnId === rawRoute.turnId) {
        context.pendingNativeStart.observed.resolve();
        delete context.pendingNativeStart;
      }
      const previous = recent.get(rawRoute.turnId);
      alreadySettled = previous != null && previous !== "error";
      if (notification.method === "turn/started") {
        if (previous !== undefined) return;
        setRecentCacheEntry(recent, rawRoute.turnId, null, CODEX_RECENT_PARENT_TURNS);
        const activeTurnId = context.session.activeTurnId;
        if (!isStartedTurnApplicable({ activeTurnId, eventTurnId: rawRoute.turnId })) {
          if (!activeTurnId || !context.reviewTurnIds.has(activeTurnId)) return;
          reviewContinuationOf = activeTurnId;
        }
      } else if (notification.method === "error") {
        if (!alreadySettled) {
          setRecentCacheEntry(recent, rawRoute.turnId, "error", CODEX_RECENT_PARENT_TURNS);
        }
      } else {
        const digest = createHash("sha256")
          .update(rawLine ?? JSON.stringify(notification))
          .digest("hex");
        if (previous === digest) return;
        setRecentCacheEntry(recent, rawRoute.turnId, digest, CODEX_RECENT_PARENT_TURNS);
      }
    }
    const appliesToActiveTurn =
      !isTerminalParentTurn ||
      (!alreadySettled &&
        classifyTerminalTurnApplicability({
          activeTurnId: context.session.activeTurnId,
          eventTurnId: rawRoute.turnId,
        }).applicable);
    const terminalGatewayTurnId =
      isTerminalParentTurn && appliesToActiveTurn
        ? (rawRoute.turnId ?? context.session.activeTurnId)
        : undefined;
    const gatewayTurnAuthorityRetired =
      terminalGatewayTurnId !== undefined && context.gatewaySessionLease !== undefined;
    if (gatewayTurnAuthorityRetired) {
      // Fence synchronously before the terminal event: ProviderService may admit the next turn at once, so this bearer must not bind to it.
      void deps.retireGatewayTurn(context, terminalGatewayTurnId);
      context.gatewayCredentialRenewable =
        notification.method === "turn/completed" &&
        readString(readObject(notification.params, "turn"), "status") === "completed";
    }
    const eventPayload = gatewayTurnAuthorityRetired
      ? {
          ...readObject(notification.params),
          [AGENT_GATEWAY_TURN_AUTHORITY_RETIRED]: true,
        }
      : notification.params;

    deps.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "notification",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      ...(context.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: context.lifecycleGeneration }
        : {}),
      method: notification.method,
      ...(rawRoute.turnId ? { turnId: rawRoute.turnId } : {}),
      ...(reviewContinuationOf ? { reviewContinuationOf } : {}),
      ...(childParentTurnId ? { parentTurnId: childParentTurnId } : {}),
      ...(rawRoute.itemId ? { itemId: rawRoute.itemId } : {}),
      ...(providerThreadId ? { providerThreadId } : {}),
      ...(providerParentThreadId ? { providerParentThreadId } : {}),
      textDelta,
      payload: eventPayload,
    });

    if (isTerminalParentTurn && !appliesToActiveTurn) {
      if (rawRoute.turnId) context.reviewTurnIds.delete(rawRoute.turnId);
      return;
    }

    if (notification.method === "thread/started") {
      const startedThreadId = normalizeProviderThreadId(
        readString(readObject(notification.params)?.thread, "id"),
      );
      if (startedThreadId && !isChildConversation) {
        deps.updateSession(context, {
          resumeCursor: { threadId: startedThreadId },
        });
      }
      return;
    }

    if (notification.method === "thread/compacted") {
      // Compaction is the only work that can hold the session "running" without a turn; settle it here so status cannot stick.
      if (
        !isChildConversation &&
        context.session.activeTurnId === undefined &&
        context.session.status === "running"
      ) {
        deps.updateSession(context, { status: "ready" });
      }
      return;
    }

    if (notification.method === "turn/started") {
      const turnId = rawRoute.turnId;
      if (isChildConversation || !turnId) {
        return;
      }
      deps.clearTaskCompleteFallback(context);
      if (reviewContinuationOf !== undefined) {
        context.reviewTurnIds.add(turnId);
        log.info("[codex-review] extending tracked review turn set on turn/started", {
          threadId: context.session.threadId,
          previousTurnId: reviewContinuationOf,
          nextTurnId: turnId,
        });
      }
      deps.updateSession(context, {
        status: "running",
        activeTurnId: turnId,
      });
      return;
    }

    if (notification.method === "turn/completed") {
      if (isChildConversation) {
        return;
      }
      deps.clearTaskCompleteFallback(context, rawRoute.turnId);
      if (rawRoute.turnId) {
        context.reviewTurnIds.delete(rawRoute.turnId);
      }
      const turn = readObject(notification.params, "turn");
      const status = readString(turn, "status");
      const errorMessageRaw = readString(readObject(turn, "error"), "message");
      const errorMessage =
        errorMessageRaw !== undefined
          ? normalizeCodexUserVisibleErrorMessage(errorMessageRaw)
          : undefined;
      deps.updateSession(context, {
        status: status === "failed" ? "error" : "ready",
        activeTurnId: undefined,
        lastError: errorMessage ?? context.session.lastError,
      });
      return;
    }

    if (notification.method === "turn/aborted") {
      if (isChildConversation) {
        return;
      }
      deps.clearTaskCompleteFallback(context, rawRoute.turnId);
      if (rawRoute.turnId) {
        context.reviewTurnIds.delete(rawRoute.turnId);
      }
      deps.updateSession(context, {
        status: "ready",
        activeTurnId: undefined,
        lastError: undefined,
      });
      return;
    }

    if (notification.method === "codex/event/task_complete") {
      if (isChildConversation || rawRoute.turnId === undefined) {
        return;
      }
      scheduleTaskCompleteFallback(context, rawRoute.turnId);
      return;
    }

    if (isExitedReviewModeNotification(notification)) {
      if (isChildConversation) {
        return;
      }
      const item = readObject(notification.params, "item");
      const reviewTurnId = toTurnId(readString(item, "id")) ?? rawRoute.turnId;
      const reviewTurnTracked =
        reviewTurnId !== undefined ? context.reviewTurnIds.has(reviewTurnId) : false;
      const activeTurnTracked =
        context.session.activeTurnId !== undefined &&
        context.reviewTurnIds.has(context.session.activeTurnId);
      log.info("[codex-review] exitedReviewMode notification", {
        threadId: context.session.threadId,
        reviewTurnId: reviewTurnId ?? null,
        activeTurnId: context.session.activeTurnId ?? null,
        reviewTurnTracked,
        activeTurnTracked,
      });
      if (
        reviewTurnId !== undefined &&
        context.session.activeTurnId !== undefined &&
        reviewTurnId !== context.session.activeTurnId &&
        !reviewTurnTracked &&
        !activeTurnTracked
      ) {
        log.info("[codex-review] exitedReviewMode ignored due to turn mismatch", {
          threadId: context.session.threadId,
          reviewTurnId,
          activeTurnId: context.session.activeTurnId,
        });
        return;
      }
      // review/start can emit exitedReviewMode before turn/completed; settle the review here in case completion never arrives.
      log.info("[codex-review] settling review from exitedReviewMode notification", {
        threadId: context.session.threadId,
        reviewTurnId: reviewTurnId ?? null,
      });
      const terminalReviewTurnId = reviewTurnId ?? context.session.activeTurnId;
      if (terminalReviewTurnId) {
        void deps.retireGatewayTurn(context, terminalReviewTurnId);
      }
      deps.settleTrackedReview(
        context,
        reviewTurnId !== undefined
          ? {
              completedTurnId: reviewTurnId,
              reason: "review exited via exitedReviewMode",
            }
          : {
              reason: "review exited via exitedReviewMode",
            },
      );
      return;
    }

    if (notification.method === "error") {
      if (isChildConversation) {
        return;
      }
      const message = terminalErrorMessage;
      const willRetry = terminalErrorWillRetry;
      const isNonFatalWarning =
        message !== undefined && !willRetry && isNonFatalCodexErrorMessage(message);

      if (willRetry) {
        // Only a live turn may restore "running"; otherwise a retryable error between turns strands the session with no turn to settle.
        if (context.session.activeTurnId !== undefined) {
          deps.updateSession(context, {
            status: "running",
          });
        }
        return;
      }

      if (isNonFatalWarning) {
        return;
      }

      deps.clearTaskCompleteFallback(context);
      deps.updateSession(context, {
        status: "error",
        lastError: message ?? context.session.lastError,
      });
    }
  }

  async function handleServerRequest(
    context: CodexSessionContext,
    request: JsonRpcRequest,
  ): Promise<void> {
    const rawRoute = readRouteFields(request.params);
    const resolvedCollaborationRoute = resolveCollaborationRoute(context, request.params);
    const {
      parentTurnId: childParentTurnId,
      providerThreadId,
      providerParentThreadId,
    } = resolvedCollaborationRoute;
    const isMcpToolCallApproval =
      request.method === MCP_SERVER_ELICITATION_REQUEST_METHOD &&
      isMcpToolCallApprovalRequest(request.params);
    const activeQooqiToolTurn =
      context.session.status === "running" &&
      rawRoute.turnId !== undefined &&
      rawRoute.turnId === context.session.activeTurnId &&
      providerThreadId === readResumeCursorThreadId(context.session.resumeCursor);
    if (
      request.method === "item/tool/call" &&
      readString(request.params, "namespace") === QOOQI_MCP_SERVER_NAME
    ) {
      const name = readString(request.params, "tool");
      const args = readObject(request.params, "arguments");
      const lease = context.gatewaySessionLease;
      if (
        lease &&
        context.enableComputerControl &&
        context.eagerComputerTools &&
        context.gatewayCredentialRetired !== true &&
        !context.stopping &&
        context.activeInteractionMode === "default" &&
        activeQooqiToolTurn &&
        readString(request.params, "threadId") === providerThreadId &&
        deps.isContextAuthCurrent(context) &&
        name &&
        isCodexEagerComputerTool(name) &&
        args &&
        !Array.isArray(args)
      ) {
        const result = await callAgentGatewayMcpTool({
          connection: lease.connection,
          name,
          arguments: args,
        }).then(codexComputerToolResult, () =>
          codexComputerToolFailure(
            "The gateway result is unavailable. Inspect the target before another action. Do not replay uncertain input.",
          ),
        );
        if (deps.isContextRoutable(context))
          await deps.writeMessage(context, { id: request.id, result });
      } else {
        await deps.writeMessage(context, {
          id: request.id,
          result: codexComputerToolFailure(
            "This call does not have an active Qooqi computer-control turn.",
          ),
        });
      }
      return;
    }
    const qooqiToolName = isMcpToolCallApproval
      ? readQooqiMcpApprovalToolName(request.params)
      : undefined;
    if (
      isMcpToolCallApproval &&
      readString(request.params, "serverName") === QOOQI_MCP_SERVER_NAME &&
      context.gatewaySessionLease !== undefined &&
      context.gatewayCredentialRetired !== true &&
      !context.stopping &&
      context.activeInteractionMode === "default" &&
      ((activeQooqiToolTurn &&
        (context.autoApproveQooqiTools === true || context.session.runtimeMode === "full-access") &&
        isQooqiGatewayToolName(qooqiToolName)) ||
        shouldAllowQooqiComputerProviderTool({
          computerControlEnabled: context.enableComputerControl === true,
          activeTurn: activeQooqiToolTurn,
          interactionMode: context.activeInteractionMode,
          runtimeMode: context.session.runtimeMode,
          permission: {
            name: qooqiToolName,
          },
        }))
    ) {
      // Codex MCP approvals are separate from its command approvalPolicy; honor Full Access and the coordinator grant, accepting only this call.
      await deps.writeMessage(context, {
        id: request.id,
        result: { action: "accept", content: null, _meta: null },
      });
      return;
    }
    if (request.method === MCP_SERVER_ELICITATION_REQUEST_METHOD && !isMcpToolCallApproval) {
      await deps.writeMessage(context, {
        id: request.id,
        result: {
          action: "cancel",
          content: null,
          _meta: null,
        },
      });
      deps.emitErrorEvent(
        context,
        "mcpServer/elicitation/request/unrenderable",
        "Qooqi declined an MCP elicitation it cannot render yet.",
      );
      return;
    }
    const requestKind = isMcpToolCallApproval ? "tool" : requestKindForMethod(request.method);
    let requestId: ApprovalRequestId | undefined;
    const mcpSessionPersistenceAdvertised = isMcpToolCallApproval
      ? [readObject(request.params, "_meta")?.persist].flat().includes("session")
      : undefined;
    if (requestKind) {
      requestId = ApprovalRequestId.makeUnsafe(randomUUID());
      const requestedPermissions =
        request.method === "item/permissions/requestApproval"
          ? readObject(request.params, "permissions")
          : undefined;
      const pendingRequest: PendingApprovalRequest = {
        requestId,
        jsonRpcId: request.id,
        method: request.method as PendingApprovalRequest["method"],
        requestKind,
        threadId: context.session.threadId,
        ...(rawRoute.turnId ? { turnId: rawRoute.turnId } : {}),
        ...(childParentTurnId ? { parentTurnId: childParentTurnId } : {}),
        ...(rawRoute.itemId ? { itemId: rawRoute.itemId } : {}),
        ...(providerThreadId ? { providerThreadId } : {}),
        ...(providerParentThreadId ? { providerParentThreadId } : {}),
        ...(requestedPermissions ? { requestedPermissions } : {}),
        ...(isMcpToolCallApproval
          ? { mcpSessionPersistenceAdvertised: mcpSessionPersistenceAdvertised === true }
          : {}),
      };
      if (
        context.sessionApprovalOverride &&
        approvalSessionGrantWidensSessionPolicy(pendingRequest.requestKind)
      ) {
        await deps.resolveApprovalRequest(context, pendingRequest, "acceptForSession");
        return;
      }
      context.pendingApprovals.set(requestId, pendingRequest);
    }

    const isUserInputRequest = request.method === "item/tool/requestUserInput";
    // Parsed up front: a request whose questions cannot be rendered must never become pending, as nothing would answer its JSON-RPC id.
    const userInputQuestions = isUserInputRequest
      ? parseCodexUserInputQuestions(asObject(request.params))
      : undefined;
    if (isUserInputRequest && userInputQuestions) {
      requestId = ApprovalRequestId.makeUnsafe(randomUUID());
      context.pendingUserInputs.set(requestId, {
        requestId,
        jsonRpcId: request.id,
        threadId: context.session.threadId,
        ...(rawRoute.turnId ? { turnId: rawRoute.turnId } : {}),
        ...(childParentTurnId ? { parentTurnId: childParentTurnId } : {}),
        ...(rawRoute.itemId ? { itemId: rawRoute.itemId } : {}),
        ...(providerThreadId ? { providerThreadId } : {}),
        ...(providerParentThreadId ? { providerParentThreadId } : {}),
      });
    }

    deps.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "request",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      ...(context.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: context.lifecycleGeneration }
        : {}),
      method: request.method,
      ...(rawRoute.turnId ? { turnId: rawRoute.turnId } : {}),
      ...(childParentTurnId ? { parentTurnId: childParentTurnId } : {}),
      ...(rawRoute.itemId ? { itemId: rawRoute.itemId } : {}),
      ...(providerThreadId ? { providerThreadId } : {}),
      ...(providerParentThreadId ? { providerParentThreadId } : {}),
      requestId,
      requestKind,
      payload:
        isMcpToolCallApproval && mcpSessionPersistenceAdvertised !== true
          ? { ...asObject(request.params), sessionApprovalAvailable: false }
          : request.params,
    });

    if (requestKind) {
      return;
    }

    if (isUserInputRequest) {
      if (userInputQuestions) {
        return;
      }

      const detail = "Codex asked a question Qooqi could not render, so it was declined.";
      deps.emitErrorEvent(context, "item/tool/requestUserInput/unrenderable", detail);
      await deps.writeMessage(context, {
        id: request.id,
        error: {
          code: -32602,
          message: "item/tool/requestUserInput did not include a renderable question.",
        },
      });
      return;
    }

    await deps.writeMessage(context, {
      id: request.id,
      error: {
        code: -32601,
        message: `Unsupported server request: ${request.method}`,
      },
    });
  }

  function handleResponse(context: CodexSessionContext, response: JsonRpcResponse): void {
    // Some older Codex builds sent an error code without a message; only an error with a message rejects.
    requestRegistry(context).handleResponse(
      response.error?.message
        ? response
        : {
            id: response.id,
            result: response.result,
          },
    );
  }

  async function sendRequest<TResponse>(
    context: CodexSessionContext,
    method: string,
    params: unknown,
    timeoutMs = 20_000,
  ): Promise<TResponse> {
    const id = context.nextRequestId;
    context.nextRequestId += 1;

    const result = await requestRegistry(context)
      .requestWithId(
        id,
        method,
        params,
        (message) => deps.writeMessage(context, message),
        timeoutMs,
      )
      .finally(() => {
        deps.restartDiscoverySessionIdleTimer(context);
      });

    return result as TResponse;
  }

  function sendThreadOpenRequest<TResponse>(
    context: CodexSessionContext,
    method: "thread/start" | "thread/resume" | "thread/fork",
    params: unknown,
  ): Promise<TResponse> {
    deps.assertContextAuthCurrent(context);
    return deps.sendRequest(context, method, params);
  }

  function writeMessage(context: CodexSessionContext, message: unknown): Promise<void> {
    return context.stdinWriter.write(message).catch((cause) => {
      deps.handleTransportFailure(context, cause);
      throw cause;
    });
  }

  function markSessionReadyAfterThreadOpen(
    context: CodexSessionContext,
    input: {
      readonly threadOpenMethod: string;
      readonly providerThreadId: string;
    },
  ): void {
    deps.updateSession(context, {
      status: "ready",
      resumeCursor: { threadId: input.providerThreadId },
    });
    deps.previouslyBoundThreadIds.add(context.session.threadId);
    deps.emitLifecycleEvent(
      context,
      "session/threadOpenResolved",
      `Codex ${input.threadOpenMethod} resolved.`,
    );
    deps.emitLifecycleEvent(
      context,
      "session/ready",
      `Connected to thread ${input.providerThreadId}`,
    );
    deps.emitLifecycleEvent(
      context,
      "session/started",
      `Codex session ready for thread ${input.providerThreadId}`,
    );
  }

  return {
    rejectPendingRequests,
    settleAcknowledgedInterrupt,
    attachProcessListeners,
    handleTransportFailure,
    handleStdoutLine,
    handleServerNotification,
    handleServerRequest,
    handleResponse,
    sendRequest,
    sendThreadOpenRequest,
    writeMessage,
    markSessionReadyAfterThreadOpen,
    clearTaskCompleteFallback,
    scheduleTaskCompleteFallback,
    settleTrackedReview,
  };
}
