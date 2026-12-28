import {
  MATE_DELEGATION_TERMINAL_STATES,
  MATE_REPORT_ACTIVITY_KIND,
  MATE_REPORT_MESSAGE_PREFIX,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type Mate,
  type MateCardOutcome,
  type MateReportNotice,
  type MateSettings,
  type HubWorkRecord,
  type OrchestrationMessage,
  type OrchestrationThreadShell,
} from "@qooqi/contracts";
import { Cause, Effect, Option, Semaphore } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { stableGatewayDigest } from "../agentGateway/creationUtils.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  MateRepository,
  type MateDelegationRecord,
} from "../persistence/Services/MateRepository.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { QueuedTurnPromotionRepository } from "../persistence/Services/QueuedTurnPromotions.ts";
import { makeHubWorkService } from "../projectAgent/hubWorkService.ts";
import {
  renderDelegationReport,
  summarizeDelegationResult,
  type DelegationReportEntry,
} from "./matePrompts.ts";
import { evaluateDelegationSettlement } from "./delegationSettle.ts";
import { MateServiceError, type MateServiceShape } from "./Services/MateService.ts";
import { isServerMatesEnabled } from "./matesGate.ts";

import {
  USER,
  INTERRUPTIBLE_ITEM_STATES,
  isStoppedRun,
  relevantTo,
  isoNow,
  fail,
  toServiceError,
  toDelegation,
} from "./mateServiceHelpers.ts";
import type { createMateOwnRecaps } from "./mateServiceOwnRecaps.ts";

type MateOwnRecapsApi = Effect.Success<ReturnType<typeof createMateOwnRecaps>>;

export const createMateDelegationLifecycle = (deps: {
  readonly settleLock: Semaphore.Semaphore;
  readonly hubWork: ReturnType<typeof makeHubWorkService>;
  readonly hasMatesAccess: Effect.Effect<boolean>;
  readonly requireAvailable: Effect.Effect<void, MateServiceError>;
  readonly threadShellOption: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<OrchestrationThreadShell>>;
  readonly threadShellOrNull: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationThreadShell | null>;
  readonly activeDelegationsOrEmpty: () => Effect.Effect<readonly MateDelegationRecord[]>;
  readonly onwardDelegationsOf: (
    record: MateDelegationRecord,
  ) => Effect.Effect<readonly MateDelegationRecord[]>;
  readonly workItemOrNull: (taskId: string) => Effect.Effect<HubWorkRecord | null>;
  readonly listItems: (projectId: ProjectId) => Effect.Effect<readonly HubWorkRecord[]>;
  readonly loadMate: (projectId: ProjectId) => Effect.Effect<Mate | null, MateServiceError>;
  readonly publishDelegation: (record: MateDelegationRecord) => Effect.Effect<void>;
  readonly getSettings: () => Effect.Effect<MateSettings, MateServiceError>;
  readonly appendActivity: (input: {
    readonly threadId: ThreadId;
    readonly id: string;
    readonly kind: string;
    readonly summary: string;
    readonly payload: unknown;
    readonly tone?: "info" | "approval" | "error";
    readonly turnId?: TurnId | null;
  }) => Effect.Effect<void, MateServiceError>;
  readonly readPendingTurnStart: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Option.Option<{ readonly messageId: MessageId; readonly requestedAt: string }>
  >;
  readonly awaitPendingTurnStartCleared: (
    threadId: ThreadId,
  ) => Effect.Effect<MessageId | undefined>;
  readonly dispatchTurn: (input: {
    readonly threadId: ThreadId;
    readonly commandId: string;
    readonly messageId: string;
    readonly text: string;
  }) => Effect.Effect<void, MateServiceError>;
  readonly interruptThread: (
    threadId: ThreadId,
    reason: string,
    turnId?: TurnId,
  ) => Effect.Effect<void, MateServiceError>;
  readonly threadMessages: (threadId: ThreadId) => Effect.Effect<readonly OrchestrationMessage[]>;
  readonly isAbandonedDelivery: (
    record: MateDelegationRecord,
    requesterShell: OrchestrationThreadShell | null,
  ) => boolean;
  readonly workerShell: MateOwnRecapsApi["workerShell"];
  readonly taskOutcome: MateOwnRecapsApi["taskOutcome"];
  readonly observedFor: MateOwnRecapsApi["observedFor"];
  readonly resolveCardSilently: (
    threadId: ThreadId,
    cardId: string,
    optionId: string,
    label: string,
    outcome?: MateCardOutcome,
  ) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const {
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
    } = deps;
    const sql = yield* SqlClient.SqlClient;
    const repository = yield* MateRepository;
    const queuedTurnPromotions = yield* QueuedTurnPromotionRepository;
    const snapshotQuery = yield* ProjectionSnapshotQuery;
    const projectionTurns = yield* ProjectionTurnRepository;

    const reportFor = (records: readonly MateDelegationRecord[]) =>
      Effect.gen(function* () {
        const entries: DelegationReportEntry[] = [];
        for (const record of records) {
          const mate = yield* loadMate(record.toMateId).pipe(Effect.orElseSucceed(() => null));
          const tasks = [];
          for (const taskId of record.taskIds) {
            const item = yield* workItemOrNull(taskId);
            if (!item) continue;
            const shell = yield* workerShell(item);
            tasks.push({
              title: item.title,
              state:
                item.state !== "completed" && isStoppedRun(item, shell?.latestTurn)
                  ? "stopped by the user"
                  : item.state === "idle"
                    ? "finished"
                    : item.state,
              resultSummary: yield* taskOutcome(item),
              prUrl: shell?.lastKnownPr?.url ?? null,
              branch: shell?.branch ?? null,
              threadId: item.workerThreadId,
              observed: yield* observedFor(shell),
            });
          }
          entries.push({
            delegationId: record.id,
            mateName: mate?.name ?? "A removed mate",
            state: record.state,
            resultSummary: record.resultSummary,
            tasks,
          });
        }
        return entries;
      });

    const deliverReport = (messageId: string, records: readonly MateDelegationRecord[]) =>
      Effect.gen(function* () {
        const requester = records[0]!;
        const owedRecords = Effect.forEach(records, ({ id }) => repository.getDelegation(id)).pipe(
          Effect.map((current) =>
            current.filter(
              (record): record is MateDelegationRecord =>
                record !== null &&
                record.reportMessageId === messageId &&
                record.reportedAt === null,
            ),
          ),
        );
        const acknowledge = Effect.suspend(() =>
          repository.acknowledgeDelegationReport({ messageId, reportedAt: isoNow() }),
        );
        const shell = yield* snapshotQuery.getThreadShellById(requester.fromThreadId);
        if (Option.isNone(shell)) {
          yield* settleLock.withPermits(1)(acknowledge);
          return;
        }
        const fromMate = yield* loadMate(requester.fromMateId);
        if (fromMate?.status === "paused") return;
        const posted = yield* settleLock.withPermits(1)(
          Effect.gen(function* () {
            const owed = yield* owedRecords;
            if (owed.length === 0) return [];
            const notice: MateReportNotice = {
              messageId,
              delegationIds: owed.map((record) => record.id).toSorted(),
              entries: owed.map((record) => ({
                delegationId: record.id,
                toMateId: record.toMateId,
                state: record.state,
                resultSummary: record.resultSummary,
              })),
              createdAt: isoNow(),
            };
            yield* appendActivity({
              threadId: requester.fromThreadId,
              id: `${messageId}:card`,
              kind: MATE_REPORT_ACTIVITY_KIND,
              summary:
                owed.length === 1
                  ? "Delegated work finished"
                  : `${owed.length} delegations finished`,
              payload: notice,
            });
            if (!fromMate) {
              yield* acknowledge;
              return [];
            }
            return owed;
          }),
        );
        if (posted.length === 0) return;
        const entries = yield* reportFor(posted);
        const expiredMessageId = yield* awaitPendingTurnStartCleared(requester.fromThreadId);
        yield* settleLock.withPermits(1)(
          Effect.gen(function* () {
            const owed = yield* owedRecords;
            if (owed.length === 0) return;
            const pending = yield* readPendingTurnStart(requester.fromThreadId);
            if (Option.isSome(pending) && pending.value.messageId !== expiredMessageId) return;
            const ids = new Set(owed.map((record) => record.id));
            yield* dispatchTurn({
              threadId: requester.fromThreadId,
              commandId: `${messageId}:start`,
              messageId,
              text: renderDelegationReport(entries.filter((entry) => ids.has(entry.delegationId))),
            });
            yield* acknowledge;
          }),
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Mates could not deliver a delegation report", {
            error: error.message,
          }),
        ),
      );

    const assessDelegation = (record: MateDelegationRecord, nowMs: number) =>
      Effect.gen(function* () {
        const shell = yield* threadShellOption(record.toThreadId);
        if (Option.isNone(shell)) return null;
        const turns = yield* projectionTurns
          .listByThreadId({ threadId: record.toThreadId })
          .pipe(Effect.orElseSucceed(() => []));
        const messages = yield* threadMessages(record.toThreadId);
        const items = yield* listItems(record.toMateId);
        const activeOnTarget = (yield* activeDelegationsOrEmpty()).filter(
          (other) =>
            other.id !== record.id &&
            other.toThreadId === record.toThreadId &&
            other.settledAt === null,
        );
        const otherDelegationItems =
          activeOnTarget.length > 0
            ? items.filter((item) =>
                activeOnTarget.some((other) => other.taskIds.includes(item.id)),
              )
            : [];
        const ownTurnIds = new Set(
          turns
            .filter((turn) => turn.pendingMessageId === record.messageId && turn.turnId !== null)
            .map((turn) => turn.turnId!),
        );
        const hasOwnItems =
          record.taskIds.length > 0 ||
          items.some(
            (item) => item.delegationTurnId != null && ownTurnIds.has(item.delegationTurnId),
          );
        const recordStartMs = Date.parse(record.startedAt ?? record.createdAt) || 0;
        const attributable = new Set(
          messages
            .filter((message) => {
              if (message.dispatchOrigin !== "automation") return false;
              const createdMs = Date.parse(message.createdAt) || 0;
              if (createdMs < recordStartMs) return false;
              if (activeOnTarget.length === 0) return true;
              const namesOtherTask = otherDelegationItems.some(
                (item) => message.text.includes(item.id) || message.text.includes(item.title),
              );
              if (namesOtherTask) return false;
              if (!hasOwnItems && otherDelegationItems.length > 0) return false;
              return true;
            })
            .map((message) => message.id as string),
        );
        const onward = yield* onwardDelegationsOf(record);
        const result = evaluateDelegationSettlement({
          messageId: record.messageId,
          turns: turns.map((turn) => ({
            turnId: turn.turnId,
            pendingMessageId: turn.pendingMessageId,
            state: turn.state,
            requestedAt: turn.requestedAt,
            completedAt: turn.completedAt,
            assistantMessageId: turn.assistantMessageId,
          })),
          attributableMessageIds: attributable,
          items: items
            .filter((item) => item.sourceThreadId === record.toThreadId)
            .map((item) => ({
              id: item.id,
              state: item.state,
              delegationTurnId: item.delegationTurnId ?? null,
              updatedAt: item.updatedAt,
            })),
          onward: onward
            .filter((child) => child.id !== record.id)
            .map((child) => ({
              fromTurnId: child.fromTurnId,
              reportMessageId: child.reportMessageId,
              reportedAt: child.reportedAt,
            })),
          sessionActiveTurnId: shell.value.session?.activeTurnId ?? null,
          nowMs,
        });
        return { shell: shell.value, messages, items, result };
      });

    const requesterShellOf = (record: MateDelegationRecord) =>
      threadShellOrNull(record.fromThreadId);

    const saveAndPublishDelegation = (record: MateDelegationRecord) =>
      Effect.gen(function* () {
        yield* repository.saveDelegation(record);
        yield* publishDelegation(record);
      });

    const settleOne = (record: MateDelegationRecord, nowMs: number) =>
      Effect.gen(function* () {
        if (record.state === "awaiting-start" || MATE_DELEGATION_TERMINAL_STATES.has(record.state))
          return record;
        if (isAbandonedDelivery(record, yield* requesterShellOf(record))) {
          const at = isoNow();
          const failed: MateDelegationRecord = {
            ...record,
            state: "failed",
            resultSummary: "The hand-off could not be started.",
            settledAt: at,
            reportedAt: at,
            updatedAt: at,
          };
          yield* saveAndPublishDelegation(failed);
          return failed;
        }
        const assessed = yield* assessDelegation(record, nowMs);
        if (assessed === null) {
          const failed: MateDelegationRecord = {
            ...record,
            state: "failed",
            resultSummary: "The mate's thread no longer exists.",
            settledAt: isoNow(),
            updatedAt: isoNow(),
          };
          yield* saveAndPublishDelegation(failed);
          return failed;
        }
        const { messages, items, result } = assessed;
        const state: MateDelegationRecord["state"] =
          result.state === "settled" ? (result.outcome ?? "completed") : result.state;
        const taskIds = result.itemIds.length > 0 ? result.itemIds : record.taskIds;
        if (state === record.state && taskIds.join() === record.taskIds.join()) return record;
        const lastReplyMessage = result.lastAssistantMessageId
          ? messages.find((message) => message.id === result.lastAssistantMessageId)
          : undefined;
        const settled = result.state === "settled";
        const tasks = items.filter((item) => taskIds.includes(item.id));
        const next: MateDelegationRecord = {
          ...record,
          state,
          taskIds,
          resultSummary: settled
            ? summarizeDelegationResult({
                lastReply: lastReplyMessage?.text ?? null,
                lastReplyAt: lastReplyMessage?.createdAt ?? null,
                tasksEndedAt:
                  tasks.length > 0
                    ? tasks.reduce(
                        (latest, item) => (item.updatedAt > latest ? item.updatedAt : latest),
                        tasks[0]!.updatedAt,
                      )
                    : null,
                taskSummaries: yield* Effect.forEach(tasks, (item) =>
                  Effect.all([taskOutcome(item), workerShell(item)]).pipe(
                    Effect.map(
                      ([outcome, shell]) =>
                        `${item.title}${shell?.branch ? ` (branch ${shell.branch})` : ""}: ${outcome ?? item.state}`,
                    ),
                  ),
                ),
              })
            : record.resultSummary,
          settledAt: settled ? isoNow() : null,
          updatedAt: isoNow(),
        };
        yield* saveAndPublishDelegation(next);
        return next;
      });

    /** Qooqi Pro check comes after the relevance check and outside settleLock so a slow Account API never blocks Stop or cancel. */
    const evaluateDelegations: MateServiceShape["evaluateDelegations"] = (reason) =>
      Effect.gen(function* () {
        if (!isServerMatesEnabled()) return;
        const pending = yield* repository.listActiveDelegations();
        if (relevantTo(pending, reason.threadId).length === 0) return;
        const entitled = yield* hasMatesAccess;
        const reportsToDeliver = new Map<string, readonly MateDelegationRecord[]>();
        // Claim all fresh groups before giving another sweep a chance to regroup them.
        const stageReport = Effect.fnUntraced(function* (records: readonly MateDelegationRecord[]) {
          const ids = records.map((record) => record.id).toSorted();
          const messageId = `${MATE_REPORT_MESSAGE_PREFIX}${stableGatewayDigest({ ids }, 24)}`;
          yield* repository.stageDelegationReport({ delegationIds: ids, messageId });
          reportsToDeliver.set(messageId, records);
        });
        yield* settleLock.withPermits(1)(
          Effect.gen(function* () {
            const active = yield* repository.listActiveDelegations();
            if (active.length === 0) return;
            const nowMs = Date.now();
            const relevant = relevantTo(active, reason.threadId);
            const updated = new Map<string, MateDelegationRecord>();
            for (const record of relevant) {
              const next = yield* settleOne(record, nowMs).pipe(
                Effect.catch(() => Effect.succeed(record)),
              );
              updated.set(next.id, next);
            }
            if (!entitled) return;
            const settings = yield* getSettings().pipe(Effect.orElseSucceed(() => null));
            const all = active.map((record) => updated.get(record.id) ?? record);
            const owed = all.filter(
              (record) => record.settledAt !== null && record.reportedAt === null,
            );
            const groups = new Map<string, MateDelegationRecord[]>();
            const staged = new Map<string, MateDelegationRecord[]>();
            for (const record of owed) {
              if (record.reportMessageId !== null) {
                const key = record.reportMessageId;
                staged.set(key, [...(staged.get(key) ?? []), record]);
              } else {
                const key = settings?.recapMode === "task" ? record.id : record.requestId;
                groups.set(key, [...(groups.get(key) ?? []), record]);
              }
            }
            for (const [messageId, records] of staged) {
              reportsToDeliver.set(messageId, records);
            }
            for (const [key, records] of groups) {
              if (settings?.recapMode !== "task") {
                const siblings = yield* repository.listDelegationsByRequest(key);
                const fresh = siblings.map((sibling) => updated.get(sibling.id) ?? sibling);
                const requesterShell = yield* requesterShellOf(records[0]!);
                const allSettled = fresh.every(
                  (sibling) =>
                    sibling.settledAt !== null || isAbandonedDelivery(sibling, requesterShell),
                );
                const now = allSettled
                  ? records
                  : records.filter((record) => record.state === "failed");
                if (now.length > 0) yield* stageReport(now);
                continue;
              }
              yield* stageReport(records);
            }
          }),
        );
        // Deliver reports outside `settleLock` so slow pending-turn waits never stall other mates'
        // hand-offs, cancellations, or Stop actions; report delivery is idempotent via messageId.
        for (const [messageId, records] of reportsToDeliver) {
          yield* deliverReport(messageId, records);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Mates delegation evaluation failed", { cause: Cause.pretty(cause) }),
        ),
      );

    const endDelegation = (
      record: MateDelegationRecord,
      end:
        | { readonly state: "cancelled" }
        | { readonly state: "failed"; readonly resultSummary: string },
      visited: Set<string> = new Set(),
      options: { readonly cascade: boolean } = { cascade: true },
    ): Effect.Effect<MateDelegationRecord, MateServiceError> =>
      Effect.gen(function* () {
        if (visited.has(record.id)) return record;
        const { next, assessedTurnIds, activeTurnId } = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const now = isoNow();
              const assessed =
                record.state === "awaiting-start"
                  ? null
                  : yield* assessDelegation(record, Date.now());
              const assessedTurnIds = assessed?.result.turnIds ?? [];
              const active = assessed?.shell.session?.activeTurnId ?? null;
              const activeTurnId =
                active !== null && assessedTurnIds.includes(active) ? active : null;
              if (record.state !== "awaiting-start") {
                const target = { threadId: record.toThreadId, messageId: record.messageId };
                yield* queuedTurnPromotions.cancelMessage({ ...target, updatedAt: now });
                const promoting = yield* queuedTurnPromotions.hasPendingMessage(target);
                const pending = yield* projectionTurns.getPendingTurnStartByThreadId(target);
                if (
                  promoting ||
                  (activeTurnId === null &&
                    Option.isSome(pending) &&
                    pending.value.messageId === record.messageId)
                ) {
                  return yield* Effect.fail(
                    fail(
                      "This hand-off is starting. Stop it again once its turn opens.",
                      "conflict",
                    ),
                  );
                }
              }
              const next: MateDelegationRecord = {
                ...record,
                state: end.state,
                taskIds: [...new Set([...record.taskIds, ...(assessed?.result.itemIds ?? [])])],
                resultSummary: end.state === "failed" ? end.resultSummary : record.resultSummary,
                settledAt: now,
                reportedAt: end.state === "cancelled" ? now : null,
                updatedAt: now,
              };
              // Serialize the terminal marker with queue cancellation. A late queue insert
              // also checks this marker, so neither order can revive the hand-off.
              if (activeTurnId === null) yield* repository.saveDelegation(next);
              return { next, assessedTurnIds, activeTurnId };
            }),
          )
          .pipe(Effect.mapError(toServiceError("Could not end the delegation.")));
        if (activeTurnId !== null) {
          // Dispatch outside the SQLite transaction: the engine commits on its own fiber.
          // Leave the delegation open when admission fails so Stop can be retried.
          yield* interruptThread(record.toThreadId, "cancel-delegation", activeTurnId).pipe(
            Effect.andThen(
              repository
                .saveDelegation(next)
                .pipe(Effect.mapError(toServiceError("Could not save the delegation."))),
            ),
            Effect.uninterruptible,
          );
        }
        visited.add(record.id);
        if (record.state !== "awaiting-start") {
          for (const taskId of next.taskIds) {
            const item = yield* workItemOrNull(taskId);
            if (!item) continue;
            if (item.workerThreadId && INTERRUPTIBLE_ITEM_STATES.has(item.state)) {
              yield* interruptThread(item.workerThreadId, "cancel-delegation").pipe(
                Effect.catch(() => Effect.void),
              );
            } else if (item.state === "queued") {
              yield* hubWork
                .cancel({ workItemId: item.id, queuedOnly: true }, USER)
                .pipe(Effect.catch(() => Effect.void));
            }
          }
        }
        if (end.state === "cancelled" && options.cascade) {
          const onward = yield* onwardDelegationsOf(record);
          for (const child of onward) {
            if (
              child.id === record.id ||
              visited.has(child.id) ||
              MATE_DELEGATION_TERMINAL_STATES.has(child.state)
            ) {
              continue;
            }
            // A child without fromTurnId falls back to chain position (same root, one hop deeper); deeper ones came from another branch.
            const belongsToChain =
              child.fromTurnId !== null
                ? assessedTurnIds.includes(child.fromTurnId)
                : child.rootId === record.rootId && child.depth === record.depth + 1;
            if (!belongsToChain) continue;
            yield* endDelegation(child, { state: "cancelled" }, visited).pipe(
              Effect.catch(() => Effect.void),
            );
          }
        }
        if (record.state === "awaiting-start") {
          yield* resolveCardSilently(
            record.toThreadId,
            `mates:card:start:${record.id}`,
            "not-now",
            "Not now",
          );
        }
        yield* publishDelegation(next);
        return next;
      });

    const cancelDelegation: MateServiceShape["cancelDelegation"] = (input) =>
      Effect.gen(function* () {
        yield* requireAvailable;
        return yield* settleLock.withPermits(1)(
          Effect.gen(function* () {
            const record = yield* repository
              .getDelegation(input.delegationId)
              .pipe(Effect.mapError(toServiceError("Could not load the delegation.")));
            if (!record) return yield* Effect.fail(fail("Delegation was not found.", "not-found"));
            if (MATE_DELEGATION_TERMINAL_STATES.has(record.state)) return toDelegation(record);
            return toDelegation(yield* endDelegation(record, { state: "cancelled" }));
          }),
        );
      });

    return {
      evaluateDelegations,
      endDelegation,
      cancelDelegation,
    };
  });
