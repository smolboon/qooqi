import { createHash, randomUUID } from "node:crypto";

import {
  EventId,
  type ProviderInteractionMode,
  type ProviderKind,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type RuntimeMode,
  RuntimeItemId,
  RuntimeRequestId,
  type ThreadId,
  type ThreadTokenUsageSnapshot,
  type ToolLifecycleItemType,
  TurnId,
  type UserInputQuestion,
} from "@qooqi/contracts";
import type {
  AssistantMessage,
  OpencodeClient,
  Part,
  PermissionRequest,
  QuestionRequest,
  Todo,
} from "@opencode-ai/sdk/v2";
import { Cause, Clock, Deferred, Effect, Exit, Ref, Scope } from "effect";
import type * as Semaphore from "effect/Semaphore";

import {
  isQooqiGatewayToolCall,
  shouldAllowQooqiComputerProviderTool,
} from "../agentGateway/computerToolPermission.ts";
import { QOOQI_HARNESS_POLICY_VERSION } from "../agentGateway/harnessPolicy.ts";
import {
  buildOpenCodeConnectorMcpServers,
  buildOpenCodeMcpServer,
  QOOQI_MCP_SERVER_NAME,
} from "../agentGateway/mcpInjection.ts";
import {
  cancelAgentGatewayTurn,
  type AgentGatewaySessionLease,
} from "../agentGateway/sessionLease.ts";
import { isLoopbackHost } from "../startupAccess.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "./Errors.ts";
import type { EventNdjsonLogger } from "./Layers/EventNdjsonLogger.ts";
import {
  flattenOpenCodeCliModels,
  flattenOpenCodeModels,
  resolvePreferredOpenCodeModelProviders,
} from "./OpenCodeDiscovery.ts";
import { resolveProviderSessionInstanceId } from "./Services/ProviderAdapter.ts";
import {
  forgetOpenCodePart,
  type OpenCodeMessageState,
  openCodeSnapshotKey,
  retainedOpenCodePart,
  type RetainedOpenCodePart,
} from "./openCodeMessageState.ts";
import {
  type OpenCodeCompatibleCliSpec,
  type OpenCodePoolEntryState,
  type OpenCodeRuntimeShape,
  type OpenCodeServerConnection,
  OPENCODE_CLI_SPEC,
  OpenCodeRuntimeError,
  openCodeQuestionId,
  openCodeRuntimeErrorDetail,
  runOpenCodeSdk,
} from "./opencodeRuntime.ts";
import type { NormalizedOpenCodeEvent, OpenCodeShellSettlement } from "./openCodeV2Messages.ts";
import { makeRuntimeTaskListItem, nonEmptyRuntimeTaskListPayload } from "./runtimeTaskList.ts";
import { nonNegativeInteger, positiveInteger } from "./tokenUsage.ts";

export { flattenOpenCodeCliModels, flattenOpenCodeModels, resolvePreferredOpenCodeModelProviders };

export function resolveOpenCodePermissionPolicyReply(input: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly activeTurn: boolean;
  readonly computerControlEnabled: boolean;
  readonly autoApproveQooqiTools?: boolean;
  readonly gatewaySessionActive?: boolean;
  readonly permission: unknown;
  readonly metadata: unknown;
}): "once" | "reject" | undefined {
  if (input.interactionMode === undefined || input.interactionMode === "plan") {
    return "reject";
  }
  if (
    shouldAllowQooqiComputerProviderTool({
      computerControlEnabled: input.computerControlEnabled,
      activeTurn: input.activeTurn,
      interactionMode: input.interactionMode,
      runtimeMode: input.runtimeMode,
      permission: { name: input.permission, metadata: input.metadata },
    })
  ) {
    return "once";
  }
  // Gateway tools are server-authorized by the session token, so an `autoApproveQooqiTools` session must not stall on a prompt for them.
  if (
    input.autoApproveQooqiTools === true &&
    input.gatewaySessionActive === true &&
    isQooqiGatewayToolCall({ name: input.permission, metadata: input.metadata })
  ) {
    return "once";
  }
  return input.runtimeMode === "full-access" ? "once" : undefined;
}

export type OpenCodeCompatibleProvider = Extract<ProviderKind, "opencode">;

export interface OpenCodeCompatibleAdapterConfig {
  readonly provider: OpenCodeCompatibleProvider;
  readonly displayName: string;
  readonly defaultBinaryPath: string;
  readonly providerOptionsKey: OpenCodeCompatibleProvider;
  readonly runtimeEventSource: "opencode.sdk.event";
  readonly turnIdPrefix: string;
  readonly cliModelSource: string;
  readonly fallbackModelSource: string;
  readonly defaultAgent: string;
  readonly planAgent: string;
  readonly cliSpec: OpenCodeCompatibleCliSpec;
}

export const OPENCODE_ADAPTER_CONFIG: OpenCodeCompatibleAdapterConfig = {
  provider: "opencode",
  displayName: "OpenCode",
  defaultBinaryPath: "opencode",
  providerOptionsKey: "opencode",
  runtimeEventSource: "opencode.sdk.event",
  turnIdPrefix: "opencode-turn",
  cliModelSource: "opencode-cli",
  fallbackModelSource: "opencode",
  defaultAgent: "build",
  planAgent: "plan",
  cliSpec: OPENCODE_CLI_SPEC,
};

export const OPENCODE_PROMPT_SUBMISSION_INLINE_WAIT_MS = 500;
export const OPENCODE_EVENT_RECONNECT_DELAYS_MS = [250, 1_000, 2_500, 5_000] as const;
export const OPENCODE_PERMISSION_REPLY_ACK_DELAYS_MS = [50, 150, 300, 500] as const;
export const OPENCODE_MAX_RELATED_SESSIONS = 256;
export const resolveOpenCodeStartInstanceId = resolveProviderSessionInstanceId;

export type OpenCodeSubscribedEvent = NormalizedOpenCodeEvent;

export interface OpenCodeHarnessPolicyDelivery {
  readonly sessionId: string;
  readonly policyVersion: string;
  readonly gatewayControlAvailable: boolean;
  readonly enableComputerControl?: boolean;
}

export interface OpenCodeResumeCursor {
  readonly openCodeSessionId: string;
  readonly cwd: string;
  readonly harnessPolicyDelivery?: OpenCodeHarnessPolicyDelivery;
}

export interface OpenCodeNativeAbortTarget {
  readonly client: OpencodeClient;
  readonly server: OpenCodeServerConnection;
  readonly openCodeSessionId: string;
}

export interface OpenCodeNativeAbortState {
  pending: ReadonlyArray<OpenCodeNativeAbortTarget>;
  readonly retryLock: Semaphore.Semaphore;
  readonly timeoutMs: number;
}

export const OPENCODE_NATIVE_ABORT_TIMEOUT_MS = 10_000;

export interface OpenCodeSessionContext extends OpenCodeMessageState<RetainedOpenCodePart> {
  harnessPolicyDelivered?: boolean;
  pendingHarnessPolicyTurnId: TurnId | undefined;
  readonly gatewayControlAvailable: boolean;
  readonly enableComputerControl?: boolean;
  readonly autoApproveQooqiTools?: boolean;
  gatewaySessionLease?: AgentGatewaySessionLease;
  session: ProviderSession;
  readonly lifecycleGeneration?: string;
  readonly client: OpencodeClient;
  readonly server: OpenCodeServerConnection;
  readonly ownsServerProcess: boolean;
  readonly directory: string;
  readonly discoveryEnvironmentKey: string;
  readonly openCodeSessionId: string;
  readonly pendingPermissions: Map<string, PermissionRequest>;
  readonly replyingPermissions: Map<string, "once" | "always" | "reject">;
  readonly settlingPermissions: Map<string, Deferred.Deferred<boolean>>;
  readonly policyResolvedPermissionIds: Set<string>;
  readonly locallyResolvedPermissionIds: Set<string>;
  readonly pendingQuestions: Map<string, QuestionRequest>;
  readonly pendingPermissionOwners: Map<string, OpenCodeSessionContext>;
  readonly pendingQuestionOwners: Map<string, OpenCodeSessionContext>;
  readonly relatedSessionIds: Set<string>;
  readonly backgroundTasks: Map<
    string,
    {
      readonly childSessionId: string | null;
      readonly toolUseId: string;
      readonly launchContext: OpenCodeSessionContext;
      readonly launchTurnId: TurnId | undefined;
      readonly childTurnId?: TurnId | undefined;
      shell?: "publishing" | "published";
      settled: boolean;
      settlementStatus?: "completed" | "failed" | "stopped";
    }
  >;
  readonly backgroundTaskIdBySessionId: Map<string, string>;
  readonly backgroundTaskIdAliases: Map<string, string>;
  readonly pendingShellExits: Map<string, OpenCodeShellSettlement>;
  readonly shellLookupPermits: Semaphore.Semaphore;
  readonly toolInputByCallId: Map<
    string,
    { readonly tool: string; readonly input: Record<string, unknown> }
  >;
  readonly subagentSessions: Map<string, OpenCodeSessionContext>;
  readonly subagentRefs?: {
    readonly providerThreadId: string;
    readonly providerParentThreadId: string;
  };
  readonly subagentRoot?: OpenCodeSessionContext;
  readonly modelContextLimitBySlug: Map<string, number>;
  lastKnownTokenUsage: ThreadTokenUsageSnapshot | undefined;
  lastEmittedTokenUsageKey: string | undefined;
  latestTurnCostUsd: number | undefined;
  activeTurnId: TurnId | undefined;
  activeTurnEventSerial: number;
  activeTurnProviderActivitySerial: number;
  activeTurnCompletionActivitySerial: number;
  activeTurnSawToolCallFinish: boolean;
  activeTurnSawFinalAssistant: boolean;
  activeTurnFinalAssistantMessageId: string | undefined;
  activeTurnToolCallIdleWatchdogStarted: boolean;
  activeInteractionMode: ProviderInteractionMode | undefined;
  appliedPermissionInteractionMode: "default" | "plan";
  activeAgent: string | undefined;
  activeVariant: string | undefined;
  readonly stopped: Ref.Ref<boolean>;
  readonly stopOutcome: Deferred.Deferred<void>;
  readonly nativeAbort: OpenCodeNativeAbortState;
  readonly eventsAbortController: AbortController;
  readonly eventsReady: Deferred.Deferred<void>;
  nativeTranscriptNeedsReconciliation: boolean;
  allowNativeContinuation: boolean;
  readonly sessionScope: Scope.Closeable;
}

export function serverPasswordForOpenCodeClient(
  server: OpenCodeServerConnection,
  configuredServerPassword: string | undefined,
): string | undefined {
  return server.external ? configuredServerPassword : server.serverPassword;
}

export function releaseOpenCodeGatewayLease(context: OpenCodeSessionContext): void {
  context.gatewaySessionLease?.release();
  delete context.gatewaySessionLease;
}

function normalizeDiscoveryEnvironment(
  environment: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (environment === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(environment)
      .map(([name, value]) => [name.trim(), value] as const)
      .filter(([name]) => name.length > 0)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) => [
        name,
        createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16),
      ]),
  );
}

export function openCodeDiscoveryEnvironmentKey(
  environment: Readonly<Record<string, string>> | undefined,
): string {
  return JSON.stringify(normalizeDiscoveryEnvironment(environment) ?? null);
}

export const installOpenCodeGatewayMcp = Effect.fn("installOpenCodeGatewayMcp")(function* (input: {
  readonly client: OpencodeClient;
  readonly directory: string;
  readonly displayName: string;
  readonly connection: AgentGatewaySessionLease["connection"];
}) {
  const result = yield* runOpenCodeSdk("mcp.add", (signal) =>
    input.client.mcp.add(
      {
        directory: input.directory,
        name: QOOQI_MCP_SERVER_NAME,
        config: buildOpenCodeMcpServer(input.connection),
      },
      { signal },
    ),
  ).pipe(Effect.timeout("10 seconds"));
  const status = result.data?.[QOOQI_MCP_SERVER_NAME];
  if (status?.status === "connected") {
    // Connectors are optional: one that fails to start must not block the session; they install together so slow vendors cost one timeout.
    yield* Effect.forEach(
      buildOpenCodeConnectorMcpServers(input.connection),
      (connector) =>
        runOpenCodeSdk("mcp.add", (signal) =>
          input.client.mcp.add(
            { directory: input.directory, name: connector.name, config: connector.config },
            { signal },
          ),
        ).pipe(
          Effect.timeout("10 seconds"),
          Effect.flatMap((added) => {
            const connectorStatus = added.data?.[connector.name]?.status;
            return connectorStatus === "connected"
              ? Effect.void
              : Effect.logWarning("OpenCode connector MCP install failed", {
                  connector: connector.name,
                  detail: `status: ${connectorStatus ?? "missing"}`,
                });
          }),
          Effect.catch((error) =>
            Effect.logWarning("OpenCode connector MCP install failed", {
              connector: connector.name,
              detail: error instanceof OpenCodeRuntimeError ? error.detail : "timed out",
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    return;
  }
  return yield* new OpenCodeRuntimeError({
    operation: "mcp.add",
    detail:
      status?.status === "failed"
        ? `${input.displayName} Qooqi MCP connection failed: ${status.error}`
        : `${input.displayName} Qooqi MCP connection did not become ready.`,
  });
});

export interface OpenCodeMessageSnapshot {
  readonly info: {
    readonly id: string;
    readonly role: "user" | "assistant";
    readonly time?: {
      readonly completed?: number;
    };
    readonly finish?: string;
  };
  readonly parts: ReadonlyArray<Part>;
}

export interface OpenCodeAdapterLiveOptions {
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
  readonly runtime?: OpenCodeRuntimeShape;
  readonly adapterConfig?: OpenCodeCompatibleAdapterConfig;
  readonly promptSubmissionInlineWaitMs?: number;
  readonly nativeAbortTimeoutMs?: number;
  readonly permissionReplyAckDelaysMs?: ReadonlyArray<number>;
  readonly runtimeEventBufferCapacity?: number;
  readonly prematureIdleCompletionGraceMs?: number;
  readonly beforeSessionInstall?: Effect.Effect<void>;
  readonly resolveServerPassword?: (
    provider: OpenCodeCompatibleProvider,
  ) => Effect.Effect<string | undefined, ProviderAdapterValidationError>;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function toRequestError(
  provider: OpenCodeCompatibleProvider,
  cause: OpenCodeRuntimeError,
): ProviderAdapterRequestError {
  return new ProviderAdapterRequestError({
    provider,
    method: cause.operation,
    detail: cause.detail,
    cause: cause.cause,
  });
}

export type OpenCodeProcessErrorOptions = {
  readonly reason?: "startup-failed" | undefined;
  readonly diagnosticCause?: Cause.Cause<unknown>;
};

export function toProcessError(
  provider: OpenCodeCompatibleProvider,
  threadId: ThreadId,
  primaryError: unknown,
  options?: OpenCodeProcessErrorOptions,
): ProviderAdapterProcessError {
  return new ProviderAdapterProcessError({
    provider,
    threadId,
    detail: openCodeRuntimeErrorDetail(primaryError),
    ...(options?.reason !== undefined ? { reason: options.reason } : {}),
    cause: options?.diagnosticCause ?? primaryError,
  });
}

export function isOpenCodeServerTeardownError(cause: unknown): cause is OpenCodeRuntimeError {
  return OpenCodeRuntimeError.is(cause) && cause.operation === "stopOpenCodeServerProcess";
}

function asRuntimeItemId(value: string) {
  return RuntimeItemId.makeUnsafe(value);
}

export function buildProviderEventBase(input: {
  readonly provider: OpenCodeCompatibleProvider;
  readonly runtimeEventSource: "opencode.sdk.event";
  readonly threadId: ThreadId;
  readonly turnId?: TurnId | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly raw?: unknown;
}): Pick<
  ProviderRuntimeEvent,
  "eventId" | "provider" | "threadId" | "createdAt" | "turnId" | "itemId" | "requestId" | "raw"
> {
  return {
    eventId: EventId.makeUnsafe(randomUUID()),
    provider: input.provider,
    threadId: input.threadId,
    createdAt: input.createdAt ?? nowIso(),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.itemId ? { itemId: asRuntimeItemId(input.itemId) } : {}),
    ...(input.requestId ? { requestId: RuntimeRequestId.makeUnsafe(input.requestId) } : {}),
    ...(input.raw !== undefined
      ? {
          raw: {
            source: input.runtimeEventSource,
            payload: input.raw,
          },
        }
      : {}),
  };
}

export type OpenCodeBuildEventBase = (
  input: Omit<Parameters<typeof buildProviderEventBase>[0], "provider" | "runtimeEventSource">,
) => Pick<
  ProviderRuntimeEvent,
  "eventId" | "provider" | "threadId" | "createdAt" | "turnId" | "itemId" | "requestId" | "raw"
>;

export type OpenCodeEmitFn = (
  context: OpenCodeSessionContext,
  event: ProviderRuntimeEvent,
) => Effect.Effect<void>;

export type OpenCodeWriteNativeEventFn = (
  threadId: ThreadId,
  event: {
    readonly observedAt: string;
    readonly event: Record<string, unknown>;
  },
) => Effect.Effect<void>;

export function toToolLifecycleItemType(toolName: string): ToolLifecycleItemType {
  const normalized = toolName.toLowerCase();
  if (normalized.includes("bash") || normalized.includes("command")) return "command_execution";
  if (
    normalized.includes("edit") ||
    normalized.includes("write") ||
    normalized.includes("patch") ||
    normalized.includes("multiedit")
  ) {
    return "file_change";
  }
  if (normalized.includes("web")) return "web_search";
  if (normalized.includes("mcp")) return "mcp_tool_call";
  if (normalized.includes("image")) return "image_view";
  if (
    normalized.includes("task") ||
    normalized.includes("agent") ||
    normalized.includes("subtask")
  ) {
    return "collab_agent_tool_call";
  }
  return "dynamic_tool_call";
}

export function mapPermissionToRequestType(
  permission: string,
): "command_execution_approval" | "file_read_approval" | "file_change_approval" | "tool_approval" {
  switch (permission) {
    case "bash":
      return "command_execution_approval";
    case "read":
      return "file_read_approval";
    case "edit":
      return "file_change_approval";
    default:
      // "unknown" has no request kind, so the card never renders and the turn hangs; classify other permissions as generic tool approvals.
      return "tool_approval";
  }
}

export function mapPermissionDecision(reply: "once" | "always" | "reject"): string {
  switch (reply) {
    case "once":
      return "accept";
    case "always":
      return "acceptForSession";
    case "reject":
    default:
      return "decline";
  }
}

export function rememberOpenCodeMessageSnapshot(
  context: OpenCodeSessionContext,
  snapshot: OpenCodeMessageSnapshot,
): void {
  context.messageRoleById.set(snapshot.info.id, snapshot.info.role);
  context.messageSnapshotKeyById.set(snapshot.info.id, openCodeSnapshotKey(snapshot.info));

  for (const part of snapshot.parts) {
    context.partById.set(part.id, retainedOpenCodePart(part));
    context.partSnapshotKeyById.set(part.id, openCodeSnapshotKey(part));

    const text = textFromPart(part);
    if (text !== undefined) {
      context.emittedTextByPartId.set(part.id, text);
    }
    if (
      part.type === "text" &&
      shouldProjectOpenCodeTextPart(part) &&
      part.time?.end !== undefined
    ) {
      context.completedAssistantPartIds.add(part.id);
    }
  }
}

export function openCodeMessageSnapshotFromEntry(entry: {
  readonly info: {
    readonly id: string;
    readonly role: string;
    readonly time?: {
      readonly created?: number;
      readonly completed?: number;
    };
    readonly finish?: string;
  };
  readonly parts: ReadonlyArray<Part>;
}): OpenCodeMessageSnapshot | undefined {
  if (entry.info.role !== "user" && entry.info.role !== "assistant") {
    return undefined;
  }
  return {
    info: {
      ...entry.info,
      role: entry.info.role,
    },
    parts: entry.parts,
  };
}

export function openCodeMessageSnapshotsFromResponse(
  entries: ReadonlyArray<{
    readonly info: {
      readonly id: string;
      readonly role: string;
      readonly time?: {
        readonly created?: number;
        readonly completed?: number;
      };
      readonly finish?: string;
    };
    readonly parts: ReadonlyArray<Part>;
  }>,
): ReadonlyArray<OpenCodeMessageSnapshot> {
  return entries.flatMap((entry) => {
    const snapshot = openCodeMessageSnapshotFromEntry(entry);
    return snapshot ? [snapshot] : [];
  });
}

export function isFinalAssistantMessageSnapshot(snapshot: OpenCodeMessageSnapshot): boolean {
  return (
    snapshot.info.role === "assistant" &&
    typeof snapshot.info.time?.completed === "number" &&
    snapshot.info.finish !== "tool-calls"
  );
}

export function ensureSessionContext(
  provider: OpenCodeCompatibleProvider,
  sessions: ReadonlyMap<ThreadId, OpenCodeSessionContext>,
  threadId: ThreadId,
): OpenCodeSessionContext {
  const session = sessions.get(threadId);
  if (!session) {
    throw new ProviderAdapterSessionNotFoundError({
      provider,
      threadId,
    });
  }
  if (Ref.getUnsafe(session.stopped)) {
    throw new ProviderAdapterSessionClosedError({
      provider,
      threadId,
    });
  }
  return session;
}

export function normalizeQuestionRequest(
  request: QuestionRequest,
): ReadonlyArray<UserInputQuestion> {
  return request.questions.map((question, index) => ({
    id: openCodeQuestionId(index, question),
    header: question.header,
    question: question.question,
    options: question.options.map((option) => ({
      label: option.label,
      description: option.description,
    })),
    ...(question.multiple ? { multiSelect: true } : {}),
  }));
}

export function normalizeOpenCodeTodoTasks(todos: ReadonlyArray<Todo>): {
  readonly tasks: ReadonlyArray<{
    readonly task: string;
    readonly status: "pending" | "inProgress" | "completed";
  }>;
} | null {
  const tasks = todos.flatMap((todo) => {
    const task = makeRuntimeTaskListItem(todo.content, todo.status);
    return task ? [task] : [];
  });

  return nonEmptyRuntimeTaskListPayload(tasks);
}

export function resolveTextStreamKind(
  part: RetainedOpenCodePart | undefined,
): "assistant_text" | "reasoning_text" {
  return part?.type === "reasoning" ? "reasoning_text" : "assistant_text";
}

export function shouldProjectOpenCodeTextPart(part: RetainedOpenCodePart): boolean {
  return part.type !== "text" || (!part.synthetic && !part.ignored);
}

export function textFromPart(part: RetainedOpenCodePart): string | undefined {
  switch (part.type) {
    case "text":
      return shouldProjectOpenCodeTextPart(part) ? part.text : undefined;
    case "reasoning":
      return part.text;
    default:
      return undefined;
  }
}

function commonPrefixLength(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) {
    index += 1;
  }
  return index;
}

function resolveLatestAssistantText(previousText: string | undefined, nextText: string): string {
  if (previousText && previousText.length > nextText.length && previousText.startsWith(nextText)) {
    return previousText;
  }
  return nextText;
}

export function mergeOpenCodeAssistantText(
  previousText: string | undefined,
  nextText: string,
): { readonly latestText: string; readonly deltaToEmit: string } {
  const latestText = resolveLatestAssistantText(previousText, nextText);
  return {
    latestText,
    deltaToEmit: latestText.slice(commonPrefixLength(previousText ?? "", latestText)),
  };
}

export function appendOpenCodeAssistantTextDelta(
  previousText: string,
  delta: string,
): { readonly nextText: string; readonly deltaToEmit: string } {
  return {
    nextText: previousText + delta,
    deltaToEmit: delta,
  };
}

export function bufferPendingTextDelta(
  context: OpenCodeSessionContext,
  partId: string,
  messageId: string,
  delta: string,
): void {
  if (delta.length === 0) {
    return;
  }
  const previous = context.pendingTextDeltasByPartId.get(partId);
  const knownPart = context.partById.get(partId);
  const baseText = previous?.baseText ?? (knownPart ? textFromPart(knownPart) : undefined);
  const { nextText } = appendOpenCodeAssistantTextDelta(previous?.text ?? "", delta);
  context.pendingTextDeltasByPartId.set(partId, {
    messageId,
    text: nextText,
    bufferedAfterKnownSnapshot:
      (previous?.bufferedAfterKnownSnapshot ?? false) || context.partById.has(partId),
    ...(baseText !== undefined ? { baseText } : {}),
  });
}

export function applyPendingTextDeltaToPart(context: OpenCodeSessionContext, part: Part): Part;
export function applyPendingTextDeltaToPart(
  context: OpenCodeSessionContext,
  part: RetainedOpenCodePart,
): RetainedOpenCodePart;
export function applyPendingTextDeltaToPart(
  context: OpenCodeSessionContext,
  part: RetainedOpenCodePart,
): RetainedOpenCodePart {
  if (part.type !== "text" && part.type !== "reasoning") {
    context.pendingTextDeltasByPartId.delete(part.id);
    return part;
  }

  const pendingDelta = context.pendingTextDeltasByPartId.get(part.id);
  if (!pendingDelta || pendingDelta.text.length === 0) {
    const previous = context.partById.get(part.id);
    if (!previous || previous === part || messageRoleForPart(context, part) !== undefined) {
      return part;
    }
    const text = resolveLatestAssistantText(textFromPart(previous), part.text);
    return text === part.text ? part : { ...part, text };
  }

  let nextText = part.text;
  if (pendingDelta.baseText !== undefined) {
    nextText = resolveLatestAssistantText(pendingDelta.baseText + pendingDelta.text, part.text);
  } else if (pendingDelta.bufferedAfterKnownSnapshot) {
    nextText += pendingDelta.text;
  } else if (pendingDelta.text.startsWith(part.text)) {
    nextText = pendingDelta.text;
  } else if (!part.text.startsWith(pendingDelta.text) && !part.text.endsWith(pendingDelta.text)) {
    nextText += pendingDelta.text;
  }
  context.pendingTextDeltasByPartId.delete(part.id);
  return nextText === part.text ? part : { ...part, text: nextText };
}

export function isoFromEpochMs(value: number | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return new Date(value).toISOString();
}

export function messageRoleForPart(
  context: OpenCodeSessionContext,
  part: Pick<Part, "messageID" | "type">,
): "assistant" | "user" | undefined {
  const known = context.messageRoleById.get(part.messageID);
  if (known) {
    return known;
  }
  return part.type === "tool" ? "assistant" : undefined;
}

export function detailFromToolPart(part: Extract<Part, { type: "tool" }>): string | undefined {
  switch (part.state.status) {
    case "completed":
      return part.state.output;
    case "error":
      return part.state.error;
    case "running":
      return part.state.title;
    default:
      return undefined;
  }
}

export function toolStateCreatedAt(part: Extract<Part, { type: "tool" }>): string | undefined {
  switch (part.state.status) {
    case "running":
      return isoFromEpochMs(part.state.time.start);
    case "completed":
    case "error":
      return isoFromEpochMs(part.state.time.end);
    default:
      return undefined;
  }
}

export function sessionErrorMessage(error: unknown): string {
  if (!error || typeof error !== "object") {
    return "OpenCode session failed.";
  }
  const data = "data" in error && error.data && typeof error.data === "object" ? error.data : null;
  const message =
    data && "message" in data
      ? data.message
      : "message" in error
        ? error.message
        : "error" in error
          ? error.error
          : null;
  return typeof message === "string" && message.trim().length > 0
    ? message
    : "OpenCode session failed.";
}

export function isOpenCodeContextOverflowError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  if ("name" in error && error.name === "ContextOverflowError") {
    return true;
  }
  const data = "data" in error && error.data && typeof error.data === "object" ? error.data : null;
  const message = data && "message" in data ? data.message : undefined;
  return (
    typeof message === "string" &&
    /context|token/i.test(message) &&
    /overflow|too large|maximum context|context length|size limit/i.test(message)
  );
}

export function updateProviderSession(
  context: OpenCodeSessionContext,
  patch: Partial<ProviderSession>,
  options?: {
    readonly clearActiveTurnId?: boolean;
    readonly clearLastError?: boolean;
  },
): ProviderSession {
  const nextSession = {
    ...context.session,
    ...patch,
    updatedAt: nowIso(),
  } as ProviderSession & Record<string, unknown>;
  const mutableSession = nextSession as Record<string, unknown>;
  if (options?.clearActiveTurnId) {
    delete mutableSession.activeTurnId;
  }
  if (options?.clearLastError) {
    delete mutableSession.lastError;
  }
  context.session = nextSession;
  return nextSession;
}

export const clearActiveTurnState = Effect.fn("clearOpenCodeActiveTurnState")(function* (
  context: OpenCodeSessionContext,
  options?: { readonly cancelGatewayTurn?: boolean },
) {
  if (options?.cancelGatewayTurn !== false) {
    yield* cancelAgentGatewayTurn(context.gatewaySessionLease, context.activeTurnId);
  }
  if (context.pendingHarnessPolicyTurnId === context.activeTurnId) {
    context.pendingHarnessPolicyTurnId = undefined;
  }
  if (context.activeTurnId) {
    forgetOpenCodePart(context, openCodeNextTextItemId(context.activeTurnId));
  }
  for (const [partId, part] of context.partById) {
    if (context.relatedSessionIds.has(part.sessionID)) {
      forgetOpenCodePart(context, partId);
      context.messageRoleById.delete(part.messageID);
      context.messageSnapshotKeyById.delete(part.messageID);
    }
  }
  context.activeTurnId = undefined;
  context.activeTurnEventSerial = 0;
  context.activeTurnProviderActivitySerial = 0;
  context.activeTurnCompletionActivitySerial = 0;
  context.activeTurnSawToolCallFinish = false;
  context.activeTurnSawFinalAssistant = false;
  context.activeTurnFinalAssistantMessageId = undefined;
  context.activeTurnToolCallIdleWatchdogStarted = false;
  context.toolInputByCallId.clear();
  context.activeInteractionMode = undefined;
  context.activeAgent = undefined;
  context.activeVariant = undefined;
  context.latestTurnCostUsd = undefined;
  context.relatedSessionIds.clear();
  // Deliberately not cleared: a permission.replied echo can arrive after teardown, and a dropped id would misclassify it as a real resolution.
});

export function markOpenCodeTurnProviderActivity(
  context: OpenCodeSessionContext,
  turnId: TurnId | undefined,
): void {
  if (!turnId || context.activeTurnId !== turnId) {
    return;
  }
  context.activeTurnProviderActivitySerial += 1;
}

export function markOpenCodeTurnCompletionActivity(
  context: OpenCodeSessionContext,
  turnId: TurnId | undefined,
): void {
  if (!turnId || context.activeTurnId !== turnId) {
    return;
  }
  context.activeTurnCompletionActivitySerial += 1;
}

export function openCodeNextTextItemId(turnId: TurnId): string {
  return `${turnId}-next-text`;
}

export function isoFromOpenCodeTimestamp(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? new Date(value).toISOString()
    : undefined;
}

export function openCodeToolContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const text = content
    .flatMap((item) =>
      item && typeof item === "object" && "type" in item && item.type === "text"
        ? [String((item as { text?: unknown }).text ?? "")]
        : [],
    )
    .join("\n")
    .trim();
  return text.length > 0 ? text : undefined;
}

export function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isOpenCodeTerminalStepFinish(value: unknown): boolean {
  const finish = trimNonEmptyString(value)?.toLowerCase().replace(/_/gu, "-");
  if (!finish) {
    return false;
  }
  return !["tool-call", "tool-calls", "function-call", "continue", "unknown"].includes(finish);
}

export function isOpenCodeToolCallFinish(value: unknown): boolean {
  const finish = trimNonEmptyString(value)?.toLowerCase().replace(/_/gu, "-");
  return finish === "tool-call" || finish === "tool-calls" || finish === "function-call";
}

export function isOpenCodeAssistantEntry<
  Entry extends { readonly info: { readonly role: string } },
>(
  entry: Entry,
): entry is Entry & { readonly info: Extract<Entry["info"], { readonly role: "assistant" }> } {
  return entry.info.role === "assistant";
}

export function isOpenCodeCompletedAssistantMessage(entry: OpenCodeMessageSnapshot): boolean {
  if (entry.info.role !== "assistant") {
    return false;
  }
  const finish = trimNonEmptyString(entry.info.finish);
  if (finish !== undefined && !isOpenCodeTerminalStepFinish(finish)) {
    return false;
  }
  const time = entry.info.time;
  if (
    time &&
    typeof time === "object" &&
    !Array.isArray(time) &&
    typeof (time as { completed?: unknown }).completed === "number"
  ) {
    return true;
  }
  return finish !== undefined;
}

export function trackActiveTurnAssistantFinish(
  context: OpenCodeSessionContext,
  turnId: TurnId | undefined,
  entry: OpenCodeMessageSnapshot,
): void {
  if (!turnId || context.activeTurnId !== turnId || entry.info.role !== "assistant") {
    return;
  }
  if (isOpenCodeToolCallFinish(entry.info.finish)) {
    context.activeTurnSawToolCallFinish = true;
  }
  if (isOpenCodeCompletedAssistantMessage(entry)) {
    context.activeTurnSawFinalAssistant = true;
    context.activeTurnFinalAssistantMessageId = entry.info.id;
    markOpenCodeTurnCompletionActivity(context, turnId);
  }
}

export function areOpenCodeAssistantTextPartsSettled(
  parts: ReadonlyArray<RetainedOpenCodePart>,
): boolean {
  let sawTextPart = false;
  for (const part of parts) {
    if (part.type !== "text") {
      continue;
    }
    sawTextPart = true;
    if (!isCompletedOpenCodeAssistantTextPart(part)) {
      return false;
    }
  }
  return sawTextPart;
}

export function isOpenCodeAssistantMessageTextSettled(
  context: OpenCodeSessionContext,
  messageId: string,
): boolean {
  const messageParts = context.partById.partsForMessage(messageId);
  return (
    areOpenCodeAssistantTextPartsSettled(messageParts) &&
    messageParts.every(
      (part) => part.type !== "text" || context.completedAssistantPartIds.has(part.id),
    )
  );
}

function isCompletedOpenCodeAssistantTextPart(part: RetainedOpenCodePart): boolean {
  return part.type === "text" && part.time?.end !== undefined;
}

export function extractResumeSessionId(resumeCursor: unknown): string | undefined {
  if (typeof resumeCursor === "string" && resumeCursor.trim().length > 0) {
    return resumeCursor.trim();
  }
  if (
    resumeCursor &&
    typeof resumeCursor === "object" &&
    "openCodeSessionId" in resumeCursor &&
    typeof resumeCursor.openCodeSessionId === "string" &&
    resumeCursor.openCodeSessionId.trim().length > 0
  ) {
    return resumeCursor.openCodeSessionId.trim();
  }
  return undefined;
}

export function extractResumeCwd(resumeCursor: unknown): string | undefined {
  if (
    resumeCursor &&
    typeof resumeCursor === "object" &&
    "cwd" in resumeCursor &&
    typeof resumeCursor.cwd === "string" &&
    resumeCursor.cwd.trim().length > 0
  ) {
    return resumeCursor.cwd.trim();
  }
  return undefined;
}

export function extractHarnessPolicyDelivery(
  resumeCursor: unknown,
): OpenCodeHarnessPolicyDelivery | undefined {
  if (
    resumeCursor &&
    typeof resumeCursor === "object" &&
    "harnessPolicyDelivery" in resumeCursor &&
    resumeCursor.harnessPolicyDelivery &&
    typeof resumeCursor.harnessPolicyDelivery === "object"
  ) {
    const delivery = resumeCursor.harnessPolicyDelivery;
    if (
      "sessionId" in delivery &&
      typeof delivery.sessionId === "string" &&
      delivery.sessionId.trim().length > 0 &&
      "policyVersion" in delivery &&
      typeof delivery.policyVersion === "string" &&
      delivery.policyVersion.trim().length > 0 &&
      "gatewayControlAvailable" in delivery &&
      typeof delivery.gatewayControlAvailable === "boolean"
    ) {
      return {
        sessionId: delivery.sessionId.trim(),
        policyVersion: delivery.policyVersion.trim(),
        gatewayControlAvailable: delivery.gatewayControlAvailable,
        enableComputerControl:
          "enableComputerControl" in delivery && delivery.enableComputerControl === true,
      };
    }
  }
  return undefined;
}

export function isMatchingHarnessPolicyDelivery(
  delivery: OpenCodeHarnessPolicyDelivery | undefined,
  input: {
    readonly sessionId: string;
    readonly gatewayControlAvailable: boolean;
    readonly enableComputerControl?: boolean;
  },
): boolean {
  return (
    delivery?.sessionId === input.sessionId &&
    delivery.policyVersion === QOOQI_HARNESS_POLICY_VERSION &&
    delivery.gatewayControlAvailable === input.gatewayControlAvailable &&
    (delivery.enableComputerControl === true) === (input.enableComputerControl === true)
  );
}

export function buildOpenCodeResumeCursor(input: {
  readonly openCodeSessionId: string;
  readonly cwd: string;
  readonly harnessPolicyDelivered?: boolean;
  readonly gatewayControlAvailable: boolean;
  readonly enableComputerControl?: boolean;
}): OpenCodeResumeCursor {
  return {
    openCodeSessionId: input.openCodeSessionId,
    cwd: input.cwd,
    ...(input.harnessPolicyDelivered
      ? {
          harnessPolicyDelivery: {
            sessionId: input.openCodeSessionId,
            policyVersion: QOOQI_HARNESS_POLICY_VERSION,
            gatewayControlAvailable: input.gatewayControlAvailable,
            enableComputerControl: input.enableComputerControl === true,
          },
        }
      : {}),
  };
}

export function markOpenCodeHarnessPolicyDelivered(
  context: OpenCodeSessionContext,
  turnId: TurnId,
): void {
  if (context.pendingHarnessPolicyTurnId !== turnId) {
    return;
  }
  context.pendingHarnessPolicyTurnId = undefined;
  context.harnessPolicyDelivered = true;
  updateProviderSession(context, {
    resumeCursor: buildOpenCodeResumeCursor({
      openCodeSessionId: context.openCodeSessionId,
      cwd: context.directory,
      harnessPolicyDelivered: true,
      gatewayControlAvailable: context.gatewayControlAvailable,
      enableComputerControl: context.enableComputerControl === true,
    }),
  });
}

function openCodeRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function rememberRelatedOpenCodeSession(
  context: OpenCodeSessionContext,
  part: Extract<Part, { type: "tool" }>,
): void {
  const state = openCodeRecord(part.state);
  const metadata = openCodeRecord(state?.metadata) ?? openCodeRecord(part.metadata);
  const childSessionId =
    trimNonEmptyString(metadata?.sessionId) ?? trimNonEmptyString(metadata?.sessionID);
  if (!childSessionId || childSessionId === context.openCodeSessionId) {
    return;
  }
  context.relatedSessionIds.add(childSessionId);
}

const OPENCODE_BACKGROUND_TASK_ALIAS_LIMIT = 64;

export function rememberOpenCodeBackgroundTaskAlias(
  context: OpenCodeSessionContext,
  aliasTaskId: string,
  owningTaskId: string,
): void {
  if (
    !context.backgroundTaskIdAliases.has(aliasTaskId) &&
    context.backgroundTaskIdAliases.size >= OPENCODE_BACKGROUND_TASK_ALIAS_LIMIT
  ) {
    const oldest = context.backgroundTaskIdAliases.keys().next().value;
    if (oldest !== undefined) {
      context.backgroundTaskIdAliases.delete(oldest);
    }
  }
  context.backgroundTaskIdAliases.set(aliasTaskId, owningTaskId);
}

const OPENCODE_PENDING_SHELL_EXIT_LIMIT = 64;
export const OPENCODE_SHELL_LOOKUP_CONCURRENCY = 4;

export function rememberOpenCodePendingShellExit(
  context: OpenCodeSessionContext,
  shellId: string,
  settlement: OpenCodeShellSettlement,
): void {
  if (context.pendingShellExits.has(shellId)) return;
  if (context.pendingShellExits.size >= OPENCODE_PENDING_SHELL_EXIT_LIMIT) {
    const oldest = context.pendingShellExits.keys().next().value;
    if (oldest !== undefined) {
      context.pendingShellExits.delete(oldest);
    }
  }
  context.pendingShellExits.set(shellId, settlement);
}

const OPENCODE_TOOL_INPUT_CACHE_LIMIT = 32;

export function rememberOpenCodeToolInput(
  context: OpenCodeSessionContext,
  callId: string,
  tool: string,
  input: unknown,
): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return;
  }
  if (
    !context.toolInputByCallId.has(callId) &&
    context.toolInputByCallId.size >= OPENCODE_TOOL_INPUT_CACHE_LIMIT
  ) {
    const oldest = context.toolInputByCallId.keys().next().value;
    if (oldest !== undefined) {
      context.toolInputByCallId.delete(oldest);
    }
  }
  context.toolInputByCallId.set(callId, { tool, input: input as Record<string, unknown> });
}

export interface OpenCodeSubagentSpawn {
  readonly childSessionId: string;
  readonly description: string | undefined;
  readonly subagentType: string | undefined;
  readonly prompt: string | undefined;
  readonly background: boolean;
}

export function openCodeSubagentSpawnFromPart(
  part: Extract<Part, { type: "tool" }>,
): OpenCodeSubagentSpawn | null {
  if (toToolLifecycleItemType(part.tool) !== "collab_agent_tool_call") {
    return null;
  }
  const state = openCodeRecord(part.state);
  const metadata = openCodeRecord(state?.metadata) ?? openCodeRecord(part.metadata);
  const childSessionId =
    trimNonEmptyString(metadata?.sessionId) ?? trimNonEmptyString(metadata?.sessionID);
  if (!childSessionId) {
    return null;
  }
  const input = openCodeRecord(state?.input);
  return {
    childSessionId,
    description: trimNonEmptyString(state?.title) ?? trimNonEmptyString(input?.description),
    subagentType: trimNonEmptyString(input?.subagent_type) ?? trimNonEmptyString(input?.agent),
    prompt: trimNonEmptyString(input?.prompt) ?? trimNonEmptyString(input?.message),
    background: metadata?.background === true,
  };
}

export function subscribedEventSessionId(event: OpenCodeSubscribedEvent): string | undefined {
  if (!("properties" in event)) {
    return undefined;
  }

  const properties = event.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    return undefined;
  }

  const sessionId = (properties as { readonly sessionID?: unknown }).sessionID;
  return typeof sessionId === "string" ? sessionId : undefined;
}

function shouldHandleRelatedOpenCodeSessionEvent(event: OpenCodeSubscribedEvent): boolean {
  if (event.type.startsWith("session.next.tool.") || event.type.startsWith("session.next.shell.")) {
    return true;
  }
  if (event.type === "message.part.updated") {
    return event.properties.part.type === "tool";
  }
  return (
    event.type === "permission.asked" ||
    event.type === "permission.replied" ||
    event.type === "question.asked" ||
    event.type === "question.replied" ||
    event.type === "question.rejected" ||
    event.type === "message.removed" ||
    event.type === "message.part.removed" ||
    event.type === "session.error"
  );
}

function isOpenCodeBackgroundSessionLifecycleEvent(event: OpenCodeSubscribedEvent): boolean {
  return (
    event.type === "session.status" ||
    event.type === "qooqi.opencode.execution" ||
    event.type === "qooqi.opencode.execution.started" ||
    event.type === "session.idle" ||
    event.type === "session.error"
  );
}

export type OpenCodeSubagentTurnSignal = "none" | "execution" | "prompt";

// A busy status or execution-started event can be a late continuation of stopped work, so only an explicit new prompt clears the stop fence.
export function subagentTurnSignal(event: OpenCodeSubscribedEvent): OpenCodeSubagentTurnSignal {
  if (event.type === "session.next.prompted" || event.type === "qooqi.opencode.prompt.enqueued") {
    return "prompt";
  }
  if (event.type === "session.status") {
    return event.properties.status.type === "busy" || event.properties.status.type === "retry"
      ? "execution"
      : "none";
  }
  return event.type === "qooqi.opencode.execution.started" ||
    event.type === "session.next.step.started"
    ? "execution"
    : "none";
}

export function shouldHandleSubscribedEvent(
  context: OpenCodeSessionContext,
  event: OpenCodeSubscribedEvent,
): boolean {
  const sessionId = subscribedEventSessionId(event);
  if (sessionId !== undefined) {
    return (
      sessionId === context.openCodeSessionId ||
      context.subagentSessions.has(sessionId) ||
      (context.relatedSessionIds.has(sessionId) &&
        shouldHandleRelatedOpenCodeSessionEvent(event)) ||
      (context.backgroundTaskIdBySessionId.has(sessionId) &&
        isOpenCodeBackgroundSessionLifecycleEvent(event))
    );
  }

  return (
    context.activeTurnId !== undefined &&
    (event.type === "session.error" || event.type === "session.idle")
  );
}

export function isOpenCodeTurnProviderActivityEvent(
  context: OpenCodeSessionContext,
  event: OpenCodeSubscribedEvent,
): boolean {
  switch (event.type) {
    case "message.updated":
      return event.properties.info.role === "assistant";
    case "message.part.delta": {
      const part = context.partById.get(event.properties.partID);
      return part ? messageRoleForPart(context, part) === "assistant" : false;
    }
    case "message.part.updated":
      return messageRoleForPart(context, event.properties.part) === "assistant";
    case "session.status":
      return event.properties.status.type === "busy" || event.properties.status.type === "retry";
    case "permission.asked":
    case "question.asked":
    case "todo.updated":
    case "session.compacted":
    case "session.error":
    case "session.idle":
      return true;
    default:
      return event.type.startsWith("session.next.");
  }
}

export type OpenCodeAssistantTokens = AssistantMessage["tokens"];

export interface NormalizedOpenCodeTokens {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

function readOpenCodeTokens(tokens: unknown): NormalizedOpenCodeTokens | undefined {
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) {
    return undefined;
  }
  const tokenRecord = tokens as Partial<OpenCodeAssistantTokens>;
  const inputTokens = nonNegativeInteger(tokenRecord.input);
  const outputTokens = nonNegativeInteger(tokenRecord.output);
  const reasoningOutputTokens = nonNegativeInteger(tokenRecord.reasoning);
  const cacheReadTokens = nonNegativeInteger(tokenRecord.cache?.read);
  const cacheWriteTokens = nonNegativeInteger(tokenRecord.cache?.write);
  if (
    inputTokens === undefined ||
    outputTokens === undefined ||
    reasoningOutputTokens === undefined ||
    cacheReadTokens === undefined ||
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }

  return {
    inputTokens,
    outputTokens,
    reasoningOutputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  };
}

export function normalizeOpenCodeTokenUsage(
  tokens: unknown,
  maxTokens?: number | undefined,
): ThreadTokenUsageSnapshot | undefined {
  const normalizedTokens = readOpenCodeTokens(tokens);
  if (!normalizedTokens) {
    return undefined;
  }

  const { inputTokens, outputTokens, reasoningOutputTokens, cacheReadTokens, cacheWriteTokens } =
    normalizedTokens;
  const cachedInputTokens = cacheReadTokens + cacheWriteTokens;
  const totalProcessedTokens =
    inputTokens + cachedInputTokens + outputTokens + reasoningOutputTokens;
  if (totalProcessedTokens <= 0) {
    return undefined;
  }

  const normalizedMaxTokens = positiveInteger(maxTokens);
  const usedTokens =
    normalizedMaxTokens !== undefined
      ? Math.min(totalProcessedTokens, normalizedMaxTokens)
      : totalProcessedTokens;

  return {
    usedTokens,
    totalProcessedTokens,
    ...(normalizedMaxTokens !== undefined ? { maxTokens: normalizedMaxTokens } : {}),
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    lastUsedTokens: usedTokens,
    lastInputTokens: inputTokens,
    lastCachedInputTokens: cachedInputTokens,
    lastOutputTokens: outputTokens,
    lastReasoningOutputTokens: reasoningOutputTokens,
  };
}

export function buildOpenCodeTokenUsageKey(input: {
  readonly messageId: string;
  readonly tokens: OpenCodeAssistantTokens;
  readonly maxTokens?: number | undefined;
}): string | undefined {
  const normalizedTokens = readOpenCodeTokens(input.tokens);
  if (!normalizedTokens) {
    return undefined;
  }

  const { inputTokens, outputTokens, reasoningOutputTokens, cacheReadTokens, cacheWriteTokens } =
    normalizedTokens;
  return [
    input.messageId,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningOutputTokens,
    positiveInteger(input.maxTokens) ?? "",
  ].join(":");
}

export function replaceModelContextLimits(
  context: OpenCodeSessionContext,
  limits: ReadonlyMap<string, number>,
): void {
  context.modelContextLimitBySlug.clear();
  for (const [slug, limit] of limits) {
    context.modelContextLimitBySlug.set(slug, limit);
  }
}

export function buildOpenCodeThreadSnapshot(input: {
  readonly threadId: ThreadId;
  readonly messages: ReadonlyArray<OpenCodeMessageSnapshot>;
  readonly cwd?: string | null;
}) {
  return {
    threadId: input.threadId,
    turns: input.messages.map((entry) => ({
      id: TurnId.makeUnsafe(entry.info.id),
      items: [entry],
    })),
    cwd: input.cwd ?? null,
  };
}

const releaseOpenCodeSessionResources = Effect.fn("releaseOpenCodeSessionResources")(function* (
  context: OpenCodeSessionContext,
  beforeRelease?: Effect.Effect<void>,
) {
  context.eventsAbortController.abort();
  yield* Effect.gen(function* () {
    if (beforeRelease !== undefined) {
      yield* beforeRelease;
    }
    yield* clearActiveTurnState(context);
    context.backgroundTasks.clear();
    context.backgroundTaskIdBySessionId.clear();
    context.backgroundTaskIdAliases.clear();
    context.pendingShellExits.clear();
    context.subagentSessions.clear();
  }).pipe(
    Effect.ensuring(
      Scope.close(context.sessionScope, Exit.void).pipe(
        Effect.ensuring(Effect.sync(() => releaseOpenCodeGatewayLease(context))),
      ),
    ),
  );
});

export const retireOpenCodeContext = (
  context: OpenCodeSessionContext,
  whileRetiring: Effect.Effect<void>,
  beforeRelease?: Effect.Effect<void>,
  options?: {
    readonly waitForCurrentRelease?: boolean;
  },
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      if (yield* Ref.getAndSet(context.stopped, true)) {
        if (options?.waitForCurrentRelease !== false) {
          yield* restore(Deferred.await(context.stopOutcome));
        }
        return false;
      }
      yield* restore(whileRetiring).pipe(
        Effect.onExit(() =>
          releaseOpenCodeSessionResources(context, beforeRelease).pipe(
            Effect.onExit((releaseExit) =>
              Deferred.done(context.stopOutcome, releaseExit).pipe(Effect.asVoid),
            ),
          ),
        ),
      );
      return true;
    }),
  );

export const failOnAnyOpenCodeExitFailure = <E>(
  exits: ReadonlyArray<Exit.Exit<unknown, E>>,
): Effect.Effect<void, E> => {
  const failures = exits.flatMap((exit) => (Exit.isFailure(exit) ? exit.cause.reasons : []));
  return failures.length > 0 ? Effect.failCause(Cause.fromReasons(failures)) : Effect.void;
};

// One external server spelled differently (loopback alias, default port, trailing slash) must still count as reachable.
function openCodeServerAddressKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const url = new URL(trimmed);
    const host = isLoopbackHost(url.hostname) ? "loopback" : url.hostname;
    const defaultPort = url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "";
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${host}:${url.port || defaultPort}${path}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function redactOpenCodeServerAddress(detail: string, serverUrl: string): string {
  let redacted = detail;
  try {
    const url = new URL(serverUrl.trim());
    for (const spelling of [url.href, url.origin, url.host, url.hostname]) {
      if (spelling) redacted = redacted.split(spelling).join("<server>");
    }
  } catch {
    redacted = redacted.split(serverUrl.trim()).join("<server>");
  }
  return redacted;
}

export const openCodeNativeAbortDeadline = (state: OpenCodeNativeAbortState) =>
  Clock.currentTimeMillis.pipe(Effect.map((now) => now + state.timeoutMs));

// A provider that accepts the request and never answers must not hang Stop, restart or shutdown; a timed-out abort is unconfirmed.
export const abortOpenCodeNativeSession = (target: OpenCodeNativeAbortTarget, deadlineMs: number) =>
  Effect.gen(function* () {
    const remainingMs = Math.max(0, deadlineMs - (yield* Clock.currentTimeMillis));
    const result = yield* runOpenCodeSdk("session.abort", (signal) =>
      target.client.session.abort({ sessionID: target.openCodeSessionId }, { signal }),
    ).pipe(
      Effect.mapError(
        (error) =>
          new OpenCodeRuntimeError({
            operation: "session.abort",
            detail: redactOpenCodeServerAddress(error.detail, target.server.url),
          }),
      ),
      Effect.timeoutOrElse({
        duration: remainingMs,
        onTimeout: () =>
          Effect.fail(
            new OpenCodeRuntimeError({
              operation: "session.abort",
              detail: "The provider did not answer the abort before the stop deadline.",
            }),
          ),
      }),
    );
    if (result.data === true) return;
    const cause = {
      data: result.data === false ? false : null,
      response: { status: result.response?.status },
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
    return yield* new OpenCodeRuntimeError({
      operation: "session.abort",
      detail: redactOpenCodeServerAddress(openCodeRuntimeErrorDetail(cause), target.server.url),
      cause,
    });
  });

export function isOpenCodeNativeAbortError(cause: unknown): cause is OpenCodeRuntimeError {
  return OpenCodeRuntimeError.is(cause) && cause.operation === "session.abort";
}

const openCodeNativeAbortServerState = (target: OpenCodeNativeAbortTarget) =>
  target.server.poolEntryState ?? Effect.succeed<OpenCodePoolEntryState>("serving");

const isOpenCodeNativeWorkEndedBy = (state: OpenCodePoolEntryState) =>
  state === "stopped" || state === "root-stopped";

export const isOpenCodeNativeAbortTargetUnreachableFrom = (
  target: OpenCodeNativeAbortTarget,
  nextExternalServerUrl: string | undefined,
) =>
  target.server.external
    ? Effect.succeed(
        nextExternalServerUrl === undefined ||
          openCodeServerAddressKey(target.server.url) !==
            openCodeServerAddressKey(nextExternalServerUrl),
      )
    : openCodeNativeAbortServerState(target).pipe(Effect.map((state) => state !== "serving"));

const forgetOpenCodeNativeAbortTarget = (
  state: OpenCodeNativeAbortState,
  target: OpenCodeNativeAbortTarget,
) =>
  Effect.sync(() => {
    state.pending = state.pending.filter((pending) => pending !== target);
  });

// A shared or external process can keep running native work after its client closes; only the provider ack or root-exit proof retires it.
const requireOpenCodeNativeAbortAcknowledgement = (
  state: OpenCodeNativeAbortState,
  targets: ReadonlyArray<OpenCodeNativeAbortTarget>,
  deadlineMs: number,
) =>
  Effect.forEach(
    targets,
    (target) =>
      Effect.gen(function* () {
        if (isOpenCodeNativeWorkEndedBy(yield* openCodeNativeAbortServerState(target))) {
          return yield* forgetOpenCodeNativeAbortTarget(state, target);
        }
        yield* abortOpenCodeNativeSession(target, deadlineMs);
        return yield* forgetOpenCodeNativeAbortTarget(state, target);
      }).pipe(Effect.orDie, Effect.exit),
    { concurrency: "unbounded" },
  ).pipe(Effect.flatMap(failOnAnyOpenCodeExitFailure));

export const retryPendingOpenCodeNativeAborts = (
  state: OpenCodeNativeAbortState,
  deadlineMs: number,
) =>
  state.retryLock.withPermits(1)(
    Effect.suspend(() => {
      const pending = state.pending;
      if (pending.length === 0) return Effect.succeed(false);
      return requireOpenCodeNativeAbortAcknowledgement(state, pending, deadlineMs).pipe(
        Effect.as(true),
      );
    }),
  );

export const stopOpenCodeContext = Effect.fn("stopOpenCodeContext")(function* (
  context: OpenCodeSessionContext,
  beforeRelease?: Effect.Effect<void>,
  deadline?: number,
) {
  const deadlineMs = deadline ?? (yield* openCodeNativeAbortDeadline(context.nativeAbort));
  const children: ReadonlyArray<OpenCodeNativeAbortTarget> = [...context.subagentSessions.values()];
  if (context.ownsServerProcess) {
    const abort = (target: OpenCodeNativeAbortTarget) =>
      abortOpenCodeNativeSession(target, deadlineMs).pipe(Effect.ignore({ log: true }));
    yield* retireOpenCodeContext(
      context,
      Effect.gen(function* () {
        yield* Effect.forEach(children, abort, { concurrency: "unbounded", discard: true });
        yield* abort(context);
      }),
      beforeRelease,
    );
    return false;
  }

  const state = context.nativeAbort;
  let retiredByThisCall = false;
  const retired = yield* Effect.exit(
    retireOpenCodeContext(
      context,
      Effect.suspend(() => {
        retiredByThisCall = true;
        const targets = [...children, context];
        state.pending = targets;
        // Every abort is sent at once inside the one deadline so a hung child abort cannot leave the root abort no time.
        return requireOpenCodeNativeAbortAcknowledgement(state, targets, deadlineMs);
      }),
      beforeRelease,
    ),
  );
  if (Exit.isFailure(retired) && Cause.hasInterrupts(retired.cause)) {
    return yield* Effect.failCause(retired.cause);
  }
  const retried = retiredByThisCall
    ? Exit.succeed(false)
    : yield* Effect.exit(retryPendingOpenCodeNativeAborts(state, deadlineMs));
  yield* failOnAnyOpenCodeExitFailure([retired, retried]);
  return Exit.isSuccess(retried) && retried.value;
});

export function collectKnownOpenCodeMessageIds(context: OpenCodeSessionContext): Set<string> {
  return new Set(context.messageRoleById.keys());
}
