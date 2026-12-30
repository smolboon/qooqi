import { createHash } from "node:crypto";

import {
  CommandId,
  EventId,
  hubWorkItem,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
  type ProjectActivity,
  type ProjectAgentConfig,
  type ProjectAgentStreamEvent,
  type ProjectId,
  type ProjectManagedWorker,
  type ProjectTaskId,
  type ProviderSession,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { isThreadActivelyWorking } from "@qooqi/shared/groupThreadState";
import { resolveThreadWorkspaceCwd } from "@qooqi/shared/threadEnvironment";
import { Clock, Effect, Option } from "effect";

import {
  canonicalImportPath,
  findImportGitWorkspace,
  importDirectoryExists,
} from "../orchestration/projectImportPaths.ts";
import { resolveProviderSessionThread } from "../orchestration/providerSessionThread.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { HubWorkRepositoryShape } from "../persistence/Services/HubWorkRepository.ts";
import {
  WORKER_BATCH_ROLLUP_RETRY_OPERATION,
  workerBatchRollupRetryPrefix,
  type ProjectAgentRepositoryShape,
} from "../persistence/Services/ProjectAgentRepository.ts";
import type { ProjectionThreadSessionRepositoryShape } from "../persistence/Services/ProjectionThreadSessions.ts";
import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";
import type { ProviderRuntimeEventRepositoryShape } from "../persistence/Services/ProviderRuntimeEvents.ts";
import type { ProviderServiceShape } from "../provider/Services/ProviderService.ts";
import type { ProviderSessionDirectoryShape } from "../provider/Services/ProviderSessionDirectory.ts";
import type { ProjectAgentServiceError } from "./Errors.ts";
import {
  branded,
  disconnectedWorkerEventId,
  isLiveWorkerSession,
  isoNow,
  nonGitWorkerCompletionSourceId,
  toServiceError,
} from "./projectAgentServiceHelpers.ts";
import type { ProjectAgentServiceShape } from "./Services/ProjectAgentService.ts";
import {
  formatWorkerBatchRollup,
  formatWorkerMonitorRow,
  isFailedWorkerSessionStatus,
  isTerminalWorkerSettleOutcome,
  WORKER_DISCONNECT_GRACE_MS,
  WORKER_NEVER_STARTED_MS,
  WORKER_RECOVERY_COMMAND_PREFIX,
  WORKER_RECOVERY_MAX_ATTEMPTS,
  WORKER_RECOVERY_NUDGE_TEXT,
  WORKER_RECOVERY_REDELIVER_DELAY_MS,
  WORKER_STUCK_RUNNING_QUIET_MS,
  WORKER_STUCK_WAITING_MS,
  WORKER_TOOL_OVERTIME_MS,
  workerMonitorNoticeForEvent,
} from "./workerHealth.ts";

export interface ProjectAgentWorkerHealthAndRollupDeps {
  readonly repository: ProjectAgentRepositoryShape;
  readonly hubWorkRepository: Option.Option<HubWorkRepositoryShape>;
  readonly snapshotQuery: ProjectionSnapshotQueryShape;
  readonly projectionTurns: ProjectionTurnRepositoryShape;
  readonly providerRuntimeEvents: ProviderRuntimeEventRepositoryShape;
  readonly providerService: ProviderServiceShape;
  readonly providerSessionDirectory: ProviderSessionDirectoryShape;
  readonly projectionThreadSessionRepository: ProjectionThreadSessionRepositoryShape;
  readonly orchestrationEngine: OrchestrationEngineShape;
  readonly pendingLiveWorkerRetries: ReadonlyMap<ThreadId, string>;
  readonly withProjectLock: <A, E, R>(
    projectId: ProjectId,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly publish: (event: ProjectAgentStreamEvent) => Effect.Effect<void>;
  readonly assignedWorkerThreadIds: (
    projectId: ProjectId,
  ) => Effect.Effect<Set<ThreadId>, ProjectAgentServiceError>;
  readonly appendActivity: (
    input: Omit<ProjectActivity, "id" | "sequence">,
  ) => Effect.Effect<ProjectActivity, ProjectAgentServiceError>;
  readonly storeReceipt: (
    requestId: string,
    projectId: ProjectId,
    operation: string,
    result: unknown,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
}

export function createProjectAgentWorkerHealthAndRollup(
  deps: ProjectAgentWorkerHealthAndRollupDeps,
) {
  let ingestSettledThreadEventHandler: ProjectAgentServiceShape["ingestSettledThreadEvent"] = () =>
    Effect.void;
  let processPendingWakesHandler: ProjectAgentServiceShape["processPendingWakes"] = () =>
    Effect.void;
  let recoverPendingLiveWorkerRetriesHandler: () => Effect.Effect<void, unknown> = () =>
    Effect.void;

  const bindSettlementHandlers = (handlers: {
    readonly ingestSettledThreadEvent: ProjectAgentServiceShape["ingestSettledThreadEvent"];
    readonly processPendingWakes: ProjectAgentServiceShape["processPendingWakes"];
    readonly recoverPendingLiveWorkerRetries: () => Effect.Effect<void, unknown>;
  }): void => {
    ingestSettledThreadEventHandler = handlers.ingestSettledThreadEvent;
    processPendingWakesHandler = handlers.processPendingWakes;
    recoverPendingLiveWorkerRetriesHandler = handlers.recoverPendingLiveWorkerRetries;
  };

  // Rows carry deterministic command/activity ids so a replayed ingest or receipt can never double-post.
  const postWorkerMonitorRow = (input: {
    readonly coordinatorThreadId: ThreadId;
    readonly sourceKey: string;
    readonly tone: "info" | "approval" | "error";
    readonly kind: string;
    readonly summary: string;
    readonly payload: Record<string, unknown>;
    readonly createdAt: string;
    readonly strict?: boolean | undefined;
  }) =>
    deps.orchestrationEngine
      .dispatch({
        type: "thread.activity.append",
        commandId: CommandId.makeUnsafe(`agent-monitor:${input.sourceKey}`),
        threadId: input.coordinatorThreadId,
        activity: {
          id: EventId.makeUnsafe(`agent-monitor:${input.sourceKey}`),
          tone: input.tone,
          kind: input.kind,
          summary: input.summary,
          payload: JSON.parse(JSON.stringify(input.payload)),
          turnId: null,
          createdAt: input.createdAt,
        },
        createdAt: input.createdAt,
      })
      .pipe(
        Effect.mapError(toServiceError("Failed to post worker monitor row.")),
        Effect.catch((error) => (input.strict ? Effect.fail(error) : Effect.void)),
      );

  const completedNonGitTurn = Effect.fnUntraced(function* (shell: OrchestrationThreadShell) {
    const turn = shell.latestTurn;
    if (
      shell.session?.status !== "ready" ||
      shell.session.activeTurnId !== null ||
      turn?.state !== "completed" ||
      turn.completedAt === null
    )
      return null;
    if (
      Option.isSome(
        yield* deps.projectionTurns
          .getPendingTurnStartByThreadId({ threadId: shell.id })
          .pipe(Effect.mapError(toServiceError("Failed to resolve pending worker turn."))),
      )
    )
      return null;
    const persisted = yield* deps.projectionTurns
      .getByTurnId({ threadId: shell.id, turnId: turn.turnId })
      .pipe(Effect.mapError(toServiceError("Failed to resolve completed worker turn.")));
    if (Option.isNone(persisted) || persisted.value.startedWithoutGitWorkspace !== true)
      return null;
    const project = yield* deps.snapshotQuery
      .getProjectShellById(shell.projectId)
      .pipe(Effect.mapError(toServiceError("Failed to resolve worker workspace.")));
    if (Option.isNone(project)) return null;
    const owner = yield* resolveProviderSessionThread(deps.snapshotQuery, shell.id).pipe(
      Effect.mapError(toServiceError("Failed to resolve worker session owner.")),
    );
    const ownerId = owner?.id ?? shell.id;
    const sessions = yield* deps.providerService
      .listSessions()
      .pipe(Effect.mapError(toServiceError("Failed to resolve worker runtime workspace.")));
    const liveCwd = sessions.find((session) => session.threadId === ownerId)?.cwd;
    const binding = liveCwd
      ? Option.none()
      : yield* deps.providerSessionDirectory
          .getBinding(ownerId)
          .pipe(Effect.mapError(toServiceError("Failed to resolve persisted worker workspace.")));
    const payload = Option.isSome(binding) ? binding.value.runtimePayload : null;
    const persistedCwd =
      typeof payload === "object" &&
      payload !== null &&
      "cwd" in payload &&
      typeof payload.cwd === "string" &&
      payload.cwd.trim()
        ? payload.cwd.trim()
        : null;
    const cwd =
      liveCwd ??
      persistedCwd ??
      resolveThreadWorkspaceCwd({ ...shell, projectCwd: project.value.workspaceRoot });
    if (!cwd) return null;
    const nonGit = yield* Effect.tryPromise(async () => {
      const physical = await canonicalImportPath(cwd);
      return (
        (await importDirectoryExists(physical)) && (await findImportGitWorkspace(physical)) === null
      );
    }).pipe(
      // Unknown access is not non-Git proof; let other workers keep recovering.
      Effect.catch(() =>
        Effect.logDebug("worker completion workspace verification unavailable", {
          threadId: shell.id,
        }).pipe(Effect.as(false)),
      ),
    );
    return nonGit ? turn : null;
  });

  const persistWorkerSettlement = (input: {
    readonly worker: ProjectManagedWorker;
    readonly outcome: ProjectManagedWorker["settleOutcome"];
    readonly taskId: ProjectTaskId | null;
    readonly createdAt: string;
    readonly updatedAt?: string;
    readonly expectedTurnCommandId?: string | null;
  }) =>
    Effect.gen(function* () {
      const worker = input.worker;
      const notice = { outcome: input.outcome };
      const updated: ProjectManagedWorker = {
        ...worker,
        taskId: input.taskId ?? worker.taskId,
        settledAt: input.createdAt,
        settleOutcome: notice.outcome,
        waitingSince:
          notice.outcome === "waiting-approval" || notice.outcome === "waiting-input"
            ? (worker.waitingSince ?? input.createdAt)
            : null,
        // recoveriesUsed resets only on genuine success, so the ladder's own re-dispatches keep the count and the cap cannot loop forever.
        recoveriesUsed: notice.outcome === "completed" ? 0 : worker.recoveriesUsed,
        stuckKind: null,
        stuckSince: null,
        recoveryEpisode: null,
        recoveryStep: 0,
        nudgeAt: null,
        needsYou: false,
        needsYouAt: null,
        updatedAt: input.updatedAt ?? input.createdAt,
      };
      const saved = yield* deps.repository
        .saveManagedWorkerMonitor({ worker: updated, expectedUpdatedAt: worker.updatedAt })
        .pipe(Effect.mapError(toServiceError("Failed to update managed worker.")));
      let persistedWorker = updated;
      if (!saved.applied) {
        const fresh = yield* deps.repository
          .findManagedWorkerByThread(worker.threadId)
          .pipe(Effect.mapError(toServiceError("Failed to re-read managed worker.")));
        // An attempt-specific settlement belongs to the observed attempt, never to a newer turn that won the monitor write meanwhile.
        if (
          input.expectedTurnCommandId !== undefined &&
          Option.isSome(fresh) &&
          fresh.value.activeTurnCommandId !== input.expectedTurnCommandId
        )
          return null;
        if (Option.isNone(fresh)) return null;
        {
          persistedWorker = {
            ...updated,
            taskId: fresh.value.taskId ?? updated.taskId,
            recoveriesUsed: updated.recoveriesUsed,
            updatedAt: fresh.value.updatedAt,
          };
          const retried = yield* deps.repository
            .saveManagedWorkerMonitor({
              worker: persistedWorker,
              expectedUpdatedAt: fresh.value.updatedAt,
            })
            .pipe(Effect.mapError(toServiceError("Failed to update managed worker.")));
          if (!retried.applied) return null;
        }
      }
      return persistedWorker;
    });

  const orderWorkerBatchInboxEvent = (projectId: ProjectId, createdAt: string) =>
    Effect.gen(function* () {
      const cursor = yield* deps.repository.getCursor(projectId);
      const frozen = cursor.frozenToInboxId
        ? yield* deps.repository.getInboxEvent({
            projectId,
            inboxId: cursor.frozenToInboxId,
          })
        : Option.none();
      return new Date(
        Math.max(
          Date.parse(createdAt) + 1,
          cursor.processedThroughCreatedAt ? Date.parse(cursor.processedThroughCreatedAt) + 1 : 0,
          Option.isSome(frozen) ? Date.parse(frozen.value.createdAt) + 1 : 0,
        ),
      ).toISOString();
    }).pipe(Effect.mapError(toServiceError("Failed to order worker batch wake.")));

  const postWorkerBatchRollup = (input: {
    readonly worker: ProjectManagedWorker;
    readonly coordinatorThreadId: ThreadId;
    readonly createdAt: string;
    readonly batchWakeCovered?: boolean | undefined;
    readonly suppressRows?: boolean | undefined;
    readonly taskId?: ProjectTaskId | null;
    readonly prUrl?: string | null;
    readonly replayDelivery?: boolean | undefined;
    readonly retryWakeOrder?: true;
  }) =>
    Effect.gen(function* () {
      const worker = input.worker;
      const prUrl = input.prUrl ?? null;
      const batch = yield* deps.repository
        .listManagedWorkersByBatch({ projectId: worker.projectId, batchId: worker.batchId })
        .pipe(Effect.mapError(toServiceError("Failed to load worker batch.")));
      const peers = input.replayDelivery
        ? batch
        : batch.map((row) => (row.threadId === worker.threadId ? worker : row));

      let unstartedWork: ReadonlyArray<{
        readonly title: string;
        readonly state: string;
      }> = [];
      if (worker.batchId.startsWith("hub-work-batch:")) {
        if (Option.isNone(deps.hubWorkRepository)) return true;
        const anchor = yield* deps.hubWorkRepository.value
          .findByWorker(worker.threadId)
          .pipe(Effect.mapError(toServiceError("Failed to load hub batch scope.")));
        if (!anchor) return true;
        const workItems = (yield* deps.hubWorkRepository.value
          .list(worker.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to load hub batch work.")))).filter(
          (record) => record.scopeKey === anchor.scopeKey,
        );
        unstartedWork = workItems.filter((record) => record.workerThreadId === null);
        const peerById = new Map(peers.map((peer) => [peer.threadId, peer]));
        if (
          workItems.some((record) => {
            if (record.slotHeld) return true;
            if (!record.workerThreadId)
              return record.state !== "failed" && record.state !== "cancelled";
            const peer = peerById.get(record.workerThreadId);
            return (
              !peer || peer.settledAt === null || !isTerminalWorkerSettleOutcome(peer.settleOutcome)
            );
          })
        )
          return false;
      }
      if (input.suppressRows === true || peers.length + unstartedWork.length <= 1) return true;
      if (
        peers.every(
          (row) => row.settledAt !== null && isTerminalWorkerSettleOutcome(row.settleOutcome),
        )
      ) {
        const rollupKey = createHash("sha256")
          .update(JSON.stringify([worker.projectId, worker.batchId]))
          .digest("hex");
        // Once workers are terminal their original events cannot re-drive the check, so persist the attempt before reading peer state.
        const retryId = input.replayDelivery
          ? null
          : `${workerBatchRollupRetryPrefix(worker.projectId)}${rollupKey}`;
        const hasPublished = deps.repository
          .hasPublishedWorkerBatchRollup({
            coordinatorThreadId: input.coordinatorThreadId,
            batchId: worker.batchId,
          })
          .pipe(Effect.mapError(toServiceError("Failed to look up the worker batch summary.")));
        const published = yield* hasPublished.pipe(
          Effect.catch((error) => (retryId === null ? Effect.fail(error) : Effect.succeed(null))),
        );
        let hadPendingRetry = false;
        if (retryId !== null) {
          const retry = yield* deps.repository
            .getReceipt({ projectId: worker.projectId, requestId: retryId })
            .pipe(Effect.mapError(toServiceError("Failed to load worker batch retry.")));
          hadPendingRetry = Option.isSome(retry);
          if (published !== true && !hadPendingRetry) {
            yield* deps.storeReceipt(
              retryId,
              worker.projectId,
              WORKER_BATCH_ROLLUP_RETRY_OPERATION,
              {
                threadId: worker.threadId,
                batchId: worker.batchId,
              },
            );
          }
        }
        const clearRetry =
          retryId === null
            ? Effect.void
            : deps.repository
                .deleteWorkerBatchRollupRetry({ projectId: worker.projectId, requestId: retryId })
                .pipe(Effect.mapError(toServiceError("Failed to clear worker batch retry.")));
        if (published === true || (published === null && (yield* hasPublished))) {
          if (published === null || hadPendingRetry) yield* clearRetry;
          return true;
        }
        const peerShells = yield* deps.snapshotQuery
          .getThreadShellsByIds(peers.map((row) => row.threadId))
          .pipe(Effect.mapError(toServiceError("Failed to check worker batch activity.")));
        const activePeers = peerShells.filter(isThreadActivelyWorking);
        if (activePeers.length > 0) {
          const peersById = new Map(peers.map((row) => [row.threadId, row]));
          for (const shell of activePeers) {
            const settled = peersById.get(shell.id);
            // A stale running shell is safe only for the failed settlement that recorded that same session as disconnected.
            if (
              settled?.settleOutcome !== "failed" ||
              settled.settledAt === null ||
              shell.session?.status !== "running" ||
              !(yield* deps.repository
                .hasInboxEventAt({
                  projectId: settled.projectId,
                  sourceThreadId: settled.threadId,
                  sourceEventId: disconnectedWorkerEventId(shell.id, shell.session.updatedAt),
                  createdAt: settled.settledAt,
                })
                .pipe(Effect.mapError(toServiceError("Failed to verify worker disconnection."))))
            ) {
              return false;
            }
          }
          const activePeerIds = new Set(activePeers.map((shell) => shell.id));
          const liveSessions = yield* deps.providerService
            .listSessions()
            .pipe(Effect.mapError(toServiceError("Failed to check live worker sessions.")));
          if (
            liveSessions.some(
              (session) => activePeerIds.has(session.threadId) && isLiveWorkerSession(session),
            )
          )
            return false;
        }
        const orderedAt =
          input.replayDelivery && input.retryWakeOrder !== true
            ? input.createdAt
            : yield* orderWorkerBatchInboxEvent(worker.projectId, input.createdAt);
        const rollupInserted = yield* deps.repository
          .insertInboxEvent({
            id: branded.inbox(),
            projectId: worker.projectId,
            sourceThreadId: worker.threadId,
            sourceEventId: `worker-batch:${rollupKey}`,
            eventType: "workers.settled",
            taskId: input.taskId ?? null,
            eligibleWake: input.batchWakeCovered !== true,
            createdAt: orderedAt,
          })
          .pipe(Effect.mapError(toServiceError("Failed to record worker batch roll-up.")));
        if (rollupInserted.inserted || input.replayDelivery || hadPendingRetry) {
          const prByThread = new Map(
            peerShells.map((peer) => [peer.id, peer.lastKnownPr?.url ?? null]),
          );
          const threads = peers.map((row) => ({
            threadId: row.threadId,
            title: row.title,
            outcome: row.settleOutcome ?? "failed",
            result: row.resultSummary,
            pr:
              row.threadId === worker.threadId && input.prUrl !== undefined
                ? prUrl
                : (prByThread.get(row.threadId) ?? null),
          }));
          const allFinished = threads.every(
            (thread) => thread.outcome === "completed" || thread.outcome === "stopped",
          );
          yield* postWorkerMonitorRow({
            coordinatorThreadId: input.coordinatorThreadId,
            sourceKey: `rollup:${rollupKey}`,
            strict: true,
            tone: allFinished ? "info" : "approval",
            kind: "qooqi.workers.settled",
            summary: [
              formatWorkerBatchRollup({ threads }),
              ...unstartedWork.map((item) => `${item.title}: ${item.state} before starting.`),
            ].join("\n"),
            payload: { source: "worker_monitor", batchId: worker.batchId, threads },
            createdAt: input.createdAt,
          });
        }
        yield* clearRetry;
        return true;
      }
      return false;
    }).pipe((publishRollup) =>
      input.replayDelivery
        ? publishRollup
        : deps.withProjectLock(input.worker.projectId, publishRollup),
    );

  const recordWorkerMonitorEvent = (input: {
    readonly worker: ProjectManagedWorker;
    readonly eventType: string;
    readonly sourceEventId: string;
    readonly createdAt: string;
    readonly rollupCreatedAt?: string;
    readonly batchWakeCovered?: boolean | undefined;
    readonly coordinatorThreadId: ThreadId;
    readonly taskId: ProjectTaskId | null;
    readonly suppressRows?: boolean;
    readonly expectedTurnCommandId?: string | null;
    readonly settledWorker?: ProjectManagedWorker;
    readonly replayDelivery?: boolean | undefined;
    readonly lastKnownPr?: { readonly url: string } | null;
  }) =>
    Effect.gen(function* () {
      const notice = workerMonitorNoticeForEvent(input.eventType);
      const worker = input.worker;
      if (notice === null) {
        if (
          input.eventType === "thread.session-set" &&
          isTerminalWorkerSettleOutcome(worker.settleOutcome)
        ) {
          yield* postWorkerBatchRollup({ ...input, worker });
        }
        return;
      }
      // A settled worker re-ingested in the same episode (replayed stop, health pass) must not post a second row or go stuck.
      if (
        input.replayDelivery !== true &&
        isTerminalWorkerSettleOutcome(worker.settleOutcome) &&
        (notice.kind === "stuck" || notice.outcome === worker.settleOutcome)
      ) {
        return;
      }
      const resultPhrase = (() => {
        const line = worker.resultSummary?.split("\n")[0]?.trim();
        if (line) return line.length > 140 ? `${line.slice(0, 137)}...` : line;
        if (notice.outcome === "completed") return `${notice.phrase} — no result filed`;
        return notice.phrase;
      })();
      const prUrl = input.lastKnownPr?.url ?? null;
      const threadPayload = {
        threadId: worker.threadId,
        title: worker.title,
        outcome: notice.outcome,
        projectId: worker.projectId,
        ...(worker.resultSummary ? { result: worker.resultSummary } : {}),
        ...(prUrl !== null ? { pr: prUrl } : {}),
      };
      const rowPhrase =
        prUrl !== null && notice.outcome === "completed"
          ? `${resultPhrase} — ${prUrl}`
          : resultPhrase;
      if (notice.kind === "stuck") {
        if (input.suppressRows === true) return;
        const needsYou = input.eventType === "worker.needs-you";
        yield* postWorkerMonitorRow({
          coordinatorThreadId: input.coordinatorThreadId,
          sourceKey: `stuck:${input.sourceEventId}`,
          tone: notice.tone,
          kind: needsYou ? "qooqi.worker.needs-you" : "qooqi.worker.stuck",
          summary: formatWorkerMonitorRow({
            title: worker.title,
            marker: notice.marker,
            phrase: resultPhrase,
          }),
          payload: {
            source: "worker_monitor",
            eventType: input.eventType,
            marker: notice.marker,
            phrase: resultPhrase,
            thread: threadPayload,
            ...(needsYou ? { actions: ["retry", "stop", "open"] } : {}),
          },
          createdAt: input.createdAt,
        });
        return;
      }
      const persistedWorker =
        input.settledWorker ??
        (yield* persistWorkerSettlement({
          worker,
          outcome: notice.outcome,
          taskId: input.taskId,
          createdAt: input.createdAt,
          ...(input.expectedTurnCommandId !== undefined
            ? { expectedTurnCommandId: input.expectedTurnCommandId }
            : {}),
        }));
      if (!persistedWorker) return;
      if (input.suppressRows !== true) {
        yield* postWorkerMonitorRow({
          coordinatorThreadId: input.coordinatorThreadId,
          sourceKey: `settle:${input.sourceEventId}`,
          tone: notice.tone,
          strict: input.replayDelivery,
          kind: "qooqi.worker.settled",
          summary: formatWorkerMonitorRow({
            title: worker.title,
            marker: notice.marker,
            phrase: rowPhrase,
          }),
          payload: {
            source: "worker_monitor",
            eventType: input.eventType,
            marker: notice.marker,
            phrase: rowPhrase,
            thread: threadPayload,
          },
          createdAt: input.createdAt,
        });
      }
      yield* postWorkerBatchRollup({
        worker: persistedWorker,
        coordinatorThreadId: input.coordinatorThreadId,
        createdAt: input.rollupCreatedAt ?? input.createdAt,
        batchWakeCovered: input.batchWakeCovered,
        suppressRows: input.suppressRows,
        taskId: input.taskId,
        prUrl,
        replayDelivery: input.replayDelivery,
      });
    });

  const retryWorkerBatchRollups = (config: ProjectAgentConfig) =>
    Effect.gen(function* () {
      const retries = yield* deps.repository.listWorkerBatchRollupRetries(config.projectId);
      const createdAt = isoNow();
      for (const { requestId, threadId, batchId } of retries) {
        yield* Effect.gen(function* () {
          const clearRetry = deps.repository.deleteWorkerBatchRollupRetry({
            projectId: config.projectId,
            requestId,
          });
          const published = yield* deps.repository.hasPublishedWorkerBatchRollup({
            coordinatorThreadId: config.coordinatorThreadId,
            batchId,
          });
          if (published) {
            yield* clearRetry;
            return;
          }
          const original = Option.getOrNull(
            yield* deps.repository.findManagedWorkerByThread(threadId),
          );
          const worker =
            original?.projectId === config.projectId && original.batchId === batchId
              ? original
              : (yield* deps.repository.listManagedWorkersByBatch({
                  projectId: config.projectId,
                  batchId,
                }))[0];
          if (worker) {
            const complete = yield* postWorkerBatchRollup({
              worker,
              coordinatorThreadId: config.coordinatorThreadId,
              createdAt,
              taskId: worker.taskId,
              replayDelivery: true,
              retryWakeOrder: true,
            });
            if (!complete) return;
          }
          yield* clearRetry;
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to retry worker batch roll-up", {
              projectId: config.projectId,
              batchId,
              error: String(error),
            }),
          ),
        );
      }
    });

  const inspectManagedWorkerHealth = (input: {
    readonly worker: ProjectManagedWorker;
    readonly shell: Option.Option<OrchestrationThreadShell>;
    readonly liveWorkerThreadIds: ReadonlySet<string> | null;
  }) =>
    Effect.gen(function* () {
      const worker = input.worker;
      const nowMs = yield* Clock.currentTimeMillis;
      const nowIso = new Date(nowMs).toISOString();
      const serviceError = toServiceError("Failed to update managed worker health state.");
      let rowStamp = worker.updatedAt;
      // Health writes CAS on rowStamp; on a miss re-read once and merge only ladder-owned fields so concurrent writes survive.
      const persistWorkerUpdate = (next: ProjectManagedWorker) =>
        Effect.gen(function* () {
          const claimed = yield* deps.repository
            .saveManagedWorkerMonitor({ worker: next, expectedUpdatedAt: rowStamp })
            .pipe(Effect.mapError(serviceError));
          if (claimed.applied) {
            rowStamp = next.updatedAt;
            return true;
          }
          const fresh = yield* deps.repository
            .findManagedWorkerByThread(worker.threadId)
            .pipe(Effect.mapError(serviceError));
          if (Option.isNone(fresh)) return false;
          const merged: ProjectManagedWorker = {
            ...fresh.value,
            stuckKind: next.stuckKind,
            stuckSince: next.stuckSince,
            waitingSince: next.waitingSince,
            recoveryEpisode: next.recoveryEpisode,
            recoveryStep: next.recoveryStep,
            nudgeAt: next.nudgeAt,
            recoveriesUsed: next.recoveriesUsed,
            needsYou: next.needsYou,
            needsYouAt: next.needsYouAt,
            updatedAt: next.updatedAt,
          };
          const retried = yield* deps.repository
            .saveManagedWorkerMonitor({
              worker: merged,
              expectedUpdatedAt: fresh.value.updatedAt,
            })
            .pipe(Effect.mapError(serviceError));
          if (retried.applied) {
            rowStamp = merged.updatedAt;
            return true;
          }
          return false;
        });
      let updated = worker;
      // Claim the step before dispatching so the async recordWorkerTurnRequest rewrite cannot drop it; a failed dispatch rolls back.
      const claimLadderStep = (
        patch: Partial<ProjectManagedWorker>,
        dispatch: Effect.Effect<boolean, ProjectAgentServiceError>,
      ) =>
        Effect.gen(function* () {
          const claimed: ProjectManagedWorker = { ...updated, ...patch, updatedAt: nowIso };
          const previous = updated;
          if (!(yield* persistWorkerUpdate(claimed))) return false;
          const dispatched = yield* dispatch;
          if (!dispatched) {
            yield* persistWorkerUpdate(previous);
            return false;
          }
          updated = claimed;
          return true;
        });
      const ingestHealthEvent = (
        sourceEventId: string,
        eventType: string,
        terminalTurn?: { turnId: TurnId; occurredAt: string; outcome: "failed" | "interrupted" },
      ) =>
        ingestSettledThreadEventHandler({
          threadId: worker.threadId,
          sourceEventId,
          eventType,
          createdAt: nowIso,
          ...(terminalTurn
            ? {
                turnId: terminalTurn.turnId,
                ...(terminalTurn.outcome === "failed"
                  ? { providerTurnFailedAt: terminalTurn.occurredAt }
                  : { providerTurnInterruptedAt: terminalTurn.occurredAt }),
                expectedWorkerCommandId: worker.activeTurnCommandId,
              }
            : {}),
        }).pipe(
          Effect.catch((error) =>
            deps.appendActivity({
              projectId: worker.projectId,
              kind: "error",
              actorKind: "system",
              actorThreadId: worker.threadId,
              goalId: null,
              taskId: null,
              source: null,
              summary: `Worker monitor ingest ${eventType} on ${worker.threadId}: ${String(error)}`,
              createdAt: nowIso,
            }),
          ),
        );

      // Recovery command ids carry WORKER_RECOVERY_COMMAND_PREFIX so the settle reactor ignores interrupt side effects; a crash replays them.
      const dispatchRecovery = (command: OrchestrationCommand) =>
        deps.orchestrationEngine.dispatch(command).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            deps
              .appendActivity({
                projectId: worker.projectId,
                kind: "error",
                actorKind: "system",
                actorThreadId: worker.threadId,
                goalId: null,
                taskId: null,
                source: null,
                summary: `Worker recovery dispatch ${command.type} on ${worker.threadId}: ${String(error)}`,
                createdAt: nowIso,
              })
              .pipe(Effect.as(false)),
          ),
        );

      if (isTerminalWorkerSettleOutcome(worker.settleOutcome)) return;
      if (Option.isNone(input.shell)) {
        if (worker.stuckKind === "missing") return;
        const stuckSince = nowIso;
        if (
          yield* persistWorkerUpdate({
            ...worker,
            stuckKind: "missing",
            stuckSince,
            updatedAt: nowIso,
          })
        ) {
          yield* ingestHealthEvent(
            `worker-health:${worker.threadId}:missing:${stuckSince}`,
            "worker.missing",
          );
        }
        return;
      }
      const shell = input.shell.value;
      const sessionStatus = shell.session?.status ?? null;
      const completedTurn = yield* completedNonGitTurn(shell);
      if (completedTurn) {
        yield* ingestSettledThreadEventHandler({
          threadId: worker.threadId,
          sourceEventId: nonGitWorkerCompletionSourceId(worker.threadId, completedTurn.turnId),
          eventType: "worker.completed",
          turnId: completedTurn.turnId,
          createdAt: nowIso,
        });
        return;
      }
      if (isFailedWorkerSessionStatus(sessionStatus)) {
        const updatedAt = shell.session?.updatedAt ?? shell.updatedAt;
        const turnId = shell.latestTurn?.turnId;
        if ((sessionStatus === "error" || sessionStatus === "stopped") && turnId) {
          // A provider may exit after failure while Git capture or Hub delivery is pending; the exact runtime terminal wins.
          const highWater = yield* deps.providerRuntimeEvents.getHighWaterSequence;
          const terminal = (yield* deps.providerRuntimeEvents.readThreadEvents({
            threadId: worker.threadId,
            turnId,
            throughSequenceInclusive: highWater,
            eventTypes: ["turn.completed", "turn.aborted"],
            limit: 1,
          }))[0]?.event;
          if (
            terminal?.type === "turn.completed" &&
            terminal.payload.state === "failed" &&
            (sessionStatus === "stopped" || terminal.createdAt === updatedAt)
          ) {
            yield* ingestHealthEvent(
              `worker-health:${worker.threadId}:error:${terminal.createdAt}`,
              "worker.error",
              { turnId, occurredAt: terminal.createdAt, outcome: "failed" },
            );
            return;
          }
          if (
            sessionStatus === "stopped" &&
            terminal !== undefined &&
            (terminal.type === "turn.aborted" ||
              (terminal.type === "turn.completed" &&
                (terminal.payload.state === "cancelled" ||
                  terminal.payload.state === "interrupted")))
          ) {
            yield* ingestHealthEvent(
              `worker-health:${worker.threadId}:interrupted:${terminal.createdAt}`,
              "worker.interrupted",
              { turnId, occurredAt: terminal.createdAt, outcome: "interrupted" },
            );
            return;
          }
        }
        yield* ingestHealthEvent(
          `worker-health:${worker.threadId}:${sessionStatus}:${updatedAt}`,
          `worker.${sessionStatus}`,
        );
        return;
      }

      const lastActivity =
        shell.session?.lastActivityAt ?? shell.session?.updatedAt ?? shell.updatedAt;

      // Running with no live provider session means the process died; the grace covers adapter-listing lag on a fresh spawn.
      if (
        sessionStatus === "running" &&
        input.liveWorkerThreadIds !== null &&
        !input.liveWorkerThreadIds.has(worker.threadId) &&
        nowMs - Date.parse(shell.session?.updatedAt ?? lastActivity) > WORKER_DISCONNECT_GRACE_MS
      ) {
        yield* ingestHealthEvent(
          disconnectedWorkerEventId(worker.threadId, shell.session?.updatedAt ?? lastActivity),
          "worker.disconnected",
        );
        return;
      }

      if (worker.stuckKind === "missing") {
        updated = { ...updated, stuckKind: null, stuckSince: null };
      }
      const terminal =
        worker.settleOutcome === "completed" ||
        worker.settleOutcome === "stopped" ||
        worker.settleOutcome === "failed" ||
        worker.settleOutcome === "interrupted" ||
        worker.settleOutcome === "missing";

      const latchNeedsYou = (dedupeKey: string) =>
        Effect.gen(function* () {
          if (updated.needsYou) return;
          const claimed: ProjectManagedWorker = {
            ...updated,
            needsYou: true,
            needsYouAt: nowIso,
            updatedAt: nowIso,
          };
          if (yield* persistWorkerUpdate(claimed)) {
            updated = claimed;
            yield* ingestHealthEvent(
              `worker-health:${worker.threadId}:needs-you:${dedupeKey}`,
              "worker.needs-you",
            );
          }
        });
      const redispatchCommand = (step: string) => {
        const prompt = worker.taskPrompt;
        if (prompt === null || prompt.trim().length === 0) return null;
        const commandId = `${WORKER_RECOVERY_COMMAND_PREFIX}${worker.threadId}:${lastActivity}:${step}`;
        return {
          type: "thread.turn.start" as const,
          commandId: CommandId.makeUnsafe(commandId),
          threadId: worker.threadId,
          message: {
            messageId: MessageId.makeUnsafe(`${commandId}:message`),
            role: "user" as const,
            text: prompt,
            attachments: [] as Array<never>,
          },
          dispatchMode: "queue" as const,
          dispatchOrigin: "automation" as const,
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          createdAt: nowIso,
        };
      };
      const nudgeCommand = (step: string) => {
        const commandId = `${WORKER_RECOVERY_COMMAND_PREFIX}${worker.threadId}:${lastActivity}:${step}`;
        return {
          type: "thread.turn.start" as const,
          commandId: CommandId.makeUnsafe(commandId),
          threadId: worker.threadId,
          message: {
            messageId: MessageId.makeUnsafe(`${commandId}:message`),
            role: "user" as const,
            text: WORKER_RECOVERY_NUDGE_TEXT,
            attachments: [] as Array<never>,
          },
          dispatchMode: "steer" as const,
          dispatchOrigin: "automation" as const,
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          createdAt: nowIso,
        };
      };

      const turnStarted =
        shell.session?.activeTurnId != null || shell.latestTurn?.startedAt != null;
      if (!turnStarted && nowMs - Date.parse(worker.createdAt) > WORKER_NEVER_STARTED_MS) {
        // An accepted user Retry may still be starting on an old worker.
        if (updated.activeTurnOrigin === "user") return;
        if (updated.stuckKind !== "never-started") {
          const claimed: ProjectManagedWorker = {
            ...updated,
            stuckKind: "never-started",
            stuckSince: worker.createdAt,
            updatedAt: nowIso,
          };
          if (yield* persistWorkerUpdate(claimed)) {
            updated = claimed;
            yield* ingestHealthEvent(
              `worker-health:${worker.threadId}:never-started:${worker.createdAt}`,
              "worker.never-started",
            );
          }
        }
        if (updated.recoveriesUsed >= WORKER_RECOVERY_MAX_ATTEMPTS) {
          yield* latchNeedsYou(`never-started:${worker.createdAt}`);
        } else if (
          updated.nudgeAt === null ||
          nowMs - Date.parse(updated.nudgeAt) > WORKER_RECOVERY_REDELIVER_DELAY_MS
        ) {
          const command = redispatchCommand("never-started-redispatch");
          if (command === null) {
            yield* latchNeedsYou(`never-started:${worker.createdAt}`);
          } else {
            const claimed = yield* claimLadderStep(
              {
                recoveriesUsed: updated.recoveriesUsed + 1,
                nudgeAt: nowIso,
              },
              dispatchRecovery(command),
            );
            if (claimed) {
              yield* ingestHealthEvent(
                `worker-health:${worker.threadId}:never-started-redispatched:${worker.createdAt}`,
                "worker.recovery-redispatched",
              );
            }
          }
        }
      } else if (!terminal && !updated.needsYou) {
        if (updated.stuckKind === "never-started") {
          updated = { ...updated, stuckKind: null, stuckSince: null };
        }
        const waiting = shell.hasPendingApprovals || shell.hasPendingUserInput;
        if (waiting) {
          const waitingSince = updated.waitingSince ?? nowIso;
          updated = { ...updated, waitingSince };
          if (
            nowMs - Date.parse(waitingSince) > WORKER_STUCK_WAITING_MS &&
            updated.stuckKind !== "waiting"
          ) {
            const claimed: ProjectManagedWorker = {
              ...updated,
              stuckKind: "waiting",
              stuckSince: waitingSince,
              updatedAt: nowIso,
            };
            if (yield* persistWorkerUpdate(claimed)) {
              updated = claimed;
              yield* ingestHealthEvent(
                `worker-health:${worker.threadId}:waiting:${waitingSince}`,
                "worker.waiting-overdue",
              );
            }
          }
        } else {
          if (updated.waitingSince !== null) updated = { ...updated, waitingSince: null };
          if (updated.stuckKind === "waiting") {
            updated = { ...updated, stuckKind: null, stuckSince: null };
          }
          const toolRows = yield* deps.projectionThreadSessionRepository
            .getToolInFlight({ threadId: worker.threadId })
            .pipe(Effect.catch(() => Effect.succeed([])));
          const toolInFlight = toolRows.length > 0;
          const oldestTool = toolRows[0];
          const quietForMs = nowMs - Date.parse(lastActivity);
          const userTurn = updated.activeTurnOrigin === "user";
          // Only real progress clears the ladder; the nudge's echo is activity without progress and just re-anchors the quiet window.
          const lastProgress = shell.session?.lastProgressAt ?? null;
          const progressAnchor = updated.nudgeAt ?? updated.stuckSince;
          const madeProgress =
            lastProgress !== null && progressAnchor !== null && lastProgress > progressAnchor;
          if (toolInFlight && oldestTool !== undefined) {
            if (updated.stuckKind === "silent") {
              const claimed: ProjectManagedWorker = {
                ...updated,
                stuckKind: null,
                stuckSince: null,
                recoveryEpisode: null,
                recoveryStep: 0,
                nudgeAt: null,
                updatedAt: nowIso,
              };
              if (yield* persistWorkerUpdate(claimed)) updated = claimed;
            }
            if (!userTurn && nowMs - Date.parse(oldestTool.startedAt) > WORKER_TOOL_OVERTIME_MS) {
              if (updated.stuckKind !== "tool-overtime") {
                const claimed: ProjectManagedWorker = {
                  ...updated,
                  stuckKind: "tool-overtime",
                  stuckSince: oldestTool.startedAt,
                  updatedAt: nowIso,
                };
                if (yield* persistWorkerUpdate(claimed)) updated = claimed;
              }
              yield* ingestHealthEvent(
                `worker-health:${worker.threadId}:tool-overtime:${oldestTool.startedAt}`,
                "worker.tool-overtime",
              );
              if (updated.nudgeAt !== oldestTool.startedAt) {
                yield* claimLadderStep(
                  { nudgeAt: oldestTool.startedAt },
                  dispatchRecovery(nudgeCommand("tool-overtime-nudge")),
                );
              }
            }
          } else if (!userTurn) {
            if (sessionStatus === "running" && quietForMs > WORKER_STUCK_RUNNING_QUIET_MS) {
              if (updated.stuckKind === "silent" && !madeProgress) {
                if (
                  updated.stuckSince !== lastActivity ||
                  updated.recoveryEpisode !== lastActivity
                ) {
                  const claimed: ProjectManagedWorker = {
                    ...updated,
                    stuckSince: lastActivity,
                    recoveryEpisode: lastActivity,
                    updatedAt: nowIso,
                  };
                  if (yield* persistWorkerUpdate(claimed)) updated = claimed;
                }
              } else {
                if (updated.stuckKind === "silent") {
                  const claimed: ProjectManagedWorker = {
                    ...updated,
                    stuckKind: null,
                    stuckSince: null,
                    recoveryEpisode: null,
                    recoveryStep: 0,
                    nudgeAt: null,
                    updatedAt: nowIso,
                  };
                  if (yield* persistWorkerUpdate(claimed)) updated = claimed;
                }
                if (updated.stuckKind !== "silent") {
                  const claimed: ProjectManagedWorker = {
                    ...updated,
                    stuckKind: "silent",
                    stuckSince: lastActivity,
                    recoveryEpisode: lastActivity,
                    recoveryStep: 0,
                    nudgeAt: null,
                    updatedAt: nowIso,
                  };
                  if (yield* persistWorkerUpdate(claimed)) {
                    updated = claimed;
                    yield* ingestHealthEvent(
                      `worker-health:${worker.threadId}:silent:${lastActivity}`,
                      "worker.silent",
                    );
                  }
                }
              }
              if (updated.recoveryEpisode === lastActivity) {
                if (updated.recoveryStep === 0) {
                  if (updated.recoveriesUsed >= WORKER_RECOVERY_MAX_ATTEMPTS) {
                    yield* latchNeedsYou(`silent:${lastActivity}`);
                  } else {
                    // The nudge counts against the cap so a provider that merely echoes it cannot loop forever.
                    const claimed = yield* claimLadderStep(
                      {
                        recoveryStep: 1,
                        nudgeAt: nowIso,
                        recoveriesUsed: updated.recoveriesUsed + 1,
                      },
                      dispatchRecovery(nudgeCommand("nudge")),
                    );
                    if (claimed) {
                      yield* ingestHealthEvent(
                        `worker-health:${worker.threadId}:nudged:${lastActivity}`,
                        "worker.nudged",
                      );
                    }
                  }
                } else if (
                  updated.recoveryStep === 1 &&
                  updated.nudgeAt !== null &&
                  nowMs - Date.parse(updated.nudgeAt) > WORKER_RECOVERY_REDELIVER_DELAY_MS
                ) {
                  if (updated.recoveriesUsed >= WORKER_RECOVERY_MAX_ATTEMPTS) {
                    yield* latchNeedsYou(`silent:${lastActivity}`);
                  } else {
                    const command = redispatchCommand("redispatch");
                    if (command === null) {
                      yield* latchNeedsYou(`silent:${lastActivity}`);
                    } else {
                      const turnActive =
                        shell.session?.activeTurnId != null ||
                        shell.latestTurn?.state === "running";
                      const interruptCommandId = `${WORKER_RECOVERY_COMMAND_PREFIX}${worker.threadId}:${lastActivity}:interrupt`;
                      const dispatchStep = Effect.gen(function* () {
                        const interrupted = turnActive
                          ? yield* dispatchRecovery({
                              type: "thread.turn.interrupt",
                              commandId: CommandId.makeUnsafe(interruptCommandId),
                              threadId: worker.threadId,
                              createdAt: nowIso,
                            })
                          : true;
                        if (!interrupted) return false;
                        return yield* dispatchRecovery(command);
                      });
                      const claimed = yield* claimLadderStep(
                        {
                          recoveryStep: 2,
                          nudgeAt: nowIso,
                          recoveriesUsed: updated.recoveriesUsed + 1,
                        },
                        dispatchStep,
                      );
                      if (claimed) {
                        yield* ingestHealthEvent(
                          `worker-health:${worker.threadId}:redispatched:${lastActivity}`,
                          "worker.recovery-redispatched",
                        );
                      }
                    }
                  }
                } else if (
                  updated.recoveryStep === 2 &&
                  updated.nudgeAt !== null &&
                  nowMs - Date.parse(updated.nudgeAt) > WORKER_STUCK_RUNNING_QUIET_MS
                ) {
                  const claimed: ProjectManagedWorker = {
                    ...updated,
                    recoveryStep: 0,
                    updatedAt: nowIso,
                  };
                  if (yield* persistWorkerUpdate(claimed)) updated = claimed;
                  if (updated.recoveriesUsed >= WORKER_RECOVERY_MAX_ATTEMPTS) {
                    yield* latchNeedsYou(`silent:${lastActivity}`);
                  }
                }
              }
            } else if (
              (updated.stuckKind === "silent" || updated.stuckKind === "tool-overtime") &&
              madeProgress
            ) {
              const claimed: ProjectManagedWorker = {
                ...updated,
                stuckKind: null,
                stuckSince: null,
                recoveryEpisode: null,
                recoveryStep: 0,
                nudgeAt: null,
                updatedAt: nowIso,
              };
              if (yield* persistWorkerUpdate(claimed)) updated = claimed;
            }
          }
        }
      }
      if (updated !== worker) {
        yield* persistWorkerUpdate({ ...updated, updatedAt: nowIso });
      }
    });

  const notifyWorkItemChanged: NonNullable<ProjectAgentServiceShape["notifyWorkItemChanged"]> = (
    input,
  ) =>
    Effect.gen(function* () {
      if (Option.isNone(deps.hubWorkRepository)) return;
      const record = yield* deps.hubWorkRepository.value
        .get(input.workItemId)
        .pipe(Effect.mapError(toServiceError("Failed to load hub work update.")));
      if (record && record.projectId === input.projectId) {
        yield* deps.publish({
          type: "work-item-upserted",
          projectId: input.projectId,
          workItem: hubWorkItem(record),
        });
        const scopeItems = yield* deps.hubWorkRepository.value
          .list(record.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to load hub batch update.")));
        const workerId =
          record.workerThreadId ??
          scopeItems.find(
            (item) => item.scopeKey === record.scopeKey && item.workerThreadId !== null,
          )?.workerThreadId;
        if (workerId) {
          const worker = yield* deps.repository
            .findManagedWorkerByThread(workerId)
            .pipe(Effect.mapError(toServiceError("Failed to load hub batch worker.")));
          const config = yield* deps.repository
            .getConfig(record.projectId)
            .pipe(Effect.mapError(toServiceError("Failed to load hub batch coordinator.")));
          if (
            Option.isSome(worker) &&
            Option.isSome(config) &&
            worker.value.batchId.startsWith("hub-work-batch:")
          )
            yield* postWorkerBatchRollup({
              worker: worker.value,
              coordinatorThreadId: config.value.coordinatorThreadId,
              suppressRows:
                !config.value.enabled ||
                config.value.pausedAt !== null ||
                config.value.archivedAt !== null,
              createdAt: record.updatedAt,
            });
        }
      }
    });

  const inspectWorkerHealth: ProjectAgentServiceShape["inspectWorkerHealth"] = () =>
    Effect.gen(function* () {
      yield* recoverPendingLiveWorkerRetriesHandler().pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to read live Hub Retry recovery journal", {
            error: String(error),
          }),
        ),
      );
      const configs = yield* deps.repository
        .listConfigs()
        .pipe(Effect.mapError(toServiceError("Failed to list project coordinators.")));
      const liveSessions = yield* deps.providerService
        .listSessions()
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const liveWorkerThreadIds =
        liveSessions === null
          ? null
          : new Set<string>(
              liveSessions
                .filter(isLiveWorkerSession)
                .map((session: ProviderSession) => session.threadId),
            );
      for (const config of configs) {
        if (!config.enabled) continue;
        if (config.pausedAt === null && config.archivedAt === null) {
          yield* deps.withProjectLock(config.projectId, retryWorkerBatchRollups(config)).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to load worker batch retries", {
                projectId: config.projectId,
                error: String(error),
              }),
            ),
          );
        }
        yield* deps.repository.enqueueLateLibraryHandbacks(config.projectId, isoNow()).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to recover late Library handbacks", {
              projectId: config.projectId,
              error: String(error),
            }),
          ),
        );
        yield* processPendingWakesHandler(config.projectId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to recover Hub completion", {
              projectId: config.projectId,
              error: String(error),
            }),
          ),
        );
        if (config.pausedAt !== null || config.archivedAt !== null) continue;
        const workerThreadIds = yield* deps.assignedWorkerThreadIds(config.projectId);
        const workers = yield* deps.repository
          .listManagedWorkers(config.projectId)
          .pipe(Effect.mapError(toServiceError("Failed to load managed workers.")));
        const workerByThread = new Map(workers.map((worker) => [worker.threadId, worker]));
        for (const threadId of workerThreadIds) {
          if (threadId === config.coordinatorThreadId) {
            continue;
          }
          const shell = yield* deps.snapshotQuery
            .getThreadShellById(threadId)
            .pipe(Effect.catch(() => Effect.succeed(Option.none())));
          const worker = workerByThread.get(threadId);
          if (worker !== undefined) {
            if (deps.pendingLiveWorkerRetries.has(threadId)) continue;
            yield* inspectManagedWorkerHealth({ worker, shell, liveWorkerThreadIds }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to inspect Hub worker", {
                  projectId: config.projectId,
                  threadId: worker.threadId,
                  error: String(error),
                }),
              ),
            );
            continue;
          }
          if (Option.isNone(shell)) {
            yield* ingestSettledThreadEventHandler({
              threadId,
              sourceEventId: `worker-health:${threadId}:missing`,
              eventType: "worker.missing",
              createdAt: isoNow(),
            });
            continue;
          }
          const status = shell.value.session?.status ?? null;
          if (!isFailedWorkerSessionStatus(status)) continue;
          const updatedAt = shell.value.session?.updatedAt ?? shell.value.updatedAt;
          yield* ingestSettledThreadEventHandler({
            threadId,
            sourceEventId: `worker-health:${threadId}:${status}:${updatedAt}`,
            eventType: `worker.${status}`,
            createdAt: isoNow(),
          });
        }
      }
    });

  return {
    bindSettlementHandlers,
    completedNonGitTurn,
    persistWorkerSettlement,
    recordWorkerMonitorEvent,
    notifyWorkItemChanged,
    inspectWorkerHealth,
  };
}
