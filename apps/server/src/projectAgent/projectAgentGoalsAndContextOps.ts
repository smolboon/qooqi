import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  DEFAULT_PROJECT_AGENT_LIMITS,
  hubWorkItem,
  PROJECT_AGENT_DIGEST_DEBOUNCE_MS,
  PROJECT_AGENT_INITIAL_SUMMARY_THREAD_COUNT,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ProjectActivity,
  type ProjectAgentConfig,
  type ProjectAgentOverview,
  type ProjectAgentStreamEvent,
  type ProjectAgentSummary,
  type ProjectDocumentRevision,
  type ProjectGoal,
  type ProjectId,
  type ProjectTask,
  type ProjectTaskStatus,
  type ProjectThreadIndexEntry,
  type ThreadId,
} from "@qooqi/contracts";
import {
  canWriteMemoryDocument,
  decodeProjectAgentListCursor,
  detectProjectTaskDependencyCycle,
  encodeProjectAgentListCursor,
  INITIAL_PROJECT_DIGEST_SUMMARY,
  isCoordinatorCuratedDocumentPath,
  isGeneratedDocumentPath,
  isInboxDocumentPath,
  isMemoryDocumentPath,
  isMemoryNoteDocumentPath,
  isMemoryThreadDocumentPath,
  isUserOwnedDocumentPath,
  MEMORY_AUTO_DOCUMENT_PATH,
  normalizeProjectDocumentPath,
  sanitizeProjectDigestSummary,
  truncateToContextBudget,
} from "@qooqi/shared/projectAgent";
import { Duration, Effect, Option, Ref } from "effect";

import type { ServerConfigShape } from "../config.ts";
import type { TextGenerationShape } from "../git/Services/TextGeneration.ts";
import { renderMateHubIntro } from "../mates/matePrompts.ts";
import { checkServerAltoAccess, requiresServerAlto } from "../mates/matesGate.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { notifyAfterCommit } from "../persistence/commitNotifications.ts";
import type { HubWorkRepositoryShape } from "../persistence/Services/HubWorkRepository.ts";
import {
  normalizeDigestError,
  type ProjectAgentRepositoryShape,
} from "../persistence/Services/ProjectAgentRepository.ts";
import type { ProjectionThreadRepositoryShape } from "../persistence/Services/ProjectionThreads.ts";
import { mergePinnedFocusItems, validateDigestFocusItems } from "./digest.ts";
import type { ProjectAgentServiceError } from "./Errors.ts";
import { isGroupCoordinatorHostProject } from "./groupCoordinatorHost.ts";
import {
  HUB_CONTEXT_PACKET_PROVENANCE_LEGEND,
  hubContextPacketRoleIntro,
  hubContextPacketSectionLabel as sectionLabel,
  type HubContextPacketRole,
} from "./hubContextPacket.ts";
import {
  hashDocumentContent,
  readProjectDocumentMirror,
  writeProjectDocumentMirror,
} from "./materializer.ts";
import {
  canAcceptTask,
  canStartGoal,
  canWriteUserOwnedDocuments,
  coordinatorStatusFromGoal,
  isCoordinatorPrincipal,
  isUserPrincipal,
  projectAgentSummariesForPrincipal,
  type ProjectAgentPrincipal,
} from "./principal.ts";
import {
  branded,
  fail,
  isoNow,
  memoryNoteSummary,
  sanitizeMemoryTitle,
  SEED_INSTRUCTIONS_HASH,
  toServiceError,
} from "./projectAgentServiceHelpers.ts";
import {
  PROJECT_BOT_PLAYBOOK,
  PROJECT_BOT_PLAYBOOK_PATH,
  PROJECT_BOT_WATCH_RULES,
} from "./projectBotPlaybook.ts";
import type { ProjectAgentServiceShape } from "./Services/ProjectAgentService.ts";
import { formatWorkerWatchLine, workerInboxReportPath } from "./workerHealth.ts";

export interface ProjectAgentGoalsAndContextOpsDeps {
  readonly repository: ProjectAgentRepositoryShape;
  readonly hubWorkRepository: Option.Option<HubWorkRepositoryShape>;
  readonly snapshotQuery: ProjectionSnapshotQueryShape;
  readonly projectionThreads: ProjectionThreadRepositoryShape;
  readonly orchestrationEngine: OrchestrationEngineShape;
  readonly serverConfig: ServerConfigShape;
  readonly textGeneration: TextGenerationShape;
  readonly digestInflight: Ref.Ref<Set<string>>;
  readonly digestPending: Ref.Ref<Set<string>>;
  readonly digestTimer: Ref.Ref<Set<string>>;
  readonly digestInputSignatures: Ref.Ref<Map<string, string>>;
  readonly publish: (event: ProjectAgentStreamEvent) => Effect.Effect<void>;
  readonly publishThreadIndexUpserts: (
    projectId: ProjectId,
    threads: ReadonlyArray<ProjectThreadIndexEntry>,
  ) => Effect.Effect<void>;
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
  readonly isMateHub: (projectId: ProjectId) => Effect.Effect<boolean>;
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
  readonly resolvePrincipalForThread: ProjectAgentServiceShape["resolvePrincipalForThread"];
  readonly assignedWorkerThreadIds: (
    projectId: ProjectId,
  ) => Effect.Effect<Set<ThreadId>, ProjectAgentServiceError>;
}

export function createProjectAgentGoalsAndContextOps(deps: ProjectAgentGoalsAndContextOpsDeps) {
  const indexProjectThreads = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const threads = yield* deps.projectionThreads
        .listByProjectId({ projectId })
        .pipe(Effect.mapError(toServiceError("Failed to index project threads.")));
      const existing = yield* deps.repository
        .listThreadIndex(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load thread coverage.")));
      const excludedIds = new Set(
        existing.filter((entry) => entry.excluded).map((entry) => entry.threadId),
      );
      const coveredIds = new Set(
        existing
          .filter((entry) => entry.summaryStatus === "covered" && !entry.excluded)
          .map((entry) => entry.threadId),
      );
      const existingByThreadId = new Map(existing.map((entry) => [entry.threadId, entry] as const));
      const persistent = threads.filter((thread) => thread.deletedAt === null);
      const sorted = [...persistent].toSorted((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      );
      let assignedCoverage = coveredIds.size;
      const upserted: ProjectThreadIndexEntry[] = [];
      for (const thread of sorted) {
        const prior = existingByThreadId.get(thread.threadId);
        const excluded = excludedIds.has(thread.threadId);
        const alreadyCovered = coveredIds.has(thread.threadId);
        const covered =
          alreadyCovered ||
          (!excluded && assignedCoverage < PROJECT_AGENT_INITIAL_SUMMARY_THREAD_COUNT);
        if (covered && !alreadyCovered && !excluded) assignedCoverage += 1;
        const next = {
          projectId,
          threadId: thread.threadId,
          excluded,
          archived: thread.archivedAt !== null,
          summaryStatus: excluded
            ? ("skipped" as const)
            : covered
              ? ("covered" as const)
              : ("pending" as const),
          lastUpdatedAt: thread.updatedAt,
          lastSummarizedAt: covered
            ? (prior?.lastSummarizedAt ?? isoNow())
            : (prior?.lastSummarizedAt ?? null),
        };
        const unchanged =
          prior !== undefined &&
          prior.excluded === next.excluded &&
          prior.archived === next.archived &&
          prior.summaryStatus === next.summaryStatus &&
          prior.lastUpdatedAt === next.lastUpdatedAt &&
          prior.lastSummarizedAt === next.lastSummarizedAt;
        if (unchanged) continue;
        yield* deps.repository
          .upsertThreadIndex(next)
          .pipe(Effect.mapError(toServiceError("Failed to store thread index.")));
        upserted.push(next);
      }
      yield* deps.publishThreadIndexUpserts(projectId, upserted);
      const index = yield* deps.repository
        .listThreadIndex(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load thread coverage.")));
      const summarizedThreadCount = index.filter(
        (entry) => entry.summaryStatus === "covered",
      ).length;
      const pendingThreadCount = index.filter(
        (entry) => !entry.excluded && entry.summaryStatus === "pending",
      ).length;
      return { summarizedThreadCount, pendingThreadCount };
    });

  const buildOverview = (
    projectId: ProjectId,
    principal?: ProjectAgentPrincipal,
  ): Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError> =>
    Effect.gen(function* () {
      const config = yield* deps.repository
        .getConfig(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load project coordinator.")));
      const linkedProjectIds = yield* deps.repository
        .listLinkedProjectIds(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load linked projects.")));
      if (Option.isNone(config)) {
        return {
          projectId,
          configured: false,
          config: null,
          linkedProjectIds,
          goal: null,
          digest: null,
          blockers: [],
          recentOutcomes: [],
          workers: [],
          hubWorkItems: [],
          coordinatorStatus: "unconfigured",
        };
      }
      const goal = yield* deps.repository
        .getActiveGoal(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load project goal.")));
      const digest = yield* deps.repository
        .getDigest(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load project digest.")));
      let digestValue = Option.getOrNull(digest);
      if (digestValue) {
        const sanitized = sanitizeProjectDigestSummary(digestValue.summary);
        if (sanitized && sanitized !== digestValue.summary) {
          digestValue = { ...digestValue, summary: sanitized };
          yield* deps.repository
            .saveDigest(digestValue)
            .pipe(Effect.mapError(toServiceError("Failed to repair project digest.")));
          yield* deps.publish({ type: "digest-upserted", digest: digestValue });
        }
      }
      const tasks = yield* deps.repository
        .listTasks({ projectId, includeArchived: false, limit: 100 })
        .pipe(Effect.mapError(toServiceError("Failed to load project tasks.")));
      const activity = yield* deps.repository
        .listActivity({ projectId, limit: 8 })
        .pipe(Effect.mapError(toServiceError("Failed to load project activity.")));
      const workers = yield* deps.repository
        .listManagedWorkers(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load managed workers.")));
      const hubWorkItems = Option.isSome(deps.hubWorkRepository)
        ? (yield* deps.hubWorkRepository.value
            .list(projectId)
            .pipe(Effect.mapError(toServiceError("Failed to load hub work.")))).map(hubWorkItem)
        : [];
      const blockers = tasks
        .filter((task) => task.status === "blocked")
        .map((task) => ({
          taskId: task.id,
          title: task.title,
          reason: task.acceptanceCriteria ?? "Blocked",
        }));
      const goalValue = Option.getOrNull(goal);
      const coordinatorShell = yield* deps.snapshotQuery
        .getThreadShellById(config.value.coordinatorThreadId)
        .pipe(Effect.catch(() => Effect.succeed(Option.none())));
      // The library remote URL may carry credentials, so only users see library hosting fields.
      const visibleConfig =
        principal !== undefined && principal.kind !== "user"
          ? (() => {
              const {
                libraryPath: _libraryPath,
                libraryRemoteUrl: _libraryRemoteUrl,
                libraryPushOnChange: _libraryPushOnChange,
                ...rest
              } = config.value;
              return rest;
            })()
          : config.value;
      return {
        projectId,
        configured: true,
        config: visibleConfig,
        linkedProjectIds,
        goal: goalValue,
        digest: digestValue,
        blockers,
        recentOutcomes: activity,
        workers,
        hubWorkItems,
        coordinatorStatus: coordinatorStatusFromGoal(
          true,
          goalValue?.status ?? null,
          Option.getOrNull(coordinatorShell),
          config.value.pausedAt != null,
        ),
      };
    });

  const generateDigestNow = (projectId: ProjectId) =>
    Effect.gen(function* () {
      // Claim the inflight slot atomically so two callers cannot both pass check-then-set and run the same generation.
      const claimed = yield* Ref.modify(deps.digestInflight, (current) =>
        current.has(projectId)
          ? ([false, current] as const)
          : ([true, new Set(current).add(projectId)] as const),
      );
      if (!claimed) {
        yield* Ref.update(deps.digestPending, (pending) => new Set(pending).add(projectId));
        return;
      }
      yield* Ref.update(deps.digestPending, (pending) => {
        const next = new Set(pending);
        next.delete(projectId);
        return next;
      });
      const previous = yield* deps.repository
        .getDigest(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load digest.")));
      const lastGood = Option.isSome(previous) ? previous.value : null;
      const previousSummary = sanitizeProjectDigestSummary(lastGood?.summary);
      const coverage = yield* indexProjectThreads(projectId);
      const activity = yield* deps.repository
        .listActivity({ projectId, limit: 40 })
        .pipe(Effect.mapError(toServiceError("Failed to load digest activity.")));
      const tasks = yield* deps.repository
        .listTasks({ projectId, includeArchived: false, limit: 100 })
        .pipe(Effect.mapError(toServiceError("Failed to load digest tasks.")));
      const documents = yield* deps.repository
        .listDocumentHeads(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load digest documents.")));
      const threads = yield* deps.repository
        .listThreadIndex(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load digest threads.")));
      const digestActivity = activity.filter((entry) => entry.kind !== "wake-skipped");
      const inputSignature = hashDocumentContent(
        JSON.stringify([
          digestActivity.map((entry) => [entry.id, entry.sequence]),
          tasks.map((task) => [task.id, task.revision, task.status, task.archivedAt]),
          documents.map((doc) => [doc.logicalPath, doc.revision, doc.contentHash]),
          threads.map((thread) => [
            thread.threadId,
            thread.excluded,
            thread.archived,
            thread.summaryStatus,
            thread.lastUpdatedAt,
          ]),
          coverage,
        ]),
      );
      if ((yield* Ref.get(deps.digestInputSignatures)).get(projectId) === inputSignature) {
        return;
      }
      const running = {
        projectId,
        summary: previousSummary ?? "Generating project summary…",
        focusItems: lastGood?.focusItems ?? [],
        coverageFromSequence: lastGood?.coverageFromSequence ?? 0,
        coverageToSequence: digestActivity[0]?.sequence ?? lastGood?.coverageToSequence ?? 0,
        historicalCoverage:
          coverage.pendingThreadCount > 0 ? ("partial" as const) : ("complete" as const),
        summarizedThreadCount: coverage.summarizedThreadCount,
        pendingThreadCount: coverage.pendingThreadCount,
        generationState: "running" as const,
        generatedAt: lastGood?.generatedAt ?? null,
        lastGoodAt: lastGood?.lastGoodAt ?? null,
        lastError: null,
      };
      yield* deps.repository
        .saveDigest(running)
        .pipe(Effect.mapError(toServiceError("Failed to mark digest running.")));
      const project = yield* deps.snapshotQuery
        .getProjectShellById(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load project for digest.")));
      const cwd = Option.isSome(project) ? project.value.workspaceRoot : deps.serverConfig.cwd;
      const allowed = new Set([
        ...digestActivity.map((entry) => entry.id),
        ...tasks.map((task) => task.id),
        ...threads.map((thread) => thread.threadId),
        ...documents.map((doc) => doc.logicalPath),
      ]);
      const generated = yield* deps.textGeneration
        .generateProjectDigest({
          cwd,
          previousSummary: previousSummary ?? undefined,
          activity: digestActivity.map((entry) => `${entry.id}: ${entry.summary}`).join("\n"),
          coverage: `summarized=${coverage.summarizedThreadCount} pending=${coverage.pendingThreadCount}`,
          pinnedFocus: (lastGood?.focusItems ?? [])
            .filter((item) => item.pinned)
            .map((item) => item.title)
            .join("\n"),
        })
        .pipe(
          Effect.map((result) => ({
            summary: sanitizeProjectDigestSummary(result.summary) ?? INITIAL_PROJECT_DIGEST_SUMMARY,
            focusItems: mergePinnedFocusItems(
              validateDigestFocusItems(result.focusItems, allowed),
              (lastGood?.focusItems ?? []).filter((item) => item.pinned),
            ),
            error: null as string | null,
          })),
          Effect.catch((error) =>
            Effect.succeed({
              summary:
                previousSummary ??
                "Project summary is unavailable until the next successful refresh.",
              focusItems: lastGood?.focusItems ?? [],
              error: error instanceof Error ? error.message : "Project digest generation failed.",
            }),
          ),
        );
      const digest = {
        projectId,
        summary: generated.summary,
        focusItems: generated.focusItems,
        coverageFromSequence: lastGood?.coverageFromSequence ?? 0,
        coverageToSequence: digestActivity[0]?.sequence ?? 0,
        historicalCoverage:
          coverage.pendingThreadCount > 0 ? ("partial" as const) : ("complete" as const),
        summarizedThreadCount: coverage.summarizedThreadCount,
        pendingThreadCount: coverage.pendingThreadCount,
        generationState: generated.error ? ("failed" as const) : ("idle" as const),
        generatedAt: generated.error ? (lastGood?.generatedAt ?? null) : isoNow(),
        lastGoodAt: generated.error ? (lastGood?.lastGoodAt ?? null) : isoNow(),
        lastError: normalizeDigestError(generated.error),
      };
      yield* deps.repository
        .saveDigest(digest)
        .pipe(Effect.mapError(toServiceError("Failed to save digest.")));
      yield* Ref.update(deps.digestInputSignatures, (signatures) =>
        new Map(signatures).set(projectId, inputSignature),
      );
      yield* deps.publish({ type: "digest-upserted", digest });
    }).pipe(
      Effect.onError(() =>
        deps.repository.getDigest(projectId).pipe(
          Effect.flatMap((digest) =>
            Option.isSome(digest) && digest.value.generationState === "running"
              ? deps.repository
                  .saveDigest({
                    ...digest.value,
                    generationState: "failed",
                    lastError: "Digest generation was interrupted.",
                  })
                  .pipe(Effect.catch(() => Effect.void))
              : Effect.void,
          ),
          Effect.catch(() => Effect.void),
        ),
      ),
      Effect.ensuring(
        Ref.update(deps.digestInflight, (current) => {
          const next = new Set(current);
          next.delete(projectId);
          return next;
        }),
      ),
    );

  const runDigestQueue = (projectId: ProjectId) =>
    Effect.gen(function* () {
      for (;;) {
        yield* generateDigestNow(projectId).pipe(Effect.catch(() => Effect.void));
        const pending = yield* Ref.get(deps.digestPending);
        if (!pending.has(projectId)) return;
        yield* Ref.update(deps.digestPending, (set) => {
          const next = new Set(set);
          next.delete(projectId);
          return next;
        });
      }
    });

  const unblockDependents = (accepted: ProjectTask) =>
    Effect.gen(function* () {
      const tasks = yield* deps.repository
        .listTasks({
          projectId: accepted.projectId,
          includeArchived: false,
          limit: 100,
        })
        .pipe(Effect.mapError(toServiceError("Failed to load dependent tasks.")));
      for (const task of tasks) {
        if (task.status !== "planned" && task.status !== "blocked") continue;
        if (!task.dependsOnTaskIds.includes(accepted.id)) continue;
        const prerequisites = yield* Effect.forEach(task.dependsOnTaskIds, (id) =>
          deps.repository
            .getTask(id)
            .pipe(Effect.mapError(toServiceError("Failed to load prerequisite task."))),
        );
        const ready = prerequisites.every(
          (option) => Option.isSome(option) && option.value.status === "done",
        );
        if (!ready) continue;
        const updated: ProjectTask = {
          ...task,
          status: "ready",
          revision: task.revision + 1,
          updatedAt: isoNow(),
        };
        const saved = yield* deps.repository
          .saveTask(updated, task.revision)
          .pipe(Effect.mapError(toServiceError("Failed to unblock dependent task.")));
        yield* deps.publish({ type: "task-upserted", task: saved });
      }
    });

  const updateGoalStatus = (
    input: Parameters<ProjectAgentServiceShape["pauseGoal"]>[0],
    principal: ProjectAgentPrincipal,
    status: ProjectGoal["status"],
    kind: ProjectActivity["kind"],
    summary: string,
  ) =>
    Effect.gen(function* () {
      if (!isUserPrincipal(principal) && !isCoordinatorPrincipal(principal, input.projectId)) {
        return yield* Effect.fail(
          fail("Goal controls require the user or coordinator.", "forbidden"),
        );
      }
      if (status === "stopped" && !isUserPrincipal(principal)) {
        return yield* Effect.fail(fail("Stopping a goal is a user action.", "forbidden"));
      }
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      const current = yield* deps.repository.getGoal(input.goalId).pipe(
        Effect.mapError(toServiceError("Failed to load project goal.")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(fail("Goal was not found.", "not-found")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (current.projectId !== input.projectId) {
        return yield* Effect.fail(fail("Goal does not belong to this project.", "forbidden"));
      }
      if (status === "active" && current.status === "stopped") {
        return yield* Effect.fail(fail("A stopped goal cannot be resumed.", "invalid"));
      }
      const updated: ProjectGoal = {
        ...current,
        status,
        revision: current.revision + 1,
        updatedAt: isoNow(),
      };
      const saved = yield* deps.repository
        .saveGoal(updated, input.expectedRevision)
        .pipe(Effect.mapError(toServiceError("Failed to update project goal.")));
      if (status === "stopped" && current.status !== "stopped") {
        const config = yield* deps.requireConfig(input.projectId);
        yield* deps.orchestrationEngine
          .dispatch({
            type: "thread.turn.interrupt",
            commandId: branded.command(),
            threadId: config.coordinatorThreadId,
            createdAt: isoNow(),
          } as OrchestrationCommand)
          .pipe(Effect.catch(() => Effect.void));
        const tasks = yield* deps.repository
          .listTasks({
            projectId: input.projectId,
            goalId: saved.id,
            includeArchived: false,
            limit: 100,
          })
          .pipe(Effect.mapError(toServiceError("Failed to list managed workers.")));
        for (const task of tasks) {
          if (!task.assignedThreadId || task.status === "done" || task.status === "cancelled")
            continue;
          yield* deps.orchestrationEngine
            .dispatch({
              type: "thread.turn.interrupt",
              commandId: branded.command(),
              threadId: task.assignedThreadId,
              createdAt: isoNow(),
            } as OrchestrationCommand)
            .pipe(Effect.catch(() => Effect.void));
        }
      }
      yield* deps.publish({ type: "goal-upserted", goal: saved });
      yield* deps.appendActivity({
        projectId: input.projectId,
        kind,
        actorKind: principal.kind === "user" ? "user" : "coordinator",
        actorThreadId: principal.kind === "user" ? null : principal.threadId,
        goalId: saved.id,
        taskId: null,
        source: null,
        summary,
        createdAt: saved.updatedAt,
      });
      return saved;
    });

  const getOverview: ProjectAgentServiceShape["getOverview"] = (input, principal) =>
    deps
      .requireProjectAccess(principal, input.projectId)
      .pipe(Effect.andThen(buildOverview(input.projectId, principal)));

  const listSummaries: ProjectAgentServiceShape["listSummaries"] = (_input, principal) =>
    deps.repository.listSummaries().pipe(
      Effect.mapError(toServiceError("Failed to list project agents.")),
      Effect.flatMap((rows) =>
        Effect.gen(function* () {
          const shells = yield* deps.snapshotQuery
            .getProjectShellsByIds(rows.map((row) => row.projectId))
            .pipe(Effect.mapError(toServiceError("Failed to list project agents.")));
          const shellById = new Map(shells.map((shell) => [shell.id, shell] as const));
          const coordinatorShells = yield* deps.snapshotQuery
            .getThreadShellsByIds(rows.map((row) => row.coordinatorThreadId))
            .pipe(Effect.catch(() => Effect.succeed([] as OrchestrationThreadShell[])));
          const coordinatorShellById = new Map(
            coordinatorShells.map((shell) => [shell.id, shell] as const),
          );
          const visible: ProjectAgentSummary[] = [];
          for (const row of rows) {
            const shell = shellById.get(row.projectId);
            if (!shell) continue;
            if (
              !isGroupCoordinatorHostProject({
                kind: shell.kind,
                workspaceRoot: shell.workspaceRoot,
                groupsWorkspaceRoot: deps.serverConfig.groupsWorkspaceRoot,
                studioWorkspaceRoot: deps.serverConfig.studioWorkspaceRoot,
              })
            ) {
              continue;
            }
            const managedWorkers = yield* deps.repository
              .listManagedWorkers(row.projectId)
              .pipe(Effect.mapError(toServiceError("Failed to load hub attention.")));
            visible.push({
              projectId: row.projectId,
              configured: true,
              coordinatorName: row.coordinatorName,
              coordinatorThreadId: row.coordinatorThreadId,
              coordinatorIcon: row.coordinatorIcon,
              coordinatorColor: row.coordinatorColor,
              coordinatorStatus: coordinatorStatusFromGoal(
                true,
                row.goalStatus,
                coordinatorShellById.get(row.coordinatorThreadId) ?? null,
                row.pausedAt != null,
              ),
              revision: row.revision,
              pausedAt: row.pausedAt,
              archivedAt: row.archivedAt,
              memberThreadIds: [...new Set([row.coordinatorThreadId, ...row.memberThreadIds])],
              needsYouThreadIds: managedWorkers
                .filter((worker) => worker.needsYou)
                .map((worker) => worker.threadId),
              linkedProjectIds: row.linkedProjectIds,
              hasGoal: row.goalStatus !== null || (row.goal !== null && row.goal.trim().length > 0),
              instructionsConfigured:
                row.instructionsHash !== null && row.instructionsHash !== SEED_INSTRUCTIONS_HASH,
            });
          }
          return {
            summaries: [...projectAgentSummariesForPrincipal(visible, principal)],
          };
        }),
      ),
    );

  const startGoal: ProjectAgentServiceShape["startGoal"] = (input, principal) =>
    Effect.gen(function* () {
      if (!canStartGoal(principal)) {
        return yield* Effect.fail(
          fail("Goal authorization can originate only from a user action.", "forbidden"),
        );
      }
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as ProjectGoal,
      );
      if (existingReceipt) return existingReceipt;
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      const config = yield* deps.requireConfig(input.projectId);
      const open = yield* deps.repository
        .getActiveGoal(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load project goal.")));
      if (Option.isSome(open)) {
        return yield* Effect.fail(
          fail("This project already has an active or paused goal.", "conflict"),
        );
      }
      const now = isoNow();
      const goal: ProjectGoal = {
        id: branded.goal(),
        projectId: input.projectId,
        objective: input.objective,
        authorizationSource: "user",
        scopeVersion: 1,
        acceptanceCriteria: input.acceptanceCriteria ?? null,
        limits: input.limits ?? config.limits ?? { ...DEFAULT_PROJECT_AGENT_LIMITS },
        status: "active",
        continuationCount: 0,
        workerCreationCount: 0,
        authorizedAt: now,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      const saved = yield* deps.repository
        .saveGoal(goal, null)
        .pipe(Effect.mapError(toServiceError("Failed to start project goal.")));
      yield* deps.publish({ type: "goal-upserted", goal: saved });
      yield* deps.appendActivity({
        projectId: input.projectId,
        kind: "goal-started",
        actorKind: "user",
        actorThreadId: null,
        goalId: saved.id,
        taskId: null,
        source: null,
        summary: `Started goal: ${saved.objective}`,
        createdAt: now,
      });
      yield* deps.storeReceipt(input.requestId, input.projectId, "startGoal", saved);
      return saved;
    });

  const updateGoal: ProjectAgentServiceShape["updateGoal"] = (input, principal) =>
    Effect.gen(function* () {
      if (!isUserPrincipal(principal)) {
        return yield* Effect.fail(
          fail("Changing authorized goal scope is a user action.", "forbidden"),
        );
      }
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as ProjectGoal,
      );
      if (existingReceipt) return existingReceipt;
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      const current = yield* deps.repository.getGoal(input.goalId).pipe(
        Effect.mapError(toServiceError("Failed to load project goal.")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(fail("Goal was not found.", "not-found")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (current.projectId !== input.projectId) {
        return yield* Effect.fail(fail("Goal does not belong to this project.", "forbidden"));
      }
      const updated: ProjectGoal = {
        ...current,
        objective: input.objective ?? current.objective,
        acceptanceCriteria:
          input.acceptanceCriteria === undefined
            ? current.acceptanceCriteria
            : input.acceptanceCriteria,
        scopeVersion: input.scopeVersion ?? current.scopeVersion,
        revision: current.revision + 1,
        updatedAt: isoNow(),
      };
      const saved = yield* deps.repository
        .saveGoal(updated, input.expectedRevision)
        .pipe(Effect.mapError(toServiceError("Failed to update project goal.")));
      yield* deps.publish({ type: "goal-upserted", goal: saved });
      yield* deps.appendActivity({
        projectId: input.projectId,
        kind: "goal-updated",
        actorKind: "user",
        actorThreadId: null,
        goalId: saved.id,
        taskId: null,
        source: null,
        summary: "Updated authorized goal scope.",
        createdAt: saved.updatedAt,
      });
      yield* deps.storeReceipt(input.requestId, input.projectId, "updateGoal", saved);
      return saved;
    });

  const pauseGoal: ProjectAgentServiceShape["pauseGoal"] = (input, principal) =>
    updateGoalStatus(
      input,
      principal,
      "paused",
      "goal-paused",
      "Paused the project goal. Current tasks may settle.",
    );

  const resumeGoal: ProjectAgentServiceShape["resumeGoal"] = (input, principal) =>
    updateGoalStatus(input, principal, "active", "goal-resumed", "Resumed the project goal.");

  const stopGoal: ProjectAgentServiceShape["stopGoal"] = (input, principal) =>
    updateGoalStatus(
      input,
      principal,
      "stopped",
      "goal-stopped",
      "Stopped the project goal. Pending continuations were cancelled.",
    );

  const listTasks: ProjectAgentServiceShape["listTasks"] = (input, principal) =>
    deps.requireProjectAccess(principal, input.projectId).pipe(
      Effect.andThen(
        deps.repository
          .listTasks({
            projectId: input.projectId,
            ...(input.goalId ? { goalId: input.goalId } : {}),
            includeArchived: input.includeArchived ?? false,
            limit: input.limit ?? 50,
            ...(decodeProjectAgentListCursor(input.cursor)
              ? { cursor: decodeProjectAgentListCursor(input.cursor)! }
              : {}),
          })
          .pipe(Effect.mapError(toServiceError("Failed to list project tasks."))),
      ),
      Effect.map((tasks) => ({
        tasks,
        nextCursor:
          tasks.length === (input.limit ?? 50)
            ? encodeProjectAgentListCursor({
                createdAt: tasks[tasks.length - 1]!.createdAt,
                id: tasks[tasks.length - 1]!.id,
              })
            : null,
      })),
    );

  const createTask: ProjectAgentServiceShape["createTask"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      if (!canAcceptTask(principal, input.projectId) && principal.kind !== "coordinator") {
        return yield* Effect.fail(fail("Workers cannot create tasks.", "forbidden"));
      }
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as ProjectTask,
      );
      if (existingReceipt) return existingReceipt;
      const goal = yield* deps.repository.getGoal(input.goalId).pipe(
        Effect.mapError(toServiceError("Failed to load project goal.")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(fail("Goal was not found.", "not-found")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (goal.projectId !== input.projectId) {
        return yield* Effect.fail(fail("Goal does not belong to this project.", "forbidden"));
      }
      if (goal.status !== "active") {
        return yield* Effect.fail(fail("Tasks can only be created for an active goal.", "invalid"));
      }
      const edges = yield* deps.repository
        .listTaskEdges(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load task dependencies.")));
      const taskId = branded.task();
      const dependsOnTaskIds = input.dependsOnTaskIds ?? [];
      if (
        detectProjectTaskDependencyCycle({
          taskId,
          dependsOnTaskIds,
          edges,
        })
      ) {
        return yield* Effect.fail(fail("Task dependencies cannot form a cycle.", "cycle"));
      }
      for (const dependencyId of dependsOnTaskIds) {
        const dependency = yield* deps.repository
          .getTask(dependencyId)
          .pipe(Effect.mapError(toServiceError("Failed to load task dependency.")));
        if (Option.isNone(dependency) || dependency.value.projectId !== input.projectId) {
          return yield* Effect.fail(
            fail("Task dependencies must belong to the same project.", "invalid"),
          );
        }
      }
      const ready =
        dependsOnTaskIds.length === 0 ||
        (yield* Effect.forEach(dependsOnTaskIds, (id) =>
          deps.repository
            .getTask(id)
            .pipe(Effect.mapError(toServiceError("Failed to load task dependency."))),
        )).every((option) => Option.isSome(option) && option.value.status === "done");
      const now = isoNow();
      const task: ProjectTask = {
        id: taskId,
        projectId: input.projectId,
        goalId: input.goalId,
        title: input.title,
        description: input.description ?? null,
        acceptanceCriteria: input.acceptanceCriteria ?? null,
        status: ready ? "ready" : "planned",
        dependsOnTaskIds,
        assignedThreadId: null,
        repairCount: 0,
        archivedAt: null,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      const saved = yield* deps.repository
        .saveTask(task, null)
        .pipe(Effect.mapError(toServiceError("Failed to create project task.")));
      yield* deps.publish({ type: "task-upserted", task: saved });
      yield* deps.appendActivity({
        projectId: input.projectId,
        kind: "task-created",
        actorKind: principal.kind === "user" ? "user" : "coordinator",
        actorThreadId: principal.kind === "user" ? null : principal.threadId,
        goalId: saved.goalId,
        taskId: saved.id,
        source: null,
        summary: `Created task: ${saved.title}`,
        createdAt: now,
      });
      yield* deps.storeReceipt(input.requestId, input.projectId, "createTask", saved);
      return saved;
    });

  const updateTask: ProjectAgentServiceShape["updateTask"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as ProjectTask,
      );
      if (existingReceipt) return existingReceipt;
      const current = yield* deps.repository.getTask(input.taskId).pipe(
        Effect.mapError(toServiceError("Failed to load project task.")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(fail("Task was not found.", "not-found")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (current.projectId !== input.projectId) {
        return yield* Effect.fail(fail("Task does not belong to this project.", "forbidden"));
      }
      if (principal.kind === "worker" && principal.taskId !== current.id) {
        return yield* Effect.fail(
          fail("A worker can only update the task it was assigned.", "forbidden"),
        );
      }
      const wantsAccept = input.accept === true || input.status === "done";
      if (wantsAccept) {
        if (!canAcceptTask(principal, input.projectId)) {
          return yield* Effect.fail(
            fail(
              principal.kind === "worker"
                ? "A finished provider turn updates an attempt. It cannot mark a task done."
                : "A worker cannot mark a task accepted. Acceptance requires the coordinator or user.",
              "forbidden",
            ),
          );
        }
        if (
          current.status !== "review" &&
          current.status !== "ready" &&
          current.status !== "running"
        ) {
          return yield* Effect.fail(
            fail("Only reviewed work can be accepted against recorded evidence.", "invalid"),
          );
        }
        const evidence = yield* deps.repository
          .listEvidenceForTask(current.id)
          .pipe(Effect.mapError(toServiceError("Failed to load task evidence.")));
        if (evidence.length === 0) {
          return yield* Effect.fail(fail("Acceptance requires recorded evidence.", "invalid"));
        }
      }
      const dependsOnTaskIds = input.dependsOnTaskIds ?? current.dependsOnTaskIds;
      if (input.dependsOnTaskIds) {
        const edges = yield* deps.repository
          .listTaskEdges(input.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to load task dependencies.")));
        if (
          detectProjectTaskDependencyCycle({
            taskId: current.id,
            dependsOnTaskIds,
            edges,
          })
        ) {
          return yield* Effect.fail(fail("Task dependencies cannot form a cycle.", "cycle"));
        }
        for (const dependencyId of dependsOnTaskIds) {
          const dependency = yield* deps.repository
            .getTask(dependencyId)
            .pipe(Effect.mapError(toServiceError("Failed to load a task dependency.")));
          if (Option.isNone(dependency) || dependency.value.projectId !== input.projectId) {
            return yield* Effect.fail(
              fail("Task dependencies must belong to the same project.", "invalid"),
            );
          }
        }
      }
      const nextStatus: ProjectTaskStatus = wantsAccept ? "done" : (input.status ?? current.status);
      const updated: ProjectTask = {
        ...current,
        title: input.title ?? current.title,
        description: input.description === undefined ? current.description : input.description,
        acceptanceCriteria:
          input.acceptanceCriteria === undefined
            ? current.acceptanceCriteria
            : input.acceptanceCriteria,
        status: nextStatus,
        dependsOnTaskIds,
        archivedAt:
          input.archived === undefined
            ? current.archivedAt
            : input.archived
              ? (current.archivedAt ?? isoNow())
              : null,
        revision: current.revision + 1,
        updatedAt: isoNow(),
      };
      const saved = yield* deps.repository
        .saveTask(updated, input.expectedRevision)
        .pipe(Effect.mapError(toServiceError("Failed to update project task.")));
      if (wantsAccept) {
        yield* unblockDependents(saved);
      }
      yield* deps.publish({ type: "task-upserted", task: saved });
      yield* deps.appendActivity({
        projectId: input.projectId,
        kind: wantsAccept ? "task-accepted" : "task-updated",
        actorKind:
          principal.kind === "worker"
            ? "worker"
            : principal.kind === "coordinator"
              ? "coordinator"
              : "user",
        actorThreadId: principal.kind === "user" ? null : principal.threadId,
        goalId: saved.goalId,
        taskId: saved.id,
        source: null,
        summary: wantsAccept ? `Accepted task: ${saved.title}` : `Updated task: ${saved.title}`,
        createdAt: saved.updatedAt,
      });
      yield* deps.storeReceipt(input.requestId, input.projectId, "updateTask", saved);
      return saved;
    });

  const listActivity: ProjectAgentServiceShape["listActivity"] = (input, principal) =>
    deps.requireProjectAccess(principal, input.projectId).pipe(
      Effect.andThen(
        deps.repository
          .listActivity({
            projectId: input.projectId,
            limit: input.limit ?? 50,
            ...(decodeProjectAgentListCursor(input.cursor)
              ? { cursor: decodeProjectAgentListCursor(input.cursor)! }
              : {}),
          })
          .pipe(Effect.mapError(toServiceError("Failed to list project activity."))),
      ),
      Effect.map((activity) => ({
        activity,
        nextCursor:
          activity.length === (input.limit ?? 50)
            ? encodeProjectAgentListCursor({
                createdAt: activity[activity.length - 1]!.createdAt,
                id: activity[activity.length - 1]!.id,
                sequence: activity[activity.length - 1]!.sequence,
              })
            : null,
      })),
    );

  const listDocuments: ProjectAgentServiceShape["listDocuments"] = (input, principal) =>
    deps.requireProjectAccess(principal, input.projectId).pipe(
      Effect.andThen(
        deps.repository
          .listDocumentHeads(input.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to list project documents."))),
      ),
      Effect.map((documents) => ({
        documents: input.prefix
          ? documents.filter((doc) => doc.logicalPath.startsWith(input.prefix!))
          : documents,
      })),
    );

  const readDocument: ProjectAgentServiceShape["readDocument"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      const logicalPath = normalizeProjectDocumentPath(input.logicalPath);
      const head = yield* deps.repository.getDocumentHead(input.projectId, logicalPath).pipe(
        Effect.mapError(toServiceError("Failed to load document head.")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(fail("Document was not found.", "not-found")),
            onSome: Effect.succeed,
          }),
        ),
      );
      const document = yield* deps.repository
        .readDocumentRevision({
          projectId: input.projectId,
          logicalPath,
          ...(input.revision ? { revision: input.revision } : {}),
        })
        .pipe(
          Effect.mapError(toServiceError("Failed to read project document.")),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(fail("Document revision was not found.", "not-found")),
              onSome: Effect.succeed,
            }),
          ),
        );
      const disk = yield* readProjectDocumentMirror({
        stateDir: deps.serverConfig.stateDir,
        projectId: input.projectId,
        logicalPath,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      const diskHash = disk === null ? null : hashDocumentContent(disk);
      const syncedMarker = head.diskHash ?? head.contentHash;
      const conflictPending =
        diskHash !== null && diskHash !== syncedMarker && diskHash !== head.contentHash;
      const history = yield* deps.repository
        .listDocumentHistory({ projectId: input.projectId, logicalPath })
        .pipe(Effect.mapError(toServiceError("Failed to load document history.")));
      return {
        head: { ...head, diskHash, conflictPending },
        document,
        history,
      };
    });

  const writeDocument: ProjectAgentServiceShape["writeDocument"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      const existingReceipt = yield* deps.replayReceipt(
        input.requestId,
        input.projectId,
        (json) => JSON.parse(json) as ProjectDocumentRevision,
      );
      if (existingReceipt) return existingReceipt;
      const logicalPath = normalizeProjectDocumentPath(input.logicalPath);
      if (isMemoryDocumentPath(logicalPath)) {
        const allowed = canWriteMemoryDocument({
          logicalPath,
          principalKind: principal.kind,
          principalThreadId: principal.kind === "user" ? null : principal.threadId,
        });
        if (!allowed) {
          return yield* Effect.fail(
            fail("This principal cannot write that memory document.", "forbidden"),
          );
        }
        if (
          logicalPath === MEMORY_AUTO_DOCUMENT_PATH &&
          principal.kind !== "user" &&
          input.expectedRevision === undefined
        ) {
          return yield* Effect.fail(
            fail("Coordinator memory writes require the latest revision.", "conflict"),
          );
        }
      } else if (isGeneratedDocumentPath(logicalPath) && principal.kind !== "user") {
        return yield* Effect.fail(
          fail("Generated views cannot be overwritten directly.", "forbidden"),
        );
      }
      if (isUserOwnedDocumentPath(logicalPath) && !canWriteUserOwnedDocuments(principal)) {
        return yield* Effect.fail(
          fail("Only the user can edit project instructions and notes.", "forbidden"),
        );
      }
      if (isInboxDocumentPath(logicalPath)) {
        const allowed =
          principal.kind === "user" ||
          principal.kind === "coordinator" ||
          (principal.kind === "worker" && logicalPath.startsWith(`inbox/${principal.threadId}/`));
        if (!allowed) {
          return yield* Effect.fail(
            fail("Workers can only write their own inbox entries.", "forbidden"),
          );
        }
      }
      if (
        isCoordinatorCuratedDocumentPath(logicalPath) &&
        principal.kind !== "user" &&
        principal.kind !== "coordinator"
      ) {
        return yield* Effect.fail(
          fail(
            "Only the user or the coordinator can rewrite curated project knowledge.",
            "forbidden",
          ),
        );
      }
      if (
        (principal.kind === "group-member" || principal.kind === "unmanaged") &&
        !isMemoryDocumentPath(logicalPath)
      ) {
        return yield* Effect.fail(
          fail("This thread has no write access to project documents.", "forbidden"),
        );
      }
      const head = yield* deps.repository
        .getDocumentHead(input.projectId, logicalPath)
        .pipe(Effect.mapError(toServiceError("Failed to load document head.")));
      const currentRevision = Option.isSome(head) ? head.value.revision : 0;
      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
        return yield* Effect.fail(
          fail("Document changed. Reload and retry with the latest revision.", "conflict"),
        );
      }
      const disk = yield* readProjectDocumentMirror({
        stateDir: deps.serverConfig.stateDir,
        projectId: input.projectId,
        logicalPath,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      const diskHash = disk === null ? null : hashDocumentContent(disk);
      // A stale mirror from a previous failed materialize is not an external change; the write overwrites it.
      if (Option.isSome(head) && !input.importExternal && diskHash !== null) {
        const syncedMarker = head.value.diskHash ?? head.value.contentHash;
        if (diskHash !== syncedMarker && diskHash !== head.value.contentHash) {
          return yield* Effect.fail(
            fail(
              "The Markdown file changed outside Qooqi. Import the external copy explicitly instead of overwriting it.",
              "conflict",
            ),
          );
        }
      }
      const content = input.importExternal && disk !== null ? disk : input.content;
      const now = isoNow();
      const revision: ProjectDocumentRevision = {
        id: branded.document(),
        projectId: input.projectId,
        logicalPath,
        revision: currentRevision + 1,
        content,
        contentHash: hashDocumentContent(content),
        authorKind:
          principal.kind === "user"
            ? "user"
            : principal.kind === "coordinator"
              ? "coordinator"
              : "worker",
        authorThreadId: principal.kind === "user" ? null : principal.threadId,
        sources: input.sources ?? [],
        createdAt: now,
      };
      const saved = yield* deps.repository
        .writeDocument({
          revision,
          expectedRevision: currentRevision === 0 ? null : currentRevision,
          // Keep the previous disk marker until the mirror write confirms, so a failed materialize leaves head.diskHash equal to the real file.
          diskHash: Option.isSome(head) ? head.value.diskHash : revision.contentHash,
          conflictPending: false,
        })
        .pipe(Effect.mapError(toServiceError("Failed to write project document.")));
      yield* writeProjectDocumentMirror({
        stateDir: deps.serverConfig.stateDir,
        projectId: input.projectId,
        logicalPath,
        content,
      }).pipe(Effect.mapError(toServiceError("Failed to materialize project document.")));
      yield* deps.repository
        .markDocumentDiskSynced({
          projectId: input.projectId,
          logicalPath,
          diskHash: revision.contentHash,
        })
        .pipe(Effect.mapError(toServiceError("Failed to record the synced document.")));
      yield* deps.publish({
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
      yield* deps.appendActivity({
        projectId: input.projectId,
        kind: "document-written",
        actorKind: revision.authorKind,
        actorThreadId: revision.authorThreadId,
        goalId: null,
        taskId: null,
        source: { path: logicalPath },
        summary: `Wrote ${logicalPath}`,
        createdAt: now,
      });
      if (isMemoryNoteDocumentPath(logicalPath)) {
        const firstLine = content.split("\n").find((line) => line.trim().length > 0) ?? "";
        const title = sanitizeMemoryTitle(firstLine.replace(/^#+\s*/, "")).slice(0, 60) || "Note";
        yield* deps.updateMemoryIndex({
          projectId: input.projectId,
          logicalPath,
          title,
          summary: memoryNoteSummary(content.replace(/^#[^\n]*\n/, "")),
        });
      }
      yield* deps.storeReceipt(input.requestId, input.projectId, "writeDocument", saved);
      return saved;
    });

  const exportDocuments: ProjectAgentServiceShape["exportDocuments"] = (input, principal) =>
    Effect.gen(function* () {
      if (!isUserPrincipal(principal)) {
        return yield* Effect.fail(
          fail("Exporting project documents is a user action.", "forbidden"),
        );
      }
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      if (input.logicalPaths.length > 50) {
        return yield* Effect.fail(fail("Export at most 50 documents at a time.", "invalid"));
      }
      const exportedPaths: string[] = [];
      for (const rawPath of input.logicalPaths) {
        const logicalPath = normalizeProjectDocumentPath(rawPath);
        const document = yield* deps.repository
          .readDocumentRevision({ projectId: input.projectId, logicalPath })
          .pipe(Effect.mapError(toServiceError("Failed to read document for export.")));
        if (Option.isNone(document)) continue;
        const destination = path.resolve(input.destinationDirectory, logicalPath);
        if (!destination.startsWith(path.resolve(input.destinationDirectory))) {
          return yield* Effect.fail(
            fail("Export destination escaped the chosen directory.", "invalid"),
          );
        }
        yield* Effect.tryPromise({
          try: async () => {
            await fs.mkdir(path.dirname(destination), { recursive: true });
            await fs.writeFile(destination, document.value.content, "utf8");
          },
          catch: (cause) => cause,
        }).pipe(Effect.mapError(toServiceError("Failed to export project document.")));
        exportedPaths.push(destination);
      }
      return { exportedPaths };
    });

  const refreshDigest: ProjectAgentServiceShape["refreshDigest"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      yield* generateDigestNow(input.projectId);
      return yield* buildOverview(input.projectId);
    });

  const scheduleDigest: ProjectAgentServiceShape["scheduleDigest"] = (projectId) =>
    Effect.gen(function* () {
      yield* Ref.update(deps.digestPending, (pending) => new Set(pending).add(projectId));
      const timers = yield* Ref.get(deps.digestTimer);
      if (timers.has(projectId)) return;
      yield* Ref.update(deps.digestTimer, (current) => new Set(current).add(projectId));
      yield* Effect.sleep(Duration.millis(PROJECT_AGENT_DIGEST_DEBOUNCE_MS)).pipe(
        Effect.andThen(runDigestQueue(projectId)),
        Effect.catch(() => Effect.void),
        Effect.ensuring(
          Effect.gen(function* () {
            yield* Ref.update(deps.digestTimer, (current) => {
              const next = new Set(current);
              next.delete(projectId);
              return next;
            });
            // A schedule landing between the last pending check and the timer release must not be dropped; re-arm.
            const pending = yield* Ref.get(deps.digestPending);
            if (pending.has(projectId)) {
              yield* scheduleDigest(projectId);
            }
          }),
        ),
        Effect.forkChild,
      );
    }).pipe(Effect.asVoid, notifyAfterCommit);

  const listEvidence: ProjectAgentServiceShape["listEvidence"] = (input, principal) =>
    Effect.gen(function* () {
      yield* deps.requireProjectAccess(principal, input.projectId);
      const task = yield* deps.repository.getTask(input.taskId).pipe(
        Effect.mapError(toServiceError("Failed to load project task.")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(fail("Task was not found.", "not-found")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (task.projectId !== input.projectId) {
        return yield* Effect.fail(fail("Task does not belong to this project.", "forbidden"));
      }
      const evidence = yield* deps.repository
        .listEvidenceForTask(input.taskId)
        .pipe(Effect.mapError(toServiceError("Failed to list task evidence.")));
      return { evidence };
    });

  const listThreadIndex: ProjectAgentServiceShape["listThreadIndex"] = (input, principal) =>
    deps.requireProjectAccess(principal, input.projectId).pipe(
      Effect.andThen(
        deps.repository
          .listThreadIndex(input.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to list project threads."))),
      ),
      Effect.map((threads) => ({ threads })),
    );

  const excludeThread: ProjectAgentServiceShape["excludeThread"] = (input, principal) =>
    Effect.gen(function* () {
      if (!isUserPrincipal(principal)) {
        return yield* Effect.fail(fail("Thread coverage is a user action.", "forbidden"));
      }
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      yield* deps.requireConfig(input.projectId);
      const existing = yield* deps.repository
        .listThreadIndex(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load thread coverage.")));
      const current = existing.find((entry) => entry.threadId === input.threadId);
      const entry = {
        projectId: input.projectId,
        threadId: input.threadId,
        excluded: input.excluded,
        archived: current?.archived ?? false,
        summaryStatus: input.excluded
          ? ("skipped" as const)
          : (current?.summaryStatus ?? "pending"),
        lastUpdatedAt: isoNow(),
        lastSummarizedAt: current?.lastSummarizedAt ?? null,
      };
      yield* deps.repository
        .upsertThreadIndex(entry)
        .pipe(Effect.mapError(toServiceError("Failed to update thread coverage.")));
      yield* deps.publishThreadIndexUpserts(input.projectId, [entry]);
      yield* scheduleDigest(input.projectId);
      return entry;
    });

  const backfillSummaries: ProjectAgentServiceShape["backfillSummaries"] = (input, principal) =>
    Effect.gen(function* () {
      if (!isUserPrincipal(principal)) {
        return yield* Effect.fail(fail("Historical backfill is a user action.", "forbidden"));
      }
      yield* deps.resolveGroupCoordinatorProject(input.projectId);
      const index = yield* deps.repository
        .listThreadIndex(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load pending threads.")));
      const pending = index.filter((entry) => !entry.excluded && entry.summaryStatus === "pending");
      for (const entry of pending.slice(0, PROJECT_AGENT_INITIAL_SUMMARY_THREAD_COUNT)) {
        yield* deps.repository
          .upsertThreadIndex({
            ...entry,
            summaryStatus: "covered",
            lastSummarizedAt: isoNow(),
          })
          .pipe(Effect.mapError(toServiceError("Failed to backfill thread summary.")));
      }
      yield* generateDigestNow(input.projectId);
      return yield* buildOverview(input.projectId);
    });

  const buildContextPacket: ProjectAgentServiceShape["buildContextPacket"] = (
    projectId,
    threadId,
  ) =>
    Effect.gen(function* () {
      const principal = yield* deps.resolvePrincipalForThread(threadId);
      yield* deps.requireProjectAccess(principal, projectId);
      yield* deps.requireConfig(projectId);
      const goal = yield* deps.repository
        .getActiveGoal(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load project goal.")));
      const instructions = yield* deps.repository
        .readDocumentRevision({ projectId, logicalPath: "instructions.md" })
        .pipe(Effect.mapError(toServiceError("Failed to load instructions.")));
      const decisions = yield* deps.repository
        .readDocumentRevision({ projectId, logicalPath: "decisions.md" })
        .pipe(Effect.mapError(toServiceError("Failed to load decisions.")));
      const playbook = yield* deps.repository
        .readDocumentRevision({
          projectId,
          logicalPath: PROJECT_BOT_PLAYBOOK_PATH,
        })
        .pipe(Effect.mapError(toServiceError("Failed to load project bot playbook.")));
      const tasks = yield* deps.repository
        .listTasks({ projectId, includeArchived: false, limit: 40 })
        .pipe(Effect.mapError(toServiceError("Failed to load tasks for context.")));
      const digest = yield* deps.repository
        .getDigest(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load digest coverage.")));
      const sections = [
        { label: "Watch", text: PROJECT_BOT_WATCH_RULES },
        {
          label: "Goal",
          text: Option.isSome(goal)
            ? goal.value.objective
            : "None. Only create a goal if the user asked for one.",
        },
        {
          label: "Instructions",
          text: Option.isSome(instructions) ? instructions.value.content : "",
        },
        {
          label: "Decisions",
          text: Option.isSome(decisions) ? decisions.value.content : "",
        },
        {
          label: "Playbook",
          text: Option.isSome(playbook) ? playbook.value.content : PROJECT_BOT_PLAYBOOK,
        },
        {
          label: "Tasks",
          text: tasks.map((task) => `- ${task.status} ${task.title}`).join("\n"),
        },
      ];
      const budget = truncateToContextBudget(sections);
      return {
        projectId,
        goal: Option.getOrNull(goal),
        instructions: Option.isSome(instructions) ? instructions.value.content : "",
        relevantDecisions: Option.isSome(decisions) ? decisions.value.content : "",
        tasks,
        documentReferences: [
          "instructions.md",
          "decisions.md",
          "overview.md",
          PROJECT_BOT_PLAYBOOK_PATH,
        ],
        historicalCoverage: Option.isSome(digest) ? digest.value.historicalCoverage : "none",
        characterCount: budget.characterCount,
      };
    });

  const formatContextPacketForTurn: ProjectAgentServiceShape["formatContextPacketForTurn"] = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const principal = yield* deps.resolvePrincipalForThread(threadId);
      if (
        principal.kind !== "coordinator" &&
        principal.kind !== "worker" &&
        principal.kind !== "group-member"
      ) {
        return "";
      }
      const role: HubContextPacketRole = principal.kind;
      const isCoordinator = role === "coordinator";
      const isMate = isCoordinator && (yield* deps.isMateHub(principal.projectId));
      if (isMate && requiresServerAlto() && !(yield* Effect.promise(checkServerAltoAccess))) {
        return "";
      }
      const config = yield* deps.repository
        .getConfig(principal.projectId)
        .pipe(Effect.catch(() => Effect.succeed(Option.none())));
      if (principal.kind === "coordinator") {
        yield* deps
          .ensureProjectBotPlaybook(principal.projectId)
          .pipe(Effect.catch(() => Effect.void));
        if (Option.isSome(config)) {
          yield* deps.ensureProjectBotHeartbeat(config.value).pipe(Effect.catch(() => Effect.void));
        }
      }
      const packet = yield* buildContextPacket(principal.projectId, threadId);
      const workItem =
        principal.kind === "worker" && Option.isSome(deps.hubWorkRepository)
          ? yield* deps.hubWorkRepository.value
              .findByWorker(threadId)
              .pipe(Effect.catch(() => Effect.succeed(null)))
          : null;
      const playbook = isCoordinator
        ? yield* deps.repository
            .readDocumentRevision({
              projectId: principal.projectId,
              logicalPath: PROJECT_BOT_PLAYBOOK_PATH,
            })
            .pipe(Effect.catch(() => Effect.succeed(Option.none())))
        : Option.none();
      const coordinatorThreadId = Option.isSome(config) ? config.value.coordinatorThreadId : null;
      const assigned = isCoordinator
        ? yield* deps
            .assignedWorkerThreadIds(principal.projectId)
            .pipe(Effect.catch(() => Effect.succeed(new Set<ThreadId>())))
        : new Set<ThreadId>();
      const workerThreadIds = [...assigned].filter((id) => id !== coordinatorThreadId);
      const workerShells =
        workerThreadIds.length > 0
          ? yield* deps.snapshotQuery
              .getThreadShellsByIds(workerThreadIds)
              .pipe(Effect.catch(() => Effect.succeed([])))
          : [];
      const workerShellById = new Map(workerShells.map((shell) => [shell.id, shell] as const));
      const workerLines: string[] = [];
      for (const workerThreadId of workerThreadIds) {
        const shell = workerShellById.get(workerThreadId);
        workerLines.push(
          formatWorkerWatchLine({
            title: shell?.title ?? "Worker thread",
            threadId: workerThreadId,
            status: shell?.session?.status ?? "missing",
            lastError: shell?.session?.lastError ?? "thread is gone",
          }),
        );
      }
      const reports =
        workerThreadIds.length > 0
          ? yield* deps.repository
              .readDocumentRevisions({
                projectId: principal.projectId,
                logicalPaths: workerThreadIds.map((id) => workerInboxReportPath(id)),
              })
              .pipe(Effect.catch(() => Effect.succeed([])))
          : [];
      const workerReports = reports
        .map((report) => report.content.trim())
        .filter((content) => content.length > 0);
      const groupGoal = Option.isSome(config) ? (config.value.goal?.trim() ?? "") : "";
      const memoryEnabled = Option.isSome(config) ? Boolean(config.value.autoMemoryEnabled) : false;
      // The MEMORY.md index loads for every group thread regardless of the auto-memory switch, which only gates the extra thread docs.
      const memoryIndex = yield* deps.repository
        .readDocumentRevision({
          projectId: principal.projectId,
          logicalPath: MEMORY_AUTO_DOCUMENT_PATH,
        })
        .pipe(Effect.catch(() => Effect.succeed(Option.none())));
      const memoryIndexText =
        Option.isSome(memoryIndex) && memoryIndex.value.content.trim().length > 0
          ? memoryIndex.value.content.trim()
          : "Empty. Save hub-wide memory with qooqi_project_remember.";
      const groupLibraryRoot = Option.isSome(config)
        ? yield* deps
            .resolveGroupLibraryRoot(principal.projectId)
            .pipe(Effect.map(({ root }) => root))
            .pipe(Effect.catch(() => Effect.succeed("unavailable")))
        : "unavailable";
      const memoryHeads = memoryEnabled
        ? (yield* deps.repository
            .listDocumentHeads(principal.projectId)
            .pipe(Effect.catch(() => Effect.succeed([]))))
            .filter((head) => isMemoryThreadDocumentPath(head.logicalPath))
            .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        : [];
      const memoryDocuments =
        memoryHeads.length > 0
          ? yield* deps.repository
              .readDocumentRevisions({
                projectId: principal.projectId,
                logicalPaths: memoryHeads.map((head) => head.logicalPath),
              })
              .pipe(Effect.catch(() => Effect.succeed([])))
          : [];
      const memoryByPath = new Map(
        memoryDocuments.map((document) => [document.logicalPath, document.content] as const),
      );
      const memorySections: string[] = [];
      for (const head of memoryHeads) {
        const content = memoryByPath.get(head.logicalPath)?.trim();
        if (content) {
          memorySections.push(`### ${head.logicalPath}\n${content}`);
        }
      }
      const activeGoalObjective = packet.goal?.objective?.trim() ?? "";
      // The budget cuts the tail, so order by priority: user instructions and the memory index lead, rebuildable state trails.
      const budget = truncateToContextBudget([
        {
          label: sectionLabel("Instructions (user-owned)", "user-instructions"),
          text: packet.instructions,
        },
        { label: sectionLabel("Hub memory index", "hub-records"), text: memoryIndexText },
        ...(workItem && workItem.projectId === principal.projectId
          ? [
              {
                label: sectionLabel("Assigned Hub task", "server-state"),
                text: `Work item: ${workItem.id}\nTask: ${workItem.title}\nProgress revision: ${workItem.progress?.revision ?? 0}\nReport your own checklist with qooqi_hub_update_progress using this workItemId and expectedRevision. Read the current revision with qooqi_hub_list_work before updating after a conflict. Checklist completion does not finish the task or release its worker slot.`,
              },
            ]
          : []),
        ...(isCoordinator &&
        (!isMate || (Option.isSome(playbook) && playbook.value.authorKind === "user"))
          ? [
              {
                label: sectionLabel(
                  "Playbook",
                  Option.isSome(playbook) && playbook.value.authorKind === "user"
                    ? "user-instructions"
                    : "host-policy",
                ),
                text: Option.isSome(playbook) ? playbook.value.content : PROJECT_BOT_PLAYBOOK,
              },
            ]
          : []),
        ...(groupGoal
          ? [{ label: sectionLabel("Objective", "user-instructions"), text: groupGoal }]
          : []),
        ...(groupGoal.length > 0 && activeGoalObjective === groupGoal
          ? []
          : [
              {
                label: sectionLabel("Goal", "server-state"),
                text:
                  packet.goal?.objective ?? "None. Only create a goal if the user asked for one.",
              },
            ]),
        ...(isCoordinator
          ? []
          : [
              {
                label: sectionLabel("Hub tools", "host-policy"),
                // A worker's thread lives in a repository project, so qooqi_context reports that project, not the hub: name the hub id here.
                text: `Save shared hub memory with qooqi_project_remember {projectId: "${principal.projectId}"}; deliver files to the hub Library with qooqi_project_library_add — sources must be inside your own workspace.`,
              },
            ]),
        {
          label: sectionLabel("Linked repositories", "server-state"),
          text: yield* Effect.gen(function* () {
            const linkedIds = Option.isSome(config) ? (config.value.linkedProjectIds ?? []) : [];
            if (linkedIds.length === 0) return "None linked yet.";
            const shells = yield* deps.snapshotQuery
              .getProjectShellsByIds(linkedIds)
              .pipe(Effect.catch(() => Effect.succeed([])));
            if (shells.length === 0) return "None linked yet.";
            const linked = shells
              .map((shell) => `- ${shell.title} (${shell.workspaceRoot})`)
              .join("\n");
            const ownWorktree =
              principal.kind === "worker"
                ? yield* deps.snapshotQuery.getThreadShellById(threadId).pipe(
                    Effect.map((shell) => (Option.isSome(shell) ? shell.value.worktreePath : null)),
                    Effect.catch(() => Effect.succeed(null)),
                  )
                : null;
            return ownWorktree
              ? `${linked}\nThese are the original checkouts. Your task runs in its own worktree at ${ownWorktree}: read, edit, and run commands there, never in the paths above.`
              : linked;
          }),
        },
        {
          label: sectionLabel("Thread model default", "server-state"),
          text:
            Option.isSome(config) && config.value.workerRouting?.modelSelection !== undefined
              ? `${config.value.workerRouting.modelSelection.provider} ${config.value.workerRouting.modelSelection.model}`
              : "Provider default.",
        },
        { label: sectionLabel("Library root", "server-state"), text: groupLibraryRoot },
        ...(isCoordinator && !isMate
          ? [{ label: sectionLabel("Watch", "host-policy"), text: PROJECT_BOT_WATCH_RULES }]
          : []),
        ...(isCoordinator
          ? [
              {
                label: sectionLabel("Workers", "server-state"),
                text: workerLines.length > 0 ? workerLines.join("\n") : "No workers yet.",
              },
              {
                label: sectionLabel("Worker reports", "agent-report"),
                text:
                  workerReports.length > 0
                    ? workerReports.join("\n\n")
                    : "None yet. Qooqi writes inbox/<threadId>/report.md when a worker finishes or dies.",
              },
            ]
          : []),
        ...(memoryEnabled && memorySections.length > 0
          ? [{ label: sectionLabel("Memory", "hub-records"), text: memorySections.join("\n\n") }]
          : []),
        { label: sectionLabel("Decisions", "hub-records"), text: packet.relevantDecisions },
        {
          label: sectionLabel("Tasks", "server-state"),
          text: packet.tasks.map((task) => `- ${task.status} ${task.title}`).join("\n"),
        },
      ]);
      return [
        "Hub context packet (server state, user-owned instructions and contextual documents; additional documents via qooqi_project_read_document):",
        isMate ? renderMateHubIntro(principal.projectId) : hubContextPacketRoleIntro(role),
        HUB_CONTEXT_PACKET_PROVENANCE_LEGEND,
        budget.packet,
        packet.historicalCoverage === "partial"
          ? "Historical coverage is partial; remaining threads are not yet summarized."
          : "",
      ]
        .filter((section) => section.length > 0)
        .join("\n\n");
    });

  const reportResult: ProjectAgentServiceShape["reportResult"] = (input, principal) =>
    Effect.gen(function* () {
      if (
        principal.kind !== "worker" &&
        principal.kind !== "coordinator" &&
        principal.kind !== "user"
      ) {
        return yield* Effect.fail(fail("Unknown principal.", "forbidden"));
      }
      yield* deps.requireProjectAccess(principal, input.projectId);
      const task = yield* deps.repository.getTask(input.taskId).pipe(
        Effect.mapError(toServiceError("Failed to load project task.")),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(fail("Task was not found.", "not-found")),
            onSome: Effect.succeed,
          }),
        ),
      );
      if (task.projectId !== input.projectId) {
        return yield* Effect.fail(fail("Task does not belong to this project.", "forbidden"));
      }
      if (principal.kind === "worker" && principal.taskId !== task.id) {
        return yield* Effect.fail(fail("Workers can only report their own task.", "forbidden"));
      }
      const now = isoNow();
      yield* deps.repository
        .saveEvidence({
          id: branded.evidence(),
          projectId: input.projectId,
          taskId: task.id,
          attemptId: input.attemptId ?? null,
          kind: input.evidenceKind ?? "message",
          classification: "reported",
          authorKind: principal.kind === "user" ? "user" : principal.kind,
          authorThreadId: principal.kind === "user" ? null : principal.threadId,
          sourceThreadId: principal.kind === "user" ? null : principal.threadId,
          sourceMessageId: null,
          sourceTurnId: null,
          summary: input.summary,
          createdAt: now,
        })
        .pipe(Effect.mapError(toServiceError("Failed to record evidence.")));
      if (principal.kind !== "user") {
        const workerOption = yield* deps.repository
          .findManagedWorkerByThread(principal.threadId)
          .pipe(Effect.catch(() => Effect.succeed(Option.none())));
        if (Option.isSome(workerOption)) {
          const worker = workerOption.value;
          yield* deps.repository
            .saveManagedWorkerMonitor({
              worker: {
                ...worker,
                resultSummary: input.summary,
                resultAt: now,
                updatedAt: now,
              },
              expectedUpdatedAt: worker.updatedAt,
            })
            .pipe(Effect.catch(() => Effect.void));
        }
      }
      if (task.status === "running") {
        const reviewed: ProjectTask = {
          ...task,
          status: "review",
          revision: task.revision + 1,
          updatedAt: now,
        };
        const saved = yield* deps.repository
          .saveTask(reviewed, task.revision)
          .pipe(Effect.mapError(toServiceError("Failed to move task to review.")));
        yield* deps.publish({ type: "task-upserted", task: saved });
      }
      return yield* deps.appendActivity({
        projectId: input.projectId,
        kind: "attempt-recorded",
        actorKind: principal.kind === "user" ? "user" : principal.kind,
        actorThreadId: principal.kind === "user" ? null : principal.threadId,
        goalId: task.goalId,
        taskId: task.id,
        source: null,
        summary: `Worker outcome recorded; task remains under review until accepted. ${input.summary}`,
        createdAt: now,
      });
    });

  return {
    indexProjectThreads,
    buildOverview,
    getOverview,
    listSummaries,
    startGoal,
    updateGoal,
    pauseGoal,
    resumeGoal,
    stopGoal,
    listTasks,
    createTask,
    updateTask,
    listActivity,
    listDocuments,
    readDocument,
    writeDocument,
    exportDocuments,
    refreshDigest,
    scheduleDigest,
    listEvidence,
    listThreadIndex,
    excludeThread,
    backfillSummaries,
    formatContextPacketForTurn,
    reportResult,
    buildContextPacket,
  };
}
