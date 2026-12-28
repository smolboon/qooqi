import * as nodePath from "node:path";

import {
  MATE_BRIEF_MAX_LENGTH,
  MATE_CARD_ACTIVITY_KIND,
  MATE_CARD_BODY_MAX_LENGTH,
  MATE_CARD_RESOLVED_ACTIVITY_KIND,
  MATE_CARD_TITLE_MAX_LENGTH,
  MATE_CONTROL_ACTIVITY_KIND,
  MATE_DELEGATION_ACTIVITY_KIND,
  MATE_DELEGATION_MAX_DEPTH,
  MATE_DELEGATION_MESSAGE_PREFIX,
  MATE_DELEGATION_TERMINAL_STATES,
  MATE_DELEGATIONS_PER_TURN,
  MATE_MAX_CONCURRENT_WORKERS,
  MATE_PARALLEL_TASKS_MAX,
  MATE_MESSAGE_REACTIONS_MAX,
  MATE_REPORT_MESSAGE_PREFIX,
  MateCard,
  CommandId,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROJECT_AGENT_LIMITS,
  EventId,
  MODEL_OPTIONS_BY_PROVIDER,
  MessageId,
  ModelSelection,
  ProjectId,
  MATES_MAIN_MATE_NAME,
  ThreadId,
  TurnId,
  hubWorkItem,
  type Mate,
  type MateCardOutcome,
  type MateCardTask,
  type MateCardResolution,
  type MateDelegationNotice,
  type MateDraft,
  type MateMascot,
  type MateMessageReactions,
  type MateScope,
  type MateSettings,
  type MateStreamEvent,
  type MatesSnapshot,
  type HubWorkRecord,
  type OrchestrationCommand,
  type OrchestrationMessage,
  type OrchestrationThreadShell,
  type ProjectAgentConfig,
  type ProviderKind,
} from "@qooqi/contracts";
import { MATE_TEMPLATES, economyModelSlug, suggestMateDrafts } from "@qooqi/shared/mates";
import { slugifyGroupTitle } from "@qooqi/shared/groupSlug";
import { isOrdinaryProjectRow } from "@qooqi/shared/projectContainers";
import { MEMORY_AUTO_DOCUMENT_PATH } from "@qooqi/shared/projectAgent";
import {
  Cause,
  Deferred,
  Effect,
  Equal,
  FileSystem,
  Layer,
  Option,
  Path,
  PubSub,
  Queue,
  Semaphore,
  Stream,
} from "effect";

import { MATE_DELEGATION_STOP_COMMAND_PREFIX } from "../../orchestration/commandInvariants.ts";
import { stableGatewayDigest } from "../../agentGateway/creationUtils.ts";
import { humanMessageSteeredIntoTurn, isHumanMessage } from "../../agentGateway/hubWorkSource.ts";
import { ServerConfig } from "../../config.ts";
import { TextGeneration } from "../../git/Services/TextGeneration.ts";
import { GitCore } from "../../git/Services/GitCore.ts";
import { prepareGroupWorkspaceRoot } from "../../groupWorkspaceScaffold.ts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  MateRepository,
  type MateDelegationRecord,
  type MateProfileRecord,
} from "../../persistence/Services/MateRepository.ts";
import { HubWorkRepository } from "../../persistence/Services/HubWorkRepository.ts";
import { ProjectAgentRepository } from "../../persistence/Services/ProjectAgentRepository.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionThreadMessageRepository } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { makeHubWorkService } from "../../projectAgent/hubWorkService.ts";
import { ProjectAgentService } from "../../projectAgent/Services/ProjectAgentService.ts";
import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { PullRequestService } from "../../pullRequests/Services/PullRequestService.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  clip,
  describeMateScope,
  renderMateContextSection,
  renderMateGreeting,
  renderDelegationMessage,
} from "../matePrompts.ts";
import { OWN_RECAP_MESSAGE_PREFIX, ownRecapSourceMessageId } from "../ownTaskRecap.ts";
import { rankMateProviders } from "../mateEngines.ts";
import { isReactionEmoji, toggleReaction } from "../mateReactions.ts";
import { ACTIVE_ITEM_STATES } from "../delegationSettle.ts";
import { briefWithPlacement } from "../delegationPlan.ts";
import { projectsOwnedBy, resolveMateOwner } from "../mateRouting.ts";
import { MERGE_CARD_OPTION_ID, SHIP_CARD_OPTION_ID } from "../taskPullRequest.ts";
import {
  MateService,
  MateServiceError,
  type MateCaller,
  type MateServiceShape,
} from "../Services/MateService.ts";
import {
  MATES_SUBSCRIPTION_REQUIRED_MESSAGE,
  MATES_UNAVAILABLE_MESSAGE,
  checkServerAltoAccess,
  checkServerAltoDecision,
  altoRefusal,
  isServerMatesEnabled,
  onServerAltoAccessRevoked,
  requiresServerAlto,
} from "../matesGate.ts";
import { makeMateApprovalRulesRuntime } from "./mateApprovalRulesRuntime.ts";
import { makeMateMemory } from "./mateMemory.ts";
import { makeMateMergeAndApply } from "./mateMergeAndApply.ts";

import {
  USER,
  MAIN_ROLE,
  LEGACY_MAIN_MATE_NAME,
  MAIN_MASCOT,
  RECENT_DELEGATIONS,
  TASKS_PER_MATE,
  RECENT_TASK_MS,
  PENDING_TURN_START_POLL_MS,
  TURN_CONTEXT_CHECKS_TIMEOUT_MS,
  PENDING_TURN_START_MAX_POLLS,
  STREAM_ALTO_RECHECK_MS,
  DISMISS_OPTION_IDS,
  INTERRUPTIBLE_ITEM_STATES,
  isUndelivered,
  decodeModelSelection,
  decodeCard,
  isoNow,
  fail,
  toServiceError,
  repositoryFromPrUrl,
  toDelegation,
  mergeSourceMessages,
  nonMainMascot,
  statusSignature,
  groupReactions,
} from "../mateServiceHelpers.ts";
import { createMateOwnRecaps } from "../mateServiceOwnRecaps.ts";
import { createMateShipping } from "../mateServiceShipping.ts";
import { createMateDelegationLifecycle } from "../mateServiceDelegationLifecycle.ts";

const make = Effect.gen(function* () {
  const repository = yield* MateRepository;
  const projectAgent = yield* ProjectAgentService;
  const projectAgentRepository = yield* ProjectAgentRepository;
  const hubWorkRepository = yield* HubWorkRepository;
  const snapshotQuery = yield* ProjectionSnapshotQuery;
  const projectionTurns = yield* ProjectionTurnRepository;
  const projectionMessages = yield* ProjectionThreadMessageRepository;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const serverConfig = yield* ServerConfig;
  const providerHealth = yield* ProviderHealth;
  const serverSettings = yield* ServerSettingsService;
  const git = yield* GitCore;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const pullRequests = yield* Effect.serviceOption(PullRequestService);
  const textGeneration = yield* Effect.serviceOption(TextGeneration);
  const events = yield* PubSub.unbounded<MateStreamEvent>();
  const createLock = yield* Semaphore.make(1);
  const mainNameBackfillLock = yield* Semaphore.make(1);
  const settleLock = yield* Semaphore.make(1);
  const hubWork = makeHubWorkService({
    repository: hubWorkRepository,
    projectAgentRepository,
    projectAgentService: projectAgent,
    snapshotQuery,
  });
  const lastPublishedStatus = new Map<ProjectId, string>();
  let knownHasProfiles: boolean | null = null;
  const listProfilesCached = () =>
    Effect.gen(function* () {
      if (knownHasProfiles === false) return [] as readonly MateProfileRecord[];
      return yield* repository.listProfiles().pipe(
        Effect.tap((profiles) =>
          Effect.sync(() => {
            knownHasProfiles = profiles.length > 0;
          }),
        ),
        Effect.orElseSucceed(() => [] as readonly MateProfileRecord[]),
      );
    });
  const openStreamRevokers = new Set<() => void>();
  const hasMatesAccess = Effect.suspend(() => {
    if (!isServerMatesEnabled()) return Effect.succeed(false);
    if (!requiresServerAlto()) return Effect.succeed(true);
    return Effect.promise(() => checkServerAltoAccess());
  });
  const requireAvailable = Effect.suspend(() =>
    isServerMatesEnabled()
      ? Effect.void
      : Effect.fail(fail(MATES_UNAVAILABLE_MESSAGE, "unavailable")),
  );
  const requireEnabled = Effect.gen(function* () {
    yield* requireAvailable;
    if (requiresServerAlto()) {
      const decision = yield* Effect.promise(checkServerAltoDecision);
      if (decision !== "pro") {
        return yield* Effect.fail(
          new MateServiceError(altoRefusal(MATES_SUBSCRIPTION_REQUIRED_MESSAGE, decision)),
        );
      }
    }
  });

  const publish = (event: MateStreamEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);

  const threadShellOption = (threadId: ThreadId) =>
    snapshotQuery
      .getThreadShellById(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none<OrchestrationThreadShell>()));

  const threadShellOrNull = (threadId: ThreadId) =>
    snapshotQuery.getThreadShellById(threadId).pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );

  const configOption = (projectId: ProjectId) =>
    projectAgentRepository
      .getConfig(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none<ProjectAgentConfig>()));

  const coordinatorConfigOption = (threadId: ThreadId) =>
    projectAgentRepository
      .getConfigByCoordinatorThread(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none<ProjectAgentConfig>()));

  const loadProfile = (projectId: ProjectId) =>
    repository
      .getProfile(projectId)
      .pipe(Effect.mapError(toServiceError("Could not load the mate.")));

  const activeDelegationsOrEmpty = () =>
    repository
      .listActiveDelegations()
      .pipe(Effect.orElseSucceed(() => [] as MateDelegationRecord[]));

  const requireActiveDelegations = () =>
    repository
      .listActiveDelegations()
      .pipe(Effect.mapError(toServiceError("Could not load delegations.")));

  const onwardDelegationsOf = (record: MateDelegationRecord) =>
    repository
      .listDelegationsFromThread({ fromThreadId: record.toThreadId, since: record.createdAt })
      .pipe(Effect.orElseSucceed(() => [] as readonly MateDelegationRecord[]));

  const workItemOrNull = (taskId: string) =>
    hubWorkRepository.get(taskId).pipe(Effect.orElseSucceed(() => null));

  const requireTaskShell = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* snapshotQuery
        .getThreadShellById(threadId)
        .pipe(Effect.mapError(toServiceError("Could not load the task.")));
      if (Option.isNone(shell)) return yield* Effect.fail(fail("Task was not found.", "not-found"));
      return shell.value;
    });

  const requireProjectShell = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const project = yield* snapshotQuery
        .getProjectShellById(projectId)
        .pipe(Effect.mapError(toServiceError("Could not load the project.")));
      if (Option.isNone(project))
        return yield* Effect.fail(fail("Project was not found.", "not-found"));
      return project.value;
    });

  const readInstructions = (projectId: ProjectId) =>
    projectAgentRepository.readDocumentRevision({ projectId, logicalPath: "instructions.md" }).pipe(
      Effect.map((revision) =>
        Option.isSome(revision) ? revision.value.content.replace(/^# Instructions\s*/, "") : "",
      ),
      Effect.orElseSucceed(() => ""),
    );

  const readMemoryIndex = (projectId: ProjectId) =>
    projectAgentRepository
      .readDocumentRevision({ projectId, logicalPath: MEMORY_AUTO_DOCUMENT_PATH })
      .pipe(
        Effect.map((revision) => (Option.isSome(revision) ? revision.value.content : "")),
        Effect.orElseSucceed(() => ""),
      );

  const listItems = (projectId: ProjectId) =>
    hubWorkRepository.list(projectId).pipe(Effect.orElseSucceed(() => [] as HubWorkRecord[]));

  const mateMemory = makeMateMemory({
    repository,
    projectAgent,
    textGeneration,
    getServerSettings: serverSettings.getSettings,
    listItems,
    threadShellsByIds: (threadIds) =>
      snapshotQuery.getThreadShellsByIds(threadIds).pipe(Effect.orElseSucceed(() => [])),
    threadShell: (threadId) => threadShellOrNull(threadId),
    projectShellsByIds: (projectIds) =>
      snapshotQuery.getProjectShellsByIds(projectIds).pipe(Effect.orElseSucceed(() => [])),
    threadMessages: (threadId) => threadMessages(threadId),
    deniedTurns: (threadId) =>
      snapshotQuery.getThreadDetailById(threadId).pipe(
        Effect.flatMap((detail) =>
          Option.isSome(detail)
            ? Effect.succeed(detail.value)
            : Effect.fail(fail("Could not check the memory source.", "not-found")),
        ),
        Effect.map(
          (detail) =>
            new Set(
              detail.activities.flatMap((activity) =>
                activity.turnId &&
                activity.kind === "approval.resolved" &&
                (activity.payload as { decision?: unknown } | null)?.decision === "decline"
                  ? [activity.turnId]
                  : [],
              ),
            ),
        ),
      ),
    readMemoryIndex,
    configOption,
  });

  const statusFor = (input: {
    readonly config: ProjectAgentConfig;
    readonly shell: OrchestrationThreadShell | null;
    readonly items: readonly HubWorkRecord[];
    readonly awaitingStart: boolean;
  }): Mate["status"] => {
    if (input.config.pausedAt || input.config.archivedAt) return "paused";
    const { shell } = input;
    if (
      shell?.hasPendingApprovals ||
      shell?.hasPendingUserInput ||
      input.awaitingStart ||
      input.items.some((item) => item.state === "waiting")
    )
      return "waiting";
    if (
      shell?.latestTurn?.state === "running" ||
      (shell?.session?.activeTurnId ?? null) !== null ||
      input.items.some((item) => ACTIVE_ITEM_STATES.has(item.state))
    )
      return "working";
    return "idle";
  };

  /**
   * One-time, idempotent backfill for existing databases whose seeded main mate still has the
   * legacy name. Updates `project_agent_configs.coordinator_name` and matching project/thread
   * titles without disturbing existing threads, delegations, messages, or rules.
   */
  const backfillLegacyMainName = (profile: MateProfileRecord, config: ProjectAgentConfig) =>
    Effect.gen(function* () {
      if (profile.kind !== "main" || config.coordinatorName !== LEGACY_MAIN_MATE_NAME) {
        return config;
      }
      return yield* mainNameBackfillLock.withPermits(1)(
        Effect.gen(function* () {
          const latest = yield* configOption(profile.projectId);
          if (Option.isNone(latest) || latest.value.coordinatorName !== LEGACY_MAIN_MATE_NAME) {
            return Option.getOrElse(latest, () => config);
          }
          const updated: ProjectAgentConfig = {
            ...latest.value,
            coordinatorName: MATES_MAIN_MATE_NAME,
            revision: latest.value.revision + 1,
            updatedAt: isoNow(),
          };
          const saved = yield* projectAgentRepository
            .saveConfig(updated, latest.value.revision)
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("mates.main_name_backfill_failed", {
                  projectId: profile.projectId,
                  error: String(error),
                }).pipe(Effect.as(latest.value)),
              ),
            );
          if (saved.coordinatorName !== MATES_MAIN_MATE_NAME) return saved;
          const project = yield* snapshotQuery
            .getProjectShellById(profile.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(project) && project.value.title === LEGACY_MAIN_MATE_NAME) {
            yield* orchestrationEngine
              .dispatch({
                type: "project.meta.update",
                commandId: CommandId.makeUnsafe(`mates-rebrand-main-project:${profile.projectId}`),
                projectId: profile.projectId,
                title: MATES_MAIN_MATE_NAME,
              })
              .pipe(
                Effect.catchTag("OrchestrationCommandIdentityCollisionError", () => Effect.void),
                Effect.catch((error) =>
                  Effect.logWarning("mates.main_project_title_backfill_failed", {
                    projectId: profile.projectId,
                    error: String(error),
                  }),
                ),
              );
          }
          const thread = yield* threadShellOption(saved.coordinatorThreadId);
          if (Option.isSome(thread) && thread.value.title === LEGACY_MAIN_MATE_NAME) {
            yield* orchestrationEngine
              .dispatch({
                type: "thread.meta.update",
                commandId: CommandId.makeUnsafe(
                  `mates-rebrand-main-thread:${saved.coordinatorThreadId}`,
                ),
                threadId: saved.coordinatorThreadId,
                title: MATES_MAIN_MATE_NAME,
              })
              .pipe(
                Effect.catchTag("OrchestrationCommandIdentityCollisionError", () => Effect.void),
                Effect.catch((error) =>
                  Effect.logWarning("mates.main_thread_title_backfill_failed", {
                    projectId: profile.projectId,
                    threadId: saved.coordinatorThreadId,
                    error: String(error),
                  }),
                ),
              );
          }
          return saved;
        }),
      );
    });

  const assembleMate = (
    profile: MateProfileRecord,
    sharedActiveDelegations?: readonly MateDelegationRecord[],
  ) =>
    Effect.gen(function* () {
      const loadedConfig = yield* configOption(profile.projectId);
      if (Option.isNone(loadedConfig)) return null;
      const config = yield* backfillLegacyMainName(profile, loadedConfig.value);
      const shell = yield* threadShellOption(config.coordinatorThreadId);
      const items = yield* listItems(profile.projectId);
      const delegations = sharedActiveDelegations ?? (yield* activeDelegationsOrEmpty());
      const instructions = yield* readInstructions(profile.projectId);
      const readMark = yield* repository
        .getReadMark(profile.projectId)
        .pipe(Effect.orElseSucceed(() => null));
      const rules = yield* repository
        .listRules(profile.projectId)
        .pipe(Effect.orElseSucceed(() => []));
      const lastSpokeAt = yield* projectionMessages
        .getLatestSpokenAssistantMessageAt({ threadId: config.coordinatorThreadId })
        .pipe(Effect.orElseSucceed(() => undefined));
      const taskModel = config.workerRouting?.modelSelection;
      const mate: Mate = {
        id: profile.projectId,
        kind: profile.kind,
        name: config.coordinatorName,
        role: profile.role,
        mascot: profile.mascot,
        instructions,
        scope: profile.scope,
        modelSelection: config.coordinatorModelSelection,
        ...(taskModel ? { taskModelSelection: taskModel } : {}),
        autonomy: profile.autonomy,
        pinnedSkills: profile.pinnedSkills,
        pinned: profile.pinned,
        threadId: config.coordinatorThreadId,
        status: statusFor({
          config,
          shell: Option.getOrNull(shell),
          items,
          awaitingStart: delegations.some(
            (delegation) =>
              delegation.toMateId === profile.projectId && delegation.state === "awaiting-start",
          ),
        }),
        revision: config.revision + profile.revision,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt > config.updatedAt ? profile.updatedAt : config.updatedAt,
        ...(readMark ? { readAt: readMark.readAt, markedUnread: readMark.markedUnread } : {}),
        ...(lastSpokeAt !== undefined ? { lastSpokeAt } : {}),
        rules: rules.map((rule) => ({
          kind: rule.kind,
          command: rule.command,
          createdAt: rule.createdAt,
        })),
      };
      return mate;
    });

  const loadMate = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const profile = yield* loadProfile(projectId);
      if (!profile) return null;
      return yield* assembleMate(profile);
    });

  const requireMate = (projectId: ProjectId) =>
    loadMate(projectId).pipe(
      Effect.flatMap((mate) =>
        mate ? Effect.succeed(mate) : Effect.fail(fail("Mate was not found.", "not-found")),
      ),
    );

  const listMates = () =>
    Effect.gen(function* () {
      const profiles = yield* repository
        .listProfiles()
        .pipe(Effect.mapError(toServiceError("Could not list mates.")));
      if (profiles.length === 0) return [] as Mate[];
      const activeDelegations = yield* activeDelegationsOrEmpty();
      const mates = yield* Effect.forEach(
        profiles,
        (profile) => assembleMate(profile, activeDelegations),
        { concurrency: 4 },
      );
      return mates.filter((mate): mate is Mate => mate !== null);
    });

  const publishMate = (projectId: ProjectId) =>
    loadMate(projectId).pipe(
      Effect.flatMap((mate) => {
        if (!mate) return Effect.void;
        lastPublishedStatus.set(mate.id, statusSignature(mate));
        return publish({ type: "mate-upserted", mate });
      }),
      Effect.catch(() => Effect.void),
    );

  const refreshMateStatus = (projectId: ProjectId) =>
    loadMate(projectId).pipe(
      Effect.flatMap((mate) => {
        if (!mate) return Effect.void;
        const signature = statusSignature(mate);
        if (lastPublishedStatus.get(mate.id) === signature) return Effect.void;
        lastPublishedStatus.set(mate.id, signature);
        return publish({ type: "mate-upserted", mate });
      }),
      Effect.catch(() => Effect.void),
    );

  /** Republish after an import: clients outside the chat judge unread from lastSpokeAt and would never mark it */
  const publishMateSpoke = (projectId: ProjectId, at: string) =>
    loadMate(projectId).pipe(
      Effect.flatMap((mate) => {
        if (!mate) return Effect.void;
        const spoke =
          mate.lastSpokeAt && mate.lastSpokeAt >= at ? mate : { ...mate, lastSpokeAt: at };
        lastPublishedStatus.set(spoke.id, statusSignature(spoke));
        return publish({ type: "mate-upserted", mate: spoke });
      }),
      Effect.catch(() => Effect.void),
    );

  const publishDelegation = (record: MateDelegationRecord) =>
    publish({ type: "delegation-upserted", delegation: toDelegation(record) }).pipe(
      Effect.andThen(refreshMateStatus(record.toMateId)),
      Effect.andThen(refreshMateStatus(record.fromMateId)),
    );

  const getSettings = () =>
    repository
      .getSettings()
      .pipe(Effect.mapError(toServiceError("Could not load Mates settings.")));

  const appendActivity = (input: {
    readonly threadId: ThreadId;
    readonly id: string;
    readonly kind: string;
    readonly summary: string;
    readonly payload: unknown;
    readonly tone?: "info" | "approval" | "error";
    readonly turnId?: TurnId | null;
  }) => {
    const createdAt = isoNow();
    return orchestrationEngine
      .dispatch({
        type: "thread.activity.append",
        commandId: CommandId.makeUnsafe(`${input.id}:append`),
        threadId: input.threadId,
        activity: {
          id: EventId.makeUnsafe(input.id),
          tone: input.tone ?? "info",
          kind: input.kind,
          summary: input.summary,
          payload: JSON.parse(JSON.stringify(input.payload)),
          turnId: input.turnId ?? null,
          createdAt,
        },
        createdAt,
      })
      .pipe(
        Effect.asVoid,
        Effect.catchTag("OrchestrationCommandIdentityCollisionError", () => Effect.void),
        Effect.mapError(toServiceError("Could not write to the mate thread.")),
      );
  };

  // One pending turn start per thread; a second replaces the first, so wait for the slot (bounded)
  const readPendingTurnStart = (threadId: ThreadId) =>
    projectionTurns
      .getPendingTurnStartByThreadId({ threadId })
      .pipe(Effect.orElseSucceed(() => Option.none()));
  const awaitPendingTurnStartCleared = (threadId: ThreadId) =>
    Effect.gen(function* () {
      let expiredMessageId: MessageId | undefined;
      for (let attempt = 0; attempt < PENDING_TURN_START_MAX_POLLS; attempt += 1) {
        const pending = yield* readPendingTurnStart(threadId);
        if (Option.isNone(pending)) return undefined;
        expiredMessageId = pending.value.messageId;
        yield* Effect.sleep(PENDING_TURN_START_POLL_MS);
      }
      yield* Effect.logWarning("mates.turn_start.pending_slot_timeout", { threadId });
      return expiredMessageId;
    });

  const dispatchTurn = (input: {
    readonly threadId: ThreadId;
    readonly commandId: string;
    readonly messageId: string;
    readonly text: string;
  }) =>
    Effect.gen(function* () {
      const shell = yield* snapshotQuery
        .getThreadShellById(input.threadId)
        .pipe(Effect.mapError(toServiceError("Could not load the mate thread.")));
      if (Option.isNone(shell))
        return yield* Effect.fail(fail("The mate thread no longer exists.", "not-found"));
      const command: OrchestrationCommand = {
        type: "thread.turn.start",
        commandId: CommandId.makeUnsafe(input.commandId),
        threadId: input.threadId,
        message: {
          messageId: MessageId.makeUnsafe(input.messageId),
          role: "user",
          text: input.text,
          attachments: [],
        },
        dispatchMode: "queue",
        dispatchOrigin: "agent",
        runtimeMode: shell.value.runtimeMode,
        interactionMode: shell.value.interactionMode,
        createdAt: isoNow(),
      };
      yield* orchestrationEngine.dispatch(command).pipe(
        Effect.asVoid,
        Effect.catchTag("OrchestrationCommandIdentityCollisionError", () => Effect.void),
        Effect.mapError(toServiceError("Could not start the mate's turn.")),
      );
    });

  const interruptThread = (threadId: ThreadId, reason: string, turnId?: TurnId) =>
    orchestrationEngine
      .dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.makeUnsafe(
          turnId === undefined
            ? `mates:${reason}:${threadId}:${Date.now()}`
            : `${MATE_DELEGATION_STOP_COMMAND_PREFIX}${threadId}:${turnId}:${Date.now()}`,
        ),
        threadId,
        ...(turnId === undefined ? {} : { turnId }),
        requestedBy: "user",
        createdAt: isoNow(),
      } as OrchestrationCommand)
      .pipe(Effect.asVoid, Effect.mapError(toServiceError("Could not stop the thread.")));

  const postCard = (input: {
    readonly threadId: ThreadId;
    readonly card: MateCard;
    readonly summary: string;
  }) =>
    appendActivity({
      threadId: input.threadId,
      id: input.card.id,
      kind: MATE_CARD_ACTIVITY_KIND,
      summary: input.summary,
      payload: {
        ...input.card,
        title: clip(input.card.title, MATE_CARD_TITLE_MAX_LENGTH),
        ...(input.card.body === undefined
          ? {}
          : { body: clip(input.card.body, MATE_CARD_BODY_MAX_LENGTH) }),
      } satisfies MateCard,
      tone: "approval",
    });

  const shellSnapshot = () =>
    snapshotQuery
      .getShellSnapshot()
      .pipe(Effect.mapError(toServiceError("Could not load projects.")));

  const isOrdinary = (project: {
    readonly title: string;
    readonly workspaceRoot: string;
    readonly kind?: string | undefined;
  }) =>
    isOrdinaryProjectRow({
      projectTitle: project.title,
      projectWorkspaceRoot: project.workspaceRoot,
      projectKind: project.kind as never,
      paths: { homeDir: serverConfig.homeDir, chatWorkspaceRoot: serverConfig.chatWorkspaceRoot },
    });

  const ordinaryProjectIds = () =>
    shellSnapshot().pipe(
      Effect.map((snapshot) => snapshot.projects.filter(isOrdinary).map((project) => project.id)),
    );

  const uniqueMateFolder = (name: string) =>
    Effect.gen(function* () {
      const root = serverConfig.groupsWorkspaceRoot;
      const snapshot = yield* shellSnapshot();
      const taken = new Set(
        snapshot.projects
          .filter((project) => project.kind === "group")
          .map((project) => nodePath.basename(project.workspaceRoot).toLowerCase()),
      );
      const existing = yield* fileSystem
        .readDirectory(root)
        .pipe(Effect.orElseSucceed(() => [] as readonly string[]));
      for (const entry of existing) taken.add(entry.toLowerCase());
      const base = `mate-${slugifyGroupTitle(name)}`;
      for (let suffix = 1; ; suffix += 1) {
        const slug = suffix === 1 ? base : `${base}-${suffix}`;
        if (!taken.has(slug.toLowerCase())) return nodePath.join(root, slug);
      }
    });

  const syncScopeLinks = (projectId: ProjectId, scope: MateScope) =>
    Effect.gen(function* () {
      const wanted = new Set<ProjectId>(
        scope.projects === "all" ? yield* ordinaryProjectIds() : scope.projects,
      );
      const current = new Set(
        yield* projectAgentRepository
          .listLinkedProjectIds(projectId)
          .pipe(Effect.orElseSucceed(() => [] as ProjectId[])),
      );
      for (const linkedProjectId of wanted) {
        if (current.has(linkedProjectId) || linkedProjectId === projectId) continue;
        yield* projectAgent
          .linkProject(
            {
              requestId: `mates-link:${projectId}:${linkedProjectId}`,
              projectId,
              linkedProjectId,
            },
            USER,
          )
          .pipe(
            Effect.catch((error) =>
              Effect.logDebug("Mates could not link a project to a mate", {
                projectId,
                linkedProjectId,
                error: error.message,
              }),
            ),
          );
      }
      for (const linkedProjectId of current) {
        if (wanted.has(linkedProjectId)) continue;
        yield* projectAgent
          .unlinkProject(
            {
              requestId: `mates-unlink:${projectId}:${linkedProjectId}:${Date.now()}`,
              projectId,
              linkedProjectId,
            },
            USER,
          )
          .pipe(Effect.catch(() => Effect.void));
      }
    });

  const availableProviders = () =>
    Effect.gen(function* () {
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      const isEnabled = (provider: ProviderKind) =>
        settings?.providers?.[provider]?.enabled ?? true;
      let statuses = yield* providerHealth.getStatuses;
      if (
        (Object.keys(DEFAULT_MODEL_BY_PROVIDER) as ProviderKind[]).some(
          (provider) =>
            isEnabled(provider) && !statuses.some((entry) => entry.provider === provider),
        )
      ) {
        statuses = yield* providerHealth.refresh;
      }
      return rankMateProviders({ isEnabled, statuses });
    });

  const defaultModel = (kind: "strong" | "economy", near?: ModelSelection) =>
    Effect.gen(function* () {
      const provider =
        (near?.provider as ProviderKind | undefined) ?? (yield* availableProviders())[0] ?? "codex";
      const slugs = (MODEL_OPTIONS_BY_PROVIDER[provider] ?? []).map(
        (model) => model.slug as string,
      );
      const economy = kind === "economy" ? economyModelSlug(provider, slugs) : null;
      const model =
        economy ??
        (near?.provider === provider ? near.model : undefined) ??
        DEFAULT_MODEL_BY_PROVIDER[provider as keyof typeof DEFAULT_MODEL_BY_PROVIDER] ??
        slugs[0];
      return decodeModelSelection({ provider, model });
    });

  const createMate = (spec: {
    readonly requestId: string;
    readonly kind: "main" | "mate";
    readonly name: string;
    readonly role: string;
    readonly mascot: MateMascot;
    readonly instructions: string;
    readonly scope: MateScope;
    readonly modelSelection: ModelSelection;
    readonly taskModelSelection?: ModelSelection | undefined;
    readonly autonomy: "auto" | "ask";
    readonly pinnedSkills: MateProfileRecord["pinnedSkills"];
    readonly pinned: boolean;
  }) =>
    createLock.withPermits(1)(
      Effect.gen(function* () {
        const projectId = ProjectId.makeUnsafe(
          `mate-${stableGatewayDigest({ requestId: spec.requestId }, 24)}`,
        );
        const existingProfile = yield* loadProfile(projectId);
        if (existingProfile) return yield* requireMate(projectId);
        if (spec.kind === "main") {
          const main = yield* repository
            .getMainProfile()
            .pipe(Effect.mapError(toServiceError("Could not load Mates.")));
          if (main) return yield* requireMate(main.projectId);
        }
        const project = yield* snapshotQuery
          .getProjectShellById(projectId)
          .pipe(Effect.mapError(toServiceError("Could not load the mate's project.")));
        if (Option.isNone(project)) {
          const workspaceRoot = yield* uniqueMateFolder(spec.name);
          yield* prepareGroupWorkspaceRoot(workspaceRoot).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, pathService),
            Effect.mapError(toServiceError("Could not create the mate's folder.")),
          );
          yield* orchestrationEngine
            .dispatch({
              type: "project.create",
              commandId: CommandId.makeUnsafe(`mates-create:${projectId}`),
              projectId,
              kind: "group",
              title: spec.name,
              workspaceRoot,
              createWorkspaceRootIfMissing: true,
              defaultModelSelection: null,
              isPinned: false,
              createdAt: isoNow(),
            } as OrchestrationCommand)
            .pipe(
              Effect.catchTag("OrchestrationCommandIdentityCollisionError", () => Effect.void),
              Effect.mapError(toServiceError("Could not create the mate.")),
            );
        }
        yield* projectAgent
          .configure(
            {
              requestId: `mates-configure:${projectId}`,
              projectId,
              coordinatorName: spec.name,
              coordinatorModelSelection: spec.modelSelection,
              workerRouting: {
                ...(spec.taskModelSelection ? { modelSelection: spec.taskModelSelection } : {}),
                runtimeMode: "full-access",
              },
              limits: {
                ...DEFAULT_PROJECT_AGENT_LIMITS,
                maxConcurrentWorkers: MATE_MAX_CONCURRENT_WORKERS,
              },
              captureEnabled: true,
              ...(spec.instructions.trim()
                ? { importedInstructions: `# Instructions\n\n${spec.instructions.trim()}\n` }
                : {}),
              coordinatorColor: spec.mascot.color,
              autoMemoryEnabled: true,
              greeting: renderMateGreeting({ kind: spec.kind, name: spec.name, role: spec.role }),
            },
            USER,
          )
          .pipe(Effect.mapError(toServiceError("Could not set up the mate.", "invalid")));
        const now = isoNow();
        yield* repository
          .upsertProfile({
            projectId,
            kind: spec.kind,
            role: spec.role,
            mascot: spec.mascot,
            scope: spec.scope,
            autonomy: spec.autonomy,
            pinnedSkills: spec.pinnedSkills,
            pinned: spec.pinned,
            revision: 0,
            createdAt: now,
            updatedAt: now,
          })
          .pipe(Effect.mapError(toServiceError("Could not save the mate.")));
        knownHasProfiles = true;
        yield* syncScopeLinks(projectId, spec.scope);
        yield* publishMate(projectId);
        return yield* requireMate(projectId);
      }),
    );

  const ensureMain: MateServiceShape["ensureMain"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const main = yield* repository
        .getMainProfile()
        .pipe(Effect.mapError(toServiceError("Could not load Mates.")));
      if (main) {
        const mate = yield* loadMate(main.projectId);
        if (mate) return mate;
      }
      return yield* createMate({
        requestId: "mates-main",
        kind: "main",
        name: MATES_MAIN_MATE_NAME,
        role: MAIN_ROLE,
        mascot: MAIN_MASCOT,
        instructions: "",
        scope: { projects: "all", paths: [] },
        modelSelection: input.modelSelection ?? (yield* defaultModel("strong")),
        autonomy: "auto",
        pinnedSkills: [],
        pinned: true,
      });
    });

  const create: MateServiceShape["create"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      return yield* createMate({
        requestId: input.requestId,
        kind: "mate",
        name: input.name,
        role: input.role,
        mascot: nonMainMascot(input.mascot),
        instructions: input.instructions ?? "",
        scope: input.scope,
        modelSelection: input.modelSelection,
        taskModelSelection: input.taskModelSelection,
        autonomy: input.autonomy ?? "auto",
        pinnedSkills: input.pinnedSkills ?? [],
        pinned: input.pinned ?? false,
      });
    });

  const alignChatEngine = (mateId: ProjectId) =>
    Effect.gen(function* () {
      const config = yield* configOption(mateId);
      if (Option.isNone(config)) return;
      const { coordinatorThreadId, coordinatorModelSelection } = config.value;
      const shell = yield* threadShellOption(coordinatorThreadId);
      if (Option.isNone(shell)) return;
      if (Equal.equals(shell.value.modelSelection, coordinatorModelSelection)) return;
      yield* orchestrationEngine.dispatch({
        type: "thread.meta.update",
        // A fresh id: a second repair onto the same engine must not replay the first as a no-op.
        commandId: CommandId.makeUnsafe(
          `mates-engine:${coordinatorThreadId}:${crypto.randomUUID()}`,
        ),
        threadId: coordinatorThreadId,
        modelSelection: coordinatorModelSelection,
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("mates.engine.align_failed", { mateId, error: String(error) }),
      ),
    );

  const update: MateServiceShape["update"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const profile = yield* loadProfile(input.id);
      if (!profile) return yield* Effect.fail(fail("Mate was not found.", "not-found"));
      const config = yield* projectAgentRepository
        .getConfig(input.id)
        .pipe(Effect.mapError(toServiceError("Could not load the mate.")));
      if (Option.isNone(config))
        return yield* Effect.fail(fail("Mate was not found.", "not-found"));
      if (
        input.expectedRevision !== undefined &&
        input.expectedRevision !== config.value.revision + profile.revision
      ) {
        return yield* Effect.fail(fail("The mate changed. Reload and retry.", "conflict"));
      }
      if (
        profile.kind === "main" &&
        input.name !== undefined &&
        input.name !== config.value.coordinatorName
      ) {
        return yield* Effect.fail(fail(`${MATES_MAIN_MATE_NAME} cannot be renamed.`, "forbidden"));
      }
      const mascot =
        input.mascot === undefined
          ? profile.mascot
          : profile.kind === "main"
            ? { shape: "qooqi" as const, color: input.mascot.color }
            : nonMainMascot(input.mascot);
      const engineChanged =
        input.name !== undefined ||
        input.modelSelection !== undefined ||
        input.taskModelSelection !== undefined ||
        input.mascot !== undefined;
      if (engineChanged) {
        const routing = config.value.workerRouting ?? {};
        const { modelSelection: _previousTaskModel, ...routingRest } = routing;
        const taskModel =
          input.taskModelSelection === undefined
            ? routing.modelSelection
            : input.taskModelSelection === null
              ? undefined
              : input.taskModelSelection;
        yield* projectAgent
          .configure(
            {
              requestId: `mates-update:${input.id}:${config.value.revision}:${stableGatewayDigest(
                {
                  name: input.name,
                  modelSelection: input.modelSelection,
                  taskModelSelection: input.taskModelSelection,
                  mascot: input.mascot,
                },
                16,
              )}`,
              projectId: input.id,
              expectedRevision: config.value.revision,
              coordinatorName: input.name ?? config.value.coordinatorName,
              coordinatorModelSelection:
                input.modelSelection ?? config.value.coordinatorModelSelection,
              workerRouting: {
                ...routingRest,
                ...(taskModel ? { modelSelection: taskModel } : {}),
                runtimeMode: routing.runtimeMode ?? "full-access",
              },
              limits: config.value.limits,
              captureEnabled: config.value.captureEnabled,
              coordinatorColor: mascot.color,
            },
            USER,
            { rebindOnNextTurn: true },
          )
          .pipe(Effect.mapError(toServiceError("Could not update the mate.", "invalid")));
      }
      if (input.modelSelection !== undefined) yield* alignChatEngine(input.id);
      if (input.instructions !== undefined) {
        const head = yield* projectAgentRepository
          .getDocumentHead(input.id, "instructions.md")
          .pipe(Effect.orElseSucceed(() => Option.none()));
        yield* projectAgent
          .writeDocument(
            {
              requestId: `mates-instructions:${input.id}:${Date.now()}`,
              projectId: input.id,
              logicalPath: "instructions.md",
              ...(Option.isSome(head) ? { expectedRevision: head.value.revision } : {}),
              content: `# Instructions\n\n${input.instructions.trim()}\n`,
              sources: [],
              importExternal: false,
            },
            USER,
          )
          .pipe(Effect.mapError(toServiceError("Could not save the instructions.", "invalid")));
      }
      const scope = profile.kind === "main" ? profile.scope : (input.scope ?? profile.scope);
      yield* repository
        .upsertProfile({
          ...profile,
          role: input.role ?? profile.role,
          mascot,
          scope,
          autonomy: input.autonomy ?? profile.autonomy,
          pinnedSkills: input.pinnedSkills ?? profile.pinnedSkills,
          pinned: input.pinned ?? profile.pinned,
          revision: profile.revision + 1,
          updatedAt: isoNow(),
        })
        .pipe(Effect.mapError(toServiceError("Could not save the mate.")));
      knownHasProfiles = true;
      if (input.scope !== undefined && profile.kind !== "main")
        yield* syncScopeLinks(input.id, scope);
      yield* publishMate(input.id);
      return yield* requireMate(input.id);
    });

  const remove: MateServiceShape["remove"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const profile = yield* loadProfile(input.id);
      if (!profile) return;
      if (profile.kind === "main")
        return yield* Effect.fail(fail(`${MATES_MAIN_MATE_NAME} cannot be removed.`, "forbidden"));
      const removing = yield* loadMate(input.id);
      const name = removing?.name ?? "The mate";
      yield* settleLock.withPermits(1)(
        Effect.gen(function* () {
          const open = (yield* requireActiveDelegations()).filter(
            (record) =>
              record.settledAt === null &&
              (record.fromMateId === input.id || record.toMateId === input.id),
          );
          for (const record of open) {
            yield* endDelegation(
              record,
              record.toMateId === input.id
                ? { state: "failed", resultSummary: `${name} was removed.` }
                : { state: "cancelled" },
            );
          }
        }),
      );
      const project = yield* snapshotQuery
        .getProjectShellById(input.id)
        .pipe(Effect.mapError(toServiceError("Could not load the mate.")));
      if (Option.isSome(project)) {
        yield* projectAgent
          .deleteGroup(
            {
              requestId: `mates-remove:${input.id}`,
              projectId: input.id,
              confirmName: project.value.title,
            },
            USER,
          )
          .pipe(Effect.mapError(toServiceError("Could not remove the mate.")));
      }
      const removedThreadId = removing?.threadId;
      yield* repository
        .deleteProfile(input.id)
        .pipe(Effect.mapError(toServiceError("Could not remove the mate.")));
      knownHasProfiles = null;
      if (removedThreadId) {
        declinedTurns.delete(removedThreadId);
        yield* repository
          .deleteReactionsForThread(removedThreadId)
          .pipe(Effect.catch(() => Effect.void));
      }
      yield* repository.deleteReadMark(input.id).pipe(Effect.catch(() => Effect.void));
      yield* repository.deleteMemoryCaptureCursor(input.id).pipe(Effect.catch(() => Effect.void));
      yield* repository.deleteRulesForMate(input.id).pipe(Effect.catch(() => Effect.void));
      forgetRuleRequestsOf(input.id);
      lastPublishedStatus.delete(input.id);
      yield* publish({ type: "mate-removed", mateId: input.id });
      yield* evaluateDelegations({});
    });

  const updateSettings: MateServiceShape["updateSettings"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const current = yield* getSettings();
      const next: MateSettings = {
        recapMode: input.recapMode ?? current.recapMode,
        controlWithoutAsking: input.controlWithoutAsking ?? current.controlWithoutAsking,
        mergeProofEnabled: input.mergeProofEnabled ?? current.mergeProofEnabled,
        maxParallelTasks: input.maxParallelTasks ?? current.maxParallelTasks,
      };
      yield* repository
        .putSettings(next)
        .pipe(Effect.mapError(toServiceError("Could not save Mates settings.")));
      yield* publish({ type: "settings-updated", settings: next });
      return next;
    });

  const snapshot: MateServiceShape["snapshot"] = () =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const mates = yield* listMates();
      const settings = yield* getSettings();
      const delegations = yield* repository
        .listRecentDelegations(RECENT_DELEGATIONS)
        .pipe(Effect.mapError(toServiceError("Could not load delegations.")));
      const cutoff = Date.now() - RECENT_TASK_MS;
      const tasks: Array<MatesSnapshot["tasks"][number]> = [];
      for (const mate of mates) {
        const items = (yield* listItems(mate.id))
          .filter(
            (item) =>
              !["completed", "failed", "cancelled"].includes(item.state) ||
              Date.parse(item.updatedAt) >= cutoff,
          )
          .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .slice(0, TASKS_PER_MATE);
        for (const item of items) tasks.push({ mateId: mate.id, task: hubWorkItem(item) });
      }
      const mateThreads = new Set<string>(mates.map((mate) => mate.threadId));
      const reactions = groupReactions(
        (yield* repository
          .listReactions()
          .pipe(Effect.mapError(toServiceError("Could not load reactions.")))).filter((record) =>
          mateThreads.has(record.threadId),
        ),
      );
      return {
        mates,
        settings,
        parallelTasksMaximum: MATE_PARALLEL_TASKS_MAX,
        delegations: delegations.map(toDelegation),
        tasks,
        reactions,
      };
    });

  const threadMessages = (threadId: ThreadId) =>
    snapshotQuery.getThreadDetailWithoutActivitiesById(threadId).pipe(
      Effect.map((detail) => (Option.isSome(detail) ? detail.value.messages : [])),
      Effect.orElseSucceed(() => [] as readonly OrchestrationMessage[]),
    );

  const callerFromMessage = (mate: Mate, turnId: string | null, pendingMessageId: string | null) =>
    Effect.gen(function* () {
      const base: MateCaller = {
        mate,
        turnId,
        delegationId: null,
        chain: [mate.id],
        depth: 0,
        humanRooted: false,
        sourceMessages: [],
      };
      if (!pendingMessageId) return base;
      if (pendingMessageId.startsWith(MATE_DELEGATION_MESSAGE_PREFIX)) {
        const delegation = yield* repository
          .getDelegationByMessage(pendingMessageId)
          .pipe(Effect.orElseSucceed(() => null));
        if (delegation) {
          return {
            ...base,
            delegationId: delegation.id,
            chain: delegation.chain,
            depth: delegation.depth,
            humanRooted: delegation.humanRooted,
            sourceMessages: delegation.sourceMessages,
          };
        }
        return base;
      }
      const ownRecapSource = ownRecapSourceMessageId(pendingMessageId);
      if (pendingMessageId.startsWith(OWN_RECAP_MESSAGE_PREFIX)) {
        const source = ownRecapSource
          ? (yield* threadMessages(mate.threadId)).find((entry) => entry.id === ownRecapSource)
          : undefined;
        return source && isHumanMessage(source)
          ? {
              ...base,
              sourceMessages: [
                {
                  threadId: mate.threadId,
                  messageId: source.id,
                  turnId: source.turnId,
                  text: source.text,
                  attachments: [...(source.attachments ?? [])],
                  createdAt: source.createdAt,
                  updatedAt: source.updatedAt,
                },
              ],
            }
          : base;
      }
      if (pendingMessageId.startsWith(MATE_REPORT_MESSAGE_PREFIX)) {
        const reported = yield* repository
          .listDelegationsByReportMessage(pendingMessageId)
          .pipe(Effect.orElseSucceed(() => [] as MateDelegationRecord[]));
        const parent = reported[0];
        return {
          ...base,
          chain: parent ? parent.chain.slice(0, -1) : base.chain,
          depth: parent ? Math.max(0, parent.depth - 1) : 0,
          sourceMessages: mergeSourceMessages(reported),
        };
      }
      const messages = yield* threadMessages(mate.threadId);
      const message = messages.find((entry) => entry.id === pendingMessageId);
      if (message && isHumanMessage(message)) {
        return {
          ...base,
          humanRooted: true,
          sourceMessages: [
            {
              threadId: mate.threadId,
              messageId: message.id,
              turnId: message.turnId,
              text: message.text,
              attachments: [...(message.attachments ?? [])],
              createdAt: message.createdAt,
              updatedAt: message.updatedAt,
            },
          ],
        };
      }
      if (message?.dispatchOrigin === "automation") {
        const candidates = (yield* activeDelegationsOrEmpty()).filter(
          (record) => record.toMateId === mate.id && record.settledAt === null,
        );
        let open: MateDelegationRecord | undefined;
        if (candidates.length === 1) {
          open = candidates[0];
        } else if (candidates.length > 1) {
          const items = yield* listItems(mate.id).pipe(Effect.orElseSucceed(() => []));
          open =
            candidates.find((record) =>
              items.some(
                (item) =>
                  record.taskIds.includes(item.id) &&
                  (message.text.includes(item.id) || message.text.includes(item.title)),
              ),
            ) ??
            candidates.toSorted(
              (left, right) =>
                Date.parse(right.startedAt ?? right.createdAt) -
                Date.parse(left.startedAt ?? left.createdAt),
            )[0];
        }
        if (open) {
          return {
            ...base,
            delegationId: open.id,
            chain: open.chain,
            depth: open.depth,
            sourceMessages: open.sourceMessages,
          };
        }
      }
      return base;
    });

  /** Runs on every turn: do the cheap mate lookup first so only a mate's own chat reaches the Qooqi Pro check. */
  const mateForThread = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if (!isServerMatesEnabled()) return null;
      const config = yield* coordinatorConfigOption(threadId);
      if (Option.isNone(config)) return null;
      const profile = yield* repository
        .getProfile(config.value.projectId)
        .pipe(Effect.orElseSucceed(() => null));
      if (!profile) return null;
      yield* requireEnabled;
      return yield* assembleMate(profile).pipe(Effect.orElseSucceed(() => null));
    });

  const resolveCaller: MateServiceShape["resolveCaller"] = (input) =>
    Effect.gen(function* () {
      const mate = yield* mateForThread(input.threadId);
      if (!mate) return null;
      if (input.turnId === null) return yield* callerFromMessage(mate, null, null);
      const turn = yield* projectionTurns
        .getByTurnId({ threadId: input.threadId, turnId: TurnId.makeUnsafe(input.turnId) })
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(turn)) return yield* callerFromMessage(mate, input.turnId, null);
      const messages = yield* threadMessages(input.threadId);
      const pending = messages.find((message) => message.id === turn.value.pendingMessageId);
      const steered =
        pending && !isHumanMessage(pending)
          ? humanMessageSteeredIntoTurn(messages, turn.value)
          : null;
      return yield* callerFromMessage(
        mate,
        input.turnId,
        steered?.id ?? turn.value.pendingMessageId,
      );
    });

  const workspaceForCaller: MateServiceShape["workspaceForCaller"] = ({ caller, projectId }) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const { id: mateId, threadId } = caller.mate;
      const config = yield* coordinatorConfigOption(threadId);
      const profile = yield* loadProfile(mateId);
      if (
        Option.isNone(config) ||
        config.value.projectId !== mateId ||
        !config.value.enabled ||
        config.value.pausedAt != null ||
        config.value.archivedAt != null ||
        !profile ||
        caller.turnId === null
      ) {
        return yield* Effect.fail(fail("An active mate turn is required.", "forbidden"));
      }
      const scope = profile.scope.projects;
      const linked = yield* projectAgentRepository
        .listLinkedProjectIds(mateId)
        .pipe(Effect.mapError(toServiceError("Could not load linked projects.")));
      if (!linked.includes(projectId) || (scope !== "all" && !scope.includes(projectId))) {
        return yield* Effect.fail(
          fail("The project is outside this mate's linked scope.", "forbidden"),
        );
      }
      const project = yield* requireProjectShell(projectId);
      if (!isOrdinary(project)) {
        return yield* Effect.fail(
          fail("Only ordinary project folders can be inspected.", "forbidden"),
        );
      }
      const workspaceRoot = yield* fileSystem
        .realPath(project.workspaceRoot)
        .pipe(Effect.mapError(() => fail("The project folder is unavailable.", "not-found")));
      const stat = yield* fileSystem
        .stat(workspaceRoot)
        .pipe(Effect.mapError(() => fail("The project folder is unavailable.", "not-found")));
      if (stat.type !== "Directory") {
        return yield* Effect.fail(fail("The project workspace is not a folder.", "invalid"));
      }
      const { isRepo, branch, upstreamRef } = yield* git
        .readBranchContext(workspaceRoot)
        .pipe(Effect.mapError(toServiceError("Could not inspect the project's Git branch.")));
      let dirty = false;
      let hasRemote = false;
      if (isRepo) {
        const status = yield* git
          .execute({
            operation: "MateService.workspaceStatus",
            cwd: workspaceRoot,
            args: [
              "--no-optional-locks",
              "-c",
              "core.fsmonitor=false",
              "status",
              "--porcelain",
              "-z",
              "--",
              ".",
            ],
            env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
            timeoutMs: 5_000,
            maxOutputBytes: 1_024,
            outputMode: "truncate",
          })
          .pipe(
            Effect.mapError(toServiceError("Could not inspect the project's local Git status.")),
          );
        dirty = status.stdout.length > 0 || status.stdoutTruncated === true;
        const remotes = yield* git
          .execute({
            operation: "MateService.workspaceRemotes",
            cwd: workspaceRoot,
            args: ["remote"],
            timeoutMs: 5_000,
            maxOutputBytes: 1_024,
            outputMode: "truncate",
          })
          .pipe(
            Effect.mapError(toServiceError("Could not inspect the project's configured remotes.")),
          );
        hasRemote = remotes.stdout.trim().length > 0 || remotes.stdoutTruncated === true;
      }
      const activeWorkerCount = yield* hubWorkRepository
        .countActiveWorkersForTarget(projectId)
        .pipe(Effect.mapError(toServiceError("Could not check for active project workers.")));
      return {
        projectId,
        workspaceRoot,
        isRepo,
        branch,
        dirty,
        upstream: upstreamRef,
        hasRemote,
        activeWorkerCount,
      };
    });

  const ownedProjectNames = (mates: readonly Mate[], projectIds?: readonly ProjectId[]) =>
    Effect.gen(function* () {
      const ids = projectIds ?? [
        ...new Set(
          mates.flatMap((entry) => (entry.scope.projects === "all" ? [] : entry.scope.projects)),
        ),
      ];
      const owned = projectsOwnedBy({ mates: mates, projectIds: ids });
      const result = new Map<string, readonly string[]>();
      if (owned.size === 0) return result;
      const titles = new Map(
        (yield* snapshotQuery
          .getProjectShellsByIds([...new Set([...owned.values()].flat())] as ProjectId[])
          .pipe(Effect.orElseSucceed(() => []))).map((shell) => [shell.id as string, shell.title]),
      );
      for (const [mateId, ownedIds] of owned) {
        const named = ownedIds.flatMap((id) => {
          const title = titles.get(id);
          return title ? [title] : [];
        });
        if (named.length > 0) result.set(mateId, named);
      }
      return result;
    });

  const ownerNote: MateServiceShape["ownerNote"] = (input) =>
    Effect.gen(function* () {
      if (input.projectIds.length === 0) return null;
      const mate = yield* mateForThread(input.callerThreadId);
      if (!mate || mate.kind !== "main") return null;
      const mates = yield* listMates();
      const owned = yield* ownedProjectNames(mates, input.projectIds);
      if (owned.size === 0) return null;
      const owners = mates
        .filter((entry) => owned.has(entry.id))
        .map((entry) => `${entry.name} owns ${owned.get(entry.id)!.join(", ")}`);
      return `${owners.join("; ")}. Consider that specialist for independent work. Do not duplicate the task you just started.`;
    }).pipe(Effect.orElseSucceed(() => null));

  const formatContextForTurn: MateServiceShape["formatContextForTurn"] = (input) =>
    Effect.gen(function* () {
      const mate = yield* mateForThread(input.threadId).pipe(Effect.orElseSucceed(() => null));
      if (!mate) return "";
      const caller = yield* callerFromMessage(mate, null, input.messageId);
      const mates = yield* listMates();
      const settings = yield* getSettings();
      const linked = yield* projectAgentRepository
        .listLinkedProjectIds(mate.id)
        .pipe(Effect.orElseSucceed(() => [] as ProjectId[]));
      const scoped =
        mate.scope.projects === "all" ? (linked.length === 1 ? linked : []) : mate.scope.projects;
      const projects = scoped.length
        ? (yield* snapshotQuery
            .getProjectShellsByIds(scoped)
            .pipe(Effect.orElseSucceed(() => []))).filter(isOrdinary)
        : [];
      const workspace =
        scoped.length === 1 && projects.length === 1 && linked.includes(projects[0]!.id)
          ? projects[0]
          : undefined;
      const scopeProjectNames = projects.map((project) => project.title);
      const names = new Map(mates.map((entry) => [entry.id, entry.name]));
      const owns = mate.kind === "main" ? yield* ownedProjectNames(mates) : new Map();
      const roster = yield* Effect.forEach(mates, (entry) =>
        Effect.gen(function* () {
          const scopeLabel =
            entry.scope.projects === "all"
              ? describeMateScope(entry.scope, [])
              : describeMateScope(
                  entry.scope,
                  (yield* snapshotQuery
                    .getProjectShellsByIds(entry.scope.projects)
                    .pipe(Effect.orElseSucceed(() => []))).map((project) => project.title),
                );
          return {
            id: entry.id,
            kind: entry.kind,
            name: entry.name,
            role: entry.role,
            scopeLabel,
            busy: entry.status === "working",
            ...(owns.has(entry.id) ? { owns: owns.get(entry.id) } : {}),
            memoryIndex:
              mate.kind === "main" && entry.id !== mate.id ? yield* readMemoryIndex(entry.id) : "",
          };
        }),
      );
      const main = mates.find((entry) => entry.kind === "main");
      return renderMateContextSection({
        mate: {
          id: mate.id,
          kind: mate.kind,
          name: mate.name,
          role: mate.role,
          scope: mate.scope,
          scopeProjectNames,
          ...(workspace
            ? { workspace: { projectId: workspace.id, workspaceRoot: workspace.workspaceRoot } }
            : {}),
          pinnedSkills: mate.pinnedSkills,
        },
        roster,
        delegation: {
          chainNames: caller.chain.slice(0, -1).map((id) => names.get(id) ?? "a removed mate"),
          depth: caller.depth,
          humanRooted: caller.humanRooted,
        },
        controlWithoutAsking: settings.controlWithoutAsking,
        finishedWork: input.messageId?.startsWith(OWN_RECAP_MESSAGE_PREFIX)
          ? []
          : (yield* ownTaskRecaps(mate, Date.now(), {
              checksTimeoutMs: TURN_CONTEXT_CHECKS_TIMEOUT_MS,
            }).pipe(Effect.orElseSucceed(() => [] as const))).map((entry) => entry.note),
        projectNotes: yield* mateMemory.projectNotesFor(mate, mates, Date.now()),
        globalMemoryIndex: main && main.id !== mate.id ? yield* readMemoryIndex(main.id) : "",
      });
    }).pipe(Effect.orElseSucceed(() => ""));

  const roster: MateServiceShape["roster"] = () => requireEnabled.pipe(Effect.andThen(listMates()));

  /** In memory on purpose: after a restart nothing is mid-dispatch. */
  const delivering = new Set<string>();

  const isAbandonedDelivery = (
    record: MateDelegationRecord,
    requesterShell: OrchestrationThreadShell | null,
  ) => {
    if (record.settledAt !== null || record.state !== "sent" || record.startedAt !== null)
      return false;
    if (delivering.has(record.id)) return false;
    const activeTurnId = requesterShell?.session?.activeTurnId ?? null;
    return record.fromTurnId !== null ? activeTurnId !== record.fromTurnId : activeTurnId === null;
  };

  const dispatchDelegation = (record: MateDelegationRecord) =>
    Effect.suspend(() => {
      delivering.add(record.id);
      return Effect.gen(function* () {
        yield* awaitPendingTurnStartCleared(record.toThreadId);
        return yield* settleLock.withPermits(1)(
          Effect.gen(function* () {
            const latest = yield* repository
              .getDelegation(record.id)
              .pipe(Effect.mapError(toServiceError("Could not load the delegation.")));
            if (!latest) return yield* Effect.fail(fail("Delegation was not found.", "not-found"));
            return isUndelivered(latest) ? yield* dispatchDelegationNow(latest) : latest;
          }),
        );
      }).pipe(Effect.ensuring(Effect.sync(() => delivering.delete(record.id))));
    });

  const dispatchDelegationNow = (record: MateDelegationRecord) =>
    Effect.gen(function* () {
      const from = yield* loadMate(record.fromMateId);
      yield* dispatchTurn({
        threadId: record.toThreadId,
        commandId: `${record.messageId}:start`,
        messageId: record.messageId,
        text: renderDelegationMessage({
          delegationId: record.id,
          fromName: from?.name ?? "another mate",
          brief: record.brief,
          sourceMessages: record.sourceMessages,
        }),
      });
      const next: MateDelegationRecord = {
        ...record,
        state: "sent",
        startedAt: isoNow(),
        updatedAt: isoNow(),
      };
      yield* repository
        .saveDelegation(next)
        .pipe(Effect.mapError(toServiceError("Could not save the delegation.")));
      yield* publishDelegation(next);
      return next;
    });

  const resolveDelegationTarget = (input: Parameters<MateServiceShape["delegate"]>[0]) =>
    Effect.gen(function* () {
      if (input.targetMateId !== null) {
        return yield* requireMate(input.targetMateId);
      }
      if (!input.projectId) {
        return yield* Effect.fail(
          fail(
            "Pass mateId, or projectId so Qooqi picks the mate that owns that project.",
            "invalid",
          ),
        );
      }
      const mates = yield* listMates();
      const owner = resolveMateOwner({
        mates: mates,
        projectId: input.projectId,
        paths: input.paths ?? [],
      });
      const owning = owner.ownerId ? mates.find((mate) => mate.id === owner.ownerId) : undefined;
      if (owning) return owning;
      const main = mates.find((mate) => mate.kind === "main");
      if (main && main.id !== input.caller.mate.id) return main;
      const tied = mates.filter((mate) => owner.tied.includes(mate.id)).map((mate) => mate.name);
      return yield* Effect.fail(
        fail(
          tied.length > 1
            ? `${tied.join(" and ")} fit this work equally; pass mateId to choose one.`
            : "No mate owns this work. Do it yourself, or pass mateId.",
          "invalid",
        ),
      );
    });

  const noteHandoff = (record: MateDelegationRecord, from: Mate, target: Mate) =>
    Effect.gen(function* () {
      const notice: MateDelegationNotice = {
        delegationId: record.id,
        fromMateId: from.id,
        toMateId: target.id,
        brief: record.brief,
        createdAt: record.createdAt,
      };
      yield* appendActivity({
        threadId: from.threadId,
        id: `mates:delegation:${record.id}:from`,
        kind: MATE_DELEGATION_ACTIVITY_KIND,
        summary: `${target.name} is on it`,
        payload: notice,
      });
      yield* appendActivity({
        threadId: target.threadId,
        id: `mates:delegation:${record.id}:to`,
        kind: MATE_DELEGATION_ACTIVITY_KIND,
        summary: `Message from ${from.name}`,
        payload: notice,
      });
    });

  const delegate: MateServiceShape["delegate"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const { caller } = input;
      const target = yield* resolveDelegationTarget(input);
      if (target.id === caller.mate.id) {
        return yield* Effect.fail(
          fail("A mate cannot delegate to itself. Do the work here.", "invalid"),
        );
      }
      if (target.status === "paused") {
        return yield* Effect.fail(fail(`${target.name} is paused.`, "invalid"));
      }
      if (caller.chain.includes(target.id)) {
        return yield* Effect.fail(
          fail(
            `${target.name} is already in this delegation chain; finish the work here instead.`,
            "invalid",
          ),
        );
      }
      const depth = caller.depth + 1;
      if (depth > MATE_DELEGATION_MAX_DEPTH) {
        return yield* Effect.fail(
          fail(
            `Delegation chains stop at ${MATE_DELEGATION_MAX_DEPTH} mates; do this part yourself.`,
            "limit",
          ),
        );
      }
      if (caller.sourceMessages.length === 0) {
        return yield* Effect.fail(
          fail(
            "No user request stands behind this turn; ask the user before delegating.",
            "forbidden",
          ),
        );
      }
      const requestedProjectId = input.projectId ?? null;
      const baseRef = input.baseRef?.trim() || null;
      const id = `d${stableGatewayDigest(
        {
          from: caller.mate.threadId,
          turn: caller.turnId,
          requestId: input.requestId,
          to: target.id,
        },
        24,
      )}`;
      const deliver = (record: MateDelegationRecord) =>
        Effect.gen(function* () {
          yield* noteHandoff(record, caller.mate, target);
          if (record.state === "awaiting-start") {
            yield* postCard({
              threadId: target.threadId,
              summary: `${caller.mate.name} asks ${target.name} to start`,
              card: {
                id: `mates:card:start:${record.id}`,
                kind: "delegation-start",
                mateId: target.id,
                title: `${caller.mate.name} asks ${target.name}: ${record.brief.slice(0, 300)}`,
                options: [
                  { id: "start", label: "Start", tone: "primary" },
                  { id: "not-now", label: "Not now", tone: "dismiss" },
                ],
                delegationId: record.id,
                createdAt: record.createdAt,
              },
            });
            yield* publishDelegation(record);
            return record;
          }
          return yield* dispatchDelegation(record);
        });
      const existing = yield* repository
        .getDelegation(id)
        .pipe(Effect.mapError(toServiceError("Could not load the delegation.")));
      if (existing) {
        return toDelegation(isUndelivered(existing) ? yield* deliver(existing) : existing);
      }
      const siblings = yield* repository
        .listDelegationsByRequesterTurn({
          fromThreadId: caller.mate.threadId,
          fromTurnId: caller.turnId,
        })
        .pipe(Effect.mapError(toServiceError("Could not load delegations.")));
      if (caller.turnId !== null && siblings.length >= MATE_DELEGATIONS_PER_TURN) {
        return yield* Effect.fail(
          fail(`At most ${MATE_DELEGATIONS_PER_TURN} delegations per turn.`, "limit"),
        );
      }
      const selfStartRefused = yield* selfStartRefusal({
        callerThreadId: caller.mate.threadId,
        callerTurnId: caller.turnId,
        sourceMessageIds: caller.sourceMessages.map((source) => source.messageId),
      });
      if (selfStartRefused) return yield* Effect.fail(fail(selfStartRefused, "limit"));
      const now = isoNow();
      const parentRoot = caller.delegationId
        ? (yield* repository
            .getDelegation(caller.delegationId)
            .pipe(Effect.orElseSucceed(() => null)))?.rootId
        : undefined;
      const record: MateDelegationRecord = {
        id,
        requestId: `${caller.mate.threadId}:${caller.turnId ?? "none"}`,
        rootId: parentRoot ?? id,
        depth,
        chain: [...caller.chain, target.id],
        fromMateId: caller.mate.id,
        fromThreadId: caller.mate.threadId,
        fromTurnId: caller.turnId,
        toMateId: target.id,
        toThreadId: target.threadId,
        messageId: `${MATE_DELEGATION_MESSAGE_PREFIX}${id}`,
        brief: briefWithPlacement(
          input.brief.trim(),
          {
            projectName:
              requestedProjectId === null
                ? null
                : ((yield* snapshotQuery
                    .getProjectShellsByIds([requestedProjectId])
                    .pipe(Effect.orElseSucceed(() => [])))[0]?.title ?? null),
            baseRef,
          },
          MATE_BRIEF_MAX_LENGTH,
        ),
        sourceMessages: caller.sourceMessages,
        humanRooted: caller.humanRooted,
        state: target.autonomy === "ask" ? "awaiting-start" : "sent",
        resultSummary: null,
        taskIds: [],
        reportedAt: null,
        reportMessageId: null,
        createdAt: now,
        startedAt: null,
        settledAt: null,
        updatedAt: now,
      };
      const inserted = yield* repository
        .insertDelegation(record)
        .pipe(Effect.mapError(toServiceError("Could not save the delegation.")));
      if (!inserted.inserted && !isUndelivered(inserted.record)) {
        return toDelegation(inserted.record);
      }
      return toDelegation(yield* deliver(inserted.record));
    });

  const listDelegationsFor: MateServiceShape["listDelegationsFor"] = (caller) =>
    requireEnabled.pipe(
      Effect.andThen(repository.listRecentDelegations(RECENT_DELEGATIONS)),
      Effect.map((records) =>
        records
          .filter(
            (record) => record.fromMateId === caller.mate.id || record.toMateId === caller.mate.id,
          )
          .map(toDelegation),
      ),
      Effect.mapError(toServiceError("Could not load delegations.")),
    );

  const resolveCardSilently = (
    threadId: ThreadId,
    cardId: string,
    optionId: string,
    label: string,
    outcome?: MateCardOutcome,
  ) => {
    const resolution: MateCardResolution = {
      cardId,
      optionId,
      label,
      ...(outcome ? { outcome } : {}),
      resolvedAt: isoNow(),
    };
    return appendActivity({
      threadId,
      id: `${cardId}:resolved`,
      kind: MATE_CARD_RESOLVED_ACTIVITY_KIND,
      summary: label,
      payload: resolution,
    }).pipe(Effect.catch(() => Effect.void));
  };

  const findCard = (threadId: ThreadId, cardId: string) =>
    Effect.gen(function* () {
      const detail = yield* snapshotQuery
        .getThreadDetailById(threadId)
        .pipe(Effect.mapError(toServiceError("Could not load the thread.")));
      if (Option.isNone(detail))
        return yield* Effect.fail(fail("Thread was not found.", "not-found"));
      const activities = detail.value.activities;
      const resolved = activities.some(
        (activity) =>
          activity.kind === MATE_CARD_RESOLVED_ACTIVITY_KIND &&
          (activity.payload as { cardId?: unknown } | null)?.cardId === cardId,
      );
      const activity = activities.find(
        (entry) =>
          entry.kind === MATE_CARD_ACTIVITY_KIND &&
          (entry.payload as { id?: unknown } | null)?.id === cardId,
      );
      const card = activity ? decodeCard(activity.payload) : Option.none();
      if (Option.isNone(card)) return yield* Effect.fail(fail("Card was not found.", "not-found"));
      return { card: card.value, resolved };
    });

  const nextCardId = (
    threadId: ThreadId,
    baseId: string,
    freshAfter: "answered" | "dismissed" = "answered",
    requestedAt?: string,
  ) =>
    snapshotQuery.getThreadDetailById(threadId).pipe(
      Effect.map((detail) => {
        if (Option.isNone(detail)) return baseId;
        const answers = new Map<string, Partial<MateCardResolution>>();
        for (const activity of detail.value.activities) {
          if (activity.kind !== MATE_CARD_RESOLVED_ACTIVITY_KIND) continue;
          const payload = activity.payload as Partial<MateCardResolution> | null;
          if (typeof payload?.cardId === "string") answers.set(payload.cardId, payload);
        }
        for (let attempt = 1; ; attempt += 1) {
          const candidate = attempt === 1 ? baseId : `${baseId}:${attempt}`;
          const answer = answers.get(candidate);
          if (!answer) return candidate;
          if (requestedAt && !(Date.parse(requestedAt) > Date.parse(answer.resolvedAt ?? ""))) {
            return candidate;
          }
          const dismissed = DISMISS_OPTION_IDS.has(String(answer.optionId));
          if (freshAfter === "dismissed" && !dismissed) return candidate;
        }
      }),
      Effect.orElseSucceed(() => baseId),
    );

  const {
    workerShell,
    taskOutcome,
    shipNotes,
    observedFor,
    selfStartRefusal,
    settleOwnRecap,
    evaluateOwnRecapGroups,
    ownTaskRecaps,
    declinedTurns,
    reportUnansweredDenial,
    writeOwnTaskFallback,
  } = yield* createMateOwnRecaps({
    threadShellOrNull,
    configOption,
    listItems,
    publishMateSpoke,
    getSettings,
    threadMessages,
    mateForThread,
  });

  const { mergeProof, mergeWithProof, merge, updateBranch, applyLocal } = makeMateMergeAndApply({
    git,
    pullRequests,
    hubWorkRepository,
    repository,
    requireEnabled,
    getSettings,
    requireTaskShell,
    requireProjectShell,
    repositoryFromPrUrl,
    isoNow,
    fail,
    toServiceError,
  });

  const {
    shipGitReadiness,
    shipTask,
    taskShipCandidate,
    requestTaskPr,
    postMergeCard,
    hasActiveProfiles,
    shipFinishedTasks,
    mergeFromCard,
    captureMemory,
    evaluateOwnTasks,
  } = yield* createMateShipping({
    listProfilesCached,
    hasMatesAccess,
    requireEnabled,
    configOption,
    requireTaskShell,
    requireProjectShell,
    listItems,
    mateMemory,
    assembleMate,
    requireMate,
    getSettings,
    dispatchTurn,
    postCard,
    workerShell,
    taskOutcome,
    shipNotes,
    ownTaskRecaps,
    declinedTurns,
    reportUnansweredDenial,
    writeOwnTaskFallback,
    findCard,
    nextCardId,
    mergeWithProof,
  });

  const { evaluateDelegations, endDelegation, cancelDelegation } =
    yield* createMateDelegationLifecycle({
      settleLock,
      hubWork,
      hasMatesAccess,
      requireAvailable,
      threadShellOption,
      threadShellOrNull,
      activeDelegationsOrEmpty,
      onwardDelegationsOf,
      workItemOrNull,
      listItems,
      loadMate,
      publishDelegation,
      getSettings,
      appendActivity,
      readPendingTurnStart,
      awaitPendingTurnStartCleared,
      dispatchTurn,
      interruptThread,
      threadMessages,
      isAbandonedDelivery,
      workerShell,
      taskOutcome,
      observedFor,
      resolveCardSilently,
    });

  const draftToMate = (draft: MateDraft, index: number, requestId: string) =>
    Effect.gen(function* () {
      const main = yield* repository.getMainProfile().pipe(Effect.orElseSucceed(() => null));
      const mainMate = main
        ? yield* loadMate(main.projectId).pipe(Effect.orElseSucceed(() => null))
        : null;
      const template = MATE_TEMPLATES.find(
        (entry) => entry.name.toLowerCase() === draft.name.toLowerCase(),
      );
      return yield* createMate({
        requestId: `${requestId}:${index}`,
        kind: "mate",
        name: draft.name,
        role: draft.role || template?.role || "",
        mascot: draft.mascot ?? template?.mascot ?? { shape: "circle", color: "#1a80fa" },
        instructions: draft.instructions ?? template?.instructions ?? "",
        scope: draft.scope,
        modelSelection: yield* defaultModel("economy", mainMate?.modelSelection),
        autonomy: "auto",
        pinnedSkills: [],
        pinned: false,
      });
    });

  const mergingCards = new Set<string>();

  const shipFromCard = (mateId: ProjectId, task: MateCardTask) =>
    Effect.gen(function* () {
      const mate = yield* requireMate(mateId);
      const item = yield* workItemOrNull(task.id);
      if (!item || item.workerThreadId !== task.threadId) {
        return yield* Effect.fail(fail("The task was not found.", "not-found"));
      }
      const shell = yield* requireTaskShell(task.threadId);
      if (shell.branch !== task.branch) {
        return yield* Effect.fail(
          fail(`The task is no longer on ${task.branch}. Look at it first.`, "conflict"),
        );
      }
      const existing = shell.lastKnownPr ?? null;
      if (existing) {
        return yield* Effect.fail(
          fail(`The task already has pull request #${existing.number}.`, "conflict"),
        );
      }
      const candidate = taskShipCandidate(item, shell, "requested");
      if (!candidate.ship) {
        return yield* Effect.fail(fail(`Qooqi did not push it: ${candidate.reason}.`, "conflict"));
      }
      shipNotes.delete(shell.id);
      const readiness = yield* shipGitReadiness(mate, shell);
      if (!readiness.ready) {
        return yield* Effect.fail(fail(`Qooqi did not push it: ${readiness.reason}.`, "conflict"));
      }
      const pr = yield* shipTask(mate, item, shell);
      if (!pr) {
        const why = shipNotes.get(shell.id);
        return yield* Effect.fail(
          fail(why ? `Qooqi did not push it: ${why}.` : "Qooqi did not push it.", "conflict"),
        );
      }
      yield* postMergeCard(mate, shell.id, shell.projectId, pr);
    });

  const cardAction: MateServiceShape["cardAction"] = (input) =>
    Effect.gen(function* () {
      const dismissing = DISMISS_OPTION_IDS.has(input.optionId);
      yield* dismissing ? requireAvailable : requireEnabled;
      const { card, resolved } = yield* findCard(input.threadId, input.cardId);
      if (resolved) return yield* Effect.fail(fail("This card was already answered.", "conflict"));
      const option = card.options.find((entry) => entry.id === input.optionId);
      if (!option) return yield* Effect.fail(fail("Unknown answer.", "invalid"));
      if (dismissing && option.tone !== "dismiss") yield* requireEnabled;
      if (mergingCards.has(card.id)) {
        return yield* Effect.fail(fail("This card is being answered.", "conflict"));
      }
      const createdMateIds: ProjectId[] = [];
      let outcome: MateCardOutcome | undefined;
      switch (card.kind) {
        case "mate-suggestions":
        case "mate-proposal": {
          const drafts = card.drafts ?? [];
          const indexes =
            option.id === "create:all"
              ? drafts.map((_, index) => index)
              : option.id.startsWith("create:")
                ? [Number(option.id.slice("create:".length))]
                : [];
          for (const index of indexes) {
            const draft = drafts[index];
            if (!draft) continue;
            const mate = yield* draftToMate(draft, index, `mates-card:${card.id}`);
            createdMateIds.push(mate.id);
          }
          break;
        }
        case "delegation-start": {
          const record = card.delegationId
            ? yield* repository
                .getDelegation(card.delegationId)
                .pipe(Effect.orElseSucceed(() => null))
            : null;
          if (record && record.state === "awaiting-start") {
            if (option.id === "start") yield* dispatchDelegation(record);
            else yield* cancelDelegation({ delegationId: record.id });
          }
          break;
        }
        case "git-init": {
          if (option.id === "init" && card.projectPath) {
            yield* git
              .initRepo({ cwd: card.projectPath })
              .pipe(Effect.mapError(toServiceError("Could not create the repository.")));
            yield* git
              .execute({
                operation: "mates.initialCommit",
                cwd: card.projectPath,
                args: [
                  "-c",
                  "commit.gpgsign=false",
                  "commit",
                  "--allow-empty",
                  "-m",
                  "Initial commit",
                ],
              })
              .pipe(Effect.mapError(toServiceError("Could not make the first commit.")));
            yield* registerProject(card.projectPath);
          }
          break;
        }
        case "ship-pr": {
          if (!card.task) break;
          if (option.id !== SHIP_CARD_OPTION_ID) {
            shipNotes.set(card.task.threadId, "the user chose not to push it yet");
            break;
          }
          mergingCards.add(card.id);
          yield* shipFromCard(card.mateId, card.task).pipe(
            Effect.onError(() => Effect.sync(() => mergingCards.delete(card.id))),
          );
          break;
        }
        case "merge-pr": {
          if (option.id !== MERGE_CARD_OPTION_ID || !card.pullRequest) break;
          mergingCards.add(card.id);
          outcome = yield* mergeFromCard(card.pullRequest).pipe(
            Effect.onError(() => Effect.sync(() => mergingCards.delete(card.id))),
          );
          break;
        }
      }
      yield* resolveCardSilently(input.threadId, card.id, option.id, option.label, outcome);
      mergingCards.delete(card.id);
      return {
        cardId: card.id,
        optionId: option.id,
        createdMateIds,
        ...(outcome ? { outcome } : {}),
      };
    });

  const scanProject = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const project = yield* requireProjectShell(projectId);
      const root = project.workspaceRoot;
      const directories = (dir: string) =>
        fileSystem.readDirectory(dir).pipe(
          Effect.flatMap((names) =>
            Effect.filter(names, (name) =>
              fileSystem.stat(nodePath.join(dir, name)).pipe(
                Effect.map((info) => info.type === "Directory"),
                Effect.orElseSucceed(() => false),
              ),
            ),
          ),
          Effect.orElseSucceed(() => [] as string[]),
        );
      const topFolders = yield* directories(root);
      const appsFolders = topFolders.includes("apps")
        ? yield* directories(nodePath.join(root, "apps"))
        : [];
      const hasGitHubWorkflows = yield* fileSystem
        .exists(nodePath.join(root, ".github", "workflows"))
        .pipe(Effect.orElseSucceed(() => false));
      const takenNames = (yield* listMates()).map((mate) => mate.name);
      return {
        project,
        scan: suggestMateDrafts({
          projectId,
          projectName: project.title,
          topFolders,
          appsFolders,
          hasGitHubWorkflows,
          takenNames,
        }),
      };
    });

  const suggest: MateServiceShape["suggest"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const { scan } = yield* scanProject(input.projectId);
      return { drafts: scan.drafts };
    });

  const postSuggestionCard = (threadId: ThreadId, mateId: ProjectId, projectId: ProjectId) =>
    Effect.gen(function* () {
      const { scan } = yield* scanProject(projectId);
      const cardId = yield* nextCardId(threadId, `mates:card:suggest:${projectId}`);
      yield* postCard({
        threadId,
        summary: scan.message,
        card: {
          id: cardId,
          kind: "mate-suggestions",
          mateId,
          title: scan.message,
          options: [
            ...scan.drafts.map((draft, index) => ({
              id: `create:${index}`,
              label: `Create ${draft.name}`,
              tone: index === 0 ? ("primary" as const) : ("normal" as const),
            })),
            ...(scan.drafts.length > 1
              ? [{ id: "create:all", label: "Create all", tone: "normal" as const }]
              : []),
            { id: "dismiss", label: "Not now", tone: "dismiss" as const },
          ],
          drafts: [...scan.drafts],
          createdAt: isoNow(),
        },
      });
      return { cardId, drafts: scan.drafts };
    });

  const suggestForCaller: MateServiceShape["suggestForCaller"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      return yield* postSuggestionCard(
        input.caller.mate.threadId,
        input.caller.mate.id,
        input.projectId,
      );
    });

  const propose: MateServiceShape["propose"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const draftName = input.draft.name.trim().toLowerCase();
      const existing = (yield* listMates()).find(
        (mate) => mate.name.trim().toLowerCase() === draftName,
      );
      const cardId = yield* nextCardId(
        input.caller.mate.threadId,
        `mates:card:propose:${stableGatewayDigest({ mate: input.caller.mate.id, draft: input.draft }, 20)}`,
        existing ? "dismissed" : "answered",
      );
      yield* postCard({
        threadId: input.caller.mate.threadId,
        summary: `Save "${input.draft.name}" as a mate?`,
        card: {
          id: cardId,
          kind: "mate-proposal",
          mateId: input.caller.mate.id,
          title: `Save "${input.draft.name}" as a mate?`,
          ...(input.reason ? { body: input.reason.slice(0, MATE_CARD_BODY_MAX_LENGTH) } : {}),
          options: [
            { id: "create:0", label: "Create mate", tone: "primary" },
            { id: "dismiss", label: "Not now", tone: "dismiss" },
          ],
          drafts: [input.draft],
          createdAt: isoNow(),
        },
      });
      return existing
        ? { cardId, existingMate: { id: existing.id, name: existing.name } }
        : { cardId };
    });

  const registerProject = (workspaceRoot: string) =>
    Effect.gen(function* () {
      const existing = yield* snapshotQuery
        .getActiveProjectByWorkspaceRoot(workspaceRoot)
        .pipe(Effect.mapError(toServiceError("Could not look up projects.")));
      if (Option.isSome(existing))
        return { status: "exists" as const, projectId: existing.value.id };
      const projectId = ProjectId.makeUnsafe(crypto.randomUUID());
      yield* orchestrationEngine
        .dispatch({
          type: "project.create",
          commandId: CommandId.makeUnsafe(`mates-add-project:${projectId}`),
          projectId,
          kind: "project",
          title: nodePath.basename(workspaceRoot) || workspaceRoot,
          workspaceRoot,
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
          isPinned: false,
          createdAt: isoNow(),
        } as OrchestrationCommand)
        .pipe(Effect.mapError(toServiceError("Could not add the project.")));
      return { status: "added" as const, projectId };
    });

  const addProject: MateServiceShape["addProject"] = (input) =>
    Effect.gen(function* () {
      yield* requireEnabled;
      const raw = input.path.trim();
      const expanded = raw.startsWith("~")
        ? nodePath.join(serverConfig.homeDir, raw.slice(1))
        : raw;
      if (!nodePath.isAbsolute(expanded)) {
        return yield* Effect.fail(
          fail("Pass an absolute folder path (or one starting with ~).", "invalid"),
        );
      }
      const workspaceRoot = nodePath.resolve(expanded);
      const info = yield* fileSystem
        .stat(workspaceRoot)
        .pipe(
          Effect.mapError(() => fail(`Folder "${workspaceRoot}" does not exist.`, "not-found")),
        );
      if (info.type !== "Directory")
        return yield* Effect.fail(fail(`"${workspaceRoot}" is not a folder.`, "invalid"));
      const existing = yield* snapshotQuery
        .getActiveProjectByWorkspaceRoot(workspaceRoot)
        .pipe(Effect.mapError(toServiceError("Could not look up projects.")));
      if (Option.isSome(existing))
        return { status: "exists" as const, projectId: existing.value.id };
      const context = yield* git
        .readBranchContext(workspaceRoot)
        .pipe(Effect.orElseSucceed(() => null));
      if (!context?.isRepo) {
        const cardId = yield* nextCardId(
          input.caller.mate.threadId,
          `mates:card:git-init:${stableGatewayDigest({ workspaceRoot }, 20)}`,
        );
        yield* postCard({
          threadId: input.caller.mate.threadId,
          summary: "Make it a Git repository?",
          card: {
            id: cardId,
            kind: "git-init",
            mateId: input.caller.mate.id,
            title: `${nodePath.basename(workspaceRoot)} is not a Git repository. Make it one and add it?`,
            body: "Tasks run in worktrees, which need Git. The first commit is empty: no file is added.",
            options: [
              { id: "init", label: "Make it a repository", tone: "primary" },
              { id: "dismiss", label: "Not now", tone: "dismiss" },
            ],
            projectPath: workspaceRoot,
            createdAt: isoNow(),
          },
        });
        return { status: "needs-git" as const, cardId };
      }
      return yield* registerProject(workspaceRoot);
    });

  const onProjectCreated: MateServiceShape["onProjectCreated"] = (projectId) =>
    Effect.gen(function* () {
      if (!isServerMatesEnabled()) return;
      const project = yield* snapshotQuery.getProjectShellById(projectId);
      if (Option.isNone(project) || !isOrdinary(project.value)) return;
      const profiles = yield* repository.listProfiles();
      if (profiles.length === 0 || !(yield* hasMatesAccess)) return;
      for (const profile of profiles) {
        if (profile.scope.projects === "all")
          yield* syncScopeLinks(profile.projectId, profile.scope);
      }
      const main = profiles.find((profile) => profile.kind === "main");
      if (!main) return;
      const config = yield* projectAgentRepository.getConfig(main.projectId);
      if (Option.isNone(config)) return;
      yield* postSuggestionCard(config.value.coordinatorThreadId, main.projectId, projectId);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Mates could not process a new project", { cause: Cause.pretty(cause) }),
      ),
    );

  const fullControlFor: MateServiceShape["fullControlFor"] = (input) =>
    Effect.gen(function* () {
      if (!isServerMatesEnabled()) return null;
      const settings = yield* getSettings();
      if (!settings.controlWithoutAsking) return null;
      const shell = yield* threadShellOption(input.callerThreadId);
      if (Option.isNone(shell)) return null;
      const targetShell = yield* threadShellOption(input.targetThreadId);
      if (
        Option.isSome(targetShell) &&
        shell.value.runtimeMode === "approval-required" &&
        targetShell.value.runtimeMode === "full-access"
      ) {
        return null;
      }
      const turnId = shell.value.session?.activeTurnId ?? shell.value.latestTurn?.turnId ?? null;
      const caller = yield* resolveCaller({ threadId: input.callerThreadId, turnId }).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!caller || !caller.humanRooted) return null;
      return { mateId: caller.mate.id, mateName: caller.mate.name };
    });

  const noteControl: MateServiceShape["noteControl"] = (input) =>
    Effect.gen(function* () {
      if (!isServerMatesEnabled() || input.callerThreadId === input.targetThreadId) return;
      const config = yield* projectAgentRepository.getConfigByCoordinatorThread(
        input.callerThreadId,
      );
      if (Option.isNone(config)) return;
      const profile = yield* repository.getProfile(config.value.projectId);
      if (!profile) return;
      if (!(yield* hasMatesAccess)) return;
      const owned = yield* hubWorkRepository.findByWorker(input.targetThreadId);
      if (owned?.projectId === profile.projectId) return;
      const resolvedConfig = yield* backfillLegacyMainName(profile, config.value);
      const mateName = resolvedConfig.coordinatorName;
      yield* appendActivity({
        threadId: input.targetThreadId,
        id: `mates:control:${profile.projectId}:${input.targetThreadId}:${Date.now()}`,
        kind: MATE_CONTROL_ACTIVITY_KIND,
        summary: `From ${mateName}`,
        payload: { mateId: profile.projectId, mateName, action: input.action, createdAt: isoNow() },
      });
    }).pipe(Effect.catch(() => Effect.void));

  const delegatedSources: MateServiceShape["delegatedSources"] = (messageId) =>
    Effect.gen(function* () {
      if (messageId.startsWith(MATE_DELEGATION_MESSAGE_PREFIX)) {
        const record = yield* repository
          .getDelegationByMessage(messageId)
          .pipe(Effect.mapError(toServiceError("Could not load the delegation.")));
        return record ? record.sourceMessages : null;
      }
      if (messageId.startsWith(OWN_RECAP_MESSAGE_PREFIX)) {
        const sourceId = ownRecapSourceMessageId(messageId);
        if (!sourceId) return null;
        const profiles = yield* repository
          .listProfiles()
          .pipe(Effect.mapError(toServiceError("Could not list mates.")));
        for (const profile of profiles) {
          for (const item of yield* listItems(profile.projectId)) {
            const source = item.sourceMessages.find((entry) => entry.messageId === sourceId);
            if (source) return [source];
          }
        }
        return null;
      }
      if (messageId.startsWith(MATE_REPORT_MESSAGE_PREFIX)) {
        const records = yield* repository
          .listDelegationsByReportMessage(messageId)
          .pipe(Effect.mapError(toServiceError("Could not load the report.")));
        if (records.length === 0) return null;
        return mergeSourceMessages(records);
      }
      return null;
    });

  const isMateProject: MateServiceShape["isMateProject"] = (projectId) =>
    repository.getProfile(projectId).pipe(
      Effect.map((profile) => profile !== null),
      Effect.orElseSucceed(() => false),
    );

  const stopAll: MateServiceShape["stopAll"] = (input) =>
    Effect.gen(function* () {
      yield* requireAvailable;
      const only = input?.mateId ?? null;
      const onlyTaskId = input?.taskId ?? null;
      if (only !== null) yield* requireMate(only);
      const interruptedSet = new Set<ThreadId>();
      const cancelledTaskIds: string[] = [];
      const cancelledDelegationIds: string[] = [];
      if (onlyTaskId !== null) {
        const item = yield* hubWorkRepository
          .get(onlyTaskId)
          .pipe(Effect.mapError(toServiceError("Could not load the task.")));
        if (!item || (only !== null && item.projectId !== only)) {
          return yield* Effect.fail(fail("That task was not found.", "not-found"));
        }
        if (item.workerThreadId && INTERRUPTIBLE_ITEM_STATES.has(item.state)) {
          yield* interruptThread(item.workerThreadId, "stop-all");
          interruptedSet.add(item.workerThreadId);
          yield* settleOwnRecap(item.id, isoNow());
        } else if (item.state === "queued") {
          yield* hubWork
            .cancel({ workItemId: item.id, queuedOnly: true }, USER)
            .pipe(Effect.mapError(toServiceError("Could not cancel the task.", "conflict")));
          cancelledTaskIds.push(item.id);
        } else if (INTERRUPTIBLE_ITEM_STATES.has(item.state)) {
          return yield* Effect.fail(
            fail(
              "This task is still starting. Stop it again once its chat has opened.",
              "conflict",
            ),
          );
        }
        return {
          interruptedThreadIds: [...interruptedSet],
          cancelledTaskIds,
          cancelledDelegationIds,
        };
      }
      const activeDelegations = yield* requireActiveDelegations();
      for (const record of activeDelegations) {
        const stopsTarget = only === null || record.toMateId === only;
        if (
          (!stopsTarget && record.fromMateId !== only) ||
          cancelledDelegationIds.includes(record.id)
        )
          continue;
        const ended = new Set<string>();
        yield* settleLock
          .withPermits(1)(
            Effect.gen(function* () {
              const latest = yield* repository
                .getDelegation(record.id)
                .pipe(Effect.mapError(toServiceError("Could not load the delegation.")));
              if (!latest) return;
              if (latest.settledAt !== null) {
                if (latest.reportedAt === null) {
                  const now = isoNow();
                  yield* repository.saveDelegation({ ...latest, reportedAt: now, updatedAt: now });
                }
                return;
              }
              if (!stopsTarget || MATE_DELEGATION_TERMINAL_STATES.has(latest.state)) return;
              yield* endDelegation(latest, { state: "cancelled" }, ended, {
                cascade: only === null,
              });
            }),
          )
          .pipe(Effect.catch(() => Effect.void));
        for (const id of ended) {
          if (!cancelledDelegationIds.includes(id)) cancelledDelegationIds.push(id);
        }
      }
      for (const mate of yield* listMates()) {
        if (only !== null && mate.id !== only) continue;
        const shell = yield* threadShellOption(mate.threadId);
        if (
          Option.isSome(shell) &&
          shell.value.session?.activeTurnId &&
          !interruptedSet.has(mate.threadId)
        ) {
          yield* interruptThread(mate.threadId, "stop-all").pipe(Effect.catch(() => Effect.void));
          interruptedSet.add(mate.threadId);
        }
        for (const item of yield* listItems(mate.id)) {
          if (item.workerThreadId && INTERRUPTIBLE_ITEM_STATES.has(item.state)) {
            if (!interruptedSet.has(item.workerThreadId)) {
              const interrupted = yield* interruptThread(item.workerThreadId, "stop-all").pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
              interruptedSet.add(item.workerThreadId);
              if (interrupted) yield* settleOwnRecap(item.id, isoNow());
            }
          } else if (item.state === "queued") {
            yield* hubWork.cancel({ workItemId: item.id, queuedOnly: true }, USER).pipe(
              Effect.tap(() => Effect.sync(() => cancelledTaskIds.push(item.id))),
              Effect.catch(() => Effect.void),
            );
          }
        }
        const settledAt = isoNow();
        const own = yield* evaluateOwnRecapGroups(mate, Date.now()).pipe(
          Effect.orElseSucceed(() => null),
        );
        for (const group of own?.groups ?? []) {
          if (group.spoken || group.declined) continue;
          for (const ended of group.ended) yield* settleOwnRecap(ended.id, settledAt);
        }
      }
      return {
        interruptedThreadIds: [...interruptedSet],
        cancelledTaskIds,
        cancelledDelegationIds,
      };
    });

  const requireMateThread = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const config = yield* projectAgentRepository
        .getConfigByCoordinatorThread(threadId)
        .pipe(Effect.mapError(toServiceError("Could not load the chat.")));
      const profile = Option.isSome(config) ? yield* loadProfile(config.value.projectId) : null;
      if (!profile) return yield* Effect.fail(fail("That chat is not a mate chat.", "not-found"));
      return profile;
    });

  const react: MateServiceShape["react"] = (input) =>
    Effect.gen(function* () {
      yield* requireAvailable;
      if (!isReactionEmoji(input.emoji)) {
        return yield* Effect.fail(fail("A reaction is a single emoji.", "invalid"));
      }
      yield* requireMateThread(input.threadId);
      const key = { threadId: input.threadId, messageId: input.messageId };
      const current = yield* repository
        .getMessageReactions(key)
        .pipe(Effect.mapError(toServiceError("Could not load reactions.")));
      const change = toggleReaction(current, input.emoji, input.on);
      if (change.kind === "limit") {
        return yield* Effect.fail(fail("This message has as many reactions as it can.", "limit"));
      }
      if (change.kind === "add") {
        const messages = yield* threadMessages(input.threadId);
        if (!messages.some((message) => message.id === input.messageId)) {
          return yield* Effect.fail(fail("That message was not found.", "not-found"));
        }
        yield* repository
          .addReaction({ ...key, emoji: input.emoji, createdAt: isoNow() })
          .pipe(Effect.mapError(toServiceError("Could not save the reaction.")));
      } else if (change.kind === "remove") {
        yield* repository
          .removeReaction({ ...key, emoji: input.emoji })
          .pipe(Effect.mapError(toServiceError("Could not remove the reaction.")));
      }
      const emoji =
        change.kind === "unchanged"
          ? current
          : yield* repository
              .getMessageReactions(key)
              .pipe(Effect.mapError(toServiceError("Could not load reactions.")));
      const reactions: MateMessageReactions = {
        ...key,
        emoji: emoji.slice(0, MATE_MESSAGE_REACTIONS_MAX),
      };
      if (change.kind !== "unchanged") yield* publish({ type: "reactions-updated", reactions });
      return reactions;
    });

  const writeThenPublishMate = <E>(mateId: ProjectId, write: Effect.Effect<void, E>) =>
    Effect.gen(function* () {
      yield* write;
      const mate = yield* requireMate(mateId);
      yield* publish({ type: "mate-upserted", mate });
      return mate;
    });

  const markRead: MateServiceShape["markRead"] = (input) =>
    Effect.gen(function* () {
      yield* requireAvailable;
      yield* requireMate(input.mateId);
      return yield* writeThenPublishMate(
        input.mateId,
        repository
          .putReadMark({ projectId: input.mateId, readAt: isoNow(), markedUnread: input.unread })
          .pipe(Effect.mapError(toServiceError("Could not save the read mark."))),
      );
    });

  const {
    forgetRuleRequestsOf,
    noteApprovalOpened,
    noteApprovalRequested,
    noteApprovalResolved,
    addRule,
    removeRule,
  } = makeMateApprovalRulesRuntime({
    repository,
    hubWorkRepository,
    orchestrationEngine,
    coordinatorConfigOption,
    configOption: (projectId) =>
      Effect.gen(function* () {
        const config = yield* configOption(projectId);
        if (Option.isNone(config)) return config;
        return yield* Effect.gen(function* () {
          const profile = yield* loadProfile(projectId);
          if (!profile) return config;
          return Option.some(yield* backfillLegacyMainName(profile, config.value));
        }).pipe(Effect.orElseSucceed(() => config));
      }),
    isMateProject,
    hasMatesAccess,
    requireAvailable,
    requireEnabled,
    requireMate,
    writeThenPublishMate,
    appendActivity,
    declinedTurns,
    isoNow,
    fail,
    toServiceError,
  });

  const streamEvents: MateServiceShape["streamEvents"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const revoked = yield* Deferred.make<void, MateServiceError>();
        const revoke = () =>
          Deferred.doneUnsafe(
            revoked,
            Effect.fail(new MateServiceError(altoRefusal(MATES_SUBSCRIPTION_REQUIRED_MESSAGE))),
          );
        if (requiresServerAlto()) {
          const unsubscribe = onServerAltoAccessRevoked(revoke);
          openStreamRevokers.add(revoke);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unsubscribe();
              openStreamRevokers.delete(revoke);
            }),
          );
        }
        yield* requireEnabled;
        const liveQueue = yield* Queue.bounded<MateStreamEvent, Cause.Done>(256);
        const subscription = yield* PubSub.subscribe(events);
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runIntoQueue(liveQueue),
          Effect.forkScoped,
        );
        const initial = yield* snapshot();
        return Stream.concat(
          Stream.succeed({ type: "snapshot" as const, snapshot: initial }),
          Stream.fromQueue(liveQueue),
        ).pipe(Stream.interruptWhen(Deferred.await(revoked)));
      }),
    );

  if (isServerMatesEnabled()) {
    yield* Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(STREAM_ALTO_RECHECK_MS);
        if (openStreamRevokers.size === 0 || !requiresServerAlto()) continue;
        if (yield* hasMatesAccess) continue;
        for (const revoke of Array.from(openStreamRevokers)) revoke();
      }
    }).pipe(Effect.forkScoped);
  }

  if (isServerMatesEnabled()) {
    yield* projectAgent.streamWorkItemEvents().pipe(
      Stream.runForEach((event) =>
        isMateProject(event.projectId).pipe(
          Effect.flatMap((isMate) =>
            isMate
              ? publish({
                  type: "task-upserted",
                  mateId: event.projectId,
                  task: event.workItem,
                }).pipe(Effect.andThen(refreshMateStatus(event.projectId)))
              : Effect.void,
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }

  return {
    snapshot,
    ensureMain,
    create,
    update,
    remove,
    updateSettings,
    cardAction,
    shipFinishedTasks,
    requestTaskPr,
    suggest,
    cancelDelegation,
    mergeProof,
    merge,
    updateBranch,
    applyLocal,
    stopAll,
    react,
    markRead,
    addRule,
    removeRule,
    streamEvents,
    resolveCaller,
    workspaceForCaller,
    formatContextForTurn,
    roster,
    delegate,
    listDelegationsFor,
    propose,
    suggestForCaller,
    addProject,
    fullControlFor,
    noteControl,
    delegatedSources,
    ownerNote,
    isMateProject,
    hasActiveProfiles,
    evaluateDelegations,
    evaluateOwnTasks,
    captureMemory,
    selfStartRefusal,
    onProjectCreated,
    refreshThread: (threadId: ThreadId) =>
      projectAgentRepository.getConfigByCoordinatorThread(threadId).pipe(
        Effect.flatMap((config) =>
          Option.isSome(config) ? refreshMateStatus(config.value.projectId) : Effect.void,
        ),
        Effect.andThen(() =>
          declinedTurns.has(threadId)
            ? mateForThread(threadId).pipe(
                Effect.flatMap((mate) =>
                  mate && mate.status !== "paused" ? reportUnansweredDenial(mate) : Effect.void,
                ),
              )
            : Effect.void,
        ),
        Effect.catch(() => Effect.void),
      ),
    noteApprovalOpened,
    noteApprovalRequested,
    noteApprovalResolved,
  } satisfies MateServiceShape;
});

export const MateServiceLive = Layer.effect(MateService, make);
