import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  ThreadId,
  TurnId,
  type OrchestrationThreadActivity,
  type OrchestrationThread,
  type ProviderRuntimeEvent,
} from "@qooqi/contracts";
import { Cache, Cause, Duration, Effect, Option, Stream } from "effect";
import { isGroupContainerKind } from "@qooqi/shared/projectContainers";

import { generatedImageMarkdown } from "../codexGeneratedImages.ts";
import { copyAndAttributeStudioGeneratedImage } from "../studioGeneratedImages.ts";
import { stageAssistantImageAttachments } from "../assistantImageAttachments.ts";
import { ServerConfig } from "../config.ts";
import { ManagedAttachmentRepository } from "../persistence/Services/ManagedAttachments.ts";
import { GitCore } from "../git/Services/GitCore.ts";
import { listLocalPreviewWorktreeRoots } from "../workspace/localPreviewWorktrees.ts";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import { resolveThreadWorkspaceCwd } from "../checkpointing/Utils.ts";
import { OrchestrationCommandInternalError } from "./Errors.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type OrchestrationThreadWithoutActivities,
  type ProjectionGeneratedImageActivityRecord,
} from "./Services/ProjectionSnapshotQuery.ts";
import { projectProviderRuntimeActivities } from "./providerRuntimeActivityProjection.ts";

import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import type { OrchestrationDispatchError } from "./Errors.ts";
import {
  providerTurnKey,
  providerCommandId,
  TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
  BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY,
  BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY,
  BUFFERED_PROPOSED_PLAN_BY_ID_TTL,
  BUFFERED_TOOL_OUTPUT_BY_KEY_CACHE_CAPACITY,
  BUFFERED_TOOL_OUTPUT_BY_KEY_TTL,
  BUFFERED_REASONING_SUMMARY_BY_KEY_CACHE_CAPACITY,
  BUFFERED_REASONING_SUMMARY_BY_KEY_TTL,
  PENDING_GENERATED_IMAGES_CACHE_CAPACITY,
  PENDING_GENERATED_IMAGES_TTL,
  SETTLED_TURN_STATE_CACHE_CAPACITY,
  SETTLED_TURN_STATE_TTL,
  MAX_PENDING_GENERATED_IMAGES_PER_TURN,
  MAX_BUFFERED_PROPOSED_PLAN_CHARS,
  MAX_BUFFERED_TOOL_OUTPUT_CHARS,
  MAX_BUFFERED_REASONING_SUMMARY_CHARS,
  MAX_BUFFERED_REASONING_SUMMARY_PARTS,
  REASONING_PREVIEW_INTERVAL_MS,
  type AssistantSegmentState,
  type BufferedToolOutput,
  type BufferedReasoningSummary,
  alreadyApplied,
  appendCappedBufferedText,
  assistantMessageSegmentKey,
  joinedBufferedReasoningSummary,
  normalizeNonEmptyString,
  hasRenderableAssistantText,
  collectPersistedGeneratedImagePaths,
} from "./providerRuntimeIngestionHelpers.ts";

export const createProviderRuntimeBuffers = (deps: {
  readonly isTurnFinalized: (
    threadId: ThreadId,
    turnId: TurnId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  readonly dispatchAssistantMessage: (
    command: Extract<
      OrchestrationCommand,
      { type: "thread.message.assistant.delta" | "thread.message.assistant.complete" }
    >,
  ) => Effect.Effect<unknown, OrchestrationDispatchError>;
  readonly dispatchActivityUpdate: (
    event: ProviderRuntimeEvent,
    threadId: ThreadId,
    activity: OrchestrationThreadActivity,
  ) => Effect.Effect<void, OrchestrationDispatchError | ProjectionRepositoryError>;
  readonly getProjectShell: (
    thread: Pick<OrchestrationThread, "projectId">,
  ) => Effect.Effect<OrchestrationProjectShell | undefined>;
  readonly segmentStateByThreadId: Map<ThreadId, Map<MessageId, AssistantSegmentState>>;
  readonly bufferedTextSegmentsByMessageKey: Map<
    string,
    Array<{ readonly sequence: number; readonly startedAt: string; text: string }>
  >;
  readonly bufferedTextSpilledByMessageKey: Set<string>;
}) =>
  Effect.gen(function* () {
    const {
      isTurnFinalized,
      dispatchAssistantMessage,
      dispatchActivityUpdate,
      getProjectShell,
      segmentStateByThreadId,
      bufferedTextSegmentsByMessageKey,
      bufferedTextSpilledByMessageKey,
    } = deps;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const serverConfig = yield* ServerConfig;
    const managedAttachmentRepository = yield* ManagedAttachmentRepository;
    const gitCore = yield* GitCore;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const projectionThreadMessageRepository = yield* ProjectionThreadMessageRepository;
    const commandReceipts = yield* OrchestrationCommandReceiptRepository;

    const turnMessageIdsByTurnKey = yield* Cache.make<string, Set<MessageId>>({
      capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
      timeToLive: Duration.infinity,
      lookup: () => Effect.succeed(new Set<MessageId>()),
    });

    const bufferedAssistantTextByMessageId = yield* Cache.make<MessageId, string>({
      capacity: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY,
      timeToLive: Duration.infinity,
      lookup: () => Effect.succeed(""),
    });

    const bufferedProposedPlanById = yield* Cache.make<string, { text: string; createdAt: string }>(
      {
        capacity: BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY,
        timeToLive: BUFFERED_PROPOSED_PLAN_BY_ID_TTL,
        lookup: () => Effect.succeed({ text: "", createdAt: "" }),
      },
    );
    const bufferedToolOutputByKey = yield* Cache.make<string, BufferedToolOutput | undefined>({
      capacity: BUFFERED_TOOL_OUTPUT_BY_KEY_CACHE_CAPACITY,
      timeToLive: BUFFERED_TOOL_OUTPUT_BY_KEY_TTL,
      lookup: () => Effect.succeed(undefined),
    });
    const bufferedReasoningSummaryByKey = yield* Cache.make<
      string,
      BufferedReasoningSummary | undefined
    >({
      capacity: BUFFERED_REASONING_SUMMARY_BY_KEY_CACHE_CAPACITY,
      timeToLive: BUFFERED_REASONING_SUMMARY_BY_KEY_TTL,
      lookup: () => Effect.succeed(undefined),
    });
    const pendingGeneratedImagesByTurnKey = yield* Cache.make<string, ReadonlyArray<string>>({
      capacity: PENDING_GENERATED_IMAGES_CACHE_CAPACITY,
      timeToLive: PENDING_GENERATED_IMAGES_TTL,
      lookup: () => Effect.succeed([]),
    });
    const skippedEmptyAssistantMessageByTurnKey = yield* Cache.make<string, MessageId | undefined>({
      capacity: SETTLED_TURN_STATE_CACHE_CAPACITY,
      timeToLive: SETTLED_TURN_STATE_TTL,
      lookup: () => Effect.succeed(undefined),
    });

    const rememberAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) =>
      Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
        Effect.flatMap((existingIds) =>
          Cache.set(
            turnMessageIdsByTurnKey,
            providerTurnKey(threadId, turnId),
            Option.match(existingIds, {
              onNone: () => new Set([messageId]),
              onSome: (ids) => {
                const nextIds = new Set(ids);
                nextIds.add(messageId);
                return nextIds;
              },
            }),
          ),
        ),
      );

    const forgetAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) =>
      Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
        Effect.flatMap((existingIds) =>
          Option.match(existingIds, {
            onNone: () => Effect.void,
            onSome: (ids) => {
              const nextIds = new Set(ids);
              nextIds.delete(messageId);
              if (nextIds.size === 0) {
                return Cache.invalidate(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId));
              }
              return Cache.set(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId), nextIds);
            },
          }),
        ),
      );

    const getAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) =>
      Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
        Effect.map((existingIds) =>
          Option.getOrElse(existingIds, (): Set<MessageId> => new Set<MessageId>()),
        ),
      );

    const clearAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) =>
      Cache.invalidate(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId));

    const getTrackedAssistantTurnIdsForThread = (threadId: ThreadId) =>
      Cache.keys(turnMessageIdsByTurnKey).pipe(
        Effect.map((keys) => {
          const prefix = `${threadId}:`;
          return Array.from(keys)
            .filter((key) => key.startsWith(prefix))
            .map((key) => TurnId.makeUnsafe(key.slice(prefix.length)));
        }),
      );

    const getBufferedAssistantText = (messageId: MessageId) =>
      Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
        Effect.map(Option.getOrElse(() => "")),
      );

    const appendBufferedProposedPlan = (planId: string, delta: string, createdAt: string) =>
      Cache.getOption(bufferedProposedPlanById, planId).pipe(
        Effect.flatMap((existingEntry) => {
          const existing = Option.getOrUndefined(existingEntry);
          return Cache.set(bufferedProposedPlanById, planId, {
            text: appendCappedBufferedText(
              existing?.text ?? "",
              delta,
              MAX_BUFFERED_PROPOSED_PLAN_CHARS,
            ),
            createdAt:
              existing?.createdAt && existing.createdAt.length > 0 ? existing.createdAt : createdAt,
          });
        }),
      );

    const getBufferedProposedPlan = (planId: string) =>
      Cache.getOption(bufferedProposedPlanById, planId).pipe(Effect.map(Option.getOrUndefined));

    const appendBufferedToolOutput = (key: string, delta: string, sequence: number) =>
      Cache.getOption(bufferedToolOutputByKey, key).pipe(
        Effect.flatMap((existingEntry) => {
          const existing = Option.getOrUndefined(existingEntry);
          if (alreadyApplied(existing?.appliedThroughSequence, sequence)) return Effect.void;
          const existingText = existing?.text ?? "";
          const truncated = existingText.length + delta.length > MAX_BUFFERED_TOOL_OUTPUT_CHARS;
          return Cache.set(bufferedToolOutputByKey, key, {
            text: appendCappedBufferedText(existingText, delta, MAX_BUFFERED_TOOL_OUTPUT_CHARS),
            truncated: existing?.truncated === true || truncated,
            appliedThroughSequence: sequence,
          });
        }),
      );

    const getBufferedToolOutput = (key: string) =>
      Cache.getOption(bufferedToolOutputByKey, key).pipe(
        Effect.map((existingEntry) => Option.getOrUndefined(existingEntry)),
      );

    const appendBufferedReasoningSummary = (
      key: string,
      event: Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }>,
      sequence: number | undefined,
    ) =>
      Cache.getOption(bufferedReasoningSummaryByKey, key).pipe(
        Effect.flatMap((existingEntry) => {
          const summaryIndex = event.payload.summaryIndex ?? 0;
          const delta = event.payload.delta;
          if (
            summaryIndex < 0 ||
            summaryIndex >= MAX_BUFFERED_REASONING_SUMMARY_PARTS ||
            delta.length === 0
          ) {
            return Effect.void;
          }
          const existingSummary = Option.getOrUndefined(existingEntry);
          if (alreadyApplied(existingSummary?.appliedThroughSequence, sequence)) {
            return Effect.void;
          }
          const existingParts = existingSummary?.parts;
          const existingPart = existingParts?.get(summaryIndex) ?? "";
          let otherChars = 0;
          if (existingParts !== undefined) {
            for (const [index, text] of existingParts) {
              if (index !== summaryIndex) {
                otherChars += text.length;
              }
            }
          }
          const partLimit = Math.max(0, MAX_BUFFERED_REASONING_SUMMARY_CHARS - otherChars);
          if (partLimit === 0) {
            return Effect.void;
          }
          const nextPart = appendCappedBufferedText(existingPart, delta, partLimit);
          let parts: ReadonlyMap<number, string>;
          if (
            existingParts !== undefined &&
            existingParts.has(summaryIndex) &&
            nextPart === existingPart
          ) {
            parts = existingParts;
          } else {
            const nextParts = new Map(existingParts);
            nextParts.set(summaryIndex, nextPart);
            parts = nextParts;
          }
          return Cache.set(bufferedReasoningSummaryByKey, key, {
            ...existingSummary,
            parts,
            sourceEvent: event,
            createdAt: existingSummary?.createdAt ?? event.createdAt,
            sequence: existingSummary?.sequence ?? sequence,
            ...(sequence !== undefined ? { appliedThroughSequence: sequence } : {}),
          });
        }),
      );

    const getBufferedReasoningSummary = (key: string) =>
      Cache.getOption(bufferedReasoningSummaryByKey, key).pipe(Effect.map(Option.getOrUndefined));

    const publishReasoningPreview = Effect.fnUntraced(function* (key: string, threadId: ThreadId) {
      const summary = Option.getOrUndefined(
        yield* Cache.getOption(bufferedReasoningSummaryByKey, key),
      );
      if (!summary || summary.sourceEvent.provider !== "claudeAgent") return;
      const previewAt = Date.parse(summary.sourceEvent.createdAt);
      if (
        summary.lastPreviewAt !== undefined &&
        previewAt - summary.lastPreviewAt < REASONING_PREVIEW_INTERVAL_MS
      )
        return;
      const detail = joinedBufferedReasoningSummary(summary);
      if (!detail) return;
      const event: ProviderRuntimeEvent = {
        ...summary.sourceEvent,
        type: "item.updated",
        createdAt: summary.createdAt,
        payload: { itemType: "reasoning", status: "inProgress", detail },
      };
      for (const activity of projectProviderRuntimeActivities(event, summary.sequence)) {
        yield* dispatchActivityUpdate(event, threadId, activity);
      }
      yield* Cache.set(bufferedReasoningSummaryByKey, key, {
        ...summary,
        lastPreviewAt: previewAt,
      });
    });

    const settleBufferedReasoningSummaries = (
      threadId: ThreadId,
      terminalEvent: ProviderRuntimeEvent,
      turnId?: TurnId,
    ) => {
      const prefix = turnId ? `${threadId}:${turnId}:` : `${threadId}:`;
      const status =
        terminalEvent.type === "runtime.error" ||
        terminalEvent.type === "turn.aborted" ||
        (terminalEvent.type === "turn.completed" && terminalEvent.payload.state !== "completed") ||
        (terminalEvent.type === "session.exited" && terminalEvent.payload.exitKind === "error")
          ? "failed"
          : "completed";
      return Cache.keys(bufferedReasoningSummaryByKey).pipe(
        Effect.flatMap((keys) =>
          Effect.forEach(
            Array.from(keys).filter((key) => key.startsWith(prefix)),
            (key) =>
              getBufferedReasoningSummary(key).pipe(
                Effect.flatMap((summary) => {
                  const detail = joinedBufferedReasoningSummary(summary);
                  if (!summary || !detail || !summary.sourceEvent.itemId) {
                    return Cache.invalidate(bufferedReasoningSummaryByKey, key);
                  }
                  const completionEvent: ProviderRuntimeEvent = {
                    ...summary.sourceEvent,
                    eventId: EventId.makeUnsafe(
                      `${terminalEvent.eventId}:reasoning:${summary.sourceEvent.itemId}`,
                    ),
                    threadId,
                    type: "item.completed",
                    ...(summary.sourceEvent.provider === "claudeAgent" ||
                    summary.sourceEvent.provider === "opencode"
                      ? { createdAt: summary.createdAt }
                      : {}),
                    payload: {
                      itemType: "reasoning",
                      status,
                      title: "Reasoning",
                      detail,
                    },
                  };
                  return Effect.forEach(
                    projectProviderRuntimeActivities(
                      completionEvent,
                      summary.sourceEvent.provider === "claudeAgent" ? summary.sequence : undefined,
                    ),
                    (activity) => dispatchActivityUpdate(completionEvent, threadId, activity),
                  ).pipe(Effect.andThen(Cache.invalidate(bufferedReasoningSummaryByKey, key)));
                }),
              ),
          ).pipe(Effect.asVoid),
        ),
      );
    };

    const clearAssistantMessageState = (threadId: ThreadId, messageId: MessageId) =>
      Effect.gen(function* () {
        const segmentKey = assistantMessageSegmentKey(threadId, messageId);
        bufferedTextSegmentsByMessageKey.delete(segmentKey);
        bufferedTextSpilledByMessageKey.delete(segmentKey);
        const statesForThread = segmentStateByThreadId.get(threadId);
        statesForThread?.delete(messageId);
        if (statesForThread?.size === 0) {
          segmentStateByThreadId.delete(threadId);
        }
        yield* Cache.invalidate(bufferedAssistantTextByMessageId, messageId);
      });

    const resolveAssistantCompletionMessageId = (input: {
      event: ProviderRuntimeEvent;
      thread: OrchestrationThreadWithoutActivities;
      turnId?: TurnId;
    }) =>
      Effect.gen(function* () {
        if (input.turnId) {
          const knownAssistantMessageIds = yield* getAssistantMessageIdsForTurn(
            input.thread.id,
            input.turnId,
          );
          if (input.event.itemId) {
            const eventMessageId = MessageId.makeUnsafe(`assistant:${input.event.itemId}`);
            if (knownAssistantMessageIds.has(eventMessageId)) {
              return eventMessageId;
            }
            // A completion naming its own item may only adopt the turn-scoped message from item-less deltas; others belong to a different item.
            const turnScopedMessageId = MessageId.makeUnsafe(`assistant:${input.turnId}`);
            return knownAssistantMessageIds.has(turnScopedMessageId)
              ? turnScopedMessageId
              : eventMessageId;
          }
          if (knownAssistantMessageIds.size === 1) {
            const [onlyMessageId] = knownAssistantMessageIds;
            if (onlyMessageId) {
              return onlyMessageId;
            }
          }
          if (knownAssistantMessageIds.size > 1) {
            const preferredKnownMessage = input.thread.messages
              .filter(
                (message: OrchestrationThread["messages"][number]) =>
                  message.role === "assistant" &&
                  message.turnId === input.turnId &&
                  knownAssistantMessageIds.has(message.id),
              )
              .toSorted(
                (
                  left: OrchestrationThread["messages"][number],
                  right: OrchestrationThread["messages"][number],
                ) => {
                  if (left.streaming !== right.streaming) {
                    return left.streaming ? -1 : 1;
                  }
                  return (
                    right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
                  );
                },
              )[0];
            if (preferredKnownMessage) {
              return preferredKnownMessage.id;
            }
          }
          return MessageId.makeUnsafe(`assistant:${input.turnId}`);
        }

        if (input.event.itemId) {
          return MessageId.makeUnsafe(`assistant:${input.event.itemId}`);
        }

        return MessageId.makeUnsafe(`assistant:${input.event.eventId}`);
      });

    const dispatchFinalAssistantTextSegments = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      messageId: MessageId;
      turnId?: TurnId;
      createdAt: string;
      tagBase: string;
      text: string;
    }) =>
      Effect.gen(function* () {
        const segmentKey = assistantMessageSegmentKey(input.threadId, input.messageId);
        const segments = bufferedTextSegmentsByMessageKey.get(segmentKey) ?? [];
        const spilled = bufferedTextSpilledByMessageKey.has(segmentKey);
        if (segments.length > 1 && !spilled) {
          for (const [segmentIndex, segment] of segments.entries()) {
            yield* dispatchAssistantMessage({
              type: "thread.message.assistant.delta",
              commandId: providerCommandId(
                input.event,
                `${input.tagBase}-segment-${segmentIndex}`,
                input.messageId,
              ),
              threadId: input.threadId,
              messageId: input.messageId,
              delta: segment.text,
              ...(input.turnId ? { turnId: input.turnId } : {}),
              ...(segment.startedAt ? { segmentStartedAt: segment.startedAt } : {}),
              segmentSequence: segment.sequence,
              createdAt: input.createdAt,
            });
          }
          return;
        }
        const bufferedSegmentStartedAt = spilled ? undefined : segments[0]?.startedAt;
        const bufferedSegmentSequence = spilled ? undefined : segments[0]?.sequence;
        yield* dispatchAssistantMessage({
          type: "thread.message.assistant.delta",
          commandId: providerCommandId(input.event, input.tagBase, input.messageId),
          threadId: input.threadId,
          messageId: input.messageId,
          delta: input.text,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          ...(bufferedSegmentStartedAt ? { segmentStartedAt: bufferedSegmentStartedAt } : {}),
          ...(bufferedSegmentSequence !== undefined
            ? { segmentSequence: bufferedSegmentSequence }
            : {}),
          createdAt: input.createdAt,
        });
      });

    const flushBufferedAssistantMessageDelta = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      messageId: MessageId;
      turnId?: TurnId;
      createdAt: string;
      commandTag: string;
    }) =>
      Effect.gen(function* () {
        const bufferedText = yield* getBufferedAssistantText(input.messageId);
        if (!hasRenderableAssistantText(bufferedText)) {
          const segmentKey = assistantMessageSegmentKey(input.threadId, input.messageId);
          bufferedTextSegmentsByMessageKey.delete(segmentKey);
          bufferedTextSpilledByMessageKey.delete(segmentKey);
          return false;
        }

        yield* dispatchFinalAssistantTextSegments({
          event: input.event,
          threadId: input.threadId,
          messageId: input.messageId,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          createdAt: input.createdAt,
          tagBase: input.commandTag,
          text: bufferedText,
        });
        const segmentKey = assistantMessageSegmentKey(input.threadId, input.messageId);
        bufferedTextSegmentsByMessageKey.delete(segmentKey);
        bufferedTextSpilledByMessageKey.delete(segmentKey);
        yield* Cache.invalidate(bufferedAssistantTextByMessageId, input.messageId);
        return true;
      });

    const flushBufferedAssistantMessagesForTurn = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      turnId: TurnId;
      createdAt: string;
      commandTag: string;
    }) =>
      Effect.gen(function* () {
        const assistantMessageIds = yield* getAssistantMessageIdsForTurn(
          input.threadId,
          input.turnId,
        );
        for (const assistantMessageId of assistantMessageIds) {
          yield* flushBufferedAssistantMessageDelta({
            event: input.event,
            threadId: input.threadId,
            messageId: assistantMessageId,
            turnId: input.turnId,
            createdAt: input.createdAt,
            commandTag: input.commandTag,
          });
        }
      });

    const finalizeBufferedAssistantMessagesForTurn = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      turnId: TurnId;
      createdAt: string;
      commandTag: string;
      finalDeltaCommandTag: string;
    }) =>
      Effect.gen(function* () {
        const assistantMessageIds = yield* getAssistantMessageIdsForTurn(
          input.threadId,
          input.turnId,
        );
        yield* Effect.forEach(assistantMessageIds, (assistantMessageId) =>
          finalizeAssistantMessage({
            event: input.event,
            threadId: input.threadId,
            messageId: assistantMessageId,
            turnId: input.turnId,
            createdAt: input.createdAt,
            commandTag: input.commandTag,
            finalDeltaCommandTag: input.finalDeltaCommandTag,
          }),
        );
        yield* clearAssistantMessageIdsForTurn(input.threadId, input.turnId);
      });

    // Late buffered text of a finalized turn stays held until a late completion claims it; the next lifecycle boundary proves none comes.
    const settleLateBufferedTurns = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      createdAt: string;
    }) =>
      Effect.gen(function* () {
        for (const trackedTurnId of yield* getTrackedAssistantTurnIdsForThread(input.threadId)) {
          if (!(yield* isTurnFinalized(input.threadId, trackedTurnId))) continue;
          yield* finalizeBufferedAssistantMessagesForTurn({
            event: input.event,
            threadId: input.threadId,
            turnId: trackedTurnId,
            createdAt: input.createdAt,
            commandTag: "assistant-complete-late",
            finalDeltaCommandTag: "assistant-delta-late",
          });
        }
      });

    const stageInlineMessageImages = (
      threadId: ThreadId,
      messageId: MessageId,
      commandId: string,
      appendedText = "",
    ) =>
      Effect.gen(function* () {
        const receipt = yield* commandReceipts.getByCommandId({
          commandId: CommandId.makeUnsafe(commandId),
        });
        if (Option.isSome(receipt) && receipt.value.status === "accepted") {
          const sequence = receipt.value.resultSequence;
          const committed = yield* Stream.runCollect(
            orchestrationEngine.readEventsThrough(Math.max(0, sequence - 1), sequence, 1),
          );
          const event = committed[0];
          if (
            event?.type !== "thread.message-sent" ||
            event.commandId !== commandId ||
            event.payload.threadId !== threadId ||
            event.payload.messageId !== messageId ||
            event.payload.role !== "assistant"
          ) {
            return yield* new OrchestrationCommandInternalError({
              commandId,
              commandType: "assistant-image-finalization-replay",
              detail: "The accepted assistant message event is unavailable.",
            });
          }
          const attachments = event.payload.attachments?.filter((item) => item.type === "image");
          return { attachments, attachmentIds: attachments?.map((item) => item.id) ?? [] };
        }
        return yield* Effect.gen(function* () {
          const stored = yield* projectionThreadMessageRepository.getByThreadAndMessageId({
            threadId,
            messageId,
          });
          if (Option.isNone(stored)) return { attachments: [], attachmentIds: [] };
          const text = `${stored.value.text}${appendedText}`;
          if (!text.includes("![")) return { attachments: [], attachmentIds: [] };
          const shell = yield* projectionSnapshotQuery.getThreadShellById(threadId);
          if (Option.isNone(shell)) return { attachments: [], attachmentIds: [] };
          const project = yield* getProjectShell(shell.value);
          if (!project) return { attachments: [], attachmentIds: [] };
          const cwd = resolveThreadWorkspaceCwd({ thread: shell.value, projects: [project] });
          if (!cwd) return { attachments: [], attachmentIds: [] };
          return yield* stageAssistantImageAttachments({
            text,
            threadId,
            messageId,
            commandId,
            cwd,
            sourceRoots: [cwd],
            attachmentsDir: serverConfig.attachmentsDir,
            additionalSourceRoots: listLocalPreviewWorktreeRoots({ cwd }).pipe(
              Effect.provideService(GitCore, gitCore),
            ),
            existingAttachments: stored.value.attachments ?? [],
            repository: managedAttachmentRepository,
          });
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            return Effect.logWarning("assistant image snapshots unavailable").pipe(
              Effect.as({ attachments: [], attachmentIds: [] }),
            );
          }),
          Effect.map((prepared) => ({
            ...prepared,
            attachments: prepared.attachments.length ? prepared.attachments : undefined,
          })),
        );
      });

    const completeAssistantMessage = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      messageId: MessageId;
      turnId?: TurnId;
      createdAt: string;
      commandTag: string;
      asyncQuestions?: import("@qooqi/contracts").AsyncUserInputQuestions;
    }) =>
      Effect.gen(function* () {
        const commandId = providerCommandId(input.event, input.commandTag, input.messageId);
        const prepared = yield* stageInlineMessageImages(
          input.threadId,
          input.messageId,
          commandId,
        );
        yield* dispatchAssistantMessage({
          type: "thread.message.assistant.complete",
          commandId,
          threadId: input.threadId,
          messageId: input.messageId,
          ...(prepared.attachments !== undefined ? { attachments: prepared.attachments } : {}),
          ...(input.asyncQuestions ? { asyncQuestions: input.asyncQuestions } : {}),
          ...(input.turnId ? { turnId: input.turnId } : {}),
          createdAt: input.createdAt,
        });
      });

    const finalizeAssistantMessage = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      messageId: MessageId;
      turnId?: TurnId;
      createdAt: string;
      commandTag: string;
      finalDeltaCommandTag: string;
      fallbackText?: string;
      asyncQuestions?: import("@qooqi/contracts").AsyncUserInputQuestions;
    }) =>
      Effect.gen(function* () {
        const bufferedText = yield* getBufferedAssistantText(input.messageId);
        const text =
          bufferedText.length > 0
            ? bufferedText
            : (input.fallbackText?.trim().length ?? 0) > 0
              ? input.fallbackText!
              : "";

        if (hasRenderableAssistantText(text)) {
          yield* dispatchFinalAssistantTextSegments({
            event: input.event,
            threadId: input.threadId,
            messageId: input.messageId,
            ...(input.turnId ? { turnId: input.turnId } : {}),
            createdAt: input.createdAt,
            tagBase: input.finalDeltaCommandTag,
            text,
          });
        } else if (
          !input.asyncQuestions &&
          Option.isNone(
            yield* projectionThreadMessageRepository.getByThreadAndMessageId({
              threadId: input.threadId,
              messageId: input.messageId,
            }),
          )
        ) {
          if (input.turnId) {
            yield* Cache.set(
              skippedEmptyAssistantMessageByTurnKey,
              providerTurnKey(input.threadId, input.turnId),
              input.messageId,
            );
          }
          yield* clearAssistantMessageState(input.threadId, input.messageId);
          return;
        }

        yield* completeAssistantMessage(input);
        yield* clearAssistantMessageState(input.threadId, input.messageId);
      });

    const appendGeneratedImagesToAssistantMessage = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      targetMessage:
        | Pick<OrchestrationThread["messages"][number], "id" | "text" | "streaming">
        | undefined;
      newMessageId: MessageId;
      imagePaths: ReadonlyArray<string>;
      turnId?: TurnId;
      createdAt: string;
    }) =>
      Effect.gen(function* () {
        const targetMessageId = input.targetMessage?.id ?? input.newMessageId;
        const targetMessageText = input.targetMessage?.text ?? "";
        const targetIsStreaming = input.targetMessage?.streaming ?? false;

        const missingMarkdown: string[] = [];
        for (const imagePath of input.imagePaths) {
          const markdown = generatedImageMarkdown(imagePath);
          if (
            targetMessageText.includes(imagePath) ||
            targetMessageText.includes(markdown) ||
            missingMarkdown.includes(markdown)
          ) {
            continue;
          }
          missingMarkdown.push(markdown);
        }

        let dispatchedDelta = false;
        if (missingMarkdown.length > 0) {
          const joined = missingMarkdown.join("\n\n");
          yield* dispatchAssistantMessage({
            type: "thread.message.assistant.delta",
            commandId: providerCommandId(input.event, "generated-image-delta", targetMessageId),
            threadId: input.threadId,
            messageId: targetMessageId,
            delta: targetMessageText.trim().length > 0 ? `\n\n${joined}` : joined,
            ...(input.turnId ? { turnId: input.turnId } : {}),
            createdAt: input.createdAt,
          });
          dispatchedDelta = true;
        }

        // Complete only when the message changed or still streams; skipping final targets avoids redundant message-sent events on replays.
        const shouldComplete = dispatchedDelta || !input.targetMessage || targetIsStreaming;
        if (shouldComplete) {
          yield* completeAssistantMessage({
            event: input.event,
            threadId: input.threadId,
            messageId: targetMessageId,
            commandTag: "generated-image-complete",
            ...(input.turnId ? { turnId: input.turnId } : {}),
            createdAt: input.createdAt,
          });
        }
      });

    const rememberPendingGeneratedImage = (threadId: ThreadId, turnId: TurnId, imagePath: string) =>
      Cache.getOption(pendingGeneratedImagesByTurnKey, providerTurnKey(threadId, turnId)).pipe(
        Effect.flatMap((existingPaths) => {
          const paths = Option.getOrElse(existingPaths, (): ReadonlyArray<string> => []);
          if (paths.includes(imagePath) || paths.length >= MAX_PENDING_GENERATED_IMAGES_PER_TURN) {
            return Effect.void;
          }
          return Cache.set(pendingGeneratedImagesByTurnKey, providerTurnKey(threadId, turnId), [
            ...paths,
            imagePath,
          ]);
        }),
      );

    const takePendingGeneratedImages = (threadId: ThreadId, turnId: TurnId) =>
      Cache.getOption(pendingGeneratedImagesByTurnKey, providerTurnKey(threadId, turnId)).pipe(
        Effect.flatMap((existingPaths) =>
          Cache.invalidate(pendingGeneratedImagesByTurnKey, providerTurnKey(threadId, turnId)).pipe(
            Effect.as(Option.getOrElse(existingPaths, (): ReadonlyArray<string> => [])),
          ),
        ),
      );

    /** Codex emits images as artifacts so the final item is often empty: flush at settle so the image lands on the visible terminal row. */
    const flushPendingGeneratedImagesForTurn = (input: {
      event: ProviderRuntimeEvent;
      thread: OrchestrationThreadWithoutActivities;
      turnId: TurnId;
      createdAt: string;
    }) =>
      Effect.gen(function* () {
        const cachedImagePaths = yield* takePendingGeneratedImages(input.thread.id, input.turnId);
        const persistedRecords = yield* projectionSnapshotQuery
          .listGeneratedImageActivitiesByTurn(input.thread.id, input.turnId)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to recover persisted generated-image references", {
                threadId: input.thread.id,
                turnId: input.turnId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as<ReadonlyArray<ProjectionGeneratedImageActivityRecord>>([])),
            ),
          );
        const imagePaths = [
          ...new Set([
            ...cachedImagePaths,
            ...collectPersistedGeneratedImagePaths(persistedRecords),
          ]),
        ];
        const skippedEmptyKey = providerTurnKey(input.thread.id, input.turnId);
        if (imagePaths.length === 0) {
          yield* Cache.invalidate(skippedEmptyAssistantMessageByTurnKey, skippedEmptyKey);
          return;
        }
        const skippedEmptyMessageId = Option.getOrUndefined(
          yield* Cache.getOption(skippedEmptyAssistantMessageByTurnKey, skippedEmptyKey),
        );
        const terminalMessage = skippedEmptyMessageId
          ? undefined
          : input.thread.messages
              .filter((message) => message.role === "assistant" && message.turnId === input.turnId)
              .toSorted(
                (left, right) =>
                  right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
              )[0];
        yield* appendGeneratedImagesToAssistantMessage({
          event: input.event,
          threadId: input.thread.id,
          targetMessage: terminalMessage,
          newMessageId:
            skippedEmptyMessageId ?? MessageId.makeUnsafe(`assistant:image:${input.turnId}`),
          imagePaths,
          turnId: input.turnId,
          createdAt: input.createdAt,
        });
        yield* Cache.invalidate(skippedEmptyAssistantMessageByTurnKey, skippedEmptyKey);
      });

    /** Must stay non-fatal: non-Studio threads and copy failures return null so the transcript falls back to the Codex-home file. */
    const materializeStudioGeneratedImage = (input: {
      event: ProviderRuntimeEvent;
      thread: OrchestrationThreadWithoutActivities;
      imagePath: string;
      turnId: TurnId | undefined;
      createdAt: string;
    }) =>
      Effect.gen(function* () {
        const project = yield* getProjectShell(input.thread);
        if (!project || !isGroupContainerKind(project.kind)) {
          return null;
        }
        const workspaceRoot = resolveThreadWorkspaceCwd({
          thread: input.thread,
          projects: [project],
        });
        if (!workspaceRoot) {
          return null;
        }
        return yield* copyAndAttributeStudioGeneratedImage({
          orchestrationEngine,
          sourcePath: input.imagePath,
          workspaceRoot,
          threadId: input.thread.id,
          turnId: input.turnId,
          eventId: input.event.eventId,
          createdAt: input.createdAt,
        });
      }).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.failCause(cause);
          }
          return Effect.logWarning("failed to copy generated image into Studio workspace", {
            threadId: input.thread.id,
            imagePath: input.imagePath,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(null));
        }),
      );

    const upsertProposedPlan = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      threadProposedPlans: ReadonlyArray<{
        id: string;
        createdAt: string;
        implementedAt: string | null;
        implementationThreadId: ThreadId | null;
      }>;
      planId: string;
      turnId?: TurnId;
      planMarkdown: string | undefined;
      createdAt: string;
      updatedAt: string;
    }) =>
      Effect.gen(function* () {
        const planMarkdown = normalizeNonEmptyString(input.planMarkdown);
        if (!planMarkdown) {
          return;
        }

        const existingPlan = input.threadProposedPlans.find((entry) => entry.id === input.planId);
        yield* orchestrationEngine.dispatch({
          type: "thread.proposed-plan.upsert",
          commandId: providerCommandId(input.event, "proposed-plan-upsert", input.planId),
          threadId: input.threadId,
          proposedPlan: {
            id: input.planId,
            turnId: input.turnId ?? null,
            planMarkdown,
            implementedAt: existingPlan?.implementedAt ?? null,
            implementationThreadId: existingPlan?.implementationThreadId ?? null,
            createdAt: existingPlan?.createdAt ?? input.createdAt,
            updatedAt: input.updatedAt,
          },
          createdAt: input.updatedAt,
        });
      });

    const finalizeBufferedProposedPlan = (input: {
      event: ProviderRuntimeEvent;
      threadId: ThreadId;
      threadProposedPlans: ReadonlyArray<{
        id: string;
        createdAt: string;
        implementedAt: string | null;
        implementationThreadId: ThreadId | null;
      }>;
      planId: string;
      turnId?: TurnId;
      fallbackMarkdown?: string;
      updatedAt: string;
    }) =>
      Effect.gen(function* () {
        const bufferedPlan = yield* getBufferedProposedPlan(input.planId);
        const bufferedMarkdown = normalizeNonEmptyString(bufferedPlan?.text);
        const fallbackMarkdown = normalizeNonEmptyString(input.fallbackMarkdown);
        const planMarkdown = bufferedMarkdown ?? fallbackMarkdown;
        if (!planMarkdown) {
          return;
        }

        yield* upsertProposedPlan({
          event: input.event,
          threadId: input.threadId,
          threadProposedPlans: input.threadProposedPlans,
          planId: input.planId,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          planMarkdown,
          createdAt:
            bufferedPlan?.createdAt && bufferedPlan.createdAt.length > 0
              ? bufferedPlan.createdAt
              : input.updatedAt,
          updatedAt: input.updatedAt,
        });
        yield* Cache.invalidate(bufferedProposedPlanById, input.planId);
      });

    const clearTurnStateForSession = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const prefix = `${threadId}:`;
        yield* Effect.forEach(Array.from(yield* Cache.keys(turnMessageIdsByTurnKey)), (key) =>
          Effect.gen(function* () {
            if (!key.startsWith(prefix)) {
              return;
            }

            const messageIds = yield* Cache.getOption(turnMessageIdsByTurnKey, key);
            if (Option.isSome(messageIds)) {
              yield* Effect.forEach(messageIds.value, (messageId) =>
                clearAssistantMessageState(threadId, messageId),
              );
            }

            yield* Cache.invalidate(turnMessageIdsByTurnKey, key);
          }),
        );
        yield* Effect.forEach(Array.from(yield* Cache.keys(bufferedProposedPlanById)), (key) =>
          key.startsWith(`plan:${threadId}:`)
            ? Cache.invalidate(bufferedProposedPlanById, key)
            : Effect.void,
        );
        yield* Effect.forEach(
          Array.from(yield* Cache.keys(pendingGeneratedImagesByTurnKey)),
          (key) =>
            key.startsWith(prefix)
              ? Cache.invalidate(pendingGeneratedImagesByTurnKey, key)
              : Effect.void,
        );
        yield* Effect.forEach(
          Array.from(yield* Cache.keys(skippedEmptyAssistantMessageByTurnKey)),
          (key) =>
            key.startsWith(prefix)
              ? Cache.invalidate(skippedEmptyAssistantMessageByTurnKey, key)
              : Effect.void,
        );
      });

    return {
      bufferedAssistantTextByMessageId,
      bufferedToolOutputByKey,
      bufferedReasoningSummaryByKey,
      skippedEmptyAssistantMessageByTurnKey,
      rememberAssistantMessageId,
      forgetAssistantMessageId,
      getAssistantMessageIdsForTurn,
      clearAssistantMessageIdsForTurn,
      getTrackedAssistantTurnIdsForThread,
      getBufferedAssistantText,
      appendBufferedProposedPlan,
      appendBufferedToolOutput,
      getBufferedToolOutput,
      appendBufferedReasoningSummary,
      getBufferedReasoningSummary,
      publishReasoningPreview,
      settleBufferedReasoningSummaries,
      clearAssistantMessageState,
      resolveAssistantCompletionMessageId,
      flushBufferedAssistantMessagesForTurn,
      finalizeBufferedAssistantMessagesForTurn,
      settleLateBufferedTurns,
      stageInlineMessageImages,
      completeAssistantMessage,
      finalizeAssistantMessage,
      appendGeneratedImagesToAssistantMessage,
      rememberPendingGeneratedImage,
      flushPendingGeneratedImagesForTurn,
      materializeStudioGeneratedImage,
      finalizeBufferedProposedPlan,
      clearTurnStateForSession,
    };
  });
