import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_PROJECT_AGENT_LIMITS,
  NEW_HUB_MAX_CONCURRENT_WORKERS,
  PROVIDER_DISPLAY_NAMES,
  type AutomationId,
  type LibraryEntry,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type ProjectActivity,
  type ProjectAgentConfig,
  type ProjectAgentDeleteGroupResult,
  type ProjectAgentGroupThreadEntry,
  type ProjectAgentOverview,
  type ProjectAgentStreamEvent,
  type ProjectDocumentRevision,
  type ProjectId,
  type ThreadId,
} from "@qooqi/contracts";
import { groupThreadStateLabel, resolveGroupThreadState } from "@qooqi/shared/groupThreadState";
import {
  INITIAL_PROJECT_DIGEST_SUMMARY,
  normalizeProjectDocumentPath,
} from "@qooqi/shared/projectAgent";
import { isOrdinaryProjectRow } from "@qooqi/shared/projectContainers";
import { resolveThreadWorkspaceCwd } from "@qooqi/shared/threadEnvironment";
import { Effect, Equal, Option } from "effect";

import type { AutomationServiceShape } from "../automation/Services/AutomationService.ts";
import type { ServerConfigShape } from "../config.ts";
import type { GitCoreShape } from "../git/Services/GitCore.ts";
import { cleanupGroupWorkspaceRoot } from "../groupWorkspaceScaffold.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { HubWorkRepositoryShape } from "../persistence/Services/HubWorkRepository.ts";
import type { ProjectAgentRepositoryShape } from "../persistence/Services/ProjectAgentRepository.ts";
import type { ProjectionThreadRepositoryShape } from "../persistence/Services/ProjectionThreads.ts";
import { providerDisabledSettingsMessage } from "../provider/enabledProviderAdapter.ts";
import type { ProviderHealthShape } from "../provider/Services/ProviderHealth.ts";
import type { ServerSettingsShape } from "../serverSettings.ts";
import { isContainedPath } from "../workspace/realPathContainment.ts";
import { LibraryError, ProjectAgentServiceError } from "./Errors.ts";
import {
  coordinatorWelcomeDisplayName,
  coordinatorWelcomeMessageId,
  coordinatorWelcomeText,
} from "./groupCoordinatorHost.ts";
import {
  commitLibraryChange,
  pushLibraryIfConfigured,
  withLibraryQueue,
  withLibraryQueues,
  withLibraryRootLock,
} from "./libraryGit.ts";
import {
  assertLibraryRootLocation,
  ensureLibraryRepo,
  listLibraryEntries,
  moveLibraryRoot,
  normalizeLibraryRelativePath,
  resolveLibraryRoot,
  resolveLibraryWriteTarget,
} from "./libraryStore.ts";
import {
  hashDocumentContent,
  materializeDocumentPath,
  projectContextRoot,
} from "./materializer.ts";
import { memoryNoteBody, memoryNotesOverlap, normalizeMemoryNote } from "./memoryNotes.ts";
import {
  canConfigureProject,
  isCoordinatorPrincipal,
  isUserPrincipal,
  type ProjectAgentPrincipal,
} from "./principal.ts";
import {
  branded,
  copyLibrarySourceTree,
  fail,
  GROUP_MEMORY_NOTE_PATTERN,
  isoNow,
  LibraryAddTooLargeError,
  memoryNoteSummary,
  sanitizeMemoryTitle,
  SEED_DOCUMENTS,
  slugifyMemoryTitle,
  toServiceError,
} from "./projectAgentServiceHelpers.ts";
import { PROJECT_BOT_HEARTBEAT_PROMPT } from "./projectBotPlaybook.ts";
import type { ProjectAgentServiceShape } from "./Services/ProjectAgentService.ts";

export interface ProjectAgentGroupAndLibraryOpsDeps {
  readonly repository: ProjectAgentRepositoryShape;
  readonly hubWorkRepository: Option.Option<HubWorkRepositoryShape>;
  readonly snapshotQuery: ProjectionSnapshotQueryShape;
  readonly projectionThreads: ProjectionThreadRepositoryShape;
  readonly orchestrationEngine: OrchestrationEngineShape;
  readonly automationService: AutomationServiceShape;
  readonly serverConfig: ServerConfigShape;
  readonly serverSettingsService: ServerSettingsShape;
  readonly providerHealth: ProviderHealthShape;
  readonly git: GitCoreShape;
  readonly publish: (event: ProjectAgentStreamEvent) => Effect.Effect<void>;
  readonly withProjectLock: <A, E, R>(
    projectId: ProjectId,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly resolveGroupCoordinatorProject: (
    projectId: ProjectId,
  ) => Effect.Effect<OrchestrationProjectShell, ProjectAgentServiceError>;
  readonly requireConfig: (
    projectId: ProjectId,
  ) => Effect.Effect<ProjectAgentConfig, ProjectAgentServiceError>;
  readonly requireProjectAccess: (
    principal: ProjectAgentPrincipal,
    projectId: ProjectId,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly appendActivity: (
    input: Omit<ProjectActivity, "id" | "sequence">,
  ) => Effect.Effect<ProjectActivity, ProjectAgentServiceError>;
  readonly writeSeedDocument: (
    projectId: ProjectId,
    logicalPath: string,
    content: string,
    authorKind: ProjectDocumentRevision["authorKind"],
  ) => Effect.Effect<ProjectDocumentRevision, ProjectAgentServiceError>;
  readonly upsertSystemDocument: (input: {
    readonly projectId: ProjectId;
    readonly logicalPath: string;
    readonly content: string;
    readonly sources?: ProjectDocumentRevision["sources"];
    readonly authorThreadId?: ThreadId | null;
    readonly ensureMirror?: boolean;
  }) => Effect.Effect<ProjectDocumentRevision | undefined, ProjectAgentServiceError>;
  readonly ensureProjectBotPlaybook: (
    projectId: ProjectId,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly ensureProjectBotHeartbeat: (
    config: ProjectAgentConfig,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly resolveGroupLibraryRoot: (projectId: ProjectId) => Effect.Effect<
    {
      readonly root: string;
      readonly agentConfig: ProjectAgentConfig | null;
      readonly libraryIsManaged: boolean;
    },
    ProjectAgentServiceError
  >;
  readonly updateMemoryIndex: (input: {
    readonly projectId: ProjectId;
    readonly logicalPath: string;
    readonly title: string;
    readonly summary: string | null;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly replayReceipt: <A>(
    requestId: string,
    projectId: ProjectId,
    decode: (json: string) => A,
  ) => Effect.Effect<A | null, ProjectAgentServiceError>;
  readonly storeReceipt: (
    requestId: string,
    projectId: ProjectId,
    operation: string,
    result: unknown,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly indexProjectThreads: (
    projectId: ProjectId,
  ) => Effect.Effect<
    { readonly summarizedThreadCount: number; readonly pendingThreadCount: number },
    ProjectAgentServiceError
  >;
  readonly buildOverview: (
    projectId: ProjectId,
    principal?: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly assignedWorkerThreadIds: (
    projectId: ProjectId,
  ) => Effect.Effect<Set<ThreadId>, ProjectAgentServiceError>;
}

export function createProjectAgentGroupAndLibraryOps(deps: ProjectAgentGroupAndLibraryOpsDeps) {
  let processPendingWakesHandler: ProjectAgentServiceShape["processPendingWakes"] = () =>
    Effect.void;
  const bindProcessPendingWakes = (fn: ProjectAgentServiceShape["processPendingWakes"]): void => {
    processPendingWakesHandler = fn;
  };

  const requireOrdinaryRepoProject = (projectId: ProjectId) =>
    deps.snapshotQuery.getProjectShellById(projectId).pipe(
      Effect.mapError(toServiceError("Failed to load project.")),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(fail(`Project "${projectId}" was not found.`, "not-found")),
          onSome: (project) => {
            const ordinary = isOrdinaryProjectRow({
              projectTitle: project.title,
              projectWorkspaceRoot: project.workspaceRoot,
              projectKind: project.kind,
              paths: {
                homeDir: deps.serverConfig.homeDir,
                chatWorkspaceRoot: deps.serverConfig.chatWorkspaceRoot,
              },
            });
            return ordinary
              ? Effect.succeed(project)
              : Effect.fail(
                  fail("Only ordinary repositories can be linked to a hub.", "forbidden"),
                );
          },
        }),
      ),
    );

  const assertAbsoluteLibraryPath = (value: string) => {
    if (!path.isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
      return Effect.fail(
        fail("libraryPath must be an absolute path without '..' segments.", "invalid"),
      );
    }
    return Effect.void;
  };

  const createCoordinatorThread = (input: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly modelSelection: ProjectAgentConfig["coordinatorModelSelection"];
  }) =>
    Effect.gen(function* () {
      const threadId = branded.thread();
      const command: OrchestrationCommand = {
        type: "thread.create",
        commandId: branded.command(),
        threadId,
        projectId: input.projectId,
        title: input.title,
        modelSelection: input.modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        envMode: "local",
        branch: null,
        worktreePath: null,
        createdAt: isoNow(),
      };
      yield* deps.orchestrationEngine
        .dispatch(command)
        .pipe(Effect.mapError(toServiceError("Failed to create coordinator thread.")));
      return threadId;
    });

  const pushLibraryInBackground = (
    root: string,
    agentConfig: {
      readonly libraryRemoteUrl?: string | undefined;
      readonly libraryPushOnChange?: boolean | undefined;
    } | null,
  ) =>
    Effect.forkDetach(
      withLibraryQueue(
        root,
        pushLibraryIfConfigured({
          git: deps.git,
          root,
          libraryRemoteUrl: agentConfig?.libraryRemoteUrl,
          libraryPushOnChange: agentConfig?.libraryPushOnChange,
        }),
      ),
    );

  const readGroupMemoryNoteRevisions = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const heads = yield* deps.repository
        .listDocumentHeads(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to list hub memory.")));
      const paths = heads
        .map((head) => head.logicalPath)
        .filter((logicalPath) => GROUP_MEMORY_NOTE_PATTERN.test(logicalPath));
      if (paths.length === 0) {
        return [] as ReadonlyArray<ProjectDocumentRevision>;
      }
      return yield* deps.repository
        .readDocumentRevisions({ projectId, logicalPaths: paths })
        .pipe(Effect.mapError(toServiceError("Failed to read hub memory.")));
    });

  // Sources must lie in the caller workspace; nested symlinks are never dereferenced, a top-level link outside fails the realpath pair.
  const resolveLibraryCallerSource = (principal: ProjectAgentPrincipal, sourcePath: string) =>
    Effect.gen(function* () {
      if (principal.kind === "user") {
        return yield* Effect.fail(
          fail("The library add tool runs from a hub thread or the coordinator.", "forbidden"),
        );
      }
      const shell = yield* deps.snapshotQuery
        .getThreadShellById(principal.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to load calling thread.")));
      if (Option.isNone(shell)) {
        return yield* Effect.fail(fail("Calling thread was not found.", "not-found"));
      }
      const project = yield* deps.snapshotQuery
        .getProjectShellById(shell.value.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load calling project.")));
      const workspaceRoot = resolveThreadWorkspaceCwd({
        projectCwd: Option.isSome(project) ? project.value.workspaceRoot : null,
        envMode: shell.value.envMode,
        worktreePath: shell.value.worktreePath,
        workingDirectory: shell.value.workingDirectory,
      });
      if (workspaceRoot === null) {
        return yield* Effect.fail(fail("The calling thread has no workspace yet.", "invalid"));
      }
      const candidate = path.isAbsolute(sourcePath)
        ? path.normalize(sourcePath)
        : path.resolve(workspaceRoot, sourcePath);
      const resolved = yield* Effect.tryPromise({
        try: async () => {
          const [realRoot, realTarget] = await Promise.all([
            fs.realpath(workspaceRoot),
            fs.realpath(candidate),
          ]);
          return { realRoot, realTarget };
        },
        catch: () =>
          fail(`Library source "${sourcePath}" was not found in the workspace.`, "not-found"),
      });
      if (!isContainedPath(resolved.realRoot, resolved.realTarget)) {
        return yield* Effect.fail(
          fail(
            `Library source "${sourcePath}" must stay inside the calling thread's workspace.`,
            "forbidden",
          ),
        );
      }
      const relative = path.relative(resolved.realRoot, resolved.realTarget);
      if (relative === "") {
        return yield* Effect.fail(
          fail("Choose a file or folder inside the workspace, not the workspace root.", "invalid"),
        );
      }
      if (relative.split(path.sep).some((segment) => segment.toLowerCase() === ".git")) {
        return yield* Effect.fail(
          fail(`Library source "${sourcePath}" cannot address repository metadata.`, "forbidden"),
        );
      }
      return { source: resolved.realTarget, threadTitle: shell.value.title };
    });

  const listGroupThreadShells = (input: {
    readonly projectId: ProjectId;
    readonly coordinatorThreadId: ThreadId | null;
  }) =>
    Effect.gen(function* () {
      const index = yield* deps.repository
        .listThreadIndex(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load hub threads.")));
      const groupThreads = yield* deps.projectionThreads
        .listByProjectId({ projectId: input.projectId })
        .pipe(Effect.mapError(toServiceError("Failed to load hub threads.")));
      const tasks = yield* deps.repository
        .listTasks({ projectId: input.projectId, includeArchived: true, limit: 500 })
        .pipe(Effect.mapError(toServiceError("Failed to load hub tasks.")));
      const workers = yield* deps.repository
        .listManagedWorkers(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load managed workers.")));
      const ids = new Set<ThreadId>();
      for (const thread of groupThreads) {
        if (thread.deletedAt === null && thread.threadId !== input.coordinatorThreadId) {
          ids.add(thread.threadId);
        }
      }
      for (const entry of index) {
        if (entry.threadId !== input.coordinatorThreadId) ids.add(entry.threadId);
      }
      for (const task of tasks) {
        if (task.assignedThreadId && task.assignedThreadId !== input.coordinatorThreadId) {
          ids.add(task.assignedThreadId);
        }
      }
      for (const worker of workers) {
        if (worker.threadId !== input.coordinatorThreadId) ids.add(worker.threadId);
      }
      const shells = yield* deps.snapshotQuery
        .getThreadShellsByIds([...ids])
        .pipe(Effect.mapError(toServiceError("Failed to load hub threads.")));
      return { index, tasks, shells };
    });

  const archiveMembershipKey = (id: ProjectId, at: string) =>
    "hub-archive-members:" +
    createHash("sha256")
      .update(JSON.stringify([id, at]))
      .digest("hex");

  const dispatchGroupThreadCommand = (
    threadIds: ReadonlyArray<ThreadId>,
    type: "thread.turn.interrupt" | "thread.archive" | "thread.unarchive" | "thread.delete",
    options?: { readonly stopOnError?: boolean },
  ) =>
    Effect.forEach(
      threadIds,
      (threadId) => {
        const dispatch = deps.orchestrationEngine.dispatch({
          type,
          commandId: branded.command(),
          threadId,
          createdAt: isoNow(),
        } as OrchestrationCommand);
        return options?.stopOnError === true
          ? dispatch.pipe(Effect.mapError(toServiceError("Failed to update hub threads.")))
          : dispatch.pipe(Effect.catch(() => Effect.void));
      },
      { discard: true },
    );

  const disableGroupAutomations = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const listed = yield* deps.automationService
        .list({ projectId })
        .pipe(Effect.mapError(toServiceError("Failed to load hub automations.")));
      const enabledIds = listed.definitions
        .filter((definition) => definition.enabled && definition.archivedAt === null)
        .map((definition) => definition.id);
      for (const id of enabledIds) {
        yield* deps.automationService
          .update({ id, enabled: false })
          .pipe(Effect.catch(() => Effect.void));
      }
      return enabledIds;
    });

  const restoreGroupAutomations = (automationIds: ReadonlyArray<AutomationId>) =>
    Effect.forEach(
      automationIds,
      (id) =>
        deps.automationService.update({ id, enabled: true }).pipe(Effect.catch(() => Effect.void)),
      { discard: true },
    );

  const libraryPathExists = (target: string) =>
    Effect.tryPromise({
      try: async () => {
        await fs.access(target);
        return true;
      },
      catch: () => "unreachable",
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  // Group delete moves the library to the OS trash, never rm -rf, and never touches a custom libraryPath.
  const moveLibraryToTrash = (root: string) =>
    Effect.tryPromise({
      try: async () => {
        const platform = os.platform();
        const home = os.homedir();
        const trashDir =
          deps.serverConfig.trashDir ??
          (platform === "darwin"
            ? path.join(home, ".Trash")
            : platform === "win32"
              ? null
              : path.join(home, ".local", "share", "Trash", "files"));
        if (trashDir === null) return false;
        await fs.mkdir(trashDir, { recursive: true });
        const target = path.join(trashDir, `${path.basename(root)}-${randomUUID().slice(0, 8)}`);
        await fs.rename(root, target);
        return true;
      },
      catch: () => "unreachable",
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const requireUserLifecycleAction = (action: string, principal: ProjectAgentPrincipal) =>
    isUserPrincipal(principal)
      ? Effect.void
      : Effect.fail(fail(`${action} is a user action.`, "forbidden"));

  const importCoordinatorGreeting = (input: {
    readonly threadId: ThreadId;
    readonly userDisplayName?: string | undefined;
    readonly greeting?: string | undefined;
  }) =>
    Effect.gen(function* () {
      const messageId = coordinatorWelcomeMessageId(input.threadId);
      const detail = yield* deps.snapshotQuery
        .getThreadDetailById(input.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to load coordinator thread.")));
      const alreadyImported =
        Option.isSome(detail) && detail.value.messages.some((message) => message.id === messageId);
      if (alreadyImported) return;
      const greetingAt = isoNow();
      const welcomeName = coordinatorWelcomeDisplayName({
        userDisplayName: input.userDisplayName,
        homeDir: deps.serverConfig.homeDir,
      });
      yield* deps.orchestrationEngine
        .dispatch({
          type: "thread.messages.import",
          commandId: branded.command(),
          threadId: input.threadId,
          messages: [
            {
              messageId,
              role: "assistant",
              text: input.greeting ?? coordinatorWelcomeText(welcomeName),
              createdAt: greetingAt,
              updatedAt: greetingAt,
            },
          ],
          createdAt: greetingAt,
        })
        .pipe(Effect.mapError(toServiceError("Failed to persist the coordinator greeting.")));
    });

  const linkProjectIntoGroup = (input: {
    readonly requestId: string;
    readonly projectId: ProjectId;
    readonly linkedProjectId: ProjectId;
    readonly actorKind: "user" | "coordinator";
    readonly actorThreadId: ThreadId | null;
  }) =>
    Effect.gen(function* () {
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as ProjectAgentOverview,
      );
      if (existingReceipt) return existingReceipt;
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      if (input.linkedProjectId === input.projectId) {
        return yield* Effect.fail(fail("A hub cannot link to itself.", "invalid"));
      }
      const linked = yield* requireOrdinaryRepoProject(input.linkedProjectId);
      const currentIds = yield* deps.repository
        .listLinkedProjectIds(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to list linked repositories.")));
      if (!currentIds.includes(input.linkedProjectId)) {
        yield* deps.repository
          .linkProject({
            projectId: input.projectId,
            linkedProjectId: input.linkedProjectId,
            createdAt: isoNow(),
          })
          .pipe(Effect.mapError(toServiceError("Failed to link repository.")));
        yield* deps.appendActivity({
          projectId: input.projectId,
          kind: "config-updated",
          actorKind: input.actorKind,
          actorThreadId: input.actorThreadId,
          goalId: null,
          taskId: null,
          source: null,
          summary: `Linked repository ${linked.title}`,
          createdAt: isoNow(),
        });
      }
      // Linking succeeds for a not-yet-configured group (continue-as-group links before onboarding); only the config publish waits.
      const config = yield* deps.repository
        .getConfig(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load project coordinator.")))
        .pipe(Effect.map(Option.getOrNull));
      if (config !== null) {
        yield* deps.publish({ type: "config-upserted", config });
      }
      const overview = yield* deps.buildOverview(input.projectId);
      yield* deps.storeReceipt(input.requestId, input.projectId, "linkProject", overview);
      return overview;
    });

  const configure: ProjectAgentServiceShape["configure"] = (input, principal, options) =>
    // Serialized per project: concurrent first configures would create orphan coordinator threads, and retries must reuse partial work.
    deps.withProjectLock(
      input.projectId,
      Effect.gen(function* () {
        if (!canConfigureProject(principal)) {
          return yield* Effect.fail(
            fail("Only the user can configure Project Coordinator.", "forbidden"),
          );
        }
        const existingReceipt = yield* deps.replayReceipt(
          input.requestId,
          input.projectId,
          (json) => JSON.parse(json) as ProjectAgentOverview,
        );
        if (existingReceipt) return existingReceipt;
        const project = yield* deps.resolveGroupCoordinatorProject(input.projectId);
        const existing = yield* deps.repository
          .getConfig(input.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to load project coordinator.")));
        // The stored selection is the rebind signal; saving an unusable provider would tear the session down and wedge heartbeats, so reject the save.
        const requestedProvider = input.coordinatorModelSelection.provider;
        const providerSettings = yield* deps.serverSettingsService.getSettings.pipe(
          Effect.mapError(toServiceError("Failed to read provider settings.")),
        );
        if (!providerSettings.providers[requestedProvider].enabled) {
          return yield* Effect.fail(
            fail(providerDisabledSettingsMessage(requestedProvider), "invalid"),
          );
        }
        const providerStatus = (yield* deps.providerHealth.getStatuses.pipe(
          Effect.mapError(toServiceError("Failed to read provider status.")),
        )).find((entry) => entry.provider === requestedProvider);
        if (providerStatus !== undefined && !providerStatus.available) {
          return yield* Effect.fail(
            fail(
              providerStatus.message ??
                `${PROVIDER_DISPLAY_NAMES[requestedProvider]} is not installed or not on PATH.`,
              "invalid",
            ),
          );
        }
        const now = isoNow();
        const coordinatorName = input.coordinatorName ?? project.title;
        let coordinatorThreadId: ThreadId;
        let automationId: ProjectAgentConfig["automationId"];
        let revision = 1;
        if (Option.isSome(existing)) {
          if (
            input.expectedRevision !== undefined &&
            input.expectedRevision !== existing.value.revision
          ) {
            return yield* Effect.fail(
              fail("Coordinator settings changed. Reload and retry.", "conflict"),
            );
          }
          coordinatorThreadId = existing.value.coordinatorThreadId;
          automationId = existing.value.automationId;
          revision = existing.value.revision + 1;
        } else {
          automationId = null;
          const threads = yield* deps.projectionThreads
            .listByProjectId({ projectId: input.projectId })
            .pipe(Effect.mapError(toServiceError("Failed to list project threads.")));
          const reusable = threads.find(
            (thread) =>
              thread.deletedAt === null &&
              (thread.title === coordinatorName || thread.title === `${project.title} Coordinator`),
          );
          coordinatorThreadId =
            reusable?.threadId ??
            (yield* createCoordinatorThread({
              projectId: input.projectId,
              title: coordinatorName,
              modelSelection: input.coordinatorModelSelection,
            }));
        }
        if (!automationId) {
          const listed = yield* deps.automationService
            .list({ projectId: input.projectId })
            .pipe(Effect.mapError(toServiceError("Failed to load project heartbeat.")));
          automationId =
            listed.definitions.find(
              (definition) =>
                definition.mode === "heartbeat" &&
                definition.schedule.type === "project-event" &&
                definition.sourceThreadId === coordinatorThreadId,
            )?.id ?? null;
        }
        const existingConfig = Option.isSome(existing) ? existing.value : null;
        if (input.libraryPath !== undefined && input.libraryPath !== null) {
          yield* assertAbsoluteLibraryPath(input.libraryPath);
        }
        const config: ProjectAgentConfig = {
          projectId: input.projectId,
          coordinatorThreadId,
          coordinatorName,
          coordinatorModelSelection: input.coordinatorModelSelection,
          ...(input.coordinatorProviderOptions
            ? { coordinatorProviderOptions: input.coordinatorProviderOptions }
            : existingConfig?.coordinatorProviderOptions
              ? { coordinatorProviderOptions: existingConfig.coordinatorProviderOptions }
              : {}),
          ...(input.workerRouting
            ? { workerRouting: input.workerRouting }
            : existingConfig?.workerRouting
              ? { workerRouting: existingConfig.workerRouting }
              : {}),
          limits: input.limits ??
            existingConfig?.limits ?? {
              ...DEFAULT_PROJECT_AGENT_LIMITS,
              maxConcurrentWorkers: NEW_HUB_MAX_CONCURRENT_WORKERS,
            },
          captureEnabled: input.captureEnabled ?? existingConfig?.captureEnabled ?? true,
          enabled: true,
          automationId,
          revision,
          createdAt: existingConfig?.createdAt ?? now,
          updatedAt: now,
          disabledAt: null,
          ...(input.goal !== undefined
            ? { goal: input.goal }
            : existingConfig?.goal
              ? { goal: existingConfig.goal }
              : {}),
          ...(input.icon === null
            ? {}
            : input.icon !== undefined
              ? { icon: input.icon }
              : existingConfig?.icon
                ? { icon: existingConfig.icon }
                : {}),
          ...(input.coordinatorIcon === null
            ? {}
            : input.coordinatorIcon !== undefined
              ? { coordinatorIcon: input.coordinatorIcon }
              : existingConfig?.coordinatorIcon
                ? { coordinatorIcon: existingConfig.coordinatorIcon }
                : {}),
          ...(input.coordinatorColor === null
            ? {}
            : input.coordinatorColor !== undefined
              ? { coordinatorColor: input.coordinatorColor }
              : existingConfig?.coordinatorColor
                ? { coordinatorColor: existingConfig.coordinatorColor }
                : {}),
          autoMemoryEnabled: input.autoMemoryEnabled ?? existingConfig?.autoMemoryEnabled ?? false,
          linkedProjectIds: existingConfig?.linkedProjectIds ?? [],
          ...(input.libraryPath === null
            ? {}
            : input.libraryPath !== undefined
              ? { libraryPath: input.libraryPath }
              : existingConfig?.libraryPath
                ? { libraryPath: existingConfig.libraryPath }
                : {}),
          ...(input.libraryRemoteUrl === null
            ? {}
            : input.libraryRemoteUrl !== undefined
              ? { libraryRemoteUrl: input.libraryRemoteUrl }
              : existingConfig?.libraryRemoteUrl
                ? { libraryRemoteUrl: existingConfig.libraryRemoteUrl }
                : {}),
          libraryPushOnChange:
            input.libraryPushOnChange ?? existingConfig?.libraryPushOnChange ?? false,
          pausedAt: existingConfig?.pausedAt ?? null,
          archivedAt: existingConfig?.archivedAt ?? null,
          pausedAutomationIds: existingConfig?.pausedAutomationIds ?? [],
        };
        const expectedConfigRevision = Option.isSome(existing) ? existing.value.revision : null;
        // Persist the config inside the same root lock so a concurrent upload cannot write mid-copy or resolve a stale root.
        const saved = yield* input.libraryPath !== undefined &&
        input.libraryPath !== existingConfig?.libraryPath
          ? withLibraryRootLock(
              input.projectId,
              Effect.gen(function* () {
                const previousRoot = yield* resolveLibraryRoot({
                  stateDir: deps.serverConfig.stateDir,
                  projectId: input.projectId,
                  libraryPath: existingConfig?.libraryPath,
                }).pipe(Effect.mapError(toServiceError("Failed to resolve the current library.")));
                const nextRoot = yield* resolveLibraryRoot({
                  stateDir: deps.serverConfig.stateDir,
                  projectId: input.projectId,
                  libraryPath: input.libraryPath ?? undefined,
                }).pipe(Effect.mapError(toServiceError("Failed to resolve the new library.")));
                yield* assertLibraryRootLocation({
                  root: nextRoot,
                  stateDir: deps.serverConfig.stateDir,
                  groupsWorkspaceRoot: deps.serverConfig.groupsWorkspaceRoot,
                  studioWorkspaceRoot: deps.serverConfig.studioWorkspaceRoot,
                  isCustomPath: true,
                  projectId: input.projectId,
                }).pipe(
                  Effect.mapError(toServiceError("Failed to validate the new library path.")),
                );
                // Take queues in sorted order: equal keys collapse to one acquisition (locks are not re-entrant) and opposite moves cannot deadlock.
                const moveResult = yield* withLibraryQueues(
                  [previousRoot, nextRoot],
                  moveLibraryRoot({
                    fromRoot: previousRoot,
                    toRoot: nextRoot,
                    projectId: input.projectId,
                  }),
                ).pipe(
                  Effect.mapError((cause) =>
                    fail(`Could not move the hub library: ${cause.message}`, "invalid"),
                  ),
                );
                if (moveResult.moved) {
                  yield* Effect.logInfo(
                    `moved the hub library from ${previousRoot} to ${nextRoot}`,
                  );
                }
                return yield* deps.repository
                  .saveConfig(config, expectedConfigRevision)
                  .pipe(
                    Effect.mapError(toServiceError("Failed to save coordinator configuration.")),
                  );
              }),
            )
          : deps.repository
              .saveConfig(config, expectedConfigRevision)
              .pipe(Effect.mapError(toServiceError("Failed to save coordinator configuration.")));
        const documentHeads = yield* deps.repository
          .listDocumentHeads(input.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to list project documents.")));
        if (documentHeads.length === 0) {
          for (const seed of SEED_DOCUMENTS) {
            const content =
              seed.path === "instructions.md" && input.importedInstructions?.trim()
                ? input.importedInstructions
                : seed.content;
            yield* deps.writeSeedDocument(input.projectId, seed.path, content, "system");
          }
          if (input.importedInstructions?.trim()) {
            yield* deps.appendActivity({
              projectId: input.projectId,
              kind: "document-written",
              actorKind: "user",
              actorThreadId: null,
              goalId: null,
              taskId: null,
              source: { path: "instructions.md" },
              summary:
                "Imported existing project instructions without overwriting newer server content.",
              createdAt: now,
            });
          }
          const coverage = yield* deps.indexProjectThreads(input.projectId);
          yield* deps.repository
            .saveDigest({
              projectId: input.projectId,
              summary: INITIAL_PROJECT_DIGEST_SUMMARY,
              focusItems: [],
              coverageFromSequence: 0,
              coverageToSequence: 0,
              historicalCoverage: coverage.pendingThreadCount > 0 ? "partial" : "none",
              summarizedThreadCount: coverage.summarizedThreadCount,
              pendingThreadCount: coverage.pendingThreadCount,
              generationState: "idle",
              generatedAt: now,
              lastGoodAt: now,
              lastError: null,
            })
            .pipe(Effect.mapError(toServiceError("Failed to store initial digest.")));
        }
        yield* importCoordinatorGreeting({
          threadId: coordinatorThreadId,
          userDisplayName: input.userDisplayName,
          greeting: input.greeting,
        });
        if (!saved.automationId) {
          const automation = yield* deps.automationService
            .createProjectManaged({
              projectId: input.projectId,
              sourceThreadId: coordinatorThreadId,
              name: `${coordinatorName} events`,
              prompt: PROJECT_BOT_HEARTBEAT_PROMPT,
              schedule: { type: "project-event", projectId: input.projectId },
              enabled: true,
              modelSelection: input.coordinatorModelSelection,
              mode: "heartbeat",
              targetThreadId: coordinatorThreadId,
              stopOnError: true,
            })
            .pipe(Effect.mapError(toServiceError("Failed to create project-event automation.")));
          const withAutomation: ProjectAgentConfig = {
            ...saved,
            automationId: automation.id,
            revision: saved.revision + 1,
            updatedAt: isoNow(),
          };
          yield* deps.repository
            .saveConfig(withAutomation, saved.revision)
            .pipe(Effect.mapError(toServiceError("Failed to link project automation.")));
        }
        yield* deps.ensureProjectBotPlaybook(input.projectId);
        const latestConfig = yield* deps.requireConfig(input.projectId);
        const coordinatorModelChanged =
          Option.isSome(existing) &&
          !Equal.equals(existing.value.coordinatorModelSelection, input.coordinatorModelSelection);
        if (coordinatorModelChanged) {
          // Divergence from the bound session triggers the rebind; do not dispatch thread.session.stop, it clears bootstraps and the transcript carry.
          yield* deps.orchestrationEngine
            .dispatch({
              type: "thread.meta.update",
              commandId: branded.command(),
              threadId: coordinatorThreadId,
              modelSelection: input.coordinatorModelSelection,
              createdAt: now,
            } as OrchestrationCommand)
            .pipe(Effect.catch(() => Effect.void));
          if (latestConfig.automationId !== null) {
            yield* deps.automationService
              .update({
                id: latestConfig.automationId,
                modelSelection: input.coordinatorModelSelection,
              })
              .pipe(Effect.catch(() => Effect.void));
          }
          const previousModel = existing.value.coordinatorModelSelection;
          const followers = yield* deps.automationService
            .list({ projectId: input.projectId, includeArchived: false })
            .pipe(
              Effect.map((result) =>
                result.definitions.filter(
                  (definition) =>
                    definition.id !== latestConfig.automationId &&
                    definition.mode === "heartbeat" &&
                    definition.targetThreadId === coordinatorThreadId &&
                    Equal.equals(definition.modelSelection, previousModel),
                ),
              ),
              Effect.catch(() => Effect.succeed([])),
            );
          yield* Effect.forEach(
            followers,
            (definition) =>
              deps.automationService
                .update({ id: definition.id, modelSelection: input.coordinatorModelSelection })
                .pipe(Effect.catch(() => Effect.void)),
            { discard: true },
          );
          // With no worker threads, let the rebind wait for the next turn rather than spend one on an empty check-in.
          const watchesWorkers =
            (yield* deps
              .assignedWorkerThreadIds(input.projectId)
              .pipe(Effect.catch(() => Effect.succeed(new Set<ThreadId>())))).size > 0;
          if (
            options?.rebindOnNextTurn !== true &&
            watchesWorkers &&
            latestConfig.enabled &&
            latestConfig.pausedAt === null &&
            latestConfig.archivedAt === null &&
            latestConfig.automationId !== null
          ) {
            yield* deps.automationService
              .runNow({ automationId: latestConfig.automationId })
              .pipe(Effect.catch(() => Effect.void));
          }
        }
        yield* deps.ensureProjectBotHeartbeat(latestConfig).pipe(Effect.catch(() => Effect.void));
        yield* deps.publish({ type: "config-upserted", config: latestConfig });
        yield* deps.appendActivity({
          projectId: input.projectId,
          kind: "config-updated",
          actorKind: "user",
          actorThreadId: null,
          goalId: null,
          taskId: null,
          source: null,
          summary: Option.isSome(existing)
            ? "Updated Project Coordinator settings."
            : "Configured Project Coordinator.",
          createdAt: now,
        });
        const overview = yield* deps.buildOverview(input.projectId);
        yield* deps.storeReceipt(input.requestId, input.projectId, "configure", overview);
        return overview;
      }),
    );

  const linkProject: ProjectAgentServiceShape["linkProject"] = (input, principal) =>
    Effect.gen(function* () {
      if (!isUserPrincipal(principal)) {
        return yield* Effect.fail(fail("Linking a repository is a user action.", "forbidden"));
      }
      return yield* linkProjectIntoGroup({
        requestId: input.requestId,
        projectId: input.projectId,
        linkedProjectId: input.linkedProjectId,
        actorKind: "user",
        actorThreadId: null,
      });
    });

  const linkRepository: ProjectAgentServiceShape["linkRepository"] = (input, principal) =>
    Effect.gen(function* () {
      if (!isCoordinatorPrincipal(principal, input.projectId)) {
        return yield* Effect.fail(
          fail("Only the hub's coordinator can link a repository.", "forbidden"),
        );
      }
      const linkedProjectId = yield* Effect.gen(function* () {
        if (input.linkedProjectId !== undefined) return input.linkedProjectId;
        if (input.workspacePath === undefined) {
          return yield* Effect.fail(fail("Pass linkedProjectId or workspacePath.", "invalid"));
        }
        const project = yield* deps.snapshotQuery
          .getActiveProjectByWorkspaceRoot(path.resolve(input.workspacePath))
          .pipe(Effect.mapError(toServiceError("Failed to resolve workspacePath.")));
        if (Option.isNone(project)) {
          return yield* Effect.fail(
            fail(`No Qooqi project owns workspace "${input.workspacePath}".`, "not-found"),
          );
        }
        return project.value.id;
      });
      return yield* linkProjectIntoGroup({
        requestId: input.requestId,
        projectId: input.projectId,
        linkedProjectId,
        actorKind: "coordinator",
        actorThreadId: principal.kind === "user" ? null : principal.threadId,
      });
    });

  const remember: ProjectAgentServiceShape["remember"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      if (principal.kind === "user" || principal.kind === "unmanaged") {
        return yield* Effect.fail(
          fail("Only hub threads and the coordinator can save hub memory.", "forbidden"),
        );
      }
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as { path: string; updated: boolean; deduplicated: boolean },
      );
      if (existingReceipt) return existingReceipt;
      const note = input.note.trim();
      // Control characters in titles would inject fake index rows.
      const title =
        sanitizeMemoryTitle(input.title ?? "") || memoryNoteSummary(note).slice(0, 60) || "Note";
      const existing = yield* readGroupMemoryNoteRevisions(input.projectId);
      const wanted = normalizeMemoryNote(note);
      const duplicate = existing.find((revision) => {
        return memoryNotesOverlap(memoryNoteBody(revision.content), wanted);
      });
      if (duplicate) {
        const have = memoryNoteBody(duplicate.content);
        const extendsExisting = wanted !== have && wanted.includes(have);
        if (extendsExisting) {
          yield* deps.upsertSystemDocument({
            projectId: input.projectId,
            logicalPath: duplicate.logicalPath,
            content: `# ${title}\n\n${note}\n`,
            authorThreadId: principal.threadId,
          });
        }
        yield* deps.updateMemoryIndex({
          projectId: input.projectId,
          logicalPath: duplicate.logicalPath,
          title,
          summary: memoryNoteSummary(note),
        });
        const result = {
          path: duplicate.logicalPath,
          updated: extendsExisting,
          deduplicated: true,
        };
        yield* deps.storeReceipt(input.requestId, input.projectId, "remember", result);
        return result;
      }
      const existingPaths = new Set(existing.map((revision) => revision.logicalPath));
      const today = isoNow().slice(0, 10);
      const slug = slugifyMemoryTitle(title);
      let logicalPath = `memory/${today}-${slug}.md`;
      let counter = 2;
      while (existingPaths.has(logicalPath)) {
        logicalPath = `memory/${today}-${slug}-${counter}.md`;
        counter += 1;
      }
      const content = `# ${title}\n\n${note}\n`;
      yield* deps.upsertSystemDocument({
        projectId: input.projectId,
        logicalPath,
        content,
        authorThreadId: principal.threadId,
      });
      yield* deps.updateMemoryIndex({
        projectId: input.projectId,
        logicalPath,
        title,
        summary: memoryNoteSummary(note),
      });
      yield* deps.appendActivity({
        projectId: input.projectId,
        kind: "document-written",
        actorKind: principal.kind === "coordinator" ? "coordinator" : "worker",
        actorThreadId: principal.threadId,
        goalId: null,
        taskId: principal.kind === "worker" ? principal.taskId : null,
        source: null,
        summary: `Remembered: ${title}`,
        createdAt: isoNow(),
      });
      const result = { path: logicalPath, updated: true, deduplicated: false };
      yield* deps.storeReceipt(input.requestId, input.projectId, "remember", result);
      return result;
    });

  const forget: ProjectAgentServiceShape["forget"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      if (principal.kind === "user" || principal.kind === "unmanaged") {
        return yield* Effect.fail(
          fail("Only hub threads and the coordinator can remove hub memory.", "forbidden"),
        );
      }
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as { deleted: boolean },
      );
      if (existingReceipt) return existingReceipt;
      const logicalPath = yield* Effect.try({
        try: () => normalizeProjectDocumentPath(input.path),
        catch: () => fail(`Memory path "${input.path}" is not a valid document path.`, "invalid"),
      });
      if (!GROUP_MEMORY_NOTE_PATTERN.test(logicalPath)) {
        return yield* Effect.fail(
          fail(`Only hub memory notes (memory/<date>-<slug>.md) can be forgotten.`, "forbidden"),
        );
      }
      const head = yield* deps.repository
        .getDocumentHead(input.projectId, logicalPath)
        .pipe(Effect.mapError(toServiceError("Failed to load hub memory.")));
      if (Option.isNone(head)) {
        const result = { deleted: false };
        yield* deps.storeReceipt(input.requestId, input.projectId, "forget", result);
        return result;
      }
      yield* deps.repository
        .deleteDocument({ projectId: input.projectId, logicalPath })
        .pipe(Effect.mapError(toServiceError("Failed to remove hub memory.")));
      yield* Effect.tryPromise({
        try: () =>
          fs.rm(materializeDocumentPath(deps.serverConfig.stateDir, input.projectId, logicalPath), {
            force: true,
          }),
        catch: toServiceError("Failed to remove the memory mirror file."),
      });
      yield* deps.updateMemoryIndex({
        projectId: input.projectId,
        logicalPath,
        title: "",
        summary: null,
      });
      yield* deps.appendActivity({
        projectId: input.projectId,
        kind: "document-written",
        actorKind: principal.kind === "coordinator" ? "coordinator" : "worker",
        actorThreadId: principal.threadId,
        goalId: null,
        taskId: principal.kind === "worker" ? principal.taskId : null,
        source: null,
        summary: `Forgot memory ${logicalPath}`,
        createdAt: isoNow(),
      });
      const result = { deleted: true };
      yield* deps.storeReceipt(input.requestId, input.projectId, "forget", result);
      return result;
    });

  const libraryList: ProjectAgentServiceShape["libraryList"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      return yield* withLibraryRootLock(
        input.projectId,
        Effect.gen(function* () {
          const { root, libraryIsManaged } = yield* deps.resolveGroupLibraryRoot(input.projectId);
          const entries = yield* withLibraryQueue(
            root,
            Effect.gen(function* () {
              yield* ensureLibraryRepo(deps.git, root, input.projectId, {
                isManaged: libraryIsManaged,
              }).pipe(Effect.mapError(toServiceError("Failed to prepare the hub library.")));
              return yield* listLibraryEntries(root, input.relativePath).pipe(
                Effect.mapError(toServiceError("Failed to list the hub library.")),
              );
            }),
          );
          return { root, entries };
        }),
      );
    });

  const libraryAdd: ProjectAgentServiceShape["libraryAdd"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as { path: string; commitSha: string },
      );
      if (existingReceipt) return existingReceipt;
      return yield* withLibraryRootLock(
        input.projectId,
        Effect.gen(function* () {
          const { root, agentConfig, libraryIsManaged } = yield* deps.resolveGroupLibraryRoot(
            input.projectId,
          );
          const { result, threadTitle } = yield* withLibraryQueue(
            root,
            Effect.gen(function* () {
              // Re-resolve inside the lock: checking containment before it lets a swapped symlink redirect the copy.
              const caller = yield* resolveLibraryCallerSource(principal, input.sourcePath);
              yield* ensureLibraryRepo(deps.git, root, input.projectId, {
                isManaged: libraryIsManaged,
              }).pipe(Effect.mapError(toServiceError("Failed to prepare the hub library.")));
              yield* Effect.tryPromise({
                try: () => fs.lstat(caller.source),
                catch: () =>
                  fail(`Library source "${input.sourcePath}" was not found.`, "not-found"),
              });
              const baseName = path.basename(caller.source);
              const requested = yield* normalizeLibraryRelativePath(
                input.destinationPath ?? baseName,
              ).pipe(Effect.mapError(toServiceError("Failed to resolve the library destination.")));
              let relativePath = requested;
              const existingDest = yield* Effect.tryPromise({
                try: () => fs.stat(path.resolve(root, ...requested.split("/"))),
                catch: () => "missing",
              }).pipe(Effect.catch(() => Effect.succeed(null)));
              if (existingDest !== null && existingDest.isDirectory()) {
                relativePath = `${requested}/${baseName}`;
              }
              const target = yield* resolveLibraryWriteTarget(root, relativePath).pipe(
                Effect.mapError(toServiceError("Failed to resolve the library destination.")),
              );
              yield* Effect.tryPromise({
                try: () => copyLibrarySourceTree(caller.source, target),
                catch: (cause) =>
                  cause instanceof LibraryAddTooLargeError
                    ? fail(cause.message, "invalid")
                    : toServiceError("Failed to copy into the hub library.")(cause),
              });
              const { commitSha } = yield* commitLibraryChange(
                deps.git,
                root,
                `Add ${relativePath} from ${caller.threadTitle}`,
              ).pipe(Effect.mapError(toServiceError("Failed to commit the hub library.")));
              return {
                result: { path: relativePath, commitSha },
                threadTitle: caller.threadTitle,
              };
            }),
          );
          yield* pushLibraryInBackground(root, agentConfig);
          yield* deps.appendActivity({
            projectId: input.projectId,
            kind: "document-written",
            actorKind: principal.kind === "coordinator" ? "coordinator" : "worker",
            actorThreadId: principal.kind === "user" ? null : principal.threadId,
            goalId: null,
            taskId: principal.kind === "worker" ? principal.taskId : null,
            source: result.path.length <= 504 ? { path: `library/${result.path}` } : null,
            summary: `Added ${result.path} to the library from ${threadTitle}`,
            createdAt: isoNow(),
          });
          yield* deps.storeReceipt(input.requestId, input.projectId, "libraryAdd", result);
          return result;
        }),
      );
    });

  const listGroupThreads: ProjectAgentServiceShape["listGroupThreads"] = (input, principal) =>
    Effect.gen(function* () {
      if (!isCoordinatorPrincipal(principal, input.projectId)) {
        return yield* Effect.fail(
          fail("Only the hub's coordinator can list hub threads.", "forbidden"),
        );
      }
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      const config = yield* deps.requireConfig(input.projectId);
      const { index, tasks, shells } = yield* listGroupThreadShells({
        projectId: input.projectId,
        coordinatorThreadId: config.coordinatorThreadId,
      });
      const taskByThreadId = new Map(
        tasks
          .filter((task) => task.assignedThreadId !== null)
          .map((task) => [task.assignedThreadId!, task] as const),
      );
      const indexArchivedByThreadId = new Map(
        index.map((entry) => [entry.threadId, entry.archived] as const),
      );
      const workers = yield* deps.repository
        .listManagedWorkers(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load managed workers.")));
      const needsYouByThreadId = new Map(
        workers
          .filter((worker) => worker.needsYou)
          .map((worker) => [worker.threadId, true] as const),
      );
      const projectShells = yield* deps.snapshotQuery
        .getProjectShellsByIds([...new Set(shells.map((shell) => shell.projectId))])
        .pipe(Effect.mapError(toServiceError("Failed to load hub projects.")));
      const projectTitleById = new Map(projectShells.map((shell) => [shell.id, shell.title]));
      const rows: ProjectAgentGroupThreadEntry[] = shells.map((shell) => {
        const task = taskByThreadId.get(shell.id) ?? null;
        const state = resolveGroupThreadState({
          thread: {
            archivedAt: shell.archivedAt ?? null,
            hasPendingApprovals: shell.hasPendingApprovals,
            hasPendingUserInput: shell.hasPendingUserInput,
            needsYou: needsYouByThreadId.has(shell.id),
            session: shell.session,
            latestTurn: shell.latestTurn,
          },
          task: task ? { status: task.status, archivedAt: task.archivedAt } : null,
          indexArchived: indexArchivedByThreadId.get(shell.id) ?? false,
          pullRequest: shell.lastKnownPr
            ? { state: shell.lastKnownPr.state, isDraft: shell.lastKnownPr.isDraft }
            : null,
        });
        return {
          threadId: shell.id,
          title: shell.title,
          projectId: shell.projectId,
          projectTitle: projectTitleById.get(shell.projectId) ?? null,
          state,
          stateLabel: groupThreadStateLabel(state),
          taskId: task?.id ?? null,
          pullRequestUrl: shell.lastKnownPr?.url ?? null,
          pullRequestState: shell.lastKnownPr?.state ?? null,
          pullRequestIsDraft: shell.lastKnownPr?.isDraft,
          updatedAt: shell.updatedAt,
        };
      });
      const order: Record<string, number> = {
        waiting: 0,
        working: 1,
        review: 2,
        landing: 3,
        idle: 4,
        resolved: 5,
      };
      rows.sort(
        (left, right) =>
          (order[left.state] ?? 9) - (order[right.state] ?? 9) ||
          (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""),
      );
      return { threads: rows };
    });

  const pauseGroup: ProjectAgentServiceShape["pauseGroup"] = (input, principal) =>
    deps.withProjectLock(
      input.projectId,
      Effect.gen(function* () {
        yield* requireUserLifecycleAction("Pausing a hub", principal);
        const existingReceipt = yield* deps.replayReceipt(
          input.requestId,
          input.projectId,
          (json) => JSON.parse(json) as ProjectAgentOverview,
        );
        if (existingReceipt) return existingReceipt;
        yield* deps.resolveGroupCoordinatorProject(input.projectId);
        const config = yield* deps.requireConfig(input.projectId);
        if (config.pausedAt === null) {
          const disabledIds = yield* disableGroupAutomations(input.projectId);
          const now = isoNow();
          const saved = yield* deps.repository
            .saveConfig(
              {
                ...config,
                pausedAt: now,
                pausedAutomationIds: [
                  ...new Set([...(config.pausedAutomationIds ?? []), ...disabledIds]),
                ],
                revision: config.revision + 1,
                updatedAt: now,
              },
              config.revision,
            )
            .pipe(Effect.mapError(toServiceError("Failed to pause the hub.")));
          yield* deps.publish({ type: "config-upserted", config: saved });
          const { shells } = yield* listGroupThreadShells({
            projectId: input.projectId,
            coordinatorThreadId: config.coordinatorThreadId,
          });
          const liveThreadIds = shells
            .filter(
              (shell) =>
                shell.latestTurn?.state === "running" ||
                shell.session?.status === "running" ||
                shell.session?.status === "starting",
            )
            .map((shell) => shell.id);
          const coordinator = yield* deps.snapshotQuery
            .getThreadShellById(config.coordinatorThreadId)
            .pipe(Effect.catch(() => Effect.succeed(Option.none())));
          const coordinatorLive =
            Option.isSome(coordinator) && coordinator.value.latestTurn?.state === "running";
          yield* dispatchGroupThreadCommand(
            coordinatorLive ? [config.coordinatorThreadId, ...liveThreadIds] : liveThreadIds,
            "thread.turn.interrupt",
          );
          yield* deps.appendActivity({
            projectId: input.projectId,
            kind: "config-updated",
            actorKind: "user",
            actorThreadId: null,
            goalId: null,
            taskId: null,
            source: null,
            summary: "Paused hub.",
            createdAt: isoNow(),
          });
        }
        const overview = yield* deps.buildOverview(input.projectId);
        yield* deps.storeReceipt(input.requestId, input.projectId, "pauseGroup", overview);
        return overview;
      }),
    );

  const resumeGroup: ProjectAgentServiceShape["resumeGroup"] = (input, principal) =>
    Effect.gen(function* () {
      const overview = yield* deps.withProjectLock(
        input.projectId,
        Effect.gen(function* () {
          yield* requireUserLifecycleAction("Resuming a hub", principal);
          const existingReceipt = yield* deps.replayReceipt(
            input.requestId,
            input.projectId,
            (json) => JSON.parse(json) as ProjectAgentOverview,
          );
          if (existingReceipt) return existingReceipt;
          yield* deps.resolveGroupCoordinatorProject(input.projectId);
          const config = yield* deps.requireConfig(input.projectId);
          if (config.pausedAt !== null) {
            const restoreIds = config.pausedAutomationIds ?? [];
            yield* restoreGroupAutomations(restoreIds);
            const now = isoNow();
            const saved = yield* deps.repository
              .saveConfig(
                {
                  ...config,
                  pausedAt: null,
                  pausedAutomationIds: [],
                  revision: config.revision + 1,
                  updatedAt: now,
                },
                config.revision,
              )
              .pipe(Effect.mapError(toServiceError("Failed to resume the hub.")));
            yield* deps.publish({ type: "config-upserted", config: saved });
            yield* deps.appendActivity({
              projectId: input.projectId,
              kind: "config-updated",
              actorKind: "user",
              actorThreadId: null,
              goalId: null,
              taskId: null,
              source: null,
              summary: "Resumed hub.",
              createdAt: isoNow(),
            });
          }
          const next = yield* deps.buildOverview(input.projectId);
          yield* deps.storeReceipt(input.requestId, input.projectId, "resumeGroup", next);
          return next;
        }),
      );
      yield* processPendingWakesHandler(input.projectId).pipe(Effect.catch(() => Effect.void));
      return overview;
    });

  const archiveGroup: ProjectAgentServiceShape["archiveGroup"] = (input, principal) =>
    deps.withProjectLock(
      input.projectId,
      Effect.gen(function* () {
        yield* requireUserLifecycleAction("Archiving a hub", principal);
        const existingReceipt = yield* deps.replayReceipt(
          input.requestId,
          input.projectId,
          (json) => JSON.parse(json) as ProjectAgentOverview,
        );
        if (existingReceipt) return existingReceipt;
        yield* deps.resolveGroupCoordinatorProject(input.projectId);
        const config = yield* deps.requireConfig(input.projectId);
        if (config.archivedAt == null) {
          const { shells } = yield* listGroupThreadShells({
            projectId: input.projectId,
            coordinatorThreadId: config.coordinatorThreadId,
          });
          const members = shells
            .filter((shell) => shell.projectId === input.projectId && shell.archivedAt == null)
            .map((shell) => shell.id);
          const now = isoNow();
          yield* deps.storeReceipt(
            archiveMembershipKey(input.projectId, now),
            input.projectId,
            "hub-archive-members",
            members,
          );
          const disabledIds = yield* disableGroupAutomations(input.projectId);
          const saved = yield* deps.repository
            .saveConfig(
              {
                ...config,
                archivedAt: now,
                pausedAutomationIds: [
                  ...new Set([...(config.pausedAutomationIds ?? []), ...disabledIds]),
                ],
                revision: config.revision + 1,
                updatedAt: now,
              },
              config.revision,
            )
            .pipe(Effect.mapError(toServiceError("Failed to archive the hub.")));
          yield* deps.publish({ type: "config-upserted", config: saved });
          yield* dispatchGroupThreadCommand(
            [config.coordinatorThreadId, ...members],
            "thread.archive",
          );
          yield* deps.appendActivity({
            projectId: input.projectId,
            kind: "config-updated",
            actorKind: "user",
            actorThreadId: null,
            goalId: null,
            taskId: null,
            source: null,
            summary: "Archived hub.",
            createdAt: isoNow(),
          });
        }
        const overview = yield* deps.buildOverview(input.projectId);
        yield* deps.storeReceipt(input.requestId, input.projectId, "archiveGroup", overview);
        return overview;
      }),
    );

  const unarchiveGroup: ProjectAgentServiceShape["unarchiveGroup"] = (input, principal) =>
    Effect.gen(function* () {
      const overview = yield* deps.withProjectLock(
        input.projectId,
        Effect.gen(function* () {
          yield* requireUserLifecycleAction("Unarchiving a hub", principal);
          const existingReceipt = yield* deps.replayReceipt(
            input.requestId,
            input.projectId,
            (json) => JSON.parse(json) as ProjectAgentOverview,
          );
          if (existingReceipt) return existingReceipt;
          yield* deps.resolveGroupCoordinatorProject(input.projectId);
          const config = yield* deps.requireConfig(input.projectId);
          if (config.archivedAt != null) {
            const receipt = yield* deps.repository
              .getReceipt({
                projectId: input.projectId,
                requestId: archiveMembershipKey(input.projectId, config.archivedAt),
              })
              .pipe(Effect.mapError(toServiceError("Failed to load the archived Hub membership.")));
            const archivedMembers = new Set<ThreadId>(
              Option.isSome(receipt) && receipt.value.operation === "hub-archive-members"
                ? (JSON.parse(receipt.value.resultJson) as ThreadId[])
                : [],
            );
            const { shells } = yield* listGroupThreadShells({
              projectId: input.projectId,
              coordinatorThreadId: config.coordinatorThreadId,
            });
            const restoreIds = config.pausedAt === null ? (config.pausedAutomationIds ?? []) : [];
            yield* restoreGroupAutomations(restoreIds);
            const now = isoNow();
            const saved = yield* deps.repository
              .saveConfig(
                {
                  ...config,
                  archivedAt: null,
                  pausedAutomationIds:
                    config.pausedAt === null ? [] : (config.pausedAutomationIds ?? []),
                  revision: config.revision + 1,
                  updatedAt: now,
                },
                config.revision,
              )
              .pipe(Effect.mapError(toServiceError("Failed to unarchive the hub.")));
            yield* deps.publish({ type: "config-upserted", config: saved });
            yield* dispatchGroupThreadCommand(
              [
                config.coordinatorThreadId,
                ...shells
                  .filter(
                    (shell) =>
                      shell.projectId === input.projectId &&
                      shell.archivedAt != null &&
                      archivedMembers.has(shell.id),
                  )
                  .map((shell) => shell.id),
              ],
              "thread.unarchive",
            );
            yield* deps.appendActivity({
              projectId: input.projectId,
              kind: "config-updated",
              actorKind: "user",
              actorThreadId: null,
              goalId: null,
              taskId: null,
              source: null,
              summary: "Unarchived hub.",
              createdAt: isoNow(),
            });
          }
          const next = yield* deps.buildOverview(input.projectId);
          yield* deps.storeReceipt(input.requestId, input.projectId, "unarchiveGroup", next);
          return next;
        }),
      );
      if (overview.config?.pausedAt == null) {
        yield* processPendingWakesHandler(input.projectId).pipe(Effect.catch(() => Effect.void));
      }
      return overview;
    });

  const restartCoordinator: ProjectAgentServiceShape["restartCoordinator"] = (input, principal) =>
    Effect.gen(function* () {
      yield* requireUserLifecycleAction("Restarting the coordinator", principal);
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as ProjectAgentOverview,
      );
      if (existingReceipt) return existingReceipt;
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      const config = yield* deps.requireConfig(input.projectId);
      if (config.pausedAt !== null || config.archivedAt !== null) {
        return yield* Effect.fail(
          fail("Resume or unarchive the hub before restarting its coordinator.", "conflict"),
        );
      }
      yield* deps.orchestrationEngine
        .dispatch({
          type: "thread.session.stop",
          commandId: branded.command(),
          threadId: config.coordinatorThreadId,
          createdAt: isoNow(),
        } as OrchestrationCommand)
        .pipe(Effect.catch(() => Effect.void));
      if (config.enabled && config.automationId !== null) {
        yield* deps.automationService
          .runNow({ automationId: config.automationId })
          .pipe(Effect.mapError(toServiceError("Failed to restart the coordinator.")));
      }
      yield* deps.appendActivity({
        projectId: input.projectId,
        kind: "config-updated",
        actorKind: "user",
        actorThreadId: null,
        goalId: null,
        taskId: null,
        source: null,
        summary: "Restarted coordinator.",
        createdAt: isoNow(),
      });
      const overview = yield* deps.buildOverview(input.projectId);
      yield* deps.storeReceipt(input.requestId, input.projectId, "restartCoordinator", overview);
      return overview;
    });

  const deleteGroup: ProjectAgentServiceShape["deleteGroup"] = (input, principal) =>
    deps.withProjectLock(
      input.projectId,
      Effect.gen(function* () {
        yield* requireUserLifecycleAction("Deleting a hub", principal);
        const existingReceipt = yield* deps.replayReceipt(
          input.requestId,
          input.projectId,
          (json) => JSON.parse(json) as ProjectAgentDeleteGroupResult,
        );
        if (existingReceipt) return existingReceipt;
        const project = yield* deps.resolveGroupCoordinatorProject(input.projectId);
        if (input.confirmName.trim() !== project.title.trim()) {
          return yield* Effect.fail(
            fail("Type the hub's name exactly to confirm deletion.", "forbidden"),
          );
        }
        const result = yield* withLibraryRootLock(
          input.projectId,
          Effect.gen(function* () {
            const agentConfig = yield* deps.repository
              .getConfig(input.projectId)
              .pipe(Effect.mapError(toServiceError("Failed to load project coordinator.")))
              .pipe(Effect.map(Option.getOrNull));
            // deleteProjectData wipes the thread index and project.delete accepts only threadless projects, so dispatch group thread deletes first.
            const { index, tasks, shells } = yield* listGroupThreadShells({
              projectId: input.projectId,
              coordinatorThreadId: agentConfig?.coordinatorThreadId ?? null,
            });
            const groupShells = shells.filter((shell) => shell.projectId === input.projectId);
            const root = yield* resolveLibraryRoot({
              stateDir: deps.serverConfig.stateDir,
              projectId: input.projectId,
              libraryPath: agentConfig?.libraryPath,
            }).pipe(Effect.mapError(toServiceError("Failed to resolve the hub library.")));
            const libraryIsCustom = agentConfig?.libraryPath !== undefined;
            if (!libraryIsCustom) {
              yield* assertLibraryRootLocation({
                root,
                stateDir: deps.serverConfig.stateDir,
                groupsWorkspaceRoot: deps.serverConfig.groupsWorkspaceRoot,
                studioWorkspaceRoot: deps.serverConfig.studioWorkspaceRoot,
                isCustomPath: false,
                projectId: input.projectId,
              }).pipe(Effect.mapError(toServiceError("Failed to resolve the hub library.")));
            }
            if (input.requireEmpty === true) {
              // The dialog probe is only a hint, so re-check under the lock; a missing library root is empty, other inspection failures refuse.
              const rootStat = yield* Effect.tryPromise({
                try: async () => {
                  try {
                    return await fs.stat(root);
                  } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
                    throw error;
                  }
                },
                catch: () =>
                  new ProjectAgentServiceError({
                    message: "Could not inspect the hub's library.",
                    code: "invalid",
                  }),
              });
              const listTopEntries =
                rootStat === null || !rootStat.isDirectory()
                  ? ([] as ReadonlyArray<LibraryEntry>)
                  : yield* listLibraryEntries(root).pipe(
                      Effect.catch((error: LibraryError) =>
                        error.code === "not-found"
                          ? Effect.succeed<ReadonlyArray<LibraryEntry>>([])
                          : Effect.fail(error),
                      ),
                      Effect.mapError(toServiceError("Failed to list the hub library.")),
                    );
              let libraryEmpty = listTopEntries.length === 0;
              if (
                !libraryEmpty &&
                listTopEntries.length === 1 &&
                listTopEntries[0]!.name === "Artifacts" &&
                listTopEntries[0]!.kind === "directory"
              ) {
                const artifactsEntries = yield* listLibraryEntries(root, "Artifacts").pipe(
                  Effect.catch((error: LibraryError) =>
                    error.code === "not-found"
                      ? Effect.succeed<ReadonlyArray<LibraryEntry>>([])
                      : Effect.fail(error),
                  ),
                  Effect.mapError(toServiceError("Failed to list the hub library.")),
                );
                libraryEmpty = artifactsEntries.length === 0;
              }
              const documentHeads = yield* deps.repository
                .listDocumentHeads(input.projectId)
                .pipe(Effect.mapError(toServiceError("Failed to load hub documents.")));
              const seedContentByPath = new Map(
                SEED_DOCUMENTS.map((seed) => [seed.path, seed.content]),
              );
              const documentsPristine = documentHeads.every((head) => {
                const seeded = seedContentByPath.get(head.logicalPath);
                return seeded !== undefined && head.contentHash === hashDocumentContent(seeded);
              });
              const coordinatorThreadId = agentConfig?.coordinatorThreadId ?? null;
              const threadsPristine =
                index.every((entry) => entry.threadId === coordinatorThreadId) &&
                tasks.length === 0 &&
                shells.length === 0;
              if (!threadsPristine || !documentsPristine || !libraryEmpty) {
                return yield* Effect.fail(
                  fail(
                    "This hub is no longer empty — finish setup or delete it from the hub's settings.",
                    "conflict",
                  ),
                );
              }
            }
            // Delete threads first and stop on any failure, so a refusal leaves the group intact.
            yield* dispatchGroupThreadCommand(
              [
                ...(agentConfig?.coordinatorThreadId ? [agentConfig.coordinatorThreadId] : []),
                ...groupShells.map((shell) => shell.id),
              ],
              "thread.delete",
              { stopOnError: true },
            );
            yield* deps.orchestrationEngine
              .dispatch({
                type: "project.delete",
                commandId: branded.command(),
                projectId: input.projectId,
                createdAt: isoNow(),
              } as OrchestrationCommand)
              .pipe(Effect.mapError(toServiceError("Failed to delete the hub project.")));
            const listed = yield* deps.automationService
              .list({ projectId: input.projectId, includeArchived: true })
              .pipe(Effect.mapError(toServiceError("Failed to load hub automations.")));
            for (const definition of listed.definitions) {
              yield* deps.automationService
                .delete({ id: definition.id })
                .pipe(Effect.catch(() => Effect.void));
            }
            yield* deps.repository
              .deleteProjectData(input.projectId)
              .pipe(Effect.mapError(toServiceError("Failed to delete hub coordinator data.")));
            let libraryLeftOnDiskPath: string | null = null;
            if (libraryIsCustom) {
              if (yield* libraryPathExists(root)) libraryLeftOnDiskPath = root;
            } else if (yield* libraryPathExists(root)) {
              // Trash the managed library before the context dir is removed, or it is lost for good.
              const moved = yield* moveLibraryToTrash(root);
              if (!moved) libraryLeftOnDiskPath = root;
            }
            yield* Effect.tryPromise({
              try: () =>
                fs.rm(projectContextRoot(deps.serverConfig.stateDir, input.projectId), {
                  recursive: true,
                  force: true,
                }),
              catch: toServiceError("Failed to remove hub context files."),
            });
            const workspaceCleanup = yield* cleanupGroupWorkspaceRoot({
              workspaceRoot: project.workspaceRoot,
              groupsWorkspaceRoot: deps.serverConfig.groupsWorkspaceRoot,
            });
            const workspaceLeftOnDiskPath =
              workspaceCleanup.status === "kept" ? workspaceCleanup.workspaceRoot : null;
            const deleted: ProjectAgentDeleteGroupResult = {
              deletedProjectId: input.projectId,
              libraryLeftOnDiskPath,
              workspaceLeftOnDiskPath,
            };
            return deleted;
          }),
        );
        yield* deps.storeReceipt(input.requestId, input.projectId, "deleteGroup", result);
        return result;
      }),
    );

  const unlinkProject: ProjectAgentServiceShape["unlinkProject"] = (input, principal) =>
    Effect.gen(function* () {
      if (!isUserPrincipal(principal)) {
        return yield* Effect.fail(fail("Unlinking a repository is a user action.", "forbidden"));
      }
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as ProjectAgentOverview,
      );
      if (existingReceipt) return existingReceipt;
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      const currentIds = yield* deps.repository
        .listLinkedProjectIds(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to list linked repositories.")));
      if (currentIds.includes(input.linkedProjectId)) {
        const linkedShell = yield* deps.snapshotQuery
          .getProjectShellById(input.linkedProjectId)
          .pipe(Effect.mapError(toServiceError("Failed to load linked project.")));
        const title = Option.isSome(linkedShell)
          ? linkedShell.value.title
          : String(input.linkedProjectId);
        yield* deps.repository
          .unlinkProject({
            projectId: input.projectId,
            linkedProjectId: input.linkedProjectId,
          })
          .pipe(Effect.mapError(toServiceError("Failed to unlink repository.")));
        yield* deps.appendActivity({
          projectId: input.projectId,
          kind: "config-updated",
          actorKind: "user",
          actorThreadId: null,
          goalId: null,
          taskId: null,
          source: null,
          summary: `Unlinked repository ${title}`,
          createdAt: isoNow(),
        });
      }
      const config = yield* deps.requireConfig(input.projectId);
      yield* deps.publish({ type: "config-upserted", config });
      const overview = yield* deps.buildOverview(input.projectId);
      yield* deps.storeReceipt(input.requestId, input.projectId, "unlinkProject", overview);
      return overview;
    });

  const onProjectDeleted: ProjectAgentServiceShape["onProjectDeleted"] = (projectId) =>
    Effect.gen(function* () {
      if (Option.isSome(deps.hubWorkRepository)) {
        yield* deps.hubWorkRepository.value
          .deleteProject(projectId)
          .pipe(Effect.mapError(toServiceError("Failed to delete hub work.")));
      }
      const config = yield* deps.repository
        .getConfig(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load coordinator for deletion.")));
      if (Option.isNone(config)) return;
      const disabled: ProjectAgentConfig = {
        ...config.value,
        enabled: false,
        revision: config.value.revision + 1,
        updatedAt: isoNow(),
        disabledAt: isoNow(),
      };
      yield* deps.repository
        .saveConfig(disabled, config.value.revision)
        .pipe(
          Effect.mapError(toServiceError("Failed to disable coordinator after project deletion.")),
        );
      const goal = yield* deps.repository
        .getActiveGoal(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load goal for deletion.")));
      if (Option.isSome(goal)) {
        yield* deps.repository
          .saveGoal(
            {
              ...goal.value,
              status: "stopped",
              revision: goal.value.revision + 1,
              updatedAt: isoNow(),
            },
            goal.value.revision,
          )
          .pipe(Effect.mapError(toServiceError("Failed to stop goal after project deletion.")));
      }
    });

  return {
    bindProcessPendingWakes,
    configure,
    linkProject,
    linkRepository,
    remember,
    forget,
    libraryList,
    libraryAdd,
    listGroupThreads,
    pauseGroup,
    resumeGroup,
    archiveGroup,
    unarchiveGroup,
    restartCoordinator,
    deleteGroup,
    unlinkProject,
    onProjectDeleted,
  };
}
