import { resolve } from "node:path";
import {
  CommandId,
  EventId,
  type MessageId,
  type ModelSelection,
  type OrchestrationProjectShell,
  type OrchestrationSession,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  type PendingClaudeCacheReview,
  ProviderKind,
  type ProviderSession,
  type ProviderSkillDescriptor,
  type ProviderSkillReference,
  ProviderTaskReconciliation,
  type ProviderStartOptions,
  type RuntimeMode,
  ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { sanitizeUserFacingErrorMessage } from "@qooqi/shared/errorMessages";
import { formatProviderDeliveryBlockDetail } from "@qooqi/shared/providerDeliveryBlock";
import {
  mergeProviderStartOptions,
  providerStartOptionsFromInstance,
  resolveModelSelectionInstanceId,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import { providerStartOptionsFromServerSettings } from "@qooqi/shared/serverSettings";
import { resolveThreadWorkspaceState } from "@qooqi/shared/threadEnvironment";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Queue,
  Schema,
  Stream,
} from "effect";

import { AgentGatewayOperationRepository } from "../../../agentGateway/Services/AgentGatewayOperationRepository.ts";
import { AgentGatewaySessionRegistry } from "../../../agentGateway/Services/AgentGatewaySessionRegistry.ts";
import { CheckpointStore } from "../../../checkpointing/Services/CheckpointStore.ts";
import {
  checkpointRefForThreadRevertRescue,
  checkpointRefForThreadTurn,
  resolveThreadWorkspaceCwd,
} from "../../../checkpointing/Utils.ts";
import { ComputerService } from "../../../computer/Services/ComputerService.ts";
import { ServerConfig } from "../../../config.ts";
import { GitCore } from "../../../git/Services/GitCore.ts";
import { TextGeneration } from "../../../git/Services/TextGeneration.ts";
import { resolveTextGenerationInputForSelection } from "../../../git/textGenerationSelection.ts";
import { MateService } from "../../../mates/Services/MateService.ts";
import { ManagedAttachmentRepository } from "../../../persistence/Services/ManagedAttachments.ts";
import {
  OrchestrationEventDeliveryRepository,
  PROVIDER_COMMAND_REACTOR_CONSUMER,
} from "../../../persistence/Services/OrchestrationEventDeliveries.ts";
import { ProjectAgentRepository } from "../../../persistence/Services/ProjectAgentRepository.ts";
import { ProjectionPendingInteractionRepository } from "../../../persistence/Services/ProjectionPendingInteractions.ts";
import { ProjectionThreadActivityRepository } from "../../../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadMessageRepository } from "../../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionTurnRepository } from "../../../persistence/Services/ProjectionTurns.ts";
import { ProviderRuntimeEventRepository } from "../../../persistence/Services/ProviderRuntimeEvents.ts";
import { QueuedTurnPromotionRepository } from "../../../persistence/Services/QueuedTurnPromotions.ts";
import { orchestrationMessageFromStoredMessage } from "../../../persistence/projectionThreadMessageRow.ts";
import { ProjectAgentService } from "../../../projectAgent/Services/ProjectAgentService.ts";
import {
  ProviderAdapterValidationError,
  type ProviderServiceError,
} from "../../../provider/Errors.ts";
import type { ProviderInteractiveChat } from "../../../provider/Services/ProviderAdapter.ts";
import { ProviderDiscoveryService } from "../../../provider/Services/ProviderDiscoveryService.ts";
import { ProviderHealth } from "../../../provider/Services/ProviderHealth.ts";
import { ProviderService } from "../../../provider/Services/ProviderService.ts";
import { buildClaudeInstanceProcessEnv } from "../../../provider/claudeEnvironment.ts";
import { activeThreadGoal } from "../../../provider/goalMode.ts";
import { makeKeyedLock } from "../../../provider/keyedLock.ts";
import { resolvePromptSkillReferences } from "../../../provider/promptSkillReferences.ts";
import { discoverSkillsCatalog, filterDisabledSkills } from "../../../provider/skillsCatalog.ts";
import { reportReliabilityIssue } from "../../../reliability.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { clearWorkspaceIndexCache } from "../../../workspaceEntries.ts";
import { COMMAND_PRODUCED_NO_EVENTS } from "../../Errors.ts";
import { HubOutputReactor } from "../../Services/HubOutputReactor.ts";
import { OrchestrationEngineService } from "../../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../Services/ProjectionSnapshotQuery.ts";
import { type ProviderCommandReactorShape } from "../../Services/ProviderCommandReactor.ts";
import { TurnCheckpointCoordinator } from "../../Services/TurnCheckpointCoordinator.ts";
import { resolveProviderSessionThread as resolveProviderSessionThreadFromProjection } from "../../providerSessionThread.ts";
import { isExpiredSidechat } from "../../sidechatLifecycle.ts";
import { deriveTurnStartSession } from "../../turnStartSession.ts";
import {
  type BlockedGoalContinuation,
  CLAUDE_COMPACTION_CANCELLATION_EVENTS,
  DEFAULT_RUNTIME_MODE,
  type EditReplayWorkspaceRestorePlan,
  type PendingClaudeCacheResponse,
  type PendingClaudeCompactionPreparation,
  type PendingContextBootstrapAttempt,
  type PendingInterruptEscalation,
  type PendingQueuedDispatch,
  ProviderCommandReactorConfig,
  type ProviderContextLifecycleActivityRecord,
  ProviderSessionOwnerUnavailable,
  type QueuedTurnSourceEvent,
  type RecoverySendEvent,
  hasBoundProviderSession,
  isRecoverySendEvent,
  isRollbackStillInProgressError,
  isStaleCodexResumeError,
  matchesProviderSessionState,
  serverCommandId,
} from "./classify.ts";

export const createReactorContext = Effect.gen(function* () {
  const {
    commandEventTimeout,
    commandLeaseAcquireTimeout,
    preTurnBaselineTimeout,
    cacheResponseTimeout,
    usageLimitBindingReadTimeout,
    gatewayOperationCompletionWaitTimeout,
    gatewayOperationCompletionNegativeCacheTtl,
  } = yield* ProviderCommandReactorConfig;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const deliveryRepository = yield* OrchestrationEventDeliveryRepository;
  const turnCheckpointCoordinator = yield* TurnCheckpointCoordinator;
  const queuedTurnPromotions = yield* QueuedTurnPromotionRepository;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  const providerDiscovery = yield* ProviderDiscoveryService;
  const computerService = yield* Effect.serviceOption(ComputerService);
  const gatewaySessions = yield* Effect.serviceOption(AgentGatewaySessionRegistry);
  // Resolved at make time: turn-dispatch fibers do not inherit the layer environment, so per-turn serviceOption sees nothing.
  const projectAgentService = yield* Effect.serviceOption(ProjectAgentService);
  const mateService = yield* Effect.serviceOption(MateService);
  const providerHealth = yield* ProviderHealth;
  const pendingInteractions = yield* ProjectionPendingInteractionRepository;
  const projectionThreadActivityRepository = yield* ProjectionThreadActivityRepository;
  const projectionThreadMessageRepository = yield* ProjectionThreadMessageRepository;
  const projectionTurns = yield* ProjectionTurnRepository;
  const runtimeEventRepository = yield* ProviderRuntimeEventRepository;
  const checkpointStore = yield* CheckpointStore;
  const hubOutputReactor = yield* HubOutputReactor;
  const git = yield* GitCore;
  const gatewayOperations = yield* AgentGatewayOperationRepository;
  // Captured at build: handlers run in the dispatching fiber, whose environment may be empty at call time.
  const projectAgentRepository = yield* Effect.serviceOption(ProjectAgentRepository);
  const acceptedCompletionContexts = new Set<number>();
  const textGeneration = yield* TextGeneration;
  const serverSettings = yield* ServerSettingsService;
  const managedAttachments = yield* ManagedAttachmentRepository;
  const serverConfig = yield* ServerConfig;

  const deliveryThreadLock = makeKeyedLock<string>();
  const pendingClaudeCacheResponses = new Map<number, PendingClaudeCacheResponse>();
  let reconcileDeliveryRuntime: ProviderCommandReactorShape["reconcileDelivery"] | undefined;

  // Store an entry even for undefined options so a later session-set does not repeat settings IO on the provider-intent journal.
  const threadProviderOptions = new Map<string, ProviderStartOptions | undefined>();
  const setThreadProviderOptions = (
    threadId: string,
    providerOptions: ProviderStartOptions | undefined,
  ) => {
    threadProviderOptions.set(threadId, providerOptions);
  };
  const threadSessionModelSelections = new Map<string, ModelSelection>();
  const threadSessionComputerControl = new Map<string, boolean>();
  const threadSessionAutoApproveQooqiTools = new Map<string, boolean>();
  const threadSessionAdditionalDirectories = new Map<string, ReadonlyArray<string>>();
  // Seeded from the engine's in-memory read model: fresher and cheaper than the eight-query snapshot load (~150ms on a large DB).
  const seedThreadModelSelections = orchestrationEngine.getReadModel().pipe(
    Effect.map((snapshot) => {
      for (const thread of snapshot.threads) {
        threadSessionModelSelections.set(thread.id, thread.modelSelection);
      }
    }),
  );

  const resolveThreadWorkspaceProject = Effect.fnUntraced(function* (
    thread: Pick<OrchestrationThread, "projectId">,
  ): Effect.fn.Return<OrchestrationProjectShell | undefined> {
    return Option.getOrUndefined(
      yield* projectionSnapshotQuery
        .getProjectShellById(thread.projectId)
        .pipe(Effect.catch(() => Effect.succeed(Option.none()))),
    );
  });

  const interactiveChatForThread = Effect.fnUntraced(function* (
    thread: Pick<OrchestrationThread, "projectId" | "envMode" | "worktreePath">,
  ): Effect.fn.Return<ProviderInteractiveChat> {
    if (
      resolveThreadWorkspaceState({
        envMode: thread.envMode,
        worktreePath: thread.worktreePath,
      }) !== "worktree-ready"
    )
      return {};
    const projectRoot = (yield* resolveThreadWorkspaceProject(thread))?.workspaceRoot;
    return projectRoot ? { projectRoot } : {};
  });

  const resolveProjectedThreadWorkspaceCwd = Effect.fnUntraced(function* (
    thread: Pick<
      OrchestrationThread,
      "projectId" | "envMode" | "worktreePath" | "workingDirectory"
    >,
  ): Effect.fn.Return<string | undefined> {
    const project = yield* resolveThreadWorkspaceProject(thread);
    if (!project) {
      return undefined;
    }
    return resolveThreadWorkspaceCwd({
      thread,
      projects: [project],
    });
  });

  const resolveClaudeSkillConfigDir = Effect.fnUntraced(function* (
    threadId: ThreadId,
    instanceId: string | undefined,
  ) {
    let providerOptions = threadProviderOptions.get(threadId);
    if (!threadProviderOptions.has(threadId)) {
      const settings = yield* serverSettings.getSettings;
      const instance = resolveProviderInstance(settings, { provider: "claudeAgent", instanceId });
      providerOptions = mergeProviderStartOptions(
        providerStartOptionsFromServerSettings(settings),
        instance ? providerStartOptionsFromInstance(instance) : undefined,
      );
    }
    const claude = providerOptions?.claudeAgent;
    const env = yield* Effect.promise(() =>
      buildClaudeInstanceProcessEnv(claude?.homePath, claude?.environment, {
        homeDir: serverConfig.homeDir,
        isolationRootDir: serverConfig.stateDir,
        ...(instanceId !== undefined ? { providerInstanceId: instanceId } : {}),
      }),
    );
    return resolve(
      env.CLAUDE_CONFIG_DIR?.trim() || resolve(env.HOME ?? serverConfig.homeDir, ".claude"),
    );
  });

  const resolveTurnSkills = Effect.fnUntraced(function* (input: {
    readonly provider: ProviderKind;
    readonly threadId: ThreadId;
    readonly instanceId: string | undefined;
    readonly cwd: string | undefined;
    readonly claudeConfigDir?: string | undefined;
    readonly messageText: string;
    readonly attached: ReadonlyArray<ProviderSkillReference> | undefined;
    readonly resolveTypedSkills: boolean;
  }): Effect.fn.Return<ReadonlyArray<ProviderSkillReference> | undefined> {
    if (
      !input.resolveTypedSkills ||
      (input.provider !== "codex" && input.provider !== "claudeAgent")
    ) {
      return input.attached;
    }
    let available: ReadonlyArray<ProviderSkillDescriptor>;
    if (input.provider === "codex" && input.cwd !== undefined) {
      available = yield* providerDiscovery
        .listSkills({
          provider: input.provider,
          threadId: input.threadId,
          cwd: input.cwd,
          ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
        })
        .pipe(
          Effect.map((result) => result.skills),
          Effect.catch((error) =>
            Effect.logWarning("typed Codex skill resolution skipped: skill discovery unavailable", {
              threadId: input.threadId,
              error,
            }).pipe(Effect.as([])),
          ),
        );
    } else {
      const catalog = yield* Effect.tryPromise(() =>
        discoverSkillsCatalog({
          cwd: input.cwd ?? null,
          homeDir: serverConfig.homeDir,
          qooqiBaseDir: serverConfig.baseDir,
          provider: input.provider,
          claudeConfigDir: input.claudeConfigDir,
        }),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("typed skill resolution skipped: skills catalog unavailable", {
            provider: input.provider,
            error,
          }).pipe(Effect.as([])),
        ),
      );
      const disabledSkills = yield* serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.skills.disabled),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      available = filterDisabledSkills(catalog, disabledSkills);
    }
    const resolved = resolvePromptSkillReferences({
      text: input.messageText,
      attached: input.attached,
      available,
    });
    return resolved.length > 0 ? resolved : input.attached;
  });

  const editResendTurnStartKeys = new Set<string>();
  const quarantinedThreads = new Set<string>();
  const drainingQueuedTurns = new Map<string, Deferred.Deferred<void>>();
  // A blocked continuation cannot hold its durable delivery open since intents behind it may clear it; retry outside the lock.
  const blockedGoalContinuations = new Map<string, BlockedGoalContinuation>();
  const queuedGoalContinuationRetries = new Set<string>();
  const goalContinuationRetryQueue = yield* Queue.unbounded<ThreadId>();
  // Keyed by the session-owning thread: child subagent threads share the parent session, so per-child keys would allow overlapping promotions.
  const pendingQueuedDispatchBySessionThread = new Map<string, PendingQueuedDispatch>();
  const queuedTurnPromotionOwner = `provider-queued-turn:${crypto.randomUUID()}`;
  const sidechatContextBootstrapThreadIds = new Set<string>();
  const freshSessionContextBootstrapThreadIds = new Set<string>();
  const forkFromEarlierTurnContextThreadIds = new Set<string>();
  const rollbackContextBootstrapThreadIds = new Set<string>();
  const providerHandoffContextThreadIds = new Set<string>();
  const pendingInterruptEscalations = new Map<string, PendingInterruptEscalation>();
  const completeInterruptEscalation = (
    threadId: string,
    escalation: PendingInterruptEscalation | undefined,
  ) => {
    if (escalation && pendingInterruptEscalations.get(threadId) === escalation) {
      pendingInterruptEscalations.delete(threadId);
    }
  };
  const pendingProviderContextLifecycleActivities = new Map<
    string,
    ProviderContextLifecycleActivityRecord
  >();
  const queuedProviderContextLifecycleActivityRetries = new Set<string>();
  const providerContextLifecycleActivityRetryQueue = yield* Queue.unbounded<string>();

  const pendingContextBootstrapAttempts = new Map<string, PendingContextBootstrapAttempt>();
  const suppressContextBootstrapOnNextStartThreadIds = new Set<string>();
  const clearPendingContextBootstraps = (threadId: string) => {
    sidechatContextBootstrapThreadIds.delete(threadId);
    freshSessionContextBootstrapThreadIds.delete(threadId);
    forkFromEarlierTurnContextThreadIds.delete(threadId);
    rollbackContextBootstrapThreadIds.delete(threadId);
    pendingContextBootstrapAttempts.delete(threadId);
  };

  const resolveConfiguredTextGenerationInput = Effect.fnUntraced(function* () {
    const settings = yield* serverSettings.getSettings;
    const selection = settings.textGenerationModelSelection;
    const instance = resolveProviderInstance(settings, {
      provider: selection.provider,
      instanceId: resolveModelSelectionInstanceId(selection),
    });
    if (!instance?.enabled) {
      return null;
    }
    return resolveTextGenerationInputForSelection(
      selection,
      mergeProviderStartOptions(
        providerStartOptionsFromServerSettings(settings),
        providerStartOptionsFromInstance(instance),
      ),
      instance.driver,
    );
  });

  const resolveThreadShell = Effect.fnUntraced(function* (threadId: ThreadId) {
    return Option.getOrUndefined(yield* projectionSnapshotQuery.getThreadShellById(threadId));
  });

  const resolveThreadTextGenerationInput = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly modelSelection?: ModelSelection;
    readonly providerOptions?: ProviderStartOptions;
    readonly useConfiguredFallback?: boolean;
  }) {
    const thread = yield* resolveThreadShell(input.threadId);
    const modelSelection =
      input.modelSelection ??
      thread?.modelSelection ??
      threadSessionModelSelections.get(input.threadId);
    const providerOptions = input.providerOptions ?? threadProviderOptions.get(input.threadId);
    let selectionProvider = Schema.is(ProviderKind)(thread?.session?.providerName)
      ? thread.session.providerName
      : undefined;
    let selectionProviderOptions = providerOptions;
    if (modelSelection) {
      const settings = yield* serverSettings.getSettings;
      const instance = resolveProviderInstance(settings, {
        instanceId: resolveModelSelectionInstanceId(modelSelection),
      });
      if (instance) {
        selectionProvider ??= instance.driver;
        // Client-supplied options never carry redacted instance secrets, so server-side instance options must win.
        if (selectionProvider === instance.driver) {
          selectionProviderOptions = mergeProviderStartOptions(
            providerOptions,
            providerStartOptionsFromInstance(instance),
          );
        }
      }
    }
    const threadTextGenerationInput = resolveTextGenerationInputForSelection(
      modelSelection,
      selectionProviderOptions,
    );

    if (threadTextGenerationInput || !input.useConfiguredFallback) {
      return threadTextGenerationInput;
    }

    const settings = yield* serverSettings.getSettings;
    const fallbackInstance = resolveProviderInstance(settings, {
      provider: settings.textGenerationModelSelection.provider,
      instanceId: resolveModelSelectionInstanceId(settings.textGenerationModelSelection),
    });
    if (!fallbackInstance) {
      return null;
    }
    const statuses = yield* providerHealth.getStatuses;
    const selectedProviderInstanceId = fallbackInstance.instanceId;
    const fallbackStatus = statuses.find(
      (status) =>
        (status.driver ?? status.provider) === fallbackInstance.driver &&
        (status.instanceId ?? status.provider) === selectedProviderInstanceId,
    );
    if (fallbackStatus && !fallbackStatus.available) {
      return null;
    }
    return resolveTextGenerationInputForSelection(
      settings.textGenerationModelSelection,
      providerStartOptionsFromInstance(fallbackInstance),
    );
  });

  const appendProviderFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly kind:
      | "provider.turn.start.failed"
      | "provider.turn.interrupt.failed"
      | "provider.task.stop.failed"
      | "provider.task.background.failed"
      | "provider.approval.respond.failed"
      | "provider.user-input.respond.failed"
      | "provider.session.stop.failed";
    readonly summary: string;
    readonly detail: string;
    readonly turnId: TurnId | null;
    readonly createdAt: string;
    readonly requestId?: string;
    readonly messageId?: MessageId;
    readonly lifecycleGeneration?: string;
    readonly responseCommandId?: CommandId;
    readonly settlementStatus?: "retryable" | "uncertain";
  }) =>
    orchestrationEngine
      .dispatch({
        type: "thread.activity.append",
        commandId: serverCommandId("provider-failure-activity"),
        threadId: input.threadId,
        activity: {
          id: EventId.makeUnsafe(crypto.randomUUID()),
          tone: "error",
          kind: input.kind,
          summary: input.summary,
          payload: {
            detail: sanitizeUserFacingErrorMessage(input.detail, input.summary),
            ...(input.messageId ? { messageId: input.messageId } : {}),
            ...(input.requestId ? { requestId: input.requestId } : {}),
            ...(input.lifecycleGeneration
              ? { lifecycleGeneration: input.lifecycleGeneration }
              : {}),
            ...(input.responseCommandId ? { responseCommandId: input.responseCommandId } : {}),
            ...(input.settlementStatus ? { settlementStatus: input.settlementStatus } : {}),
          },
          turnId: input.turnId,
          createdAt: input.createdAt,
        },
        createdAt: input.createdAt,
      })
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (input.kind === "provider.turn.start.failed")
              reportReliabilityIssue("provider.turn_start_failed");
          }),
        ),
      );

  const rejectUnrecordedStop = (
    cause: Cause.Cause<ProviderServiceError>,
    activity: Parameters<typeof appendProviderFailureActivity>[0],
  ) =>
    appendProviderFailureActivity(activity).pipe(
      Effect.catchCause((reportCause) =>
        Cause.hasInterruptsOnly(reportCause)
          ? Effect.failCause(reportCause)
          : Effect.logWarning(
              "provider command reactor could not report the rejected Stop target",
              { threadId: activity.threadId },
            ),
      ),
      Effect.andThen(Effect.failCause(cause)),
    );

  const setThreadSession = (input: {
    readonly threadId: ThreadId;
    readonly session: OrchestrationSession;
    readonly expectedSession?: Pick<OrchestrationSession, "status" | "updatedAt">;
    readonly pendingResumeMessageId?: MessageId;
    readonly createdAt: string;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.session.set",
      commandId: serverCommandId("provider-session-set"),
      threadId: input.threadId,
      session: input.session,
      ...(input.pendingResumeMessageId !== undefined
        ? { pendingResumeMessageId: input.pendingResumeMessageId }
        : {}),
      ...(input.expectedSession !== undefined
        ? {
            expectedSessionStatus: input.expectedSession.status,
            expectedSessionUpdatedAt: input.expectedSession.updatedAt,
          }
        : {}),
      createdAt: input.createdAt,
    });

  const resolveKnownProviderForModelSelection = Effect.fnUntraced(function* (
    modelSelection: ModelSelection,
  ): Effect.fn.Return<ProviderKind | undefined> {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (settings === null) return undefined;
    return (
      resolveProviderInstance(settings, {
        instanceId: resolveModelSelectionInstanceId(modelSelection),
      })?.driver ?? undefined
    );
  });

  const setThreadSessionError = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly runtimeMode?: RuntimeMode;
    readonly modelSelection?: ModelSelection;
    readonly detail: string;
    readonly expectedSession?: Pick<OrchestrationSession, "status" | "updatedAt">;
    readonly createdAt: string;
  }) {
    const thread = yield* resolveThreadShell(input.threadId);
    if (!thread) {
      return;
    }
    const errorModelSelection = input.modelSelection ?? thread.modelSelection;
    const requestedProviderInstanceId = resolveModelSelectionInstanceId(errorModelSelection);
    const resolvedProviderName = yield* resolveKnownProviderForModelSelection(errorModelSelection);
    const existingBoundProviderName =
      thread.session?.providerInstanceId !== requestedProviderInstanceId
        ? thread.session?.providerName
        : null;
    const [liveSessions, retainedSessions] = yield* Effect.all([
      providerService.listSessions(),
      providerService.listRetainedSessions?.() ??
        Effect.succeed<ReadonlyArray<ProviderSession>>([]),
    ]);
    const runtimeSession = [...liveSessions, ...retainedSessions].find(
      (session) => session.threadId === input.threadId,
    );
    yield* setThreadSession({
      threadId: input.threadId,
      session: {
        threadId: input.threadId,
        status: "error",
        providerName:
          existingBoundProviderName ?? resolvedProviderName ?? errorModelSelection.provider,
        providerInstanceId: thread.session?.providerInstanceId ?? requestedProviderInstanceId,
        runtimeMode:
          runtimeSession?.runtimeMode ??
          input.runtimeMode ??
          thread.session?.runtimeMode ??
          DEFAULT_RUNTIME_MODE,
        activeTurnId: null,
        lastError: sanitizeUserFacingErrorMessage(input.detail, "Provider session error"),
        updatedAt: input.createdAt,
      },
      ...(input.expectedSession !== undefined ? { expectedSession: input.expectedSession } : {}),
      createdAt: input.createdAt,
    });
  });

  const projectThreadStartingIfIdle = Effect.fnUntraced(function* (input: {
    readonly thread: Pick<OrchestrationThreadShell, "modelSelection" | "latestTurn" | "session">;
    readonly threadId: ThreadId;
    readonly modelSelection?: ModelSelection;
    readonly runtimeMode?: RuntimeMode;
    readonly createdAt: string;
    readonly force?: boolean;
  }) {
    const projectedModelSelection = input.modelSelection ?? input.thread.modelSelection;
    const activeRuntimeSession =
      input.force === true
        ? undefined
        : yield* providerService
            .listSessions()
            .pipe(
              Effect.map((sessions) =>
                sessions.find((session) => session.threadId === input.threadId),
              ),
            );
    const sessionProviderEstablished =
      input.force !== true &&
      (input.thread.latestTurn !== null || activeRuntimeSession !== undefined);
    const projectedSession = deriveTurnStartSession({
      threadId: input.threadId,
      currentSession: input.force === true ? null : input.thread.session,
      providerName:
        (yield* resolveKnownProviderForModelSelection(projectedModelSelection)) ??
        projectedModelSelection.provider,
      providerInstanceId: resolveModelSelectionInstanceId(projectedModelSelection),
      requestedRuntimeMode:
        input.thread.session?.runtimeMode ?? input.runtimeMode ?? DEFAULT_RUNTIME_MODE,
      requestedAt: input.createdAt,
      sessionProviderEstablished,
    });
    if (projectedSession !== null) {
      yield* setThreadSession({
        threadId: input.threadId,
        session: projectedSession,
        createdAt: input.createdAt,
      });
    }
  });

  /** Stop must clear the projected active turn on every dead end, since settleTurnStateFromSession only finalizes when activeTurnId is null. */
  const settleInterruptedProviderTurn = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly createdAt: string;
    readonly expectedSession?: OrchestrationSession;
  }) {
    const thread = yield* resolveThreadShell(input.threadId);
    const session = thread?.session;
    if (!thread || !session) {
      return;
    }
    if (input.expectedSession && !matchesProviderSessionState(session, input.expectedSession))
      return;
    if (session.activeTurnId === null && thread.latestTurn?.state !== "running") {
      return;
    }
    yield* setThreadSession({
      threadId: input.threadId,
      expectedSession: input.expectedSession ?? session,
      session: {
        ...session,
        threadId: input.threadId,
        status:
          session.status === "stopped" || session.status === "error"
            ? session.status
            : "interrupted",
        activeTurnId: null,
        updatedAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  });

  const resolveThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    return Option.getOrUndefined(
      yield* projectionSnapshotQuery.getThreadDetailWithoutActivitiesById(threadId),
    );
  });

  const resolveThreadMessage = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    return Option.getOrUndefined(
      Option.map(
        yield* projectionThreadMessageRepository.getByThreadAndMessageId({ threadId, messageId }),
        orchestrationMessageFromStoredMessage,
      ),
    );
  });

  const pendingDevinTaskReconciliations = Effect.fnUntraced(function* (
    thread: OrchestrationThreadShell | undefined,
  ) {
    if (!thread) return [];
    const owned = new Map([[thread.id, thread]]);
    const shell = yield* projectionSnapshotQuery.getShellSnapshot();
    let discovered = true;
    while (discovered) {
      discovered = false;
      for (const child of shell.threads) {
        if (
          child.parentThreadId == null ||
          !owned.has(child.parentThreadId) ||
          child.subagentAgentId == null ||
          (!child.id.startsWith("subagent:") && child.session !== null) ||
          owned.has(child.id)
        )
          continue;
        const detail = yield* resolveThreadShell(child.id);
        if (detail) {
          owned.set(child.id, detail);
          discovered = true;
        }
      }
    }
    const pending = new Map<string, ProviderTaskReconciliation>();
    for (const owner of owned.values()) {
      const activities = yield* projectionThreadActivityRepository.listByThreadId({
        threadId: owner.id,
      });
      for (const activity of activities) {
        if (
          activity.kind !== "task.started" &&
          activity.kind !== "task.updated" &&
          activity.kind !== "task.completed"
        )
          continue;
        const payload = activity.payload;
        if (
          typeof payload !== "object" ||
          payload === null ||
          Array.isArray(payload) ||
          !("taskId" in payload) ||
          typeof payload.taskId !== "string"
        )
          continue;
        if (
          activity.kind === "task.started" ||
          (activity.kind === "task.updated" &&
            (!("status" in payload) || payload.status === "running")) ||
          ("status" in payload &&
            payload.status === "stopped" &&
            "awaitingProviderConfirmation" in payload &&
            payload.awaitingProviderConfirmation === true)
        ) {
          const correlation = Schema.decodeUnknownOption(ProviderTaskReconciliation)({
            taskId: payload.taskId,
            ...("interactionMode" in payload ? { interactionMode: payload.interactionMode } : {}),
            ...(activity.turnId ? { turnId: activity.turnId } : {}),
            ...("toolUseId" in payload && typeof payload.toolUseId === "string"
              ? { toolUseId: payload.toolUseId }
              : {}),
            ...(owner.subagentAgentId ? { parentAgentId: owner.subagentAgentId } : {}),
          });
          if (Option.isSome(correlation) && !pending.has(payload.taskId))
            pending.set(payload.taskId, correlation.value);
        } else if (
          // A local session stop does not prove the remote Devin task ended.
          // Keep its known launch identity until native replay settles it.
          !("status" in payload && payload.status === "stopped" && pending.has(payload.taskId))
        ) {
          pending.delete(payload.taskId);
        }
      }
    }
    return [...pending.values()];
  });

  const lookupProviderSessionThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const projected = yield* resolveProviderSessionThreadFromProjection(
      projectionSnapshotQuery,
      threadId,
    );
    if (
      projected !== null &&
      (projected.id !== threadId ||
        (!projected.parentThreadId && !threadId.startsWith("subagent:")))
    )
      return projected;

    // A committed intent can precede its shell projection; fall back to hot state only when the shell is absent.
    const threads = (yield* orchestrationEngine.getReadModel()).threads;
    const thread =
      projected ??
      threads.find((entry) => entry.id === threadId && entry.deletedAt === null) ??
      null;
    if (
      thread === null &&
      (yield* projectionSnapshotQuery.threadIdExistsIncludingDeleted(threadId))
    )
      return null;
    if (thread?.parentThreadId) {
      const parent =
        Option.getOrNull(
          yield* projectionSnapshotQuery.getThreadShellById(thread.parentThreadId),
        ) ??
        threads.find((entry) => entry.id === thread.parentThreadId && entry.deletedAt === null);
      if (parent !== undefined && parent !== null) return parent;
      return yield* new ProviderSessionOwnerUnavailable({ threadId });
    }
    if (threadId.startsWith("subagent:")) {
      const parent =
        Option.getOrNull(
          yield* projectionSnapshotQuery.findSyntheticSubagentParentThread(threadId),
        ) ??
        threads
          .filter(
            (entry) => entry.deletedAt === null && threadId.startsWith(`subagent:${entry.id}:`),
          )
          .toSorted((a, b) => b.id.length - a.id.length)[0];
      if (parent !== undefined && parent !== null) return parent;
      return yield* new ProviderSessionOwnerUnavailable({ threadId });
    }
    return thread;
  });

  const resolveProviderSessionThread = (threadId: ThreadId) =>
    lookupProviderSessionThread(threadId).pipe(
      Effect.catchTag("ProviderSessionOwnerUnavailable", (error) => Effect.die(error)),
    );

  const resolveDeliverySessionThread = (threadId: ThreadId) =>
    lookupProviderSessionThread(threadId).pipe(
      Effect.catchTag("ProviderSessionOwnerUnavailable", () => Effect.succeed(null)),
    );

  const settleUnavailableProviderThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = yield* resolveThreadShell(threadId);
    if (thread) {
      const detail = formatProviderDeliveryBlockDetail(
        "Provider session owner is missing or deleted; pending commands were not replayed.",
      );
      if (thread.session?.lastError !== detail || thread.session.activeTurnId !== null) {
        yield* setThreadSessionError({
          threadId: thread.id,
          detail,
          createdAt: new Date().toISOString(),
        });
      }
    }
    yield* queuedTurnPromotions.cancelThread({ threadId, updatedAt: new Date().toISOString() });
  });

  const resolveProviderOperationOwner = Effect.fnUntraced(function* (threadId: string) {
    const providerThread = yield* resolveProviderSessionThread(ThreadId.makeUnsafe(threadId));
    if (providerThread?.forkSourceThreadId) {
      const active = (yield* providerService.listSessions()).some(
        (session) => session.threadId === providerThread.id,
      );
      if (!active || !hasBoundProviderSession(providerThread.session)) {
        return (
          (yield* resolveProviderSessionThread(providerThread.forkSourceThreadId))?.id ??
          providerThread.forkSourceThreadId
        );
      }
    }
    return providerThread?.id ?? threadId;
  });

  const withProviderSessionLease = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
    options?: {
      readonly onAcquireTimeout?: (input: {
        readonly detail: string;
        readonly provider: ProviderKind;
      }) => Effect.Effect<unknown, unknown>;
    },
  ) =>
    resolveProviderSessionThread(threadId).pipe(
      Effect.flatMap((providerThread) =>
        Effect.gen(function* () {
          const leaseThreadId = providerThread?.id ?? threadId;
          const acquired = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const leaseFiber = yield* Effect.forkChild(
            turnCheckpointCoordinator.withThreadLease(
              leaseThreadId,
              Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
            ),
            { startImmediately: true },
          );
          const handshake = yield* Deferred.await(acquired).pipe(
            Effect.timeoutOption(commandLeaseAcquireTimeout),
          );
          if (Option.isNone(handshake)) {
            yield* Fiber.interrupt(leaseFiber).pipe(Effect.ignore);
            const detail = `Another checkpoint operation held thread '${leaseThreadId}' for more than ${Duration.toMillis(commandLeaseAcquireTimeout)}ms.`;
            const projectedProvider = providerThread?.session?.providerName;
            const thread = yield* resolveThread(threadId);
            const provider: ProviderKind =
              projectedProvider !== null &&
              projectedProvider !== undefined &&
              Schema.is(ProviderKind)(projectedProvider)
                ? projectedProvider
                : (thread?.modelSelection.provider ?? "codex");
            if (options?.onAcquireTimeout !== undefined) {
              yield* options.onAcquireTimeout({ detail, provider }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("failed to surface a provider command lease timeout", {
                    threadId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              );
            }
            return yield* new ProviderAdapterValidationError({
              provider,
              operation: "provider.session.lease",
              issue: detail,
            });
          }
          return yield* effect.pipe(
            Effect.ensuring(
              Deferred.succeed(release, undefined).pipe(
                Effect.andThen(Fiber.join(leaseFiber)),
                Effect.ignore,
              ),
            ),
          );
        }),
      ),
    );

  const withRestartOrphanedThread: ProviderCommandReactorShape["withRestartOrphanedThread"] = (
    threadId,
    effect,
  ) =>
    Effect.gen(function* () {
      const owner = (yield* resolveDeliverySessionThread(threadId))?.id ?? threadId;
      return yield* turnCheckpointCoordinator.withThreadLease(
        owner,
        Effect.gen(function* () {
          const sessions = yield* providerService.listSessions();
          if (
            sessions.some(
              (session) =>
                session.threadId === owner &&
                session.status !== "closed" &&
                session.status !== "error",
            )
          )
            return Option.none();
          return Option.some(yield* effect);
        }),
      );
    });

  const enqueueQueuedTurnStart = (
    event: QueuedTurnSourceEvent,
    dispatchMode = event.payload.dispatchMode,
  ) =>
    queuedTurnPromotions.enqueue({
      queuedEventSequence: event.sequence,
      threadId: event.payload.threadId,
      messageId: event.payload.messageId,
      dispatchMode,
      createdAt: event.payload.createdAt,
    });

  const hasQueuedTurnStart = (threadId: ThreadId, messageId: string) =>
    queuedTurnPromotions.hasPendingMessage({ threadId, messageId });

  // Use live provider state, not the projection (it lags both ways); child threads share the parent's session, so resolve its owner.
  const resolveLiveProviderSession = Effect.fnUntraced(function* (threadId: ThreadId) {
    const providerThread = yield* resolveProviderSessionThread(threadId);
    const sessionThreadId = providerThread?.id ?? threadId;
    return yield* providerService
      .listSessions()
      .pipe(Effect.map((sessions) => sessions.find((entry) => entry.threadId === sessionThreadId)));
  });
  const resolveLiveProviderTurnId = (threadId: ThreadId) =>
    resolveLiveProviderSession(threadId).pipe(
      Effect.map((session) => (session?.status === "running" ? session.activeTurnId : undefined)),
    );
  const hasLiveProviderTurn = (threadId: ThreadId) =>
    resolveLiveProviderTurnId(threadId).pipe(Effect.map((turnId) => turnId !== undefined));

  const clearEditResendTurnStartKeysForThread = (threadId: ThreadId) =>
    Effect.sync(() => {
      const prefix = `${threadId}:`;
      for (const key of editResendTurnStartKeys) {
        if (key.startsWith(prefix)) {
          editResendTurnStartKeys.delete(key);
        }
      }
    });

  const clearThreadRuntimeCaches = (threadId: ThreadId) =>
    Effect.sync(() => {
      threadProviderOptions.delete(threadId);
      threadSessionModelSelections.delete(threadId);
      threadSessionComputerControl.delete(threadId);
      threadSessionAutoApproveQooqiTools.delete(threadId);
      threadSessionAdditionalDirectories.delete(threadId);
      const editResendPrefix = `${threadId}:`;
      for (const key of editResendTurnStartKeys) {
        if (key.startsWith(editResendPrefix)) {
          editResendTurnStartKeys.delete(key);
        }
      }
      quarantinedThreads.delete(threadId);
      blockedGoalContinuations.delete(threadId);
      queuedGoalContinuationRetries.delete(threadId);
      // `drainingQueuedTurns` is not cleared here: each drain self-clears it, and deleting it would let a second drain start concurrently.
      suppressContextBootstrapOnNextStartThreadIds.delete(threadId);
      clearPendingContextBootstraps(threadId);
      pendingInterruptEscalations.delete(threadId);
      const lifecyclePrefix = `${threadId}:`;
      for (const activityKey of pendingProviderContextLifecycleActivities.keys()) {
        if (activityKey.startsWith(lifecyclePrefix)) {
          pendingProviderContextLifecycleActivities.delete(activityKey);
        }
      }
    });

  const clearStaleProviderResumeState = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly cause: ProviderServiceError;
    readonly preserveActiveRuntime?: boolean;
  }) {
    if (providerService.clearSessionResumeCursor) {
      yield* providerService.clearSessionResumeCursor({
        threadId: input.threadId,
        ...(input.preserveActiveRuntime === true ? { preserveActiveRuntime: true } : {}),
      });
    } else if (input.preserveActiveRuntime !== true) {
      yield* providerService.stopSession({ threadId: input.threadId });
    }
    yield* Effect.logWarning("provider command reactor cleared stale provider resume state", {
      threadId: input.threadId,
      cause: input.cause.message,
    });
  });

  const rollbackProviderConversationForEdit = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly numTurns: number;
  }) {
    const projectedThread = yield* resolveThreadShell(input.threadId);
    const provider = projectedThread
      ? Schema.is(ProviderKind)(projectedThread.session?.providerName)
        ? projectedThread.session?.providerName
        : projectedThread.modelSelection.provider
      : undefined;
    const rebuildsContext =
      provider !== undefined &&
      (yield* providerService.getCapabilities(provider)).conversationRollback === "restart-session";
    let attempt = 0;
    while (true) {
      let rollbackError: ProviderServiceError | null = null;
      yield* providerService
        .rollbackConversation({
          threadId: input.threadId,
          numTurns: input.numTurns,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              rollbackError = error;
            }),
          ),
        );
      if (rollbackError === null) {
        if (rebuildsContext) {
          rollbackContextBootstrapThreadIds.add(input.threadId);
        }
        return;
      }
      if (isStaleCodexResumeError(rollbackError)) {
        yield* clearStaleProviderResumeState({
          threadId: input.threadId,
          cause: rollbackError,
        });
        return;
      }
      if (isRollbackStillInProgressError(rollbackError) && attempt < 30) {
        attempt += 1;
        yield* Effect.sleep(100);
        continue;
      }
      return yield* Effect.fail(rollbackError);
    }
  });

  /** Validate the workspace restore before the conversation rollback so a missing checkpoint refuses the replay instead of trimming the chat. */
  const planWorkspaceRestoreForEditReplay = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly removedTurnIds: ReadonlyArray<TurnId>;
  }) {
    if (input.removedTurnIds.length === 0) {
      return null;
    }

    const thread = yield* resolveThread(input.threadId);
    if (!thread) {
      return null;
    }

    const removedTurnIdSet = new Set(input.removedTurnIds);
    const removedCheckpoints = thread.checkpoints.filter((checkpoint) =>
      removedTurnIdSet.has(checkpoint.turnId),
    );
    if (removedCheckpoints.length === 0) {
      return null;
    }

    const firstRemovedTurnCount = removedCheckpoints.reduce(
      (minTurnCount, checkpoint) => Math.min(minTurnCount, checkpoint.checkpointTurnCount),
      Number.POSITIVE_INFINITY,
    );
    const targetTurnCount = Math.max(0, firstRemovedTurnCount - 1);
    const cwd = yield* resolveProjectedThreadWorkspaceCwd(thread);
    if (!cwd) {
      return null;
    }

    if (!(yield* checkpointStore.isGitRepository(cwd))) {
      return null;
    }

    const targetCheckpointRef =
      targetTurnCount === 0
        ? checkpointRefForThreadTurn(input.threadId, 0)
        : thread.checkpoints.find(
            (checkpoint) => checkpoint.checkpointTurnCount === targetTurnCount,
          )?.checkpointRef;
    if (!targetCheckpointRef) {
      return yield* Effect.fail(
        new Error(`Checkpoint ref for edit replay turn ${targetTurnCount} is unavailable.`),
      );
    }

    if (
      targetTurnCount !== 0 &&
      !(yield* checkpointStore.hasCheckpointRef({ cwd, checkpointRef: targetCheckpointRef }))
    ) {
      return yield* Effect.fail(
        new Error(`Filesystem checkpoint is unavailable for edit replay turn ${targetTurnCount}.`),
      );
    }

    // The hidden Git ref is the durable recovery record; keep it on success since it may be the only copy of changed files.
    const rescueCheckpointRef = checkpointRefForThreadRevertRescue(
      input.threadId,
      crypto.randomUUID(),
    );
    yield* checkpointStore.captureCheckpoint({ cwd, checkpointRef: rescueCheckpointRef });
    yield* Effect.logInfo("edit replay workspace recovery snapshot retained", {
      threadId: input.threadId,
      checkpointRef: rescueCheckpointRef,
      restoreTargetRef: targetCheckpointRef,
    });

    return {
      cwd,
      checkpointRef: targetCheckpointRef,
      targetTurnCount,
    } satisfies EditReplayWorkspaceRestorePlan;
  });

  const executeEditReplayWorkspaceRestore = Effect.fnUntraced(function* (
    plan: EditReplayWorkspaceRestorePlan | null,
  ) {
    if (plan === null) {
      return;
    }
    const restored = yield* checkpointStore.restoreCheckpoint({
      cwd: plan.cwd,
      checkpointRef: plan.checkpointRef,
      fallbackToHead: plan.targetTurnCount === 0,
    });
    if (!restored) {
      return yield* Effect.fail(
        new Error(
          `Filesystem checkpoint for edit replay turn ${plan.targetTurnCount} became unavailable during the rollback.`,
        ),
      );
    }

    clearWorkspaceIndexCache(plan.cwd);
  });

  const setClaudeCacheReview = (
    threadId: ThreadId,
    review: PendingClaudeCacheReview | null,
    expectedReviewId: string | null,
    hold?: { readonly sourceEventSequence: number; readonly session: OrchestrationSession },
  ) =>
    orchestrationEngine
      .dispatch({
        type: "thread.claude-cache.set",
        commandId: serverCommandId("claude-cache-review"),
        threadId,
        review,
        expectedReviewId,
        ...(hold ? { hold } : {}),
        createdAt: new Date().toISOString(),
      })
      .pipe(
        Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
          error.detail === COMMAND_PRODUCED_NO_EVENTS ? Effect.void : Effect.fail(error),
        ),
      );

  const isClaudeReviewAuthorized = Effect.fnUntraced(function* (
    threadId: ThreadId,
    reviewId: string,
    status: "responding" | "compacting",
  ) {
    const thread = yield* resolveThreadShell(threadId);
    const review = thread?.claudeCacheReview;
    if (
      !thread ||
      thread.archivedAt != null ||
      isExpiredSidechat(thread) ||
      review?.reviewId !== reviewId ||
      review.status !== status
    ) {
      return false;
    }
    return (yield* resolveThreadMessage(threadId, review.messageId))?.role === "user";
  });

  const pendingClaudeCompactionPreparations = new Map<
    ThreadId,
    PendingClaudeCompactionPreparation
  >();
  const deferredClaudeCompactionQueueDrains = new Map<ThreadId, number>();
  const cancelClaudeCompactionFromJournal = Effect.fnUntraced(function* (
    threadId: ThreadId,
    sourceEventSequence: number,
    cancellation: Deferred.Deferred<void>,
  ) {
    const highWater = yield* orchestrationEngine.getEventHighWaterSequence;
    const wasCancelled = yield* orchestrationEngine
      .readThreadEventsThrough(
        threadId,
        sourceEventSequence,
        highWater,
        CLAUDE_COMPACTION_CANCELLATION_EVENTS,
      )
      .pipe(
        Stream.runFold(
          () => false,
          () => true,
        ),
      );
    if (wasCancelled) yield* Deferred.succeed(cancellation, undefined);
  });
  const requireClaudeCompactionPreparationActive = (cancellation: Deferred.Deferred<void>) =>
    Deferred.isDone(cancellation).pipe(
      Effect.flatMap((cancelled) =>
        cancelled
          ? Effect.fail(
              new ProviderAdapterValidationError({
                provider: "claudeAgent",
                operation: "startClaudeCompaction.cancelled",
                issue: "Claude compaction preparation was cancelled. Try again.",
              }),
            )
          : Effect.void,
      ),
    );

  const awaitClaudeCompactionPreparation = <A, E, R>(
    preparation: Effect.Effect<A, E, R>,
    cancellation: Deferred.Deferred<void> | undefined,
  ): Effect.Effect<A, E | ProviderAdapterValidationError, R> =>
    cancellation
      ? Effect.suspend(() => {
          let preparationFailure: Cause.Cause<E> | undefined;
          return preparation.pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
                  preparationFailure = exit.cause;
              }),
            ),
            Effect.raceFirst(
              Deferred.await(cancellation).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ProviderAdapterValidationError({
                      provider: "claudeAgent",
                      operation: "startClaudeCompaction.cancelled",
                      issue: "Claude compaction preparation was cancelled. Try again.",
                    }),
                  ),
                ),
              ),
            ),
            Effect.catchCause((cause) => Effect.failCause(preparationFailure ?? cause)),
          );
        })
      : preparation;

  const withCancelableClaudeCompactionLease = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
    cancellation: Deferred.Deferred<void> | undefined,
    workspaceCwd?: string,
  ) => {
    const withLease = <B, F, S>(owned: Effect.Effect<B, F, S>) =>
      workspaceCwd
        ? turnCheckpointCoordinator.withWorkspaceActivationLease(workspaceCwd, owned)
        : withProviderSessionLease(threadId, owned);
    return cancellation
      ? Effect.gen(function* () {
          const acquired = yield* Deferred.make<void>();
          const released = yield* Deferred.make<void>();
          const leaseFiber = yield* Effect.forkChild(
            withLease(
              Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(released))),
            ),
            { startImmediately: true },
          );
          yield* awaitClaudeCompactionPreparation(
            Deferred.await(acquired).pipe(
              Effect.raceFirst(
                Fiber.join(leaseFiber).pipe(
                  Effect.andThen(
                    Effect.die(
                      new Error("The checkpoint lease ended before compaction could start."),
                    ),
                  ),
                ),
              ),
            ),
            cancellation,
          ).pipe(Effect.onError(() => Fiber.interrupt(leaseFiber).pipe(Effect.ignore)));
          return yield* requireClaudeCompactionPreparationActive(cancellation).pipe(
            Effect.andThen(effect),
            Effect.ensuring(
              Deferred.succeed(released, undefined).pipe(
                Effect.andThen(Fiber.join(leaseFiber)),
                Effect.ignore,
              ),
            ),
          );
        })
      : withLease(effect);
  };

  const readOrchestrationEventAtSequence = (eventSequence: number) =>
    Stream.runCollect(
      orchestrationEngine.readEventsThrough(Math.max(0, eventSequence - 1), eventSequence),
    ).pipe(Effect.map((events) => Array.from(events)[0]));

  const readLatestThreadSession = Effect.fnUntraced(function* (
    threadId: ThreadId,
    throughSequence?: number,
  ) {
    const highWater = throughSequence ?? (yield* orchestrationEngine.getEventHighWaterSequence);
    return yield* orchestrationEngine
      .readThreadEventsThrough(threadId, 0, highWater, ["thread.session-set"])
      .pipe(
        Stream.runFold(
          () => null as OrchestrationSession | null,
          (_latest, event) =>
            event.type === "thread.session-set" ? event.payload.session : _latest,
        ),
      );
  });

  const readRecoverySendProvider = Effect.fnUntraced(function* (
    event: RecoverySendEvent,
    thread: Pick<OrchestrationThreadShell, "session" | "modelSelection"> | undefined,
  ) {
    const priorSession = yield* readLatestThreadSession(event.payload.threadId, event.sequence);
    return event.type === "thread.claude-cache-response-requested"
      ? "claudeAgent"
      : (event.payload.modelSelection?.provider ??
          priorSession?.providerName ??
          thread?.session?.providerName ??
          thread?.modelSelection.provider);
  });

  const hasUncertainClaudeSendBlocker = Effect.fnUntraced(function* (
    thread: Pick<OrchestrationThreadShell, "id" | "session" | "modelSelection">,
  ) {
    const blocker = yield* deliveryRepository.firstBlockingDeliveryForThread({
      consumerName: PROVIDER_COMMAND_REACTOR_CONSUMER,
      threadId: thread.id,
    });
    if (Option.isNone(blocker) || blocker.value.state !== "uncertain") return false;
    const source = yield* readOrchestrationEventAtSequence(blocker.value.eventSequence);
    return (
      source !== undefined &&
      isRecoverySendEvent(source) &&
      source.payload.threadId === thread.id &&
      (yield* readRecoverySendProvider(source, thread)) === "claudeAgent"
    );
  });

  const pauseActiveThreadGoal = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly expectedGoalStartedAt: string | null;
  }) {
    const thread = (yield* orchestrationEngine.getReadModel()).threads.find(
      (candidate) => candidate.id === input.threadId,
    );
    if (
      !thread ||
      !activeThreadGoal(thread)?.trim() ||
      thread.goalPausedAt != null ||
      (thread.goalStartedAt ?? null) !== input.expectedGoalStartedAt
    ) {
      return;
    }
    yield* orchestrationEngine.dispatch({
      type: "thread.meta.update",
      commandId: serverCommandId("goal-auto-pause"),
      threadId: input.threadId,
      goalPaused: true,
    });
  });

  return {
    commandEventTimeout,
    commandLeaseAcquireTimeout,
    preTurnBaselineTimeout,
    cacheResponseTimeout,
    usageLimitBindingReadTimeout,
    gatewayOperationCompletionWaitTimeout,
    gatewayOperationCompletionNegativeCacheTtl,
    orchestrationEngine,
    deliveryRepository,
    turnCheckpointCoordinator,
    queuedTurnPromotions,
    projectionSnapshotQuery,
    providerService,
    providerDiscovery,
    computerService,
    gatewaySessions,
    projectAgentService,
    mateService,
    providerHealth,
    pendingInteractions,
    projectionThreadActivityRepository,
    projectionThreadMessageRepository,
    projectionTurns,
    runtimeEventRepository,
    checkpointStore,
    hubOutputReactor,
    git,
    gatewayOperations,
    projectAgentRepository,
    acceptedCompletionContexts,
    textGeneration,
    serverSettings,
    managedAttachments,
    serverConfig,
    deliveryThreadLock,
    pendingClaudeCacheResponses,
    getReconcileDeliveryRuntime: () => reconcileDeliveryRuntime,
    setReconcileDeliveryRuntime: (
      runtime: ProviderCommandReactorShape["reconcileDelivery"] | undefined,
    ) => {
      reconcileDeliveryRuntime = runtime;
    },
    threadProviderOptions,
    setThreadProviderOptions,
    threadSessionModelSelections,
    threadSessionComputerControl,
    threadSessionAutoApproveQooqiTools,
    threadSessionAdditionalDirectories,
    seedThreadModelSelections,
    resolveThreadWorkspaceProject,
    interactiveChatForThread,
    resolveProjectedThreadWorkspaceCwd,
    resolveClaudeSkillConfigDir,
    resolveTurnSkills,
    editResendTurnStartKeys,
    quarantinedThreads,
    drainingQueuedTurns,
    blockedGoalContinuations,
    queuedGoalContinuationRetries,
    goalContinuationRetryQueue,
    pendingQueuedDispatchBySessionThread,
    queuedTurnPromotionOwner,
    sidechatContextBootstrapThreadIds,
    freshSessionContextBootstrapThreadIds,
    forkFromEarlierTurnContextThreadIds,
    rollbackContextBootstrapThreadIds,
    providerHandoffContextThreadIds,
    pendingInterruptEscalations,
    completeInterruptEscalation,
    pendingProviderContextLifecycleActivities,
    queuedProviderContextLifecycleActivityRetries,
    providerContextLifecycleActivityRetryQueue,
    pendingContextBootstrapAttempts,
    suppressContextBootstrapOnNextStartThreadIds,
    clearPendingContextBootstraps,
    resolveConfiguredTextGenerationInput,
    resolveThreadTextGenerationInput,
    appendProviderFailureActivity,
    rejectUnrecordedStop,
    setThreadSession,
    resolveKnownProviderForModelSelection,
    setThreadSessionError,
    projectThreadStartingIfIdle,
    settleInterruptedProviderTurn,
    resolveThread,
    resolveThreadShell,
    resolveThreadMessage,
    pendingDevinTaskReconciliations,
    lookupProviderSessionThread,
    resolveProviderSessionThread,
    resolveDeliverySessionThread,
    settleUnavailableProviderThread,
    resolveProviderOperationOwner,
    withProviderSessionLease,
    withRestartOrphanedThread,
    enqueueQueuedTurnStart,
    hasQueuedTurnStart,
    resolveLiveProviderSession,
    resolveLiveProviderTurnId,
    hasLiveProviderTurn,
    clearEditResendTurnStartKeysForThread,
    clearThreadRuntimeCaches,
    clearStaleProviderResumeState,
    rollbackProviderConversationForEdit,
    planWorkspaceRestoreForEditReplay,
    executeEditReplayWorkspaceRestore,
    setClaudeCacheReview,
    isClaudeReviewAuthorized,
    pendingClaudeCompactionPreparations,
    deferredClaudeCompactionQueueDrains,
    cancelClaudeCompactionFromJournal,
    requireClaudeCompactionPreparationActive,
    awaitClaudeCompactionPreparation,
    withCancelableClaudeCompactionLease,
    readOrchestrationEventAtSequence,
    readLatestThreadSession,
    readRecoverySendProvider,
    hasUncertainClaudeSendBlocker,
    pauseActiveThreadGoal,
  };
});

export type ReactorContext = Effect.Success<typeof createReactorContext>;
