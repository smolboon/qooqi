import {
  CommandId,
  DEFAULT_PROJECT_AGENT_LIMITS,
  MessageId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
  type ProjectActivity,
  type ProjectActivityKind,
  type ProjectAgentConfig,
  type ProjectAgentResolveWorkerInput,
  type ProjectDocumentRevision,
  type ProjectId,
  type ProjectInboxEvent,
  type ProjectManagedWorker,
  type ProjectTaskId,
  type ProjectThreadIndexEntry,
  type ThreadId,
} from "@qooqi/contracts";
import { coordinatorCheckinTurnReport } from "@qooqi/shared/coordinatorCheckin";
import { Clock, Effect, Exit, Option, Stream } from "effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import type { AutomationServiceShape } from "../automation/Services/AutomationService.ts";
import { isManagedCheckpointRefForThread } from "../checkpointing/Utils.ts";
import type { ServerConfigShape } from "../config.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { OrchestrationEventStoreShape } from "../persistence/Services/OrchestrationEventStore.ts";
import {
  workerBatchRollupRetryPrefix,
  type ProjectAgentRepositoryShape,
} from "../persistence/Services/ProjectAgentRepository.ts";
import type { ProjectionThreadMessageRepositoryShape } from "../persistence/Services/ProjectionThreadMessages.ts";
import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";
import { wakeReceiptRequestId } from "./digest.ts";
import { ProjectAgentServiceError } from "./Errors.ts";
import { isGroupCoordinatorHostProject } from "./groupCoordinatorHost.ts";
import { hashDocumentContent } from "./materializer.ts";
import { isUserPrincipal } from "./principal.ts";
import {
  branded,
  COORDINATOR_BUSY_LIVE_MS,
  decodeWorkerSettlementDelivery,
  fail,
  isoNow,
  isWorkerAlertRetry,
  nonGitWorkerCompletionSourceId,
  toServiceError,
  WAKE_CLAIM_TTL_MS,
  wakeClaimRequestId,
  type WakeReceiptResult,
  WorkerSettlementDelivery,
} from "./projectAgentServiceHelpers.ts";
import type { ProjectAgentServiceShape } from "./Services/ProjectAgentService.ts";
import {
  classifyWorkerSettlement,
  formatWorkerSettlementReport,
  isWorkerAlertEvent,
  lastAssistantTextFromMessages,
  shouldMaterializeWorkerSettlementReport,
  WORKER_RECOVERY_COMMAND_PREFIX,
  WORKER_WAKE_EVENT_TYPES,
  workerInboxReportPath,
} from "./workerHealth.ts";

export interface ProjectAgentWorkerWakeAndSettlementDeps {
  readonly repository: ProjectAgentRepositoryShape;
  readonly sql: SqlClient.SqlClient;
  readonly snapshotQuery: ProjectionSnapshotQueryShape;
  readonly projectionTurns: ProjectionTurnRepositoryShape;
  readonly orchestrationEvents: OrchestrationEventStoreShape;
  readonly projectionMessages: ProjectionThreadMessageRepositoryShape;
  readonly orchestrationEngine: OrchestrationEngineShape;
  readonly automationService: AutomationServiceShape;
  readonly serverConfig: Pick<ServerConfigShape, "groupsWorkspaceRoot" | "studioWorkspaceRoot">;
  readonly pendingLiveWorkerRetries: Map<ThreadId, string>;
  readonly clearPendingLiveWorkerRetry: (threadId: ThreadId, commandId: string | null) => void;
  readonly withProjectLock: <A, E, R>(
    projectId: ProjectId,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly publishThreadIndexUpserts: (
    projectId: ProjectId,
    threads: ReadonlyArray<ProjectThreadIndexEntry>,
  ) => Effect.Effect<void>;
  readonly requireConfig: (
    projectId: ProjectId,
  ) => Effect.Effect<ProjectAgentConfig, ProjectAgentServiceError>;
  readonly appendActivity: (
    input: Omit<ProjectActivity, "id" | "sequence">,
  ) => Effect.Effect<ProjectActivity, ProjectAgentServiceError>;
  readonly upsertSystemDocument: (input: {
    readonly projectId: ProjectId;
    readonly logicalPath: string;
    readonly content: string;
    readonly sources?: ProjectDocumentRevision["sources"];
    readonly authorThreadId?: ThreadId | null;
    readonly ensureMirror?: boolean;
  }) => Effect.Effect<ProjectDocumentRevision | undefined, ProjectAgentServiceError>;
  readonly isMateHub: (projectId: ProjectId) => Effect.Effect<boolean>;
  readonly ensureProjectBotHeartbeat: (
    config: ProjectAgentConfig,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly storeReceipt: (
    requestId: string,
    projectId: ProjectId,
    operation: string,
    result: unknown,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly completedNonGitTurn: (
    shell: OrchestrationThreadShell,
  ) => Effect.Effect<OrchestrationThreadShell["latestTurn"], ProjectAgentServiceError>;
  readonly persistWorkerSettlement: (input: {
    readonly worker: ProjectManagedWorker;
    readonly outcome: ProjectManagedWorker["settleOutcome"];
    readonly taskId: ProjectTaskId | null;
    readonly createdAt: string;
    readonly updatedAt?: string;
    readonly expectedTurnCommandId?: string | null;
  }) => Effect.Effect<ProjectManagedWorker | null, ProjectAgentServiceError>;
  readonly recordWorkerMonitorEvent: (input: {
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
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly resolvePrincipalForThread: ProjectAgentServiceShape["resolvePrincipalForThread"];
  readonly createTask: ProjectAgentServiceShape["createTask"];
  readonly scheduleDigest: ProjectAgentServiceShape["scheduleDigest"];
}

export function createProjectAgentWorkerWakeAndSettlement(
  deps: ProjectAgentWorkerWakeAndSettlementDeps,
) {
  const clearWakeCursor = (
    projectId: ProjectId,
    cursor: {
      readonly processedThroughInboxId: string | null;
      readonly processedThroughCreatedAt: string | null;
    },
  ) =>
    deps.repository
      .saveCursor({
        projectId,
        processedThroughInboxId: cursor.processedThroughInboxId,
        processedThroughCreatedAt: cursor.processedThroughCreatedAt,
        frozenFromInboxId: null,
        frozenToInboxId: null,
        coordinatorBusy: false,
        coordinatorBusySince: null,
        updatedAt: isoNow(),
      })
      .pipe(Effect.mapError(toServiceError("Failed to release the coordinator busy marker.")));

  const finishWorkerSettlementDelivery = (event: ProjectInboxEvent, config: ProjectAgentConfig) =>
    Effect.gen(function* () {
      if (
        !(
          (event.eventType === "worker.completed" &&
            event.sourceEventId.startsWith("worker-non-git-completed:")) ||
          (event.eventType === "worker.interrupted" &&
            event.sourceEventId.startsWith(`worker-health:${event.sourceThreadId}:interrupted:`)) ||
          (event.eventType === "worker.error" &&
            event.sourceEventId.startsWith(`worker-health:${event.sourceThreadId}:error:`))
        )
      )
        return;
      const doneId = `${event.sourceEventId}:delivered`;
      if (
        Option.isSome(
          yield* deps.repository.getReceipt({ projectId: event.projectId, requestId: doneId }),
        )
      )
        return;
      const pending = yield* deps.repository.getReceipt({
        projectId: event.projectId,
        requestId: event.sourceEventId,
      });
      if (Option.isNone(pending)) return;
      const delivery = yield* Effect.try({
        try: () => decodeWorkerSettlementDelivery(pending.value.resultJson),
        catch: toServiceError("Failed to decode worker settlement receipt."),
      });
      const outcome = delivery.failed
        ? "failed"
        : delivery.interrupted
          ? "interrupted"
          : "completed";
      const sourceTurn = delivery.turnId === undefined ? {} : { turnId: delivery.turnId };
      const current = yield* deps.repository.findManagedWorkerByThread(event.sourceThreadId);
      if (Option.isNone(current)) {
        yield* deps.storeReceipt(doneId, event.projectId, "worker-completion-delivered", {
          deleted: true,
        });
        return;
      }
      const worker: ProjectManagedWorker = {
        ...current.value,
        ...delivery.worker,
        settleOutcome: outcome,
        settledAt: delivery.completedAt,
      };
      const reportPath = workerInboxReportPath(event.sourceThreadId);
      const head = yield* deps.repository.readDocumentRevision({
        projectId: event.projectId,
        logicalPath: reportPath,
      });
      // A delayed A replay may fill its own history, but cannot replace B's report.
      const newerReport =
        Option.isSome(head) &&
        head.value.contentHash !== hashDocumentContent(delivery.report) &&
        ((current.value.activeTurnCommandId !== delivery.worker.activeTurnCommandId &&
          head.value.createdAt >= pending.value.createdAt) ||
          (head.value.sources.some(
            (source) =>
              source.threadId === event.sourceThreadId &&
              source.turnId !== undefined &&
              source.turnId !== delivery.turnId,
          ) &&
            head.value.createdAt > delivery.completedAt));
      if (!newerReport)
        yield* deps.upsertSystemDocument({
          projectId: event.projectId,
          logicalPath: reportPath,
          content: delivery.report,
          authorThreadId: event.sourceThreadId,
          sources: [{ threadId: event.sourceThreadId, ...sourceTurn, path: reportPath }],
          ensureMirror: true,
        });
      yield* deps.recordWorkerMonitorEvent({
        worker,
        settledWorker: worker,
        replayDelivery: true,
        eventType: event.eventType,
        sourceEventId: event.sourceEventId,
        createdAt: delivery.completedAt,
        ...(delivery.interrupted || delivery.failed
          ? {
              rollupCreatedAt: new Date(Date.parse(event.createdAt) + 1).toISOString(),
              batchWakeCovered: event.eligibleWake,
            }
          : {}),
        coordinatorThreadId: config.coordinatorThreadId,
        taskId: delivery.worker.taskId,
        lastKnownPr: delivery.prUrl ? { url: delivery.prUrl } : null,
        suppressRows: config.pausedAt !== null || config.archivedAt !== null,
      });
      // Retrying external effects must not duplicate random ids or add another document revision, so seal existing activity/evidence atomically.
      yield* deps.sql
        .withTransaction(
          Effect.gen(function* () {
            if (
              Option.isSome(
                yield* deps.repository.getReceipt({
                  projectId: event.projectId,
                  requestId: doneId,
                }),
              )
            )
              return;
            yield* deps.appendActivity({
              projectId: event.projectId,
              kind: "document-written",
              actorKind: "system",
              actorThreadId: event.sourceThreadId,
              goalId: delivery.goalId,
              taskId: delivery.worker.taskId,
              source: { path: reportPath, threadId: event.sourceThreadId, ...sourceTurn },
              summary: `Worker ${delivery.worker.title} reported: ${outcome}.`,
              createdAt: delivery.completedAt,
            });
            if (delivery.worker.taskId !== null)
              yield* deps.repository.saveEvidence({
                id: branded.evidence(),
                projectId: event.projectId,
                taskId: delivery.worker.taskId,
                attemptId: null,
                kind: "message",
                classification: "reported",
                authorKind: "system",
                authorThreadId: event.sourceThreadId,
                sourceThreadId: event.sourceThreadId,
                sourceMessageId: null,
                sourceTurnId: delivery.turnId ?? null,
                summary: delivery.report.slice(0, 4_000).trim() || "Worker settlement report.",
                createdAt: delivery.completedAt,
              });
            yield* deps.storeReceipt(doneId, event.projectId, "worker-completion-delivered", {
              ...sourceTurn,
            });
          }),
        )
        .pipe(Effect.mapError(toServiceError("Failed to finish worker settlement delivery.")));
    }).pipe(Effect.mapError(toServiceError("Failed to deliver worker settlement.")));

  const readWakeReceipt = (projectId: ProjectId, requestId: string) =>
    deps.repository.getReceipt({ requestId, projectId }).pipe(
      Effect.mapError(toServiceError("Failed to load wake receipt.")),
      Effect.map((option) =>
        Option.isSome(option) ? (JSON.parse(option.value.resultJson) as WakeReceiptResult) : null,
      ),
    );

  // Receipts are insert-only, so the claim is written before runNow.
  // A young claim resolves its run; an expired one means the dispatch threw and the range is re-dispatched.
  const dispatchWakeContinuation = (input: {
    readonly projectId: ProjectId;
    readonly receiptId: string;
    readonly automationId: ProjectAgentConfig["automationId"] & string;
    readonly existingWake: WakeReceiptResult | null;
  }) =>
    Effect.gen(function* () {
      if (input.existingWake?.runId) {
        return { runId: input.existingWake.runId, dispatched: false as const };
      }
      const claimId = wakeClaimRequestId(input.receiptId);
      const claim = yield* deps.repository
        .getReceipt({ requestId: claimId, projectId: input.projectId })
        .pipe(Effect.mapError(toServiceError("Failed to load wake claim.")));
      if (Option.isSome(claim)) {
        const claimAge = Date.now() - Date.parse(claim.value.createdAt);
        if (claimAge < WAKE_CLAIM_TTL_MS) {
          const runs = yield* deps.automationService
            .listRunsForDefinition({ automationId: input.automationId, limit: 1 })
            .pipe(Effect.mapError(toServiceError("Failed to list coordinator runs.")));
          const runId = runs[0]?.id;
          if (runId === undefined) {
            return { runId: null, dispatched: false as const };
          }
          yield* deps.storeReceipt(input.receiptId, input.projectId, "wake", { runId });
          return { runId, dispatched: false as const };
        }
      }
      yield* deps.storeReceipt(claimId, input.projectId, "wake-claim", {
        claimedAt: isoNow(),
      });
      const run = yield* deps.automationService
        .runNow({ automationId: input.automationId })
        .pipe(Effect.mapError(toServiceError("Failed to dispatch coordinator continuation.")));
      const runId = run.run.id;
      yield* deps.storeReceipt(input.receiptId, input.projectId, "wake", { runId });
      return { runId, dispatched: true as const };
    });

  const recordWorkerTurnRequest: ProjectAgentServiceShape["recordWorkerTurnRequest"] = (input) =>
    Effect.gen(function* () {
      if (input.eventType === "thread.turn-queued") return;
      const existing = yield* deps.repository
        .findManagedWorkerByThread(input.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to load managed worker.")));
      if (Option.isNone(existing)) return;
      const worker = existing.value;
      if (
        input.expectedWorkerCommandId !== undefined &&
        input.expectedWorkerCommandId !== worker.activeTurnCommandId
      )
        return;
      const recovery = input.retryRecovery;
      if (
        recovery &&
        (worker.updatedAt !== recovery.worker.updatedAt ||
          worker.settledAt !== recovery.worker.settledAt ||
          worker.settleOutcome !== recovery.worker.settleOutcome)
      )
        return;
      const origin =
        input.dispatchOrigin === "user"
          ? ("user" as const)
          : input.commandId !== null && input.commandId.startsWith(WORKER_RECOVERY_COMMAND_PREFIX)
            ? ("ladder" as const)
            : ("coordinator" as const);
      const isAlertRetry = origin === "user" && isWorkerAlertRetry(input.messageId);
      if (isAlertRetry && input.commandId === worker.activeTurnCommandId) {
        deps.clearPendingLiveWorkerRetry(input.threadId, input.commandId);
        return;
      }
      const updated: ProjectManagedWorker = {
        ...worker,
        activeTurnOrigin: origin,
        activeTurnCommandId: input.commandId ?? worker.activeTurnCommandId,
        ...(origin !== "user" || isAlertRetry
          ? {
              settledAt: recovery?.preserveCompletion ? worker.settledAt : null,
              settleOutcome: recovery?.preserveCompletion ? worker.settleOutcome : null,
              waitingSince: null,
              needsYou: false,
              needsYouAt: null,
            }
          : {}),
        updatedAt: input.createdAt,
      };
      const saved = yield* deps.repository
        .saveManagedWorkerMonitor({
          worker: updated,
          expectedUpdatedAt: worker.updatedAt,
        })
        .pipe(Effect.catch(() => Effect.succeed({ applied: false as const })));
      if (!saved.applied) {
        if (recovery) return;
        if (isAlertRetry && input.expectedWorkerCommandId === undefined && input.commandId !== null)
          deps.pendingLiveWorkerRetries.set(input.threadId, input.commandId);
        const fresh = yield* deps.repository
          .findManagedWorkerByThread(input.threadId)
          .pipe(Effect.catch(() => Effect.succeed(Option.none())));
        if (
          Option.isSome(fresh) &&
          (input.expectedWorkerCommandId === undefined ||
            fresh.value.activeTurnCommandId === input.expectedWorkerCommandId)
        ) {
          const retried: ProjectManagedWorker = {
            ...updated,
            stuckKind: fresh.value.stuckKind,
            stuckSince: fresh.value.stuckSince,
            recoveryEpisode: fresh.value.recoveryEpisode,
            recoveryStep: fresh.value.recoveryStep,
            nudgeAt: fresh.value.nudgeAt,
            recoveriesUsed: fresh.value.recoveriesUsed,
            needsYou: fresh.value.needsYou,
            needsYouAt: fresh.value.needsYouAt,
            updatedAt: fresh.value.updatedAt,
          };
          const retrySaved = yield* deps.repository
            .saveManagedWorkerMonitor({
              worker: retried,
              expectedUpdatedAt: fresh.value.updatedAt,
            })
            .pipe(Effect.catch(() => Effect.succeed({ applied: false as const })));
          if (retrySaved.applied) deps.clearPendingLiveWorkerRetry(input.threadId, input.commandId);
        }
      } else {
        deps.clearPendingLiveWorkerRetry(input.threadId, input.commandId);
      }
    });

  const hasRecordedRetryCompletion = (
    worker: ProjectManagedWorker,
    start: Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }>,
    highWater: number,
  ) =>
    Effect.gen(function* () {
      if (worker.settleOutcome !== "completed" || worker.settledAt === null) return false;
      const nonGitTurnId = yield* deps.projectionTurns.findCompletedNonGitTurnId({
        threadId: worker.threadId,
        messageId: start.payload.messageId,
        completedAt: worker.settledAt,
      });
      if (Option.isSome(nonGitTurnId)) {
        const receipt = yield* deps.repository.getReceipt({
          projectId: worker.projectId,
          requestId: nonGitWorkerCompletionSourceId(worker.threadId, nonGitTurnId.value),
        });
        if (Option.isSome(receipt) && receipt.value.operation === "worker-completion-pending") {
          const completion = yield* Effect.try({
            try: () => decodeWorkerSettlementDelivery(receipt.value.resultJson),
            catch: toServiceError("Failed to decode worker settlement receipt."),
          });
          if (
            completion.turnId === nonGitTurnId.value &&
            completion.completedAt === worker.settledAt &&
            completion.worker.threadId === worker.threadId &&
            completion.worker.activeTurnCommandId === worker.activeTurnCommandId &&
            !completion.failed &&
            !completion.interrupted
          )
            return true;
        }
      }
      const [checkpoint] = yield* deps.orchestrationEvents.readThreadEvents({
        threadId: worker.threadId,
        throughSequenceInclusive: highWater,
        eventTypes: ["thread.turn-diff-completed"],
        limit: 1,
      });
      if (
        checkpoint?.type !== "thread.turn-diff-completed" ||
        checkpoint.sequence <= start.sequence ||
        checkpoint.payload.preserveLatestTurn ||
        (checkpoint.payload.status !== "ready" &&
          !(checkpoint.payload.status === "missing" && checkpoint.payload.providerTurnSucceeded)) ||
        !isManagedCheckpointRefForThread(checkpoint.payload.checkpointRef, worker.threadId)
      )
        return false;
      const turn = yield* deps.projectionTurns.getByTurnId({
        threadId: worker.threadId,
        turnId: checkpoint.payload.turnId,
      });
      if (
        Option.isNone(turn) ||
        turn.value.pendingMessageId !== start.payload.messageId ||
        turn.value.state !== "completed" ||
        turn.value.checkpointRef !== checkpoint.payload.checkpointRef
      )
        return false;
      return yield* deps.repository.hasInboxEventAt({
        projectId: worker.projectId,
        sourceThreadId: worker.threadId,
        sourceEventId: `${checkpoint.sequence}:${checkpoint.type}`,
        createdAt: worker.settledAt,
      });
    });

  const recoverStartedWorkerRetry = (worker: ProjectManagedWorker, highWater: number) =>
    Effect.gen(function* () {
      const [event] = yield* deps.orchestrationEvents.readThreadEvents({
        threadId: worker.threadId,
        throughSequenceInclusive: highWater,
        eventTypes: ["thread.turn-start-requested"],
        limit: 1,
      });
      if (
        event?.type !== "thread.turn-start-requested" ||
        event.commandId === null ||
        event.payload.dispatchOrigin !== "user" ||
        !isWorkerAlertRetry(event.payload.messageId)
      )
        return { state: "superseded" } as const;
      if (event.commandId !== worker.activeTurnCommandId) {
        const preserveCompletion = yield* hasRecordedRetryCompletion(worker, event, highWater);
        yield* recordWorkerTurnRequest({
          threadId: worker.threadId,
          commandId: event.commandId,
          messageId: event.payload.messageId,
          expectedWorkerCommandId: worker.activeTurnCommandId,
          retryRecovery: { worker, preserveCompletion },
          dispatchOrigin: event.payload.dispatchOrigin,
          turnId: null,
          eventType: event.type,
          createdAt: isoNow(),
        });
        const owner = yield* deps.repository.findManagedWorkerByThread(worker.threadId);
        if (Option.isNone(owner) || owner.value.activeTurnCommandId !== event.commandId)
          return { state: "pending" } as const;
      }
      return { state: "owned", sequence: event.sequence } as const;
    });

  const recoverStartedWorkerRetries = (
    projectId: ProjectId,
    recordRecoveredRetry?: (threadId: ThreadId, startSequence: number) => void,
  ) =>
    Effect.gen(function* () {
      const workers = yield* deps.repository.listManagedWorkers(projectId);
      if (workers.length === 0) return;
      const highWater = yield* deps.orchestrationEvents.getHighWaterSequence();
      for (const worker of workers) {
        const recovered = yield* recoverStartedWorkerRetry(worker, highWater);
        if (recovered.state === "owned")
          recordRecoveredRetry?.(worker.threadId, recovered.sequence);
      }
    });

  const recoverPendingLiveWorkerRetries = Effect.gen(function* () {
    if (deps.pendingLiveWorkerRetries.size === 0) return;
    const pending = Array.from(deps.pendingLiveWorkerRetries);
    const highWater = yield* deps.orchestrationEvents.getHighWaterSequence();
    for (const [threadId, commandId] of pending) {
      yield* Effect.gen(function* () {
        const worker = yield* deps.repository.findManagedWorkerByThread(threadId);
        if (Option.isSome(worker)) {
          const result = yield* recoverStartedWorkerRetry(worker.value, highWater);
          if (result.state === "pending") return;
        }
        deps.clearPendingLiveWorkerRetry(threadId, commandId);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to recover live Hub worker Retry", {
            threadId,
            error: String(error),
          }),
        ),
      );
    }
  });

  const processPendingWakes: ProjectAgentServiceShape["processPendingWakes"] = (projectId) =>
    // Serialized per project: busy check, freeze and cursor advance are atomic, or the event handler and health timer dispatch the same wake.
    deps.withProjectLock(
      projectId,
      Effect.gen(function* () {
        const config = yield* deps.requireConfig(projectId);
        let cursor = yield* deps.repository
          .getCursor(projectId)
          .pipe(Effect.mapError(toServiceError("Failed to load project event cursor.")));
        // Page until a wake-eligible row appears, so non-wake rows cannot hide later worker alerts behind the 50-row window.
        let eligible: ReadonlyArray<ProjectInboxEvent> = [];
        let deliveryBlocked = false;
        let scanAfterId = cursor.processedThroughInboxId;
        let scanAfterCreatedAt = cursor.processedThroughCreatedAt;
        for (;;) {
          const pending = yield* deps.repository
            .listInboxAfter({
              projectId,
              afterCreatedAt: scanAfterCreatedAt,
              afterId: scanAfterId,
              limit: 50,
            })
            .pipe(Effect.mapError(toServiceError("Failed to load project inbox.")));
          if (pending.length === 0) break;
          const readyPrefix: ProjectInboxEvent[] = [];
          for (const event of pending) {
            const delivered = yield* finishWorkerSettlementDelivery(event, config).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logWarning("failed to deliver Hub worker completion", {
                  projectId,
                  inboxId: event.id,
                  error: String(error),
                }).pipe(Effect.as(false)),
              ),
            );
            if (!delivered) deliveryBlocked = true;
            if (delivered && event.eventType === "workers.settled") {
              const rollupKey = /^worker-batch:([a-f0-9]{64})$/u.exec(event.sourceEventId)?.[1];
              if (rollupKey) {
                const ready = yield* deps.repository
                  .getReceipt({
                    projectId,
                    requestId: `${workerBatchRollupRetryPrefix(projectId)}${rollupKey}`,
                  })
                  .pipe(
                    Effect.map(Option.isNone),
                    Effect.catch((error) =>
                      Effect.logWarning("failed to check Hub batch delivery", {
                        projectId,
                        inboxId: event.id,
                        error: String(error),
                      }).pipe(Effect.as(false)),
                    ),
                  );
                if (!ready) deliveryBlocked = true;
              }
            }
            if (!deliveryBlocked) readyPrefix.push(event);
          }
          const found = readyPrefix.filter((event) => event.eligibleWake);
          if (found.length > 0) {
            eligible = found;
            break;
          }
          const last = readyPrefix.at(-1);
          if (last) {
            scanAfterId = last.id;
            scanAfterCreatedAt = last.createdAt;
          }
          if (deliveryBlocked) break;
        }
        if (
          deliveryBlocked &&
          cursor.frozenToInboxId !== null &&
          !eligible.some((event) => event.id === cursor.frozenToInboxId)
        )
          return;
        if (config.pausedAt !== null || config.archivedAt !== null) return;
        if (eligible.length > 0 && config.automationId) {
          if (yield* deps.isMateHub(projectId)) {
            yield* deps.ensureProjectBotHeartbeat(config).pipe(Effect.catch(() => Effect.void));
          }
          // Manual runs can start a disabled rule. Automatic handbacks must wait.
          const { definitions } = yield* deps.automationService
            .list({ projectId })
            .pipe(Effect.mapError(toServiceError("Failed to check the coordinator automation.")));
          if (
            definitions.some(
              (definition) => definition.id === config.automationId && !definition.enabled,
            )
          )
            return;
        }
        const goal = yield* deps.repository
          .getActiveGoal(projectId)
          .pipe(Effect.mapError(toServiceError("Failed to load goal for wake.")));
        if (
          Option.isSome(goal) &&
          goal.value.status === "paused" &&
          goal.value.continuationCount >= goal.value.limits.maxAutomaticContinuationsPerGoal
        )
          return;
        const activeGoal =
          Option.isSome(goal) && goal.value.status === "active" ? goal.value : null;
        if (
          activeGoal &&
          activeGoal.continuationCount >= activeGoal.limits.maxAutomaticContinuationsPerGoal
        ) {
          yield* deps.repository
            .saveGoal(
              {
                ...activeGoal,
                status: "paused",
                revision: activeGoal.revision + 1,
                updatedAt: isoNow(),
              },
              activeGoal.revision,
            )
            .pipe(Effect.mapError(toServiceError("Failed to pause exhausted goal.")));
          yield* deps.appendActivity({
            projectId,
            kind: "goal-paused",
            actorKind: "system",
            actorThreadId: null,
            goalId: activeGoal.id,
            taskId: null,
            source: null,
            summary:
              "Automatic coordinator continuations reached the goal limit. Resume after reviewing outcomes.",
            createdAt: isoNow(),
          });
          return;
        }
        if (
          cursor.coordinatorBusy &&
          cursor.frozenFromInboxId !== null &&
          cursor.frozenToInboxId !== null
        ) {
          const fromInboxId = cursor.frozenFromInboxId;
          const toInboxId = cursor.frozenToInboxId;
          const receiptId = wakeReceiptRequestId({ projectId, fromInboxId, toInboxId });
          const existingWake = yield* readWakeReceipt(projectId, receiptId);
          let runId = existingWake?.runId;
          if (!runId) {
            if (!config.automationId) {
              yield* clearWakeCursor(projectId, cursor);
              return;
            }
            if (cursor.coordinatorBusySince !== null) {
              const busyAge = Date.now() - Date.parse(cursor.coordinatorBusySince);
              if (busyAge < COORDINATOR_BUSY_LIVE_MS) {
                const coordinator = yield* deps.snapshotQuery
                  .getThreadShellById(config.coordinatorThreadId)
                  .pipe(Effect.mapError(toServiceError("Failed to load coordinator thread.")));
                const midTurn =
                  Option.isSome(coordinator) &&
                  (coordinator.value.latestTurn?.state === "running" ||
                    coordinator.value.hasPendingApprovals === true);
                if (midTurn) return;
              }
            }
            const dispatch = yield* dispatchWakeContinuation({
              projectId,
              receiptId,
              automationId: config.automationId,
              existingWake,
            });
            if (dispatch.runId === null) return;
            runId = dispatch.runId;
            if (dispatch.dispatched && activeGoal) {
              yield* deps.repository
                .saveGoal(
                  {
                    ...activeGoal,
                    continuationCount: activeGoal.continuationCount + 1,
                    revision: activeGoal.revision + 1,
                    updatedAt: isoNow(),
                  },
                  activeGoal.revision,
                )
                .pipe(Effect.mapError(toServiceError("Failed to count coordinator continuation.")));
            }
          }
          // Fetch the boundary row by id: a page scan can miss a row beyond the window and keep a stale timestamp.
          const toRow = yield* deps.repository
            .getInboxEvent({ projectId, inboxId: toInboxId })
            .pipe(Effect.mapError(toServiceError("Failed to load frozen inbox boundary.")));
          yield* deps.repository
            .saveCursor({
              projectId,
              processedThroughInboxId: toInboxId,
              processedThroughCreatedAt: Option.isSome(toRow)
                ? toRow.value.createdAt
                : cursor.processedThroughCreatedAt,
              frozenFromInboxId: null,
              frozenToInboxId: null,
              coordinatorBusy: false,
              coordinatorBusySince: null,
              updatedAt: isoNow(),
            })
            .pipe(Effect.mapError(toServiceError("Failed to advance project event cursor.")));
          yield* deps.appendActivity({
            projectId,
            kind: "wake-enqueued",
            actorKind: "system",
            actorThreadId: config.coordinatorThreadId,
            goalId: activeGoal?.id ?? null,
            taskId: null,
            source: null,
            summary: `Resumed interrupted coordinator continuation ${runId}.`,
            createdAt: isoNow(),
          });
          yield* deps.scheduleDigest(projectId);
          return;
        }
        if (cursor.coordinatorBusy) {
          // Busy with no frozen range means a crash between the busy mark and the freeze; clear it so events are not stuck forever.
          yield* clearWakeCursor(projectId, cursor);
          cursor = { ...cursor, coordinatorBusy: false, coordinatorBusySince: null };
        }
        if (scanAfterId !== cursor.processedThroughInboxId) {
          yield* deps.repository
            .saveCursor({
              projectId,
              processedThroughInboxId: scanAfterId,
              processedThroughCreatedAt: scanAfterCreatedAt,
              frozenFromInboxId: null,
              frozenToInboxId: null,
              coordinatorBusy: false,
              coordinatorBusySince: null,
              updatedAt: isoNow(),
            })
            .pipe(Effect.mapError(toServiceError("Failed to advance project event cursor.")));
        }
        if (eligible.length === 0) return;
        const coordinator = yield* deps.snapshotQuery
          .getThreadShellById(config.coordinatorThreadId)
          .pipe(Effect.mapError(toServiceError("Failed to load coordinator thread.")));
        if (Option.isSome(coordinator)) {
          const liveTurn = coordinator.value.latestTurn?.state === "running";
          const busy = liveTurn || coordinator.value.hasPendingApprovals === true;
          if (busy) return;
        }
        if (!config.automationId) return;
        const fromInboxId = eligible[0]!.id;
        const toInboxId = eligible[eligible.length - 1]!.id;
        const receiptId = wakeReceiptRequestId({
          projectId,
          fromInboxId,
          toInboxId,
        });
        const existingWake = yield* readWakeReceipt(projectId, receiptId);
        yield* deps.repository
          .saveCursor({
            projectId,
            processedThroughInboxId: scanAfterId,
            processedThroughCreatedAt: scanAfterCreatedAt,
            frozenFromInboxId: fromInboxId,
            frozenToInboxId: toInboxId,
            coordinatorBusy: true,
            coordinatorBusySince: isoNow(),
            updatedAt: isoNow(),
          })
          .pipe(Effect.mapError(toServiceError("Failed to freeze project event range.")));
        let runId = existingWake?.runId;
        if (!runId) {
          const dispatch = yield* dispatchWakeContinuation({
            projectId,
            receiptId,
            automationId: config.automationId,
            existingWake,
          });
          if (dispatch.runId === null) return;
          runId = dispatch.runId;
          if (dispatch.dispatched && activeGoal) {
            yield* deps.repository
              .saveGoal(
                {
                  ...activeGoal,
                  continuationCount: activeGoal.continuationCount + 1,
                  revision: activeGoal.revision + 1,
                  updatedAt: isoNow(),
                },
                activeGoal.revision,
              )
              .pipe(Effect.mapError(toServiceError("Failed to count coordinator continuation.")));
          }
        }
        yield* deps.repository
          .saveCursor({
            projectId,
            processedThroughInboxId: toInboxId,
            processedThroughCreatedAt: eligible[eligible.length - 1]!.createdAt,
            frozenFromInboxId: null,
            frozenToInboxId: null,
            coordinatorBusy: false,
            coordinatorBusySince: null,
            updatedAt: isoNow(),
          })
          .pipe(Effect.mapError(toServiceError("Failed to advance project event cursor.")));
        yield* deps.appendActivity({
          projectId,
          kind: "wake-enqueued",
          actorKind: "system",
          actorThreadId: config.coordinatorThreadId,
          goalId: activeGoal?.id ?? null,
          taskId: eligible[0]?.taskId ?? null,
          source: null,
          summary: `Dispatched coordinator continuation ${runId}. Later events remain queued.`,
          createdAt: isoNow(),
        });
        yield* deps.scheduleDigest(projectId);
      }).pipe(
        // Any failure while a range is frozen must release the busy flag, or every future wake bails on coordinatorBusy.
        Effect.onError(() =>
          deps.repository.getCursor(projectId).pipe(
            Effect.flatMap((latest) => clearWakeCursor(projectId, latest)),
            Effect.catch(() => Effect.void),
          ),
        ),
      ),
    );

  const authorizeManagedGoalCreation: ProjectAgentServiceShape["authorizeManagedGoalCreation"] = (
    input,
  ) =>
    Effect.gen(function* () {
      const principal = yield* deps.resolvePrincipalForThread(input.callerThreadId);
      if (principal.kind === "worker") {
        return yield* Effect.fail(
          fail("Workers cannot create further workers by default.", "forbidden"),
        );
      }
      if (principal.kind !== "coordinator") return;
      const config = yield* deps.requireConfig(principal.projectId);
      const limits = {
        maxNewWorkersPerTurn: Math.min(
          config.limits.maxNewWorkersPerTurn,
          DEFAULT_PROJECT_AGENT_LIMITS.maxNewWorkersPerTurn,
        ),
        maxConcurrentWorkers: Math.min(
          config.limits.maxConcurrentWorkers,
          DEFAULT_PROJECT_AGENT_LIMITS.maxConcurrentWorkers,
        ),
      };
      const running = yield* deps.repository
        .countRunningWorkers(principal.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to count running workers.")));
      if (input.requestedCount > limits.maxNewWorkersPerTurn) {
        return yield* Effect.fail(
          fail(
            `This project allows at most ${limits.maxNewWorkersPerTurn} new workers per turn.`,
            "limit",
          ),
        );
      }
      if (running + input.requestedCount > limits.maxConcurrentWorkers) {
        return yield* Effect.fail(
          fail(
            `This project allows at most ${limits.maxConcurrentWorkers} concurrent workers.`,
            "limit",
          ),
        );
      }
    });

  const recordManagedWorkerThreads: ProjectAgentServiceShape["recordManagedWorkerThreads"] = (
    input,
  ) =>
    Effect.gen(function* () {
      const principal = yield* deps.resolvePrincipalForThread(input.callerThreadId);
      if (principal.kind !== "coordinator") return;
      const now = isoNow();
      // createdAt feeds the never-started grace, which runs on Clock time.
      const clockCreatedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
      const goal = yield* deps.repository
        .getActiveGoal(principal.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load authorized goal.")));
      const activeGoal = Option.isSome(goal) && goal.value.status === "active" ? goal.value : null;
      const batchId = input.batchId ?? input.requestId;
      for (const [index, threadId] of input.threadIds.entries()) {
        const title = input.titles[index] ?? `Worker ${index + 1}`;
        const indexEntry = {
          projectId: principal.projectId,
          threadId,
          excluded: false,
          archived: false,
          summaryStatus: "pending" as const,
          lastUpdatedAt: now,
          lastSummarizedAt: null,
        };
        yield* deps.repository
          .upsertThreadIndex(indexEntry)
          .pipe(Effect.mapError(toServiceError("Failed to index worker thread.")));
        yield* deps.publishThreadIndexUpserts(principal.projectId, [indexEntry]);
        let taskId: ProjectTaskId | null = null;
        if (activeGoal) {
          const task = yield* deps.createTask(
            {
              requestId: `${input.requestId}:task:${threadId}`,
              projectId: principal.projectId,
              goalId: activeGoal.id,
              title,
              dependsOnTaskIds: [],
            },
            principal,
          );
          // createTask's receipt replay may return a stale revision; reload the row before writing the assignment.
          const currentTask = yield* deps.repository.getTask(task.id).pipe(
            Effect.mapError(toServiceError("Failed to reload worker task.")),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(fail("Task was not found.", "not-found")),
                onSome: Effect.succeed,
              }),
            ),
          );
          const assigned = {
            ...currentTask,
            status: "running" as const,
            assignedThreadId: threadId,
            revision: currentTask.revision + 1,
            updatedAt: now,
          };
          yield* deps.repository
            .saveTask(assigned, currentTask.revision)
            .pipe(Effect.mapError(toServiceError("Failed to assign worker thread.")));
          yield* deps.repository
            .saveAttempt({
              id: branded.attempt(),
              projectId: principal.projectId,
              taskId: task.id,
              workerThreadId: threadId,
              gatewayOperationId: input.requestId,
              requestId: `${input.requestId}:attempt:${threadId}`,
              attemptNumber: 1,
              outcome: "running",
              error: null,
              createdAt: now,
              finishedAt: null,
            })
            .pipe(Effect.mapError(toServiceError("Failed to record worker attempt.")));
          taskId = task.id;
        }
        yield* deps.repository
          .upsertManagedWorker({
            projectId: principal.projectId,
            threadId,
            batchId,
            requestId: input.requestId,
            title,
            taskId,
            settledAt: null,
            settleOutcome: null,
            waitingSince: null,
            stuckKind: null,
            stuckSince: null,
            taskPrompt: input.prompts?.[index] ?? null,
            recoveryEpisode: null,
            recoveryStep: 0,
            nudgeAt: null,
            recoveriesUsed: 0,
            needsYou: false,
            needsYouAt: null,
            activeTurnOrigin: "coordinator",
            activeTurnCommandId: null,
            resultSummary: null,
            resultAt: null,
            createdAt: clockCreatedAt,
            updatedAt: clockCreatedAt,
          })
          .pipe(Effect.mapError(toServiceError("Failed to track managed worker.")));
        yield* deps.appendActivity({
          projectId: principal.projectId,
          kind: "task-created",
          actorKind: "coordinator",
          actorThreadId: principal.threadId,
          goalId: activeGoal?.id ?? null,
          taskId: null,
          source: null,
          summary: `Opened worker: ${title}`,
          createdAt: now,
        });
      }
      if (activeGoal) {
        // processPendingWakes may bump this goal concurrently; reload each attempt so a revision conflict retries.
        const bumpWorkerCount = Effect.gen(function* () {
          const latest = yield* deps.repository
            .getGoal(activeGoal.id)
            .pipe(Effect.mapError(toServiceError("Failed to reload authorized goal.")));
          if (Option.isNone(latest)) return;
          yield* deps.repository
            .saveGoal(
              {
                ...latest.value,
                workerCreationCount: latest.value.workerCreationCount + input.threadIds.length,
                revision: latest.value.revision + 1,
                updatedAt: now,
              },
              latest.value.revision,
            )
            .pipe(Effect.mapError(toServiceError("Failed to count worker creations.")));
        });
        yield* bumpWorkerCount.pipe(
          Effect.retry({
            times: 2,
            while: (error) =>
              error instanceof ProjectAgentServiceError && error.code === "conflict",
          }),
        );
      }
      yield* deps.scheduleDigest(principal.projectId);
    });

  const reconcilePendingWakes: ProjectAgentServiceShape["reconcilePendingWakes"] = (
    recordRecoveredRetry,
  ) =>
    Effect.gen(function* () {
      const configs = yield* deps.repository
        .listConfigs()
        .pipe(Effect.mapError(toServiceError("Failed to list project coordinators.")));
      const shells = yield* deps.snapshotQuery
        .getProjectShellsByIds(configs.map((config) => config.projectId))
        .pipe(Effect.mapError(toServiceError("Failed to list project coordinators.")));
      const shellById = new Map(shells.map((shell) => [shell.id, shell] as const));
      for (const config of configs) {
        const shell = shellById.get(config.projectId);
        const isHost = Boolean(
          shell &&
          isGroupCoordinatorHostProject({
            kind: shell.kind,
            workspaceRoot: shell.workspaceRoot,
            groupsWorkspaceRoot: deps.serverConfig.groupsWorkspaceRoot,
            studioWorkspaceRoot: deps.serverConfig.studioWorkspaceRoot,
          }),
        );
        if (!isHost) {
          yield* Effect.gen(function* () {
            const latest = yield* deps.repository
              .getConfig(config.projectId)
              .pipe(Effect.mapError(toServiceError("Failed to load leftover coordinator.")));
            if (Option.isNone(latest)) return;
            const current = latest.value;
            if (current.enabled) {
              const now = isoNow();
              const saved = yield* deps.repository
                .saveConfig(
                  {
                    ...current,
                    enabled: false,
                    revision: current.revision + 1,
                    updatedAt: now,
                    disabledAt: now,
                  },
                  current.revision,
                )
                .pipe(Effect.exit);
              if (Exit.isFailure(saved)) {
                const again = yield* deps.repository
                  .getConfig(config.projectId)
                  .pipe(Effect.mapError(toServiceError("Failed to load leftover coordinator.")));
                if (Option.isNone(again) || again.value.enabled) {
                  return yield* Effect.failCause(saved.cause);
                }
              }
              yield* deps.appendActivity({
                projectId: current.projectId,
                kind: "config-updated",
                actorKind: "system",
                actorThreadId: null,
                goalId: null,
                taskId: null,
                source: null,
                summary: "Coordinator disabled: this project is not a hub.",
                createdAt: now,
              });
            }
            if (current.automationId) {
              yield* deps.automationService
                .update({ id: current.automationId, enabled: false })
                .pipe(Effect.catch(() => Effect.void));
            }
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to disable leftover coordinator", {
                projectId: config.projectId,
                error: String(error),
              }),
            ),
          );
          continue;
        }
        if (!config.enabled) continue;
        yield* recoverStartedWorkerRetries(config.projectId, recordRecoveredRetry).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to recover Hub worker retry ownership", {
              projectId: config.projectId,
              error: String(error),
            }),
          ),
        );
        yield* processPendingWakes(config.projectId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to recover Hub wake", {
              projectId: config.projectId,
              error: String(error),
            }),
          ),
        );
      }
    });

  const ingestSettledThreadEvent: ProjectAgentServiceShape["ingestSettledThreadEvent"] = (input) =>
    Effect.gen(function* () {
      // A live provider diff carries no outcome; native terminal evidence can settle an attempt even when its Git diff is unavailable.
      const missingFinalCheckpoint =
        input.eventType === "thread.turn-diff-completed" &&
        input.checkpointStatus === "missing" &&
        input.providerTurnSucceeded === true;
      const checkpointFailureAt =
        input.eventType === "thread.turn-diff-completed" &&
        (input.checkpointStatus === "error" || input.checkpointStatus === "missing")
          ? input.providerTurnFailedAt
          : undefined;
      const providerFailureAt =
        input.eventType === "worker.error" ? input.providerTurnFailedAt : checkpointFailureAt;
      const runtimeTerminalAt =
        providerFailureAt ??
        (input.eventType === "worker.interrupted" ? input.providerTurnInterruptedAt : undefined);
      if (
        input.eventType === "thread.turn-diff-completed" &&
        input.checkpointStatus !== undefined &&
        input.checkpointStatus !== "ready"
      ) {
        if (
          (!missingFinalCheckpoint && checkpointFailureAt === undefined) ||
          !input.checkpointRef ||
          !isManagedCheckpointRefForThread(input.checkpointRef, input.threadId) ||
          input.turnId === undefined
        )
          return;
        const turn = yield* deps.projectionTurns
          .getByTurnId({ threadId: input.threadId, turnId: TurnId.makeUnsafe(input.turnId) })
          .pipe(Effect.mapError(toServiceError("Failed to verify final worker checkpoint.")));
        if (
          Option.isNone(turn) ||
          turn.value.state === "interrupted" ||
          (checkpointFailureAt === undefined && turn.value.state !== "completed") ||
          turn.value.checkpointRef !== input.checkpointRef
        )
          return;
      }
      const task = yield* deps.repository
        .findTaskByAssignedThread(input.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to resolve task for event.")));
      const worker = yield* deps.repository
        .findManagedWorkerByThread(input.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to resolve managed worker for event.")));
      const configByCoordinator = yield* deps.repository
        .getConfigByCoordinatorThread(input.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to resolve coordinator for event.")));
      const shell = yield* deps.snapshotQuery
        .getThreadShellById(input.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to resolve thread for event.")));
      const projectId = Option.isSome(task)
        ? task.value.projectId
        : Option.isSome(worker)
          ? worker.value.projectId
          : Option.isSome(configByCoordinator)
            ? configByCoordinator.value.projectId
            : Option.isSome(shell)
              ? shell.value.projectId
              : null;
      if (projectId === null) return;
      const config = yield* deps.repository
        .getConfig(projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load coordinator for event.")));
      if (Option.isNone(config) || !config.value.enabled) return;
      const managedWorker = Option.isSome(task) || Option.isSome(worker);
      const activeCommandId = Option.isSome(worker) ? worker.value.activeTurnCommandId : null;
      if (
        input.expectedWorkerCommandId !== undefined &&
        input.expectedWorkerCommandId !== activeCommandId
      )
        return;
      const startedReplacement = (current: OrchestrationThreadShell) => {
        const latestTurnId = current.latestTurn?.turnId;
        const sessionTurnId = current.session?.activeTurnId;
        return (
          (latestTurnId != null && latestTurnId !== input.turnId) ||
          (sessionTurnId != null && sessionTurnId !== input.turnId)
        );
      };
      if (
        runtimeTerminalAt !== undefined &&
        Option.isNone(worker) &&
        Option.isSome(shell) &&
        startedReplacement(shell.value)
      ) {
        return;
      }
      const confirmedInterruption =
        input.eventType === "thread.session-set" ? input.confirmedInterruption : undefined;
      if (confirmedInterruption && activeCommandId !== null) {
        // A retry can update the worker row outside the ordered consumer; use durable command order to keep an old stop off a newer attempt.
        const newerRequest = yield* deps.orchestrationEngine
          .readThreadEvents(input.threadId, confirmedInterruption.sequence, [
            "thread.turn-start-requested",
            "thread.turn-queued",
          ])
          .pipe(
            Stream.filter((event) => event.commandId === activeCommandId),
            Stream.runHead,
            Effect.mapError(toServiceError("Failed to verify the interrupted worker attempt.")),
          );
        if (Option.isSome(newerRequest)) return;
      }
      const nonGitTurn =
        !confirmedInterruption &&
        (input.eventType === "thread.session-set" || input.eventType === "worker.completed") &&
        managedWorker &&
        Option.isSome(shell)
          ? yield* deps.completedNonGitTurn(shell.value)
          : null;
      if (
        input.eventType === "worker.completed" &&
        (!nonGitTurn || nonGitTurn.turnId !== input.turnId)
      )
        return;
      let sourceEventId = input.sourceEventId;
      let eventType = input.eventType;
      if (nonGitTurn) {
        sourceEventId = nonGitWorkerCompletionSourceId(input.threadId, nonGitTurn.turnId);
        eventType = "worker.completed";
      } else if (confirmedInterruption) {
        // Use the health poller's identity so both observations deliver one wake.
        sourceEventId = `worker-health:${input.threadId}:interrupted:${confirmedInterruption.updatedAt}`;
        eventType = "worker.interrupted";
      } else if (providerFailureAt !== undefined) {
        sourceEventId = `worker-health:${input.threadId}:error:${providerFailureAt}`;
        eventType = "worker.error";
      }
      if (Option.isSome(configByCoordinator)) {
        let summary = "Coordinator self-events do not wake coordination.";
        let kind: ProjectActivityKind = "wake-skipped";
        if (input.eventType === "thread.turn-diff-completed" && input.turnId !== undefined) {
          const detail = yield* deps.snapshotQuery
            .getThreadDetailById(input.threadId)
            .pipe(Effect.catch(() => Effect.succeed(Option.none())));
          const checkin = Option.isSome(detail)
            ? coordinatorCheckinTurnReport({
                messages: detail.value.messages,
                turnId: input.turnId,
              })
            : null;
          if (checkin !== null) {
            kind = "coordinator-checkin";
            summary =
              checkin.silent || checkin.replyText === null
                ? "Coordinator check-in: nothing to report."
                : `Coordinator check-in: ${checkin.replyText.trim().slice(0, 500)}`;
          }
        }
        yield* deps.appendActivity({
          projectId,
          kind,
          actorKind: "system",
          actorThreadId: input.threadId,
          goalId: null,
          taskId: null,
          source: null,
          summary,
          createdAt: input.createdAt,
        });
        yield* deps.scheduleDigest(projectId);
        return;
      }
      const eligibleWake = managedWorker
        ? WORKER_WAKE_EVENT_TYPES.has(eventType)
        : isWorkerAlertEvent(eventType);
      const suppressRows = config.value.pausedAt != null || config.value.archivedAt != null;
      const inboxEvent = {
        id: branded.inbox(),
        projectId,
        sourceThreadId: input.threadId,
        sourceEventId,
        eventType,
        taskId: Option.isSome(task) ? task.value.id : null,
        eligibleWake,
        createdAt: input.createdAt,
      };
      const interrupted =
        eventType === "worker.interrupted" &&
        sourceEventId.startsWith(`worker-health:${input.threadId}:interrupted:`);
      const failed = providerFailureAt !== undefined && eventType === "worker.error";
      const settlementOutcome = failed ? "failed" : interrupted ? "interrupted" : "completed";
      let delivery: typeof WorkerSettlementDelivery.Type | undefined;
      if ((nonGitTurn || interrupted || failed) && Option.isSome(worker)) {
        const deliveryTurnId =
          nonGitTurn?.turnId ??
          (runtimeTerminalAt !== undefined && input.turnId !== undefined
            ? TurnId.makeUnsafe(input.turnId)
            : undefined);
        const threadShell = Option.getOrUndefined(shell);
        const session = threadShell?.session;
        const latestTurn = threadShell?.latestTurn;
        const interruptedAt =
          confirmedInterruption?.updatedAt ??
          (session?.status === "interrupted" ? session.updatedAt : undefined);
        const replyTurnId =
          deliveryTurnId ??
          (interrupted &&
          latestTurn?.state === "interrupted" &&
          latestTurn.completedAt === interruptedAt
            ? latestTurn.turnId
            : undefined);
        const message =
          replyTurnId !== undefined
            ? yield* deps.projectionMessages
                .getNewestIdByThreadTurnRole({
                  threadId: input.threadId,
                  turnId: replyTurnId,
                  role: "assistant",
                })
                .pipe(
                  Effect.flatMap((newest) =>
                    Option.isSome(newest)
                      ? deps.projectionMessages.getByThreadAndMessageId({
                          threadId: input.threadId,
                          messageId: newest.value,
                        })
                      : Effect.succeed(Option.none()),
                  ),
                  // A missing reply must not hide an authoritative stop or failure.
                  Effect.catch((error) =>
                    nonGitTurn
                      ? Effect.fail(toServiceError("Failed to read completed worker reply.")(error))
                      : Effect.succeed(Option.none()),
                  ),
                )
            : Option.none();
        delivery = {
          ...(deliveryTurnId !== undefined ? { turnId: deliveryTurnId } : {}),
          ...(interrupted ? { interrupted: true } : {}),
          ...(failed ? { failed: true } : {}),
          completedAt:
            nonGitTurn?.completedAt ??
            runtimeTerminalAt ??
            confirmedInterruption?.updatedAt ??
            session?.updatedAt ??
            input.createdAt,
          goalId: Option.isSome(task) ? task.value.goalId : null,
          prUrl: Option.isSome(shell) ? (shell.value.lastKnownPr?.url ?? null) : null,
          report: formatWorkerSettlementReport({
            title: worker.value.title,
            threadId: input.threadId,
            eventType,
            status: failed ? "error" : interrupted ? "interrupted" : "ready",
            lastError: confirmedInterruption
              ? confirmedInterruption.lastError
              : settlementOutcome === "completed"
                ? null
                : session?.lastError,
            lastAssistantText: Option.isSome(message) ? message.value.text.slice(0, 4_000) : null,
          }),
          worker: {
            threadId: worker.value.threadId,
            projectId,
            batchId: worker.value.batchId,
            title: worker.value.title,
            taskId: Option.isSome(task) ? task.value.id : worker.value.taskId,
            resultSummary: worker.value.resultSummary?.slice(0, 8_000) ?? null,
            activeTurnCommandId: worker.value.activeTurnCommandId,
          },
        };
      }
      const insert = deps.repository
        .insertInboxEvent(
          inboxEvent,
          eventType === "thread.turn-diff-completed" ? input.turnId : undefined,
        )
        .pipe(Effect.mapError(toServiceError("Failed to record project inbox event.")));
      const admitted =
        delivery && Option.isSome(worker)
          ? yield* deps.withProjectLock(
              projectId,
              deps.sql
                .withTransaction(
                  Effect.gen(function* () {
                    const freshWorker = yield* deps.repository.findManagedWorkerByThread(
                      input.threadId,
                    );
                    if (
                      Option.isNone(freshWorker) ||
                      freshWorker.value.activeTurnCommandId !== worker.value.activeTurnCommandId
                    )
                      return null;
                    if (
                      settlementOutcome !== "completed" &&
                      freshWorker.value.settleOutcome === settlementOutcome
                    ) {
                      return { inserted: false, event: inboxEvent };
                    }
                    if (!confirmedInterruption) {
                      const current = yield* deps.snapshotQuery.getThreadShellById(input.threadId);
                      const pending = yield* deps.projectionTurns.getPendingTurnStartByThreadId({
                        threadId: input.threadId,
                      });
                      if (Option.isNone(current)) return null;
                      const session = current.value.session;
                      if (runtimeTerminalAt !== undefined) {
                        if (
                          startedReplacement(current.value) ||
                          (Option.isSome(pending) &&
                            pending.value.requestedAt > delivery.completedAt)
                        )
                          return null;
                      } else if (
                        Option.isSome(pending) ||
                        (nonGitTurn
                          ? current.value.latestTurn?.turnId !== nonGitTurn.turnId ||
                            current.value.latestTurn.state !== "completed" ||
                            session?.status !== "ready" ||
                            session.activeTurnId !== null
                          : session?.status !== "interrupted" ||
                            session.updatedAt !== delivery.completedAt)
                      )
                        return null;
                    }
                    const cursor = yield* deps.repository.getCursor(projectId);
                    const frozen = cursor.frozenToInboxId
                      ? yield* deps.repository.getInboxEvent({
                          projectId,
                          inboxId: cursor.frozenToInboxId,
                        })
                      : Option.none();
                    const observedAt = new Date().toISOString();
                    // Inbox order is a logical admission clock; it must not jump behind an acknowledged or frozen wake after a clock rollback.
                    const orderedAt = new Date(
                      Math.max(
                        Date.parse(observedAt),
                        cursor.processedThroughCreatedAt
                          ? Date.parse(cursor.processedThroughCreatedAt) + 1
                          : 0,
                        Option.isSome(frozen) ? Date.parse(frozen.value.createdAt) + 1 : 0,
                      ),
                    ).toISOString();
                    const inserted = yield* deps.repository.insertInboxEvent({
                      ...inboxEvent,
                      createdAt: orderedAt,
                    });
                    if (!inserted.inserted) return inserted;
                    const saved = yield* deps.persistWorkerSettlement({
                      worker: freshWorker.value,
                      outcome: settlementOutcome,
                      taskId: Option.isSome(task) ? task.value.id : null,
                      createdAt: delivery.completedAt,
                      updatedAt: observedAt,
                      expectedTurnCommandId: freshWorker.value.activeTurnCommandId,
                    });
                    if (!saved)
                      return yield* Effect.fail(fail("Worker attempt changed before settlement."));
                    yield* deps.storeReceipt(
                      sourceEventId,
                      projectId,
                      "worker-completion-pending",
                      delivery,
                    );
                    return inserted;
                  }),
                )
                .pipe(Effect.mapError(toServiceError("Failed to claim settled worker turn."))),
            )
          : yield* insert;
      if (!admitted) return;
      const inserted = admitted;
      if (delivery) {
        yield* processPendingWakes(projectId);
        yield* deps.scheduleDigest(projectId);
        return;
      }
      const shouldReport = managedWorker && shouldMaterializeWorkerSettlementReport(eventType);
      let reportRewritten = false;
      if (shouldReport) {
        const detail = yield* deps.snapshotQuery
          .getThreadDetailById(input.threadId)
          .pipe(Effect.catch(() => Effect.succeed(Option.none())));
        const title = Option.isSome(detail)
          ? detail.value.title
          : Option.isSome(shell)
            ? shell.value.title
            : "Worker thread";
        const lastAssistantText = Option.isSome(detail)
          ? lastAssistantTextFromMessages(detail.value.messages)
          : null;
        const session = Option.isSome(shell) ? shell.value.session : null;
        const status = confirmedInterruption
          ? "interrupted"
          : eventType === "worker.error"
            ? "error"
            : missingFinalCheckpoint
              ? "ready"
              : session?.status;
        const outcome = classifyWorkerSettlement({
          eventType,
          sessionStatus: status,
        });
        const report = formatWorkerSettlementReport({
          title,
          threadId: input.threadId,
          eventType,
          status,
          lastError: confirmedInterruption
            ? confirmedInterruption.lastError
            : missingFinalCheckpoint
              ? null
              : session?.lastError,
          lastAssistantText,
        });
        const written = yield* deps
          .upsertSystemDocument({
            projectId,
            logicalPath: workerInboxReportPath(input.threadId),
            content: report,
            authorThreadId: input.threadId,
            sources: [
              {
                threadId: input.threadId,
                path: workerInboxReportPath(input.threadId),
              },
            ],
          })
          .pipe(Effect.catch(() => Effect.succeed(undefined)));
        reportRewritten = written !== undefined;
        if (inserted.inserted || reportRewritten) {
          yield* deps
            .appendActivity({
              projectId,
              kind: "document-written",
              actorKind: "system",
              actorThreadId: input.threadId,
              goalId: Option.isSome(task) ? task.value.goalId : null,
              taskId: Option.isSome(task) ? task.value.id : null,
              source: {
                path: workerInboxReportPath(input.threadId),
                threadId: input.threadId,
              },
              summary: `Worker ${title} reported: ${outcome}.`,
              createdAt: input.createdAt,
            })
            .pipe(Effect.catch(() => Effect.void));
        }
        if (Option.isSome(task) && (inserted.inserted || reportRewritten)) {
          yield* deps.repository
            .saveEvidence({
              id: branded.evidence(),
              projectId,
              taskId: task.value.id,
              attemptId: null,
              kind: "message",
              classification: "reported",
              authorKind: "system",
              authorThreadId: input.threadId,
              sourceThreadId: input.threadId,
              sourceMessageId: null,
              sourceTurnId: Option.isSome(detail)
                ? (detail.value.latestTurn?.turnId ?? null)
                : null,
              summary: report.slice(0, 4_000).trim() || "Worker settlement report.",
              createdAt: input.createdAt,
            })
            .pipe(Effect.catch(() => Effect.void));
        }
      }
      if (!inserted.inserted) {
        if (reportRewritten) {
          yield* deps.scheduleDigest(projectId);
        }
        return;
      }
      if (Option.isSome(worker)) {
        yield* deps.recordWorkerMonitorEvent({
          worker: worker.value,
          eventType,
          sourceEventId,
          ...(nonGitTurn ||
          confirmedInterruption ||
          runtimeTerminalAt !== undefined ||
          input.expectedWorkerCommandId !== undefined
            ? { expectedTurnCommandId: activeCommandId }
            : {}),
          createdAt: nonGitTurn?.completedAt ?? input.createdAt,
          coordinatorThreadId: config.value.coordinatorThreadId,
          taskId: Option.isSome(task) ? task.value.id : null,
          lastKnownPr: Option.isSome(shell) ? (shell.value.lastKnownPr ?? null) : null,
          suppressRows,
        });
      }
      yield* deps.scheduleDigest(projectId);
      if (inserted.event.eligibleWake) {
        yield* processPendingWakes(projectId);
      }
    });

  const resolveWorkerAlert: ProjectAgentServiceShape["resolveWorkerAlert"] = (
    input: ProjectAgentResolveWorkerInput,
    principal,
  ) =>
    Effect.gen(function* () {
      if (!isUserPrincipal(principal)) {
        return yield* Effect.fail(
          fail("Only the signed-in user can resolve worker alerts.", "forbidden"),
        );
      }
      const config = yield* deps.repository
        .getConfig(input.projectId)
        .pipe(Effect.mapError(toServiceError("Failed to load project coordinator.")));
      if (Option.isNone(config)) {
        return yield* Effect.fail(fail("Project coordinator not found.", "not-found"));
      }
      const workerOption = yield* deps.repository
        .findManagedWorkerByThread(input.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to load managed worker.")));
      if (Option.isNone(workerOption) || workerOption.value.projectId !== input.projectId) {
        return yield* Effect.fail(fail("Managed worker not found.", "not-found"));
      }
      const worker = workerOption.value;
      const nowIso = isoNow();
      // A swallowed CAS failure leaves "Waiting on you" flagged forever, so on a miss re-read once and reapply the resolve-owned fields.
      const persistWorkerResolve = (patch: Partial<ProjectManagedWorker>) =>
        Effect.gen(function* () {
          const saved = yield* deps.repository
            .saveManagedWorkerMonitor({
              worker: { ...worker, ...patch, updatedAt: nowIso },
              expectedUpdatedAt: worker.updatedAt,
            })
            .pipe(Effect.catch(() => Effect.succeed({ applied: false as const })));
          if (saved.applied) return;
          const fresh = yield* deps.repository
            .findManagedWorkerByThread(worker.threadId)
            .pipe(Effect.catch(() => Effect.succeed(Option.none())));
          if (Option.isNone(fresh)) return;
          yield* deps.repository
            .saveManagedWorkerMonitor({
              worker: { ...fresh.value, ...patch, updatedAt: fresh.value.updatedAt },
              expectedUpdatedAt: fresh.value.updatedAt,
            })
            .pipe(Effect.catch(() => Effect.void));
        });
      if (input.action === "stop") {
        yield* deps.orchestrationEngine
          .dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.makeUnsafe(`agent-resolve:${input.requestId}:stop`),
            threadId: worker.threadId,
            createdAt: nowIso,
          })
          .pipe(Effect.mapError(toServiceError("Failed to interrupt the worker thread.")));
        yield* persistWorkerResolve({ needsYou: false, needsYouAt: null });
        return { resolved: true };
      }
      const prompt = worker.taskPrompt;
      if (prompt === null || prompt.trim().length === 0) {
        return yield* Effect.fail(
          fail("This worker has no recorded task prompt to retry.", "invalid"),
        );
      }
      const shell = yield* deps.snapshotQuery
        .getThreadShellById(worker.threadId)
        .pipe(Effect.mapError(toServiceError("Failed to load worker thread.")));
      if (Option.isNone(shell)) {
        return yield* Effect.fail(fail("Worker thread was not found.", "not-found"));
      }
      const commandId = `agent-resolve:${input.requestId}:retry`;
      yield* deps.orchestrationEngine
        .dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe(commandId),
          threadId: worker.threadId,
          message: {
            messageId: MessageId.makeUnsafe(`${commandId}:message`),
            role: "user",
            text: prompt,
            attachments: [],
          },
          dispatchMode: "queue",
          dispatchOrigin: "user",
          runtimeMode: shell.value.runtimeMode,
          interactionMode: shell.value.interactionMode,
          createdAt: nowIso,
        })
        .pipe(Effect.mapError(toServiceError("Failed to re-dispatch the worker turn.")));
      yield* persistWorkerResolve({ needsYou: false, needsYouAt: null });
      return { resolved: true };
    });

  return {
    recoverPendingLiveWorkerRetries,
    authorizeManagedGoalCreation,
    recordManagedWorkerThreads,
    reconcilePendingWakes,
    ingestSettledThreadEvent,
    processPendingWakes,
    recordWorkerTurnRequest,
    resolveWorkerAlert,
  };
}
