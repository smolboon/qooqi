import type {
  SDKControlGetContextUsageResponse,
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type ApprovalRequestId,
  type ProviderApprovalDecision,
  type ProviderRuntimeTurnStatus,
  RuntimeTaskId,
  type RuntimeTaskListItem,
  type ThreadId,
  type ThreadTokenUsageSnapshot,
  TurnId,
} from "@qooqi/contracts";
import { nonEmptyTrimmed } from "@qooqi/shared/text";
import {
  Deferred,
  type Duration,
  Effect,
  Exit,
  FileSystem,
  Fiber,
  Option,
  Random,
  type Scope,
} from "effect";

import { cancelAgentGatewayTurn } from "../agentGateway/sessionLease.ts";
import { invalidateHotSessionPrediction } from "../composerPrediction/hotSessionPredictions.ts";
import { claudeCacheForModel } from "./claudeCacheObservation.ts";
import { readClaudeMonitorEvents } from "./claudeMonitorEvents.ts";
import { ClaudeRequestUsage } from "./claudeRequestUsage.ts";
import { claudeTurnResultUsage } from "./claudeResultUsage.ts";
import { claudeTrackedTasksPayload, normalizeClaudeTodoTasks } from "./claudeTaskTracker.ts";
import {
  decideClaudeContextUsageWarnings,
  maxClaudeContextWindowFromModelUsage,
  mergeClaudeTokenUsageSnapshot,
  normalizeClaudeTokenUsage,
  resolveClaudeApiModelIdContextWindowMaxTokens,
  resolveEffectiveClaudeContextWindow,
  snapshotFromClaudeContextUsage,
} from "./claudeTokenUsage.ts";
import {
  claudeWorkflowRuntimeSnapshots,
  collectClaudeWorkflowRuntime,
  makeClaudeWorkflowRuntimeState,
} from "./claudeWorkflowRuntime.ts";
import { positiveFiniteNumber } from "./tokenUsage.ts";
import { usageLimitResetAt } from "./usageLimit.ts";
import {
  CLAUDE_CONTEXT_USAGE_TIMEOUT_MS,
  CLAUDE_STEER_BACKGROUND_TIMEOUT,
  CLAUDE_TURN_BOUNDARY_LIMIT,
  PROVIDER,
  WORKFLOW_AGENTS_PROGRESS_DESCRIPTION,
  asCanonicalTurnId,
  asRuntimeItemId,
  asRuntimeRequestId,
  canCompactInBackground,
  classifyToolItemType,
  claudeEffectiveContextBudget,
  claudeResultLegUsage,
  claudeTaskTurnStatus,
  exitPlanCaptureKey,
  extractAssistantTextBlocks,
  findInFlightTool,
  hasDurableClaudeSessionId,
  invalidateClaudeCache,
  makeEventStamp,
  nativeProviderRefs,
  nowIso,
  pendingBelongsToSettlementScope,
  remapAnswersToClaudeQuestionText,
  resolveSubagentToolUseId,
  sdkNativeMethod,
  subagentLauncherContext,
  subagentRootContext,
  subagentRunForTask,
  summarizeToolRequest,
  titleForTool,
  toolInputFingerprint,
  toolLifecycleEventData,
  toError,
  toMessage,
  withoutProcessedTokenTotal,
} from "./claudeAdapterHelpers.ts";
import type {
  AssistantTextBlockState,
  ClaudeSessionContext,
  ClaudeSubagentRun,
  ClaudeTurnState,
  EmitClaudeRuntimeErrorFn,
  EmitClaudeRuntimeWarningFn,
  OfferClaudeRuntimeEventFn,
  PendingApproval,
  PendingInteractionSettlementScope,
  PendingUserInput,
  PendingUserInputResult,
  ToolInFlight,
} from "./claudeAdapterTypes.ts";

export interface ClaudeAdapterEventSupportDeps {
  readonly adapterScope: Scope.Scope;
  readonly fileSystem: FileSystem.FileSystem;
  readonly sessions: Map<ThreadId, ClaudeSessionContext>;
  readonly workflowRuntimePollInterval: Duration.Duration;
  readonly offerRuntimeEvent: OfferClaudeRuntimeEventFn;
  readonly emitRuntimeError: EmitClaudeRuntimeErrorFn;
  readonly emitRuntimeWarning: EmitClaudeRuntimeWarningFn;
}

export function updateResumeCursor(
  context: ClaudeSessionContext,
  updatedAt?: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const timestamp = updatedAt ?? (yield* nowIso);
    const threadId = context.session.threadId;
    if (!threadId) return;

    const resumeCursor = {
      ...(context.cacheObservation ? { claudeCache: context.cacheObservation } : {}),
      threadId,
      ...(context.resumeSessionId ? { resume: context.resumeSessionId } : {}),
      ...(context.lastAssistantUuid ? { resumeSessionAt: context.lastAssistantUuid } : {}),
      ...(context.exciseToAssistantUuid
        ? { exciseToAssistantUuid: context.exciseToAssistantUuid }
        : {}),
      ...(context.turnBoundaries.length > 0 ? { turnBoundaries: [...context.turnBoundaries] } : {}),
      turnCount: (context.resumedTurnCount ?? 0) + context.turns.length,
      ...(context.trackedTasks.size > 0
        ? { trackedTasks: Array.from(context.trackedTasks.values()) }
        : {}),
      ...(context.processedTokenBaselineKnown
        ? { processedTokenTotal: context.processedTokenTotal, tokenAccountingVersion: 1 }
        : {}),
    };

    context.session = {
      ...context.session,
      resumeCursor,
      updatedAt: timestamp,
    };
  });
}

export function ensureAssistantTextBlock(
  context: ClaudeSessionContext,
  blockIndex: number,
  options?: {
    readonly fallbackText?: string;
    readonly streamClosed?: boolean;
  },
): Effect.Effect<
  | {
      readonly blockIndex: number;
      readonly block: AssistantTextBlockState;
    }
  | undefined
> {
  return Effect.gen(function* () {
    const turnState = context.turnState;
    if (!turnState) {
      return undefined;
    }

    const existing = turnState.assistantTextBlocks.get(blockIndex);
    if (existing && !existing.completionEmitted) {
      if (existing.fallbackText.length === 0 && options?.fallbackText) {
        existing.fallbackText = options.fallbackText;
      }
      if (options?.streamClosed) {
        existing.streamClosed = true;
      }
      return { blockIndex, block: existing };
    }

    const block: AssistantTextBlockState = {
      itemId: yield* Random.nextUUIDv4,
      blockIndex,
      emittedTextDelta: false,
      fallbackText: options?.fallbackText ?? "",
      streamClosed: options?.streamClosed ?? false,
      completionEmitted: false,
    };
    turnState.assistantTextBlocks.set(blockIndex, block);
    turnState.assistantTextBlockOrder.push(block);
    return { blockIndex, block };
  });
}

function createSyntheticAssistantTextBlock(
  context: ClaudeSessionContext,
  fallbackText: string,
): Effect.Effect<
  | {
      readonly blockIndex: number;
      readonly block: AssistantTextBlockState;
    }
  | undefined
> {
  return Effect.gen(function* () {
    const turnState = context.turnState;
    if (!turnState) {
      return undefined;
    }

    const blockIndex = turnState.nextSyntheticAssistantBlockIndex;
    turnState.nextSyntheticAssistantBlockIndex -= 1;
    return yield* ensureAssistantTextBlock(context, blockIndex, {
      fallbackText,
      streamClosed: true,
    });
  });
}

export function readClaudeContextUsage(
  context: ClaudeSessionContext,
): Effect.Effect<SDKControlGetContextUsageResponse | undefined> {
  if (!context.contextUsageControlEnabled) {
    return Effect.succeed(undefined);
  }
  return Effect.tryPromise({
    try: () => context.query.getContextUsage({ detail: "summary" }),
    catch: (cause) => toError(cause, "Failed to read Claude context usage."),
  }).pipe(
    Effect.timeoutOption(CLAUDE_CONTEXT_USAGE_TIMEOUT_MS),
    Effect.map(
      Option.match({
        onNone: () => {
          // A missing control response otherwise blocks every future turn.
          context.contextUsageControlEnabled = false;
          return undefined;
        },
        onSome: (usage) => usage,
      }),
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  );
}

// Unrecognized kinds are Claude's bookkeeping or newer features; log them, not the transcript, where they would split the streamed reply.
export function warnUnhandledSdkKind(
  context: ClaudeSessionContext,
  kind: string,
  message: string,
  _detail: unknown,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (context.warnedUnhandledSdkKinds.has(kind)) {
      return;
    }
    context.warnedUnhandledSdkKinds.add(kind);
    yield* Effect.logWarning("claude.sdk.unhandled_kind", { kind, message });
  });
}

export function ensureSubagentRun(
  context: ClaudeSessionContext,
  toolUseId: string,
): ClaudeSubagentRun {
  const existing = context.subagentRuns.get(toolUseId);
  if (existing) {
    return existing;
  }
  const previous = context.subagentRunHistory.get(toolUseId);
  if (previous) {
    context.subagentRunHistory.delete(toolUseId);
    context.subagentRunHistory.set(toolUseId, previous);
    context.subagentRuns.set(toolUseId, previous);
    return previous;
  }
  const ownerToolUseId = context.subagentToolOwners.get(toolUseId);
  const launcher =
    (ownerToolUseId !== undefined
      ? context.subagentRunHistory.get(ownerToolUseId)?.context
      : undefined) ?? context;
  const launchTool = findInFlightTool(launcher, toolUseId);
  const run: ClaudeSubagentRun = {
    toolUseId,
    taskId: undefined,
    ownerToolUseId,
    background: launchTool?.input.run_in_background === true,
    launchTurnId: launcher.turnState?.turnId,
    launchTool,
    lastBrief: undefined,
    reportedModel: undefined,
    title:
      typeof launchTool?.input.description === "string"
        ? nonEmptyTrimmed(launchTool.input.description)
        : undefined,
    context: {
      session: context.session,
      commandDiscoveryKey: context.commandDiscoveryKey,
      accountDiscoveryKey: context.accountDiscoveryKey,
      ...(context.lifecycleGeneration === undefined
        ? {}
        : { lifecycleGeneration: context.lifecycleGeneration }),
      promptQueue: context.promptQueue,
      query: context.query,
      artifactsEnabled: context.artifactsEnabled,
      processOwner: context.processOwner,
      cacheProcessId: context.cacheProcessId,
      stoppedSignal: context.stoppedSignal,
      pendingCompactionPreparations: new Set(),
      streamFiber: undefined,
      startedAt: context.startedAt,
      basePermissionMode: context.basePermissionMode,
      spawnPermissionMode: context.spawnPermissionMode,
      firstTurnSpawnModeAuthoritative: false,
      lastInteractionMode: undefined,
      currentApiModelId: undefined,
      resumeSessionId: undefined,
      pendingApprovals: new Map(),
      approvalsAlwaysAllowedForSession: false,
      pendingUserInputs: new Map(),
      turns: [],
      inFlightTools: new Map(),
      trackedTasks: new Map(),
      turnState: undefined,
      lastTurnId: undefined,
      lastCompletedTurnStatus: undefined,
      interruptRequestedTurnId: undefined,
      lastKnownContextWindow: context.lastKnownContextWindow,
      currentAutoCompactWindow: context.currentAutoCompactWindow,
      currentAlwaysThinkingEnabled: undefined,
      currentEffort: context.currentEffort,
      currentUltracode: context.currentUltracode,
      currentFastMode: context.currentFastMode,
      lastKnownAutoCompactThreshold: context.lastKnownAutoCompactThreshold,
      contextUsageControlEnabled: false,
      lastKnownTokenUsage: undefined,
      tokenUsageState: "current",
      compactionMessageId: undefined,
      processedTokenTotal: 0,
      processedTokenTurnBaseline: 0,
      processedTokenResultBaseline: 0,
      processedTokenBaselineKnown: true,
      requestUsage: new ClaudeRequestUsage(),
      lastResultUuid: undefined,
      lastFastModeSignature: undefined,
      lastAssistantUuid: undefined,
      exciseToAssistantUuid: undefined,
      turnBoundaries: [],
      lastThreadStartedId: undefined,
      rerouteOriginalApiModelId: undefined,
      emittedContextUsageWarnings: new Set(),
      stopped: false,
      warnedUnhandledSdkKinds: context.warnedUnhandledSdkKinds,
      subagentRuns: new Map(),
      pendingSubagentSteers: new Map(),
      pendingSubagentStops: new Set(),
      knownBackgroundTaskIds: new Set(),
      taskTurnIds: new Map(),
      terminalTaskIds: new Set(),
      foregroundTasks: new Map(),
      pendingSteers: new Map(),
      turnEndSettledTaskIds: new Set(),
      settledSubagentToolUseIds: new Map(),
      subagentToolOwners: new Map(),
      subagentRunHistory: new Map(),
      subagentToolUseIdByTaskId: new Map(),
      subagentToolUseIdAliases: new Map(),
      subagentTaskOwners: new Map(),
      liveWorkflowTaskIds: new Set(),
      knownWorkflowTaskIds: new Set(),
      workflowTaskIdByMemberTaskId: new Map(),
      workflowRuntimePollers: new Map(),
      workflowAgentLabels: new Map(),
      workflowRuntimeStates: new Map(),
      subagentRefs: {
        providerThreadId: toolUseId,
        providerParentThreadId: context.session.threadId,
      },
      subagentRoot: context,
    },
  };
  context.subagentRuns.set(toolUseId, run);
  context.subagentRunHistory.set(toolUseId, run);
  return run;
}

export function resolveTaskEventOwner(
  root: ClaudeSessionContext,
  taskId: string,
  toolUseId?: string,
): { readonly target: ClaudeSessionContext; readonly run?: ClaudeSubagentRun } {
  const subagentToolUseId =
    root.subagentToolUseIdByTaskId.get(taskId) ??
    (toolUseId !== undefined ? resolveSubagentToolUseId(root, toolUseId) : undefined);
  const run =
    subagentToolUseId !== undefined ? root.subagentRunHistory.get(subagentToolUseId) : undefined;
  if (run) {
    return { target: subagentLauncherContext(root, run), run };
  }
  const ownerToolUseId =
    root.subagentTaskOwners.get(taskId) ??
    (toolUseId !== undefined ? root.subagentToolOwners.get(toolUseId) : undefined);
  const owner =
    ownerToolUseId !== undefined ? root.subagentRunHistory.get(ownerToolUseId) : undefined;
  return { target: owner?.context ?? root };
}

export function resolveBackgroundTaskOwner(
  root: ClaudeSessionContext,
  task: {
    readonly task_id: string;
    readonly description: string;
    readonly parent_task_id?: string;
  },
): ClaudeSessionContext {
  const known = resolveTaskEventOwner(root, task.task_id);
  if (known.run || known.target !== root) {
    return known.target;
  }
  const parentTaskId = typeof task.parent_task_id === "string" ? task.parent_task_id.trim() : "";
  if (parentTaskId.length > 0) {
    const parentToolUseId = root.subagentToolUseIdByTaskId.get(parentTaskId);
    const parentRun =
      parentToolUseId !== undefined ? root.subagentRunHistory.get(parentToolUseId) : undefined;
    if (parentRun) {
      return parentRun.context;
    }
  }
  const description = task.description.trim();
  if (description.length === 0) {
    return root;
  }
  const launchedBy = (context: ClaudeSessionContext) =>
    Array.from(context.inFlightTools.values()).some((tool) => {
      const toolDescription =
        typeof tool.input.description === "string" ? tool.input.description.trim() : "";
      const toolCommand = typeof tool.input.command === "string" ? tool.input.command.trim() : "";
      return toolDescription === description || toolCommand === description;
    });
  if (launchedBy(root)) {
    return root;
  }
  for (const run of root.subagentRuns.values()) {
    if (launchedBy(run.context)) {
      return run.context;
    }
  }
  return root;
}

export function cancelPendingTurnRetry(
  context: ClaudeSessionContext,
  turnId?: TurnId,
  options?: { readonly preserveCredentialRefresh: true },
): Effect.Effect<boolean> {
  return Effect.suspend(() => {
    const pending = context.pendingTurnRetry;
    if (
      !pending ||
      (turnId !== undefined && pending.turnId !== turnId) ||
      (options?.preserveCredentialRefresh && pending.steersWaitingForRefresh !== undefined)
    ) {
      return Effect.succeed(false);
    }
    context.pendingTurnRetry = undefined;
    return (pending.fiber ? Fiber.interrupt(pending.fiber) : Effect.void).pipe(Effect.as(true));
  });
}

export function stopWorkflowRuntimePoller(
  context: ClaudeSessionContext,
  taskId: string,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    context.workflowAgentLabels.delete(taskId);
    // A terminal task_updated stops the poller before task_notification backfills effort, so state survives teardown and is dropped there.
    const fiber = context.workflowRuntimePollers.get(taskId);
    if (!fiber) {
      return;
    }
    context.workflowRuntimePollers.delete(taskId);
    yield* Fiber.interrupt(fiber);
  });
}

export function createClaudeAdapterEventSupport(deps: ClaudeAdapterEventSupportDeps) {
  const { offerRuntimeEvent, emitRuntimeError, emitRuntimeWarning } = deps;

  const completeAssistantTextBlock = (
    context: ClaudeSessionContext,
    block: AssistantTextBlockState,
    options?: {
      readonly force?: boolean;
      readonly rawMethod?: string;
      readonly rawPayload?: unknown;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      if (!turnState || block.completionEmitted) {
        return;
      }

      if (!options?.force && !block.streamClosed) {
        return;
      }

      if (!block.emittedTextDelta && block.fallbackText.length > 0) {
        const deltaStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "content.delta",
          eventId: deltaStamp.eventId,
          provider: PROVIDER,
          createdAt: deltaStamp.createdAt,
          threadId: context.session.threadId,
          turnId: turnState.turnId,
          itemId: asRuntimeItemId(block.itemId),
          payload: {
            streamKind: "assistant_text",
            delta: block.fallbackText,
          },
          providerRefs: nativeProviderRefs(context),
          ...(options?.rawMethod || options?.rawPayload
            ? {
                raw: {
                  source: "claude.sdk.message" as const,
                  ...(options.rawMethod ? { method: options.rawMethod } : {}),
                  payload: {},
                },
              }
            : {}),
        });
      }

      block.completionEmitted = true;
      if (turnState.assistantTextBlocks.get(block.blockIndex) === block) {
        turnState.assistantTextBlocks.delete(block.blockIndex);
      }

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(context, {
        type: "item.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        itemId: asRuntimeItemId(block.itemId),
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        payload: {
          itemType: "assistant_message",
          status: "completed",
          title: "Assistant message",
          ...(block.fallbackText.length > 0 ? { detail: block.fallbackText } : {}),
        },
        providerRefs: nativeProviderRefs(context),
        ...(options?.rawMethod || options?.rawPayload
          ? {
              raw: {
                source: "claude.sdk.message" as const,
                ...(options.rawMethod ? { method: options.rawMethod } : {}),
                payload: options?.rawPayload,
              },
            }
          : {}),
      });
    });

  const backfillAssistantTextBlocksFromSnapshot = (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      if (!turnState) {
        return;
      }

      const snapshotTextBlocks = extractAssistantTextBlocks(message);
      if (snapshotTextBlocks.length === 0) {
        return;
      }

      // Align only the current API message's blocks: from 0 would collide with earlier blocks in the turn and drop this snapshot's text.
      const orderedBlocks = turnState.assistantTextBlockOrder
        .slice(turnState.assistantMessageBlockBase)
        .map((block) => ({
          blockIndex: block.blockIndex,
          block,
        }));

      for (const [position, text] of snapshotTextBlocks.entries()) {
        const existingEntry = orderedBlocks[position];
        const entry =
          existingEntry ??
          (yield* createSyntheticAssistantTextBlock(context, text).pipe(
            Effect.map((created) => {
              if (!created) {
                return undefined;
              }
              orderedBlocks.push(created);
              return created;
            }),
          ));
        if (!entry) {
          continue;
        }

        if (entry.block.fallbackText.length === 0) {
          entry.block.fallbackText = text;
        }

        if (entry.block.streamClosed && !entry.block.completionEmitted) {
          yield* completeAssistantTextBlock(context, entry.block, {
            rawMethod: "claude/assistant",
            rawPayload: message,
          });
        }
      }

      // Without stream events there is no message_start to advance the base,
      // so move it past this snapshot's blocks once they are settled.
      turnState.assistantMessageBlockBase = turnState.assistantTextBlockOrder.length;
    });

  const ensureThreadId = (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (typeof message.session_id !== "string" || message.session_id.length === 0) {
        return;
      }
      if (!hasDurableClaudeSessionId(message)) {
        return;
      }
      const nextThreadId = message.session_id;
      if (
        context.cacheObservation?.nativeSessionId !== undefined &&
        context.cacheObservation.nativeSessionId !== nextThreadId
      ) {
        invalidateClaudeCache(context);
      }
      context.resumeSessionId = message.session_id;
      yield* updateResumeCursor(context);

      if (context.lastThreadStartedId !== nextThreadId) {
        delete context.resultUsageBaseline;
        context.lastThreadStartedId = nextThreadId;
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "thread.started",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          payload: {
            providerThreadId: nextThreadId,
          },
          providerRefs: {},
          raw: {
            source: "claude.sdk.message",
            method: "claude/thread/started",
            payload: {
              session_id: message.session_id,
            },
          },
        });
      }
    });

  // Claude reports only the compact boundary, so publish the progress row the
  // transcript shows while native compaction is still running.
  const emitCompactionProgress = (
    context: ClaudeSessionContext,
    turnState = context.turnState,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!turnState || turnState.compactionInProgress) return;
      turnState.compactionInProgress = true;
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(context, {
        type: "item.updated",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        turnId: asCanonicalTurnId(turnState.turnId),
        itemId: asRuntimeItemId(`claude-compaction-${turnState.turnId}`),
        payload: {
          itemType: "context_compaction",
          status: "inProgress",
          title: "Compacting context",
        },
        providerRefs: nativeProviderRefs(context),
      });
    });

  const emitFailedCompactionProgress = (
    context: ClaudeSessionContext,
    turnState: ClaudeTurnState,
  ) =>
    Effect.gen(function* () {
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(context, {
        type: "item.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        turnId: asCanonicalTurnId(turnState.turnId),
        itemId: asRuntimeItemId(`claude-compaction-${turnState.turnId}`),
        payload: {
          itemType: "context_compaction",
          status: "failed",
          title: "Context compaction failed",
        },
        providerRefs: nativeProviderRefs(context),
      });
    });

  const cancelReservedCompaction = (
    context: ClaudeSessionContext,
    turnState: ClaudeTurnState,
    publication: Fiber.Fiber<void>,
  ) =>
    Effect.gen(function* () {
      if (context.turnState !== turnState) return;
      const stamp = yield* makeEventStamp();
      context.turnState = undefined;
      context.session = {
        ...context.session,
        status: context.stopped ? context.session.status : "ready",
        activeTurnId: undefined,
        updatedAt: stamp.createdAt,
      };
      const publicationFinished = Deferred.makeUnsafe<void>();
      context.pendingCompactionPublication = publicationFinished;
      context.pendingDispatches = (context.pendingDispatches ?? 0) + 1;
      yield* Fiber.join(publication).pipe(
        Effect.andThen(emitFailedCompactionProgress(context, turnState)),
        Effect.andThen(
          offerRuntimeEvent(context, {
            type: "turn.completed",
            eventId: stamp.eventId,
            provider: PROVIDER,
            createdAt: stamp.createdAt,
            threadId: context.session.threadId,
            turnId: turnState.turnId,
            payload: {
              state: "interrupted",
              contextCompacted: false,
              errorMessage: "Compaction cancelled before dispatch.",
            },
            providerRefs: nativeProviderRefs(context),
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            delete context.pendingCompactionPublication;
            context.pendingDispatches = (context.pendingDispatches ?? 1) - 1;
            yield* Deferred.succeed(publicationFinished, undefined);
          }),
        ),
        Effect.forkIn(deps.adapterScope),
      );
    });

  const maybeEmitContextUsageWarning = (
    context: ClaudeSessionContext,
    rawUsage: Record<string, unknown>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const warnings = decideClaudeContextUsageWarnings(
        rawUsage,
        claudeEffectiveContextBudget(context),
        context.emittedContextUsageWarnings,
      );
      if (!warnings) {
        return;
      }

      for (const warning of [warnings.first, warnings.second]) {
        if (!warning) continue;
        context.emittedContextUsageWarnings.add(warning.key);
        if (warning.key === "uncached-ingestion") {
          yield* Effect.logInfo("claude.context.uncached_ingestion", {
            message: warning.message,
          });
          continue;
        }
        yield* emitRuntimeWarning(context, warning.message);
      }
    });

  const emitClaudeCacheObservation = (context: ClaudeSessionContext): Effect.Effect<void> =>
    Effect.gen(function* () {
      const claudeCache = context.cacheObservation;
      if (
        !claudeCache ||
        context.stopped ||
        deps.sessions.get(context.session.threadId) !== context
      )
        return;
      const usedTokens = context.lastKnownTokenUsage?.usedTokens ?? claudeCache.contextTokens;
      if (usedTokens === undefined) return;
      const usage = { ...context.lastKnownTokenUsage, usedTokens, claudeCache };
      context.lastKnownTokenUsage = usage;
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(context, {
        type: "thread.token-usage.updated",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: { usage },
        providerRefs: nativeProviderRefs(context),
      });
    });

  const emitProposedPlanCompleted = (
    context: ClaudeSessionContext,
    input: {
      readonly planMarkdown: string;
      readonly toolUseId?: string | undefined;
      readonly rawSource: "claude.sdk.message" | "claude.sdk.permission";
      readonly rawMethod: string;
      readonly rawPayload: unknown;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      const planMarkdown = input.planMarkdown.trim();
      if (!turnState || planMarkdown.length === 0) {
        return;
      }

      const captureKey = exitPlanCaptureKey({
        toolUseId: input.toolUseId,
        planMarkdown,
      });
      if (turnState.capturedProposedPlanKeys.has(captureKey)) {
        return;
      }
      turnState.capturedProposedPlanKeys.add(captureKey);

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(context, {
        type: "turn.proposed.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        payload: {
          planMarkdown,
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: input.toolUseId,
        }),
        raw: {
          source: input.rawSource,
          method: input.rawMethod,
          payload: input.rawPayload,
        },
      });
    });

  const emitTodoTasksUpdated = (
    context: ClaudeSessionContext,
    input: {
      readonly tasksPayload: { readonly tasks: ReadonlyArray<RuntimeTaskListItem> } | null;
      readonly toolUseId?: string | undefined;
      readonly rawMethod: string;
      readonly rawPayload: unknown;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      if (!turnState) {
        return;
      }

      const tasksPayload = input.tasksPayload;
      if (!tasksPayload) {
        return;
      }

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(context, {
        type: "turn.tasks.updated",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        payload: tasksPayload,
        providerRefs: nativeProviderRefs(context, {
          providerItemId: input.toolUseId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: input.rawMethod,
          payload: input.rawPayload,
        },
      });
    });

  const emitTrackedTasksUpdated = (
    context: ClaudeSessionContext,
    input: {
      readonly toolUseId?: string | undefined;
      readonly rawPayload: unknown;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      if (!turnState) {
        return;
      }

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(context, {
        type: "turn.tasks.updated",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        payload: claudeTrackedTasksPayload(context.trackedTasks),
        providerRefs: nativeProviderRefs(context, {
          providerItemId: input.toolUseId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user/task-result",
          payload: input.rawPayload,
        },
      });
    });

  const settlePendingApproval = (
    context: ClaudeSessionContext,
    requestId: ApprovalRequestId,
    pending: PendingApproval,
    decision: ProviderApprovalDecision,
  ): Effect.Effect<ProviderApprovalDecision> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const ownsSettlement = yield* Effect.sync(() => {
          if (context.pendingApprovals.get(requestId) !== pending) {
            return false;
          }
          if (pending.settlementStarted) {
            return false;
          }
          pending.settlementStarted = true;
          return true;
        });
        if (!ownsSettlement) {
          return yield* Deferred.await(pending.settled);
        }

        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "request.resolved",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(pending.turnId ? { turnId: pending.turnId } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType: pending.requestType,
            decision,
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: pending.providerItemId,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/decision",
            payload: { decision },
          },
        });
        context.pendingApprovals.delete(requestId);
        yield* Deferred.succeed(pending.decision, decision);
        yield* Deferred.succeed(pending.settled, decision);
        return decision;
      }),
    );

  const settlePendingUserInput = (
    context: ClaudeSessionContext,
    requestId: ApprovalRequestId,
    pending: PendingUserInput,
    result: PendingUserInputResult,
  ): Effect.Effect<PendingUserInputResult> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const ownsSettlement = yield* Effect.sync(() => {
          if (context.pendingUserInputs.get(requestId) !== pending) {
            return false;
          }
          if (pending.settlementStarted) {
            return false;
          }
          pending.settlementStarted = true;
          return true;
        });
        if (!ownsSettlement) {
          return yield* Deferred.await(pending.settled);
        }

        const answers = remapAnswersToClaudeQuestionText(pending.questions, result.answers);
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "user-input.resolved",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(pending.turnId ? { turnId: pending.turnId } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { answers },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: pending.providerItemId,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/AskUserQuestion/resolved",
            payload: { answers, cancelled: result.cancelled },
          },
        });
        context.pendingUserInputs.delete(requestId);
        yield* Deferred.succeed(pending.result, result);
        yield* Deferred.succeed(pending.settled, result);
        return result;
      }),
    );

  const settlePendingHumanInteractions = (
    context: ClaudeSessionContext,
    scope: PendingInteractionSettlementScope,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const [requestId, pending] of context.pendingApprovals) {
        if (!pendingBelongsToSettlementScope(context, pending, scope)) {
          continue;
        }
        yield* settlePendingApproval(context, requestId, pending, "cancel");
      }
      for (const [requestId, pending] of context.pendingUserInputs) {
        if (!pendingBelongsToSettlementScope(context, pending, scope)) {
          continue;
        }
        yield* settlePendingUserInput(context, requestId, pending, {
          answers: {},
          cancelled: true,
        });
      }
    });

  const settlePendingHumanInteractionsForAgent = (
    context: ClaudeSessionContext,
    agentId: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const [requestId, pending] of context.pendingApprovals) {
        if (pending.agentId === agentId) {
          yield* settlePendingApproval(context, requestId, pending, "cancel");
        }
      }
      for (const [requestId, pending] of context.pendingUserInputs) {
        if (pending.agentId === agentId) {
          yield* settlePendingUserInput(context, requestId, pending, {
            answers: {},
            cancelled: true,
          });
        }
      }
    });

  // The CLI may send no terminal message for a foreground task (e.g. a usage-limit failure); a task left live blocks handoff and the idle stop.
  const settleForegroundTasksAtTurnEnd = (
    root: ClaudeSessionContext,
    status: ProviderRuntimeTurnStatus,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turnStatus =
        status === "completed" ? "completed" : status === "failed" ? "failed" : "stopped";
      for (const [taskId, toolUseId] of Array.from(root.foregroundTasks)) {
        root.foregroundTasks.delete(taskId);
        const run = toolUseId !== undefined ? root.subagentRunHistory.get(toolUseId) : undefined;
        if (run?.background === true || root.knownBackgroundTaskIds.has(taskId)) {
          continue;
        }
        const settledStatus =
          (toolUseId !== undefined ? root.settledSubagentToolUseIds.get(toolUseId) : undefined) ??
          turnStatus;
        root.terminalTaskIds.add(taskId);
        root.turnEndSettledTaskIds.add(taskId);
        yield* settlePendingHumanInteractionsForAgent(root, taskId);
        const turnId = root.taskTurnIds.get(taskId);
        root.taskTurnIds.delete(taskId);
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(root, {
          type: "task.completed",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: root.session.threadId,
          ...(turnId !== undefined ? { turnId } : {}),
          payload: {
            taskId: RuntimeTaskId.makeUnsafe(taskId),
            status: settledStatus,
            ...(toolUseId !== undefined ? { toolUseId } : {}),
          },
          providerRefs: nativeProviderRefs(root),
        });
      }
    });

  const dropPendingSubagentSteers = (
    root: ClaudeSessionContext,
    run: ClaudeSubagentRun,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pending = root.pendingSubagentSteers.get(run.toolUseId);
      root.pendingSubagentSteers.delete(run.toolUseId);
      if (!pending || pending.length === 0) {
        return;
      }
      const undelivered = pending.join("\n\n");
      yield* emitRuntimeWarning(
        run.context,
        "Message not delivered: the subagent finished before its next step, so it never read your message.",
        { reason: "subagent-steer-undelivered", undeliveredMessage: undelivered },
      );
    });

  const settleSubagentRun = (
    root: ClaudeSessionContext,
    run: ClaudeSubagentRun,
    status: "completed" | "failed" | "stopped",
    errorMessage?: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (root.subagentRuns.get(run.toolUseId) !== run) {
        return;
      }
      yield* dropPendingSubagentSteers(root, run);
      root.subagentRuns.delete(run.toolUseId);
      if (run.taskId !== undefined) root.terminalTaskIds.add(run.taskId);
      root.pendingSubagentStops.delete(run.toolUseId);
      root.settledSubagentToolUseIds.set(run.toolUseId, status);
      if (run.context.turnState) {
        yield* completeTurn(run.context, claudeTaskTurnStatus(status), errorMessage);
      }
    });

  const completeTurn = (
    context: ClaudeSessionContext,
    status: ProviderRuntimeTurnStatus,
    errorMessage?: string,
    result?: SDKResultMessage,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      context.pendingSteers.clear();
      // Agent callbacks stay actionable until the task has provider-terminal evidence or the session stops; membership messages may race it.
      if (context.turnState) {
        yield* settlePendingHumanInteractions(context, {
          type: "foregroundTurn",
          turnId: context.turnState.turnId,
        });
      }

      // The first result after a resume may carry restored totals, so it only becomes the baseline.
      const resultUsageUnattributable =
        result !== undefined &&
        context.resultUsageBaseline === undefined &&
        context.resultUsageMayIncludeResumedTotals === true;
      const turnResultUsage =
        result && !resultUsageUnattributable
          ? claudeTurnResultUsage(result, context.resultUsageBaseline)
          : undefined;
      if (result) {
        context.resultUsageBaseline = result;
        context.resultUsageMayIncludeResumedTotals = false;
      }
      const liveContextUsage = yield* readClaudeContextUsage(context);
      const resultContextWindow = maxClaudeContextWindowFromModelUsage(result?.modelUsage);
      const liveRawContextWindow = positiveFiniteNumber(liveContextUsage?.rawMaxTokens);
      const effectiveContextWindow =
        liveRawContextWindow ??
        resolveEffectiveClaudeContextWindow({
          reportedContextWindow: resultContextWindow,
          lastKnownContextWindow: context.lastKnownContextWindow,
        });
      if (effectiveContextWindow !== undefined) {
        context.lastKnownContextWindow = effectiveContextWindow;
      }
      const liveAutoCompactThreshold = positiveFiniteNumber(liveContextUsage?.autoCompactThreshold);
      if (liveAutoCompactThreshold !== undefined) {
        context.lastKnownAutoCompactThreshold = liveAutoCompactThreshold;
      }

      const {
        snapshot: accumulatedSnapshot,
        processedTokens: resultProcessedTokens,
        cacheReadTokens: resultCacheReadTokens,
      } = claudeResultLegUsage(context, result);
      const retriedLegs = context.turnState?.retriedLegs;
      const resultCarried = result !== undefined && result === retriedLegs?.lastResult;
      if (resultProcessedTokens !== undefined && !resultCarried) {
        const reconciledTotal =
          context.processedTokenResultBaseline +
          (retriedLegs?.processedTokens ?? 0) +
          resultProcessedTokens;
        context.processedTokenTotal =
          status === "completed"
            ? reconciledTotal
            : Math.max(context.processedTokenTotal, reconciledTotal);
      }
      const totalProcessedTokens =
        context.processedTokenTotal > 0 ? context.processedTokenTotal : resultProcessedTokens;
      const accountedAccumulatedSnapshot = accumulatedSnapshot
        ? context.processedTokenBaselineKnown && totalProcessedTokens !== undefined
          ? { ...accumulatedSnapshot, totalProcessedTokens }
          : withoutProcessedTokenTotal(accumulatedSnapshot)
        : undefined;
      const liveSnapshot = liveContextUsage
        ? snapshotFromClaudeContextUsage(
            liveContextUsage,
            context.processedTokenBaselineKnown ? totalProcessedTokens : undefined,
          )
        : undefined;
      const lastGoodUsage = liveSnapshot ?? context.lastKnownTokenUsage;
      const maxTokens = claudeEffectiveContextBudget(context);
      if (context.tokenUsageState === "skip-compaction-call") {
        context.tokenUsageState = "awaiting-fresh-assistant";
      }
      const accountingOnlyUsage =
        context.processedTokenBaselineKnown && totalProcessedTokens !== undefined
          ? { usedTokens: 0, totalProcessedTokens }
          : undefined;
      const mergedUsageSnapshot: ThreadTokenUsageSnapshot | undefined =
        context.tokenUsageState !== "current"
          ? accountingOnlyUsage
          : !context.processedTokenBaselineKnown
            ? (lastGoodUsage ?? accountedAccumulatedSnapshot)
            : lastGoodUsage
              ? mergeClaudeTokenUsageSnapshot(
                  lastGoodUsage,
                  accountedAccumulatedSnapshot,
                  maxTokens,
                )
              : accountedAccumulatedSnapshot;
      // The context merge keeps context size; accounting has its own final value and must not inherit the merge's monotonic provisional maximum.
      let usageSnapshot = mergedUsageSnapshot
        ? {
            ...withoutProcessedTokenTotal(mergedUsageSnapshot),
            ...(context.cacheObservation ? { claudeCache: context.cacheObservation } : {}),
            tokenAccountingVersion: 1 as const,
            ...(context.processedTokenBaselineKnown && totalProcessedTokens !== undefined
              ? { totalProcessedTokens }
              : {}),
          }
        : undefined;
      const mainLoopTokens = Math.max(
        0,
        context.processedTokenTotal -
          (result ? context.processedTokenResultBaseline : context.processedTokenTurnBaseline),
      );
      const mainLoopCacheReadTokens = Math.min(
        mainLoopTokens,
        status === "completed" && resultCacheReadTokens !== undefined
          ? resultCacheReadTokens + (retriedLegs?.cacheReadTokens ?? 0)
          : context.requestUsage.unsettledCacheReadTokens(),
      );
      // A synthetic UI turn may auto-close before its result; carry its usage into the next baseline and quarantine late snapshots.
      context.processedTokenResultBaseline = context.processedTokenTotal;
      context.requestUsage.settleTurn();

      // Restore the selected model so later turns do not silently stay on the heavier fallback.
      const reroutedFrom = context.rerouteOriginalApiModelId;
      if (reroutedFrom !== undefined) {
        const restoreExit = yield* Effect.exit(
          Effect.tryPromise({
            try: () => context.query.setModel(reroutedFrom),
            catch: (cause) => toError(cause, "Failed to restore Claude model after reroute."),
          }),
        );
        if (Exit.isSuccess(restoreExit)) {
          context.rerouteOriginalApiModelId = undefined;
          context.currentApiModelId = reroutedFrom;
          context.cacheObservation = claudeCacheForModel(context.cacheObservation, reroutedFrom);
          if (usageSnapshot && context.cacheObservation) {
            usageSnapshot = { ...usageSnapshot, claudeCache: context.cacheObservation };
            context.lastKnownTokenUsage = usageSnapshot;
          }
          context.lastKnownContextWindow =
            resolveClaudeApiModelIdContextWindowMaxTokens(reroutedFrom);
        }
      }

      // Auto-closing a stale synthetic turn (completed, no result) does not
      // end the CLI's own turn, so its foreground tasks may still be running.
      const settlesForegroundTasks =
        context.subagentRoot === undefined && (result !== undefined || status !== "completed");

      const turnState = context.turnState;
      if (!turnState) {
        if (settlesForegroundTasks) {
          yield* settleForegroundTasksAtTurnEnd(context, status);
        }
        if (usageSnapshot) {
          const usageStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "thread.token-usage.updated",
            eventId: usageStamp.eventId,
            provider: PROVIDER,
            createdAt: usageStamp.createdAt,
            threadId: context.session.threadId,
            payload: {
              usage: usageSnapshot,
            },
            providerRefs: {},
          });
        }

        // Runtime ingestion drops a terminal event with no turn and strands the projection in "running"; the last owned turn is the only fit.
        const settledTurnId = context.lastTurnId;
        if (settledTurnId === undefined) {
          yield* Effect.logWarning("claude turn result arrived with no attributable turn", {
            threadId: context.session.threadId,
            status,
          });
        }
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "turn.completed",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(settledTurnId !== undefined ? { turnId: settledTurnId } : {}),
          payload: {
            state: status,
            ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
            ...(result?.usage ? { usage: result.usage } : {}),
            ...(turnResultUsage ? { modelUsage: turnResultUsage.modelUsage } : {}),
            tokenAccountingVersion: 1,
            mainLoopTokens,
            mainLoopCacheReadTokens,
            ...(typeof result?.total_cost_usd === "number" && !resultUsageUnattributable
              ? { totalCostUsd: turnResultUsage?.totalCostUsd ?? result.total_cost_usd }
              : {}),
            ...(errorMessage ? { errorMessage } : {}),
          },
          providerRefs: {},
        });
        return;
      }

      if (context.interruptRequestedTurnId !== turnState.turnId) {
        yield* cancelAgentGatewayTurn(context.gatewaySessionLease, turnState.turnId);
      }

      for (const [index, tool] of context.inFlightTools.entries()) {
        const abortedSubagentStatus =
          status !== "completed" &&
          (tool.toolName === "Task" || tool.toolName === "Agent") &&
          subagentRootContext(context).subagentRunHistory.get(tool.itemId)?.background !== true
            ? status === "failed"
              ? "failed"
              : "stopped"
            : undefined;
        const toolStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "item.completed",
          eventId: toolStamp.eventId,
          provider: PROVIDER,
          createdAt: toolStamp.createdAt,
          threadId: context.session.threadId,
          turnId: turnState.turnId,
          itemId: asRuntimeItemId(tool.itemId),
          payload: {
            itemType: tool.itemType,
            status: status === "completed" ? "completed" : "failed",
            title: tool.title,
            ...(tool.detail ? { detail: tool.detail } : {}),
            data: toolLifecycleEventData(
              tool,
              abortedSubagentStatus
                ? { agentStates: { [tool.itemId]: { status: abortedSubagentStatus } } }
                : undefined,
            ),
          },
          providerRefs: nativeProviderRefs(context, { providerItemId: tool.itemId }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/result",
            payload: result ?? { status },
          },
        });
        if (tool.itemType === "file_change") {
          context.turnState = {
            ...turnState,
            sawFileChange: true,
          };
        }
        context.inFlightTools.delete(index);
        if (abortedSubagentStatus) {
          const root = subagentRootContext(context);
          const run = root.subagentRuns.get(tool.itemId);
          if (run && !run.background) {
            run.launchTool = tool;
            yield* settleSubagentRun(root, run, abortedSubagentStatus);
          }
        }
      }
      context.inFlightTools.clear();
      if (settlesForegroundTasks) {
        yield* settleForegroundTasksAtTurnEnd(context, status);
      }
      // qooqi_update_plan leaves the last step in_progress: a normal end checks the plan off, an interrupted or failed one keeps unreached steps.
      const qooqiPlanTasks = turnState.qooqiPlanTasks;
      if (status === "completed" && qooqiPlanTasks?.some((task) => task.status !== "completed")) {
        yield* emitTodoTasksUpdated(context, {
          tasksPayload: {
            tasks: qooqiPlanTasks.map(({ task }) => ({ task, status: "completed" as const })),
          },
          rawMethod: "claude/result/qooqi-plan-finished",
          rawPayload: result ?? { status },
        });
      }

      for (const block of turnState.assistantTextBlockOrder) {
        yield* completeAssistantTextBlock(context, block, {
          force: true,
          rawMethod: "claude/result",
          rawPayload: result ?? { status },
        });
      }

      context.turns.push({ id: turnState.turnId });

      if (usageSnapshot) {
        const usageStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "thread.token-usage.updated",
          eventId: usageStamp.eventId,
          provider: PROVIDER,
          createdAt: usageStamp.createdAt,
          threadId: context.session.threadId,
          turnId: turnState.turnId,
          payload: {
            usage: usageSnapshot,
          },
          providerRefs: nativeProviderRefs(context),
        });
      }

      if (status === "completed" && turnState.sawFileChange) {
        const diffStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "turn.diff.updated",
          eventId: diffStamp.eventId,
          provider: PROVIDER,
          createdAt: diffStamp.createdAt,
          threadId: context.session.threadId,
          turnId: turnState.turnId,
          payload: {
            unifiedDiff: "",
          },
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/result",
            payload: result ?? { status },
          },
        });
      }

      if (turnState.compactionInProgress) {
        yield* emitFailedCompactionProgress(context, turnState);
      }

      const stamp = yield* makeEventStamp();
      // Terminal consumers can immediately dispatch another turn, so settle the live session and cursor first, with no mutation after publication.
      if (context.interruptRequestedTurnId === turnState.turnId) {
        context.interruptRequestedTurnId = undefined;
      }
      context.lastInteractionMode = turnState.interactionMode;
      context.lastCompletedTurnStatus = status;
      context.turnState = undefined;
      if (!context.subagentRefs && status !== "completed") {
        invalidateHotSessionPrediction(context.session.threadId);
      }
      context.session = {
        ...context.session,
        status: "ready",
        activeTurnId: undefined,
        updatedAt: stamp.createdAt,
        ...(status === "failed" && errorMessage ? { lastError: errorMessage } : {}),
      };
      // Only a completed turn ends at a self-contained native message; an interrupted one can stop on a tool_use without its result.
      if (status === "completed" && turnState.lastAssistantUuid && context.resumeSessionId) {
        context.turnBoundaries = [
          ...context.turnBoundaries.filter((entry) => entry.turnId !== turnState.turnId),
          {
            turnId: turnState.turnId,
            sessionId: context.resumeSessionId,
            assistantUuid: turnState.lastAssistantUuid,
          },
        ].slice(-CLAUDE_TURN_BOUNDARY_LIMIT);
      }
      yield* updateResumeCursor(context, stamp.createdAt);

      if (
        context.backgroundCompaction &&
        status === "completed" &&
        turnState.compactionSelection &&
        !turnState.nativeCompactionObserved &&
        canCompactInBackground(context) &&
        liveContextUsage?.isAutoCompactEnabled &&
        liveAutoCompactThreshold &&
        turnState.lastAssistantUuid &&
        context.resumeSessionId &&
        result?.session_id === context.resumeSessionId &&
        context.lastAssistantUuid === turnState.lastAssistantUuid
      ) {
        context.backgroundCompaction.selection = turnState.compactionSelection;
        context.backgroundCompaction.job.observe({
          sourceId: context.resumeSessionId,
          assistantUuid: turnState.lastAssistantUuid,
          used: liveContextUsage.totalTokens,
          threshold: liveAutoCompactThreshold,
        });
      }

      yield* offerRuntimeEvent(context, {
        type: "turn.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        payload: {
          state: status,
          ...(turnState.explicitCompaction
            ? {
                contextCompacted:
                  status === "completed" &&
                  turnState.explicitCompaction.boundaryObserved &&
                  result?.session_id === turnState.explicitCompaction.nativeSessionId,
              }
            : {}),
          ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
          ...(result?.usage ? { usage: result.usage } : {}),
          ...(turnResultUsage ? { modelUsage: turnResultUsage.modelUsage } : {}),
          claudeResultObserved: result !== undefined,
          ...(turnState.assistantError ? { errorCode: turnState.assistantError.code } : {}),
          ...(turnState.assistantError?.httpStatus !== undefined
            ? { httpStatus: turnState.assistantError.httpStatus }
            : {}),
          ...(status === "failed" && turnState.assistantError?.code === "rate_limit"
            ? {
                usageLimit: {
                  resetAt: usageLimitResetAt(
                    turnState.usageLimitWindows,
                    Date.parse(stamp.createdAt),
                  ),
                },
              }
            : {}),
          tokenAccountingVersion: 1,
          mainLoopTokens,
          mainLoopCacheReadTokens,
          ...(typeof result?.total_cost_usd === "number" && !resultUsageUnattributable
            ? { totalCostUsd: turnResultUsage?.totalCostUsd ?? result.total_cost_usd }
            : {}),
          ...(errorMessage ? { errorMessage } : {}),
        },
        providerRefs: nativeProviderRefs(context),
      });
    });

  // Complete-message turns use synthetic negative keys that stream deltas can never reference.
  const openInFlightTool = (
    context: ClaudeSessionContext,
    input: {
      readonly blockIndex: number;
      readonly toolName: string;
      readonly itemId: string;
      readonly toolInput: Record<string, unknown>;
      readonly rawMethod: string;
      readonly rawPayload: unknown;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const itemType = classifyToolItemType(input.toolName);
      const serializedInput = toolInputFingerprint(input.toolInput);
      const inputFingerprint =
        Object.keys(input.toolInput).length > 0 ? serializedInput : undefined;
      const detail = summarizeToolRequest(
        input.toolName,
        input.toolInput,
        serializedInput ?? undefined,
      );

      const tool: ToolInFlight = {
        itemId: input.itemId,
        itemType,
        toolName: input.toolName,
        title: titleForTool(itemType),
        detail,
        input: input.toolInput,
        partialInputJson: "",
        ...(inputFingerprint ? { lastEmittedInputFingerprint: inputFingerprint } : {}),
      };
      context.inFlightTools.set(input.blockIndex, tool);
      if (context.subagentRefs && context.subagentRoot) {
        context.subagentRoot.subagentToolOwners.set(
          input.itemId,
          context.subagentRefs.providerThreadId,
        );
      }

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(context, {
        type: "item.started",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: "inProgress",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: toolLifecycleEventData(tool),
        },
        providerRefs: nativeProviderRefs(context, { providerItemId: tool.itemId }),
        raw: {
          source: "claude.sdk.message",
          method: input.rawMethod,
          payload: input.rawPayload,
        },
      });
      if (tool.toolName === "TodoWrite") {
        yield* emitTodoTasksUpdated(context, {
          tasksPayload: normalizeClaudeTodoTasks(input.toolInput),
          toolUseId: tool.itemId,
          rawMethod: input.rawMethod,
          rawPayload: input.rawPayload,
        });
      }
    });

  const emitReasoning = (
    context: ClaudeSessionContext,
    index: number,
    text: string,
    complete: boolean,
    snapshot?: { key: string },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turn = context.turnState;
      if (!turn) return;
      const key = snapshot?.key ?? `${turn.reasoningMessageId ?? "partial"}:${index}`;
      let block = turn.reasoningBlocks.get(key);
      if ((!snapshot && block?.completed) || (!block && text.length === 0)) return;
      if (snapshot && block) {
        block.snapshotReceived = true;
        if (block.completed && block.text === text.slice(0, 8_000)) return;
      }
      if (!block) {
        block = { itemId: yield* Random.nextUUIDv4, text: "", completed: false };
        turn.reasoningBlocks.set(key, block);
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "item.started",
          ...stamp,
          provider: PROVIDER,
          threadId: context.session.threadId,
          turnId: turn.turnId,
          itemId: asRuntimeItemId(block.itemId),
          payload: { itemType: "reasoning", status: "inProgress", title: "Thinking" },
          providerRefs: nativeProviderRefs(context),
        });
      }
      const snapshotText = snapshot ? text.slice(0, 8_000) : undefined;
      const delta =
        snapshotText !== undefined
          ? snapshotText.startsWith(block.text)
            ? snapshotText.slice(block.text.length)
            : ""
          : text.slice(0, Math.max(0, 8_000 - block.text.length));
      if (snapshotText !== undefined) {
        block.text = snapshotText;
        block.snapshotReceived = true;
      } else {
        block.text += delta;
      }
      if (delta.length > 0) {
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "content.delta",
          ...stamp,
          provider: PROVIDER,
          threadId: context.session.threadId,
          turnId: turn.turnId,
          itemId: asRuntimeItemId(block.itemId),
          payload: { streamKind: "reasoning_text", delta },
          providerRefs: nativeProviderRefs(context),
        });
      }
      if (complete) {
        block.completed = true;
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "item.completed",
          ...stamp,
          provider: PROVIDER,
          threadId: context.session.threadId,
          turnId: turn.turnId,
          itemId: asRuntimeItemId(block.itemId),
          payload: {
            itemType: "reasoning",
            status: "completed",
            title: "Thinking",
            detail: block.text,
          },
          providerRefs: nativeProviderRefs(context),
        });
      }
    });

  const handleSubagentLaunchResult = (
    launcher: ClaudeSessionContext,
    tool: ToolInFlight,
    toolResult: { readonly isError: boolean; readonly structuredResult: unknown },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const root = subagentRootContext(launcher);
      const run = root.subagentRunHistory.get(tool.itemId);
      if (!run) {
        return;
      }
      run.launchTool = tool;
      const structured = toolResult.structuredResult;
      const launchStatus =
        structured !== null && typeof structured === "object"
          ? (structured as { status?: unknown }).status
          : undefined;
      if (launchStatus === "async_launched" || launchStatus === "remote_launched") {
        run.background = true;
        if (run.taskId !== undefined) root.foregroundTasks.delete(run.taskId);
        return;
      }
      if (root.subagentRuns.get(run.toolUseId) !== run || run.background) {
        return;
      }
      if (launchStatus === "completed" || toolResult.isError) {
        yield* settleSubagentRun(root, run, toolResult.isError ? "failed" : "completed");
      }
    });

  // The SDK stream omits Monitor events, so they are read from the session transcript beside the stream so file I/O never reorders handling.
  const emitMonitorEvents = (context: ClaudeSessionContext): Effect.Effect<void> =>
    Effect.gen(function* () {
      const cursor = context.monitorEventCursor;
      const sessionId = context.resumeSessionId;
      if (!cursor || !context.turnState || !sessionId) {
        return;
      }
      const turnId = asCanonicalTurnId(context.turnState.turnId);
      yield* Effect.gen(function* () {
        const events = yield* readClaudeMonitorEvents(deps.fileSystem, cursor, {
          sessionId,
          configDir: context.claudeConfigDir,
          notBefore: context.startedAt,
        });
        for (const event of events) {
          if (context.stopped) return;
          const stamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "runtime.warning",
            eventId: stamp.eventId,
            provider: PROVIDER,
            createdAt: event.createdAt,
            threadId: context.session.threadId,
            turnId,
            payload: {
              message: event.message,
              detail: {
                type: "system",
                subtype: "monitor_event",
                task_id: event.taskId,
                notificationId: event.id,
                name: event.name,
                output: event.output,
                outcome: event.outcome,
              },
            },
            providerRefs: nativeProviderRefs(context),
          });
        }
      }).pipe(Effect.forkIn(deps.adapterScope));
    });

  const ensureSyntheticTurn = (context: ClaudeSessionContext): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (context.turnState) {
        return;
      }
      const turnId = TurnId.makeUnsafe(yield* Random.nextUUIDv4);
      const startedAt = yield* nowIso;
      const cleanAssistantUuidBeforeTurn =
        context.lastAssistantUuid ?? context.turnBoundaries.at(-1)?.assistantUuid;
      context.turnState = {
        turnId,
        startedAt,
        interactionMode: "default",
        synthetic: true,
        ...(cleanAssistantUuidBeforeTurn ? { cleanAssistantUuidBeforeTurn } : {}),
        assistantTextBlocks: new Map(),
        reasoningBlocks: new Map(),
        assistantTextBlockOrder: [],
        capturedProposedPlanKeys: new Set(),
        sawFileChange: false,
        nextSyntheticAssistantBlockIndex: -1,
        assistantMessageBlockBase: 0,
      };
      context.processedTokenTurnBaseline = context.processedTokenTotal;
      context.lastTurnId = turnId;
      context.lastCompletedTurnStatus = undefined;
      if (!context.subagentRefs) {
        invalidateHotSessionPrediction(context.session.threadId);
      }
      context.session = {
        ...context.session,
        status: "running",
        activeTurnId: turnId,
        updatedAt: startedAt,
      };
      const turnStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(context, {
        type: "turn.started",
        eventId: turnStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: turnStartedStamp.createdAt,
        threadId: context.session.threadId,
        turnId,
        payload: {},
        providerRefs: {
          ...nativeProviderRefs(context),
          providerTurnId: turnId,
        },
        raw: {
          source: "claude.sdk.message",
          method: "claude/synthetic-turn-start",
          payload: {},
        },
      });
      yield* emitMonitorEvents(context);
    });

  const emitSubagentBrief = (
    run: ClaudeSubagentRun,
    text: string,
    rawPayload: unknown,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (run.lastBrief === text) {
        return;
      }
      run.lastBrief = text;
      yield* ensureSyntheticTurn(run.context);
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(run.context, {
        type: "item.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: run.context.session.threadId,
        ...(run.context.turnState
          ? { turnId: asCanonicalTurnId(run.context.turnState.turnId) }
          : {}),
        itemId: asRuntimeItemId(stamp.eventId),
        payload: {
          itemType: "user_message",
          status: "completed",
          title: "Subagent brief",
          detail: text,
        },
        providerRefs: nativeProviderRefs(run.context),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user",
          payload: rawPayload,
        },
      });
    });

  const emitSubagentFinalState = (
    root: ClaudeSessionContext,
    run: ClaudeSubagentRun,
    status: "completed" | "failed" | "stopped",
    launcher: ClaudeSessionContext = subagentLauncherContext(root, run),
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const tool = run.launchTool;
      if (!tool || findInFlightTool(launcher, run.toolUseId)) {
        return;
      }
      const turnId = run.launchTurnId ?? launcher.turnState?.turnId;
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(launcher, {
        type: "item.updated",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: launcher.session.threadId,
        ...(turnId ? { turnId: asCanonicalTurnId(turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: "completed",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: toolLifecycleEventData(tool, {
            agentStates: { [run.toolUseId]: { status } },
          }),
        },
        providerRefs: nativeProviderRefs(launcher, { providerItemId: tool.itemId }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/system/task_notification",
          payload: { taskId: run.taskId, status },
        },
      });
    });

  const emitSubagentSteerDelivered = (
    run: ClaudeSubagentRun,
    message: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* ensureSyntheticTurn(run.context);
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(run.context, {
        type: "turn.steered",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: run.context.session.threadId,
        ...(run.context.turnState
          ? { turnId: asCanonicalTurnId(run.context.turnState.turnId) }
          : {}),
        payload: {
          message,
          target: "subagent",
        },
        providerRefs: nativeProviderRefs(run.context),
        raw: {
          source: "claude.sdk.hook",
          method: "hooks/PreToolUse",
          payload: {
            taskId: run.taskId,
            toolUseId: run.toolUseId,
          },
        },
      });
    });

  // Moves foreground work to background so the CLI reaches its next request and reads the queued steer; a failure only means the steer waits.
  const releaseForegroundWorkForSteer = (
    context: ClaudeSessionContext,
    toolUseId?: string,
  ): Effect.Effect<void> =>
    Effect.tryPromise(() => context.query.backgroundTasks(toolUseId)).pipe(
      Effect.timeoutOption(CLAUDE_STEER_BACKGROUND_TIMEOUT),
      Effect.catch((error) =>
        Effect.logWarning("claude.steer.background_failed", {
          threadId: context.session.threadId,
          ...(toolUseId !== undefined ? { toolUseId } : {}),
          detail: toMessage(error, "Claude could not move foreground work to the background."),
        }),
      ),
      Effect.asVoid,
      Effect.forkIn(deps.adapterScope),
      Effect.asVoid,
    );

  // Task usage belongs to the agent that spent it, which keeps per-task totals off the parent's context-window snapshot.
  const emitTaskUsageSnapshot = (
    context: ClaudeSessionContext,
    message: Extract<SDKMessage, { subtype: "task_progress" | "task_notification" }>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!message.usage) {
        return;
      }
      const run = subagentRunForTask(context, message.tool_use_id, message.task_id);
      const owner = resolveTaskEventOwner(context, message.task_id, message.tool_use_id);
      const target = run?.context ?? owner.run?.context ?? owner.target;
      if (target.tokenUsageState !== "current") {
        return;
      }
      const normalizedUsage = normalizeClaudeTokenUsage(
        message.usage,
        claudeEffectiveContextBudget(target),
      );
      if (!normalizedUsage) {
        return;
      }
      target.lastKnownTokenUsage = normalizedUsage;
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(target, {
        type: "thread.token-usage.updated",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: target.session.threadId,
        ...(target.turnState ? { turnId: asCanonicalTurnId(target.turnState.turnId) } : {}),
        payload: {
          usage: normalizedUsage,
        },
        providerRefs: nativeProviderRefs(target),
        raw: {
          source: "claude.sdk.message",
          method: sdkNativeMethod(message),
          messageType: `${message.type}:${message.subtype}`,
          payload: message,
        },
      });
    });

  const resolveWorkflowScriptText = (
    context: ClaudeSessionContext,
    message: Extract<SDKMessage, { subtype: "task_started" }>,
  ): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      if (typeof message.prompt === "string" && message.prompt.trim().length > 0) {
        return message.prompt;
      }
      const tool = message.tool_use_id
        ? Array.from(context.inFlightTools.values()).find(
            (candidate) => candidate.itemId === message.tool_use_id,
          )
        : undefined;
      if (typeof tool?.input.script === "string" && tool.input.script.trim().length > 0) {
        return tool.input.script;
      }
      if (typeof tool?.input.scriptPath === "string" && tool.input.scriptPath.length > 0) {
        return yield* deps.fileSystem
          .readFileString(tool.input.scriptPath)
          .pipe(Effect.orElseSucceed(() => undefined));
      }
      return undefined;
    });

  const startWorkflowRuntimePoller = (
    context: ClaudeSessionContext,
    taskId: string,
    transcriptDir: string,
  ): void => {
    if (context.workflowRuntimePollers.has(taskId)) {
      return;
    }
    const state = makeClaudeWorkflowRuntimeState();
    context.workflowRuntimeStates.set(taskId, state);
    let lastEmitted = "";
    const loop = Effect.gen(function* () {
      while (!context.stopped && context.liveWorkflowTaskIds.has(taskId)) {
        yield* Effect.sleep(deps.workflowRuntimePollInterval);
        const changed = yield* collectClaudeWorkflowRuntime(deps.fileSystem, transcriptDir, state);
        if (!changed) {
          continue;
        }
        const snapshots = claudeWorkflowRuntimeSnapshots(
          state,
          context.workflowAgentLabels.get(taskId) ?? [],
        );
        if (snapshots.length === 0) {
          continue;
        }
        const fingerprint = JSON.stringify(snapshots);
        if (fingerprint === lastEmitted) {
          continue;
        }
        lastEmitted = fingerprint;
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "task.progress",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          payload: {
            taskId: RuntimeTaskId.makeUnsafe(taskId),
            description: WORKFLOW_AGENTS_PROGRESS_DESCRIPTION,
            workflowAgents: snapshots,
          },
          providerRefs: nativeProviderRefs(context),
        });
      }
    });
    const fiber = Effect.runFork(loop);
    context.workflowRuntimePollers.set(taskId, fiber);
    fiber.addObserver(() => {
      if (context.workflowRuntimePollers.get(taskId) === fiber) {
        context.workflowRuntimePollers.delete(taskId);
      }
    });
  };

  return {
    offerRuntimeEvent,
    completeAssistantTextBlock,
    backfillAssistantTextBlocksFromSnapshot,
    ensureThreadId,
    emitRuntimeError,
    emitRuntimeWarning,
    emitCompactionProgress,
    emitFailedCompactionProgress,
    cancelReservedCompaction,
    maybeEmitContextUsageWarning,
    emitClaudeCacheObservation,
    emitProposedPlanCompleted,
    emitTodoTasksUpdated,
    emitTrackedTasksUpdated,
    settlePendingApproval,
    settlePendingUserInput,
    settlePendingHumanInteractions,
    settlePendingHumanInteractionsForAgent,
    settleForegroundTasksAtTurnEnd,
    dropPendingSubagentSteers,
    settleSubagentRun,
    completeTurn,
    openInFlightTool,
    emitReasoning,
    handleSubagentLaunchResult,
    emitMonitorEvents,
    ensureSyntheticTurn,
    emitSubagentBrief,
    emitSubagentFinalState,
    emitSubagentSteerDelivered,
    releaseForegroundWorkForSteer,
    emitTaskUsageSnapshot,
    resolveWorkflowScriptText,
    startWorkflowRuntimePoller,
  };
}

export type ClaudeAdapterEventSupport = ReturnType<typeof createClaudeAdapterEventSupport>;
