import {
  MEMORY_AUTO_DOCUMENT_PATH,
  normalizeProjectDocumentPath,
} from "@qooqi/shared/projectAgent";
import {
  type ProjectActivity,
  type ProjectAgentConfig,
  type ProjectAgentStreamEvent,
  type ProjectDocumentRevision,
  type ProjectId,
  type ProjectThreadIndexEntry,
  type ThreadId,
} from "@qooqi/contracts";
import { Cause, Effect, Layer, Option, PubSub, Queue, Ref, Semaphore, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { AutomationService } from "../../automation/Services/AutomationService.ts";
import { ServerConfig } from "../../config.ts";
import { GitCore } from "../../git/Services/GitCore.ts";
import { TextGeneration } from "../../git/Services/TextGeneration.ts";
import { MATE_WAKE_PROMPT } from "../../mates/matePrompts.ts";
import { isServerMatesEnabled } from "../../mates/matesGate.ts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { notifyAfterCommit } from "../../persistence/commitNotifications.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProviderRuntimeEventRepositoryLive } from "../../persistence/Layers/ProviderRuntimeEvents.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import { HubWorkRepository } from "../../persistence/Services/HubWorkRepository.ts";
import { MateRepository } from "../../persistence/Services/MateRepository.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { ProjectAgentRepository } from "../../persistence/Services/ProjectAgentRepository.ts";
import { ProjectionThreadMessageRepository } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionThreadSessionRepository } from "../../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProviderRuntimeEventRepository } from "../../persistence/Services/ProviderRuntimeEvents.ts";
import { ProviderSessionDirectoryLive } from "../../provider/Layers/ProviderSessionDirectory.ts";
import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../../provider/Services/ProviderSessionDirectory.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { isAllowedGroupCoordinatorCreateTarget } from "../groupCreateAllowlist.ts";
import { isGroupCoordinatorHostProject } from "../groupCoordinatorHost.ts";
import { gateProjectAgentServiceForStable, isServerGroupsEnabled } from "../groupsBetaGate.ts";
import { assertLibraryRootLocation, resolveLibraryRoot } from "../libraryStore.ts";
import {
  hashDocumentContent,
  readProjectDocumentMirror,
  writeProjectDocumentMirror,
} from "../materializer.ts";
import { type ProjectAgentPrincipal } from "../principal.ts";
import { createProjectAgentGoalsAndContextOps } from "../projectAgentGoalsAndContextOps.ts";
import { createProjectAgentGroupAndLibraryOps } from "../projectAgentGroupAndLibraryOps.ts";
import {
  branded,
  fail,
  isoNow,
  MEMORY_INDEX_MAX_ENTRIES,
  toServiceError,
} from "../projectAgentServiceHelpers.ts";
import { createProjectAgentWorkerHealthAndRollup } from "../projectAgentWorkerHealthAndRollup.ts";
import { createProjectAgentWorkerWakeAndSettlement } from "../projectAgentWorkerWakeAndSettlement.ts";
import {
  PROJECT_BOT_HEARTBEAT_PROMPT,
  PROJECT_BOT_PLAYBOOK,
  PROJECT_BOT_PLAYBOOK_PATH,
} from "../projectBotPlaybook.ts";
import {
  ProjectAgentService,
  type ProjectAgentServiceShape,
} from "../Services/ProjectAgentService.ts";

export const makeProjectAgentService = Effect.gen(function* () {
  const repository = yield* ProjectAgentRepository;
  const sql = yield* SqlClient.SqlClient;
  const hubWorkRepository = yield* Effect.serviceOption(HubWorkRepository);
  const mateRepository = yield* Effect.serviceOption(MateRepository);
  const snapshotQuery = yield* ProjectionSnapshotQuery;
  const projectionThreads = yield* ProjectionThreadRepository;
  const projectionTurns = yield* ProjectionTurnRepository;
  const providerRuntimeEvents = yield* ProviderRuntimeEventRepository;
  const orchestrationEvents = yield* OrchestrationEventStore;
  const projectionMessages = yield* ProjectionThreadMessageRepository;
  const providerSessionDirectory = yield* ProviderSessionDirectory;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const automationService = yield* AutomationService;
  const serverConfig = yield* ServerConfig;
  const serverSettingsService = yield* ServerSettingsService;
  const providerHealth = yield* ProviderHealth;
  const providerService = yield* ProviderService;
  const projectionThreadSessionRepository = yield* ProjectionThreadSessionRepository;
  const textGeneration = yield* TextGeneration;
  const git = yield* GitCore;
  const events = yield* PubSub.unbounded<ProjectAgentStreamEvent>();
  const digestInflight = yield* Ref.make(new Set<string>());
  const digestPending = yield* Ref.make(new Set<string>());
  const digestTimer = yield* Ref.make(new Set<string>());
  const digestInputSignatures = yield* Ref.make(new Map<string, string>());
  const pendingLiveWorkerRetries = new Map<ThreadId, string>();

  const clearPendingLiveWorkerRetry = (threadId: ThreadId, commandId: string | null) => {
    if (pendingLiveWorkerRetries.get(threadId) === commandId)
      pendingLiveWorkerRetries.delete(threadId);
  };

  const publish = (event: ProjectAgentStreamEvent) =>
    notifyAfterCommit(PubSub.publish(events, event).pipe(Effect.asVoid));
  const publishThreadIndexUpserts = (
    projectId: ProjectId,
    threads: ReadonlyArray<ProjectThreadIndexEntry>,
  ) =>
    threads.length === 0
      ? Effect.void
      : publish({ type: "thread-index-upserted", projectId, threads: [...threads] });

  // Wake check-then-act, configure and health dispatch read-then-write the same coordinator state, so share one semaphore per project.
  const projectLocks = new Map<ProjectId, Semaphore.Semaphore>();
  const projectLockFor = (projectId: ProjectId) => {
    const existing = projectLocks.get(projectId);
    if (existing) return existing;
    const created = Effect.runSync(Semaphore.make(1));
    projectLocks.set(projectId, created);
    return created;
  };
  const withProjectLock = <A, E, R>(projectId: ProjectId, effect: Effect.Effect<A, E, R>) =>
    projectLockFor(projectId).withPermits(1)(effect);

  const assignedWorkerThreadIds = (projectId: ProjectId) =>
    Effect.all({
      tasks: repository
        .listTasks({ projectId, includeArchived: false, limit: 500 })
        .pipe(Effect.mapError(toServiceError("Failed to load worker assignments."))),
      workers: repository
        .listManagedWorkers(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load managed workers."))),
    }).pipe(
      Effect.map(({ tasks, workers }) => {
        const ids = new Set<ThreadId>(workers.map((worker) => worker.threadId));
        for (const task of tasks) {
          if (task.assignedThreadId !== null) ids.add(task.assignedThreadId);
        }
        return ids;
      }),
    );

  // A digest left "running" by a crash would block refresh forever; reset those rows at startup.
  yield* repository.resetInterruptedDigests().pipe(Effect.catch(() => Effect.succeed(0)));

  const resolveGroupCoordinatorProject = (projectId: ProjectId) =>
    snapshotQuery.getProjectShellById(projectId).pipe(
      Effect.mapError(toServiceError("Failed to load project.")),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(fail(`Project "${projectId}" was not found.`, "not-found")),
          onSome: (project) => {
            const allowed = isGroupCoordinatorHostProject({
              kind: project.kind,
              workspaceRoot: project.workspaceRoot,
              groupsWorkspaceRoot: serverConfig.groupsWorkspaceRoot,
              studioWorkspaceRoot: serverConfig.studioWorkspaceRoot,
            });
            return allowed
              ? Effect.succeed(project)
              : Effect.fail(fail("The coordinator is only available on hubs.", "forbidden"));
          },
        }),
      ),
    );

  const requireConfig = (projectId: ProjectId) =>
    repository.getConfig(projectId).pipe(
      Effect.mapError(toServiceError("Failed to load project coordinator.")),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(fail("Project Coordinator is not configured.", "unconfigured")),
          onSome: Effect.succeed,
        }),
      ),
    );

  const appendActivity = (input: Omit<ProjectActivity, "id" | "sequence">) =>
    Effect.gen(function* () {
      // Allocate the sequence inside the INSERT so two fibers cannot race MAX+1 onto the same key.
      const saved = yield* repository
        .appendActivity({ ...input, id: branded.activity() })
        .pipe(Effect.mapError(toServiceError("Failed to record project activity.")));
      yield* publish({ type: "activity-appended", activity: saved });
      return saved;
    });

  const writeSeedDocument = (
    projectId: ProjectId,
    logicalPath: string,
    content: string,
    authorKind: ProjectDocumentRevision["authorKind"],
  ) =>
    Effect.gen(function* () {
      const now = isoNow();
      const revision: ProjectDocumentRevision = {
        id: branded.document(),
        projectId,
        logicalPath: normalizeProjectDocumentPath(logicalPath),
        revision: 1,
        content,
        contentHash: hashDocumentContent(content),
        authorKind,
        authorThreadId: null,
        sources: [],
        createdAt: now,
      };
      const saved = yield* repository
        .writeDocument({
          revision,
          expectedRevision: null,
          diskHash: revision.contentHash,
        })
        .pipe(Effect.mapError(toServiceError("Failed to write project document.")));
      yield* writeProjectDocumentMirror({
        stateDir: serverConfig.stateDir,
        projectId,
        logicalPath,
        content,
      }).pipe(Effect.mapError(toServiceError("Failed to materialize project document.")));
      return saved;
    });

  const upsertSystemDocument = (input: {
    readonly projectId: ProjectId;
    readonly logicalPath: string;
    readonly content: string;
    readonly sources?: ProjectDocumentRevision["sources"];
    readonly authorThreadId?: ThreadId | null;
    readonly ensureMirror?: boolean;
  }) =>
    Effect.gen(function* () {
      const logicalPath = normalizeProjectDocumentPath(input.logicalPath);
      const head = yield* repository
        .getDocumentHead(input.projectId, logicalPath)
        .pipe(Effect.mapError(toServiceError("Failed to load document head.")));
      const currentRevision = Option.isSome(head) ? head.value.revision : 0;
      if (Option.isSome(head) && head.value.contentHash === hashDocumentContent(input.content)) {
        if (input.ensureMirror) {
          const mirror = yield* readProjectDocumentMirror({
            stateDir: serverConfig.stateDir,
            projectId: input.projectId,
            logicalPath,
          }).pipe(Effect.mapError(toServiceError("Failed to read worker report mirror.")));
          if (mirror === null || hashDocumentContent(mirror) !== head.value.contentHash)
            yield* writeProjectDocumentMirror({
              stateDir: serverConfig.stateDir,
              projectId: input.projectId,
              logicalPath,
              content: input.content,
            }).pipe(Effect.mapError(toServiceError("Failed to materialize worker report.")));
        }
        return;
      }
      const now = isoNow();
      const revision: ProjectDocumentRevision = {
        id: branded.document(),
        projectId: input.projectId,
        logicalPath,
        revision: currentRevision + 1,
        content: input.content,
        contentHash: hashDocumentContent(input.content),
        authorKind: "system",
        authorThreadId: input.authorThreadId ?? null,
        sources: input.sources ?? [],
        createdAt: now,
      };
      const saved = yield* repository
        .writeDocument({
          revision,
          expectedRevision: currentRevision === 0 ? null : currentRevision,
          diskHash: revision.contentHash,
        })
        .pipe(Effect.mapError(toServiceError("Failed to write project document.")));
      yield* writeProjectDocumentMirror({
        stateDir: serverConfig.stateDir,
        projectId: input.projectId,
        logicalPath,
        content: input.content,
      }).pipe(Effect.mapError(toServiceError("Failed to materialize project document.")));
      yield* publish({
        type: "document-head-updated",
        head: {
          projectId: input.projectId,
          logicalPath,
          revision: saved.revision,
          contentHash: saved.contentHash,
          diskHash: saved.contentHash,
          conflictPending: false,
          updatedAt: now,
        },
      });
      return saved;
    });

  const ensureProjectBotPlaybook = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const existingPlaybook = yield* repository
        .readDocumentRevision({
          projectId,
          logicalPath: PROJECT_BOT_PLAYBOOK_PATH,
        })
        .pipe(Effect.mapError(toServiceError("Failed to load project bot playbook.")));
      if (Option.isNone(existingPlaybook)) {
        yield* writeSeedDocument(
          projectId,
          PROJECT_BOT_PLAYBOOK_PATH,
          PROJECT_BOT_PLAYBOOK,
          "system",
        );
        return;
      }
      if (
        existingPlaybook.value.content === PROJECT_BOT_PLAYBOOK ||
        existingPlaybook.value.authorKind !== "system"
      ) {
        return;
      }
      const now = isoNow();
      const revision: ProjectDocumentRevision = {
        id: branded.document(),
        projectId,
        logicalPath: PROJECT_BOT_PLAYBOOK_PATH,
        revision: existingPlaybook.value.revision + 1,
        content: PROJECT_BOT_PLAYBOOK,
        contentHash: hashDocumentContent(PROJECT_BOT_PLAYBOOK),
        authorKind: "system",
        authorThreadId: null,
        sources: [],
        createdAt: now,
      };
      yield* repository
        .writeDocument({
          revision,
          expectedRevision: existingPlaybook.value.revision,
          diskHash: revision.contentHash,
        })
        .pipe(Effect.mapError(toServiceError("Failed to refresh project bot playbook.")));
      yield* writeProjectDocumentMirror({
        stateDir: serverConfig.stateDir,
        projectId,
        logicalPath: PROJECT_BOT_PLAYBOOK_PATH,
        content: PROJECT_BOT_PLAYBOOK,
      }).pipe(Effect.mapError(toServiceError("Failed to materialize project bot playbook.")));
    });

  const isMateHub = (projectId: ProjectId) =>
    !isServerMatesEnabled() || Option.isNone(mateRepository)
      ? Effect.succeed(false)
      : mateRepository.value.getProfile(projectId).pipe(
          Effect.map((profile) => profile !== null),
          Effect.orElseSucceed(() => false),
        );

  const ensureProjectBotHeartbeat = (config: ProjectAgentConfig) =>
    Effect.gen(function* () {
      if (!config.automationId) return;
      const listed = yield* automationService
        .list({ projectId: config.projectId })
        .pipe(Effect.mapError(toServiceError("Failed to load project heartbeat.")));
      const current = listed.definitions.find(
        (definition) => definition.id === config.automationId,
      );
      if (!current) return;
      if (yield* isMateHub(config.projectId)) {
        const hubActive = config.enabled && config.pausedAt === null && config.archivedAt === null;
        const restart =
          hubActive &&
          !current.enabled &&
          current.archivedAt === null &&
          current.disabledReason === "failures";
        if (
          current.prompt === MATE_WAKE_PROMPT &&
          current.stopAfterConsecutiveFailures === null &&
          !restart
        ) {
          return;
        }
        yield* automationService
          .update({
            id: config.automationId,
            prompt: MATE_WAKE_PROMPT,
            stopAfterConsecutiveFailures: null,
            ...(restart ? { enabled: true } : {}),
          })
          .pipe(Effect.mapError(toServiceError("Failed to refresh the mate's wake.")));
        return;
      }
      if (current.prompt === PROJECT_BOT_HEARTBEAT_PROMPT) return;
      yield* automationService
        .update({
          id: config.automationId,
          prompt: PROJECT_BOT_HEARTBEAT_PROMPT,
        })
        .pipe(Effect.mapError(toServiceError("Failed to refresh project heartbeat.")));
    });

  const replayReceipt = <A>(requestId: string, projectId: ProjectId, decode: (json: string) => A) =>
    repository.getReceipt({ requestId, projectId }).pipe(
      Effect.mapError(toServiceError("Failed to load request receipt.")),
      Effect.map((option) => (Option.isSome(option) ? decode(option.value.resultJson) : null)),
    );

  const storeReceipt = (
    requestId: string,
    projectId: ProjectId,
    operation: string,
    result: unknown,
  ) =>
    repository
      .saveReceipt({
        requestId,
        projectId,
        operation,
        resultJson: JSON.stringify(result),
        createdAt: isoNow(),
      })
      .pipe(Effect.mapError(toServiceError("Failed to persist request receipt.")));

  const assertSameProject = (principal: ProjectAgentPrincipal, projectId: ProjectId) => {
    if (principal.kind === "user") return Effect.void;
    if (principal.projectId !== projectId) {
      return Effect.fail(
        fail("This thread cannot access another project's coordinator.", "forbidden"),
      );
    }
    return Effect.void;
  };

  const requireProjectAccess = (principal: ProjectAgentPrincipal, projectId: ProjectId) =>
    assertSameProject(principal, projectId).pipe(
      Effect.andThen(resolveGroupCoordinatorProject(projectId)),
      Effect.asVoid,
    );

  const resolveGroupLibraryRoot = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const agentConfig = yield* repository
        .getConfig(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load project coordinator.")))
        .pipe(Effect.map(Option.getOrNull));
      const root = yield* resolveLibraryRoot({
        stateDir: serverConfig.stateDir,
        projectId,
        libraryPath: agentConfig?.libraryPath,
      }).pipe(Effect.mapError(toServiceError("Failed to resolve the hub library.")));
      yield* assertLibraryRootLocation({
        root,
        stateDir: serverConfig.stateDir,
        groupsWorkspaceRoot: serverConfig.groupsWorkspaceRoot,
        studioWorkspaceRoot: serverConfig.studioWorkspaceRoot,
        isCustomPath: agentConfig?.libraryPath !== undefined,
        projectId,
      }).pipe(Effect.mapError(toServiceError("Failed to resolve the hub library.")));
      return {
        root,
        agentConfig,
        libraryIsManaged: agentConfig?.libraryPath === undefined,
      };
    });

  const updateMemoryIndex = (input: {
    readonly projectId: ProjectId;
    readonly logicalPath: string;
    readonly title: string;
    readonly summary: string | null;
  }) =>
    Effect.gen(function* () {
      const current = yield* repository
        .readDocumentRevision({
          projectId: input.projectId,
          logicalPath: MEMORY_AUTO_DOCUMENT_PATH,
        })
        .pipe(Effect.mapError(toServiceError("Failed to load the memory index.")));
      const content = Option.isSome(current) ? current.value.content : "# Memory\n";
      const lines = content.split("\n");
      // Match index lines by exact link target: substring includes() would hit another note's longer path or a forged `](...)` title.
      const lineTargetsPath = (line: string) => {
        if (!line.startsWith("- [")) return false;
        const linkSegment = line.split(" — ", 1)[0] ?? line;
        return linkSegment.endsWith(`](${input.logicalPath})`);
      };
      const index = lines.findIndex(lineTargetsPath);
      if (input.summary === null) {
        if (index < 0) return;
        lines.splice(index, 1);
      } else {
        const entry = `- [${input.title}](${input.logicalPath}) — ${input.summary}`;
        if (index >= 0) lines[index] = entry;
        else lines.push(entry);
        const entryCount = () => lines.filter((line) => line.startsWith("- [")).length;
        while (entryCount() > MEMORY_INDEX_MAX_ENTRIES) {
          const oldest = lines.findIndex(
            (line) => line.startsWith("- [") && !lineTargetsPath(line),
          );
          if (oldest < 0) break;
          lines.splice(oldest, 1);
        }
      }
      const next = lines.join("\n").replace(/\n{3,}/g, "\n\n");
      yield* upsertSystemDocument({
        projectId: input.projectId,
        logicalPath: MEMORY_AUTO_DOCUMENT_PATH,
        content: next.endsWith("\n") ? next : `${next}\n`,
      });
    });

  const resolvePrincipalForThread: ProjectAgentServiceShape["resolvePrincipalForThread"] = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const coordinator = yield* repository
        .getConfigByCoordinatorThread(threadId)
        .pipe(Effect.mapError(toServiceError("Failed to resolve coordinator principal.")));
      if (Option.isSome(coordinator)) {
        yield* resolveGroupCoordinatorProject(coordinator.value.projectId);
        return {
          kind: "coordinator" as const,
          threadId,
          projectId: coordinator.value.projectId,
        };
      }
      const managedWorker = yield* repository
        .findManagedWorkerByThread(threadId)
        .pipe(Effect.mapError(toServiceError("Failed to resolve managed worker principal.")));
      const task = yield* repository
        .findTaskByAssignedThread(threadId)
        .pipe(Effect.mapError(toServiceError("Failed to resolve worker principal.")));
      if (Option.isSome(managedWorker)) {
        yield* resolveGroupCoordinatorProject(managedWorker.value.projectId);
        return {
          kind: "worker" as const,
          threadId,
          projectId: managedWorker.value.projectId,
          taskId:
            Option.isSome(task) && task.value.projectId === managedWorker.value.projectId
              ? task.value.id
              : null,
        };
      }
      if (Option.isSome(task)) {
        yield* resolveGroupCoordinatorProject(task.value.projectId);
        return {
          kind: "worker" as const,
          threadId,
          projectId: task.value.projectId,
          taskId: task.value.id,
        };
      }
      const shell = yield* snapshotQuery
        .getThreadShellById(threadId)
        .pipe(Effect.mapError(toServiceError("Failed to resolve thread project.")));
      if (Option.isNone(shell)) {
        return yield* Effect.fail(fail("Thread was not found.", "not-found"));
      }
      // thread.create persists provenance before the first turn; keep the worker role while tracking is pending so a fast worker cannot delegate.
      if (shell.value.creationSource === "qooqi_mcp" && shell.value.sourceThreadId) {
        const creator = yield* repository
          .getConfigByCoordinatorThread(shell.value.sourceThreadId)
          .pipe(Effect.mapError(toServiceError("Failed to resolve worker creator.")));
        if (Option.isSome(creator)) {
          yield* resolveGroupCoordinatorProject(creator.value.projectId);
          return {
            kind: "worker" as const,
            threadId,
            projectId: creator.value.projectId,
            taskId: null,
          };
        }
      }
      const hostProject = yield* resolveGroupCoordinatorProject(shell.value.projectId).pipe(
        Effect.option,
      );
      if (Option.isSome(hostProject)) {
        const config = yield* repository
          .getConfig(shell.value.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to resolve hub coordinator.")));
        if (Option.isSome(config)) {
          return {
            kind: "group-member" as const,
            threadId,
            projectId: shell.value.projectId,
          };
        }
      }
      const configs = yield* repository
        .listConfigs()
        .pipe(Effect.mapError(toServiceError("Failed to resolve hub membership.")));
      for (const config of configs) {
        const index = yield* repository
          .listThreadIndex(config.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to resolve hub membership.")));
        if (index.some((entry) => entry.threadId === threadId)) {
          return {
            kind: "group-member" as const,
            threadId,
            projectId: config.projectId,
          };
        }
      }
      return {
        kind: "unmanaged" as const,
        threadId,
        projectId: shell.value.projectId,
      };
    });

  const workerHealth = createProjectAgentWorkerHealthAndRollup({
    repository,
    hubWorkRepository,
    snapshotQuery,
    projectionTurns,
    providerRuntimeEvents,
    providerService,
    providerSessionDirectory,
    projectionThreadSessionRepository,
    orchestrationEngine,
    pendingLiveWorkerRetries,
    withProjectLock,
    publish,
    assignedWorkerThreadIds,
    appendActivity,
    storeReceipt,
  });

  const goalsContext = createProjectAgentGoalsAndContextOps({
    repository,
    hubWorkRepository,
    snapshotQuery,
    projectionThreads,
    orchestrationEngine,
    serverConfig,
    textGeneration,
    digestInflight,
    digestPending,
    digestTimer,
    digestInputSignatures,
    publish,
    publishThreadIndexUpserts,
    resolveGroupCoordinatorProject,
    requireConfig,
    requireProjectAccess,
    appendActivity,
    replayReceipt,
    storeReceipt,
    isMateHub,
    ensureProjectBotPlaybook,
    ensureProjectBotHeartbeat,
    resolveGroupLibraryRoot,
    updateMemoryIndex,
    resolvePrincipalForThread,
    assignedWorkerThreadIds,
  });

  const groupLib = createProjectAgentGroupAndLibraryOps({
    repository,
    hubWorkRepository,
    snapshotQuery,
    projectionThreads,
    orchestrationEngine,
    automationService,
    serverConfig,
    serverSettingsService,
    providerHealth,
    git,
    publish,
    withProjectLock,
    resolveGroupCoordinatorProject,
    requireConfig,
    requireProjectAccess,
    appendActivity,
    writeSeedDocument,
    upsertSystemDocument,
    ensureProjectBotPlaybook,
    ensureProjectBotHeartbeat,
    resolveGroupLibraryRoot,
    updateMemoryIndex,
    replayReceipt,
    storeReceipt,
    indexProjectThreads: goalsContext.indexProjectThreads,
    buildOverview: goalsContext.buildOverview,
    assignedWorkerThreadIds,
  });

  const workerWake = createProjectAgentWorkerWakeAndSettlement({
    repository,
    sql,
    snapshotQuery,
    projectionTurns,
    orchestrationEvents,
    projectionMessages,
    orchestrationEngine,
    automationService,
    serverConfig,
    pendingLiveWorkerRetries,
    clearPendingLiveWorkerRetry,
    withProjectLock,
    publishThreadIndexUpserts,
    requireConfig,
    appendActivity,
    upsertSystemDocument,
    isMateHub,
    ensureProjectBotHeartbeat,
    storeReceipt,
    completedNonGitTurn: workerHealth.completedNonGitTurn,
    persistWorkerSettlement: workerHealth.persistWorkerSettlement,
    recordWorkerMonitorEvent: workerHealth.recordWorkerMonitorEvent,
    resolvePrincipalForThread,
    createTask: goalsContext.createTask,
    scheduleDigest: goalsContext.scheduleDigest,
  });

  workerHealth.bindSettlementHandlers({
    ingestSettledThreadEvent: workerWake.ingestSettledThreadEvent,
    processPendingWakes: workerWake.processPendingWakes,
    recoverPendingLiveWorkerRetries: () => workerWake.recoverPendingLiveWorkerRetries,
  });
  groupLib.bindProcessPendingWakes(workerWake.processPendingWakes);

  const impl: ProjectAgentServiceShape = {
    notifyWorkItemChanged: workerHealth.notifyWorkItemChanged,
    getOverview: goalsContext.getOverview,
    listSummaries: goalsContext.listSummaries,
    configure: groupLib.configure,
    linkProject: groupLib.linkProject,
    linkRepository: groupLib.linkRepository,
    remember: groupLib.remember,
    forget: groupLib.forget,
    libraryList: groupLib.libraryList,
    libraryAdd: groupLib.libraryAdd,
    listGroupThreads: groupLib.listGroupThreads,
    pauseGroup: groupLib.pauseGroup,
    resumeGroup: groupLib.resumeGroup,
    archiveGroup: groupLib.archiveGroup,
    unarchiveGroup: groupLib.unarchiveGroup,
    restartCoordinator: groupLib.restartCoordinator,
    deleteGroup: groupLib.deleteGroup,
    unlinkProject: groupLib.unlinkProject,
    startGoal: goalsContext.startGoal,
    updateGoal: goalsContext.updateGoal,
    pauseGoal: goalsContext.pauseGoal,
    resumeGoal: goalsContext.resumeGoal,
    stopGoal: goalsContext.stopGoal,
    listTasks: goalsContext.listTasks,
    createTask: goalsContext.createTask,
    updateTask: goalsContext.updateTask,
    listActivity: goalsContext.listActivity,
    listDocuments: goalsContext.listDocuments,
    readDocument: goalsContext.readDocument,
    writeDocument: goalsContext.writeDocument,
    exportDocuments: goalsContext.exportDocuments,
    refreshDigest: goalsContext.refreshDigest,
    scheduleDigest: goalsContext.scheduleDigest,
    listEvidence: goalsContext.listEvidence,
    listThreadIndex: goalsContext.listThreadIndex,
    excludeThread: goalsContext.excludeThread,
    backfillSummaries: goalsContext.backfillSummaries,
    formatContextPacketForTurn: goalsContext.formatContextPacketForTurn,
    authorizeManagedGoalCreation: workerWake.authorizeManagedGoalCreation,
    recordManagedWorkerThreads: workerWake.recordManagedWorkerThreads,
    reconcilePendingWakes: workerWake.reconcilePendingWakes,
    reportResult: goalsContext.reportResult,
    buildContextPacket: goalsContext.buildContextPacket,
    ingestSettledThreadEvent: workerWake.ingestSettledThreadEvent,
    processPendingWakes: workerWake.processPendingWakes,
    inspectWorkerHealth: workerHealth.inspectWorkerHealth,
    recordWorkerTurnRequest: workerWake.recordWorkerTurnRequest,
    resolveWorkerAlert: workerWake.resolveWorkerAlert,
    resolvePrincipalForThread,

    assertCallerMayDriveManagedThread: (input) =>
      Effect.gen(function* () {
        const caller = yield* resolvePrincipalForThread(input.callerThreadId);
        if (caller.kind === "worker") {
          return yield* Effect.fail(
            fail("Workers cannot create further workers by default.", "forbidden"),
          );
        }
        const targetShell = yield* snapshotQuery.getThreadShellById(input.targetThreadId).pipe(
          Effect.mapError(toServiceError("Failed to load target thread.")),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(fail("Target thread was not found.", "not-found")),
              onSome: Effect.succeed,
            }),
          ),
        );
        if (caller.kind === "coordinator") {
          if (targetShell.projectId !== caller.projectId) {
            const config = yield* requireConfig(caller.projectId);
            if (!(config.linkedProjectIds ?? []).includes(targetShell.projectId)) {
              return yield* Effect.fail(fail("Cross-project control is blocked.", "forbidden"));
            }
            const worker = yield* repository
              .findManagedWorkerByThread(input.targetThreadId)
              .pipe(Effect.mapError(toServiceError("Failed to load worker ownership.")));
            if (Option.isSome(worker)) {
              if (worker.value.projectId === caller.projectId) return;
              return yield* Effect.fail(fail("Cross-project control is blocked.", "forbidden"));
            }
            const task = yield* repository
              .findTaskByAssignedThread(input.targetThreadId)
              .pipe(Effect.mapError(toServiceError("Failed to load worker task ownership.")));
            if (Option.isSome(task) && task.value.projectId === caller.projectId) return;
            return yield* Effect.fail(fail("Cross-project control is blocked.", "forbidden"));
          }
        }
      }),

    assertCallerMayCreateThreadInProject: (input) =>
      Effect.gen(function* () {
        const caller = yield* resolvePrincipalForThread(input.callerThreadId);
        if (caller.kind === "worker") {
          return yield* Effect.fail(
            fail("Workers cannot create further workers by default.", "forbidden"),
          );
        }
        if (caller.kind !== "coordinator") return;
        const config = yield* requireConfig(caller.projectId);
        const linkedProjectIds = config.linkedProjectIds ?? [];
        if (
          isAllowedGroupCoordinatorCreateTarget({
            targetProjectId: input.targetProjectId,
            groupProjectId: caller.projectId,
            linkedProjectIds,
          })
        ) {
          return;
        }
        const allowedIds = [caller.projectId, ...linkedProjectIds];
        const shells = yield* snapshotQuery
          .getProjectShellsByIds(allowedIds)
          .pipe(Effect.catch(() => Effect.succeed([])));
        const allowed = shells.map((shell) => `${shell.title} (${shell.id})`).join(", ");
        return yield* Effect.fail(
          fail(
            `The coordinator can only create threads in this hub or its linked repositories. Allowed: ${allowed || String(caller.projectId)}.`,
            "forbidden",
          ),
        );
      }),

    // Client-side pickers filter, but the server is the gate: refuse thread.turn.start on a paused or archived coordinator.
    assertGroupCoordinatorTurnAllowed: (input) =>
      Effect.gen(function* () {
        const config = yield* repository
          .getConfigByCoordinatorThread(input.threadId)
          .pipe(Effect.mapError(toServiceError("Failed to load hub coordinator state.")));
        if (Option.isNone(config)) return;
        if (config.value.pausedAt !== null) {
          return yield* Effect.fail(
            fail("This hub is paused — resume it before driving the coordinator.", "conflict"),
          );
        }
        if (config.value.archivedAt !== null) {
          return yield* Effect.fail(
            fail("This hub is archived — unarchive it before driving the coordinator.", "conflict"),
          );
        }
      }),

    onProjectDeleted: groupLib.onProjectDeleted,

    streamEvents: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* resolveGroupCoordinatorProject(input.projectId);
          const matchesProject = (event: ProjectAgentStreamEvent) => {
            if (event.type === "snapshot") return event.overview.projectId === input.projectId;
            if (event.type === "config-upserted") return event.config.projectId === input.projectId;
            if (event.type === "goal-upserted") return event.goal.projectId === input.projectId;
            if (event.type === "task-upserted") return event.task.projectId === input.projectId;
            if (event.type === "activity-appended")
              return event.activity.projectId === input.projectId;
            if (event.type === "digest-upserted") return event.digest.projectId === input.projectId;
            if (event.type === "thread-index-upserted") return event.projectId === input.projectId;
            if (event.type === "work-item-upserted") return event.projectId === input.projectId;
            return event.head.projectId === input.projectId;
          };
          const liveQueue = yield* Queue.bounded<ProjectAgentStreamEvent, Cause.Done>(64);
          // `Stream.fromPubSub` never delivers under this runtime — subscribe
          // explicitly in the stream's own scope and drain that subscription.
          const subscription = yield* PubSub.subscribe(events);
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter(matchesProject),
            Stream.runIntoQueue(liveQueue),
            Effect.forkScoped,
          );
          const overview = yield* goalsContext.buildOverview(input.projectId);
          return Stream.concat(
            Stream.succeed({ type: "snapshot" as const, overview }),
            Stream.fromQueue(liveQueue),
          );
        }),
      ),

    streamWorkItemEvents: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const liveQueue = yield* Queue.bounded<
            Extract<ProjectAgentStreamEvent, { readonly type: "work-item-upserted" }>,
            Cause.Done
          >(256);
          // Same explicit subscription as streamEvents: Stream.fromPubSub does not deliver here.
          const subscription = yield* PubSub.subscribe(events);
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter(
              (
                event,
              ): event is Extract<
                ProjectAgentStreamEvent,
                { readonly type: "work-item-upserted" }
              > => event.type === "work-item-upserted",
            ),
            Stream.runIntoQueue(liveQueue),
            Effect.forkScoped,
          );
          return Stream.fromQueue(liveQueue);
        }),
      ),
  };

  return impl satisfies ProjectAgentServiceShape;
});

export const ProjectAgentServiceLive = Layer.effect(
  ProjectAgentService,
  makeProjectAgentService.pipe(
    Effect.map((service) =>
      isServerGroupsEnabled() ? service : gateProjectAgentServiceForStable(service),
    ),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectionTurnRepositoryLive,
      ProviderRuntimeEventRepositoryLive,
      OrchestrationEventStoreLive,
      ProjectionThreadMessageRepositoryLive,
      ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntimeRepositoryLive)),
    ),
  ),
);
