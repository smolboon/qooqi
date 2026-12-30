import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  RuntimeTaskId,
  type ProviderRuntimeTurnStatus,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { stripClaudeContextWindowSuffix } from "@qooqi/shared/model";
import { nonEmptyTrimmed } from "@qooqi/shared/text";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Queue,
  type Scope,
  Stream,
} from "effect";

import { redactComposerPredictionSecrets } from "../composerPrediction/composerPrediction.ts";
import {
  invalidateHotSessionPrediction,
  recordHotSessionPrediction,
} from "../composerPrediction/hotSessionPredictions.ts";
import {
  CLAUDE_AUTH_REFRESH_CONTINUATION_PROMPT,
  CLAUDE_AUTH_REFRESH_TIMEOUT_MS,
} from "./claudeAuthRefreshRetry.ts";
import { claudeCacheForModel, claudeCacheFromRequest } from "./claudeCacheObservation.ts";
import {
  CLAUDE_EDGE_BLOCK_CONTINUATION_PROMPT,
  CLAUDE_EDGE_BLOCKED_ERROR_CODE,
  claudeEdgeBlockedMessage,
  claudeEdgeBlockRetryWarning,
  isClaudeEdgeBlockedError,
} from "./claudeEdgeBlock.ts";
import {
  CLAUDE_LOGIN_EXPIRED_ERROR_CODE,
  CLAUDE_LOGIN_EXPIRED_MESSAGE,
} from "./claudeAuthRefreshRetry.ts";
import {
  applyClaudeTaskToolResult,
  normalizeClaudeTodoTasks,
  normalizeQooqiPlanTasks,
} from "./claudeTaskTracker.ts";
import {
  normalizeClaudeTokenUsage,
  resolveClaudeApiModelIdContextWindowMaxTokens,
} from "./claudeTokenUsage.ts";
import { readClaudeWorkflowOutputText } from "./claudeWorkflowRuntime.ts";
import {
  extractClaudeWorkflowAgentPhases,
  extractClaudeWorkflowAgentPlans,
  parseClaudeWorkflowLaunch,
  parseClaudeWorkflowLaunchFromText,
  parseClaudeWorkflowProgressAgents,
  parseClaudeWorkflowScriptMeta,
} from "./claudeWorkflowScript.ts";
import type { ProviderAdapterProcessError } from "./Errors.ts";
import { extractProposedPlanMarkdown } from "./planMode.ts";
import { positiveFiniteNumber } from "./tokenUsage.ts";
import { claudeUsageLimitWindows } from "./usageLimit.ts";
import {
  type ClaudeAdapterEventSupport,
  ensureAssistantTextBlock,
  ensureSubagentRun,
  resolveBackgroundTaskOwner,
  resolveTaskEventOwner,
  stopWorkflowRuntimePoller,
  updateResumeCursor,
  warnUnhandledSdkKind,
} from "./claudeAdapterEventSupport.ts";
import {
  CLAUDE_BENIGN_TERMINATION_MESSAGE,
  CLAUDE_DATA_WARNINGS,
  CLAUDE_QOOQI_UPDATE_PLAN_TOOL_NAME,
  PROVIDER,
  asCanonicalTurnId,
  asRuntimeItemId,
  buildUserMessage,
  canRetryExpiredLogin,
  claudeApiErrorStatus,
  claudeAssistantErrorMessage,
  claudeAssistantErrorRequiresProcessRestart,
  claudeEffectiveContextBudget,
  claudeFastModeSignature,
  claudeHeartbeatOwnToolUseId,
  claudeResultLegUsage,
  extractContentBlockText,
  extractExitPlanModePlan,
  extractTextContent,
  findInFlightTool,
  handleCommandLifecycleMessage,
  hasPendingSteer,
  hasPendingUserInterrupt,
  interruptionMessageFromClaudeCause,
  invalidateClaudeCache,
  isClaudeBenignTerminationCause,
  isClaudeInterruptedCause,
  isClaudeMissingResumeConversationCause,
  isClaudeSafetyRefusalMessage,
  isClientSurfacedClaudeTool,
  isQuietClaudeSystemSubtype,
  isStartupLoginExpired,
  makeEventStamp,
  messageFromClaudeStreamCause,
  nativeProviderRefs,
  normalizeClaudeUserVisibleErrorMessage,
  nowIso,
  parentToolUseId,
  pruneSubagentOwnershipHistory,
  readClaudeModelRefusalFallback,
  readClaudeVcsStateChange,
  recognizedSubagentParentToolUseId,
  resolveSubagentToolUseId,
  resultErrorsText,
  runtimeSessionStateFromClaudeTaskStatus,
  sdkNativeMethod,
  subagentLauncherContext,
  subagentRootContext,
  subagentRunForTask,
  subagentUserMessageText,
  summarizeToolRequest,
  taskTurnIdField,
  toError,
  toMessage,
  toolLifecycleEventData,
  toolProgressToolUseId,
  toolResultBlocksFromUserMessage,
  toolResultStreamKind,
  tryParseCompleteJsonRecord,
  turnStatusFromResult,
  withoutProcessedTokenTotal,
} from "./claudeAdapterHelpers.ts";
import type {
  ClaudeAdapterLiveOptions,
  ClaudeSessionContext,
  ClaudeSubagentRun,
  ClaudeTurnState,
  LogClaudeNativeSdkMessageFn,
  StopSessionInternalFn,
  ToolInFlight,
} from "./claudeAdapterTypes.ts";

export interface ClaudeAdapterEventHandlingDeps {
  readonly adapterScope: Scope.Scope;
  readonly fileSystem: FileSystem.FileSystem;
  readonly edgeBlockRetryDelaysMs: ReadonlyArray<number>;
  readonly refreshClaudeCredential: NonNullable<
    ClaudeAdapterLiveOptions["refreshClaudeCredential"]
  >;
  readonly logNativeSdkMessage: LogClaudeNativeSdkMessageFn;
  readonly eventSupport: ClaudeAdapterEventSupport;
}

export function createClaudeAdapterEventHandling(deps: ClaudeAdapterEventHandlingDeps) {
  const {
    offerRuntimeEvent,
    completeAssistantTextBlock,
    backfillAssistantTextBlocksFromSnapshot,
    ensureThreadId,
    emitRuntimeError,
    emitRuntimeWarning,
    emitCompactionProgress,
    maybeEmitContextUsageWarning,
    emitProposedPlanCompleted,
    emitTodoTasksUpdated,
    emitTrackedTasksUpdated,
    settlePendingHumanInteractionsForAgent,
    settleSubagentRun,
    completeTurn,
    openInFlightTool,
    emitReasoning,
    handleSubagentLaunchResult,
    emitMonitorEvents,
    ensureSyntheticTurn,
    emitSubagentBrief,
    emitSubagentFinalState,
    releaseForegroundWorkForSteer,
    emitTaskUsageSnapshot,
    resolveWorkflowScriptText,
    startWorkflowRuntimePoller,
  } = deps.eventSupport;

  let stopSessionInternal: StopSessionInternalFn | null = null;

  const bindStopSessionInternal = (fn: StopSessionInternalFn): void => {
    stopSessionInternal = fn;
  };

  const handleStreamEvent = (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (message.type !== "stream_event") {
        return;
      }

      const { event } = message;
      if (event.type === "message_start" && context.turnState) {
        context.turnState.reasoningMessageId = event.message.id;
      }
      if (event.type === "content_block_start" && event.content_block.type === "thinking") {
        yield* emitReasoning(context, event.index, event.content_block.thinking, false);
        return;
      }
      if (event.type === "content_block_delta" && event.delta.type === "thinking_delta") {
        yield* emitReasoning(context, event.index, event.delta.thinking ?? "", false);
        return;
      }
      if (event.type === "content_block_stop") {
        yield* emitReasoning(context, event.index, "", true);
      }

      if (event.type === "message_start" && !context.subagentRefs) {
        context.cacheRequestStartedAt = { messageId: event.message.id, at: yield* nowIso };
      }

      if (event.type === "content_block_delta") {
        if (event.delta.type === "text_delta" && context.turnState) {
          const deltaText = event.delta.text;
          if (deltaText.length === 0) return;
          const streamKind = "assistant_text" as const;
          const assistantBlockEntry = yield* ensureAssistantTextBlock(context, event.index);
          if (assistantBlockEntry?.block) {
            assistantBlockEntry.block.emittedTextDelta = true;
          }
          const stamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "content.delta",
            eventId: stamp.eventId,
            provider: PROVIDER,
            createdAt: stamp.createdAt,
            threadId: context.session.threadId,
            turnId: context.turnState.turnId,
            ...(assistantBlockEntry?.block
              ? { itemId: asRuntimeItemId(assistantBlockEntry.block.itemId) }
              : {}),
            payload: {
              streamKind,
              delta: deltaText,
            },
            providerRefs: nativeProviderRefs(context),
            raw: {
              source: "claude.sdk.message",
              method: "claude/stream_event/content_block_delta",
              payload: {},
            },
          });
          return;
        }

        if (event.delta.type === "input_json_delta") {
          const tool = context.inFlightTools.get(event.index);
          if (!tool || typeof event.delta.partial_json !== "string") {
            return;
          }

          const partialInputJson = tool.partialInputJson + event.delta.partial_json;
          const parsedInput = tryParseCompleteJsonRecord(partialInputJson);
          const detail = parsedInput
            ? summarizeToolRequest(tool.toolName, parsedInput.value, parsedInput.serialized)
            : tool.detail;
          let nextTool: ToolInFlight = {
            ...tool,
            partialInputJson,
            ...(parsedInput ? { input: parsedInput.value } : {}),
            ...(detail ? { detail } : {}),
          };

          const nextFingerprint =
            parsedInput && Object.keys(parsedInput.value).length > 0
              ? parsedInput.serialized
              : undefined;
          context.inFlightTools.set(event.index, nextTool);

          if (
            !parsedInput ||
            !nextFingerprint ||
            tool.lastEmittedInputFingerprint === nextFingerprint
          ) {
            return;
          }

          nextTool = {
            ...nextTool,
            lastEmittedInputFingerprint: nextFingerprint,
          };
          context.inFlightTools.set(event.index, nextTool);

          const stamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "item.updated",
            eventId: stamp.eventId,
            provider: PROVIDER,
            createdAt: stamp.createdAt,
            threadId: context.session.threadId,
            ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
            itemId: asRuntimeItemId(nextTool.itemId),
            payload: {
              itemType: nextTool.itemType,
              status: "inProgress",
              title: nextTool.title,
              ...(nextTool.detail ? { detail: nextTool.detail } : {}),
              data: toolLifecycleEventData(nextTool),
            },
            providerRefs: nativeProviderRefs(context, { providerItemId: nextTool.itemId }),
            raw: {
              source: "claude.sdk.message",
              method: "claude/stream_event/content_block_delta/input_json_delta",
              payload: {},
            },
          });
          if (nextTool.toolName === "TodoWrite") {
            yield* emitTodoTasksUpdated(context, {
              tasksPayload: normalizeClaudeTodoTasks(nextTool.input),
              toolUseId: nextTool.itemId,
              rawMethod: "claude/stream_event/content_block_delta/input_json_delta",
              rawPayload: message,
            });
          }
        }
        return;
      }

      if (event.type === "content_block_start") {
        const { index, content_block: block } = event;
        if (block.type === "text") {
          yield* ensureAssistantTextBlock(context, index, {
            fallbackText: extractContentBlockText(block),
          });
          return;
        }
        if (
          block.type !== "tool_use" &&
          block.type !== "server_tool_use" &&
          block.type !== "mcp_tool_use"
        ) {
          return;
        }
        const toolName = block.name;
        if (isClientSurfacedClaudeTool(toolName)) {
          return;
        }
        yield* openInFlightTool(context, {
          blockIndex: index,
          toolName,
          itemId: block.id,
          toolInput:
            typeof block.input === "object" && block.input !== null
              ? (block.input as Record<string, unknown>)
              : {},
          rawMethod: "claude/stream_event/content_block_start",
          rawPayload: message,
        });
        return;
      }

      if (event.type === "content_block_stop") {
        const { index } = event;
        const assistantBlock = context.turnState?.assistantTextBlocks.get(index);
        if (assistantBlock) {
          assistantBlock.streamClosed = true;
          yield* completeAssistantTextBlock(context, assistantBlock, {
            rawMethod: "claude/stream_event/content_block_stop",
            rawPayload: message,
          });
          return;
        }
        const tool = context.inFlightTools.get(index);
        if (!tool) {
          return;
        }
      }
    });

  const handleUserMessage = (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (message.type !== "user") {
        return;
      }

      const subagentRoot = subagentRootContext(context);
      const subagentBrief = context.subagentRefs ? subagentUserMessageText(message) : undefined;
      const briefRun = context.subagentRefs
        ? subagentRoot.subagentRunHistory.get(context.subagentRefs.providerThreadId)
        : undefined;
      if (subagentBrief !== undefined && briefRun) {
        yield* emitSubagentBrief(briefRun, subagentBrief, message);
      }

      for (const toolResult of toolResultBlocksFromUserMessage(message)) {
        const toolEntry = Array.from(context.inFlightTools.entries()).find(
          ([, tool]) => tool.itemId === toolResult.toolUseId,
        );
        if (!toolEntry) {
          continue;
        }

        const [index, tool] = toolEntry;
        const itemStatus = toolResult.isError ? "failed" : "completed";
        const isSubagentLaunch = tool.toolName === "Task" || tool.toolName === "Agent";
        const settledStatus = isSubagentLaunch
          ? subagentRoot.settledSubagentToolUseIds.get(tool.itemId)
          : undefined;
        const toolData = toolLifecycleEventData(tool, {
          result: toolResult.block,
          ...(settledStatus !== undefined && settledStatus !== "completed"
            ? { agentStates: { [tool.itemId]: { status: settledStatus } } }
            : {}),
        });

        const updatedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "item.updated",
          eventId: updatedStamp.eventId,
          provider: PROVIDER,
          createdAt: updatedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          itemId: asRuntimeItemId(tool.itemId),
          payload: {
            itemType: tool.itemType,
            status: toolResult.isError ? "failed" : "inProgress",
            title: tool.title,
            ...(tool.detail ? { detail: tool.detail } : {}),
            data: toolData,
          },
          providerRefs: nativeProviderRefs(context, { providerItemId: tool.itemId }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
        });

        const streamKind = toolResultStreamKind(tool.itemType);
        if (streamKind && toolResult.text.length > 0 && context.turnState) {
          const deltaStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "content.delta",
            eventId: deltaStamp.eventId,
            provider: PROVIDER,
            createdAt: deltaStamp.createdAt,
            threadId: context.session.threadId,
            turnId: context.turnState.turnId,
            itemId: asRuntimeItemId(tool.itemId),
            payload: {
              streamKind,
              delta: toolResult.text,
            },
            providerRefs: nativeProviderRefs(context, { providerItemId: tool.itemId }),
            raw: {
              source: "claude.sdk.message",
              method: "claude/user",
              payload: {},
            },
          });
        }

        if (
          applyClaudeTaskToolResult(
            context.trackedTasks,
            tool,
            toolResult.block,
            toolResult.structuredResult,
            toolResult.isError,
          )
        ) {
          yield* updateResumeCursor(context);
          yield* emitTrackedTasksUpdated(context, {
            toolUseId: tool.itemId,
            rawPayload: message,
          });
        }

        // Shown only once the gateway accepted it, so a refused plan never
        // reaches the user while the model is told to resend it.
        if (tool.toolName === CLAUDE_QOOQI_UPDATE_PLAN_TOOL_NAME && !toolResult.isError) {
          const tasksPayload = normalizeQooqiPlanTasks(tool.input);
          if (tasksPayload && context.turnState) {
            context.turnState.qooqiPlanTasks = tasksPayload.tasks;
          }
          yield* emitTodoTasksUpdated(context, {
            tasksPayload,
            toolUseId: tool.itemId,
            rawMethod: "claude/user/qooqi-plan-result",
            rawPayload: message,
          });
        }

        const workflowLaunch =
          tool.toolName === "Workflow"
            ? (parseClaudeWorkflowLaunch(toolResult.structuredResult) ??
              (toolResult.text.length > 0
                ? parseClaudeWorkflowLaunchFromText(toolResult.text)
                : undefined))
            : undefined;
        const workflowLaunchTaskId =
          workflowLaunch?.taskId ??
          (context.liveWorkflowTaskIds.size === 1
            ? Array.from(context.liveWorkflowTaskIds)[0]
            : undefined);
        if (workflowLaunch && workflowLaunchTaskId) {
          const launchStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "task.updated",
            eventId: launchStamp.eventId,
            provider: PROVIDER,
            createdAt: launchStamp.createdAt,
            threadId: context.session.threadId,
            ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
            payload: {
              taskId: RuntimeTaskId.makeUnsafe(workflowLaunchTaskId),
              ...(workflowLaunch.runId ? { workflowRunId: workflowLaunch.runId } : {}),
              ...(workflowLaunch.scriptPath
                ? { workflowScriptPath: workflowLaunch.scriptPath }
                : {}),
            },
            providerRefs: nativeProviderRefs(context, { providerItemId: tool.itemId }),
            raw: {
              source: "claude.sdk.message",
              method: "claude/user",
              payload: message,
            },
          });
          if (workflowLaunch.transcriptDir) {
            startWorkflowRuntimePoller(context, workflowLaunchTaskId, workflowLaunch.transcriptDir);
          }
        }

        const completedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "item.completed",
          eventId: completedStamp.eventId,
          provider: PROVIDER,
          createdAt: completedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          itemId: asRuntimeItemId(tool.itemId),
          payload: {
            itemType: tool.itemType,
            status: itemStatus,
            title: tool.title,
            ...(tool.detail ? { detail: tool.detail } : {}),
            data: toolData,
          },
          providerRefs: nativeProviderRefs(context, { providerItemId: tool.itemId }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
        });

        if (tool.itemType === "file_change" && context.turnState) {
          context.turnState = {
            ...context.turnState,
            sawFileChange: true,
          };
        }
        context.inFlightTools.delete(index);
        if (isSubagentLaunch) {
          yield* handleSubagentLaunchResult(context, tool, toolResult);
        }
      }
    });

  const handleAssistantMessage = (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (message.type !== "assistant") {
        return;
      }

      yield* ensureSyntheticTurn(context);
      const errorText = message.error ? extractTextContent(message.message?.content) : "";
      const edgeBlocked =
        message.error !== undefined && isClaudeEdgeBlockedError(message.error, errorText);
      const httpStatus =
        message.error === undefined
          ? undefined
          : edgeBlocked
            ? 403
            : claudeApiErrorStatus(errorText);
      const expiredLoginRetry =
        message.error !== undefined &&
        !edgeBlocked &&
        canRetryExpiredLogin(context, message.error, httpStatus);
      if (message.error && context.turnState) {
        context.turnState = {
          ...context.turnState,
          assistantError: {
            ...(edgeBlocked
              ? {
                  code: CLAUDE_EDGE_BLOCKED_ERROR_CODE,
                  message: claudeEdgeBlockedMessage(context.turnState.edgeBlockRetryAttempts ?? 0),
                }
              : { code: message.error, message: claudeAssistantErrorMessage(message.error) }),
            ...(httpStatus !== undefined ? { httpStatus } : {}),
          },
        };
      }
      if (message.error === "rate_limit" && context.turnState && "api_error_params" in message) {
        // The SDK can throttle unchanged rate_limit_event frames; a typed refusal still carries its structured limit info.
        const windows = claudeUsageLimitWindows(
          context.turnState.usageLimitWindows,
          message.api_error_params,
          Date.now(),
        );
        if (windows !== undefined) context.turnState.usageLimitWindows = windows;
      }
      const content = message.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") {
            continue;
          }
          const toolUse = block as {
            type?: unknown;
            id?: unknown;
            name?: unknown;
            input?: unknown;
          };
          const isToolUseBlock =
            toolUse.type === "tool_use" ||
            toolUse.type === "server_tool_use" ||
            toolUse.type === "mcp_tool_use";
          if (
            isToolUseBlock &&
            context.subagentRefs !== undefined &&
            typeof toolUse.id === "string" &&
            typeof toolUse.name === "string" &&
            !isClientSurfacedClaudeTool(toolUse.name)
          ) {
            // Subagents arrive as complete messages, so this is the only chance to open their tools; the parent streams content_block_start instead.
            const toolUseId = toolUse.id;
            const alreadyOpen = Array.from(context.inFlightTools.values()).some(
              (tool) => tool.itemId === toolUseId,
            );
            if (!alreadyOpen) {
              let syntheticIndex = -1;
              for (const key of context.inFlightTools.keys()) {
                if (key <= syntheticIndex) {
                  syntheticIndex = key - 1;
                }
              }
              yield* openInFlightTool(context, {
                blockIndex: syntheticIndex,
                toolName: toolUse.name,
                itemId: toolUseId,
                toolInput:
                  typeof toolUse.input === "object" && toolUse.input !== null
                    ? (toolUse.input as Record<string, unknown>)
                    : {},
                rawMethod: "claude/assistant",
                rawPayload: message,
              });
            }
          }
          if (toolUse.type !== "tool_use" || toolUse.name !== "ExitPlanMode") {
            continue;
          }
          const planMarkdown = extractExitPlanModePlan(toolUse.input);
          if (!planMarkdown) {
            continue;
          }
          yield* emitProposedPlanCompleted(context, {
            planMarkdown,
            toolUseId: typeof toolUse.id === "string" ? toolUse.id : undefined,
            rawSource: "claude.sdk.message",
            rawMethod: "claude/assistant",
            rawPayload: message,
          });
        }

        const taggedPlanMarkdown =
          context.turnState?.interactionMode === "plan"
            ? extractProposedPlanMarkdown(extractTextContent(content))
            : undefined;
        if (taggedPlanMarkdown) {
          yield* emitProposedPlanCompleted(context, {
            planMarkdown: taggedPlanMarkdown,
            rawSource: "claude.sdk.message",
            rawMethod: "claude/assistant/proposed-plan-block",
            rawPayload: message,
          });
        }
      }

      if (context.turnState) {
        if (Array.isArray(content)) {
          for (const [index, block] of content.entries()) {
            if (block.type !== "thinking" || typeof block.thinking !== "string") continue;
            const messageId = message.message.id ?? message.uuid;
            const candidates = Array.from(context.turnState.reasoningBlocks.entries()).filter(
              ([key]) => key.startsWith(`${messageId}:`),
            );
            const exact =
              candidates.find(
                ([, value]) =>
                  !value.snapshotReceived && value.text === block.thinking.slice(0, 8_000),
              ) ?? candidates.find(([, value]) => value.text === block.thinking.slice(0, 8_000));
            const streamed = candidates.find(([, value]) => !value.snapshotReceived);
            yield* emitReasoning(context, index, block.thinking, true, {
              key:
                content.length > 1
                  ? `${messageId}:${index}`
                  : (exact?.[0] ??
                    streamed?.[0] ??
                    `${messageId}:snapshot:${message.uuid}:${index}`),
            });
          }
        }
        // The "Failed to authenticate" text for an edge block or a refreshing login is not Claude's reply; the retry or turn error reports it.
        if (!edgeBlocked && !expiredLoginRetry) {
          yield* backfillAssistantTextBlocksFromSnapshot(context, message);
        }
      }

      const perCallUsage = (message.message as { usage?: unknown } | undefined)?.usage;
      if (perCallUsage) {
        const messageId = message.message.id ?? message.request_id ?? message.uuid;
        const normalizedPerCallUsage = normalizeClaudeTokenUsage(
          perCallUsage as Record<string, unknown>,
          claudeEffectiveContextBudget(context),
        );
        let addedTokens = 0;
        if (normalizedPerCallUsage) {
          const cacheReadTokens = (perCallUsage as Record<string, unknown>).cache_read_input_tokens;
          addedTokens = context.requestUsage.add(
            messageId,
            normalizedPerCallUsage.totalProcessedTokens ?? normalizedPerCallUsage.usedTokens,
            typeof cacheReadTokens === "number" && Number.isFinite(cacheReadTokens)
              ? Math.max(0, cacheReadTokens)
              : 0,
          );
          context.processedTokenTotal += addedTokens;
        }
        if (context.tokenUsageState === "skip-compaction-call") {
          context.compactionMessageId = messageId;
          context.tokenUsageState = "awaiting-fresh-assistant";
        } else if (context.compactionMessageId !== messageId) {
          if (addedTokens > 0 && !context.subagentRefs) {
            context.hasObservedCacheRequest = true;
            context.cacheObservation = {
              ...claudeCacheFromRequest({
                usage: perCallUsage as Record<string, unknown>,
                messageId,
                observedAt: yield* nowIso,
                ...(context.cacheRequestStartedAt?.messageId === messageId
                  ? { cacheReferenceAt: context.cacheRequestStartedAt.at }
                  : {}),
                ...(context.resumeSessionId ? { nativeSessionId: context.resumeSessionId } : {}),
                ...(context.lifecycleGeneration
                  ? { lifecycleGeneration: context.lifecycleGeneration }
                  : {}),
                ...(context.currentApiModelId ? { model: context.currentApiModelId } : {}),
                ...(context.cacheObservation ? { previous: context.cacheObservation } : {}),
              }),
              processId: context.cacheProcessId,
            };
          }
          yield* maybeEmitContextUsageWarning(context, perCallUsage as Record<string, unknown>);
          if (normalizedPerCallUsage) {
            const currentUsage = {
              ...withoutProcessedTokenTotal(normalizedPerCallUsage),
              ...(context.cacheObservation ? { claudeCache: context.cacheObservation } : {}),
              tokenAccountingVersion: 1 as const,
              ...(context.processedTokenBaselineKnown
                ? { totalProcessedTokens: context.processedTokenTotal }
                : {}),
            };
            context.lastKnownTokenUsage = currentUsage;
            context.tokenUsageState = "current";
            const usageStamp = yield* makeEventStamp();
            yield* offerRuntimeEvent(context, {
              type: "thread.token-usage.updated",
              eventId: usageStamp.eventId,
              provider: PROVIDER,
              createdAt: usageStamp.createdAt,
              threadId: context.session.threadId,
              ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
              payload: { usage: currentUsage },
              providerRefs: nativeProviderRefs(context),
              raw: {
                source: "claude.sdk.message",
                method: "claude/assistant-usage",
                payload: perCallUsage,
              },
            });
          }
        }
      }

      const assistantStopReason = (message.message as { stop_reason?: unknown } | undefined)
        ?.stop_reason;
      const isRefusedAssistant =
        assistantStopReason === "refusal" ||
        (message.error !== undefined && isClaudeSafetyRefusalMessage(errorText));
      if (isRefusedAssistant && context.turnState) {
        context.turnState.safetyRefused = true;
      }
      if (!isRefusedAssistant) {
        context.lastAssistantUuid = message.uuid;
        if (context.turnState) context.turnState.lastAssistantUuid = message.uuid;
      }
      yield* updateResumeCursor(context);
    });

  const retryTurnInPlace = (
    context: ClaudeSessionContext,
    result: SDKResultMessage,
    retry: {
      readonly retryState: Pick<ClaudeTurnState, "edgeBlockRetryAttempts" | "authRefreshRetried">;
      readonly waitBeforeRetry: Effect.Effect<void>;
      readonly waitForCredentialRefresh?: true;
      readonly continuationPrompt: string;
    },
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      if (
        turnState === undefined ||
        turnState.explicitCompaction !== undefined ||
        context.stopped ||
        hasPendingUserInterrupt(context)
      ) {
        return false;
      }

      const leg = claudeResultLegUsage(context, result);
      const retried = turnState.retriedLegs;
      context.processedTokenTotal = Math.max(
        context.processedTokenTotal,
        context.processedTokenResultBaseline +
          (retried?.processedTokens ?? 0) +
          (leg.processedTokens ?? 0),
      );
      const { assistantError: _retriedError, ...retryingTurn } = turnState;
      context.turnState = {
        ...retryingTurn,
        ...retry.retryState,
        retriedLegs: {
          processedTokens: context.processedTokenTotal - context.processedTokenResultBaseline,
          cacheReadTokens: (retried?.cacheReadTokens ?? 0) + (leg.cacheReadTokens ?? 0),
          lastResult: result,
        },
      };
      const pending: NonNullable<ClaudeSessionContext["pendingTurnRetry"]> = {
        turnId: turnState.turnId,
        ...(retry.waitForCredentialRefresh ? { steersWaitingForRefresh: [] } : {}),
      };
      context.pendingTurnRetry = pending;
      pending.fiber = yield* retry.waitBeforeRetry.pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (context.pendingTurnRetry !== pending || hasPendingUserInterrupt(context)) return;
            context.pendingTurnRetry = undefined;
            if (context.stopped || context.turnState?.turnId !== pending.turnId) return;
            if (pending.steersWaitingForRefresh?.length) {
              for (const message of pending.steersWaitingForRefresh) {
                Queue.offerUnsafe(context.promptQueue, { type: "message", message });
              }
              return;
            }
            Queue.offerUnsafe(context.promptQueue, {
              type: "message",
              message: {
                ...buildUserMessage({
                  sdkContent: [{ type: "text", text: retry.continuationPrompt }],
                }),
                isSynthetic: true,
              },
            });
          }),
        ),
        Effect.forkIn(deps.adapterScope),
      );
      return true;
    });

  const retryEdgeBlockedTurn = (
    context: ClaudeSessionContext,
    result: SDKResultMessage,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const attempt = (context.turnState?.edgeBlockRetryAttempts ?? 0) + 1;
      const delayMs = deps.edgeBlockRetryDelaysMs[attempt - 1];
      if (delayMs === undefined) return false;
      const retrying = yield* retryTurnInPlace(context, result, {
        retryState: { edgeBlockRetryAttempts: attempt },
        waitBeforeRetry: Effect.sleep(Duration.millis(delayMs)),
        continuationPrompt: CLAUDE_EDGE_BLOCK_CONTINUATION_PROMPT,
      });
      if (!retrying) return false;
      yield* emitRuntimeWarning(
        context,
        claudeEdgeBlockRetryWarning({
          attempt,
          maxRetries: deps.edgeBlockRetryDelaysMs.length,
          delayMs,
        }),
        { errorCode: CLAUDE_EDGE_BLOCKED_ERROR_CODE, attempt },
      );
      return true;
    });

  const renewClaudeLogin = (
    credentialRefresh: NonNullable<ClaudeSessionContext["credentialRefresh"]>,
    logFields: { readonly threadId: ThreadId; readonly turnId?: TurnId },
  ): Effect.Effect<void> =>
    Effect.tryPromise((signal) =>
      deps.refreshClaudeCredential({ ...credentialRefresh, signal }),
    ).pipe(
      Effect.timeoutOption(Duration.millis(CLAUDE_AUTH_REFRESH_TIMEOUT_MS)),
      Effect.flatMap((refreshed) =>
        Option.isNone(refreshed)
          ? Effect.logWarning("claude.auth_refresh.timed_out", logFields)
          : Effect.void,
      ),
      // Callers continue: another process may have refreshed the token meanwhile.
      Effect.catch((error) =>
        Effect.logWarning("claude.auth_refresh.failed", {
          ...logFields,
          detail: toMessage(error, "claude auth status failed."),
        }),
      ),
    );

  // The CLI is exiting, so the turn cannot continue in place; one renewal lets the user's retry start with a working login.
  const failStartupLoginExpired = (
    context: ClaudeSessionContext,
    result?: SDKResultMessage,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Effect.gen(function* () {
      if (context.credentialRefresh !== undefined && !hasPendingUserInterrupt(context)) {
        yield* renewClaudeLogin(context.credentialRefresh, {
          threadId: context.session.threadId,
        }).pipe(Effect.raceFirst(Deferred.await(context.stoppedSignal)));
      }
      if (context.stopped) return;
      if (hasPendingUserInterrupt(context)) {
        yield* completeTurn(context, "interrupted", undefined, result);
      } else {
        if (context.turnState) {
          context.turnState = {
            ...context.turnState,
            assistantError: {
              code: CLAUDE_LOGIN_EXPIRED_ERROR_CODE,
              message: CLAUDE_LOGIN_EXPIRED_MESSAGE,
            },
          };
        }
        yield* emitRuntimeError(
          context,
          CLAUDE_LOGIN_EXPIRED_MESSAGE,
          undefined,
          CLAUDE_LOGIN_EXPIRED_ERROR_CODE,
        );
        yield* completeTurn(context, "failed", CLAUDE_LOGIN_EXPIRED_MESSAGE, result);
      }
      if (stopSessionInternal) {
        yield* stopSessionInternal(context, { emitExitEvent: true, interruptStream: false });
      }
    });

  const retryExpiredLoginTurn = (
    context: ClaudeSessionContext,
    result: SDKResultMessage,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const credentialRefresh = context.credentialRefresh;
      const turnId = context.turnState?.turnId;
      if (credentialRefresh === undefined || turnId === undefined) return false;
      const logFields = { threadId: context.session.threadId, turnId };
      const retrying = yield* retryTurnInPlace(context, result, {
        retryState: { authRefreshRetried: true },
        waitBeforeRetry: renewClaudeLogin(credentialRefresh, logFields),
        waitForCredentialRefresh: true,
        continuationPrompt: CLAUDE_AUTH_REFRESH_CONTINUATION_PROMPT,
      });
      if (retrying) yield* Effect.logInfo("claude.auth_refresh.retrying_turn", logFields);
      return retrying;
    });

  const handleResultMessage = (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Effect.gen(function* () {
      if (message.type !== "result") {
        return;
      }
      if (message.uuid && context.lastResultUuid === message.uuid) return;
      context.lastResultUuid = message.uuid;

      if (
        context.turnState?.assistantError?.code === CLAUDE_EDGE_BLOCKED_ERROR_CODE &&
        (yield* retryEdgeBlockedTurn(context, message))
      ) {
        return;
      }
      const resultErrorText =
        message.subtype === "success" ? message.result : resultErrorsText(message);
      if (message.is_error && isStartupLoginExpired(context, resultErrorText ?? "")) {
        yield* failStartupLoginExpired(context, message);
        return;
      }
      const failure = context.turnState?.assistantError;
      if (
        failure !== undefined &&
        canRetryExpiredLogin(context, failure.code, failure.httpStatus) &&
        (yield* retryExpiredLoginTurn(context, message))
      ) {
        return;
      }

      const assistantError = context.turnState?.assistantError;
      let status: ProviderRuntimeTurnStatus;
      if (hasPendingUserInterrupt(context) && message.subtype === "error_during_execution") {
        status = "interrupted";
      } else if (assistantError) {
        status = "failed";
      } else {
        status = turnStatusFromResult(message);
      }

      let errorMessage: string | undefined;
      if (assistantError) {
        errorMessage = assistantError.message;
      } else if (message.subtype !== "success") {
        errorMessage = normalizeClaudeUserVisibleErrorMessage(message.errors[0], status);
      }

      const safetyRefused =
        context.turnState?.safetyRefused === true ||
        message.stop_reason === "refusal" ||
        (message.subtype !== "success" && message.errors.some(isClaudeSafetyRefusalMessage)) ||
        isClaudeSafetyRefusalMessage(errorMessage);
      if (safetyRefused && status === "completed") {
        status = "failed";
        errorMessage ??= "Claude refused this request due to content safety policy.";
      }

      const shouldExciseSafetyRefusal = safetyRefused && !context.subagentRefs;
      if (shouldExciseSafetyRefusal) {
        const rewindUuid =
          context.turnState?.cleanAssistantUuidBeforeTurn ??
          context.turnBoundaries.at(-1)?.assistantUuid;
        if (rewindUuid && context.resumeSessionId) {
          context.lastAssistantUuid = rewindUuid;
          context.exciseToAssistantUuid = rewindUuid;
        } else {
          // Refusal happened before any clean assistant turn was committed;
          // drop the native session id so the next turn starts cleanly.
          context.resumeSessionId = undefined;
          context.lastAssistantUuid = undefined;
          context.exciseToAssistantUuid = undefined;
        }
        yield* Effect.logInfo("claude.session.safety_refusal_excised", {
          threadId: context.session.threadId,
          hasRewindBoundary: Boolean(rewindUuid && context.resumeSessionId),
        });
      }

      if (status === "failed") {
        // The terminal failure carries quota evidence atomically with recovery admission; a preliminary failure would let completion push outrun it.
        if (assistantError?.code === "rate_limit") {
          yield* emitRuntimeWarning(context, errorMessage ?? "Claude turn failed.", {
            errorCode: assistantError.code,
          });
        } else {
          yield* emitRuntimeError(
            context,
            errorMessage ?? "Claude turn failed.",
            undefined,
            assistantError?.code,
          );
        }
      }

      // Retry in case the CLI had not yet written the notification at turn start.
      if (message.origin?.kind === "task-notification") {
        yield* emitMonitorEvents(context);
      }

      yield* completeTurn(context, status, errorMessage, message);

      // Publish fast-mode state when it moves so the composer stops showing a requested speed the account did not get.
      const fastModeSignature = claudeFastModeSignature(message);
      if (fastModeSignature !== undefined && fastModeSignature !== context.lastFastModeSignature) {
        context.lastFastModeSignature = fastModeSignature;
        const fastModeStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "session.configured",
          eventId: fastModeStamp.eventId,
          provider: PROVIDER,
          createdAt: fastModeStamp.createdAt,
          threadId: context.session.threadId,
          payload: {
            config: {
              fast_mode_state: message.fast_mode_state,
              ...(message.fast_mode_disabled_reason !== undefined
                ? { fast_mode_disabled_reason: message.fast_mode_disabled_reason }
                : {}),
            },
          },
          providerRefs: nativeProviderRefs(context),
        });
      }

      // Claude Code caches credentials and refused turns in the live process, so retire it after publishing the failed turn; the next message resumes cleanly or starts fresh.
      if (
        ((assistantError && claudeAssistantErrorRequiresProcessRestart(assistantError.code)) ||
          shouldExciseSafetyRefusal) &&
        stopSessionInternal
      ) {
        yield* stopSessionInternal(context, {
          emitExitEvent: true,
          interruptStream: false,
        });
      }
    });

  const handleSystemMessage = (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (message.type !== "system") {
        return;
      }

      // thinking_tokens streams every reasoning tick; short-circuit before allocating a stamp so it cannot flood the timeline.
      if (message.subtype === "thinking_tokens") {
        return;
      }
      if (isQuietClaudeSystemSubtype(message.subtype)) {
        return;
      }
      const dataWarning = CLAUDE_DATA_WARNINGS.get(message.subtype);
      if (dataWarning) {
        yield* emitRuntimeWarning(context, dataWarning);
        return;
      }
      if (
        (message.subtype === "task_progress" || message.subtype === "task_notification") &&
        message.tool_use_id
      ) {
        const currentToolId = context.subagentToolUseIdByTaskId.get(message.task_id);
        const resolvedToolId = resolveSubagentToolUseId(context, message.tool_use_id);
        // A prior SendMessage alias is retired when the same native task
        // resumes again. Its late progress/terminal must not settle that run.
        if (currentToolId !== undefined && currentToolId !== resolvedToolId) return;
        if (
          currentToolId === undefined &&
          !context.subagentTaskOwners.has(message.task_id) &&
          !findInFlightTool(context, message.tool_use_id)
        )
          return;
      }

      // Status transitions surface as task.updated on the parent; tracked runs also update the child via session.state.changed.
      if (message.subtype === "task_updated") {
        const patch = message.patch;
        const status = patch?.status;
        const isBackgrounded = patch?.is_backgrounded;
        if (status === undefined && isBackgrounded === undefined) {
          return;
        }
        const isTerminalStatus =
          status === "completed" || status === "failed" || status === "killed";
        if (!isTerminalStatus && context.terminalTaskIds.has(message.task_id)) {
          return;
        }
        if (isTerminalStatus) {
          context.terminalTaskIds.add(message.task_id);
          yield* settlePendingHumanInteractionsForAgent(context, message.task_id);
        }
        if (isTerminalStatus || isBackgrounded === true) {
          context.foregroundTasks.delete(message.task_id);
        }
        // Do not add on `true`: that patch may arrive before the aggregate snapshot whose newly-backgrounded notice we still need to emit.
        if (isTerminalStatus || isBackgrounded === false) {
          context.knownBackgroundTaskIds.delete(message.task_id);
        }
        const isSettledRuntimeStatus = isTerminalStatus || status === "paused";
        if (isSettledRuntimeStatus && context.liveWorkflowTaskIds.has(message.task_id)) {
          context.liveWorkflowTaskIds.delete(message.task_id);
          yield* stopWorkflowRuntimePoller(context, message.task_id);
        }
        const workflowTaskId = context.workflowTaskIdByMemberTaskId.get(message.task_id);
        const run = subagentRunForTask(context, undefined, message.task_id);
        if (run && isBackgrounded !== undefined && !isTerminalStatus) {
          run.background = isBackgrounded;
        }
        const owner = resolveTaskEventOwner(context, message.task_id);
        if (
          isBackgrounded === false &&
          !context.terminalTaskIds.has(message.task_id) &&
          owner.target === context &&
          context.subagentRoot === undefined &&
          context.turnState !== undefined
        ) {
          context.foregroundTasks.set(message.task_id, owner.run?.toolUseId);
        }
        const error = nonEmptyTrimmed(patch?.error);
        const raw = {
          source: "claude.sdk.message" as const,
          method: sdkNativeMethod(message),
          messageType: `${message.type}:${message.subtype}`,
          payload: message,
        };
        const taskStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(owner.target, {
          type: "task.updated",
          eventId: taskStamp.eventId,
          provider: PROVIDER,
          createdAt: taskStamp.createdAt,
          threadId: owner.target.session.threadId,
          ...(owner.target === context
            ? taskTurnIdField(context, message.task_id)
            : owner.target.turnState
              ? { turnId: asCanonicalTurnId(owner.target.turnState.turnId) }
              : {}),
          payload: {
            taskId: RuntimeTaskId.makeUnsafe(message.task_id),
            ...(status !== undefined ? { status } : {}),
            ...(error ? { error } : {}),
            ...(isBackgrounded !== undefined ? { isBackgrounded } : {}),
            ...(owner.run ? { toolUseId: owner.run.toolUseId } : {}),
            ...(workflowTaskId ? { workflowTaskId: RuntimeTaskId.makeUnsafe(workflowTaskId) } : {}),
          },
          providerRefs: nativeProviderRefs(owner.target),
          raw,
        });
        const state =
          status !== undefined ? runtimeSessionStateFromClaudeTaskStatus(status) : undefined;
        if (!run || state === undefined) {
          return;
        }
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(run.context, {
          type: "session.state.changed",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: run.context.session.threadId,
          ...(run.context.turnState
            ? { turnId: asCanonicalTurnId(run.context.turnState.turnId) }
            : {}),
          payload: {
            state,
            reason: `task:${status}`,
            detail: message,
          },
          providerRefs: nativeProviderRefs(run.context),
          raw,
        });
        if (isTerminalStatus) {
          const settledStatus =
            status === "completed" ? "completed" : status === "failed" ? "failed" : "stopped";
          yield* emitSubagentFinalState(context, run, settledStatus);
          yield* settleSubagentRun(context, run, settledStatus);
        }
        return;
      }

      const stamp = yield* makeEventStamp();
      const base = {
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        providerRefs: nativeProviderRefs(context),
        raw: {
          source: "claude.sdk.message" as const,
          method: sdkNativeMethod(message),
          messageType: `${message.type}:${message.subtype}`,
          payload: message,
        },
      };
      const baseFor = (target: ClaudeSessionContext) =>
        target === context
          ? base
          : {
              eventId: base.eventId,
              provider: base.provider,
              createdAt: base.createdAt,
              threadId: target.session.threadId,
              ...(target.turnState ? { turnId: asCanonicalTurnId(target.turnState.turnId) } : {}),
              providerRefs: nativeProviderRefs(target),
              raw: base.raw,
            };

      const refusalFallback = readClaudeModelRefusalFallback(message);
      if (refusalFallback) {
        // A fallback retry retracts the refused partial and re-runs the turn
        // cleanly on the fallback model, so clear any tentative refusal flag.
        if (context.turnState) {
          context.turnState.safetyRefused = false;
        }
        context.rerouteOriginalApiModelId ??= refusalFallback.originalModel;
        context.currentApiModelId = refusalFallback.fallbackModel;
        context.cacheObservation = claudeCacheForModel(
          context.cacheObservation,
          refusalFallback.fallbackModel,
        );
        context.lastKnownContextWindow = resolveClaudeApiModelIdContextWindowMaxTokens(
          refusalFallback.fallbackModel,
        );
        yield* updateResumeCursor(context);
        yield* offerRuntimeEvent(context, {
          ...base,
          type: "model.rerouted",
          payload: {
            fromModel: refusalFallback.originalModel,
            toModel: refusalFallback.fallbackModel,
            reason: refusalFallback.content ?? "Model safeguards rerouted this request.",
          },
        });
        return;
      }

      const vcsStateChange = readClaudeVcsStateChange(message);
      if (vcsStateChange) {
        yield* offerRuntimeEvent(context, {
          ...base,
          type: "vcs.state.changed",
          payload: vcsStateChange,
        });
        return;
      }

      switch (message.subtype) {
        case "init":
          if (Array.isArray(message.tools)) {
            context.initToolNames = new Set(message.tools);
          }
          context.lastFastModeSignature = claudeFastModeSignature(message);
          yield* offerRuntimeEvent(context, {
            ...base,
            type: "session.configured",
            payload: {
              config: message as Record<string, unknown>,
            },
          });
          return;
        case "api_retry": {
          // Claude Code names the error only from the third attempt; early retries usually recover unnoticed, rate limits are worth showing at once.
          if (
            message.attempt < Math.min(3, message.max_retries) &&
            message.error !== "rate_limit"
          ) {
            return;
          }
          const reason =
            message.error === "rate_limit"
              ? "rate limited"
              : message.error_status === null
                ? "connection error"
                : `HTTP ${message.error_status}`;
          yield* emitRuntimeWarning(context, `Claude API error (${reason}), retrying.`, {
            ...message,
            willRetry: true,
          });
          return;
        }
        case "informational": {
          // Claude Code shows `info` lines only in its verbose view, and a Stop hook's feedback only when it blocked the turn.
          const content = message.content.trim();
          if (message.level === "info" || content.length === 0) return;
          if (/^stop says:/i.test(content) && message.prevent_continuation !== true) return;
          yield* emitRuntimeWarning(context, content, message);
          return;
        }
        case "model_refusal_no_fallback": {
          if (context.turnState) {
            context.turnState.safetyRefused = true;
          }
          const content = message.content.trim();
          if (content.length > 0) yield* emitRuntimeWarning(context, content, message);
          return;
        }
        case "permission_denied": {
          const reason =
            message.decision_reason?.trim() ||
            message.message?.trim() ||
            "Claude's automatic permission reviewer denied this action.";
          yield* emitRuntimeWarning(context, `${message.tool_name} was denied: ${reason}`, message);
          return;
        }
        case "status":
          if (message.status === "compacting") yield* emitCompactionProgress(context);
          yield* offerRuntimeEvent(context, {
            ...base,
            type: "session.state.changed",
            payload: {
              state: message.status === "compacting" ? "waiting" : "running",
              reason: `status:${message.status ?? "active"}`,
              detail: message,
            },
          });
          return;
        case "compact_boundary":
          if (context.turnState?.explicitCompaction?.nativeSessionId === message.session_id) {
            context.turnState.explicitCompaction.boundaryObserved = true;
          }
          if (context.turnState) {
            context.turnState.compactionInProgress = false;
            context.turnState.nativeCompactionObserved = true;
          }
          context.backgroundCompaction?.job.reset(
            positiveFiniteNumber(message.compact_metadata.post_tokens),
          );
          invalidateClaudeCache(context);
          context.lastKnownTokenUsage = undefined;
          context.tokenUsageState = "skip-compaction-call";
          yield* updateResumeCursor(context);
          yield* offerRuntimeEvent(context, {
            ...base,
            type: "thread.state.changed",
            payload: {
              state: "compacted",
              detail: message,
            },
          });
          return;
        case "hook_started":
          yield* offerRuntimeEvent(context, {
            ...base,
            type: "hook.started",
            payload: {
              hookId: message.hook_id,
              hookName: message.hook_name,
              hookEvent: message.hook_event,
            },
          });
          return;
        case "hook_progress":
          yield* offerRuntimeEvent(context, {
            ...base,
            type: "hook.progress",
            payload: {
              hookId: message.hook_id,
              output: message.output,
              stdout: message.stdout,
              stderr: message.stderr,
            },
          });
          return;
        case "hook_response":
          yield* offerRuntimeEvent(context, {
            ...base,
            type: "hook.completed",
            payload: {
              hookId: message.hook_id,
              outcome: message.outcome,
              output: message.output,
              stdout: message.stdout,
              stderr: message.stderr,
              ...(typeof message.exit_code === "number" ? { exitCode: message.exit_code } : {}),
            },
          });
          return;
        case "task_started": {
          context.terminalTaskIds.delete(message.task_id);
          context.foregroundTasks.delete(message.task_id);
          context.turnEndSettledTaskIds.delete(message.task_id);
          if (context.turnState && !context.taskTurnIds.has(message.task_id)) {
            context.taskTurnIds.set(message.task_id, asCanonicalTurnId(context.turnState.turnId));
          }
          // A resume restarts its task id under the new tool call; alias it to the original Task tool_use_id so the run reuses its child thread.
          const knownSubagentToolUseId = context.subagentToolUseIdByTaskId.get(message.task_id);
          if (
            knownSubagentToolUseId !== undefined &&
            context.subagentRunHistory.has(knownSubagentToolUseId)
          ) {
            for (const [alias, owner] of context.subagentToolUseIdAliases) {
              if (owner === knownSubagentToolUseId && alias !== message.tool_use_id) {
                context.subagentToolUseIdAliases.delete(alias);
              }
            }
          }
          if (
            message.tool_use_id &&
            knownSubagentToolUseId !== undefined &&
            context.subagentRunHistory.has(knownSubagentToolUseId) &&
            knownSubagentToolUseId !== message.tool_use_id
          ) {
            context.subagentToolUseIdAliases.set(message.tool_use_id, knownSubagentToolUseId);
          }
          // Once the old context expired, local-agent metadata plus SendMessage's native task id recovers identity; never borrow SendMessage's own.
          const resumeOwner = message.tool_use_id
            ? context.subagentToolOwners.get(message.tool_use_id)
            : undefined;
          const resumeLauncher = resumeOwner
            ? (context.subagentRunHistory.get(resumeOwner)?.context ?? context)
            : context;
          const resumeTool = message.tool_use_id
            ? findInFlightTool(resumeLauncher, message.tool_use_id)
            : undefined;
          const recoveringExpiredRun =
            (knownSubagentToolUseId === undefined ||
              !context.subagentRunHistory.has(knownSubagentToolUseId)) &&
            resumeTool?.toolName === "SendMessage" &&
            (message.subagent_type !== undefined || message.task_type === "local_agent");
          if (recoveringExpiredRun && message.tool_use_id) {
            const recoveredToolId =
              knownSubagentToolUseId !== undefined &&
              !context.subagentTaskOwners.has(message.task_id)
                ? knownSubagentToolUseId
                : `task:${message.task_id}`;
            context.subagentToolUseIdAliases.set(message.tool_use_id, recoveredToolId);
            if (resumeOwner !== undefined)
              context.subagentToolOwners.set(recoveredToolId, resumeOwner);
          }
          const startedToolUseId = message.tool_use_id
            ? resolveSubagentToolUseId(context, message.tool_use_id)
            : undefined;
          if (
            startedToolUseId &&
            (message.subagent_type !== undefined ||
              recoveringExpiredRun ||
              context.subagentRuns.has(startedToolUseId) ||
              context.subagentRunHistory.has(startedToolUseId))
          ) {
            const resumed =
              context.settledSubagentToolUseIds.delete(startedToolUseId) || recoveringExpiredRun;
            const run = ensureSubagentRun(context, startedToolUseId);
            run.title ??= nonEmptyTrimmed(message.description);
            run.taskId = message.task_id;
            context.subagentToolUseIdByTaskId.delete(message.task_id);
            context.subagentToolUseIdByTaskId.set(message.task_id, startedToolUseId);
            if (message.is_backgrounded === true || resumed) {
              run.background = true;
            }
            if (resumed) {
              run.launchTurnId = subagentLauncherContext(context, run).turnState?.turnId;
            }
            // Background spawns and resumes do not forward what the subagent was told; take it from the launching call.
            if (message.is_backgrounded === true || resumed) {
              const launchInput = resumed
                ? findInFlightTool(
                    subagentLauncherContext(context, run),
                    message.tool_use_id ?? startedToolUseId,
                  )?.input
                : run.launchTool?.input;
              const briefSource = resumed ? launchInput?.message : launchInput?.prompt;
              const brief =
                typeof briefSource === "string" ? nonEmptyTrimmed(briefSource) : undefined;
              if (brief !== undefined) {
                yield* emitSubagentBrief(run, brief, message);
              }
            }
            if (context.pendingSubagentStops.delete(startedToolUseId)) {
              yield* Effect.tryPromise(() => context.query.stopTask(message.task_id)).pipe(
                Effect.catch((cause) =>
                  emitRuntimeError(
                    context,
                    `Failed to stop subagent task '${message.task_id}'.`,
                    cause,
                  ),
                ),
              );
            }
          } else if (startedToolUseId) {
            const ownerToolUseId = context.subagentToolOwners.get(startedToolUseId);
            context.subagentTaskOwners.set(
              message.task_id,
              ownerToolUseId ?? context.session.threadId,
            );
            context.subagentToolUseIdByTaskId.delete(message.task_id);
            context.subagentToolUseIdByTaskId.set(message.task_id, startedToolUseId);
          }
          const startedOwner = resolveTaskEventOwner(context, message.task_id, message.tool_use_id);
          // `is_backgrounded` is set only for agents and shells: other task types (Monitor, workflows) can outlive the turn.
          if (
            message.is_backgrounded === false &&
            startedOwner.target === context &&
            startedOwner.run?.background !== true &&
            context.subagentRoot === undefined &&
            context.turnState !== undefined
          ) {
            context.foregroundTasks.set(message.task_id, startedOwner.run?.toolUseId);
            if (hasPendingSteer(context) && typeof message.tool_use_id === "string") {
              yield* releaseForegroundWorkForSteer(context, message.tool_use_id);
            }
          }
          if (message.task_type === "local_workflow") {
            context.liveWorkflowTaskIds.add(message.task_id);
            context.knownWorkflowTaskIds.add(message.task_id);
          } else if (
            context.liveWorkflowTaskIds.size === 1 &&
            // Each Bash call surfaces as its own local_bash task; tagging them floods the run panel with pseudo-agent rows.
            message.task_type !== "local_bash" &&
            message.skip_transcript !== true &&
            !(message.tool_use_id !== undefined && message.subagent_type !== undefined)
          ) {
            const [workflowTaskId] = context.liveWorkflowTaskIds;
            context.workflowTaskIdByMemberTaskId.set(message.task_id, workflowTaskId!);
          }
          const workflowTaskId = context.workflowTaskIdByMemberTaskId.get(message.task_id);
          const workflowScript =
            message.task_type === "local_workflow"
              ? yield* resolveWorkflowScriptText(context, message)
              : undefined;
          const workflowMeta = workflowScript
            ? parseClaudeWorkflowScriptMeta(workflowScript)
            : undefined;
          const workflowAgentPhases = workflowScript
            ? extractClaudeWorkflowAgentPhases(workflowScript)
            : undefined;
          const workflowAgentPlans = workflowScript
            ? extractClaudeWorkflowAgentPlans(workflowScript)
            : undefined;
          // The journal rejects untrimmed strings, and SDK task descriptions
          // (often a raw Bash command) can end in a newline or space.
          const description = nonEmptyTrimmed(message.description);
          const taskType = nonEmptyTrimmed(message.task_type);
          const subagentType = nonEmptyTrimmed(message.subagent_type);
          const workflowName = nonEmptyTrimmed(message.workflow_name ?? workflowMeta?.name);
          const startedTaskToolUseId = startedOwner.run?.toolUseId ?? message.tool_use_id;
          yield* offerRuntimeEvent(startedOwner.target, {
            ...baseFor(startedOwner.target),
            ...(startedOwner.target === context ? taskTurnIdField(context, message.task_id) : {}),
            type: "task.started",
            payload: {
              taskId: RuntimeTaskId.makeUnsafe(message.task_id),
              ...(description ? { description } : {}),
              ...(taskType ? { taskType } : {}),
              ...(subagentType ? { subagentType } : {}),
              ...(workflowName ? { workflowName } : {}),
              ...(workflowTaskId
                ? { workflowTaskId: RuntimeTaskId.makeUnsafe(workflowTaskId) }
                : {}),
              ...(workflowMeta?.phases ? { workflowPhases: workflowMeta.phases } : {}),
              ...(workflowAgentPhases ? { workflowAgentPhases } : {}),
              ...(workflowAgentPlans ? { workflowAgentPlans } : {}),
              ...(startedTaskToolUseId ? { toolUseId: startedTaskToolUseId } : {}),
            },
          });
          return;
        }
        case "task_progress": {
          // A late progress message cannot resurrect a terminal task, whether
          // it settled with its turn or through its own lifecycle notification.
          if (context.terminalTaskIds.has(message.task_id)) {
            return;
          }
          yield* emitTaskUsageSnapshot(context, message);
          if (context.liveWorkflowTaskIds.has(message.task_id)) {
            const separator = message.description.indexOf(": ");
            const label = (
              separator > 0 ? message.description.slice(separator + 2) : message.description
            ).trim();
            if (label.length > 0) {
              const labels = context.workflowAgentLabels.get(message.task_id) ?? [];
              if (!labels.includes(label)) {
                labels.push(label);
                context.workflowAgentLabels.set(message.task_id, labels);
              }
            }
          }
          const workflowTaskId = context.workflowTaskIdByMemberTaskId.get(message.task_id);
          const lastToolName = nonEmptyTrimmed(message.last_tool_name);
          const progressOwner = resolveTaskEventOwner(
            context,
            message.task_id,
            message.tool_use_id,
          );
          const progressRun = progressOwner.run;
          yield* offerRuntimeEvent(progressOwner.target, {
            ...baseFor(progressOwner.target),
            ...(progressOwner.target === context ? taskTurnIdField(context, message.task_id) : {}),
            type: "task.progress",
            payload: {
              taskId: RuntimeTaskId.makeUnsafe(message.task_id),
              description: nonEmptyTrimmed(message.description) ?? "Task",
              ...(message.summary?.trim() ? { summary: message.summary.trim() } : {}),
              ...(message.usage ? { usage: message.usage } : {}),
              ...(lastToolName ? { lastToolName } : {}),
              ...(workflowTaskId
                ? { workflowTaskId: RuntimeTaskId.makeUnsafe(workflowTaskId) }
                : {}),
              ...(progressRun ? { toolUseId: progressRun.toolUseId } : {}),
              ...(progressRun?.title ? { subagentTitle: progressRun.title } : {}),
            },
          });
          return;
        }
        case "task_notification": {
          yield* emitTaskUsageSnapshot(context, message);
          context.terminalTaskIds.add(message.task_id);
          context.foregroundTasks.delete(message.task_id);
          context.turnEndSettledTaskIds.delete(message.task_id);
          yield* settlePendingHumanInteractionsForAgent(context, message.task_id);
          context.knownBackgroundTaskIds.delete(message.task_id);
          const workflowTaskId = context.workflowTaskIdByMemberTaskId.get(message.task_id);
          const workflowOutputText =
            context.knownWorkflowTaskIds.has(message.task_id) &&
            typeof message.output_file === "string" &&
            message.output_file.length > 0
              ? yield* readClaudeWorkflowOutputText(deps.fileSystem, message.output_file)
              : undefined;
          const parsedWorkflowAgents = workflowOutputText
            ? parseClaudeWorkflowProgressAgents(workflowOutputText)
            : undefined;
          // The output file carries no reasoning effort; the live poller saw it on the transcripts, so carry it over by agent id at settle.
          const runtimeEffortByAgentId = new Map(
            Array.from(
              context.workflowRuntimeStates.get(message.task_id)?.agents.values() ?? [],
              (agent) => [agent.agentId, agent.effort] as const,
            ).filter((entry): entry is [string, string] => entry[1] !== undefined),
          );
          const workflowAgents = parsedWorkflowAgents?.map((agent) => {
            const effort = agent.agentId ? runtimeEffortByAgentId.get(agent.agentId) : undefined;
            return agent.effort === undefined && effort !== undefined
              ? Object.assign({}, agent, { effort })
              : agent;
          });
          const completedOwner = resolveTaskEventOwner(
            context,
            message.task_id,
            message.tool_use_id,
          );
          yield* offerRuntimeEvent(completedOwner.target, {
            ...baseFor(completedOwner.target),
            ...(completedOwner.target === context ? taskTurnIdField(context, message.task_id) : {}),
            type: "task.completed",
            payload: {
              taskId: RuntimeTaskId.makeUnsafe(message.task_id),
              status: message.status,
              ...(message.summary?.trim() ? { summary: message.summary.trim() } : {}),
              ...(message.usage ? { usage: message.usage } : {}),
              ...(workflowTaskId
                ? { workflowTaskId: RuntimeTaskId.makeUnsafe(workflowTaskId) }
                : {}),
              ...(workflowAgents ? { workflowAgents } : {}),
              ...(completedOwner.run ? { toolUseId: completedOwner.run.toolUseId } : {}),
            },
          });
          context.taskTurnIds.delete(message.task_id);
          context.liveWorkflowTaskIds.delete(message.task_id);
          context.knownWorkflowTaskIds.delete(message.task_id);
          context.workflowTaskIdByMemberTaskId.delete(message.task_id);
          context.workflowRuntimeStates.delete(message.task_id);
          yield* stopWorkflowRuntimePoller(context, message.task_id);
          const run = subagentRunForTask(context, message.tool_use_id, message.task_id);
          if (run) {
            yield* emitSubagentFinalState(context, run, message.status);
            yield* settleSubagentRun(context, run, message.status);
          }
          return;
        }
        case "files_persisted":
          yield* offerRuntimeEvent(context, {
            ...base,
            type: "files.persisted",
            payload: {
              files: Array.isArray(message.files)
                ? message.files.map((file: { filename: string; file_id: string }) => ({
                    filename: file.filename,
                    fileId: file.file_id,
                  }))
                : [],
              ...(Array.isArray(message.failed)
                ? {
                    failed: message.failed.map((entry: { filename: string; error: string }) => ({
                      filename: entry.filename,
                      error: entry.error,
                    })),
                  }
                : {}),
            },
          });
          return;
        case "background_tasks_changed": {
          const tasks = Array.isArray(message.tasks)
            ? message.tasks.filter((task) => !context.terminalTaskIds.has(task.task_id))
            : [];
          const added = tasks.filter((task) => !context.knownBackgroundTaskIds.has(task.task_id));
          context.knownBackgroundTaskIds.clear();
          for (const task of tasks) {
            context.knownBackgroundTaskIds.add(task.task_id);
            context.foregroundTasks.delete(task.task_id);
          }
          // Ambient tasks stay tracked for turn-end settling but are never announced or listed, since Claude Code keeps them out of the transcript.
          const announced = added.filter((task) => task.ambient !== true);
          if (announced.length === 0) {
            return;
          }
          const ownerByTaskId = new Map(
            tasks.map((task) => {
              const owner = resolveBackgroundTaskOwner(context, task);
              if (
                owner !== context &&
                task.task_type !== "local_agent" &&
                owner.subagentRefs?.providerThreadId &&
                !context.subagentTaskOwners.has(task.task_id) &&
                !context.subagentToolUseIdByTaskId.has(task.task_id)
              ) {
                context.subagentTaskOwners.set(task.task_id, owner.subagentRefs.providerThreadId);
              }
              return [task.task_id, owner] as const;
            }),
          );
          const owners = new Set(announced.map((task) => ownerByTaskId.get(task.task_id)!));
          for (const owner of owners) {
            const ownedAdded = announced.filter(
              (task) => ownerByTaskId.get(task.task_id) === owner,
            );
            const ownedTasks = tasks.filter(
              (task) => ownerByTaskId.get(task.task_id) === owner && task.ambient !== true,
            );
            const labels = ownedAdded.map((task) =>
              task.description.trim().length > 0 ? task.description.trim() : task.task_type,
            );
            const notice =
              ownedAdded.length === 1
                ? labels[0]!
                : `${ownedAdded.length} tasks: ${labels.join(", ")}`.slice(0, 200);
            yield* emitRuntimeWarning(owner, notice, { ...message, tasks: ownedTasks });
          }
          return;
        }
        case "commands_changed":
          // The SDK already serves the command list via `supportedCommands()` and Claude Code shows nothing for it, so it is not transcript content.
          return;
        default:
          yield* warnUnhandledSdkKind(
            context,
            `system:${message.subtype}`,
            `Unhandled Claude system message subtype '${message.subtype}'.`,
            message,
          );
          return;
      }
    });

  const handleSdkTelemetryMessage = (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const stamp = yield* makeEventStamp();
      const base = {
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        providerRefs: nativeProviderRefs(context),
        raw: {
          source: "claude.sdk.message" as const,
          method: sdkNativeMethod(message),
          messageType: message.type,
          payload: message,
        },
      };

      if (message.type === "tool_progress") {
        yield* offerRuntimeEvent(context, {
          ...base,
          type: "tool.progress",
          payload: {
            toolUseId: toolProgressToolUseId(message),
            toolName: message.tool_name,
            elapsedSeconds: message.elapsed_time_seconds,
            ...(message.task_id ? { summary: `task:${message.task_id}` } : {}),
          },
        });
        return;
      }

      if (message.type === "tool_use_summary") {
        const summary = message.summary.trim();
        if (!summary) return;
        yield* offerRuntimeEvent(context, {
          ...base,
          type: "tool.summary",
          payload: {
            summary,
            ...(message.preceding_tool_use_ids.length > 0
              ? { precedingToolUseIds: message.preceding_tool_use_ids }
              : {}),
          },
        });
        return;
      }

      if (message.type === "auth_status") {
        yield* offerRuntimeEvent(context, {
          ...base,
          type: "auth.status",
          payload: {
            isAuthenticating: message.isAuthenticating,
            output: message.output,
            ...(message.error ? { error: message.error } : {}),
          },
        });
        return;
      }

      if (message.type === "rate_limit_event") {
        if (context.turnState) {
          const windows = claudeUsageLimitWindows(
            context.turnState.usageLimitWindows,
            message,
            Date.parse(stamp.createdAt),
          );
          if (windows === undefined) delete context.turnState.usageLimitWindows;
          else context.turnState.usageLimitWindows = windows;
        }
        yield* offerRuntimeEvent(context, {
          ...base,
          type: "account.rate-limits.updated",
          payload: {
            rateLimits: message,
          },
        });
        return;
      }
    });

  const reportSubagentResolvedModel = (
    run: ClaudeSubagentRun,
    message: Extract<SDKMessage, { type: "assistant" }>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const rawModel = message.message.model;
      if (typeof rawModel !== "string" || rawModel.length === 0 || rawModel === "<synthetic>") {
        return;
      }
      const model = stripClaudeContextWindowSuffix(rawModel);
      if (model.length === 0 || model === run.reportedModel) {
        return;
      }
      run.reportedModel = model;
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(run.context, {
        type: "thread.metadata.updated",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: run.context.session.threadId,
        ...(run.context.turnState
          ? { turnId: asCanonicalTurnId(run.context.turnState.turnId) }
          : {}),
        payload: { metadata: { model } },
        providerRefs: nativeProviderRefs(run.context),
      });
    });

  const handleSdkMessage = (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Effect.gen(function* () {
      yield* deps.logNativeSdkMessage(context, message);

      // Claude also sets parent_tool_use_id on async Bash progress, so route only ids already recognized as Task/Agent tools onto child threads.
      const subagentToolUseId = recognizedSubagentParentToolUseId(context, message);
      if (subagentToolUseId !== undefined) {
        // Messages already in flight when a task was stopped are dropped, not projected onto the settled child.
        if (context.settledSubagentToolUseIds.has(subagentToolUseId)) {
          return;
        }
        const run = ensureSubagentRun(context, subagentToolUseId);
        yield* ensureSyntheticTurn(run.context);
        switch (message.type) {
          case "stream_event":
            yield* handleStreamEvent(run.context, message);
            return;
          case "user":
            yield* handleUserMessage(run.context, message);
            return;
          case "assistant":
            yield* reportSubagentResolvedModel(run, message);
            yield* handleAssistantMessage(run.context, message);
            return;
          default:
            yield* handleSdkTelemetryMessage(run.context, message);
            return;
        }
      }

      if (message.type === "tool_progress") {
        const progressToolUseId = toolProgressToolUseId(message);
        const ownerToolUseId =
          context.subagentToolOwners.get(progressToolUseId) ??
          (typeof message.parent_tool_use_id === "string"
            ? context.subagentToolOwners.get(message.parent_tool_use_id)
            : undefined);
        const owner =
          ownerToolUseId !== undefined ? context.subagentRunHistory.get(ownerToolUseId) : undefined;
        if (owner) {
          if (!context.settledSubagentToolUseIds.has(owner.toolUseId)) {
            yield* handleSdkTelemetryMessage(owner.context, message);
          }
          return;
        }
        if (
          !findInFlightTool(context, progressToolUseId) &&
          (claudeHeartbeatOwnToolUseId(message) !== undefined ||
            (!parentToolUseId(message) &&
              !Array.from(context.subagentToolUseIdByTaskId.values()).includes(progressToolUseId)))
        ) {
          return;
        }
      }

      const unrecognizedParent = parentToolUseId(message);
      const rootParentTool = unrecognizedParent
        ? findInFlightTool(context, unrecognizedParent)
        : undefined;
      if (
        unrecognizedParent &&
        (!rootParentTool || rootParentTool.toolName === "SendMessage") &&
        !Array.from(context.subagentToolUseIdByTaskId.values()).includes(unrecognizedParent)
      ) {
        return;
      }

      yield* ensureThreadId(context, message);

      // Not in the SDK's declared message union yet; it carries no transcript content.
      const untypedMessage = message as {
        readonly type: string;
        readonly command_uuid?: unknown;
        readonly state?: unknown;
      };
      if (untypedMessage.type === "command_lifecycle") {
        handleCommandLifecycleMessage(context, untypedMessage);
        return;
      }

      switch (message.type) {
        case "stream_event":
          yield* handleStreamEvent(context, message);
          return;
        case "user":
          yield* handleUserMessage(context, message);
          return;
        case "assistant":
          yield* handleAssistantMessage(context, message);
          return;
        case "conversation_reset":
          if (!context.subagentRefs) {
            invalidateHotSessionPrediction(context.session.threadId);
          }
          invalidateClaudeCache(context);
          // The query survives /clear even when its cumulative counters restart.
          delete context.resultUsageBaseline;
          context.resultUsageMayIncludeResumedTotals = false;
          context.requestUsage.reset();
          context.compactionMessageId = undefined;
          context.processedTokenTurnBaseline = context.processedTokenTotal;
          context.processedTokenResultBaseline = context.processedTokenTotal;
          yield* updateResumeCursor(context);
          return;
        case "result":
          yield* handleResultMessage(context, message);
          return;
        case "system":
          yield* handleSystemMessage(context, message);
          return;
        case "prompt_suggestion": {
          if (
            !context.subagentRefs &&
            context.turnState === undefined &&
            context.lastTurnId !== undefined &&
            context.lastCompletedTurnStatus === "completed" &&
            typeof message.suggestion === "string"
          ) {
            const sanitized = redactComposerPredictionSecrets(message.suggestion).trim();
            if (sanitized.length > 0) {
              recordHotSessionPrediction({
                threadId: context.session.threadId,
                turnId: context.lastTurnId,
                provider: PROVIDER,
                suggestion: sanitized,
              });
            }
          }
          return;
        }
        case "tool_progress":
        case "tool_use_summary":
        case "auth_status":
        case "rate_limit_event":
          yield* handleSdkTelemetryMessage(context, message);
          return;
        default:
          yield* warnUnhandledSdkKind(
            context,
            `type:${untypedMessage.type}`,
            `Unhandled Claude SDK message type '${untypedMessage.type}'.`,
            message,
          );
          return;
      }
    }).pipe(Effect.ensuring(Effect.sync(() => pruneSubagentOwnershipHistory(context))));

  const runSdkStream = (context: ClaudeSessionContext): Effect.Effect<void, Error> =>
    Stream.fromAsyncIterable(context.messageStream ?? context.query, (cause) =>
      toError(cause, "Claude runtime stream failed."),
    ).pipe(
      Stream.takeWhile(() => !context.stopped),
      Stream.runForEach((message) => handleSdkMessage(context, message)),
    );

  const handleStreamExit = (
    context: ClaudeSessionContext,
    exit: Exit.Exit<void, Error>,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Effect.gen(function* () {
      if (context.stopped) {
        return;
      }

      if (Exit.isFailure(exit)) {
        if (hasPendingUserInterrupt(context) || isClaudeInterruptedCause(exit.cause)) {
          if (context.turnState) {
            yield* completeTurn(
              context,
              "interrupted",
              interruptionMessageFromClaudeCause(exit.cause),
            );
          }
        } else if (isClaudeBenignTerminationCause(exit.cause)) {
          // External SIGTERM/SIGINT is a graceful stop, not a crash; the next message on this thread pays a full resume replay, so log it.
          yield* Effect.logInfo("claude.session.benign_termination", {
            threadId: context.session.threadId,
            hadActiveTurn: context.turnState !== undefined,
            detail: messageFromClaudeStreamCause(exit.cause, "Claude runtime terminated."),
          });
          if (context.turnState) {
            yield* completeTurn(context, "interrupted", CLAUDE_BENIGN_TERMINATION_MESSAGE);
          }
        } else {
          const message = messageFromClaudeStreamCause(exit.cause, "Claude runtime stream failed.");
          if (isStartupLoginExpired(context, message)) {
            yield* failStartupLoginExpired(context);
            return;
          }
          if (isClaudeMissingResumeConversationCause(exit.cause)) {
            // The SDK can accept a resumed query and report the missing conversation only after queueing; drop dead ids so the cursor has no `resume`.
            context.resumeSessionId = undefined;
            context.lastAssistantUuid = undefined;
            if (context.trackedTasks.size > 0) {
              context.trackedTasks.clear();
              yield* emitTrackedTasksUpdated(context, {
                rawPayload: { source: "claude.stale-resume-invalidated" },
              });
            }
            yield* Effect.logWarning("claude.session.stale_resume_invalidated", {
              threadId: context.session.threadId,
              detail: message,
            });
          }
          yield* emitRuntimeError(context, message, Cause.pretty(exit.cause));
          yield* completeTurn(context, "failed", message);
        }
      } else if (context.turnState) {
        yield* completeTurn(context, "interrupted", "Claude runtime stream ended.");
      }

      if (stopSessionInternal) {
        yield* stopSessionInternal(context, {
          emitExitEvent: true,
        });
      }
    });

  return {
    bindStopSessionInternal,
    runSdkStream,
    handleStreamExit,
  };
}

export type ClaudeAdapterEventHandling = ReturnType<typeof createClaudeAdapterEventHandling>;
