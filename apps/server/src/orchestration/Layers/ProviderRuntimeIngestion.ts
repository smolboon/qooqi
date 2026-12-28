import {
  startComputerTurnTiming,
  endComputerTurnTiming,
} from "../../computer/computerTurnTiming.ts";
import {
  type AssistantDeliveryMode,
  CommandId,
  EventId,
  isToolLifecycleItemType,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationProposedPlanId,
  CheckpointRef,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivity,
  type OrchestrationThread,
  type ProviderKind,
  type ProviderRuntimeEvent,
} from "@qooqi/contracts";
import {
  Cache,
  Cause,
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  Queue,
  Ref,
  Stream,
} from "effect";
import * as Semaphore from "effect/Semaphore";
import { makeDrainableWorker, startDrainableWorkerProducers } from "@qooqi/shared/DrainableWorker";
import { providerSupportsNativeTurnSteering } from "@qooqi/shared/providerMetadata";
import { isProviderKind } from "@qooqi/shared/providerInstances";
import {
  coalesceProviderRuntimeProgress,
  providerRuntimeCommandProgressKey,
  providerRuntimeProgressKey,
  PROVIDER_RUNTIME_PROGRESS_WINDOW_MS,
} from "../providerRuntimeProgressCoalescing.ts";
import {
  buildSubagentIdentityDirectory,
  collectSubagentProviderThreadIds,
  extractSubagentIdentityHints,
  resolveSubagentIdentityFromDirectory,
} from "@qooqi/shared/subagents";

import {
  generatedImageMarkdown,
  generatedImagePathFromRuntimeEvent,
} from "../../codexGeneratedImages.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { providerUsageRecoveryBindingKey } from "../../providerUsage/index.ts";
import { ManagedAttachmentRepositoryLive } from "../../persistence/Layers/ManagedAttachments.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { ComputerService } from "../../computer/Services/ComputerService.ts";
import { DeviceService } from "../../device/Services/DeviceService.ts";
import { activeThreadGoal } from "../../provider/goalMode.ts";
import {
  classifyTerminalTurnApplicability,
  isStartedTurnApplicable,
} from "../../provider/terminalTurnApplicability.ts";
import { ProjectionThreadActivityRepository } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import {
  type ProjectionPendingInteraction,
  ProjectionPendingInteractionRepository,
} from "../../persistence/Services/ProjectionPendingInteractions.ts";
import { ProjectionPendingInteractionRepositoryLive } from "../../persistence/Layers/ProjectionPendingInteractions.ts";
import { ProviderRuntimeEventRepositoryLive } from "../../persistence/Layers/ProviderRuntimeEvents.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { ProjectionThreadSessionRepository } from "../../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionThreadSessionRepositoryLive } from "../../persistence/Layers/ProjectionThreadSessions.ts";
import { ProjectionThreadMessageRepository } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import {
  PROVIDER_RUNTIME_INGESTION_CONSUMER,
  ProviderRuntimeEventRepository,
} from "../../persistence/Services/ProviderRuntimeEvents.ts";
import { resolveThreadWorkspaceCwd } from "../../checkpointing/Utils.ts";
import { isGitRepository } from "../../git/isRepo.ts";
import {
  COMMAND_PRODUCED_NO_EVENTS,
  OrchestrationCommandIdentityCollisionError,
  OrchestrationCommandPreviouslyRejectedError,
} from "../Errors.ts";
import { makeRuntimeJournalPoisonGate } from "../runtimeJournalPoisonGate.ts";
import {
  buildStalePendingRequestSettlementCommand,
  pendingInteractionRequestKind,
} from "../stalePendingInteractions.ts";
import { isExpiredSidechat } from "../sidechatLifecycle.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type OrchestrationThreadWithoutActivities,
} from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderRuntimeIngestionService,
  type ProviderRuntimeIngestionShape,
} from "../Services/ProviderRuntimeIngestion.ts";
import {
  projectProviderRuntimeActivities,
  providerActivityUpdateDedupeKey,
  providerActivityUpdateFingerprint,
  runtimePayloadRecord,
  runtimeTurnState,
} from "../providerRuntimeActivityProjection.ts";

import {
  providerTurnKey,
  providerCommandId,
  DEFAULT_ASSISTANT_DELIVERY_MODE,
  PROVIDER_RUNTIME_INGESTION_CAPACITY,
  PROVIDER_RUNTIME_REPLAY_PAGE_SIZE,
  PROVIDER_RUNTIME_REPLAY_POLL_MIN_MS,
  BUFFERED_REASONING_SUMMARY_BY_KEY_CACHE_CAPACITY,
  BUFFERED_REASONING_SUMMARY_BY_KEY_TTL,
  isWorkerProgressRuntimeEvent,
  ACTIVITY_UPDATE_FINGERPRINT_CACHE_CAPACITY,
  ACTIVITY_UPDATE_FINGERPRINT_TTL,
  MAX_NATIVE_CHILDREN_PER_PARENT_TURN,
  NATIVE_CHILD_IDS_BY_SOURCE_TURN_CACHE_CAPACITY,
  NATIVE_CHILD_IDS_BY_SOURCE_TURN_TTL,
  ASSISTANT_DELIVERY_MODE_BY_TURN_CACHE_CAPACITY,
  ASSISTANT_DELIVERY_MODE_BY_TURN_TTL,
  SETTLED_TURN_STATE_CACHE_CAPACITY,
  SETTLED_TURN_STATE_TTL,
  MAX_BUFFERED_ASSISTANT_CHARS,
  STRICT_PROVIDER_LIFECYCLE_GUARD,
  nextRuntimeJournalSafetyPollDelayMs,
  type RuntimeIngestionDomainEvent,
  type RuntimeIngestionInput,
  type AssistantSegmentState,
  alreadyApplied,
  type AssistantDeliveryModeBindingState,
  type ProviderDiffPlaceholder,
  type NativeChildSlotState,
  threadDetailFromShell,
  readModelSelectionProviderInstanceId,
  eventNeedsHeavyThreadDetail,
  parseProviderTurnDiffFiles,
  toTurnId,
  sameId,
  inferRuntimeModeFromUserInputAnswers,
  isRowMakingProviderRuntimeEvent,
  assistantMessageSegmentKey,
  reasoningSummaryBufferKey,
  withBufferedReasoningSummary,
  withBufferedToolOutputData,
  normalizeNonEmptyString,
  hasRenderableAssistantText,
  proposedPlanIdForTurn,
  proposedPlanIdFromEvent,
  asString,
  asObject,
  stableActivityState,
  withLastActivityAt,
  type SubagentIdentity,
  extractCollabPayload,
  extractSubagentIdentity,
  subagentThreadTitle,
  nextSubagentThreadTitle,
  selectProviderRuntimeJournalStream,
  cloneAssistantDeliveryModeBindings,
  shiftThreadQueue,
} from "../providerRuntimeIngestionHelpers.ts";
import { createProviderRuntimeBuffers } from "../providerRuntimeIngestionBuffers.ts";

export {
  nextRuntimeJournalSafetyPollDelayMs,
  appendCappedBufferedText,
  joinedBufferedReasoningSummaryParts,
  collectPersistedGeneratedImagePaths,
  selectProviderRuntimeJournalStream,
} from "../providerRuntimeIngestionHelpers.ts";

const make = Effect.gen(function* () {
  const orchestrationEngine = yield* OrchestrationEngineService;
  const serverConfig = yield* ServerConfig;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  const computerService = yield* Effect.serviceOption(ComputerService);
  const deviceService = yield* Effect.serviceOption(DeviceService);
  const recoverySettings = yield* Effect.serviceOption(ServerSettingsService);
  const recoveryLiveAfter = new Date().toISOString();
  const projectionTurnRepository = yield* ProjectionTurnRepository;
  const projectionThreadActivityRepository = yield* ProjectionThreadActivityRepository;
  const projectionThreadSessionRepository = yield* ProjectionThreadSessionRepository;
  const projectionThreadMessageRepository = yield* ProjectionThreadMessageRepository;
  const pendingInteractions = yield* ProjectionPendingInteractionRepository;
  const runtimeEvents = yield* ProviderRuntimeEventRepository;
  const commandReceipts = yield* OrchestrationCommandReceiptRepository;
  const lastActivityFlushByThreadRef = yield* Ref.make(new Map<ThreadId, number>());
  const outstandingTurnIdsByThreadRef = yield* Ref.make<
    ReadonlyMap<ThreadId, ReadonlyMap<TurnId, string | undefined>>
  >(new Map());

  const rememberOutstandingTurn = (threadId: ThreadId, turnId: TurnId, generation?: string) =>
    Ref.update(outstandingTurnIdsByThreadRef, (state) => {
      const next = new Map(state);
      next.set(threadId, new Map(next.get(threadId)).set(turnId, generation));
      return next;
    });
  const forgetOutstandingTurn = (threadId: ThreadId, turnId: TurnId) =>
    Ref.update(outstandingTurnIdsByThreadRef, (state) => {
      const current = state.get(threadId);
      if (!current?.has(turnId)) return state;
      const next = new Map(state);
      const remaining = new Map(current);
      remaining.delete(turnId);
      if (remaining.size === 0) next.delete(threadId);
      else next.set(threadId, remaining);
      return next;
    });
  const clearOutstandingTurns = (threadId: ThreadId, generation?: string) =>
    Ref.update(outstandingTurnIdsByThreadRef, (state) => {
      const current = state.get(threadId);
      if (!current) return state;
      const next = new Map(state);
      const remaining = new Map(
        [...current].filter(
          ([, heldGeneration]) => generation !== undefined && heldGeneration !== generation,
        ),
      );
      if (remaining.size === 0) next.delete(threadId);
      else next.set(threadId, remaining);
      return next;
    });

  // Match request modes and turn ids from either arrival direction: they race and several sends can be outstanding, so no global key works.
  const assistantDeliveryModeBindingsRef = yield* Ref.make<AssistantDeliveryModeBindingState>({
    pendingModesByThreadId: new Map(),
    unmatchedTurnIdsByThreadId: new Map(),
    settledUnmatchedRequestDebtByThreadId: new Map(),
  });
  // Active policies belong to their exact turn; settled policies keep the bounded grace period for late events.
  const assistantDeliveryModeByTurnKey = yield* Cache.makeWith<
    string,
    { readonly mode: AssistantDeliveryMode; readonly settled: boolean }
  >({
    capacity: ASSISTANT_DELIVERY_MODE_BY_TURN_CACHE_CAPACITY,
    timeToLive: (exit) =>
      exit._tag === "Success" && !exit.value.settled
        ? Duration.infinity
        : ASSISTANT_DELIVERY_MODE_BY_TURN_TTL,
    lookup: () => Effect.succeed({ mode: DEFAULT_ASSISTANT_DELIVERY_MODE, settled: true }),
  });
  const bindAssistantDeliveryMode = (key: string, mode: AssistantDeliveryMode, settled = false) =>
    Cache.set(assistantDeliveryModeByTurnKey, key, { mode, settled });
  const settleAssistantDeliveryModes = (threadId: ThreadId, turnId?: TurnId) =>
    Effect.gen(function* () {
      if (turnId) {
        const key = providerTurnKey(threadId, turnId);
        const binding = yield* Cache.getOption(assistantDeliveryModeByTurnKey, key);
        if (Option.isSome(binding) && !binding.value.settled) {
          yield* bindAssistantDeliveryMode(key, binding.value.mode, true);
        }
        return;
      }
      for (const [key, binding] of yield* Cache.entries(assistantDeliveryModeByTurnKey)) {
        if (key.startsWith(`${threadId}:`) && !binding.settled) {
          yield* bindAssistantDeliveryMode(key, binding.mode, true);
        }
      }
    });

  const matchAssistantDeliveryModeRequest = (threadId: ThreadId, mode: AssistantDeliveryMode) =>
    Effect.gen(function* () {
      const matchedTurnId = yield* Ref.modify(assistantDeliveryModeBindingsRef, (state) => {
        const nextState = cloneAssistantDeliveryModeBindings(state);
        const {
          pendingModesByThreadId,
          unmatchedTurnIdsByThreadId,
          settledUnmatchedRequestDebtByThreadId,
        } = nextState;
        const settledRequestDebt = settledUnmatchedRequestDebtByThreadId.get(threadId) ?? 0;
        if (settledRequestDebt > 0) {
          if (settledRequestDebt === 1) {
            settledUnmatchedRequestDebtByThreadId.delete(threadId);
          } else {
            settledUnmatchedRequestDebtByThreadId.set(threadId, settledRequestDebt - 1);
          }
          return [undefined, nextState] as const;
        }
        const unmatchedTurnId = shiftThreadQueue(unmatchedTurnIdsByThreadId, threadId);
        if (!unmatchedTurnId) {
          pendingModesByThreadId.set(threadId, [
            ...(pendingModesByThreadId.get(threadId) ?? []),
            mode,
          ]);
        }
        return [unmatchedTurnId, nextState] as const;
      });
      if (matchedTurnId) {
        yield* bindAssistantDeliveryMode(providerTurnKey(threadId, matchedTurnId), mode);
      }
      return matchedTurnId;
    });

  const matchStartedTurnAssistantDeliveryMode = (
    threadId: ThreadId,
    turnId: TurnId,
    options: { readonly recordUnmatched?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const key = providerTurnKey(threadId, turnId);
      if (Option.isSome(yield* Cache.getOption(assistantDeliveryModeByTurnKey, key))) {
        return;
      }
      const mode = yield* Ref.modify(assistantDeliveryModeBindingsRef, (state) => {
        const nextState = cloneAssistantDeliveryModeBindings(state);
        const {
          pendingModesByThreadId,
          unmatchedTurnIdsByThreadId,
          settledUnmatchedRequestDebtByThreadId,
        } = nextState;
        const pendingMode = shiftThreadQueue(pendingModesByThreadId, threadId);
        if (pendingMode === undefined) {
          if (options.recordUnmatched === false) {
            const unmatchedTurnIds = unmatchedTurnIdsByThreadId.get(threadId) ?? [];
            const remainingTurnIds = unmatchedTurnIds.filter(
              (unmatchedTurnId) => unmatchedTurnId !== turnId,
            );
            if (remainingTurnIds.length === 0) {
              unmatchedTurnIdsByThreadId.delete(threadId);
            } else if (remainingTurnIds.length !== unmatchedTurnIds.length) {
              unmatchedTurnIdsByThreadId.set(threadId, remainingTurnIds);
            }
            if (remainingTurnIds.length !== unmatchedTurnIds.length) {
              settledUnmatchedRequestDebtByThreadId.set(
                threadId,
                (settledUnmatchedRequestDebtByThreadId.get(threadId) ?? 0) + 1,
              );
            }
            return [undefined, nextState] as const;
          }
          const unmatchedTurnIds = unmatchedTurnIdsByThreadId.get(threadId) ?? [];
          if (!unmatchedTurnIds.includes(turnId)) {
            unmatchedTurnIdsByThreadId.set(threadId, [...unmatchedTurnIds, turnId]);
          }
          return [undefined, nextState] as const;
        }
        return [pendingMode, nextState] as const;
      });
      if (mode) {
        yield* bindAssistantDeliveryMode(key, mode, options.recordUnmatched === false);
      }
    });

  const getAssistantDeliveryMode = (threadId: ThreadId, turnId: TurnId | undefined) =>
    turnId
      ? Cache.getOption(assistantDeliveryModeByTurnKey, providerTurnKey(threadId, turnId)).pipe(
          Effect.map((binding) =>
            Option.isSome(binding) ? binding.value.mode : DEFAULT_ASSISTANT_DELIVERY_MODE,
          ),
        )
      : Effect.succeed(DEFAULT_ASSISTANT_DELIVERY_MODE);

  const clearAssistantDeliveryModeBindingsForThread = (threadId: ThreadId) =>
    Ref.update(assistantDeliveryModeBindingsRef, (state) => {
      if (
        !state.pendingModesByThreadId.has(threadId) &&
        !state.unmatchedTurnIdsByThreadId.has(threadId) &&
        !state.settledUnmatchedRequestDebtByThreadId.has(threadId)
      ) {
        return state;
      }
      const nextState = cloneAssistantDeliveryModeBindings(state);
      nextState.pendingModesByThreadId.delete(threadId);
      nextState.unmatchedTurnIdsByThreadId.delete(threadId);
      nextState.settledUnmatchedRequestDebtByThreadId.delete(threadId);
      return nextState;
    });

  const stableActivityById = yield* Cache.make<
    string,
    ReturnType<typeof stableActivityState> | undefined
  >({
    capacity: BUFFERED_REASONING_SUMMARY_BY_KEY_CACHE_CAPACITY,
    timeToLive: BUFFERED_REASONING_SUMMARY_BY_KEY_TTL,
    lookup: () => Effect.succeed(undefined),
  });
  const latestActivityUpdateFingerprintByKey = yield* Cache.make<string, string | undefined>({
    capacity: ACTIVITY_UPDATE_FINGERPRINT_CACHE_CAPACITY,
    timeToLive: ACTIVITY_UPDATE_FINGERPRINT_TTL,
    lookup: () => Effect.succeed(undefined),
  });
  // A delta after the terminal event finalized the turn is delivered and settled at once; nothing would complete that turn again.
  const finalizedTurnKeys = yield* Cache.make<string, boolean>({
    capacity: SETTLED_TURN_STATE_CACHE_CAPACITY,
    timeToLive: SETTLED_TURN_STATE_TTL,
    lookup: () => Effect.succeed(false),
  });
  const isTurnFinalized = (threadId: ThreadId, turnId: TurnId) =>
    Effect.gen(function* () {
      const key = providerTurnKey(threadId, turnId);
      const cached = yield* Cache.getOption(finalizedTurnKeys, key);
      if (Option.isSome(cached)) return cached.value;
      // A restart or eviction must not leave a new item of an ended turn streaming; open turns are cached to keep this off the per-delta path.
      const turn = yield* projectionTurnRepository.getByTurnId({ threadId, turnId });
      const finalized =
        Option.isSome(turn) &&
        (turn.value.state === "completed" ||
          turn.value.state === "interrupted" ||
          turn.value.state === "error");
      yield* Cache.set(finalizedTurnKeys, key, finalized);
      return finalized;
    });
  const markTurnFinalized = (threadId: ThreadId, turnId: TurnId) =>
    Cache.set(finalizedTurnKeys, providerTurnKey(threadId, turnId), true);
  const providerDiffPlaceholdersRef = yield* Ref.make(new Map<string, ProviderDiffPlaceholder>());
  const nativeChildIdsBySourceTurn = yield* Cache.make<string, NativeChildSlotState>({
    capacity: NATIVE_CHILD_IDS_BY_SOURCE_TURN_CACHE_CAPACITY,
    timeToLive: NATIVE_CHILD_IDS_BY_SOURCE_TURN_TTL,
    lookup: () =>
      Effect.succeed({
        initialized: false,
        childIds: new Set<string>(),
        overflowNoticeAttempted: false,
      }),
  });

  const claimNativeChildSlot = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    sourceTurnId: TurnId | null,
    childThreadId: ThreadId,
  ) {
    const budgetKey = `${parentThreadId}:${sourceTurnId ?? "session"}`;
    const slotState = yield* Cache.get(nativeChildIdsBySourceTurn, budgetKey);
    if (!slotState.initialized) {
      const snapshot = yield* projectionSnapshotQuery.getShellSnapshot();
      for (const thread of snapshot.threads) {
        if (
          thread.parentThreadId === parentThreadId &&
          (thread.sourceTurnId ?? null) === sourceTurnId
        ) {
          slotState.childIds.add(thread.id);
        }
      }
      slotState.initialized = true;
    }
    const childIds = slotState.childIds;
    if (childIds.has(childThreadId)) {
      return { admitted: true, budgetKey } as const;
    }
    if (childIds.size >= MAX_NATIVE_CHILDREN_PER_PARENT_TURN) {
      const firstOverflow = !slotState.overflowNoticeAttempted;
      slotState.overflowNoticeAttempted = true;
      return { admitted: false, budgetKey, firstOverflow } as const;
    }
    childIds.add(childThreadId);
    return { admitted: true, budgetKey } as const;
  });

  // A rollback may commit between reading the journal and dispatch; consume only this obsolete write.
  const dispatchAssistantMessage = (
    command: Extract<
      OrchestrationCommand,
      { type: "thread.message.assistant.delta" | "thread.message.assistant.complete" }
    >,
  ) =>
    orchestrationEngine
      .dispatch(command)
      .pipe(Effect.catchTag("OrchestrationTurnRemovedError", () => Effect.void));

  const dispatchActivityUpdate = Effect.fnUntraced(function* (
    event: ProviderRuntimeEvent,
    threadId: ThreadId,
    activity: OrchestrationThreadActivity,
  ) {
    const isClaudeReasoning =
      event.provider === "claudeAgent" &&
      (event.type === "item.updated" || event.type === "item.completed") &&
      event.payload.itemType === "reasoning";
    const hasStableActivity =
      isClaudeReasoning || providerRuntimeCommandProgressKey(event) !== undefined;
    let updatedAt: string | undefined;
    if (hasStableActivity) {
      const cached = Option.getOrUndefined(yield* Cache.getOption(stableActivityById, activity.id));
      const durable = cached
        ? undefined
        : Option.getOrUndefined(
            yield* projectionThreadActivityRepository.getById({
              threadId,
              activityId: activity.id,
            }),
          );
      const previous = cached ?? (durable ? stableActivityState(durable) : undefined);
      if (previous) {
        yield* Cache.set(stableActivityById, activity.id, previous);
        if (
          previous.terminalStatus === "failed" ||
          (previous.terminalStatus === "completed" &&
            asObject(activity.payload)?.status !== "completed")
        )
          return;
        updatedAt = activity.createdAt;
        activity = { ...activity, createdAt: previous.createdAt, sequence: previous.sequence };
      }
    }
    const key = providerActivityUpdateDedupeKey(event, threadId, activity);
    const fingerprint = key ? providerActivityUpdateFingerprint(activity) : undefined;
    if (key && fingerprint) {
      const previous = yield* Cache.getOption(latestActivityUpdateFingerprintByKey, key);
      if (Option.isSome(previous) && previous.value === fingerprint) {
        return;
      }
    }
    if (updatedAt !== undefined) {
      activity = { ...activity, payload: withLastActivityAt(activity.payload, updatedAt) };
    }

    yield* orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: providerCommandId(
        event,
        "thread-activity-append",
        `${threadId}:${activity.kind}:${activity.id}`,
      ),
      threadId,
      activity,
      createdAt: activity.createdAt,
    });
    if (hasStableActivity) {
      yield* Cache.set(stableActivityById, activity.id, stableActivityState(activity));
    }
    if (key && fingerprint) {
      yield* Cache.set(latestActivityUpdateFingerprintByKey, key, fingerprint);
    }
    if (
      event.provider === "devin" &&
      activity.kind === "tool.completed" &&
      asObject(activity.payload)?.itemType === "collab_agent_tool_call"
    ) {
      const updateKey = providerActivityUpdateDedupeKey(event, threadId, {
        ...activity,
        kind: "tool.updated",
      });
      if (updateKey) yield* Cache.invalidate(latestActivityUpdateFingerprintByKey, updateKey);
    }
  });

  const clearActivityUpdateFingerprints = Effect.fnUntraced(function* (threadId: ThreadId) {
    const keyPrefix = `${threadId}:`;
    yield* Effect.forEach(
      Array.from(yield* Cache.keys(latestActivityUpdateFingerprintByKey)),
      (key) =>
        key.startsWith(keyPrefix)
          ? Cache.invalidate(latestActivityUpdateFingerprintByKey, key)
          : Effect.void,
    );
  });

  const getThreadDetail = Effect.fnUntraced(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<OrchestrationThreadWithoutActivities | undefined> {
    return Option.getOrUndefined(
      yield* projectionSnapshotQuery
        .getThreadDetailWithoutActivitiesById(threadId)
        .pipe(Effect.catch(() => Effect.succeed(Option.none()))),
    );
  });

  // Cache shell details across consecutive content.delta events (500ms) so streaming does not run a 3-query transaction per delta.
  const DELTA_THREAD_SHELL_CACHE_TTL_MS = 500;
  const deltaThreadShellCache = new Map<
    ThreadId,
    {
      readonly detail: OrchestrationThreadWithoutActivities;
      readonly expiresAtMs: number;
    }
  >();

  const getThreadShellDetail = Effect.fnUntraced(function* (
    threadId: ThreadId,
    options?: { readonly allowDeltaCache?: boolean },
  ): Effect.fn.Return<OrchestrationThreadWithoutActivities | undefined> {
    if (options?.allowDeltaCache) {
      const cached = deltaThreadShellCache.get(threadId);
      if (cached && cached.expiresAtMs > Date.now()) {
        return cached.detail;
      }
      deltaThreadShellCache.delete(threadId);
    } else {
      deltaThreadShellCache.delete(threadId);
    }
    const shell = Option.getOrUndefined(
      yield* projectionSnapshotQuery
        .getThreadShellById(threadId)
        .pipe(Effect.catch(() => Effect.succeed(Option.none()))),
    );
    if (!shell) {
      deltaThreadShellCache.delete(threadId);
      return undefined;
    }
    const detail = threadDetailFromShell(shell);
    if (options?.allowDeltaCache) {
      if (deltaThreadShellCache.size >= 128) {
        deltaThreadShellCache.clear();
      }
      deltaThreadShellCache.set(threadId, {
        detail,
        expiresAtMs: Date.now() + DELTA_THREAD_SHELL_CACHE_TTL_MS,
      });
    }
    return detail;
  });

  const getProjectShell = Effect.fnUntraced(function* (
    thread: Pick<OrchestrationThread, "projectId">,
  ): Effect.fn.Return<OrchestrationProjectShell | undefined> {
    return Option.getOrUndefined(
      yield* projectionSnapshotQuery
        .getProjectShellById(thread.projectId)
        .pipe(Effect.catch(() => Effect.succeed(Option.none()))),
    );
  });

  const isGitRepoForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = Option.getOrUndefined(
      yield* projectionSnapshotQuery
        .getThreadShellById(threadId)
        .pipe(Effect.catch(() => Effect.succeed(Option.none()))),
    );
    if (!thread) {
      return false;
    }
    const project = yield* getProjectShell(thread);
    if (!project) {
      return false;
    }
    const workspaceCwd = resolveThreadWorkspaceCwd({
      thread,
      projects: [project],
    });
    if (!workspaceCwd) {
      return false;
    }
    return yield* Effect.promise(() => isGitRepository(workspaceCwd));
  });

  const supportsLiveTurnDiffPatch = Effect.fnUntraced(function* (
    provider: ProviderRuntimeEvent["provider"],
  ) {
    if (!isProviderKind(provider)) {
      return false;
    }
    const capabilities = yield* providerService
      .getCapabilities(provider)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return capabilities?.supportsLiveTurnDiffPatch === true;
  });

  const clearProviderDiffPlaceholder = (threadId: ThreadId, turnId: TurnId) =>
    Ref.update(providerDiffPlaceholdersRef, (placeholders) => {
      const next = new Map(placeholders);
      next.delete(providerTurnKey(threadId, turnId));
      return next;
    });

  const segmentStateByThreadId = new Map<ThreadId, Map<MessageId, AssistantSegmentState>>();
  const bufferedTextSegmentsByMessageKey = new Map<
    string,
    Array<{ readonly sequence: number; readonly startedAt: string; text: string }>
  >();
  const bufferedTextSpilledByMessageKey = new Set<string>();

  const {
    bufferedAssistantTextByMessageId,
    bufferedToolOutputByKey,
    bufferedReasoningSummaryByKey,
    skippedEmptyAssistantMessageByTurnKey,
    rememberAssistantMessageId,
    forgetAssistantMessageId,
    getAssistantMessageIdsForTurn,
    clearAssistantMessageIdsForTurn,
    getTrackedAssistantTurnIdsForThread,
    getBufferedAssistantText,
    appendBufferedProposedPlan,
    appendBufferedToolOutput,
    getBufferedToolOutput,
    appendBufferedReasoningSummary,
    getBufferedReasoningSummary,
    publishReasoningPreview,
    settleBufferedReasoningSummaries,
    clearAssistantMessageState,
    resolveAssistantCompletionMessageId,
    flushBufferedAssistantMessagesForTurn,
    finalizeBufferedAssistantMessagesForTurn,
    settleLateBufferedTurns,
    stageInlineMessageImages,
    completeAssistantMessage,
    finalizeAssistantMessage,
    appendGeneratedImagesToAssistantMessage,
    rememberPendingGeneratedImage,
    flushPendingGeneratedImagesForTurn,
    materializeStudioGeneratedImage,
    finalizeBufferedProposedPlan,
    clearTurnStateForSession,
  } = yield* createProviderRuntimeBuffers({
    isTurnFinalized,
    dispatchAssistantMessage,
    dispatchActivityUpdate,
    getProjectShell,
    segmentStateByThreadId,
    bufferedTextSegmentsByMessageKey,
    bufferedTextSpilledByMessageKey,
  });

  const getSourceProposedPlanReferenceForPendingTurnStart = Effect.fnUntraced(function* (
    threadId: ThreadId,
  ) {
    const pendingTurnStart = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
      threadId,
    });
    if (Option.isNone(pendingTurnStart)) {
      return null;
    }

    const sourceThreadId = pendingTurnStart.value.sourceProposedPlanThreadId;
    const sourcePlanId = pendingTurnStart.value.sourceProposedPlanId;
    if (sourceThreadId === null || sourcePlanId === null) {
      return null;
    }

    return {
      sourceThreadId,
      sourcePlanId,
    } as const;
  });

  const getSourceProposedPlanReferenceForAcceptedTurnStart = Effect.fnUntraced(function* (
    threadId: ThreadId,
    eventTurnId: TurnId | undefined,
  ) {
    if (eventTurnId === undefined) {
      return null;
    }

    const expectedTurnId = (yield* providerService.listSessions()).find(
      (entry) => entry.threadId === threadId,
    )?.activeTurnId;
    if (!sameId(expectedTurnId, eventTurnId)) {
      return null;
    }

    return yield* getSourceProposedPlanReferenceForPendingTurnStart(threadId);
  });

  const markSourceProposedPlanImplemented = Effect.fnUntraced(function* (
    sourceThreadId: ThreadId,
    sourcePlanId: OrchestrationProposedPlanId,
    implementationThreadId: ThreadId,
    implementedAt: string,
  ) {
    const sourceThread = yield* getThreadDetail(sourceThreadId);
    const sourcePlan = sourceThread?.proposedPlans.find((entry) => entry.id === sourcePlanId);
    if (!sourceThread || !sourcePlan || sourcePlan.implementedAt !== null) {
      return;
    }

    yield* orchestrationEngine.dispatch({
      type: "thread.proposed-plan.upsert",
      commandId: CommandId.makeUnsafe(
        `provider:source-proposed-plan-implemented:${implementationThreadId}:${sourcePlanId}`,
      ),
      threadId: sourceThread.id,
      proposedPlan: {
        ...sourcePlan,
        implementedAt,
        implementationThreadId,
        updatedAt: implementedAt,
      },
      createdAt: implementedAt,
    });
  });

  /** Settles pending interactions whose callback is gone; turn-scoped events match on turnId, only session.exited on generation. */
  const settleUnanswerablePendingInteractions = (
    threadId: ThreadId,
    event: ProviderRuntimeEvent,
    now: string,
    scopeFilter?: (row: ProjectionPendingInteraction) => boolean,
  ) =>
    Effect.gen(function* () {
      const rows = yield* pendingInteractions.listUnsettled({ threadId });
      for (const row of rows) {
        if (scopeFilter && !scopeFilter(row)) continue;
        const requestKind = pendingInteractionRequestKind(row.interactionKind);
        yield* orchestrationEngine.dispatch(
          buildStalePendingRequestSettlementCommand({
            threadId,
            commandId: providerCommandId(event, `stale-pending-${requestKind}`, row.requestId),
            requestKind,
            requestId: row.requestId,
            lifecycleGeneration: row.lifecycleGeneration,
            now,
          }),
        );
      }
    });

  const processRuntimeEvent = (
    event: ProviderRuntimeEvent,
    runtimeSequence: number,
    suppressProgressActivity = false,
    rebuildAcceptedProgress = false,
  ) =>
    Effect.gen(function* () {
      const now = event.createdAt;
      const needsHeavyThreadDetail = eventNeedsHeavyThreadDetail(event);
      const allowDeltaShellCache = !needsHeavyThreadDetail && event.type === "content.delta";
      if (!allowDeltaShellCache) {
        deltaThreadShellCache.delete(event.threadId);
      }
      const parentThread = needsHeavyThreadDetail
        ? yield* getThreadDetail(event.threadId)
        : yield* getThreadShellDetail(event.threadId, {
            allowDeltaCache: allowDeltaShellCache,
          });
      if (!parentThread) return;

      // A nested spawn hangs off the main thread but records the spawning child as its source so the nesting is kept.
      const eventProviderThreadId = normalizeNonEmptyString(event.providerRefs?.providerThreadId);
      const eventProviderParentThreadId = normalizeNonEmptyString(
        event.providerRefs?.providerParentThreadId,
      );
      const spawningThreadId =
        eventProviderThreadId !== undefined &&
        eventProviderParentThreadId !== undefined &&
        eventProviderThreadId !== eventProviderParentThreadId
          ? ThreadId.makeUnsafe(`subagent:${parentThread.id}:${eventProviderThreadId}`)
          : parentThread.id;

      const ensureSubagentThread = (
        providerThreadId: string,
        identity?: Pick<
          SubagentIdentity,
          "agentId" | "nickname" | "role" | "model" | "modelIsRequestedHint" | "prompt"
        >,
        options?: { readonly spawnedByThreadId?: ThreadId },
      ) =>
        Effect.gen(function* () {
          const childThreadId = ThreadId.makeUnsafe(
            `subagent:${parentThread.id}:${providerThreadId}`,
          );
          const sourceTurnId = toTurnId(event.turnId) ?? null;
          const sourceThreadId =
            options?.spawnedByThreadId !== undefined && options.spawnedByThreadId !== childThreadId
              ? options.spawnedByThreadId
              : parentThread.id;
          // One event can name the child as receiver and provider thread, so re-read after any earlier dispatch in this handler.
          const existingThread = needsHeavyThreadDetail
            ? yield* projectionSnapshotQuery.getThreadDetailWithoutActivitiesById(childThreadId)
            : Option.map(
                yield* projectionSnapshotQuery.getThreadShellById(childThreadId),
                threadDetailFromShell,
              );
          const resolvedModelSelection =
            identity?.model && identity.modelIsRequestedHint !== true
              ? identity.model === parentThread.modelSelection.model
                ? parentThread.modelSelection
                : {
                    ...parentThread.modelSelection,
                    model: identity.model,
                  }
              : undefined;

          if (Option.isNone(existingThread)) {
            // thread.create is decided against tombstones, so re-creating a deleted child is rejected durably and replays keep failing; drop it instead.
            if (yield* projectionSnapshotQuery.threadIdExistsIncludingDeleted(childThreadId)) {
              yield* Effect.logDebug("provider runtime ingestion skipped deleted subagent thread", {
                eventId: event.eventId,
                eventType: event.type,
                threadId: childThreadId,
              });
              return undefined;
            }
            const slot = yield* claimNativeChildSlot(parentThread.id, sourceTurnId, childThreadId);
            if (!slot.admitted) {
              yield* Effect.logWarning("provider runtime ingestion capped native subagents", {
                eventId: event.eventId,
                threadId: parentThread.id,
                childThreadId,
                cap: MAX_NATIVE_CHILDREN_PER_PARENT_TURN,
              });
              if (slot.firstOverflow) {
                const overflowId = EventId.makeUnsafe(
                  `provider-native-child-overflow:${slot.budgetKey}`,
                );
                yield* orchestrationEngine
                  .dispatch({
                    type: "thread.activity.append",
                    commandId: CommandId.makeUnsafe(
                      `provider:native-child-overflow:${slot.budgetKey}`,
                    ),
                    threadId: parentThread.id,
                    activity: {
                      id: overflowId,
                      tone: "error",
                      kind: "subagent.materialization.capped",
                      summary: `Subagent limit reached: Qooqi shows up to ${MAX_NATIVE_CHILDREN_PER_PARENT_TURN} subagents per turn. Additional subagents keep running, but their work is not shown.`,
                      payload: {
                        source: "provider_native",
                        cap: MAX_NATIVE_CHILDREN_PER_PARENT_TURN,
                      },
                      turnId: sourceTurnId,
                      createdAt: now,
                    },
                    createdAt: now,
                  })
                  .pipe(
                    Effect.catchTag(
                      "OrchestrationCommandIdentityCollisionError",
                      () => Effect.void,
                    ),
                  );
              }
              return undefined;
            }
            yield* orchestrationEngine.dispatch({
              type: "thread.create",
              commandId: providerCommandId(event, "subagent-thread-create", childThreadId),
              threadId: childThreadId,
              projectId: parentThread.projectId,
              title: subagentThreadTitle({
                nickname: identity?.nickname,
                role: identity?.role,
                prompt: identity?.prompt,
              }),
              modelSelection: resolvedModelSelection ?? parentThread.modelSelection,
              runtimeMode: parentThread.runtimeMode,
              interactionMode: parentThread.interactionMode,
              envMode: parentThread.envMode,
              branch: parentThread.branch,
              worktreePath: parentThread.worktreePath,
              associatedWorktreePath: parentThread.associatedWorktreePath,
              associatedWorktreeBranch: parentThread.associatedWorktreeBranch,
              associatedWorktreeRef: parentThread.associatedWorktreeRef,
              parentThreadId: parentThread.id,
              creationSource: "provider_native",
              sourceThreadId,
              ...(sourceTurnId !== null ? { sourceTurnId } : {}),
              subagentAgentId: identity?.agentId ?? null,
              subagentNickname: identity?.nickname ?? null,
              subagentRole: identity?.role ?? null,
              createdAt: now,
            });
          } else {
            const existingThreadShell = existingThread.value;
            const nextTitle = nextSubagentThreadTitle(existingThreadShell, identity);
            if (
              identity?.agentId !== undefined ||
              identity?.nickname !== undefined ||
              identity?.role !== undefined ||
              (identity?.model !== undefined && identity.modelIsRequestedHint !== true) ||
              nextTitle !== undefined
            ) {
              yield* orchestrationEngine.dispatch({
                type: "thread.meta.update",
                commandId: providerCommandId(event, "subagent-thread-meta-update", childThreadId),
                threadId: childThreadId,
                ...(nextTitle !== undefined ? { title: nextTitle } : {}),
                parentThreadId: parentThread.id,
                ...(resolvedModelSelection !== undefined &&
                existingThreadShell.modelSelection.model !== resolvedModelSelection.model
                  ? { modelSelection: resolvedModelSelection }
                  : {}),
                ...(identity?.agentId !== undefined ? { subagentAgentId: identity.agentId } : {}),
                ...(identity?.nickname !== undefined
                  ? { subagentNickname: identity.nickname }
                  : {}),
                ...(identity?.role !== undefined ? { subagentRole: identity.role } : {}),
              });
            }
          }

          return {
            threadId: childThreadId,
            thread: Option.match(existingThread, {
              onSome: (thread) => thread,
              onNone: () => ({
                ...parentThread,
                id: childThreadId,
                title: subagentThreadTitle({
                  nickname: identity?.nickname,
                  role: identity?.role,
                  prompt: identity?.prompt,
                }),
                parentThreadId: parentThread.id,
                creationSource: "provider_native" as const,
                sourceThreadId,
                sourceTurnId,
                gatewayOperationId: null,
                gatewayOperationIndex: null,
                subagentAgentId: identity?.agentId ?? null,
                subagentNickname: identity?.nickname ?? null,
                subagentRole: identity?.role ?? null,
                modelSelection: resolvedModelSelection ?? parentThread.modelSelection,
                latestTurn: null,
                messages: [],
                proposedPlans: [],
                checkpoints: [],
                session: null,
                createdAt: now,
                updatedAt: now,
              }),
            }),
          };
        });

      const collabPayload = extractCollabPayload(event);
      const collabItem = asObject(collabPayload?.item) ?? collabPayload;
      const isCollabToolEvent =
        (event.type === "item.started" ||
          event.type === "item.updated" ||
          event.type === "item.completed") &&
        event.payload.itemType === "collab_agent_tool_call" &&
        collabItem !== undefined;
      if (isCollabToolEvent && collabItem) {
        const receiverThreadIds = collectSubagentProviderThreadIds(collabItem);
        const identityDirectory = buildSubagentIdentityDirectory(
          extractSubagentIdentityHints(collabItem),
        );
        for (const receiverThreadId of receiverThreadIds) {
          // A subagent messaging the conversation that launched it (Codex root) names it as receiver; it is not a new subagent.
          if (receiverThreadId === eventProviderParentThreadId) {
            continue;
          }
          yield* ensureSubagentThread(
            receiverThreadId,
            resolveSubagentIdentityFromDirectory(identityDirectory, {
              providerThreadId: receiverThreadId,
            }) as SubagentIdentity | undefined,
            { spawnedByThreadId: spawningThreadId },
          );
        }
      }

      const targetThreadResolution =
        eventProviderThreadId !== undefined &&
        eventProviderParentThreadId !== undefined &&
        eventProviderThreadId !== eventProviderParentThreadId
          ? yield* ensureSubagentThread(
              eventProviderThreadId,
              extractSubagentIdentity(event, eventProviderThreadId),
            )
          : { threadId: parentThread.id, thread: parentThread };
      if (targetThreadResolution === undefined) {
        return;
      }
      const thread = targetThreadResolution.thread;

      // A late completion can empty a replacement's buffer if a provider reuses an item ID; discard obsolete events early and recheck at dispatch.
      if (
        ((event.type === "content.delta" && event.payload.streamKind === "assistant_text") ||
          (event.type === "item.completed" && event.payload.itemType === "assistant_message")) &&
        event.turnId !== undefined &&
        (yield* orchestrationEngine.isAssistantTurnRemoved(
          thread.id,
          TurnId.makeUnsafe(event.turnId),
        ))
      ) {
        return;
      }

      const subagentBriefText =
        event.type === "item.completed" &&
        event.payload.itemType === "user_message" &&
        thread.id !== parentThread.id
          ? normalizeNonEmptyString(event.payload.detail)
          : undefined;
      if (subagentBriefText !== undefined) {
        const briefKey = event.itemId ?? event.eventId;
        yield* orchestrationEngine.dispatch({
          type: "thread.messages.import",
          commandId: providerCommandId(event, "subagent-brief", thread.id),
          threadId: thread.id,
          messages: [
            {
              messageId: MessageId.makeUnsafe(`subagent-brief:${thread.id}:${briefKey}`),
              role: "user",
              text: subagentBriefText,
              dispatchOrigin: "agent",
              createdAt: now,
              updatedAt: now,
            },
          ],
          createdAt: now,
        });
      }

      // Every runtime event counts as activity for worker-monitoring silence, throttled to one write per thread per ~15s.
      const LAST_ACTIVITY_FLUSH_INTERVAL_MS = 15_000;
      const activityAtMs = Date.parse(now);
      const flushMap = yield* Ref.get(lastActivityFlushByThreadRef);
      const lastFlush = flushMap.get(thread.id);
      if (lastFlush === undefined || activityAtMs - lastFlush >= LAST_ACTIVITY_FLUSH_INTERVAL_MS) {
        flushMap.set(thread.id, activityAtMs);
        yield* projectionThreadSessionRepository
          .touchLastActivity({
            threadId: thread.id,
            activityAt: now,
            isProgress: isWorkerProgressRuntimeEvent(event),
          })
          .pipe(Effect.catchCause(() => Effect.void));
      }

      if (isRowMakingProviderRuntimeEvent(event)) {
        for (const state of segmentStateByThreadId.get(thread.id)?.values() ?? []) {
          if (state.hasText) {
            state.splitPending = true;
          }
        }
      }
      const activeTurnId = thread.session?.activeTurnId ?? null;
      const isTerminalTurnEvent = event.type === "turn.completed" || event.type === "turn.aborted";
      const rawEventTurnId = toTurnId(event.turnId);
      if (event.type === "turn.started" && rawEventTurnId) {
        yield* rememberOutstandingTurn(thread.id, rawEventTurnId, event.lifecycleGeneration);
      }
      const hasAmbiguousTurns =
        isTerminalTurnEvent &&
        ((yield* Ref.get(outstandingTurnIdsByThreadRef)).get(thread.id)?.size ?? 0) > 1;
      const terminalApplicability = isTerminalTurnEvent
        ? classifyTerminalTurnApplicability({
            activeTurnId,
            eventTurnId: rawEventTurnId,
            hasAmbiguousTurns,
          })
        : undefined;
      const eventTurnId =
        terminalApplicability?.resolvedTurnId !== undefined
          ? TurnId.makeUnsafe(terminalApplicability.resolvedTurnId)
          : rawEventTurnId;
      const isAmbiguousTerminal = terminalApplicability?.reason === "ambiguous-missing-turn-id";
      if (event.type === "turn.started" && rawEventTurnId) {
        yield* Cache.set(finalizedTurnKeys, providerTurnKey(thread.id, rawEventTurnId), false);
      }

      const shouldApplyThreadLifecycle =
        event.type === "turn.started"
          ? !STRICT_PROVIDER_LIFECYCLE_GUARD ||
            isStartedTurnApplicable({
              activeTurnId,
              eventTurnId,
              reviewContinuationOf: event.payload.reviewContinuationOf,
            })
          : event.type === "session.exited" && thread.id !== parentThread.id
            ? rawEventTurnId === undefined ||
              activeTurnId === null ||
              rawEventTurnId === activeTurnId
            : !isTerminalTurnEvent || (terminalApplicability?.applicable ?? true);

      // A started tool call counts as activity while it runs (a 12-minute test suite must not look silent); INSERT OR IGNORE/DELETE is replay-safe.
      if (
        event.type === "item.started" &&
        event.itemId !== undefined &&
        isToolLifecycleItemType(event.payload.itemType)
      ) {
        yield* projectionThreadSessionRepository
          .markToolStarted({
            threadId: thread.id,
            itemId: event.itemId,
            turnId: rawEventTurnId ?? null,
            startedAt: now,
            startedEventId: event.eventId,
          })
          .pipe(Effect.catchCause(() => Effect.void));
      }
      if (
        event.type === "item.completed" &&
        event.itemId !== undefined &&
        (rawEventTurnId === undefined ||
          activeTurnId === null ||
          rawEventTurnId === activeTurnId) &&
        isToolLifecycleItemType(event.payload.itemType)
      ) {
        yield* projectionThreadSessionRepository
          .markToolFinished({
            threadId: thread.id,
            itemId: event.itemId,
          })
          .pipe(Effect.catchCause(() => Effect.void));
      }
      if (event.type === "turn.started" && eventTurnId && shouldApplyThreadLifecycle) {
        if (event.payload.reviewContinuationOf) {
          yield* forgetOutstandingTurn(thread.id, event.payload.reviewContinuationOf);
        }
        yield* projectionThreadSessionRepository
          .clearActiveTools({
            threadId: thread.id,
            exceptTurnId: eventTurnId,
          })
          .pipe(Effect.catchCause(() => Effect.void));
      }
      if (
        ((isTerminalTurnEvent && !isAmbiguousTerminal) || event.type === "session.exited") &&
        shouldApplyThreadLifecycle
      ) {
        yield* projectionThreadSessionRepository
          .clearActiveTools({
            threadId: thread.id,
          })
          .pipe(Effect.catchCause(() => Effect.void));
      }
      if (event.type === "session.exited") {
        flushMap.delete(thread.id);
      }

      if (isTerminalTurnEvent) {
        if (eventTurnId) {
          yield* forgetOutstandingTurn(thread.id, eventTurnId);
        }
        if (terminalApplicability?.reason === "ambiguous-missing-turn-id") {
          yield* Effect.logWarning("provider.runtime.ambiguous_terminal_event_ignored", {
            threadId: thread.id,
            eventType: event.type,
          });
        }
      }
      if (event.type === "turn.started" && eventTurnId) {
        startComputerTurnTiming(thread.id, eventTurnId);
        yield* matchStartedTurnAssistantDeliveryMode(thread.id, eventTurnId);
      }
      if (isTerminalTurnEvent && eventTurnId) {
        yield* matchStartedTurnAssistantDeliveryMode(thread.id, eventTurnId, {
          recordUnmatched: false,
        });
      }
      const acceptedTurnStartedSourcePlan =
        event.type === "turn.started" && shouldApplyThreadLifecycle
          ? yield* getSourceProposedPlanReferenceForAcceptedTurnStart(thread.id, eventTurnId)
          : null;

      // Release at the accepted lifecycle seam, keeping explicit terminal ids; a turnless ambiguous completion proves neither turn ended.
      const computerSessionEnded =
        event.type === "session.exited" ||
        event.type === "runtime.error" ||
        (event.type === "session.state.changed" &&
          (event.payload.state === "stopped" || event.payload.state === "error"));
      const shouldReleaseTurnResources =
        computerSessionEnded ||
        (isTerminalTurnEvent &&
          (eventTurnId !== undefined || (shouldApplyThreadLifecycle && !hasAmbiguousTurns)));
      const releasedTurnId = isTerminalTurnEvent
        ? eventTurnId
        : (rawEventTurnId ?? activeTurnId ?? undefined);
      if (Option.isSome(computerService) && shouldReleaseTurnResources) {
        endComputerTurnTiming(thread.id, releasedTurnId);
        yield* Effect.tryPromise(() =>
          computerService.value.manager.releaseDesktopControl(thread.id, releasedTurnId),
        ).pipe(
          Effect.catchCause(() =>
            Effect.logWarning("computer desktop lease release failed", {
              threadId: thread.id,
              turnId: releasedTurnId,
              eventType: event.type,
            }),
          ),
        );
      }

      const outstandingTurns = (yield* Ref.get(outstandingTurnIdsByThreadRef)).get(thread.id);
      const generation = event.lifecycleGeneration;
      const sessionEndsObservedTurns =
        computerSessionEnded &&
        event.type !== "runtime.error" &&
        (rawEventTurnId === undefined ||
          (outstandingTurns?.has(rawEventTurnId) === true &&
            (activeTurnId === null ||
              rawEventTurnId === activeTurnId ||
              (generation !== undefined && outstandingTurns?.get(activeTurnId) !== generation))));
      if (Option.isSome(deviceService) && shouldReleaseTurnResources) {
        const endedDeviceTurns = new Set<TurnId>();
        if (
          releasedTurnId !== undefined &&
          (!computerSessionEnded ||
            rawEventTurnId !== undefined ||
            generation === undefined ||
            outstandingTurns?.get(releasedTurnId) === generation)
        )
          endedDeviceTurns.add(releasedTurnId);
        if (sessionEndsObservedTurns) {
          for (const [turnId, heldGeneration] of outstandingTurns ?? []) {
            if (generation === undefined || heldGeneration === generation)
              endedDeviceTurns.add(turnId);
          }
        }
        if (endedDeviceTurns.size === 0 && generation === undefined)
          deviceService.value.manager.endAgentTurn(thread.id);
        for (const turnId of endedDeviceTurns)
          deviceService.value.manager.endAgentTurn(thread.id, turnId);
      }

      if (event.type === "session.started") {
        yield* settleUnanswerablePendingInteractions(thread.id, event, now);
      }

      if (
        event.type === "session.started" ||
        event.type === "session.state.changed" ||
        event.type === "session.exited" ||
        event.type === "thread.started" ||
        event.type === "turn.started" ||
        event.type === "turn.completed" ||
        event.type === "turn.aborted"
      ) {
        let nextActiveTurnId = activeTurnId;
        if (event.type === "turn.started") {
          nextActiveTurnId = eventTurnId ?? null;
        } else if (
          isTerminalTurnEvent ||
          event.type === "session.exited" ||
          (event.type === "session.state.changed" &&
            (event.payload.state === "ready" ||
              event.payload.state === "stopped" ||
              event.payload.state === "error"))
        ) {
          nextActiveTurnId = null;
        }
        const status = (() => {
          switch (event.type) {
            case "session.state.changed":
              return event.payload.state === "waiting" ? "running" : event.payload.state;
            case "turn.started":
              return "running";
            case "session.exited":
              return "stopped";
            case "turn.completed": {
              const turnState = runtimeTurnState(event);
              if (turnState === "failed") return "error";
              if (turnState === "interrupted" || turnState === "cancelled") {
                return "interrupted";
              }
              return "ready";
            }
            case "turn.aborted":
              return "interrupted";
            case "session.started":
            case "thread.started":
              return activeTurnId !== null ? "running" : "ready";
          }
        })();
        let lastError = thread.session?.lastError ?? null;
        if (event.type === "session.state.changed" && event.payload.state === "error") {
          lastError = event.payload.reason ?? lastError ?? "Provider session error";
        } else if (status === "error") {
          lastError =
            asString(runtimePayloadRecord(event)?.errorMessage) ?? lastError ?? "Turn failed";
        } else if (status === "ready" || status === "interrupted") {
          lastError = null;
        }

        if (shouldApplyThreadLifecycle) {
          if (event.type === "turn.started" && acceptedTurnStartedSourcePlan !== null) {
            yield* markSourceProposedPlanImplemented(
              acceptedTurnStartedSourcePlan.sourceThreadId,
              acceptedTurnStartedSourcePlan.sourcePlanId,
              thread.id,
              now,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "provider runtime ingestion failed to mark source proposed plan",
                  {
                    eventId: event.eventId,
                    eventType: event.type,
                    cause: Cause.pretty(cause),
                  },
                ),
              ),
            );
          }

          let terminalRecovery: import("@qooqi/contracts").UsageLimitRecovery | undefined;
          if (
            event.type === "turn.completed" &&
            event.payload.state === "failed" &&
            event.payload.usageLimit?.resetAt &&
            eventTurnId &&
            Option.isSome(recoverySettings)
          ) {
            const settings = yield* recoverySettings.value.getSettings;
            const current = (yield* orchestrationEngine.getReadModel()).threads.find(
              (entry) => entry.id === thread.id,
            );
            const source = current?.usageLimitRecoverySource;
            if (
              settings.autoResumeAfterUsageLimits &&
              source?.turnId === eventTurnId &&
              source.policyEpoch === settings.usageLimitRecoveryEpoch &&
              source.bindingKey !== "pending"
            ) {
              terminalRecovery = {
                id: `usage-limit:${event.eventId}`,
                turnId: eventTurnId,
                resetAt: event.payload.usageLimit.resetAt,
                autoResume: true,
                provider: event.provider,
                providerInstanceId:
                  event.providerInstanceId ??
                  thread.session?.providerInstanceId ??
                  readModelSelectionProviderInstanceId(thread.modelSelection) ??
                  event.provider,
                model: current?.modelSelection.model ?? thread.modelSelection.model,
                bindingKey: source.bindingKey,
                policyEpoch: source.policyEpoch,
              };
            }
          }

          const negotiatedSteering =
            event.type === "turn.started" && event.provider === "antigravity"
              ? event.payload.supportsNativeTurnSteering
              : event.type !== "session.exited" && thread.session?.providerName === event.provider
                ? thread.session.supportsNativeTurnSteering
                : undefined;
          yield* orchestrationEngine.dispatch({
            type: "thread.session.set",
            ...(terminalRecovery ? { usageLimitRecovery: terminalRecovery } : {}),
            commandId: providerCommandId(event, "thread-session-set", thread.id),
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status,
              providerName: event.provider,
              providerInstanceId:
                event.providerInstanceId ??
                thread.session?.providerInstanceId ??
                readModelSelectionProviderInstanceId(thread.modelSelection),
              runtimeMode: thread.session?.runtimeMode ?? "full-access",
              ...(negotiatedSteering !== undefined
                ? { supportsNativeTurnSteering: negotiatedSteering }
                : {}),
              activeTurnId: nextActiveTurnId,
              lastError,
              updatedAt: now,
            },
            createdAt: now,
          });

          if (event.type === "turn.started" && eventTurnId && Option.isSome(recoverySettings)) {
            const settings = yield* recoverySettings.value.getSettings;
            const frozenSource = (yield* orchestrationEngine.getReadModel()).threads.find(
              (entry) => entry.id === thread.id,
            )?.usageLimitRecoverySource;
            if (
              settings.autoResumeAfterUsageLimits &&
              event.createdAt >= recoveryLiveAfter &&
              frozenSource?.turnId !== eventTurnId &&
              frozenSource?.admissionSequence !== undefined &&
              frozenSource.policyEpoch === settings.usageLimitRecoveryEpoch &&
              orchestrationEngine.hasThreadStopAfter !== undefined &&
              !(yield* orchestrationEngine.hasThreadStopAfter(
                thread.id,
                frozenSource.admissionSequence,
                eventTurnId,
              ))
            ) {
              yield* orchestrationEngine.dispatch({
                type: "thread.usage-limit.source",
                expectedBindingKey: frozenSource.bindingKey,
                commandId: providerCommandId(event, "usage-limit-source-pending", thread.id),
                threadId: thread.id,
                source: {
                  turnId: eventTurnId,
                  admissionSequence: frozenSource.admissionSequence,
                  bindingKey: "pending",
                  policyEpoch: settings.usageLimitRecoveryEpoch,
                },
                createdAt: now,
              });
              const instanceId =
                event.providerInstanceId ??
                thread.session?.providerInstanceId ??
                readModelSelectionProviderInstanceId(thread.modelSelection) ??
                event.provider;
              const identityProject = yield* getProjectShell(thread);
              const workingDirectory = identityProject
                ? resolveThreadWorkspaceCwd({ thread, projects: [identityProject] })
                : undefined;
              const bindingKey = yield* providerUsageRecoveryBindingKey({
                provider: event.provider,
                instanceId,
                ...(workingDirectory ? { workingDirectory } : {}),
                ...(identityProject?.workspaceRoot
                  ? { projectRoot: identityProject.workspaceRoot }
                  : {}),
              }).pipe(
                Effect.provideService(ServerSettingsService, recoverySettings.value),
                Effect.provideService(ServerConfig, serverConfig),
                Effect.timeoutOption("8 seconds"),
                Effect.tap((result) =>
                  Option.isNone(result)
                    ? Effect.logWarning(
                        "usage-limit recovery unavailable: provider account binding timed out",
                        { threadId: thread.id, turnId: eventTurnId, provider: event.provider },
                      )
                    : Effect.void,
                ),
                Effect.map((result) => Option.getOrNull(result)),
                Effect.catch(() => Effect.succeed(null)),
              );
              if (bindingKey)
                yield* orchestrationEngine.dispatch({
                  type: "thread.usage-limit.source",
                  commandId: providerCommandId(event, "usage-limit-source", thread.id),
                  expectedBindingKey: "pending",
                  threadId: thread.id,
                  source: {
                    turnId: eventTurnId,
                    admissionSequence: frozenSource.admissionSequence,
                    bindingKey,
                    policyEpoch: settings.usageLimitRecoveryEpoch,
                  },
                  createdAt: now,
                });
            }
            const current = (yield* orchestrationEngine.getReadModel()).threads.find(
              (entry) => entry.id === thread.id,
            );
            if (current?.usageLimitRecovery?.state === "resuming")
              yield* orchestrationEngine.dispatch({
                type: "thread.usage-limit.started",
                commandId: providerCommandId(event, "usage-limit-started", thread.id),
                threadId: thread.id,
                recoveryId: current.usageLimitRecovery.id,
                turnId: eventTurnId,
                createdAt: now,
              });
          }
          if (isTerminalTurnEvent && eventTurnId) {
            const before = (yield* orchestrationEngine.getReadModel()).threads.find(
              (entry) => entry.id === thread.id,
            );
            const priorRecovery = before?.usageLimitRecovery;
            if (
              priorRecovery?.state === "resuming" &&
              priorRecovery.resumedTurnId === eventTurnId
            ) {
              yield* orchestrationEngine.dispatch({
                type: "thread.usage-limit.finish",
                commandId: providerCommandId(event, "usage-limit-finish", thread.id),
                threadId: thread.id,
                recoveryId: priorRecovery.id,
                turnId: eventTurnId,
                createdAt: now,
              });
            }
          }

          const isDevinWedgeRecoveryCancellation =
            event.provider === "devin" &&
            event.type === "turn.completed" &&
            event.payload.state === "cancelled" &&
            event.payload.stopReason === "qooqi-devin.wedge-recovery";
          if (isTerminalTurnEvent && !isDevinWedgeRecoveryCancellation) {
            // The command read model advances synchronously with goal tools; read it so a fast terminal event cannot overtake goal metadata.
            const settledThread = (yield* orchestrationEngine.getReadModel()).threads.find(
              (candidate) => candidate.id === thread.id,
            );
            if (
              settledThread &&
              settledThread.deletedAt == null &&
              settledThread.archivedAt == null &&
              !isExpiredSidechat(settledThread) &&
              settledThread.parentThreadId == null &&
              Boolean(activeThreadGoal(settledThread)?.trim()) &&
              settledThread.goalPausedAt == null
            ) {
              if (event.type === "turn.completed" && runtimeTurnState(event) === "completed") {
                yield* orchestrationEngine.dispatch({
                  type: "thread.goal.continue",
                  commandId: providerCommandId(event, "goal-continue", thread.id),
                  threadId: thread.id,
                  goalStartedAt: settledThread.goalStartedAt ?? null,
                  trigger: "turn-completed",
                  ...(eventTurnId !== undefined ? { sourceTurnId: eventTurnId } : {}),
                  createdAt: now,
                });
              } else {
                yield* orchestrationEngine.dispatch({
                  type: "thread.meta.update",
                  commandId: providerCommandId(event, "goal-auto-pause", thread.id),
                  threadId: thread.id,
                  goalPaused: true,
                });
              }
            }
          }
        }
      }

      // A turn or session ending without restart takes its callbacks with it; Claude settles its own.
      if (
        event.provider !== "claudeAgent" &&
        !event.providerRefs?.providerParentThreadId &&
        isTerminalTurnEvent &&
        eventTurnId !== undefined
      ) {
        // Turn-scoped by default since overlapping sends share a generation; turnless rows settle only when the last outstanding turn drains.
        const remainingOutstandingTurns = (yield* Ref.get(outstandingTurnIdsByThreadRef)).get(
          thread.id,
        );
        const settlesTurnlessRows = (remainingOutstandingTurns?.size ?? 0) === 0;
        const terminalGeneration = event.lifecycleGeneration;
        yield* settleUnanswerablePendingInteractions(
          thread.id,
          event,
          now,
          (row) =>
            row.turnId === eventTurnId ||
            (row.turnId === null &&
              settlesTurnlessRows &&
              (terminalGeneration === undefined ||
                row.lifecycleGeneration === null ||
                row.lifecycleGeneration === terminalGeneration)),
        );
      } else if (shouldApplyThreadLifecycle && event.type === "session.exited") {
        const exitedGeneration = event.lifecycleGeneration;
        yield* settleUnanswerablePendingInteractions(
          thread.id,
          event,
          now,
          exitedGeneration === undefined
            ? undefined
            : (row) => row.lifecycleGeneration === exitedGeneration,
        );
      }

      if (event.type === "user-input.resolved") {
        const inferredRuntimeMode = inferRuntimeModeFromUserInputAnswers(event.payload.answers);
        if (inferredRuntimeMode && inferredRuntimeMode !== thread.runtimeMode) {
          yield* orchestrationEngine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: providerCommandId(event, "thread-runtime-mode-set", thread.id),
            threadId: thread.id,
            runtimeMode: inferredRuntimeMode,
            createdAt: now,
          });
        }
        if (
          (event.provider === "omp" || event.provider === "antigravity") &&
          event.payload.planApproved === true &&
          thread.interactionMode === "plan" &&
          activeTurnId !== null &&
          rawEventTurnId === activeTurnId
        ) {
          yield* orchestrationEngine
            .dispatch({
              type: "thread.interaction-mode.set",
              commandId: providerCommandId(event, "thread-interaction-mode-set", thread.id),
              threadId: thread.id,
              interactionMode: "default",
              planApprovalTurnId: activeTurnId,
              createdAt: now,
            })
            .pipe(
              Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
                error.detail === COMMAND_PRODUCED_NO_EVENTS ? Effect.void : Effect.fail(error),
              ),
            );
        }
      }

      const toolOutputKey = event.itemId
        ? `${event.threadId}:${event.turnId ?? "no-turn"}:${event.itemId}`
        : null;
      if (
        toolOutputKey &&
        event.type === "content.delta" &&
        (event.payload.streamKind === "command_output" ||
          event.payload.streamKind === "file_change_output") &&
        event.payload.delta.length > 0
      ) {
        yield* appendBufferedToolOutput(toolOutputKey, event.payload.delta, runtimeSequence);
      }

      const reasoningSummaryKey = reasoningSummaryBufferKey(event, thread.id);
      if (reasoningSummaryKey && event.type === "content.delta" && event.payload.delta.length > 0) {
        yield* appendBufferedReasoningSummary(reasoningSummaryKey, event, runtimeSequence);
        yield* publishReasoningPreview(reasoningSummaryKey, thread.id);
      }

      const assistantDelta =
        event.type === "content.delta" && event.payload.streamKind === "assistant_text"
          ? event.payload.delta
          : undefined;
      const proposedPlanDelta =
        event.type === "turn.proposed.delta" ? event.payload.delta : undefined;

      if (assistantDelta && assistantDelta.length > 0) {
        const assistantMessageId = MessageId.makeUnsafe(
          `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
        );
        const turnId = toTurnId(event.turnId);
        const turnFinalized = turnId !== undefined && (yield* isTurnFinalized(thread.id, turnId));
        if (turnId && !turnFinalized) {
          yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
          // Some providers emit content before or without turn.started; the first assistant delta binds the FIFO request mode before delivery.
          yield* matchStartedTurnAssistantDeliveryMode(thread.id, turnId);
          yield* Cache.invalidate(
            skippedEmptyAssistantMessageByTurnKey,
            providerTurnKey(thread.id, turnId),
          );
        }

        const assistantDeliveryMode = yield* getAssistantDeliveryMode(
          thread.id,
          turnId ?? activeTurnId ?? undefined,
        );
        const lateForFinalizedTurn = turnFinalized && assistantDeliveryMode !== "buffered";
        if (turnId && turnFinalized && !lateForFinalizedTurn) {
          yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
        }
        // A new segment starts at the first delta or after a row-making event; a retried journal row reuses its decision so fingerprints match.
        const statesForThread = segmentStateByThreadId.get(thread.id) ?? new Map();
        segmentStateByThreadId.set(thread.id, statesForThread);
        const segmentState: AssistantSegmentState = statesForThread.get(assistantMessageId) ?? {
          hasText: false,
          splitPending: false,
        };
        statesForThread.set(assistantMessageId, segmentState);
        const startsNewSegment =
          segmentState.lastSequence === runtimeSequence
            ? segmentState.lastStartedNewSegment === true
            : !segmentState.hasText || segmentState.splitPending;
        const segmentStartedAt = startsNewSegment ? now : undefined;
        segmentState.hasText = true;
        segmentState.splitPending = false;
        segmentState.lastSequence = runtimeSequence;
        segmentState.lastStartedNewSegment = startsNewSegment;
        const bufferedSegmentKey = assistantMessageSegmentKey(thread.id, assistantMessageId);
        if (lateForFinalizedTurn) {
          const known = yield* projectionThreadMessageRepository.getByThreadAndMessageId({
            threadId: thread.id,
            messageId: assistantMessageId,
          });
          const commandId = providerCommandId(event, "assistant-delta-late", assistantMessageId);
          const settled =
            Option.isSome(known) && known.value.role === "assistant" && !known.value.isStreaming;
          const prepared = settled
            ? yield* stageInlineMessageImages(
                thread.id,
                assistantMessageId,
                commandId,
                assistantDelta,
              )
            : undefined;
          yield* dispatchAssistantMessage({
            type: "thread.message.assistant.delta",
            commandId,
            threadId: thread.id,
            messageId: assistantMessageId,
            delta: assistantDelta,
            ...(prepared?.attachments !== undefined ? { attachments: prepared.attachments } : {}),
            ...(turnId ? { turnId } : {}),
            createdAt: now,
          });
          if (!settled) {
            yield* completeAssistantMessage({
              event,
              commandTag: "assistant-complete-late",
              threadId: thread.id,
              messageId: assistantMessageId,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          }
          yield* clearAssistantMessageState(thread.id, assistantMessageId);
        } else if (assistantDeliveryMode === "buffered") {
          if (!alreadyApplied(segmentState.bufferedThroughSequence, runtimeSequence)) {
            const existingText = yield* getBufferedAssistantText(assistantMessageId);
            const nextText = `${existingText}${assistantDelta}`;
            if (nextText.length > MAX_BUFFERED_ASSISTANT_CHARS) {
              // Safety valve: flush the whole buffered text to cap memory; spill is dispatched before buffers change so a retry rebuilds the same chunk.
              yield* dispatchAssistantMessage({
                type: "thread.message.assistant.delta",
                commandId: providerCommandId(
                  event,
                  "assistant-delta-buffer-spill",
                  assistantMessageId,
                ),
                threadId: thread.id,
                messageId: assistantMessageId,
                delta: nextText,
                ...(turnId ? { turnId } : {}),
                createdAt: now,
              });
              bufferedTextSegmentsByMessageKey.delete(bufferedSegmentKey);
              bufferedTextSpilledByMessageKey.add(bufferedSegmentKey);
              yield* Cache.invalidate(bufferedAssistantTextByMessageId, assistantMessageId);
            } else {
              // A row-making event closes the segment, so the final flush fans segments out as separate deltas to keep the interleaved boundaries.
              if (!bufferedTextSpilledByMessageKey.has(bufferedSegmentKey)) {
                const existingSegments = bufferedTextSegmentsByMessageKey.get(bufferedSegmentKey);
                const tail = existingSegments?.[existingSegments.length - 1];
                if (segmentStartedAt === undefined && tail !== undefined) {
                  tail.text = `${tail.text}${assistantDelta}`;
                } else if (existingSegments !== undefined) {
                  existingSegments.push({
                    sequence: runtimeSequence,
                    startedAt: segmentStartedAt ?? now,
                    text: assistantDelta,
                  });
                } else {
                  bufferedTextSegmentsByMessageKey.set(bufferedSegmentKey, [
                    {
                      sequence: runtimeSequence,
                      startedAt: segmentStartedAt ?? now,
                      text: assistantDelta,
                    },
                  ]);
                }
              }
              yield* Cache.set(bufferedAssistantTextByMessageId, assistantMessageId, nextText);
            }
            segmentState.bufferedThroughSequence = runtimeSequence;
          }
        } else {
          yield* dispatchAssistantMessage({
            type: "thread.message.assistant.delta",
            commandId: providerCommandId(event, "assistant-delta", assistantMessageId),
            threadId: thread.id,
            messageId: assistantMessageId,
            delta: assistantDelta,
            ...(turnId ? { turnId } : {}),
            ...(segmentStartedAt ? { segmentStartedAt } : {}),
            ...(segmentStartedAt ? { segmentSequence: runtimeSequence } : {}),
            createdAt: now,
          });
        }
      }

      if (proposedPlanDelta && proposedPlanDelta.length > 0) {
        const planId = proposedPlanIdFromEvent(event, thread.id);
        yield* appendBufferedProposedPlan(planId, proposedPlanDelta, now);
      }

      const assistantCompletion =
        event.type === "item.completed" && event.payload.itemType === "assistant_message"
          ? {
              fallbackText: event.payload.detail,
              asyncQuestions:
                thread.parentThreadId == null ? event.payload.asyncQuestions : undefined,
            }
          : undefined;
      const proposedPlanCompletion =
        event.type === "turn.proposed.completed"
          ? {
              planId: proposedPlanIdFromEvent(event, thread.id),
              turnId: toTurnId(event.turnId),
              planMarkdown: event.payload.planMarkdown,
            }
          : undefined;

      if (assistantCompletion) {
        const turnId = toTurnId(event.turnId);
        const assistantMessageId =
          assistantCompletion.asyncQuestions && event.itemId
            ? MessageId.makeUnsafe(`assistant:${event.itemId}`)
            : yield* resolveAssistantCompletionMessageId({
                event,
                thread,
                ...(turnId ? { turnId } : {}),
              });
        const existingAssistantMessage = thread.messages.find(
          (entry) => entry.id === assistantMessageId,
        );
        const shouldApplyFallbackCompletionText =
          !existingAssistantMessage || existingAssistantMessage.text.length === 0;
        const completedMessageHasText =
          hasRenderableAssistantText(existingAssistantMessage?.text) ||
          (shouldApplyFallbackCompletionText &&
            hasRenderableAssistantText(assistantCompletion.fallbackText)) ||
          hasRenderableAssistantText(yield* getBufferedAssistantText(assistantMessageId));
        if (turnId) {
          yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
        }

        yield* finalizeAssistantMessage({
          event,
          threadId: thread.id,
          messageId: assistantMessageId,
          ...(turnId ? { turnId } : {}),
          createdAt: now,
          commandTag: "assistant-complete",
          finalDeltaCommandTag: "assistant-delta-finalize",
          ...(assistantCompletion.asyncQuestions
            ? { asyncQuestions: assistantCompletion.asyncQuestions }
            : {}),
          ...(assistantCompletion.fallbackText !== undefined && shouldApplyFallbackCompletionText
            ? { fallbackText: assistantCompletion.fallbackText }
            : {}),
        });

        if (turnId) {
          if (completedMessageHasText) {
            yield* Cache.invalidate(
              skippedEmptyAssistantMessageByTurnKey,
              providerTurnKey(thread.id, turnId),
            );
          }
          yield* forgetAssistantMessageId(thread.id, turnId, assistantMessageId);
        }
      }

      if (proposedPlanCompletion) {
        yield* finalizeBufferedProposedPlan({
          event,
          threadId: thread.id,
          threadProposedPlans: thread.proposedPlans,
          planId: proposedPlanCompletion.planId,
          ...(proposedPlanCompletion.turnId ? { turnId: proposedPlanCompletion.turnId } : {}),
          fallbackMarkdown: proposedPlanCompletion.planMarkdown,
          updatedAt: now,
        });
      }

      const generatedImagePath = generatedImagePathFromRuntimeEvent(event);
      if (generatedImagePath) {
        const generatedImageTurnId = toTurnId(event.turnId) ?? activeTurnId ?? undefined;
        // Studio threads get a durable in-workspace copy so the image outlives any Codex-home cleanup.
        const copied = yield* materializeStudioGeneratedImage({
          event,
          thread,
          imagePath: generatedImagePath,
          turnId: generatedImageTurnId,
          createdAt: now,
        });
        const displayPath = copied?.fullPath ?? generatedImagePath;
        if (generatedImageTurnId) {
          yield* rememberPendingGeneratedImage(thread.id, generatedImageTurnId, displayPath);
        } else {
          const messages = thread.messages;
          const sameItemMessageId = event.itemId
            ? MessageId.makeUnsafe(`assistant:${event.itemId}`)
            : undefined;
          const markdown = generatedImageMarkdown(displayPath);
          const targetMessage = messages.find(
            (message) =>
              message.role === "assistant" &&
              (message.id === sameItemMessageId ||
                message.text.includes(displayPath) ||
                message.text.includes(markdown)),
          );
          yield* appendGeneratedImagesToAssistantMessage({
            event,
            threadId: thread.id,
            targetMessage,
            newMessageId: MessageId.makeUnsafe(`assistant:image:${event.itemId ?? event.eventId}`),
            imagePaths: [displayPath],
            createdAt: now,
          });
        }
      }

      if (isTerminalTurnEvent) {
        const finalizedTurnId = isAmbiguousTerminal
          ? undefined
          : (eventTurnId ?? activeTurnId ?? undefined);
        if (finalizedTurnId) {
          yield* markTurnFinalized(thread.id, finalizedTurnId);
          const assistantMessageIds = yield* getAssistantMessageIdsForTurn(
            thread.id,
            finalizedTurnId,
          );
          yield* Effect.forEach(assistantMessageIds, (assistantMessageId) =>
            finalizeAssistantMessage({
              event,
              threadId: thread.id,
              messageId: assistantMessageId,
              turnId: finalizedTurnId,
              createdAt: now,
              commandTag: "assistant-complete-finalize",
              finalDeltaCommandTag: "assistant-delta-finalize-fallback",
            }),
          );
          yield* clearAssistantMessageIdsForTurn(thread.id, finalizedTurnId);

          yield* flushPendingGeneratedImagesForTurn({
            event,
            thread,
            turnId: finalizedTurnId,
            createdAt: now,
          });

          yield* finalizeBufferedProposedPlan({
            event,
            threadId: thread.id,
            threadProposedPlans: thread.proposedPlans,
            planId: proposedPlanIdForTurn(thread.id, finalizedTurnId),
            turnId: finalizedTurnId,
            updatedAt: now,
          });
          yield* clearProviderDiffPlaceholder(thread.id, finalizedTurnId);
        }
      }

      if (event.type === "turn.started" || isTerminalTurnEvent) {
        yield* settleLateBufferedTurns({ event, threadId: thread.id, createdAt: now });
      }

      if (event.type === "session.exited") {
        if (sessionEndsObservedTurns) yield* clearOutstandingTurns(thread.id, generation);
        else if (rawEventTurnId !== undefined)
          yield* forgetOutstandingTurn(thread.id, rawEventTurnId);
        const exitedTurnId = eventTurnId ?? activeTurnId ?? undefined;
        if (exitedTurnId) {
          yield* markTurnFinalized(thread.id, exitedTurnId);
          yield* finalizeBufferedAssistantMessagesForTurn({
            event,
            threadId: thread.id,
            turnId: exitedTurnId,
            createdAt: now,
            commandTag: "assistant-complete-session-exit",
            finalDeltaCommandTag: "assistant-delta-session-exit",
          });
          yield* flushPendingGeneratedImagesForTurn({
            event,
            thread,
            turnId: exitedTurnId,
            createdAt: now,
          });
          yield* clearProviderDiffPlaceholder(thread.id, exitedTurnId);
        }
        // Session stop settles before the runtime exits and some exit events name no turn; finalize all tracked turns.
        yield* Effect.forEach(
          yield* getTrackedAssistantTurnIdsForThread(thread.id),
          (orphanedTurnId) =>
            markTurnFinalized(thread.id, orphanedTurnId).pipe(
              Effect.andThen(
                finalizeBufferedAssistantMessagesForTurn({
                  event,
                  threadId: thread.id,
                  turnId: orphanedTurnId,
                  createdAt: now,
                  commandTag: "assistant-complete-session-exit",
                  finalDeltaCommandTag: "assistant-delta-session-exit",
                }),
              ),
            ),
          { discard: true },
        );
        yield* clearTurnStateForSession(thread.id);
      }

      if (event.type === "runtime.error") {
        const runtimeErrorMessage =
          asString(runtimePayloadRecord(event)?.message) ?? "Provider runtime error";
        const erroredTurnId = eventTurnId ?? activeTurnId ?? undefined;

        if (erroredTurnId) {
          // A runtime error ends its turn like a terminal event; keeping it outstanding would make later turnless terminals ambiguous.
          yield* forgetOutstandingTurn(thread.id, erroredTurnId);
          yield* markTurnFinalized(thread.id, erroredTurnId);
          yield* finalizeBufferedAssistantMessagesForTurn({
            event,
            threadId: thread.id,
            turnId: erroredTurnId,
            createdAt: now,
            commandTag: "assistant-complete-runtime-error",
            finalDeltaCommandTag: "assistant-delta-runtime-error",
          });
          yield* flushPendingGeneratedImagesForTurn({
            event,
            thread,
            turnId: erroredTurnId,
            createdAt: now,
          });
          yield* clearProviderDiffPlaceholder(thread.id, erroredTurnId);
        }

        const shouldApplyRuntimeError = !STRICT_PROVIDER_LIFECYCLE_GUARD
          ? true
          : activeTurnId === null || eventTurnId === undefined || sameId(activeTurnId, eventTurnId);

        if (shouldApplyRuntimeError) {
          yield* orchestrationEngine.dispatch({
            type: "thread.session.set",
            commandId: providerCommandId(event, "runtime-error-session-set", thread.id),
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status: "error",
              providerName: event.provider,
              providerInstanceId:
                event.providerInstanceId ??
                thread.session?.providerInstanceId ??
                readModelSelectionProviderInstanceId(thread.modelSelection),
              runtimeMode: thread.session?.runtimeMode ?? "full-access",
              activeTurnId: eventTurnId ?? null,
              lastError: runtimeErrorMessage,
              updatedAt: now,
            },
            createdAt: now,
          });
          if (
            event.provider === "devin" &&
            asObject(event.payload.detail)?.reason === "qooqi-devin.wedge-recovery" &&
            eventTurnId !== undefined &&
            thread.latestTurn?.turnId === eventTurnId
          ) {
            const failedThread = (yield* orchestrationEngine.getReadModel()).threads.find(
              (candidate) => candidate.id === thread.id,
            );
            if (
              failedThread &&
              activeThreadGoal(failedThread)?.trim() &&
              failedThread.goalPausedAt == null
            ) {
              yield* orchestrationEngine.dispatch({
                type: "thread.meta.update",
                commandId: providerCommandId(event, "goal-recovery-failed-pause", thread.id),
                threadId: thread.id,
                goalPaused: true,
              });
            }
          }
        }
      }

      if (event.type === "thread.metadata.updated" && event.payload.name) {
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: providerCommandId(event, "thread-meta-update", thread.id),
          threadId: thread.id,
          title: event.payload.name,
        });
      }

      if (event.type === "thread.metadata.updated" && thread.id !== parentThread.id) {
        const resolvedModel = event.payload.metadata?.model;
        if (
          thread.creationSource === "provider_native" &&
          typeof resolvedModel === "string" &&
          resolvedModel.length > 0 &&
          resolvedModel !== thread.modelSelection.model
        ) {
          yield* orchestrationEngine.dispatch({
            type: "thread.meta.update",
            commandId: providerCommandId(event, "subagent-thread-model-update", thread.id),
            threadId: thread.id,
            modelSelection: { ...thread.modelSelection, model: resolvedModel },
          });
        }
      }

      // A newer cumulative diff snapshot later in the page supersedes this one; skip the parse and placeholder write.
      if (event.type === "turn.diff.updated" && !suppressProgressActivity) {
        const turnId = toTurnId(event.turnId);
        const turnDiffContext =
          turnId && (yield* isGitRepoForThread(thread.id))
            ? yield* projectionSnapshotQuery
                .getThreadTurnDiffContext(thread.id, turnId)
                .pipe(Effect.catch(() => Effect.succeed(Option.none())))
            : Option.none();
        if (turnId && Option.isSome(turnDiffContext)) {
          const existingCheckpoint = turnDiffContext.value.checkpoint ?? undefined;
          const placeholderKey = providerTurnKey(thread.id, turnId);
          const trackedPlaceholder = (yield* Ref.get(providerDiffPlaceholdersRef)).get(
            placeholderKey,
          );
          const existingProviderPlaceholder =
            existingCheckpoint?.checkpointRef.startsWith("provider-diff:") === true
              ? {
                  checkpointRef: existingCheckpoint.checkpointRef,
                  checkpointTurnCount: existingCheckpoint.checkpointTurnCount,
                  files: existingCheckpoint.files,
                }
              : null;
          if (existingCheckpoint && !existingProviderPlaceholder) {
            yield* clearProviderDiffPlaceholder(thread.id, turnId);
          } else {
            const canParseLiveDiffPatch = yield* supportsLiveTurnDiffPatch(event.provider);
            const livePlaceholder = trackedPlaceholder ?? existingProviderPlaceholder;
            const maxTurnCount = turnDiffContext.value.maxCheckpointTurnCount;
            const files =
              (canParseLiveDiffPatch
                ? yield* parseProviderTurnDiffFiles(event.payload.unifiedDiff)
                : null) ??
              trackedPlaceholder?.files ??
              existingCheckpoint?.files ??
              [];
            const checkpointRef = canParseLiveDiffPatch
              ? CheckpointRef.makeUnsafe(`provider-diff:${event.eventId}`)
              : (livePlaceholder?.checkpointRef ??
                CheckpointRef.makeUnsafe(`provider-diff:${event.eventId}`));
            const checkpointTurnCount = livePlaceholder?.checkpointTurnCount ?? maxTurnCount + 1;
            // Leave assistantMessageId undefined: a synthetic id could collide across turns and render the diff card on the wrong row.
            yield* orchestrationEngine.dispatch({
              type: "thread.turn.diff.complete",
              commandId: providerCommandId(
                event,
                "thread-turn-diff-complete",
                `${thread.id}:${turnId}`,
              ),
              threadId: thread.id,
              turnId,
              completedAt: now,
              checkpointRef,
              status: "missing",
              files,
              assistantMessageId: undefined,
              checkpointTurnCount,
              createdAt: now,
            });
            if (canParseLiveDiffPatch) {
              yield* Ref.update(providerDiffPlaceholdersRef, (placeholders) => {
                const next = new Map(placeholders);
                next.set(placeholderKey, {
                  checkpointRef,
                  checkpointTurnCount,
                  files,
                });
                return next;
              });
            }
          }
        }
      }

      // Buffers are dropped only once the activity is durable, so a retried row still carries the buffered detail.
      const completedReasoningKey =
        event.type === "item.completed" && reasoningSummaryKey ? reasoningSummaryKey : null;
      const completedToolOutputKey =
        event.type === "item.completed" && !reasoningSummaryKey && toolOutputKey
          ? toolOutputKey
          : null;
      const completedReasoning = completedReasoningKey
        ? yield* getBufferedReasoningSummary(completedReasoningKey)
        : undefined;
      const activityEvent =
        event.type === "item.completed" && reasoningSummaryKey
          ? withBufferedReasoningSummary(
              event.provider === "claudeAgent" && completedReasoning
                ? { ...event, createdAt: completedReasoning.createdAt }
                : event,
              completedReasoning,
            )
          : completedToolOutputKey
            ? withBufferedToolOutputData(
                event,
                yield* getBufferedToolOutput(completedToolOutputKey),
              )
            : event.type === "item.updated" && toolOutputKey
              ? withBufferedToolOutputData(event, yield* getBufferedToolOutput(toolOutputKey))
              : event;
      const activityTurnId = isTerminalTurnEvent ? eventTurnId : (eventTurnId ?? activeTurnId);
      const scopedActivityEvent =
        activityEvent.turnId === undefined &&
        activityTurnId &&
        (event.type === "runtime.error" || event.type === "runtime.warning" || isTerminalTurnEvent)
          ? { ...activityEvent, turnId: activityTurnId }
          : activityEvent;
      if (isTerminalTurnEvent) {
        if (!isAmbiguousTerminal) {
          yield* settleBufferedReasoningSummaries(thread.id, event, toTurnId(event.turnId));
        }
      } else if (event.type === "session.exited") {
        yield* settleBufferedReasoningSummaries(thread.id, event);
      } else if (event.type === "runtime.error") {
        yield* settleBufferedReasoningSummaries(
          thread.id,
          event,
          eventTurnId ?? activeTurnId ?? undefined,
        );
      }

      const snapshotKey = providerRuntimeProgressKey(event);
      const activities = projectProviderRuntimeActivities(
        scopedActivityEvent,
        event.provider === "claudeAgent"
          ? (completedReasoning?.sequence ?? runtimeSequence)
          : runtimeSequence,
      );
      if (rebuildAcceptedProgress && snapshotKey !== undefined) {
        // Restore a fingerprint only when the activity was actually projected, or a failed survivor with the same payload is skipped after restart.
        yield* Effect.forEach(activities, (activity) =>
          Effect.gen(function* () {
            const key = providerActivityUpdateDedupeKey(activityEvent, thread.id, activity);
            if (!key) return;
            const durable = yield* projectionThreadActivityRepository.getById({
              threadId: thread.id,
              activityId: activity.id,
            });
            if (Option.isSome(durable)) {
              yield* Cache.set(
                latestActivityUpdateFingerprintByKey,
                key,
                providerActivityUpdateFingerprint(activity),
              );
            }
          }),
        );
      } else {
        yield* Effect.forEach(
          suppressProgressActivity && snapshotKey !== undefined ? [] : activities,
          (activity) => dispatchActivityUpdate(activityEvent, thread.id, activity),
        );
      }
      if (completedReasoningKey) {
        yield* Cache.invalidate(bufferedReasoningSummaryByKey, completedReasoningKey);
      }
      if (completedToolOutputKey) {
        yield* Cache.invalidate(bufferedToolOutputByKey, completedToolOutputKey);
      }

      // Delivery modes survive terminal events for a TTL since providers may send late events; unbound state is cleared when a session ends.
      if (isTerminalTurnEvent && eventTurnId) {
        yield* settleAssistantDeliveryModes(thread.id, eventTurnId);
      } else if (event.type === "session.exited") {
        yield* settleAssistantDeliveryModes(thread.id);
      } else if (event.type === "runtime.error") {
        yield* settleAssistantDeliveryModes(thread.id, eventTurnId ?? activeTurnId ?? undefined);
      }
      if (event.type === "session.exited" || event.type === "runtime.error") {
        yield* clearAssistantDeliveryModeBindingsForThread(thread.id);
      }
    });

  const resetThreadTurnState = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* clearActivityUpdateFingerprints(threadId);
    yield* clearAssistantDeliveryModeBindingsForThread(threadId);
    yield* clearTurnStateForSession(threadId);
    yield* settleAssistantDeliveryModes(threadId);
    yield* clearOutstandingTurns(threadId);
  });

  // The turn's own terminal events arrive after the thread row is gone and are ignored, so nothing else releases this state.
  const releaseDeletedThreadState = Effect.fnUntraced(function* (threadId: ThreadId) {
    // A cached live shell would let a late delta recreate the state.
    deltaThreadShellCache.delete(threadId);
    yield* resetThreadTurnState(threadId);
    for (const messageId of Array.from(segmentStateByThreadId.get(threadId)?.keys() ?? [])) {
      yield* clearAssistantMessageState(threadId, messageId);
    }
    (yield* Ref.get(lastActivityFlushByThreadRef)).delete(threadId);
    const turnKeyPrefixes = [`${threadId}:`, `subagent:${threadId}:`];
    yield* Ref.update(
      providerDiffPlaceholdersRef,
      (placeholders) =>
        new Map(
          [...placeholders].filter(
            ([turnKey]) => !turnKeyPrefixes.some((prefix) => turnKey.startsWith(prefix)),
          ),
        ),
    );
  });

  const processDomainEvent = (event: RuntimeIngestionDomainEvent) =>
    Effect.gen(function* () {
      if (event.type === "thread.deleted") {
        const { threadId } = event.payload;
        const childPrefix = `subagent:${threadId}:`;
        const deliveryModes = yield* Ref.get(assistantDeliveryModeBindingsRef);
        const childThreadIds = new Set(
          [
            ...segmentStateByThreadId.keys(),
            ...(yield* Ref.get(outstandingTurnIdsByThreadRef)).keys(),
            ...(yield* Ref.get(lastActivityFlushByThreadRef)).keys(),
            ...deliveryModes.pendingModesByThreadId.keys(),
            ...deliveryModes.unmatchedTurnIdsByThreadId.keys(),
            ...deliveryModes.settledUnmatchedRequestDebtByThreadId.keys(),
          ].filter((candidate) => candidate.startsWith(childPrefix)),
        );
        yield* Effect.forEach([threadId, ...childThreadIds], releaseDeletedThreadState);
        return;
      }
      if (event.type === "thread.reverted" || event.type === "thread.conversation-rolled-back") {
        yield* resetThreadTurnState(event.payload.threadId);
        return;
      }
      const nextAssistantDeliveryMode =
        event.payload.assistantDeliveryMode ?? DEFAULT_ASSISTANT_DELIVERY_MODE;
      const thread = Option.getOrUndefined(
        yield* projectionSnapshotQuery.getThreadShellById(event.payload.threadId),
      );
      // A native steer rides the live turn, so no later turn.started will match; bind to the live turn immediately.
      const steerProvider = thread?.session?.providerName ?? thread?.modelSelection.provider;
      const isNativeSteer =
        event.payload.dispatchMode === "steer" &&
        steerProvider !== undefined &&
        providerSupportsNativeTurnSteering(
          steerProvider,
          thread?.session?.supportsNativeTurnSteering,
        );
      const expectedActiveTurnId = event.payload.expectedActiveTurnId;
      if (expectedActiveTurnId !== undefined && !isNativeSteer) return;
      let deliveryTurnId: TurnId | undefined;
      if (isNativeSteer) {
        let activeTurnId = thread?.session?.activeTurnId ?? undefined;
        if (!activeTurnId || expectedActiveTurnId !== undefined) {
          const sessionThreadId =
            expectedActiveTurnId === undefined
              ? event.payload.threadId
              : (thread?.parentThreadId ?? event.payload.threadId);
          const runtimeSession = (yield* providerService.listSessions()).find(
            (session) => session.threadId === sessionThreadId,
          );
          if (expectedActiveTurnId !== undefined) {
            if (
              runtimeSession?.status !== "running" ||
              runtimeSession.activeTurnId !== expectedActiveTurnId
            )
              return;
            activeTurnId = expectedActiveTurnId;
          } else {
            activeTurnId = toTurnId(runtimeSession?.activeTurnId);
          }
        }
        if (!activeTurnId) {
          return;
        }
        deliveryTurnId = activeTurnId;
        yield* bindAssistantDeliveryMode(
          providerTurnKey(event.payload.threadId, activeTurnId),
          nextAssistantDeliveryMode,
        );
      } else {
        deliveryTurnId = yield* matchAssistantDeliveryModeRequest(
          event.payload.threadId,
          nextAssistantDeliveryMode,
        );
      }
      if (!deliveryTurnId || nextAssistantDeliveryMode !== "streaming") {
        return;
      }

      const flushEvent: ProviderRuntimeEvent = {
        type: "turn.started",
        eventId: event.eventId,
        provider: (steerProvider ?? "codex") as ProviderKind,
        createdAt: event.payload.createdAt,
        threadId: event.payload.threadId,
        turnId: deliveryTurnId,
        payload: {},
      };
      yield* flushBufferedAssistantMessagesForTurn({
        event: flushEvent,
        threadId: event.payload.threadId,
        turnId: deliveryTurnId,
        createdAt: event.payload.createdAt,
        commandTag: "assistant-delta-domain-flush",
      });
    });

  // Ack once per drained page instead of per token; flush before anything reads the cursor and on stop; a crash leaves at most one page unacked.
  let pendingAckedSequence: number | null = null;

  const flushRuntimeCursor = Effect.suspend(() => {
    const throughSequence = pendingAckedSequence;
    if (throughSequence === null) return Effect.void;
    return runtimeEvents
      .advanceConsumerCursorThrough({
        consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
        throughSequence,
        updatedAt: new Date().toISOString(),
      })
      .pipe(
        Effect.flatMap((advanced) =>
          advanced
            ? Effect.sync(() => {
                if (pendingAckedSequence === throughSequence) pendingAckedSequence = null;
              })
            : Effect.die(
                new Error(
                  `Provider runtime cursor could not advance through event ${throughSequence}`,
                ),
              ),
        ),
      );
  });

  const processInput = (input: RuntimeIngestionInput) =>
    input.source === "runtime"
      ? processRuntimeEvent(input.event, input.sequence, input.suppressProgressActivity).pipe(
          Effect.andThen(
            Effect.sync(() => {
              pendingAckedSequence = Math.max(pendingAckedSequence ?? 0, input.sequence);
            }),
          ),
        )
      : processDomainEvent(input.event);

  let runtimeJournalPageBlocked = false;

  const quarantineUnreplayableCommand = Effect.fnUntraced(function* (
    input: Extract<RuntimeIngestionInput, { source: "runtime" }>,
    error: OrchestrationCommandIdentityCollisionError | OrchestrationCommandPreviouslyRejectedError,
  ) {
    // A receipt binds a command id to one fingerprint, so retries never fix it; quarantine at once, skip the poison gate.
    runtimeJournalPageBlocked = true;
    yield* flushRuntimeCursor;
    const advanced = yield* runtimeEvents
      .advanceConsumerCursor({
        consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
        eventSequence: input.sequence,
        updatedAt: new Date().toISOString(),
      })
      .pipe(
        Effect.catchCause((cause) => {
          runtimeJournalPageBlocked = true;
          return Effect.logWarning("provider runtime unreplayable command quarantine failed", {
            sequence: input.sequence,
            eventId: input.event.eventId,
            eventType: input.event.type,
            threadId: input.event.threadId,
            provider: input.event.provider,
            commandId: error.commandId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(null));
        }),
      );
    if (advanced === null) {
      return;
    }
    if (!advanced) {
      runtimeJournalPageBlocked = true;
      yield* Effect.logWarning("provider runtime unreplayable command could not be quarantined", {
        sequence: input.sequence,
        eventId: input.event.eventId,
        eventType: input.event.type,
        threadId: input.event.threadId,
        provider: input.event.provider,
        commandId: error.commandId,
        detail: error.detail,
      });
      return;
    }
    runtimeJournalPageBlocked = false;
    yield* Effect.logError(
      "provider runtime unreplayable command quarantined without blocking the journal",
      {
        sequence: input.sequence,
        eventId: input.event.eventId,
        eventType: input.event.type,
        threadId: input.event.threadId,
        provider: input.event.provider,
        commandId: error.commandId,
        detail: error.detail,
      },
    );
  });

  const processInputSafely = (input: RuntimeIngestionInput) =>
    input.source === "runtime" && runtimeJournalPageBlocked
      ? Effect.void
      : processInput(input).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.failCause(cause);
            }
            const error = Option.getOrUndefined(Cause.findErrorOption(cause));
            if (
              input.source === "runtime" &&
              (error instanceof OrchestrationCommandIdentityCollisionError ||
                error instanceof OrchestrationCommandPreviouslyRejectedError)
            ) {
              return quarantineUnreplayableCommand(input, error);
            }
            if (input.source === "runtime") {
              runtimeJournalPageBlocked = true;
            }
            return Effect.logWarning("provider runtime ingestion failed to process event", {
              source: input.source,
              eventId: input.event.eventId,
              eventType: input.event.type,
              cause: Cause.pretty(cause),
            });
          }),
        );

  const worker = yield* makeDrainableWorker(processInputSafely, {
    capacity: PROVIDER_RUNTIME_INGESTION_CAPACITY,
  });
  // Registered after the worker so it runs before the worker's finalizer (LIFO); completed rows are acknowledged on shutdown.
  yield* Effect.addFinalizer(() =>
    flushRuntimeCursor.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider runtime cursor flush failed during shutdown", {
          cause: Cause.pretty(cause),
        }),
      ),
    ),
  );
  const runtimeJournalDrainLock = yield* Semaphore.make(1);

  // A deterministically failing row would pin the global cursor and freeze every thread; once the poison gate trips, dead-letter it.
  const poisonGate = makeRuntimeJournalPoisonGate();

  const deadLetterPoisonHeadRow = Effect.gen(function* () {
    yield* flushRuntimeCursor;
    const cursor = yield* runtimeEvents.getConsumerCursor(PROVIDER_RUNTIME_INGESTION_CONSUMER);
    if (!poisonGate.noteBlockedDrain(cursor, Date.now())) return false;
    const highWater = yield* runtimeEvents.getHighWaterSequence;
    const page = yield* runtimeEvents.readAfter({
      sequenceExclusive: cursor,
      throughSequenceInclusive: highWater,
      limit: 1,
    });
    const poison = page[0];
    if (poison === undefined) return false;
    yield* Effect.logError("provider runtime journal dead-lettered a poison event", {
      sequence: poison.sequence,
      eventId: poison.event.eventId,
      eventType: poison.event.type,
      threadId: poison.event.threadId,
      provider: poison.event.provider,
    });
    const advanced = yield* runtimeEvents.advanceConsumerCursor({
      consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
      eventSequence: poison.sequence,
      updatedAt: new Date().toISOString(),
    });
    poisonGate.reset();
    return advanced;
  });

  const drainRuntimeJournalThrough = (throughSequenceInclusive?: number) =>
    runtimeJournalDrainLock.withPermits(1)(
      Effect.gen(function* () {
        yield* worker.drain;
        const replayFence = throughSequenceInclusive ?? (yield* runtimeEvents.getHighWaterSequence);
        let hadBacklog = false;
        while (true) {
          yield* flushRuntimeCursor;
          const cursor = yield* runtimeEvents.getConsumerCursor(
            PROVIDER_RUNTIME_INGESTION_CONSUMER,
          );
          if (cursor >= replayFence) return hadBacklog;
          hadBacklog = true;

          const page = yield* runtimeEvents.readAfter({
            sequenceExclusive: cursor,
            throughSequenceInclusive: replayFence,
            limit: PROVIDER_RUNTIME_REPLAY_PAGE_SIZE,
          });
          if (page.length === 0) {
            return yield* Effect.die(
              new Error(`Provider runtime journal is missing rows after cursor ${cursor}`),
            );
          }

          runtimeJournalPageBlocked = false;
          const progressSurvivors = new Set(coalesceProviderRuntimeProgress(page));
          yield* Effect.forEach(page, (entry) =>
            worker.enqueue({
              source: "runtime",
              sequence: entry.sequence,
              event: entry.event,
              suppressProgressActivity: !progressSurvivors.has(entry),
            }),
          );
          yield* worker.drain;
          yield* flushRuntimeCursor;
          if (runtimeJournalPageBlocked) {
            if (yield* deadLetterPoisonHeadRow) continue;
            return hadBacklog;
          }

          const advancedCursor = yield* runtimeEvents.getConsumerCursor(
            PROVIDER_RUNTIME_INGESTION_CONSUMER,
          );
          if (advancedCursor <= cursor) {
            return yield* Effect.die(
              new Error(`Provider runtime journal made no progress after cursor ${cursor}`),
            );
          }
        }
      }),
    );

  const drainRuntimeJournal = drainRuntimeJournalThrough();

  const drainRuntimeJournalSafely = drainRuntimeJournal.pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
      return Effect.logWarning("provider runtime journal drain failed", {
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(true));
    }),
  );

  const pollRuntimeJournalSafely = Effect.gen(function* () {
    // Keep the long-lived loop in one generator: chaining a fresh Effect per tick leaks CPU and RSS in Bun's interpreter.
    let delayMs = PROVIDER_RUNTIME_REPLAY_POLL_MIN_MS;
    while (true) {
      yield* Effect.sleep(Duration.millis(delayMs));
      const hadBacklog = yield* drainRuntimeJournalSafely;
      delayMs = nextRuntimeJournalSafetyPollDelayMs(delayMs, hadBacklog);
    }
  });

  const reconcileSettledOpenTurns: ProviderRuntimeIngestionShape["reconcileSettledOpenTurns"] =
    runtimeEvents.pruneSettledOpenTurns.pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        return Effect.logWarning("provider runtime open-turn cleanup failed", {
          cause: Cause.pretty(cause),
        });
      }),
    );

  const prepareAcceptedRuntimeEventReplay = Effect.fnUntraced(function* (
    event: ProviderRuntimeEvent,
  ) {
    if (
      event.type !== "content.delta" ||
      event.payload.streamKind !== "assistant_text" ||
      event.turnId === undefined
    ) {
      return;
    }
    const turnId = toTurnId(event.turnId);
    if (!turnId) return;
    const messageId = MessageId.makeUnsafe(
      `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
    );
    const streamingReceipt = yield* commandReceipts.getByCommandId({
      commandId: providerCommandId(event, "assistant-delta", messageId),
    });
    yield* bindAssistantDeliveryMode(
      providerTurnKey(event.threadId, turnId),
      Option.isSome(streamingReceipt) ? "streaming" : "buffered",
    );
  });

  // Runs on the boot path, which dies on failure; an unreplayable row must degrade this thread's caches, not make the backend unbootable.
  const rebuildAcceptedOpenTurnStateForEvent = (event: ProviderRuntimeEvent, sequence: number) =>
    prepareAcceptedRuntimeEventReplay(event).pipe(
      Effect.andThen(processRuntimeEvent(event, sequence, false, true)),
      Effect.as({ replayed: true } as const),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.succeed({ replayed: false, cause } as const),
      ),
    );

  // Accepted open-turn rows may have only updated process-local state; re-run them before new output, receipts dedupe durable effects.
  const rebuildAcceptedOpenTurnState = Effect.gen(function* () {
    let sequence = 0;
    // Log only the first failure per turn but keep replaying: a rejection is scoped to its event, and skipping would lose buffered text.
    const failedTurns = new Set<string>();
    let failedEvents = 0;
    while (true) {
      const page = yield* runtimeEvents.readAcceptedOpenTurnEvents({
        consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
        sequenceExclusive: sequence,
        limit: PROVIDER_RUNTIME_REPLAY_PAGE_SIZE,
      });
      if (page.length === 0) break;
      for (const entry of page) {
        sequence = entry.sequence;
        const turnId = toTurnId(entry.event.turnId);
        const turnKey = turnId ? providerTurnKey(entry.event.threadId, turnId) : null;
        const replay = yield* rebuildAcceptedOpenTurnStateForEvent(entry.event, entry.sequence);
        if (replay.replayed) continue;

        failedEvents += 1;
        const failureKey = turnKey ?? `event:${entry.event.eventId}`;
        if (failedTurns.has(failureKey)) continue;
        failedTurns.add(failureKey);
        yield* Effect.logWarning("provider runtime ingestion failed to rebuild open-turn state", {
          eventId: entry.event.eventId,
          eventType: entry.event.type,
          threadId: entry.event.threadId,
          cause: Cause.pretty(replay.cause),
        });
      }
      if (page.length < PROVIDER_RUNTIME_REPLAY_PAGE_SIZE) break;
    }
    if (failedTurns.size > 0) {
      yield* Effect.logWarning("provider runtime ingestion encountered open-turn replay failures", {
        failedTurns: failedTurns.size,
        failedEvents,
      });
    }
  });
  const startupRuntimeReplayComplete = yield* Deferred.make<void>();

  const start: ProviderRuntimeIngestionShape["start"] = startDrainableWorkerProducers(
    worker,
    Effect.gen(function* () {
      const streamPersistedEvents = providerService.streamPersistedEvents;
      const persistedRuntimeEvents = selectProviderRuntimeJournalStream({
        streamEvents: providerService.streamEvents,
        ...(streamPersistedEvents === undefined ? {} : { streamPersistedEvents }),
        append: (event) => runtimeEvents.append(event),
      });
      // Notifications only raise a fence and wake one drain fiber; events arriving mid-drain are processed as pages.
      let requestedLiveFence = 0;
      let pendingProgressFence = 0;
      const liveDrainWakeups = yield* Queue.sliding<void>(1);
      const progressWakeups = yield* Queue.sliding<void>(1);
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* Queue.take(progressWakeups);
            yield* Effect.sleep(Duration.millis(PROVIDER_RUNTIME_PROGRESS_WINDOW_MS));
            if (pendingProgressFence === 0) return;
            requestedLiveFence = Math.max(requestedLiveFence, pendingProgressFence);
            pendingProgressFence = 0;
            yield* Queue.offer(liveDrainWakeups, undefined);
          }),
        ),
      );
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* Queue.take(liveDrainWakeups);
            while (true) {
              const fence = requestedLiveFence;
              yield* drainRuntimeJournalThrough(fence).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.logWarning("provider runtime event journal ingestion failed", {
                        throughSequence: fence,
                        cause: Cause.pretty(cause),
                      }),
                ),
              );
              if (requestedLiveFence <= fence) return;
              const cursor = yield* runtimeEvents.getConsumerCursor(
                PROVIDER_RUNTIME_INGESTION_CONSUMER,
              );
              if (cursor < fence) return;
            }
          }),
        ),
      );
      yield* Effect.forkScoped(
        Stream.runForEach(persistedRuntimeEvents, (persisted) =>
          Deferred.await(startupRuntimeReplayComplete).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                if (providerRuntimeProgressKey(persisted.event) !== undefined) {
                  const wasPending = pendingProgressFence !== 0;
                  pendingProgressFence = Math.max(pendingProgressFence, persisted.sequence);
                  if (!wasPending) yield* Queue.offer(progressWakeups, undefined);
                  return;
                }
                requestedLiveFence = Math.max(
                  requestedLiveFence,
                  pendingProgressFence,
                  persisted.sequence,
                );
                pendingProgressFence = 0;
                yield* Queue.offer(liveDrainWakeups, undefined);
              }),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("provider runtime event journal ingestion failed", {
                    eventId: persisted.event.eventId,
                    eventType: persisted.event.type,
                    cause: Cause.pretty(cause),
                  }),
            ),
          ),
        ),
      );
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
          if (
            event.type !== "thread.turn-start-requested" &&
            event.type !== "thread.reverted" &&
            event.type !== "thread.conversation-rolled-back" &&
            event.type !== "thread.deleted"
          ) {
            return Effect.void;
          }
          return Deferred.await(startupRuntimeReplayComplete).pipe(
            Effect.andThen(worker.enqueue({ source: "domain", event })),
          );
        }),
      );
      // Replaying a stale row can reuse a command id with a different payload, so remove settled rows first.
      yield* runtimeEvents.pruneSettledOpenTurns;
      yield* rebuildAcceptedOpenTurnState;
      yield* drainRuntimeJournal;
      yield* Deferred.succeed(startupRuntimeReplayComplete, undefined);
      yield* Effect.forkScoped(pollRuntimeJournalSafely);
    }),
  ).pipe(Effect.orDie);

  const drainThroughCurrentHighWater = Effect.gen(function* () {
    const replayFence = yield* runtimeEvents.getHighWaterSequence;
    yield* drainRuntimeJournalThrough(replayFence);
    yield* worker.drain;
    const cursor = yield* runtimeEvents.getConsumerCursor(PROVIDER_RUNTIME_INGESTION_CONSUMER);
    if (cursor < replayFence) {
      return yield* Effect.die(
        new Error(
          `Provider runtime journal stopped at ${cursor} before drain fence ${replayFence}`,
        ),
      );
    }
  }).pipe(Effect.orDie);

  return {
    start,
    reconcileSettledOpenTurns,
    drain: drainThroughCurrentHighWater,
  } satisfies ProviderRuntimeIngestionShape;
});

export const ProviderRuntimeIngestionLive = Layer.effect(
  ProviderRuntimeIngestionService,
  make,
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectionTurnRepositoryLive,
      ProjectionThreadActivityRepositoryLive,
      ProjectionPendingInteractionRepositoryLive,
      ProviderRuntimeEventRepositoryLive,
      OrchestrationCommandReceiptRepositoryLive,
      ProjectionThreadSessionRepositoryLive,
      ProjectionThreadMessageRepositoryLive,
      ManagedAttachmentRepositoryLive,
    ),
  ),
);
