import {
  CheckpointRef,
  CommandId,
  type ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type ProviderSession,
} from "@qooqi/contracts";
import { Deferred, Effect, Fiber, Option, Schedule } from "effect";
import {
  checkpointRefForThreadRevertRescue,
  checkpointRefForThreadTurn,
  checkpointRefForThreadTurnInManagedFamily,
  checkpointRefForThreadTurnStart,
  checkpointRefForThreadTurnStartInManagedFamily,
  isManagedCheckpointRefForThread,
  resolveThreadWorkspaceCwd,
} from "../checkpointing/Utils.ts";
import { clearWorkspaceIndexCache } from "../workspaceEntries.ts";
import { CheckpointInvariantError } from "../checkpointing/Errors.ts";
import { checkpointRevertActiveTurnDetail, threadHasInFlightTurn } from "./commandInvariants.ts";
import { resolveProviderSessionThread } from "./providerSessionThread.ts";

import type { CheckpointStoreShape } from "../checkpointing/Services/CheckpointStore.ts";
import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";
import type { ProviderServiceShape } from "../provider/Services/ProviderService.ts";
import type { OrchestrationDispatchError } from "./Errors.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "./Services/ProjectionSnapshotQuery.ts";
import type { TurnCheckpointCoordinatorShape } from "./Services/TurnCheckpointCoordinator.ts";

const REVERT_LEASE_ACQUIRE_TIMEOUT_MS = 15_000;
const REVERT_COMPLETE_MAX_RETRIES = 3;

const revertRescueCheckpointRef = (threadId: ThreadId): CheckpointRef =>
  checkpointRefForThreadRevertRescue(threadId, crypto.randomUUID());

function providerSessionHasInFlightTurn(session: ProviderSession | undefined): boolean {
  return (
    session?.status === "connecting" ||
    session?.status === "running" ||
    (session?.status !== "error" && session?.status !== "closed" && session?.activeTurnId != null)
  );
}

export function createCheckpointRevertHandler(deps: {
  readonly orchestrationEngine: OrchestrationEngineShape;
  readonly providerService: ProviderServiceShape;
  readonly checkpointStore: CheckpointStoreShape;
  readonly projectionSnapshotQuery: ProjectionSnapshotQueryShape;
  readonly projectionTurnRepository: ProjectionTurnRepositoryShape;
  readonly turnCheckpointCoordinator: TurnCheckpointCoordinatorShape;
  readonly serverCommandId: (tag: string) => CommandId;
  readonly appendRevertFailureActivity: (input: {
    readonly threadId: ThreadId;
    readonly turnCount: number;
    readonly detail: string;
    readonly createdAt: string;
    readonly commandId?: CommandId;
    readonly resolvedTurnId?: TurnId | null;
  }) => Effect.Effect<void, OrchestrationDispatchError>;
  readonly getThreadDetail: (threadId: ThreadId) => Effect.Effect<OrchestrationThread | undefined>;
  readonly getProjectShell: (
    projectId: ProjectId,
  ) => Effect.Effect<OrchestrationProjectShell | undefined>;
  readonly resolveCheckpointCwd: (input: {
    readonly threadId: ThreadId;
    readonly thread: Pick<OrchestrationThread, "projectId" | "envMode" | "worktreePath">;
    readonly project: OrchestrationProjectShell;
  }) => Effect.Effect<string | undefined, ProjectionRepositoryError>;
  readonly withPinnedWorkspaceLease: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}) {
  const {
    orchestrationEngine,
    providerService,
    checkpointStore,
    projectionSnapshotQuery,
    projectionTurnRepository,
    turnCheckpointCoordinator,
    serverCommandId,
    appendRevertFailureActivity,
    getThreadDetail,
    getProjectShell,
    resolveCheckpointCwd,
    withPinnedWorkspaceLease,
  } = deps;

  const handleRevertRequestedWithoutLease = Effect.fnUntraced(function* (
    event: Extract<OrchestrationEvent, { type: "thread.checkpoint-revert-requested" }>,
    sessionThreadId: ThreadId,
  ) {
    const now = new Date().toISOString();

    const thread = yield* getThreadDetail(event.payload.threadId);
    if (!thread) {
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail: "Thread was not found in projection state.",
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    const relevantThreadIds =
      sessionThreadId === event.payload.threadId
        ? [event.payload.threadId]
        : [event.payload.threadId, sessionThreadId];
    const [commandReadModel, pendingTurnStarts, [live, retained]] = yield* Effect.all([
      orchestrationEngine.getReadModel(),
      Effect.forEach(relevantThreadIds, (threadId) =>
        projectionTurnRepository.getPendingTurnStartByThreadId({ threadId }),
      ),
      Effect.all([
        providerService.listSessions(),
        providerService.listRetainedSessions?.() ??
          Effect.succeed<ReadonlyArray<ProviderSession>>([]),
      ]),
    ]);
    const providerSessions = [...live, ...retained];
    // A retained context keeps its adapter's status (Pi reports closed), so its turn id alone marks a turn in flight.
    const sessionHasInFlightTurn = (session: ProviderSession | undefined) =>
      providerSessionHasInFlightTurn(session) ||
      (session?.activeTurnId != null && retained.includes(session));
    const sessionsWithInFlightTurn = (threadId: ThreadId) =>
      providerSessions.filter(
        (session) => session.threadId === threadId && sessionHasInFlightTurn(session),
      );
    const commandThread = commandReadModel.threads.find(
      (entry) => entry.id === event.payload.threadId,
    );
    const sessionCommandThread = commandReadModel.threads.find(
      (entry) => entry.id === sessionThreadId,
    );
    const currentThread = commandThread ?? thread;
    const hasPendingNonTerminalTurnStart = pendingTurnStarts.some(
      (pendingTurnStart, index) =>
        Option.isSome(pendingTurnStart) &&
        commandReadModel.threads.find((entry) => entry.id === relevantThreadIds[index])?.session
          ?.status !== "error",
    );
    if (
      threadHasInFlightTurn(currentThread) ||
      (sessionCommandThread !== undefined && threadHasInFlightTurn(sessionCommandThread)) ||
      hasPendingNonTerminalTurnStart ||
      sessionsWithInFlightTurn(sessionThreadId).length > 0
    ) {
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail: checkpointRevertActiveTurnDetail(event.payload.threadId),
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    const currentTurnCount = thread.checkpoints.reduce(
      (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
      0,
    );

    if (event.payload.turnCount > currentTurnCount) {
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail: `Checkpoint turn count ${event.payload.turnCount} exceeds current turn count ${currentTurnCount}.`,
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    // Requiring a live session would make revert fail after an idle stop or restart, though checkpoints and the provider binding survive.
    const project = yield* getProjectShell(thread.projectId);
    const checkpointCwd = project
      ? yield* resolveCheckpointCwd({
          threadId: event.payload.threadId,
          thread,
          project,
        })
      : undefined;
    if (!checkpointCwd) {
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail:
          event.payload.scope === "files"
            ? "No git workspace is available for file Undo."
            : "No git workspace is available for this thread's checkpoints.",
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    const checkpointWorkspaceIdentity =
      yield* turnCheckpointCoordinator.resolveWorkspaceIdentity(checkpointCwd);
    for (const peer of commandReadModel.threads) {
      if (relevantThreadIds.includes(peer.id)) continue;
      const providerThread = yield* resolveProviderSessionThread(projectionSnapshotQuery, peer.id);
      const peerThreadId = providerThread?.id ?? peer.id;
      const busyPeerSessions = sessionsWithInFlightTurn(peerThreadId);
      const pendingStart = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
        threadId: peer.id,
      });
      const reportedTurn =
        threadHasInFlightTurn(peer) ||
        (Option.isSome(pendingStart) && peer.session?.status !== "error");
      if (!reportedTurn && busyPeerSessions.length === 0) continue;
      const peerWorkspaceCwd = resolveThreadWorkspaceCwd({
        thread: peer,
        projects: commandReadModel.projects,
      });
      const reportedSession = reportedTurn
        ? providerSessions.find((session) => session.threadId === peerThreadId)
        : undefined;
      const cwdSessions =
        reportedSession === undefined || busyPeerSessions.includes(reportedSession)
          ? busyPeerSessions
          : [...busyPeerSessions, reportedSession];
      const reportedTurnStartsInWorkspace =
        reportedTurn && !live.some((session) => session.threadId === peerThreadId);
      const peerCwds = [
        ...cwdSessions.map((session) => session.cwd ?? peerWorkspaceCwd),
        ...(cwdSessions.length === 0 || reportedTurnStartsInWorkspace ? [peerWorkspaceCwd] : []),
      ];
      const peerIdentities = yield* Effect.forEach(
        peerCwds.filter((peerCwd): peerCwd is string => peerCwd !== undefined),
        (peerCwd) => turnCheckpointCoordinator.resolveWorkspaceIdentity(peerCwd),
      );
      if (!peerIdentities.includes(checkpointWorkspaceIdentity)) continue;
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail:
          "Another thread is working in this workspace. Stop its active turn before undoing changes.",
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    if (event.payload.scope === "files") {
      const isUndoableCheckpoint = (checkpoint: (typeof thread.checkpoints)[number]) =>
        checkpoint.status === "ready" &&
        checkpoint.files.length > 0 &&
        isManagedCheckpointRefForThread(checkpoint.checkpointRef, event.payload.threadId);
      const targetCheckpoint = thread.checkpoints.find(
        (checkpoint) => checkpoint.checkpointTurnCount === event.payload.turnCount,
      );
      if (!targetCheckpoint || !isUndoableCheckpoint(targetCheckpoint)) {
        yield* appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail: `File changes for turn ${event.payload.turnCount} are unavailable or already undone.`,
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }
      const latestUndoableTurnCount = thread.checkpoints.reduce(
        (latest, checkpoint) =>
          isUndoableCheckpoint(checkpoint)
            ? Math.max(latest, checkpoint.checkpointTurnCount)
            : latest,
        0,
      );
      if (targetCheckpoint.checkpointTurnCount !== latestUndoableTurnCount) {
        yield* appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail: "Undo newer file changes before undoing this turn.",
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }

      for (const checkpoint of thread.checkpoints) {
        if (
          checkpoint.checkpointTurnCount <= targetCheckpoint.checkpointTurnCount ||
          !isManagedCheckpointRefForThread(checkpoint.checkpointRef, event.payload.threadId)
        )
          continue;
        const laterStartRef =
          checkpointRefForThreadTurnStartInManagedFamily(
            checkpoint.checkpointRef,
            event.payload.threadId,
            checkpoint.turnId,
          ) ?? checkpointRefForThreadTurnStart(event.payload.threadId, checkpoint.turnId);
        if (
          yield* checkpointStore.hasCheckpointRef({
            cwd: checkpointCwd,
            checkpointRef: laterStartRef,
          })
        )
          continue;
        yield* appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail:
            "File Undo is unavailable because a later turn has no exact initial checkpoint. Revert the thread to this checkpoint instead.",
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }

      const turnStartCheckpointRef =
        checkpointRefForThreadTurnStartInManagedFamily(
          targetCheckpoint.checkpointRef,
          event.payload.threadId,
          targetCheckpoint.turnId,
        ) ?? checkpointRefForThreadTurnStart(event.payload.threadId, targetCheckpoint.turnId);
      const hasTurnStartCheckpoint = yield* checkpointStore.hasCheckpointRef({
        cwd: checkpointCwd,
        checkpointRef: turnStartCheckpointRef,
      });
      const previousCheckpointRef =
        event.payload.turnCount === 1
          ? (checkpointRefForThreadTurnInManagedFamily(
              targetCheckpoint.checkpointRef,
              event.payload.threadId,
              0,
            ) ?? checkpointRefForThreadTurn(event.payload.threadId, 0))
          : thread.checkpoints.find(
              (checkpoint) => checkpoint.checkpointTurnCount === event.payload.turnCount - 1,
            )?.checkpointRef;
      const fromCheckpointRef = hasTurnStartCheckpoint
        ? turnStartCheckpointRef
        : previousCheckpointRef;

      if (!fromCheckpointRef) {
        yield* appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail: `Starting checkpoint for turn ${event.payload.turnCount} is unavailable.`,
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }

      const reversed = yield* checkpointStore.reverseCheckpointDiff({
        cwd: checkpointCwd,
        fromCheckpointRef,
        toCheckpointRef: targetCheckpoint.checkpointRef,
      });
      if (!reversed) {
        yield* appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail: `Filesystem checkpoints for turn ${event.payload.turnCount} are unavailable.`,
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }

      yield* checkpointStore.captureCheckpoint({
        cwd: checkpointCwd,
        checkpointRef: targetCheckpoint.checkpointRef,
      });
      yield* Effect.forEach(
        thread.checkpoints.filter(
          (checkpoint) =>
            checkpoint.checkpointTurnCount > targetCheckpoint.checkpointTurnCount &&
            isManagedCheckpointRefForThread(checkpoint.checkpointRef, event.payload.threadId),
        ),
        (checkpoint) => {
          const laterTurnStartCheckpointRef =
            checkpointRefForThreadTurnStartInManagedFamily(
              checkpoint.checkpointRef,
              event.payload.threadId,
              checkpoint.turnId,
            ) ?? checkpointRefForThreadTurnStart(event.payload.threadId, checkpoint.turnId);
          return Effect.all([
            checkpointStore.copyCheckpointRef({
              cwd: checkpointCwd,
              fromCheckpointRef: targetCheckpoint.checkpointRef,
              toCheckpointRef: checkpoint.checkpointRef,
            }),
            checkpointStore.copyCheckpointRef({
              cwd: checkpointCwd,
              fromCheckpointRef: targetCheckpoint.checkpointRef,
              toCheckpointRef: laterTurnStartCheckpointRef,
            }),
          ]).pipe(Effect.asVoid);
        },
        { discard: true },
      );

      clearWorkspaceIndexCache(checkpointCwd);
      yield* orchestrationEngine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: serverCommandId("checkpoint-files-undone"),
        threadId: event.payload.threadId,
        turnId: targetCheckpoint.turnId,
        completedAt: targetCheckpoint.completedAt,
        checkpointRef: targetCheckpoint.checkpointRef,
        status: targetCheckpoint.status,
        files: [],
        ...(targetCheckpoint.assistantMessageId
          ? { assistantMessageId: targetCheckpoint.assistantMessageId }
          : {}),
        checkpointTurnCount: targetCheckpoint.checkpointTurnCount,
        preserveLatestTurn: true,
        checkpointRevertTurnCount: event.payload.turnCount,
        createdAt: now,
      });
      return;
    }

    const earliestManagedBaselineRef = thread.checkpoints
      .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount)
      .map((checkpoint) =>
        checkpointRefForThreadTurnInManagedFamily(
          checkpoint.checkpointRef,
          event.payload.threadId,
          0,
        ),
      )
      .find((checkpointRef) => checkpointRef !== null);
    const targetCheckpointRef =
      event.payload.turnCount === 0
        ? (earliestManagedBaselineRef ?? checkpointRefForThreadTurn(event.payload.threadId, 0))
        : thread.checkpoints.find(
            (checkpoint) => checkpoint.checkpointTurnCount === event.payload.turnCount,
          )?.checkpointRef;

    if (!targetCheckpointRef) {
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail: `Checkpoint ref for turn ${event.payload.turnCount} is unavailable in read model.`,
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    const missingTargetCheckpointDetail = yield* checkpointStore
      .hasCheckpointRef({
        cwd: checkpointCwd,
        checkpointRef: targetCheckpointRef,
      })
      .pipe(
        Effect.map((exists) =>
          exists
            ? null
            : `Filesystem checkpoint is unavailable for turn ${event.payload.turnCount}.`,
        ),
        Effect.catch((error) =>
          Effect.succeed(
            `Filesystem checkpoint for turn ${event.payload.turnCount} could not be verified: ${error.message}`,
          ),
        ),
      );
    if (missingTargetCheckpointDetail !== null) {
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail: missingTargetCheckpointDetail,
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    // Worktree and provider conversation cannot be committed together, so snapshot the worktree first so failures can restore it.
    const rolledBackTurns = Math.max(0, currentTurnCount - event.payload.turnCount);
    const rescueCheckpointRef = revertRescueCheckpointRef(event.payload.threadId);
    const rescueCaptureFailure = yield* checkpointStore
      .captureCheckpoint({ cwd: checkpointCwd, checkpointRef: rescueCheckpointRef })
      .pipe(
        Effect.as(null),
        Effect.catch((error) =>
          Effect.succeed(
            `The pre-revert workspace snapshot could not be captured, so the revert was refused: ${error.message}`,
          ),
        ),
      );
    if (rescueCaptureFailure !== null) {
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail: rescueCaptureFailure,
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    const discardRescueCheckpoint = checkpointStore
      .deleteCheckpointRefs({ cwd: checkpointCwd, checkpointRefs: [rescueCheckpointRef] })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("checkpoint revert rescue ref cleanup failed", {
            threadId: event.payload.threadId,
            turnCount: event.payload.turnCount,
            rescueCheckpointRef,
            detail: error.message,
          }),
        ),
      );

    const restoreRescueCheckpoint = (rescueRef: CheckpointRef) =>
      checkpointStore.restoreCheckpoint({ cwd: checkpointCwd, checkpointRef: rescueRef }).pipe(
        Effect.map((restored) => (restored ? null : "the rescue snapshot was no longer available")),
        Effect.catch((error) => Effect.succeed(error.message)),
      );

    // restoreCheckpoint looks up the target read-only before writing: `false` proves nothing was touched, a failure may be halfway.
    const restoreOutcome = yield* checkpointStore
      .restoreCheckpoint({
        cwd: checkpointCwd,
        checkpointRef: targetCheckpointRef,
      })
      .pipe(
        Effect.map((restored) =>
          restored ? ({ kind: "restored" } as const) : ({ kind: "unavailable" } as const),
        ),
        Effect.catch((error) => Effect.succeed({ kind: "failed", detail: error.message } as const)),
      );

    if (restoreOutcome.kind === "unavailable") {
      yield* discardRescueCheckpoint;
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail: `Filesystem checkpoint became unavailable for turn ${event.payload.turnCount} during the revert.`,
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    if (restoreOutcome.kind === "failed") {
      const compensationFailure = yield* restoreRescueCheckpoint(rescueCheckpointRef);
      if (compensationFailure === null) {
        clearWorkspaceIndexCache(checkpointCwd);
        yield* discardRescueCheckpoint;
      }
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail:
          compensationFailure === null
            ? `Filesystem restore failed and the workspace was put back: ${restoreOutcome.detail}`
            : `Filesystem restore failed and the workspace could not be put back (${compensationFailure}). The pre-revert snapshot is kept at ${rescueCheckpointRef}. Restore error: ${restoreOutcome.detail}`,
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    clearWorkspaceIndexCache(checkpointCwd);

    if (rolledBackTurns > 0) {
      const conversationRollbackFailure = yield* providerService
        .rollbackConversation({
          threadId: sessionThreadId,
          numTurns: rolledBackTurns,
        })
        .pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
      if (conversationRollbackFailure !== null) {
        const compensationFailure = yield* restoreRescueCheckpoint(rescueCheckpointRef);
        if (compensationFailure === null) {
          clearWorkspaceIndexCache(checkpointCwd);
          yield* discardRescueCheckpoint;
        }
        yield* appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail:
            compensationFailure === null
              ? `Conversation rollback failed and the workspace was put back: ${conversationRollbackFailure}`
              : `Conversation rollback failed and the workspace could not be put back (${compensationFailure}). The pre-revert snapshot is kept at ${rescueCheckpointRef}. Provider error: ${conversationRollbackFailure}`,
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }
    }

    const completionFailure = yield* orchestrationEngine
      .dispatch({
        type: "thread.revert.complete",
        // Stable across retries so the command receipt makes a retry idempotent.
        commandId: CommandId.makeUnsafe(`server:checkpoint-revert-complete:${event.eventId}`),
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        createdAt: now,
      })
      .pipe(
        Effect.retry(
          Schedule.addDelay(Schedule.recurs(REVERT_COMPLETE_MAX_RETRIES), () =>
            Effect.succeed("100 millis"),
          ),
        ),
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
    if (completionFailure !== null) {
      // Both systems already moved, so keep the rescue snapshot, the only way back, and name it in the activity.
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail:
          `${completionFailure} The workspace${rolledBackTurns > 0 ? " and the conversation were" : " was"} already reverted; ` +
          `the pre-revert snapshot is kept at ${rescueCheckpointRef}.`,
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    // Drop refs only after the completion commits; deleting earlier would destroy checkpoints a retry needs.
    const staleCheckpointRefs = thread.checkpoints
      .filter((checkpoint) => checkpoint.checkpointTurnCount > event.payload.turnCount)
      .map((checkpoint) => checkpoint.checkpointRef);

    yield* checkpointStore
      .deleteCheckpointRefs({
        cwd: checkpointCwd,
        checkpointRefs: [...staleCheckpointRefs, rescueCheckpointRef],
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("checkpoint revert ref cleanup failed after completion", {
            threadId: event.payload.threadId,
            turnCount: event.payload.turnCount,
            detail: error.message,
          }),
        ),
      );
  });

  const handleRevertRequested = (
    event: Extract<OrchestrationEvent, { type: "thread.checkpoint-revert-requested" }>,
  ) =>
    Effect.gen(function* () {
      const providerThread = yield* resolveProviderSessionThread(
        projectionSnapshotQuery,
        event.payload.threadId,
      );
      const sessionThreadId = providerThread?.id ?? event.payload.threadId;

      // Bound only lease acquisition (slow git or a turn that never settles can hold it); once held, the revert must complete.
      const leaseAcquired = yield* Deferred.make<void>();
      const leaseReleased = yield* Deferred.make<void>();
      const leaseFiber = yield* Effect.forkChild(
        turnCheckpointCoordinator.withThreadLease(
          sessionThreadId,
          Deferred.succeed(leaseAcquired, undefined).pipe(
            Effect.andThen(Deferred.await(leaseReleased)),
          ),
        ),
        { startImmediately: true },
      );

      const acquired = yield* Deferred.await(leaseAcquired).pipe(
        Effect.timeoutOption(REVERT_LEASE_ACQUIRE_TIMEOUT_MS),
      );
      if (Option.isNone(acquired)) {
        yield* Fiber.interrupt(leaseFiber).pipe(Effect.ignore);
        return yield* new CheckpointInvariantError({
          operation: "thread revert",
          detail: `Undo could not start because another checkpoint operation held this thread for more than ${Math.round(
            REVERT_LEASE_ACQUIRE_TIMEOUT_MS / 1000,
          )}s. Try again in a moment.`,
        });
      }

      return yield* withPinnedWorkspaceLease(
        handleRevertRequestedWithoutLease(event, sessionThreadId),
      ).pipe(
        Effect.ensuring(
          Deferred.succeed(leaseReleased, undefined).pipe(
            Effect.andThen(Fiber.join(leaseFiber)),
            Effect.ignore,
          ),
        ),
      );
    });

  return { handleRevertRequested };
}
