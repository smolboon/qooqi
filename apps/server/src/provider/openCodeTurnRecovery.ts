import type { AssistantMessage, OpencodeClient, Part } from "@opencode-ai/sdk/v2";
import { RuntimeTaskId, type ThreadId, type TurnId } from "@qooqi/contracts";
import { Effect, Ref } from "effect";

import {
  abortOpenCodeNativeSession,
  areOpenCodeAssistantTextPartsSettled,
  clearActiveTurnState,
  isOpenCodeAssistantEntry,
  isOpenCodeAssistantMessageTextSettled,
  isOpenCodeCompletedAssistantMessage,
  isoFromEpochMs,
  markOpenCodeTurnCompletionActivity,
  mergeOpenCodeAssistantText,
  normalizeOpenCodeTokenUsage,
  OPENCODE_SHELL_LOOKUP_CONCURRENCY,
  type OpenCodeBuildEventBase,
  type OpenCodeCompatibleAdapterConfig,
  type OpenCodeEmitFn,
  type OpenCodeMessageSnapshot,
  type OpenCodeSessionContext,
  openCodeNativeAbortDeadline,
  openCodeNextTextItemId,
  rememberOpenCodeBackgroundTaskAlias,
  resolveTextStreamKind,
  retireOpenCodeContext,
  stopOpenCodeContext,
  textFromPart,
  trackActiveTurnAssistantFinish,
  updateProviderSession,
} from "./openCodeAdapterHelpers.ts";
import type {
  OpenCodeBackgroundShellStart,
  OpenCodeBackgroundTaskStart,
} from "./openCodeBackgroundTasks.ts";
import { retainedOpenCodePart } from "./openCodeMessageState.ts";
import { isOpenCodeV2Client, openCodeV2ShellSettlement } from "./openCodeV2Client.ts";
import { runOpenCodeSdk } from "./opencodeRuntime.ts";
import { extractProposedPlanMarkdown } from "./planMode.ts";
import { nonNegativeFiniteNumber } from "./tokenUsage.ts";

export interface OpenCodeTurnRecoveryDeps {
  readonly adapterConfig: Pick<OpenCodeCompatibleAdapterConfig, "displayName" | "provider">;
  readonly prematureIdleCompletionGraceMs: number;
  readonly sessions: Map<ThreadId, OpenCodeSessionContext>;
  readonly buildEventBase: OpenCodeBuildEventBase;
  readonly emit: OpenCodeEmitFn;
}

const waitForOpenCodeTurnCompletionQuiet = Effect.fn("waitForOpenCodeTurnCompletionQuiet")(
  function* (context: OpenCodeSessionContext, turnId: TurnId, quietMs: number) {
    let observedActivitySerial = context.activeTurnCompletionActivitySerial;
    while (true) {
      yield* Effect.sleep(quietMs);
      if ((yield* Ref.get(context.stopped)) || context.activeTurnId !== turnId) {
        return false;
      }
      const currentActivitySerial = context.activeTurnCompletionActivitySerial;
      if (currentActivitySerial === observedActivitySerial) {
        return true;
      }
      observedActivitySerial = currentActivitySerial;
    }
  },
);

export function createOpenCodeTurnRecovery(deps: OpenCodeTurnRecoveryDeps) {
  const { adapterConfig, prematureIdleCompletionGraceMs, sessions, buildEventBase, emit } = deps;
  const provider = adapterConfig.provider;

  const completeOpenCodeTurn = Effect.fn("completeOpenCodeTurn")(function* (
    context: OpenCodeSessionContext,
    input: {
      readonly turnId: TurnId;
      readonly raw: unknown;
      readonly totalCostUsd?: number | undefined;
      readonly errorMessage?: string | undefined;
      readonly interrupted?: boolean;
    },
  ) {
    if (context.activeTurnId !== input.turnId) {
      return false;
    }
    yield* clearActiveTurnState(context, {
      cancelGatewayTurn: context.subagentRefs === undefined,
    });
    updateProviderSession(
      context,
      input.errorMessage ? { status: "error", lastError: input.errorMessage } : { status: "ready" },
      { clearActiveTurnId: true },
    );
    yield* emit(context, {
      ...buildEventBase({
        threadId: context.session.threadId,
        turnId: input.turnId,
        raw: input.raw,
      }),
      type: "turn.completed",
      payload: input.errorMessage
        ? {
            state: "failed",
            errorMessage: input.errorMessage,
          }
        : {
            state: input.interrupted ? "interrupted" : "completed",
            ...(input.totalCostUsd !== undefined ? { totalCostUsd: input.totalCostUsd } : {}),
          },
    });
    return true;
  });

  const settleActiveSubagentTurns = (
    children: Iterable<OpenCodeSessionContext>,
    outcome: {
      readonly raw: unknown;
      readonly interrupted?: boolean;
      readonly errorMessage?: string;
    },
  ) =>
    Effect.forEach(
      children,
      (child) => {
        const turnId = child.activeTurnId;
        return turnId === undefined
          ? Effect.void
          : completeOpenCodeTurn(child, { turnId, ...outcome });
      },
      { concurrency: "unbounded", discard: true },
    );

  const retireInteractionOwningChildren = (context: OpenCodeSessionContext, reason: string) => {
    const owningChildren = new Set<OpenCodeSessionContext>();
    for (const request of [
      ...context.pendingPermissions.values(),
      ...context.pendingQuestions.values(),
    ]) {
      const owner = context.pendingPermissionOwners.get(request.id);
      if (owner !== undefined && owner !== context && owner.subagentRefs !== undefined) {
        owningChildren.add(owner);
      }
      const child = context.subagentSessions.get(request.sessionID);
      if (child !== undefined) owningChildren.add(child);
    }
    return Effect.gen(function* () {
      yield* Effect.forEach(
        owningChildren,
        (child) =>
          emit(child, {
            ...buildEventBase({ threadId: child.session.threadId }),
            type: "session.exited",
            payload: { reason, recoverable: false, exitKind: "error" },
          }),
        { concurrency: "unbounded", discard: true },
      );
      yield* Effect.sync(() => {
        for (const child of owningChildren) {
          child.pendingPermissions.clear();
          child.pendingQuestions.clear();
          child.pendingPermissionOwners.clear();
        }
        context.pendingPermissions.clear();
        context.pendingQuestions.clear();
        context.pendingPermissionOwners.clear();
        context.pendingQuestionOwners.clear();
      });
    });
  };

  const stopOpenCodeContextTree = (
    context: OpenCodeSessionContext,
    beforeRelease?: Effect.Effect<void>,
    deadlineMs?: number,
  ) =>
    Effect.gen(function* () {
      yield* settleActiveSubagentTurns([...context.subagentSessions.values()], {
        raw: { source: "qooqi.opencode.stop", reason: "Session stopped." },
        interrupted: true,
      });
      // A child with a pending approval or question loses its transport with the root, and the root turn.completed cannot settle it.
      yield* retireInteractionOwningChildren(context, "Session stopped.");
      return yield* stopOpenCodeContext(context, beforeRelease, deadlineMs);
    });

  const emitGracefulSessionStop = (context: OpenCodeSessionContext) =>
    emit(context, {
      ...buildEventBase({ threadId: context.session.threadId }),
      type: "session.exited",
      payload: {
        reason: "Session stopped.",
        recoverable: false,
        exitKind: "graceful",
      },
    });

  const settleOpenCodeBackgroundTask = Effect.fn("settleOpenCodeBackgroundTask")(function* (
    context: OpenCodeSessionContext,
    input: {
      readonly taskId: string;
      readonly status: "completed" | "failed" | "stopped";
      readonly summary?: string | undefined;
      readonly raw?: unknown;
      readonly onlyIfUnsettled?: true;
    },
  ) {
    const taskId = context.backgroundTasks.has(input.taskId)
      ? input.taskId
      : (context.backgroundTaskIdAliases.get(input.taskId) ?? input.taskId);
    const task = context.backgroundTasks.get(taskId);
    if (
      task === undefined ||
      (task.settled &&
        (input.onlyIfUnsettled ||
          task.settlementStatus !== "completed" ||
          input.status !== "failed"))
    ) {
      return false;
    }
    task.settled = true;
    task.settlementStatus = input.status;
    yield* emit(task.launchContext, {
      ...buildEventBase({
        threadId: task.launchContext.session.threadId,
        turnId: task.launchTurnId,
        raw: input.raw,
      }),
      type: "task.completed",
      payload: {
        taskId: RuntimeTaskId.makeUnsafe(taskId),
        status: input.status,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
      },
    });
    const childContext = task.launchContext;
    if (input.status === "failed" && childContext.subagentRefs !== undefined) {
      const childTurnId = task.childTurnId;
      const errorMessage = input.summary ?? "Background task failed.";
      if (childTurnId !== undefined && childContext.activeTurnId === childTurnId) {
        yield* completeOpenCodeTurn(childContext, {
          turnId: childTurnId,
          raw: input.raw,
          errorMessage,
        });
      } else if (childTurnId !== undefined) {
        yield* emit(childContext, {
          ...buildEventBase({
            threadId: childContext.session.threadId,
            turnId: childTurnId,
            raw: input.raw,
          }),
          type: "runtime.error",
          payload: {
            message: errorMessage,
            class: "provider_error",
          },
        });
        yield* emit(childContext, {
          ...buildEventBase({
            threadId: childContext.session.threadId,
            turnId: childTurnId,
            raw: input.raw,
          }),
          type: "turn.completed",
          payload: {
            state: "failed",
            errorMessage,
          },
        });
      }
    }
    return true;
  });

  // OpenCode re-publishes the same task part while the child runs and on moving to background; only a settled task with a new call starts a row.
  const registerOpenCodeBackgroundTask = Effect.fn("registerOpenCodeBackgroundTask")(function* (
    context: OpenCodeSessionContext,
    input: {
      readonly start: OpenCodeBackgroundTaskStart;
      readonly toolUseId: string;
      readonly turnId: TurnId | undefined;
      readonly raw: unknown;
    },
  ) {
    const previous = context.backgroundTasks.get(input.start.taskId);
    if (previous !== undefined && (!previous.settled || previous.toolUseId === input.toolUseId)) {
      return false;
    }
    // Look up only by a session id a launch established from metadata, never one this launch alone claims, so another child's row is not absorbed.
    const owningTaskId =
      input.start.childSessionId !== null
        ? context.backgroundTaskIdBySessionId.get(input.start.childSessionId)
        : context.backgroundTaskIdBySessionId.get(input.start.taskId);
    const owner =
      owningTaskId === undefined ? undefined : context.backgroundTasks.get(owningTaskId);
    if (owningTaskId !== undefined && owner !== undefined && !owner.settled) {
      if (previous === undefined) {
        rememberOpenCodeBackgroundTaskAlias(context, input.start.taskId, owningTaskId);
      }
      return false;
    }
    context.backgroundTaskIdAliases.delete(input.start.taskId);
    context.backgroundTasks.set(input.start.taskId, {
      childSessionId: input.start.childSessionId,
      toolUseId: input.toolUseId,
      launchContext: context,
      launchTurnId: input.turnId,
      ...(context.subagentRefs !== undefined ? { childTurnId: input.turnId } : {}),
      settled: false,
    });
    if (input.start.childSessionId !== null) {
      context.relatedSessionIds.add(input.start.childSessionId);
      context.backgroundTaskIdBySessionId.set(input.start.childSessionId, input.start.taskId);
    }
    const taskId = RuntimeTaskId.makeUnsafe(input.start.taskId);
    yield* emit(context, {
      ...buildEventBase({
        threadId: context.session.threadId,
        turnId: input.turnId,
        raw: input.raw,
      }),
      type: "task.started",
      payload: {
        taskId,
        ...(input.start.description !== undefined ? { description: input.start.description } : {}),
        taskType: input.start.childSessionId !== null ? "local_agent" : "subagent",
        ...(input.start.subagentType !== undefined
          ? { subagentType: input.start.subagentType }
          : {}),
        toolUseId: input.toolUseId,
      },
    });
    yield* emit(context, {
      ...buildEventBase({
        threadId: context.session.threadId,
        turnId: input.turnId,
        raw: input.raw,
      }),
      type: "task.updated",
      payload: {
        taskId,
        status: "running",
        isBackgrounded: true,
        toolUseId: input.toolUseId,
      },
    });
    return true;
  });

  const settleOpenCodeBackgroundShellFromServer = Effect.fn(
    "settleOpenCodeBackgroundShellFromServer",
  )(function* (context: OpenCodeSessionContext, taskId: string) {
    const task = context.backgroundTasks.get(taskId);
    if (task?.shell !== "published" || task.settled || (yield* Ref.get(context.stopped))) return;
    const settlement = yield* runOpenCodeSdk("shell.get", (signal) =>
      openCodeV2ShellSettlement(context.client, taskId, signal),
    ).pipe(
      Effect.timeout("3 seconds"),
      Effect.catch((error) =>
        Effect.logWarning(
          `${adapterConfig.displayName} background shell reconciliation failed`,
          error,
        ).pipe(Effect.as(undefined)),
      ),
    );
    if (settlement === undefined || (yield* Ref.get(context.stopped))) return;
    yield* settleOpenCodeBackgroundTask(context, {
      taskId,
      ...settlement,
      onlyIfUnsettled: true,
      raw: { source: "qooqi.opencode.shell.reconciled" },
    });
  });

  const reconcileOpenCodeBackgroundShellTasks = Effect.fn("reconcileOpenCodeBackgroundShellTasks")(
    function* (context: OpenCodeSessionContext) {
      if (!isOpenCodeV2Client(context.client)) return;
      const liveShellTaskIds = [...context.backgroundTasks]
        .filter(([, task]) => task.shell === "published" && !task.settled)
        .map(([taskId]) => taskId);
      yield* Effect.forEach(
        liveShellTaskIds,
        (taskId) =>
          context.shellLookupPermits.withPermit(
            settleOpenCodeBackgroundShellFromServer(context, taskId),
          ),
        { concurrency: OPENCODE_SHELL_LOOKUP_CONCURRENCY, discard: true },
      );
    },
  );

  const registerOpenCodeBackgroundShellTask = Effect.fn("registerOpenCodeBackgroundShellTask")(
    function* (
      context: OpenCodeSessionContext,
      input: {
        readonly shell: OpenCodeBackgroundShellStart;
        readonly toolUseId: string;
        readonly turnId: TurnId | undefined;
        readonly raw: unknown;
      },
    ) {
      const taskId = input.shell.taskId;
      const existing = context.backgroundTasks.get(taskId);
      if (existing !== undefined) {
        return false;
      }
      const task: NonNullable<ReturnType<OpenCodeSessionContext["backgroundTasks"]["get"]>> = {
        childSessionId: null,
        toolUseId: input.toolUseId,
        launchContext: context,
        launchTurnId: input.turnId,
        shell: "publishing",
        settled: false,
      };
      context.backgroundTasks.set(taskId, task);
      const runtimeTaskId = RuntimeTaskId.makeUnsafe(taskId);
      yield* emit(context, {
        ...buildEventBase({
          threadId: context.session.threadId,
          turnId: input.turnId,
          raw: input.raw,
        }),
        type: "task.started",
        payload: {
          taskId: runtimeTaskId,
          description: input.shell.command,
          taskType: "local_bash",
          toolUseId: input.toolUseId,
        },
      });
      yield* emit(context, {
        ...buildEventBase({
          threadId: context.session.threadId,
          turnId: input.turnId,
          raw: input.raw,
        }),
        type: "task.updated",
        payload: {
          taskId: runtimeTaskId,
          status: "running",
          isBackgrounded: true,
          toolUseId: input.toolUseId,
        },
      });
      task.shell = "published";
      const pendingShellExit = context.pendingShellExits.get(taskId);
      if (pendingShellExit !== undefined) {
        context.pendingShellExits.delete(taskId);
        yield* settleOpenCodeBackgroundTask(context, {
          taskId,
          ...pendingShellExit,
          raw: { source: "qooqi.opencode.shell.early-exit" },
        });
      } else if (isOpenCodeV2Client(context.client)) {
        yield* settleOpenCodeBackgroundShellFromServer(context, taskId).pipe(
          context.shellLookupPermits.withPermit,
          Effect.forkIn(context.sessionScope),
        );
      }
      return true;
    },
  );

  const settleAllOpenCodeBackgroundTasks = (
    context: OpenCodeSessionContext,
    input: { readonly status: "stopped" | "failed"; readonly raw?: unknown },
  ) =>
    Effect.forEach(
      context.backgroundTasks,
      ([taskId, task]) =>
        task.settled
          ? Effect.void
          : settleOpenCodeBackgroundTask(context, {
              taskId,
              status: input.status,
              raw: input.raw,
            }),
      { discard: true },
    );

  const emitContextCompactionProgress = Effect.fn("emitContextCompactionProgress")(function* (
    context: OpenCodeSessionContext,
    input: {
      readonly turnId?: TurnId | undefined;
      readonly detail?: string | undefined;
      readonly raw?: unknown;
      readonly data?: unknown;
    },
  ) {
    yield* emit(context, {
      ...buildEventBase({
        threadId: context.session.threadId,
        turnId: input.turnId,
        raw: input.raw,
      }),
      type: "item.updated",
      payload: {
        itemType: "context_compaction",
        status: "inProgress",
        detail: input.detail ?? "Compacting context",
        ...(input.data !== undefined ? { data: input.data } : {}),
      },
    });
  });

  const emitContextCompacted = Effect.fn("emitContextCompacted")(function* (
    context: OpenCodeSessionContext,
    input: {
      readonly turnId?: TurnId | undefined;
      readonly raw?: unknown;
    },
  ) {
    updateProviderSession(
      context,
      {
        status: context.activeTurnId ? "running" : "ready",
      },
      { clearLastError: true },
    );
    yield* emit(context, {
      ...buildEventBase({
        threadId: context.session.threadId,
        turnId: input.turnId,
        raw: input.raw,
      }),
      type: "thread.state.changed",
      payload: {
        state: "compacted",
        detail: { source: provider },
      },
    });
  });

  const emitUnexpectedExit = Effect.fn("emitUnexpectedExit")(function* (
    context: OpenCodeSessionContext,
    message: string,
  ) {
    const retired = yield* retireOpenCodeContext(
      context,
      Effect.gen(function* () {
        const turnId = context.activeTurnId;
        // A dead server cannot report its children again; retire live background tasks so no row stays "running" and a replay cannot reopen it.
        yield* settleAllOpenCodeBackgroundTasks(context, {
          status: "failed",
          raw: { source: "qooqi.opencode.server-exit", reason: message },
        });
        const pendingInteractionSessions = new Set(
          [...context.pendingPermissions.values(), ...context.pendingQuestions.values()].map(
            (request) => request.sessionID,
          ),
        );
        const lostChildren = [...context.subagentSessions.values()].filter(
          (child) =>
            child.activeTurnId !== undefined ||
            pendingInteractionSessions.has(child.openCodeSessionId),
        );
        yield* settleActiveSubagentTurns(lostChildren, {
          raw: { source: "qooqi.opencode.server-exit", reason: message },
          errorMessage: message,
        });
        yield* Effect.forEach(
          lostChildren,
          (child) =>
            emit(child, {
              ...buildEventBase({ threadId: child.session.threadId }),
              type: "session.exited",
              payload: { reason: message, recoverable: false, exitKind: "error" },
            }),
          { discard: true },
        );
        yield* emit(context, {
          ...buildEventBase({ threadId: context.session.threadId, turnId }),
          type: "runtime.error",
          payload: {
            message,
            class: "transport_error",
          },
        }).pipe(Effect.ignore);
        yield* emit(context, {
          ...buildEventBase({ threadId: context.session.threadId, turnId }),
          type: "session.exited",
          payload: {
            reason: message,
            recoverable: false,
            exitKind: "error",
          },
        }).pipe(Effect.ignore);
        yield* abortOpenCodeNativeSession(
          context,
          yield* openCodeNativeAbortDeadline(context.nativeAbort),
        ).pipe(Effect.ignore({ log: true }));
      }),
      settleAllOpenCodeBackgroundTasks(context, { status: "stopped" }),
      { waitForCurrentRelease: false },
    );
    if (retired && sessions.get(context.session.threadId) === context) {
      sessions.delete(context.session.threadId);
    }
  });

  const emitAssistantTextDelta = Effect.fn("emitAssistantTextDelta")(function* (
    context: OpenCodeSessionContext,
    part: OpenCodeSessionContext["partById"] extends Map<string, infer V> ? V : never,
    turnId: TurnId | undefined,
    raw: unknown,
  ) {
    const text = textFromPart(part);
    if (text === undefined) {
      return;
    }
    const nextTextItemId =
      turnId && part.type === "text" ? openCodeNextTextItemId(turnId) : undefined;
    const itemId =
      nextTextItemId && context.emittedTextByPartId.has(nextTextItemId) ? nextTextItemId : part.id;
    const previousText = context.emittedTextByPartId.get(itemId);
    const { latestText, deltaToEmit } = mergeOpenCodeAssistantText(previousText, text);
    context.emittedTextByPartId.set(itemId, latestText);
    if (itemId !== part.id) {
      context.emittedTextByPartId.set(part.id, latestText);
    }
    if (latestText !== text) {
      context.partById.set(
        part.id,
        part.type === "text" || part.type === "reasoning" ? { ...part, text: latestText } : part,
      );
    }
    if (deltaToEmit.length > 0) {
      markOpenCodeTurnCompletionActivity(context, turnId);
      yield* emit(context, {
        ...buildEventBase({
          threadId: context.session.threadId,
          turnId,
          itemId,
          createdAt:
            part.type === "text" || part.type === "reasoning"
              ? isoFromEpochMs(part.time?.start)
              : undefined,
          raw,
        }),
        type: "content.delta",
        payload: {
          streamKind: resolveTextStreamKind(part),
          delta: deltaToEmit,
        },
      });
    }

    if (
      part.type === "text" &&
      part.time?.end !== undefined &&
      !context.completedAssistantPartIds.has(itemId)
    ) {
      context.completedAssistantPartIds.add(itemId);
      if (itemId !== part.id) {
        context.completedAssistantPartIds.add(part.id);
      }
      const proposedPlanMarkdown =
        context.activeInteractionMode === "plan"
          ? extractProposedPlanMarkdown(latestText)
          : undefined;
      if (proposedPlanMarkdown && turnId) {
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId,
            createdAt: isoFromEpochMs(part.time.end),
            raw,
          }),
          type: "turn.proposed.completed",
          payload: {
            planMarkdown: proposedPlanMarkdown,
          },
        });
      }
      yield* emit(context, {
        ...buildEventBase({
          threadId: context.session.threadId,
          turnId,
          itemId,
          createdAt: isoFromEpochMs(part.time.end),
          raw,
        }),
        type: "item.completed",
        payload: {
          itemType: "assistant_message",
          status: "completed",
          title: "Assistant message",
          ...(latestText.length > 0 ? { detail: latestText } : {}),
        },
      });
    }
  });

  const emitRecoveredAssistantTextDelta = Effect.fn("emitRecoveredAssistantTextDelta")(function* (
    context: OpenCodeSessionContext,
    part: Part,
    turnId: TurnId,
    raw: unknown,
  ) {
    const text = textFromPart(part);
    const nextTextItemId = openCodeNextTextItemId(turnId);
    if (
      text === undefined ||
      part.type !== "text" ||
      !context.emittedTextByPartId.has(nextTextItemId)
    ) {
      yield* emitAssistantTextDelta(context, part, turnId, raw);
      return;
    }

    const previousText = context.emittedTextByPartId.get(nextTextItemId);
    const { latestText, deltaToEmit } = mergeOpenCodeAssistantText(previousText, text);
    context.emittedTextByPartId.set(nextTextItemId, latestText);
    context.emittedTextByPartId.set(part.id, latestText);
    context.partById.set(part.id, { ...part, text: latestText });
    if (deltaToEmit.length > 0) {
      markOpenCodeTurnCompletionActivity(context, turnId);
      yield* emit(context, {
        ...buildEventBase({
          threadId: context.session.threadId,
          turnId,
          itemId: nextTextItemId,
          createdAt: isoFromEpochMs(part.time?.start),
          raw,
        }),
        type: "content.delta",
        payload: {
          streamKind: "assistant_text",
          delta: deltaToEmit,
        },
      });
    }

    if (part.time?.end !== undefined) {
      if (context.completedAssistantPartIds.has(nextTextItemId)) {
        context.completedAssistantPartIds.add(part.id);
        return;
      }
      context.completedAssistantPartIds.add(nextTextItemId);
      context.completedAssistantPartIds.add(part.id);
      const proposedPlanMarkdown =
        context.activeInteractionMode === "plan"
          ? extractProposedPlanMarkdown(latestText)
          : undefined;
      if (proposedPlanMarkdown) {
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: nextTextItemId,
            createdAt: isoFromEpochMs(part.time.end),
            raw,
          }),
          type: "turn.proposed.completed",
          payload: {
            planMarkdown: proposedPlanMarkdown,
          },
        });
      }
      yield* emit(context, {
        ...buildEventBase({
          threadId: context.session.threadId,
          turnId,
          itemId: nextTextItemId,
          createdAt: isoFromEpochMs(part.time.end),
          raw,
        }),
        type: "item.completed",
        payload: {
          itemType: "assistant_message",
          status: "completed",
          title: "Assistant message",
          ...(latestText.length > 0 ? { detail: latestText } : {}),
        },
      });
    }
  });

  const recoverOpenCodeTurnFromAssistantMessage = Effect.fn(
    "recoverOpenCodeTurnFromAssistantMessage",
  )(function* (
    context: OpenCodeSessionContext,
    input: {
      readonly turnId: TurnId;
      readonly assistantEntry: OpenCodeMessageSnapshot;
      readonly raw: unknown;
    },
  ) {
    if (context.activeTurnId !== input.turnId) {
      return false;
    }
    if (!areOpenCodeAssistantTextPartsSettled(input.assistantEntry.parts)) {
      return false;
    }
    context.messageRoleById.set(input.assistantEntry.info.id, "assistant");
    trackActiveTurnAssistantFinish(context, input.turnId, input.assistantEntry);
    for (const part of input.assistantEntry.parts) {
      if (context.activeTurnId !== input.turnId) {
        return false;
      }
      context.partById.set(part.id, retainedOpenCodePart(part));
      yield* emitRecoveredAssistantTextDelta(context, part, input.turnId, input.raw);
    }

    if (context.activeTurnId !== input.turnId) {
      return false;
    }

    const selectedModel = context.session.model;
    const maxTokens =
      selectedModel !== undefined ? context.modelContextLimitBySlug.get(selectedModel) : undefined;
    const normalizedUsage = normalizeOpenCodeTokenUsage(
      (input.assistantEntry.info as Partial<AssistantMessage>).tokens,
      maxTokens,
    );
    if (normalizedUsage !== undefined) {
      context.lastKnownTokenUsage = normalizedUsage;
      yield* emit(context, {
        ...buildEventBase({
          threadId: context.session.threadId,
          turnId: input.turnId,
          raw: input.raw,
        }),
        type: "thread.token-usage.updated",
        payload: {
          usage: normalizedUsage,
        },
      });
    }
    if (context.activeTurnId !== input.turnId) {
      return false;
    }
    const cost = nonNegativeFiniteNumber(
      (input.assistantEntry.info as Partial<AssistantMessage>).cost,
    );
    context.latestTurnCostUsd = cost;
    yield* completeOpenCodeTurn(context, {
      turnId: input.turnId,
      raw: input.raw,
      totalCostUsd: cost,
    });
    return true;
  });

  const recoverOpenCodeTurnFromMessageId = Effect.fn("recoverOpenCodeTurnFromMessageId")(function* (
    context: OpenCodeSessionContext,
    input: {
      readonly turnId: TurnId;
      readonly messageId: string;
      readonly raw: unknown;
    },
  ) {
    const messagesResponse = yield* runOpenCodeSdk("session.messages", () =>
      context.client.session.messages({
        sessionID: context.openCodeSessionId,
      }),
    ).pipe(
      Effect.catchCause(() =>
        Effect.succeed(null as Awaited<ReturnType<OpencodeClient["session"]["messages"]>> | null),
      ),
    );
    if (context.activeTurnId !== input.turnId) {
      return false;
    }
    const assistantEntry = (messagesResponse?.data ?? [])
      .filter(isOpenCodeAssistantEntry)
      .find(
        (entry) => entry.info.id === input.messageId && isOpenCodeCompletedAssistantMessage(entry),
      );
    if (!assistantEntry) {
      return false;
    }
    return yield* recoverOpenCodeTurnFromAssistantMessage(context, {
      turnId: input.turnId,
      assistantEntry,
      raw: input.raw,
    });
  });

  const deferPrematureIdleCompletion = Effect.fn("deferPrematureIdleCompletion")(function* (
    context: OpenCodeSessionContext,
    turnId: TurnId,
    raw: unknown,
  ) {
    const idleBeforeAssistantActivity = context.activeTurnCompletionActivitySerial === 0;
    const idleAfterToolCalls =
      context.activeTurnSawToolCallFinish && !context.activeTurnSawFinalAssistant;
    const finalAssistantMessageId = context.activeTurnFinalAssistantMessageId;
    const idleBeforeFinalAssistantParts =
      context.activeTurnSawFinalAssistant &&
      finalAssistantMessageId !== undefined &&
      !isOpenCodeAssistantMessageTextSettled(context, finalAssistantMessageId);
    const idleAfterFinalAssistant =
      context.activeTurnSawFinalAssistant && finalAssistantMessageId !== undefined;
    if (!idleBeforeAssistantActivity && !idleAfterToolCalls && !idleAfterFinalAssistant) {
      return false;
    }
    if (!context.activeTurnToolCallIdleWatchdogStarted) {
      context.activeTurnToolCallIdleWatchdogStarted = true;
      yield* Effect.gen(function* () {
        const needsRecoveryGrace =
          idleBeforeAssistantActivity || idleAfterToolCalls || idleBeforeFinalAssistantParts;
        const initialQuietMs = needsRecoveryGrace
          ? prematureIdleCompletionGraceMs
          : Math.min(prematureIdleCompletionGraceMs, 250);
        if (!(yield* waitForOpenCodeTurnCompletionQuiet(context, turnId, initialQuietMs))) {
          return;
        }

        // Some OpenCode versions emit idle before the final assistant event and never again; a completed assistant message settles that deferred idle.
        if (context.activeTurnSawFinalAssistant) {
          const deferredFinalAssistantMessageId = context.activeTurnFinalAssistantMessageId;
          if (
            deferredFinalAssistantMessageId !== undefined &&
            (yield* recoverOpenCodeTurnFromMessageId(context, {
              turnId,
              messageId: deferredFinalAssistantMessageId,
              raw: {
                source: "qooqi.opencode.deferred-idle-completion",
                event: raw,
              },
            }))
          ) {
            return;
          }
          if (
            deferredFinalAssistantMessageId !== undefined &&
            isOpenCodeAssistantMessageTextSettled(context, deferredFinalAssistantMessageId)
          ) {
            yield* completeOpenCodeTurn(context, {
              turnId,
              raw: {
                source: "qooqi.opencode.deferred-idle-local-part",
                event: raw,
              },
              totalCostUsd: context.latestTurnCostUsd,
            });
            return;
          }

          if (
            !(yield* waitForOpenCodeTurnCompletionQuiet(
              context,
              turnId,
              prematureIdleCompletionGraceMs,
            ))
          ) {
            return;
          }
          const retriedFinalAssistantMessageId = context.activeTurnFinalAssistantMessageId;
          if (
            retriedFinalAssistantMessageId !== undefined &&
            (yield* recoverOpenCodeTurnFromMessageId(context, {
              turnId,
              messageId: retriedFinalAssistantMessageId,
              raw: {
                source: "qooqi.opencode.deferred-idle-completion-retry",
                event: raw,
              },
            }))
          ) {
            return;
          }
          if (
            retriedFinalAssistantMessageId !== undefined &&
            isOpenCodeAssistantMessageTextSettled(context, retriedFinalAssistantMessageId)
          ) {
            yield* completeOpenCodeTurn(context, {
              turnId,
              raw: {
                source: "qooqi.opencode.deferred-idle-local-part-retry",
                event: raw,
              },
              totalCostUsd: context.latestTurnCostUsd,
            });
            return;
          }
        }

        const message = idleAfterToolCalls
          ? `${adapterConfig.displayName} became idle after tool calls without producing a final assistant response.`
          : `${adapterConfig.displayName} became idle before producing an assistant response.`;
        const completed = yield* completeOpenCodeTurn(context, {
          turnId,
          raw: {
            source: "qooqi.opencode.idle-after-tool-calls",
            event: raw,
          },
          errorMessage: message,
        });
        if (!completed) return;
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            raw: {
              source: "qooqi.opencode.idle-after-tool-calls",
              event: raw,
            },
          }),
          type: "runtime.error",
          payload: {
            message,
            class: "provider_error",
          },
        });
      }).pipe(Effect.forkIn(context.sessionScope), Effect.asVoid);
    }
    return true;
  });

  return {
    settleActiveSubagentTurns,
    stopOpenCodeContextTree,
    emitGracefulSessionStop,
    retireInteractionOwningChildren,
    settleOpenCodeBackgroundTask,
    registerOpenCodeBackgroundTask,
    reconcileOpenCodeBackgroundShellTasks,
    registerOpenCodeBackgroundShellTask,
    settleAllOpenCodeBackgroundTasks,
    emitContextCompactionProgress,
    emitContextCompacted,
    emitUnexpectedExit,
    emitAssistantTextDelta,
    completeOpenCodeTurn,
    deferPrematureIdleCompletion,
  };
}

export type OpenCodeTurnRecovery = ReturnType<typeof createOpenCodeTurnRecovery>;
