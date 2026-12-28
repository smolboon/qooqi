import {
  MATE_DELEGATION_MESSAGE_PREFIX,
  MATE_SELF_STEPS_PER_REQUEST,
  MATE_REPORT_MESSAGE_PREFIX,
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type Mate,
  type MateSettings,
  type HubWorkRecord,
  type HubWorkSourceMessage,
  type OrchestrationMessage,
  type OrchestrationThreadShell,
  type ProjectAgentConfig,
} from "@qooqi/contracts";
import { threadMentionPathForThreadId } from "@qooqi/shared/threadMentions";
import { userStoppedTurnId } from "@qooqi/shared/turnStopActivity";
import { Duration, Effect, Option } from "effect";
import { humanMessageSteeredIntoTurn, isHumanMessage } from "../agentGateway/hubWorkSource.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  MateRepository,
  type MateDelegationRecord,
} from "../persistence/Services/MateRepository.ts";
import { HubWorkRepository } from "../persistence/Services/HubWorkRepository.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { PullRequestService } from "../pullRequests/Services/PullRequestService.ts";
import {
  describeObservedTask,
  renderOwnTaskFallback,
  type FinishedWorkGroup,
  type ObservedTask,
  type OwnTaskFallbackTask,
} from "./matePrompts.ts";
import {
  evaluateOwnTaskRecap,
  OWN_RECAP_MESSAGE_PREFIX,
  OWN_TASK_RECAP_MAX_AGE_MS,
  type OwnRecapGroup,
} from "./ownTaskRecap.ts";
import { summarizeChecks } from "./mergeProof.ts";
import { MateServiceError, type MateServiceShape } from "./Services/MateService.ts";

import {
  OBSERVED_CHECKS_TIMEOUT_MS,
  isStoppedRun,
  SETTLED_TURN_STOPS_MAX,
  isoNow,
  repositoryFromPrUrl,
  ownSourceOf,
} from "./mateServiceHelpers.ts";

export const createMateOwnRecaps = (deps: {
  readonly threadShellOrNull: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationThreadShell | null>;
  readonly configOption: (projectId: ProjectId) => Effect.Effect<Option.Option<ProjectAgentConfig>>;
  readonly listItems: (projectId: ProjectId) => Effect.Effect<readonly HubWorkRecord[]>;
  readonly publishMateSpoke: (projectId: ProjectId, at: string) => Effect.Effect<void>;
  readonly getSettings: () => Effect.Effect<MateSettings, MateServiceError>;
  readonly threadMessages: (threadId: ThreadId) => Effect.Effect<readonly OrchestrationMessage[]>;
  readonly mateForThread: (threadId: ThreadId) => Effect.Effect<Mate | null, MateServiceError>;
}) =>
  Effect.gen(function* () {
    const {
      threadShellOrNull,
      configOption,
      listItems,
      publishMateSpoke,
      getSettings,
      threadMessages,
      mateForThread,
    } = deps;
    const repository = yield* MateRepository;
    const hubWorkRepository = yield* HubWorkRepository;
    const snapshotQuery = yield* ProjectionSnapshotQuery;
    const projectionTurns = yield* ProjectionTurnRepository;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const pullRequests = yield* Effect.serviceOption(PullRequestService);

    const workerShell = (item: HubWorkRecord) =>
      item.workerThreadId ? threadShellOrNull(item.workerThreadId) : Effect.succeed(null);

    const taskOutcome = (item: HubWorkRecord) =>
      Effect.gen(function* () {
        if (item.resultSummary?.trim()) return item.resultSummary.trim();
        if (!item.workerThreadId) return null;
        const reply = (yield* threadMessages(item.workerThreadId)).findLast(
          (message) => message.role === "assistant" && message.text.trim().length > 0,
        );
        return reply ? reply.text.trim().slice(0, 1_200) : null;
      });

    const shipNotes = new Map<string, string>();

    const checksFor = (
      shell: OrchestrationThreadShell | null,
      timeoutMs: number = OBSERVED_CHECKS_TIMEOUT_MS,
    ) =>
      Effect.gen(function* () {
        const pr = shell?.lastKnownPr;
        if (!shell || !pr || pr.state !== "open" || Option.isNone(pullRequests)) return null;
        const repository = repositoryFromPrUrl(pr.url);
        if (!repository) return null;
        const detail = yield* pullRequests.value
          .detail({ projectId: shell.projectId, repository, number: pr.number })
          .pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
        return Option.isSome(detail) ? summarizeChecks(detail.value.checks) : null;
      }).pipe(Effect.orElseSucceed(() => null));

    const observedOf = (shell: OrchestrationThreadShell | null, checks: ObservedTask["checks"]) =>
      shell
        ? describeObservedTask({
            pr: shell.lastKnownPr ?? null,
            checks: checks ?? null,
            branch: shell.branch ?? null,
            lastTurnState: shell.latestTurn?.state ?? null,
            lastError: shell.session?.lastError ?? null,
            prNote: shipNotes.get(shell.id) ?? null,
            usageLimit: shell.usageLimitRecovery ?? null,
          })
        : null;

    const observedFor = (shell: OrchestrationThreadShell | null) =>
      checksFor(shell).pipe(Effect.map((checks) => observedOf(shell, checks)));

    const isSelfStartedTurn = (
      pendingMessageId: string | null,
      messagesById: ReadonlyMap<string, OrchestrationMessage>,
    ) => {
      if (pendingMessageId === null) return false;
      if (pendingMessageId.startsWith(MATE_DELEGATION_MESSAGE_PREFIX)) return false;
      if (pendingMessageId.startsWith(MATE_REPORT_MESSAGE_PREFIX)) return true;
      const message = messagesById.get(pendingMessageId);
      return message !== undefined && !isHumanMessage(message);
    };

    const selfStepsTaken = (input: {
      readonly mate: Mate;
      readonly sourceMessageIds: ReadonlySet<string>;
      readonly excludeTurnId: string | null;
      readonly turns: readonly {
        readonly turnId: string | null;
        readonly pendingMessageId: string | null;
      }[];
      readonly messagesById: ReadonlyMap<string, OrchestrationMessage>;
    }) =>
      Effect.gen(function* () {
        if (input.sourceMessageIds.size === 0) return 0;
        const pendingByTurn = new Map(
          input.turns.flatMap((turn) =>
            turn.turnId === null ? [] : [[turn.turnId, turn.pendingMessageId] as const],
          ),
        );
        const overlaps = (sources: readonly HubWorkSourceMessage[]) =>
          sources.some((source) => input.sourceMessageIds.has(source.messageId));
        const turnIds = new Set<string>();
        for (const item of yield* listItems(input.mate.id)) {
          const turnId = item.delegationTurnId ?? null;
          if (turnId === null || item.sourceThreadId !== input.mate.threadId) continue;
          if (overlaps(item.sourceMessages)) turnIds.add(turnId);
        }
        const oldest = Math.min(
          ...[...input.sourceMessageIds].map(
            (id) => Date.parse(input.messagesById.get(id)?.createdAt ?? "") || 0,
          ),
        );
        const handedOn = yield* repository
          .listDelegationsFromThread({
            fromThreadId: input.mate.threadId,
            since: new Date(Math.max(0, oldest - 1_000)).toISOString(),
          })
          .pipe(Effect.orElseSucceed(() => [] as readonly MateDelegationRecord[]));
        for (const record of handedOn) {
          if (record.fromTurnId !== null && overlaps(record.sourceMessages)) {
            turnIds.add(record.fromTurnId);
          }
        }
        let taken = 0;
        for (const turnId of turnIds) {
          if (turnId === input.excludeTurnId) continue;
          if (isSelfStartedTurn(pendingByTurn.get(turnId) ?? null, input.messagesById)) taken += 1;
        }
        return taken;
      });

    const selfStartRefusal: MateServiceShape["selfStartRefusal"] = (input) =>
      Effect.gen(function* () {
        if (input.callerTurnId === null || input.sourceMessageIds.length === 0) return null;
        const mate = yield* mateForThread(input.callerThreadId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (!mate) return null;
        const turns = yield* projectionTurns
          .listByThreadId({ threadId: mate.threadId })
          .pipe(Effect.orElseSucceed(() => []));
        const messagesById = new Map(
          (yield* threadMessages(mate.threadId)).map((message) => [message.id as string, message]),
        );
        const caller = turns.find((turn) => turn.turnId === input.callerTurnId);
        if (!caller || !isSelfStartedTurn(caller.pendingMessageId, messagesById)) return null;
        const taken = yield* selfStepsTaken({
          mate,
          sourceMessageIds: new Set(input.sourceMessageIds),
          excludeTurnId: input.callerTurnId,
          turns,
          messagesById,
        });
        if (taken < MATE_SELF_STEPS_PER_REQUEST) return null;
        return `You already started ${MATE_SELF_STEPS_PER_REQUEST} steps on your own for this request. Tell the user what is done and what is left, and ask before starting more.`;
      }).pipe(Effect.orElseSucceed(() => null));

    /** Remembered per interrupted turn; a Stop is projected before the turn ends, so the answer holds until it ends again later. */
    const settledTurnStops = new Map<string, { endedAt: string; stoppedAt: string | null }>();
    const rememberSettledTurnStop = (key: string, endedAt: string, stoppedAt: string | null) => {
      settledTurnStops.delete(key);
      settledTurnStops.set(key, { endedAt, stoppedAt });
      if (settledTurnStops.size > SETTLED_TURN_STOPS_MAX) {
        const oldest = settledTurnStops.keys().next();
        if (!oldest.done) settledTurnStops.delete(oldest.value);
      }
    };

    const userStoppedTurns = (threadId: ThreadId, turns: ReadonlyMap<string, string | null>) =>
      Effect.gen(function* () {
        const stopped = new Map<string, string>();
        const unread = new Map<string, string | null>();
        for (const [turnId, endedAt] of turns) {
          const key = `${threadId}\u0000${turnId}`;
          const known = settledTurnStops.get(key);
          if (known === undefined || endedAt === null || known.endedAt !== endedAt) {
            unread.set(turnId, endedAt);
            continue;
          }
          rememberSettledTurnStop(key, known.endedAt, known.stoppedAt);
          if (known.stoppedAt !== null) stopped.set(turnId, known.stoppedAt);
        }
        if (unread.size === 0) return stopped;
        const detail = yield* snapshotQuery
          .getThreadDetailById(threadId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(detail)) return stopped;
        const found = new Map<string, string>();
        for (const activity of detail.value.activities) {
          const turnId = userStoppedTurnId(activity);
          if (turnId !== null && unread.has(turnId) && !found.has(turnId)) {
            found.set(turnId, activity.createdAt);
          }
        }
        for (const [turnId, endedAt] of unread) {
          const stoppedAt = found.get(turnId) ?? null;
          if (endedAt !== null) {
            rememberSettledTurnStop(`${threadId}\u0000${turnId}`, endedAt, stoppedAt);
          }
          if (stoppedAt !== null) stopped.set(turnId, stoppedAt);
        }
        return stopped;
      });

    /** Leaves updatedAt alone because the recap's age and the merge card read it. */
    const settleOwnRecap = (itemId: string, at: string) =>
      Effect.gen(function* () {
        for (let tries = 0; tries < 3; tries += 1) {
          const latest = yield* hubWorkRepository.get(itemId);
          if (!latest || (latest.recapSettledAt !== undefined && latest.recapSettledAt >= at))
            return;
          const saved = yield* hubWorkRepository
            .save({
              record: { ...latest, recapSettledAt: at, revision: latest.revision + 1 },
              expectedRevision: latest.revision,
            })
            .pipe(
              Effect.as(true),
              Effect.catchIf(
                (error) => error.code === "conflict",
                () => Effect.succeed(false),
              ),
            );
          if (saved) return;
        }
        yield* Effect.logWarning("mates.own_task_recap.settle_conflict", { itemId });
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("mates.own_task_recap.settle_failed", { itemId, error: error.message }),
        ),
      );

    const stoppedOwnItems = (
      items: readonly HubWorkRecord[],
      workers: ReadonlyMap<ThreadId, OrchestrationThreadShell>,
    ) =>
      Effect.gen(function* () {
        const stopped = new Set<string>();
        for (const item of items) {
          const stoppedInChat = item.state === "idle" || item.state === "failed";
          if (item.recapSettledAt === undefined && !stoppedInChat) continue;
          const latest = item.workerThreadId ? workers.get(item.workerThreadId)?.latestTurn : null;
          if (isStoppedRun(item, latest)) {
            stopped.add(item.id);
            continue;
          }
          if (!stoppedInChat || latest?.state !== "interrupted" || item.workerThreadId === null) {
            continue;
          }
          const stoppedAt = (yield* userStoppedTurns(
            item.workerThreadId,
            new Map([[latest.turnId, latest.completedAt]]),
          )).get(latest.turnId);
          if (stoppedAt === undefined) continue;
          stopped.add(item.id);
          yield* settleOwnRecap(item.id, stoppedAt);
        }
        return stopped;
      });

    const evaluateOwnRecapGroups = (mate: Mate, nowMs: number) =>
      Effect.gen(function* () {
        const items = (yield* listItems(mate.id)).filter(
          (item) => item.sourceThreadId === mate.threadId && ownSourceOf(mate, item) !== null,
        );
        if (items.length === 0) return null;
        const settings = yield* getSettings().pipe(Effect.orElseSucceed(() => null));
        const recapMode = settings?.recapMode ?? "request";
        const groupKey = (item: HubWorkRecord) =>
          recapMode === "task" ? item.id : ownSourceOf(mate, item)!.messageId;
        const recentGroups = new Set(
          items
            .filter(
              (item) =>
                (item.state === "idle" || item.state === "completed" || item.state === "failed") &&
                nowMs - (Date.parse(item.updatedAt) || 0) <= OWN_TASK_RECAP_MAX_AGE_MS,
            )
            .map(groupKey),
        );
        if (recentGroups.size === 0) return null;
        const recapItems = items.filter(
          (item) => item.state !== "cancelled" && recentGroups.has(groupKey(item)),
        );
        const turns = yield* projectionTurns
          .listByThreadId({ threadId: mate.threadId })
          .pipe(Effect.orElseSucceed(() => []));
        const messages = yield* threadMessages(mate.threadId);
        const messagesById = new Map(messages.map((message) => [message.id as string, message]));
        const workerIds = recapItems.flatMap((item) =>
          item.workerThreadId ? [item.workerThreadId] : [],
        );
        const workerShells =
          workerIds.length > 0
            ? yield* snapshotQuery
                .getThreadShellsByIds(workerIds)
                .pipe(Effect.orElseSucceed(() => null))
            : [];
        if (!workerShells) return null;
        const workers = new Map(workerShells.map((shell) => [shell.id, shell]));
        const stopped = yield* stoppedOwnItems(recapItems, workers);
        const config = yield* configOption(mate.id);
        const wakeId = Option.getOrNull(config)?.automationId;
        const stoppedRecapTurns = yield* userStoppedTurns(
          mate.threadId,
          new Map(
            turns.flatMap((turn) =>
              turn.turnId !== null &&
              turn.state === "interrupted" &&
              turn.pendingMessageId?.startsWith(OWN_RECAP_MESSAGE_PREFIX) === true
                ? [[turn.turnId, turn.completedAt] as const]
                : [],
            ),
          ),
        );
        const groups = evaluateOwnTaskRecap({
          items: recapItems.map((item) => {
            const worker = item.workerThreadId ? workers.get(item.workerThreadId) : undefined;
            const latest = worker?.latestTurn;
            return {
              id: item.id,
              title: item.title,
              state: item.state,
              delegationTurnId: item.delegationTurnId ?? null,
              updatedAt: item.updatedAt,
              sourceMessageId: ownSourceOf(mate, item)?.messageId ?? null,
              admittedAt: item.admittedAt ?? null,
              workerCompletion: latest?.completedAt
                ? { turnId: latest.turnId, at: latest.completedAt }
                : null,
              outcomeLinks: [
                ...(item.workerThreadId ? [threadMentionPathForThreadId(item.workerThreadId)] : []),
                ...(worker?.lastKnownPr ? [worker.lastKnownPr.url] : []),
              ],
              stopped: stopped.has(item.id),
            };
          }),
          turns: turns.map((turn) => {
            const pending = turn.pendingMessageId ? messagesById.get(turn.pendingMessageId) : null;
            return {
              turnId: turn.turnId,
              pendingMessageId: turn.pendingMessageId,
              state: turn.state,
              requestedAt: turn.requestedAt,
              stoppedByUser: turn.turnId !== null && stoppedRecapTurns.has(turn.turnId),
              hubWake:
                !!wakeId &&
                pending?.dispatchOrigin === "automation" &&
                pending.text.split("\n", 2)[1] === `Automation ID: ${wakeId}` &&
                turn.turnId !== null &&
                !humanMessageSteeredIntoTurn(messages, { ...turn, turnId: turn.turnId }),
            };
          }),
          messages: messages.map((message) => ({
            id: message.id,
            role: message.role,
            text: message.text,
            turnId: message.turnId,
            createdAt: message.createdAt,
            streaming: message.streaming,
          })),
          delegatedTurnIds: new Set(
            turns.flatMap((turn) =>
              turn.turnId !== null &&
              turn.pendingMessageId?.startsWith(MATE_DELEGATION_MESSAGE_PREFIX) === true
                ? [turn.turnId]
                : [],
            ),
          ),
          recapMode,
          sessionActiveTurnId:
            (yield* threadShellOrNull(mate.threadId))?.session?.activeTurnId ?? null,
          nowMs,
        });
        return { groups, items, turns, messagesById };
      });

    const ownTaskRecaps = (
      mate: Mate,
      nowMs: number,
      options?: {
        readonly actionableOnly?: boolean;
        readonly checksTimeoutMs?: number;
      },
    ) =>
      Effect.gen(function* () {
        const evaluated = yield* evaluateOwnRecapGroups(mate, nowMs);
        if (evaluated === null) return [] as const;
        const { groups, items, turns, messagesById } = evaluated;
        const itemsById = new Map(items.map((item) => [item.id, item]));
        const result: {
          readonly group: OwnRecapGroup;
          readonly note: FinishedWorkGroup;
          readonly fallback: readonly OwnTaskFallbackTask[];
        }[] = [];
        for (const group of groups) {
          if (group.spoken || group.declined) continue;
          let failedStart = false;
          if (options?.actionableOnly && !group.due && !group.fallbackDue) {
            // A provider that failed to initialize can leave its projection pending with no
            // turn ID. Match only this exact recap attempt and the failure at its request time.
            if (!group.mustSpeak || !group.pendingStartAt) continue;
            const detail = yield* snapshotQuery.getThreadDetailById(mate.threadId);
            failedStart =
              Option.isSome(detail) &&
              detail.value.activities.some(
                (activity) =>
                  activity.kind === "provider.turn.start.failed" &&
                  activity.turnId == null &&
                  activity.createdAt === group.pendingStartAt,
              );
            if (!failedStart) continue;
          }
          const ended = [];
          const fallback: OwnTaskFallbackTask[] = [];
          for (const entry of group.ended) {
            const item = itemsById.get(entry.id);
            if (!item) continue;
            const shell = yield* workerShell(item);
            const checks = yield* checksFor(shell, options?.checksTimeoutMs);
            ended.push({
              title: item.title,
              state: item.state === "idle" ? "finished" : item.state,
              resultSummary: yield* taskOutcome(item),
              threadId: item.workerThreadId,
              observed: observedOf(shell, checks),
            });
            const pr = shell?.lastKnownPr ?? null;
            fallback.push({
              title: item.title,
              failed: item.state === "failed",
              pr: pr ? { number: pr.number, url: pr.url, state: pr.state } : null,
              checks,
              branch: shell?.branch ?? null,
              error: shell?.session?.lastError ?? null,
            });
          }
          const source = group.sourceMessageId
            ? (messagesById.get(group.sourceMessageId) ?? null)
            : null;
          const taken = group.sourceMessageId
            ? yield* selfStepsTaken({
                mate,
                sourceMessageIds: new Set([group.sourceMessageId]),
                excludeTurnId: null,
                turns,
                messagesById,
              })
            : 0;
          result.push({
            group: failedStart ? { ...group, fallbackDue: true } : group,
            note: {
              sourceMessageId: group.sourceMessageId,
              requestText: source?.text ?? null,
              ended,
              stillRunning: group.open.map((item) => item.title),
              mustSpeak: group.mustSpeak,
              stepsLeft: Math.max(0, MATE_SELF_STEPS_PER_REQUEST - taken),
            },
            fallback,
          });
        }
        return result;
      });

    const writeObservedReply = (mate: Mate, messageId: string, text: string) =>
      Effect.gen(function* () {
        const at = isoNow();
        yield* orchestrationEngine
          .dispatch({
            type: "thread.messages.import",
            commandId: CommandId.makeUnsafe(`${messageId}:import`),
            threadId: mate.threadId,
            messages: [
              {
                messageId: MessageId.makeUnsafe(messageId),
                role: "assistant",
                text,
                createdAt: at,
                updatedAt: at,
              },
            ],
            createdAt: at,
          })
          .pipe(
            Effect.asVoid,
            Effect.catchTag("OrchestrationCommandIdentityCollisionError", () => Effect.void),
          );
        yield* publishMateSpoke(mate.id, at);
      });

    // Some providers end a turn immediately on denial, leaving only the progress message.
    // Never run the operation again. Only inspect the transcript after a real denial on this chat.
    const declinedTurns = new Map<ThreadId, TurnId>();
    const reportUnansweredDenial = (mate: Mate) =>
      Effect.gen(function* () {
        const turnId = declinedTurns.get(mate.threadId);
        if (!turnId) return;
        const shell = yield* threadShellOrNull(mate.threadId);
        const latest = shell?.latestTurn;
        if (
          !shell ||
          (latest?.turnId === turnId && (latest.state === "running" || shell.session?.activeTurnId))
        )
          return;
        if (declinedTurns.get(mate.threadId) !== turnId) return;
        declinedTurns.delete(mate.threadId);
        if (latest?.turnId !== turnId || latest.state !== "completed") return;
        const detail = yield* snapshotQuery.getThreadDetailById(mate.threadId);
        if (Option.isNone(detail)) return;
        const { activities, messages } = detail.value;
        const source = messages.find((message) => message.id === latest.pendingMessageId);
        if (!source || !isHumanMessage(source)) return;
        const denied = activities.findLast(
          (activity) =>
            activity.turnId === turnId &&
            activity.kind === "approval.resolved" &&
            (activity.payload as { decision?: unknown } | null)?.decision === "decline",
        );
        const lastTool = activities.findLast(
          (activity) => activity.turnId === turnId && activity.kind.startsWith("tool."),
        );
        if (
          !denied ||
          lastTool?.kind !== "tool.completed" ||
          (lastTool.payload as { status?: unknown } | null)?.status !== "failed" ||
          lastTool.createdAt < denied.createdAt
        )
          return;
        const messageId = `mates:denied:${turnId}`;
        if (
          messages.some(
            (message) =>
              message.id === messageId ||
              (message.role === "user" && message.createdAt > source.createdAt) ||
              (message.role === "assistant" &&
                message.updatedAt >= denied.createdAt &&
                message.text.trim()),
          )
        )
          return;
        if (
          Option.isSome(
            yield* projectionTurns.getPendingTurnStartByThreadId({ threadId: mate.threadId }),
          )
        )
          return;
        yield* writeObservedReply(
          mate,
          messageId,
          "Permission was declined. The requested step did not run.",
        );
      }).pipe(Effect.catch(() => Effect.void));

    const writeOwnTaskFallback = (
      mate: Mate,
      entry: {
        readonly group: OwnRecapGroup;
        readonly note: FinishedWorkGroup;
        readonly fallback: readonly OwnTaskFallbackTask[];
      },
    ) =>
      Effect.gen(function* () {
        const text = renderOwnTaskFallback({
          ended: entry.fallback,
          stillRunning: entry.note.stillRunning,
        });
        if (!text) return;
        yield* writeObservedReply(mate, entry.group.fallbackMessageId, text);
        yield* Effect.logInfo("mates.own_task_recap.fallback_written", { mateId: mate.id });
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("mates.own_task_recap.fallback_failed", {
            mateId: mate.id,
            error: String(error),
          }),
        ),
      );

    return {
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
    };
  });
