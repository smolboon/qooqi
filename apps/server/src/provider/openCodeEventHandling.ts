import { randomUUID } from "node:crypto";

import type { Part, PermissionRequest, QuestionRequest } from "@opencode-ai/sdk/v2";
import { type ProviderRuntimeEvent, TurnId } from "@qooqi/contracts";
import { Cause, Deferred, Effect, Exit, Ref, Scope, Stream } from "effect";

import {
  appendOpenCodeAssistantTextDelta,
  applyPendingTextDeltaToPart,
  bufferPendingTextDelta,
  buildOpenCodeTokenUsageKey,
  clearActiveTurnState,
  collectKnownOpenCodeMessageIds,
  detailFromToolPart,
  isFinalAssistantMessageSnapshot,
  isOpenCodeContextOverflowError,
  isOpenCodeTerminalStepFinish,
  isOpenCodeToolCallFinish,
  isOpenCodeTurnProviderActivityEvent,
  isoFromOpenCodeTimestamp,
  mapPermissionDecision,
  mapPermissionToRequestType,
  markOpenCodeHarnessPolicyDelivered,
  markOpenCodeTurnCompletionActivity,
  markOpenCodeTurnProviderActivity,
  mergeOpenCodeAssistantText,
  messageRoleForPart,
  normalizeOpenCodeTodoTasks,
  normalizeOpenCodeTokenUsage,
  normalizeQuestionRequest,
  nowIso,
  OPENCODE_EVENT_RECONNECT_DELAYS_MS,
  OPENCODE_MAX_RELATED_SESSIONS,
  type OpenCodeBuildEventBase,
  type OpenCodeCompatibleAdapterConfig,
  type OpenCodeEmitFn,
  type OpenCodeMessageSnapshot,
  type OpenCodeSessionContext,
  type OpenCodeSubscribedEvent,
  type OpenCodeWriteNativeEventFn,
  openCodeMessageSnapshotsFromResponse,
  openCodeNextTextItemId,
  openCodeSubagentSpawnFromPart,
  openCodeToolContentText,
  rememberOpenCodeMessageSnapshot,
  rememberOpenCodePendingShellExit,
  rememberOpenCodeToolInput,
  rememberRelatedOpenCodeSession,
  resolveOpenCodePermissionPolicyReply,
  resolveTextStreamKind,
  sessionErrorMessage,
  shouldHandleSubscribedEvent,
  shouldProjectOpenCodeTextPart,
  subagentTurnSignal,
  subscribedEventSessionId,
  textFromPart,
  toToolLifecycleItemType,
  toolStateCreatedAt,
  trackActiveTurnAssistantFinish,
  updateProviderSession,
} from "./openCodeAdapterHelpers.ts";
import {
  detectOpenCodeBackgroundShell,
  detectOpenCodeBackgroundShellFromToolResult,
  detectOpenCodeBackgroundTaskSettlement,
  detectOpenCodeBackgroundTaskStart,
  detectOpenCodeBackgroundTaskStartFromToolResult,
} from "./openCodeBackgroundTasks.ts";
import {
  forgetOpenCodeMessage,
  forgetOpenCodePart,
  OpenCodePartIndex,
  openCodeSnapshotKey,
  retainedOpenCodePart,
} from "./openCodeMessageState.ts";
import type { OpenCodeTurnRecovery } from "./openCodeTurnRecovery.ts";
import { isOpenCodeV2Client, openCodeV2ExecutionOutcome } from "./openCodeV2Client.ts";
import {
  OpenCodeRuntimeError,
  openCodeQuestionId,
  openCodeRuntimeErrorDetail,
  runOpenCodeSdk,
} from "./opencodeRuntime.ts";
import { nonNegativeFiniteNumber } from "./tokenUsage.ts";

export interface OpenCodeEventHandlingDeps {
  readonly adapterConfig: Pick<
    OpenCodeCompatibleAdapterConfig,
    "provider" | "displayName" | "turnIdPrefix"
  >;
  readonly buildEventBase: OpenCodeBuildEventBase;
  readonly emit: OpenCodeEmitFn;
  readonly writeNativeEventBestEffort: OpenCodeWriteNativeEventFn;
  readonly turnRecovery: Pick<
    OpenCodeTurnRecovery,
    | "settleOpenCodeBackgroundTask"
    | "registerOpenCodeBackgroundTask"
    | "registerOpenCodeBackgroundShellTask"
    | "reconcileOpenCodeBackgroundShellTasks"
    | "emitContextCompactionProgress"
    | "emitContextCompacted"
    | "emitUnexpectedExit"
    | "emitAssistantTextDelta"
    | "completeOpenCodeTurn"
    | "deferPrematureIdleCompletion"
  >;
}

const refreshRelatedOpenCodeSessions = Effect.fn("refreshRelatedOpenCodeSessions")(function* (
  context: OpenCodeSessionContext,
) {
  const discovered = new Set<string>();
  const pending = [context.openCodeSessionId];
  while (pending.length > 0 && discovered.size < OPENCODE_MAX_RELATED_SESSIONS) {
    const parentSessionId = pending.shift();
    if (!parentSessionId) {
      break;
    }
    const response = yield* runOpenCodeSdk("session.children", () =>
      context.client.session.children({ sessionID: parentSessionId }),
    );
    for (const child of response.data ?? []) {
      if (
        child.id === context.openCodeSessionId ||
        discovered.has(child.id) ||
        discovered.size >= OPENCODE_MAX_RELATED_SESSIONS
      ) {
        continue;
      }
      discovered.add(child.id);
      pending.push(child.id);
    }
  }
  for (const sessionId of discovered) {
    context.relatedSessionIds.add(sessionId);
  }
});

function ensureSubagentSession(
  rootContext: OpenCodeSessionContext,
  childSessionId: string,
): OpenCodeSessionContext {
  const existing = rootContext.subagentSessions.get(childSessionId);
  if (existing !== undefined) {
    return existing;
  }
  const childContext: OpenCodeSessionContext = {
    ...rootContext,
    openCodeSessionId: childSessionId,
    subagentRefs: {
      providerThreadId: childSessionId,
      providerParentThreadId: rootContext.session.threadId,
    },
    subagentRoot: rootContext,
    relatedSessionIds: new Set(),
    toolInputByCallId: new Map(),
    pendingTextDeltasByPartId: new Map(),
    partById: new OpenCodePartIndex(),
    partSnapshotKeyById: new Map(),
    emittedTextByPartId: new Map(),
    messageRoleById: new Map(),
    messageSnapshotKeyById: new Map(),
    completedAssistantPartIds: new Set(),
    lastKnownTokenUsage: undefined,
    lastEmittedTokenUsageKey: undefined,
    latestTurnCostUsd: undefined,
    activeTurnId: undefined,
    activeTurnEventSerial: 0,
    activeTurnProviderActivitySerial: 0,
    activeTurnCompletionActivitySerial: 0,
    activeTurnSawToolCallFinish: false,
    activeTurnSawFinalAssistant: false,
    activeTurnFinalAssistantMessageId: undefined,
    activeTurnToolCallIdleWatchdogStarted: false,
    activeInteractionMode: undefined,
    activeAgent: undefined,
    activeVariant: undefined,
    // A child can reply before the parent's task metadata registers it and ingestion drops unknown sessions; load its history first.
    nativeTranscriptNeedsReconciliation: true,
  };
  rootContext.subagentSessions.set(childSessionId, childContext);
  return childContext;
}

const loadCurrentMessageSnapshots = Effect.fn("loadCurrentMessageSnapshots")(function* (
  context: OpenCodeSessionContext,
) {
  const messages = yield* runOpenCodeSdk("session.messages", (signal) =>
    context.client.session.messages({ sessionID: context.openCodeSessionId }, { signal }),
  );
  return openCodeMessageSnapshotsFromResponse(messages.data ?? []);
});

const rememberCurrentMessageSnapshots = Effect.fn("rememberCurrentMessageSnapshots")(function* (
  context: OpenCodeSessionContext,
) {
  const snapshots = yield* loadCurrentMessageSnapshots(context);
  for (const snapshot of snapshots) {
    rememberOpenCodeMessageSnapshot(context, snapshot);
  }
  return new Set(snapshots.map((snapshot) => snapshot.info.id));
});

export function createOpenCodeEventHandling(deps: OpenCodeEventHandlingDeps) {
  const { adapterConfig, buildEventBase, emit, writeNativeEventBestEffort, turnRecovery } = deps;
  const provider = adapterConfig.provider;
  const {
    settleOpenCodeBackgroundTask,
    registerOpenCodeBackgroundTask,
    registerOpenCodeBackgroundShellTask,
    reconcileOpenCodeBackgroundShellTasks,
    emitContextCompactionProgress,
    emitContextCompacted,
    emitUnexpectedExit,
    emitAssistantTextDelta,
    completeOpenCodeTurn,
    deferPrematureIdleCompletion,
  } = turnRecovery;

  const settlePendingHumanPermission = Effect.fn("settlePendingHumanPermission")(function* (
    context: OpenCodeSessionContext,
    input: {
      readonly requestId: string;
      readonly decision: string;
      readonly raw?: unknown;
      readonly suppressLateRuntimeEvents: boolean;
    },
  ) {
    while (true) {
      const settlement = yield* Deferred.make<boolean>();
      const claim = yield* Effect.sync(() => {
        const request = context.pendingPermissions.get(input.requestId);
        if (!request) {
          return { _tag: "missing" } as const;
        }
        const existing = context.settlingPermissions.get(input.requestId);
        if (existing) {
          return { _tag: "waiting", settlement: existing } as const;
        }
        context.settlingPermissions.set(input.requestId, settlement);
        return { _tag: "claimed", request } as const;
      });

      if (claim._tag === "missing") {
        return false;
      }
      if (claim._tag === "waiting") {
        const settled = yield* Deferred.await(claim.settlement);
        if (settled) {
          return false;
        }
        continue;
      }

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const owner = context.pendingPermissionOwners.get(input.requestId) ?? context;
          const emitted = yield* restore(
            emit(owner, {
              ...buildEventBase({
                threadId: owner.session.threadId,
                turnId: owner.activeTurnId,
                requestId: input.requestId,
                raw: input.raw,
              }),
              type: "request.resolved",
              payload: {
                requestType: mapPermissionToRequestType(claim.request.permission),
                decision: input.decision,
              },
            }),
          ).pipe(Effect.exit);

          if (Exit.isFailure(emitted)) {
            yield* Effect.sync(() => {
              if (context.settlingPermissions.get(input.requestId) === settlement) {
                context.settlingPermissions.delete(input.requestId);
              }
            });
            yield* Deferred.succeed(settlement, false);
            return yield* Effect.failCause(emitted.cause);
          }

          yield* Effect.sync(() => {
            if (context.settlingPermissions.get(input.requestId) === settlement) {
              context.settlingPermissions.delete(input.requestId);
              context.pendingPermissions.delete(input.requestId);
              context.pendingPermissionOwners.delete(input.requestId);
              if (input.suppressLateRuntimeEvents) {
                context.locallyResolvedPermissionIds.add(input.requestId);
              }
            }
          });
          yield* Deferred.succeed(settlement, true);
          return true;
        }),
      );
    }
  });

  const settlePendingQuestion = Effect.fn("settlePendingQuestion")(function* (
    context: OpenCodeSessionContext,
    requestId: string,
    answers: Readonly<Record<string, string>>,
    raw?: unknown,
  ) {
    const owner = context.pendingQuestionOwners.get(requestId) ?? context;
    context.pendingQuestions.delete(requestId);
    context.pendingQuestionOwners.delete(requestId);
    yield* emit(owner, {
      ...buildEventBase({
        threadId: owner.session.threadId,
        turnId: owner.activeTurnId,
        requestId,
        raw,
      }),
      type: "user-input.resolved",
      payload: { answers },
    });
  });

  const ensureSubagentTurn = Effect.fn("ensureSubagentTurn")(function* (
    context: OpenCodeSessionContext,
  ) {
    if (context.activeTurnId !== undefined) return;
    const turnId = TurnId.makeUnsafe(`${adapterConfig.turnIdPrefix}-${randomUUID()}`);
    context.activeTurnId = turnId;
    context.activeInteractionMode = context.appliedPermissionInteractionMode;
    yield* emit(context, {
      ...buildEventBase({ threadId: context.session.threadId, turnId }),
      type: "turn.started",
      payload: { model: context.session.model },
    });
    yield* startTurnSnapshotWatchdog(context, turnId, new Set(context.messageRoleById.keys()));
  });

  const abortStoppedNativeContinuation = Effect.fn("abortStoppedNativeContinuation")(function* (
    context: OpenCodeSessionContext,
    raw: unknown,
  ) {
    yield* runOpenCodeSdk("session.abort", (signal) =>
      context.client.session.abort({ sessionID: context.openCodeSessionId }, { signal }),
    ).pipe(Effect.ignore({ log: true }));
    yield* writeNativeEventBestEffort(context.session.threadId, {
      observedAt: nowIso(),
      event: {
        provider,
        threadId: context.session.threadId,
        providerThreadId: context.openCodeSessionId,
        type: "qooqi.opencode.stopped_continuation_aborted",
        payload: raw,
      },
    });
  });

  const handleSubscribedEvent = Effect.fn("handleSubscribedEvent")(function* (
    rootContext: OpenCodeSessionContext,
    event: OpenCodeSubscribedEvent,
    snapshotTurnId?: TurnId,
  ) {
    if (event.type === "qooqi.opencode.shell.ended") {
      const { shellId, status, summary } = event.properties;
      if (rootContext.backgroundTasks.get(shellId)?.shell === "published") {
        yield* settleOpenCodeBackgroundTask(rootContext, {
          taskId: shellId,
          status,
          summary,
          raw: event,
        });
      } else {
        rememberOpenCodePendingShellExit(rootContext, shellId, {
          status,
          ...(summary !== undefined ? { summary } : {}),
        });
      }
      return;
    }

    const eventSessionId = subscribedEventSessionId(event);
    if (!shouldHandleSubscribedEvent(rootContext, event)) {
      const canBelongToUndiscoveredChild =
        eventSessionId !== undefined &&
        (event.type === "permission.asked" || event.type === "question.asked");
      if (!canBelongToUndiscoveredChild) {
        return;
      }
      const refreshExit = yield* Effect.exit(refreshRelatedOpenCodeSessions(rootContext));
      if (Exit.isFailure(refreshExit)) {
        yield* Effect.logWarning(
          `${adapterConfig.displayName} failed to reconcile child sessions`,
          Cause.squash(refreshExit.cause),
        );
      }
      if (!shouldHandleSubscribedEvent(rootContext, event)) {
        return;
      }
    }

    const context =
      eventSessionId !== undefined
        ? (rootContext.subagentSessions.get(eventSessionId) ?? rootContext)
        : rootContext;
    if (context.subagentRefs !== undefined) {
      const signal = subagentTurnSignal(event);
      if (signal === "execution" && !context.allowNativeContinuation) {
        yield* abortStoppedNativeContinuation(context, event);
        return;
      }
      if (signal === "prompt") {
        context.allowNativeContinuation = true;
      }
      // V2 can queue a prompt without running it. Start on execution.
      if (signal !== "none" && event.type !== "qooqi.opencode.prompt.enqueued") {
        yield* ensureSubagentTurn(context);
      }
    }

    const turnId = context.activeTurnId;
    const backgroundTaskId =
      eventSessionId !== undefined
        ? context.backgroundTaskIdBySessionId.get(eventSessionId)
        : undefined;
    if (turnId) {
      context.activeTurnEventSerial += 1;
      if (isOpenCodeTurnProviderActivityEvent(context, event)) {
        markOpenCodeHarnessPolicyDelivered(context, turnId);
        markOpenCodeTurnProviderActivity(context, turnId);
      }
    }
    yield* writeNativeEventBestEffort(context.session.threadId, {
      observedAt: nowIso(),
      event: {
        provider,
        threadId: context.session.threadId,
        providerThreadId: context.openCodeSessionId,
        type: event.type,
        ...(turnId ? { turnId } : {}),
        payload: event,
      },
    });

    if (snapshotTurnId !== undefined && context.activeTurnId !== snapshotTurnId) return;

    switch (event.type) {
      case "qooqi.opencode.execution.started": {
        if (backgroundTaskId !== undefined || turnId) break;
        if (!context.allowNativeContinuation) {
          yield* runOpenCodeSdk("session.abort", (signal) =>
            context.client.session.abort({ sessionID: context.openCodeSessionId }, { signal }),
          ).pipe(Effect.ignore({ log: true }));
          break;
        }
        const continuationId = TurnId.makeUnsafe(`${adapterConfig.turnIdPrefix}-${randomUUID()}`);
        context.activeTurnId = continuationId;
        context.activeInteractionMode = context.appliedPermissionInteractionMode;
        updateProviderSession(context, { status: "running", activeTurnId: continuationId });
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId: continuationId,
            raw: event,
          }),
          type: "turn.started",
          payload: { model: context.session.model },
        });
        yield* startTurnSnapshotWatchdog(
          context,
          continuationId,
          new Set(context.messageRoleById.keys()),
        );
        break;
      }
      case "qooqi.opencode.execution": {
        const outcome = event.properties.outcome;
        if (backgroundTaskId !== undefined) {
          yield* settleOpenCodeBackgroundTask(context, {
            taskId: backgroundTaskId,
            status:
              outcome === "succeeded" ? "completed" : outcome === "failed" ? "failed" : "stopped",
            ...(event.properties.message ? { summary: event.properties.message } : {}),
            raw: event,
          });
        }
        if (turnId && (backgroundTaskId === undefined || context.subagentRefs !== undefined)) {
          if (context.nativeTranscriptNeedsReconciliation) {
            const loadSnapshots = loadCurrentMessageSnapshots(context);
            const snapshotsExit = yield* Effect.exit(
              context.subagentRefs === undefined
                ? loadSnapshots
                : loadSnapshots.pipe(Effect.timeout("2 seconds"), Effect.retry({ times: 1 })),
            );
            if (Exit.isFailure(snapshotsExit)) {
              yield* Effect.logWarning(
                `${adapterConfig.displayName} terminal transcript reconciliation failed`,
                Cause.squash(snapshotsExit.cause),
              );
              if (context.subagentRefs === undefined) break;
            } else {
              if (context.activeTurnId !== turnId) break;
              yield* replayOpenCodeMessageSnapshots(context, snapshotsExit.value, turnId);
            }
            if (context.activeTurnId !== turnId) break;
            context.nativeTranscriptNeedsReconciliation = false;
          }
          // V2 has an authoritative execution terminal; step or text completion can precede tools, retries and later steps and must not settle it.
          yield* completeOpenCodeTurn(context, {
            turnId,
            raw: event,
            totalCostUsd: context.latestTurnCostUsd,
            ...(outcome === "failed"
              ? { errorMessage: event.properties.message ?? "OpenCode execution failed." }
              : {}),
            interrupted: outcome === "interrupted",
          });
        }
        break;
      }
      case "message.updated": {
        context.messageRoleById.set(event.properties.info.id, event.properties.info.role);
        context.messageSnapshotKeyById.set(
          event.properties.info.id,
          openCodeSnapshotKey(event.properties.info),
        );
        if (event.properties.info.role === "assistant") {
          const assistantMessage = event.properties.info;
          trackActiveTurnAssistantFinish(context, turnId, {
            info: {
              ...assistantMessage,
              role: "assistant",
            },
            parts: [],
          });
          const selectedModel = context.session.model;
          const maxTokens =
            selectedModel !== undefined
              ? context.modelContextLimitBySlug.get(selectedModel)
              : undefined;
          const normalizedUsage = normalizeOpenCodeTokenUsage(assistantMessage.tokens, maxTokens);
          const usageKey =
            normalizedUsage !== undefined
              ? buildOpenCodeTokenUsageKey({
                  messageId: assistantMessage.id,
                  tokens: assistantMessage.tokens,
                  maxTokens,
                })
              : undefined;
          const cost = nonNegativeFiniteNumber(assistantMessage.cost);
          if (cost !== undefined) {
            context.latestTurnCostUsd = cost;
          }
          if (
            normalizedUsage !== undefined &&
            usageKey !== undefined &&
            usageKey !== context.lastEmittedTokenUsageKey
          ) {
            context.lastKnownTokenUsage = normalizedUsage;
            context.lastEmittedTokenUsageKey = usageKey;
            yield* emit(context, {
              ...buildEventBase({
                threadId: context.session.threadId,
                turnId,
                raw: event,
              }),
              type: "thread.token-usage.updated",
              payload: {
                usage: normalizedUsage,
              },
            });
          }

          for (const part of context.partById.partsForMessage(event.properties.info.id)) {
            const resolvedPart = applyPendingTextDeltaToPart(context, part);
            if (resolvedPart !== part) {
              context.partById.set(resolvedPart.id, resolvedPart);
            }
            yield* emitAssistantTextDelta(context, resolvedPart, turnId, event);
          }
        }
        break;
      }

      case "message.removed": {
        forgetOpenCodeMessage(context, event.properties.messageID);
        break;
      }

      case "message.part.removed": {
        forgetOpenCodePart(context, event.properties.partID);
        break;
      }

      case "message.part.delta": {
        const delta = event.properties.delta;
        if (delta.length === 0) {
          break;
        }
        const existingPart = context.partById.get(event.properties.partID);
        if (!existingPart) {
          bufferPendingTextDelta(
            context,
            event.properties.partID,
            event.properties.messageID,
            delta,
          );
          break;
        }
        const resolvedPart = applyPendingTextDeltaToPart(context, existingPart);
        if (resolvedPart !== existingPart) {
          context.partById.set(event.properties.partID, resolvedPart);
        }
        const role = messageRoleForPart(context, resolvedPart);
        if (role !== "assistant") {
          bufferPendingTextDelta(
            context,
            event.properties.partID,
            event.properties.messageID,
            delta,
          );
          break;
        }
        if (!shouldProjectOpenCodeTextPart(resolvedPart)) {
          break;
        }
        const streamKind = resolveTextStreamKind(resolvedPart);
        const previousText =
          context.emittedTextByPartId.get(event.properties.partID) ??
          textFromPart(resolvedPart) ??
          "";
        const { nextText, deltaToEmit } = appendOpenCodeAssistantTextDelta(previousText, delta);
        if (deltaToEmit.length === 0) {
          break;
        }
        markOpenCodeTurnCompletionActivity(context, turnId);
        context.emittedTextByPartId.set(event.properties.partID, nextText);
        if (resolvedPart.type === "text" || resolvedPart.type === "reasoning") {
          const nextPart = {
            ...resolvedPart,
            text: nextText,
          } satisfies Part;
          context.partById.set(event.properties.partID, nextPart);
          context.partSnapshotKeyById.set(event.properties.partID, openCodeSnapshotKey(nextPart));
        }
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: event.properties.partID,
            raw: event,
          }),
          type: "content.delta",
          payload: {
            streamKind,
            delta: deltaToEmit,
          },
        });
        break;
      }

      case "message.part.updated": {
        const part = applyPendingTextDeltaToPart(context, event.properties.part);
        context.partById.set(part.id, retainedOpenCodePart(part));
        context.partSnapshotKeyById.set(part.id, openCodeSnapshotKey(part));
        const messageRole = messageRoleForPart(context, part);

        // OpenCode injects background-task settlement into the parent as a synthetic user text part; read it before the synthetic filter drops it.
        if (part.type === "text" && part.synthetic === true && messageRole !== "assistant") {
          const settlement = detectOpenCodeBackgroundTaskSettlement(part.text);
          if (settlement !== null) {
            yield* settleOpenCodeBackgroundTask(context, {
              taskId: settlement.taskId,
              status: settlement.status,
              summary: settlement.summary,
              raw: event,
            });
          }
        }

        if (messageRole === "assistant") {
          if (
            turnId !== undefined &&
            context.activeTurnId === turnId &&
            context.activeTurnFinalAssistantMessageId === part.messageID
          ) {
            markOpenCodeTurnCompletionActivity(context, turnId);
          }
          yield* emitAssistantTextDelta(context, part, turnId, event);
        }

        if (part.type === "tool") {
          rememberRelatedOpenCodeSession(context, part);
          const subagentSpawn = openCodeSubagentSpawnFromPart(part);
          const isSubagentChild =
            subagentSpawn !== null && subagentSpawn.childSessionId !== context.openCodeSessionId;
          {
            const backgroundTaskStart = detectOpenCodeBackgroundTaskStart(part);
            if (backgroundTaskStart !== null) {
              yield* registerOpenCodeBackgroundTask(context, {
                start: backgroundTaskStart,
                toolUseId: part.callID,
                turnId,
                raw: event,
              });
            }
            const backgroundShell = detectOpenCodeBackgroundShell(part);
            if (backgroundShell !== null) {
              yield* registerOpenCodeBackgroundShellTask(context, {
                shell: backgroundShell,
                toolUseId: part.callID,
                turnId,
                raw: event,
              });
            }
          }
          const itemType = toToolLifecycleItemType(part.tool);
          const title =
            part.state.status === "running" ? part.state.title?.trim() || part.tool : part.tool;
          const detail = detailFromToolPart(part);
          const payload = {
            itemType,
            ...(part.state.status === "error"
              ? { status: "failed" as const }
              : part.state.status === "completed"
                ? { status: "completed" as const }
                : { status: "inProgress" as const }),
            ...(title ? { title } : {}),
            ...(detail ? { detail } : {}),
            data: {
              tool: part.tool,
              toolName: part.tool,
              toolCallId: part.callID,
              callID: part.callID,
              ...("input" in part.state ? { input: part.state.input } : {}),
              state: part.state,
              ...(isSubagentChild && subagentSpawn
                ? {
                    receiverThreadId: subagentSpawn.childSessionId,
                    receiverAgents: [
                      {
                        threadId: subagentSpawn.childSessionId,
                        ...(subagentSpawn.description !== undefined
                          ? { nickname: subagentSpawn.description }
                          : {}),
                        ...(subagentSpawn.subagentType !== undefined
                          ? { agentType: subagentSpawn.subagentType }
                          : {}),
                        ...(subagentSpawn.prompt !== undefined
                          ? { prompt: subagentSpawn.prompt }
                          : {}),
                      },
                    ],
                  }
                : {}),
            },
          };
          const runtimeEvent: ProviderRuntimeEvent = {
            ...buildEventBase({
              threadId: context.session.threadId,
              turnId,
              itemId: part.callID,
              createdAt: toolStateCreatedAt(part),
              raw: event,
            }),
            type:
              part.state.status === "pending"
                ? "item.started"
                : part.state.status === "completed" || part.state.status === "error"
                  ? "item.completed"
                  : "item.updated",
            payload,
          };
          yield* emit(context, runtimeEvent);
          if (isSubagentChild && !context.subagentSessions.has(subagentSpawn.childSessionId)) {
            const childContext = ensureSubagentSession(context, subagentSpawn.childSessionId);
            childContext.allowNativeContinuation = true;
            yield* ensureSubagentTurn(childContext);
            if (subagentSpawn.prompt !== undefined) {
              yield* emit(childContext, {
                ...buildEventBase({
                  threadId: childContext.session.threadId,
                  itemId: `subagent-brief:${subagentSpawn.childSessionId}`,
                  raw: event,
                }),
                type: "item.completed",
                payload: {
                  itemType: "user_message",
                  status: "completed",
                  title: "Subagent brief",
                  detail: subagentSpawn.prompt,
                },
              });
            }
          }
        }

        if (part.type === "compaction") {
          yield* emitContextCompactionProgress(context, {
            turnId,
            raw: event,
            detail: part.overflow
              ? "Compacting context after provider context overflow"
              : "Compacting context",
            data: {
              auto: part.auto,
              ...(part.overflow !== undefined ? { overflow: part.overflow } : {}),
              ...(part.tail_start_id ? { tailStartId: part.tail_start_id } : {}),
            },
          });
        }
        break;
      }

      case "permission.asked": {
        if (
          context.pendingPermissions.has(event.properties.id) ||
          context.policyResolvedPermissionIds.has(event.properties.id) ||
          context.locallyResolvedPermissionIds.has(event.properties.id)
        ) {
          break;
        }
        // A permission recovered with no active turn has no trustworthy mode; fail closed so an interrupted Plan turn is never treated as Full Access.
        const policyReply = resolveOpenCodePermissionPolicyReply({
          runtimeMode: context.session.runtimeMode,
          interactionMode: context.activeInteractionMode,
          activeTurn: turnId !== undefined && context.activeTurnId === turnId,
          computerControlEnabled: context.enableComputerControl === true,
          autoApproveQooqiTools: context.autoApproveQooqiTools === true,
          gatewaySessionActive: context.gatewaySessionLease !== undefined,
          permission: event.properties.permission,
          metadata: event.properties.metadata,
        });
        if (policyReply !== undefined) {
          context.policyResolvedPermissionIds.add(event.properties.id);
          const replyExit = yield* Effect.exit(
            runOpenCodeSdk("permission.reply", () =>
              context.client.permission.reply({
                requestID: event.properties.id,
                reply: policyReply,
              }),
            ),
          );
          if (Exit.isSuccess(replyExit)) {
            break;
          }
          context.policyResolvedPermissionIds.delete(event.properties.id);
          const detail = openCodeRuntimeErrorDetail(Cause.squash(replyExit.cause));
          yield* Effect.logWarning(
            `${adapterConfig.displayName} permission policy reply failed`,
            Cause.squash(replyExit.cause),
          );
          // A Full-access or Plan turn must never degrade into a human approval; abort the provider turn and surface a failure.
          yield* runOpenCodeSdk("session.abort", () =>
            context.client.session.abort({ sessionID: context.openCodeSessionId }),
          ).pipe(Effect.ignore({ log: true }));
          if (turnId !== undefined && context.activeTurnId === turnId) {
            yield* completeOpenCodeTurn(context, {
              turnId,
              raw: event,
              errorMessage: `${adapterConfig.displayName} could not apply ${policyReply === "reject" ? "Plan-mode" : context.session.runtimeMode === "full-access" ? "Full-access" : "Computer"} permission policy: ${detail}`,
            });
          } else {
            yield* emit(context, {
              ...buildEventBase({ threadId: context.session.threadId, raw: event }),
              type: "runtime.warning",
              payload: {
                message: `${adapterConfig.displayName} could not apply its permission policy.`,
                detail,
              },
            });
          }
          break;
        }
        context.pendingPermissions.set(event.properties.id, event.properties);
        context.pendingPermissionOwners.set(event.properties.id, context);
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            requestId: event.properties.id,
            raw: event,
          }),
          type: "request.opened",
          payload: {
            requestType: mapPermissionToRequestType(event.properties.permission),
            detail:
              event.properties.patterns.length > 0
                ? event.properties.patterns.join("\n")
                : event.properties.permission,
            args: event.properties.metadata,
          },
        });
        break;
      }

      case "permission.replied": {
        if (context.policyResolvedPermissionIds.has(event.properties.requestID)) {
          break;
        }
        if (context.locallyResolvedPermissionIds.has(event.properties.requestID)) {
          break;
        }
        yield* settlePendingHumanPermission(context, {
          requestId: event.properties.requestID,
          decision: mapPermissionDecision(event.properties.reply),
          raw: event,
          suppressLateRuntimeEvents: false,
        });
        break;
      }

      case "question.asked": {
        if (context.pendingQuestions.has(event.properties.id)) {
          break;
        }
        context.pendingQuestions.set(event.properties.id, event.properties);
        context.pendingQuestionOwners.set(event.properties.id, context);
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            requestId: event.properties.id,
            raw: event,
          }),
          type: "user-input.requested",
          payload: {
            questions: normalizeQuestionRequest(event.properties),
          },
        });
        break;
      }

      case "question.replied":
      case "question.rejected": {
        const request = context.pendingQuestions.get(event.properties.requestID);
        const replies = event.type === "question.replied" ? event.properties.answers : [];
        const answers =
          event.type === "question.replied"
            ? Object.fromEntries(
                (request?.questions ?? []).map((question, index) => [
                  openCodeQuestionId(index, question),
                  replies[index]?.join(", ") ?? "",
                ]),
              )
            : {};
        yield* settlePendingQuestion(context, event.properties.requestID, answers, event);
        break;
      }

      case "todo.updated": {
        const tasksPayload = normalizeOpenCodeTodoTasks(event.properties.todos);
        if (!tasksPayload) {
          break;
        }
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            raw: event,
          }),
          type: "turn.tasks.updated",
          payload: tasksPayload,
        });
        break;
      }

      case "session.status": {
        if (backgroundTaskId !== undefined) {
          if (event.properties.status.type === "idle") {
            yield* settleOpenCodeBackgroundTask(context, {
              taskId: backgroundTaskId,
              status: "completed",
              raw: event,
            });
            if (context.subagentRefs !== undefined && turnId) {
              yield* completeOpenCodeTurn(context, {
                turnId,
                raw: event,
                totalCostUsd: context.latestTurnCostUsd,
              });
            }
          }
          break;
        }
        if (event.properties.status.type === "busy") {
          updateProviderSession(context, {
            status: "running",
            activeTurnId: turnId,
          });
        }

        if (event.properties.status.type === "retry") {
          yield* emit(context, {
            ...buildEventBase({
              threadId: context.session.threadId,
              turnId,
              raw: event,
            }),
            type: "runtime.warning",
            payload: {
              message: `${adapterConfig.displayName} is retrying the request.`,
              willRetry: true,
              detail: event.properties.status,
            },
          });
          break;
        }

        if (event.properties.status.type === "idle" && turnId) {
          if (yield* deferPrematureIdleCompletion(context, turnId, event)) {
            break;
          }
          yield* completeOpenCodeTurn(context, {
            turnId,
            raw: event,
            totalCostUsd: context.latestTurnCostUsd,
          });
        }
        break;
      }

      case "session.idle": {
        if (backgroundTaskId !== undefined) {
          yield* settleOpenCodeBackgroundTask(context, {
            taskId: backgroundTaskId,
            status: "completed",
            raw: event,
          });
          if (context.subagentRefs !== undefined && turnId) {
            yield* completeOpenCodeTurn(context, {
              turnId,
              raw: event,
              totalCostUsd: context.latestTurnCostUsd,
            });
          }
          break;
        }
        if (turnId) {
          if (yield* deferPrematureIdleCompletion(context, turnId, event)) {
            break;
          }
          yield* completeOpenCodeTurn(context, {
            turnId,
            raw: event,
            totalCostUsd: context.latestTurnCostUsd,
          });
        }
        break;
      }

      case "session.next.text.delta": {
        if (!turnId || event.properties.delta.length === 0) {
          break;
        }
        const itemId = openCodeNextTextItemId(turnId);
        const previousText = context.emittedTextByPartId.get(itemId) ?? "";
        const { nextText, deltaToEmit } = appendOpenCodeAssistantTextDelta(
          previousText,
          event.properties.delta,
        );
        if (deltaToEmit.length === 0) {
          break;
        }
        context.emittedTextByPartId.set(itemId, nextText);
        markOpenCodeTurnCompletionActivity(context, turnId);
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId,
            createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
            raw: event,
          }),
          type: "content.delta",
          payload: {
            streamKind: "assistant_text",
            delta: deltaToEmit,
          },
        });
        break;
      }

      case "session.next.text.ended": {
        if (!turnId) {
          break;
        }
        const itemId = openCodeNextTextItemId(turnId);
        const text = event.properties.text;
        const previousText = context.emittedTextByPartId.get(itemId) ?? "";
        const { latestText, deltaToEmit } = mergeOpenCodeAssistantText(previousText, text);
        context.emittedTextByPartId.set(itemId, latestText);
        if (deltaToEmit.length > 0) {
          markOpenCodeTurnCompletionActivity(context, turnId);
          yield* emit(context, {
            ...buildEventBase({
              threadId: context.session.threadId,
              turnId,
              itemId,
              createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
              raw: event,
            }),
            type: "content.delta",
            payload: {
              streamKind: "assistant_text",
              delta: deltaToEmit,
            },
          });
        }
        if (!context.completedAssistantPartIds.has(itemId)) {
          context.completedAssistantPartIds.add(itemId);
          yield* emit(context, {
            ...buildEventBase({
              threadId: context.session.threadId,
              turnId,
              itemId,
              createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
              raw: event,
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
        break;
      }

      case "session.next.reasoning.delta": {
        if (!turnId || event.properties.delta.length === 0) {
          break;
        }
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: event.properties.reasoningID,
            createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
            raw: event,
          }),
          type: "content.delta",
          payload: {
            streamKind: "reasoning_text",
            delta: event.properties.delta,
          },
        });
        break;
      }

      case "session.next.reasoning.ended": {
        if (!turnId) {
          break;
        }
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: event.properties.reasoningID,
            createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
            raw: event,
          }),
          type: "item.completed",
          payload: {
            itemType: "reasoning",
            status: "completed",
            title: "Reasoning",
            ...(event.properties.text ? { detail: event.properties.text } : {}),
          },
        });
        break;
      }

      case "session.next.shell.started": {
        if (!turnId) {
          break;
        }
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: event.properties.callID,
            createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
            raw: event,
          }),
          type: "item.started",
          payload: {
            itemType: "command_execution",
            status: "inProgress",
            title: "Ran command",
            detail: event.properties.command,
            data: {
              tool: "shell",
              toolName: "shell",
              toolCallId: event.properties.callID,
              callID: event.properties.callID,
              command: event.properties.command,
              sessionID: event.properties.sessionID,
            },
          },
        });
        break;
      }

      case "session.next.shell.ended": {
        if (!turnId) {
          break;
        }
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: event.properties.callID,
            createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
            raw: event,
          }),
          type: "item.completed",
          payload: {
            itemType: "command_execution",
            status: "completed",
            title: "Ran command",
            ...(event.properties.output ? { detail: event.properties.output } : {}),
            data: {
              tool: "shell",
              toolName: "shell",
              toolCallId: event.properties.callID,
              callID: event.properties.callID,
              output: event.properties.output,
              sessionID: event.properties.sessionID,
            },
          },
        });
        break;
      }

      case "session.next.tool.called": {
        if (!turnId) {
          break;
        }
        rememberOpenCodeToolInput(
          context,
          event.properties.callID,
          event.properties.tool,
          event.properties.input,
        );
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: event.properties.callID,
            createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
            raw: event,
          }),
          type: "item.started",
          payload: {
            itemType: toToolLifecycleItemType(event.properties.tool),
            status: "inProgress",
            title: event.properties.tool,
            data: {
              tool: event.properties.tool,
              toolName: event.properties.tool,
              toolCallId: event.properties.callID,
              callID: event.properties.callID,
              input: event.properties.input,
              provider: event.properties.provider,
            },
          },
        });
        break;
      }

      case "session.next.tool.progress":
      case "session.next.tool.success": {
        if (!turnId) {
          break;
        }
        const detail = openCodeToolContentText(event.properties.content);
        // This stream reports a subagent launch as a tool result, never a tool part, so the hand-off must be read here or the task stays invisible.
        const toolCallId = event.properties.callID;
        const toolLaunch = context.toolInputByCallId.get(toolCallId);
        if (event.type === "session.next.tool.success") {
          context.toolInputByCallId.delete(toolCallId);
          const backgroundTaskStart = detectOpenCodeBackgroundTaskStartFromToolResult({
            tool: toolLaunch?.tool,
            input: toolLaunch?.input,
            structured: event.properties.structured,
            outputText: detail,
          });
          if (backgroundTaskStart !== null) {
            yield* registerOpenCodeBackgroundTask(context, {
              start: backgroundTaskStart,
              toolUseId: toolCallId,
              turnId,
              raw: event,
            });
          }
          const backgroundShell = detectOpenCodeBackgroundShellFromToolResult({
            tool: toolLaunch?.tool,
            input: toolLaunch?.input,
            structured: event.properties.structured,
            outputText: detail,
          });
          if (backgroundShell !== null) {
            yield* registerOpenCodeBackgroundShellTask(context, {
              shell: backgroundShell,
              toolUseId: toolCallId,
              turnId,
              raw: event,
            });
          }
        }
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: event.properties.callID,
            createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
            raw: event,
          }),
          type: event.type === "session.next.tool.success" ? "item.completed" : "item.updated",
          payload: {
            itemType: "dynamic_tool_call",
            status: event.type === "session.next.tool.success" ? "completed" : "inProgress",
            ...(detail ? { detail } : {}),
            data: {
              toolCallId: event.properties.callID,
              callID: event.properties.callID,
              structured: event.properties.structured,
              content: event.properties.content,
              ...("provider" in event.properties ? { provider: event.properties.provider } : {}),
            },
          },
        });
        break;
      }

      case "session.next.tool.failed": {
        if (!turnId) {
          break;
        }
        context.toolInputByCallId.delete(event.properties.callID);
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            itemId: event.properties.callID,
            createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
            raw: event,
          }),
          type: "item.completed",
          payload: {
            itemType: "dynamic_tool_call",
            status: "failed",
            detail: event.properties.error.message,
            data: {
              toolCallId: event.properties.callID,
              callID: event.properties.callID,
              error: event.properties.error,
              provider: event.properties.provider,
            },
          },
        });
        break;
      }

      case "session.next.step.ended": {
        if (!turnId) {
          break;
        }
        const selectedModel = context.session.model;
        const maxTokens =
          selectedModel !== undefined
            ? context.modelContextLimitBySlug.get(selectedModel)
            : undefined;
        const normalizedUsage = normalizeOpenCodeTokenUsage(event.properties.tokens, maxTokens);
        if (normalizedUsage !== undefined) {
          context.lastKnownTokenUsage = normalizedUsage;
          yield* emit(context, {
            ...buildEventBase({
              threadId: context.session.threadId,
              turnId,
              createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
              raw: event,
            }),
            type: "thread.token-usage.updated",
            payload: {
              usage: normalizedUsage,
            },
          });
        }
        context.latestTurnCostUsd = nonNegativeFiniteNumber(event.properties.cost);
        if (isOpenCodeToolCallFinish(event.properties.finish)) {
          context.activeTurnSawToolCallFinish = true;
        }
        if (isOpenCodeTerminalStepFinish(event.properties.finish)) {
          yield* completeOpenCodeTurn(context, {
            turnId,
            raw: event,
            totalCostUsd: context.latestTurnCostUsd,
          });
        }
        break;
      }

      case "session.next.step.failed": {
        const message = event.properties.error.message || "OpenCode session failed.";
        if (turnId) {
          yield* completeOpenCodeTurn(context, {
            turnId,
            raw: event,
            errorMessage: message,
          });
        } else {
          updateProviderSession(
            context,
            {
              status: "error",
              lastError: message,
            },
            { clearActiveTurnId: true },
          );
        }
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            raw: event,
          }),
          type: "runtime.error",
          payload: {
            message,
            class: "provider_error",
            detail: event.properties.error,
          },
        });
        break;
      }

      case "session.next.retried": {
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            turnId,
            createdAt: isoFromOpenCodeTimestamp(event.properties.timestamp),
            raw: event,
          }),
          type: "runtime.warning",
          payload: {
            message: `${adapterConfig.displayName} is retrying the request.`,
            willRetry: true,
            detail: event.properties,
          },
        });
        break;
      }

      case "session.compacted": {
        yield* emitContextCompacted(context, { turnId, raw: event });
        break;
      }

      case "session.error": {
        if (backgroundTaskId !== undefined) {
          yield* settleOpenCodeBackgroundTask(context, {
            taskId: backgroundTaskId,
            status: "failed",
            summary: sessionErrorMessage(event.properties.error),
            raw: event,
          });
          if (context.subagentRefs !== undefined && turnId) {
            yield* completeOpenCodeTurn(context, {
              turnId,
              raw: event,
              errorMessage: sessionErrorMessage(event.properties.error),
            });
          }
          break;
        }
        const message = sessionErrorMessage(event.properties.error);
        if (isOpenCodeContextOverflowError(event.properties.error)) {
          updateProviderSession(
            context,
            {
              status: "running",
            },
            { clearLastError: true },
          );
          yield* emitContextCompactionProgress(context, {
            turnId,
            raw: event,
            detail: message,
            data: {
              state: "context_overflow",
            },
          });
          break;
        }
        const activeTurnId = context.activeTurnId;
        yield* clearActiveTurnState(context);
        updateProviderSession(
          context,
          {
            status: "error",
            lastError: message,
          },
          { clearActiveTurnId: true },
        );
        if (activeTurnId) {
          yield* emit(context, {
            ...buildEventBase({
              threadId: context.session.threadId,
              turnId: activeTurnId,
              raw: event,
            }),
            type: "turn.completed",
            payload: {
              state: "failed",
              errorMessage: message,
            },
          });
        }
        yield* emit(context, {
          ...buildEventBase({
            threadId: context.session.threadId,
            raw: event,
          }),
          type: "runtime.error",
          payload: {
            message,
            class: "provider_error",
            detail: event.properties.error,
          },
        });
        break;
      }

      default:
        break;
    }
  });

  const reconcilePendingOpenCodeInteractions = Effect.fn("reconcilePendingOpenCodeInteractions")(
    function* (context: OpenCodeSessionContext) {
      yield* refreshRelatedOpenCodeSessions(context).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `${adapterConfig.displayName} pending child-session reconciliation failed`,
            Cause.squash(cause),
          ),
        ),
      );
      const [permissions, questions] = yield* Effect.all([
        runOpenCodeSdk("permission.list", () => context.client.permission.list()).pipe(
          Effect.map((response) => response.data ?? []),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `${adapterConfig.displayName} pending permission reconciliation failed`,
              Cause.squash(cause),
            ).pipe(Effect.as([] as ReadonlyArray<PermissionRequest>)),
          ),
        ),
        runOpenCodeSdk("question.list", () => context.client.question.list()).pipe(
          Effect.map((response) => response.data ?? []),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `${adapterConfig.displayName} pending question reconciliation failed`,
              Cause.squash(cause),
            ).pipe(Effect.as([] as ReadonlyArray<QuestionRequest>)),
          ),
        ),
      ]);
      const belongsToSessionTree = (sessionId: string) =>
        sessionId === context.openCodeSessionId || context.relatedSessionIds.has(sessionId);

      for (const request of permissions) {
        if (!belongsToSessionTree(request.sessionID)) {
          continue;
        }
        yield* handleSubscribedEvent(context, {
          type: "permission.asked",
          properties: request,
        } as OpenCodeSubscribedEvent);
      }
      for (const request of questions) {
        if (!belongsToSessionTree(request.sessionID)) {
          continue;
        }
        yield* handleSubscribedEvent(context, {
          type: "question.asked",
          properties: request,
        } as OpenCodeSubscribedEvent);
      }
    },
  );

  const captureTurnSnapshotWatchdogBaseline = Effect.fn("captureTurnSnapshotWatchdogBaseline")(
    function* (context: OpenCodeSessionContext) {
      const knownMessageIds = collectKnownOpenCodeMessageIds(context);
      const snapshotsExit = yield* Effect.exit(rememberCurrentMessageSnapshots(context));
      if (Exit.isSuccess(snapshotsExit)) {
        for (const messageId of snapshotsExit.value) {
          knownMessageIds.add(messageId);
        }
        return {
          canStartWatchdog: true,
          messageIds: knownMessageIds,
        } as const;
      }

      if (knownMessageIds.size > 0) {
        return {
          canStartWatchdog: true,
          messageIds: knownMessageIds,
        } as const;
      }

      yield* writeNativeEventBestEffort(context.session.threadId, {
        observedAt: nowIso(),
        event: {
          provider,
          threadId: context.session.threadId,
          providerThreadId: context.openCodeSessionId,
          type: "turn.snapshot-watchdog.disabled",
          detail: openCodeRuntimeErrorDetail(Cause.squash(snapshotsExit.cause)),
        },
      });
      return {
        canStartWatchdog: false,
        messageIds: knownMessageIds,
      } as const;
    },
  );

  const replayOpenCodeMessageSnapshots: (
    context: OpenCodeSessionContext,
    snapshots: ReadonlyArray<OpenCodeMessageSnapshot>,
    turnId: TurnId,
  ) => Effect.Effect<void> = Effect.fn("replayOpenCodeMessageSnapshots")(function* (
    context: OpenCodeSessionContext,
    snapshots: ReadonlyArray<OpenCodeMessageSnapshot>,
    turnId: TurnId,
  ) {
    for (const snapshot of snapshots) {
      if (context.activeTurnId !== turnId) return;
      const messageKey = openCodeSnapshotKey(snapshot.info);
      if (context.messageSnapshotKeyById.get(snapshot.info.id) !== messageKey) {
        yield* handleSubscribedEvent(
          context,
          {
            type: "message.updated",
            properties: {
              sessionID: context.openCodeSessionId,
              info: snapshot.info,
            },
          } as OpenCodeSubscribedEvent,
          turnId,
        );
      }

      for (const part of snapshot.parts) {
        if (context.activeTurnId !== turnId) return;
        const partKey = openCodeSnapshotKey(part);
        if (context.partSnapshotKeyById.get(part.id) === partKey) {
          continue;
        }
        yield* handleSubscribedEvent(
          context,
          {
            type: "message.part.updated",
            properties: {
              sessionID: context.openCodeSessionId,
              part,
            },
          } as OpenCodeSubscribedEvent,
          turnId,
        );
      }
    }

    if (context.activeTurnId !== turnId) {
      return;
    }
  });

  // The SSE stream can drop or delay the terminal `session.idle`, leaving a turn stuck "working"; poll status and pull messages only once idle.
  const startTurnSnapshotWatchdog: (
    context: OpenCodeSessionContext,
    turnId: TurnId,
    baselineMessageIds: ReadonlySet<string>,
  ) => Effect.Effect<void> = Effect.fn("startTurnSnapshotWatchdog")(function* (
    context: OpenCodeSessionContext,
    turnId: TurnId,
    baselineMessageIds: ReadonlySet<string>,
  ) {
    yield* Effect.gen(function* () {
      let idlePollsWithFinalMessage = 0;

      while (!(yield* Ref.get(context.stopped)) && context.activeTurnId === turnId) {
        yield* Effect.sleep(500);
        if (context.activeTurnId !== turnId) return;

        const statusExit = yield* Effect.exit(
          runOpenCodeSdk("session.status", () =>
            context.client.session.status({
              directory: context.directory,
            }),
          ),
        );

        if (context.activeTurnId !== turnId) return;
        const statusKnown = Exit.isSuccess(statusExit);
        const status = statusKnown ? statusExit.value.data?.[context.openCodeSessionId] : undefined;
        const sessionBusy = status?.type === "busy" || status?.type === "retry";

        let hasFinalAssistantMessage = false;
        if (statusKnown && !sessionBusy) {
          const snapshotsExit = yield* Effect.exit(loadCurrentMessageSnapshots(context));
          if (Exit.isSuccess(snapshotsExit)) {
            yield* replayOpenCodeMessageSnapshots(context, snapshotsExit.value, turnId);
            hasFinalAssistantMessage = snapshotsExit.value.some(
              (snapshot) =>
                !baselineMessageIds.has(snapshot.info.id) &&
                isFinalAssistantMessageSnapshot(snapshot),
            );
          }
        }

        if (!statusKnown || sessionBusy) {
          idlePollsWithFinalMessage = 0;
          continue;
        }

        if (isOpenCodeV2Client(context.client)) {
          if (context.activeTurnId !== turnId) return;
          const outcome = yield* runOpenCodeSdk("session.outcome", (signal) =>
            openCodeV2ExecutionOutcome(context.client, context.openCodeSessionId, signal),
          ).pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (context.activeTurnId !== turnId) return;
          if (outcome) yield* handleSubscribedEvent(context, outcome, turnId);
          continue;
        }

        idlePollsWithFinalMessage = hasFinalAssistantMessage ? idlePollsWithFinalMessage + 1 : 0;
        if (idlePollsWithFinalMessage < 1 || context.activeTurnId !== turnId) {
          continue;
        }

        yield* handleSubscribedEvent(
          context,
          {
            type: "session.status",
            properties: {
              sessionID: context.openCodeSessionId,
              status: { type: "idle" },
            },
          } as OpenCodeSubscribedEvent,
          turnId,
        );
        return;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        writeNativeEventBestEffort(context.session.threadId, {
          observedAt: nowIso(),
          event: {
            provider,
            threadId: context.session.threadId,
            providerThreadId: context.openCodeSessionId,
            type: "turn.snapshot-watchdog.error",
            turnId,
            detail: openCodeRuntimeErrorDetail(Cause.squash(cause)),
          },
        }),
      ),
      Effect.forkIn(context.sessionScope),
    );
  });

  const startEventPump = Effect.fn("startEventPump")(function* (context: OpenCodeSessionContext) {
    const eventsAbortController = context.eventsAbortController;
    yield* Scope.addFinalizer(
      context.sessionScope,
      Effect.sync(() => eventsAbortController.abort()),
    );

    yield* Effect.gen(function* () {
      let reconnectAttempt = 0;
      let consecutiveDisconnects = 0;
      let deliveredEvent = false;
      while (!eventsAbortController.signal.aborted && !(yield* Ref.get(context.stopped))) {
        const subscriptionExit = yield* Effect.exit(
          Effect.gen(function* () {
            const subscription = yield* runOpenCodeSdk("event.subscribe", () =>
              context.client.event.subscribe(undefined, {
                signal: eventsAbortController.signal,
              }),
            );
            yield* Deferred.succeed(context.eventsReady, undefined);
            yield* reconcilePendingOpenCodeInteractions(context).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  `${adapterConfig.displayName} pending interaction reconciliation failed`,
                  Cause.squash(cause),
                ),
              ),
            );
            yield* reconcileOpenCodeBackgroundShellTasks(context).pipe(Effect.forkScoped);
            yield* Stream.fromAsyncIterable(
              subscription.stream,
              (cause) =>
                new OpenCodeRuntimeError({
                  operation: "event.subscribe",
                  detail: openCodeRuntimeErrorDetail(cause),
                  cause,
                }),
            ).pipe(
              Stream.runForEach((event) => {
                deliveredEvent = true;
                return handleSubscribedEvent(context, event);
              }),
            );
          }).pipe(Effect.scoped),
        );
        if (eventsAbortController.signal.aborted || (yield* Ref.get(context.stopped))) {
          return;
        }

        context.nativeTranscriptNeedsReconciliation = true;
        for (const child of context.subagentSessions.values()) {
          if (child.activeTurnId !== undefined) {
            child.nativeTranscriptNeedsReconciliation = true;
          }
        }
        const delayMs =
          OPENCODE_EVENT_RECONNECT_DELAYS_MS[
            Math.min(reconnectAttempt, OPENCODE_EVENT_RECONNECT_DELAYS_MS.length - 1)
          ] ?? OPENCODE_EVENT_RECONNECT_DELAYS_MS[0];
        reconnectAttempt += 1;
        consecutiveDisconnects = deliveredEvent ? 1 : consecutiveDisconnects + 1;
        deliveredEvent = false;
        yield* Effect.sleep(delayMs);
        if (eventsAbortController.signal.aborted || (yield* Ref.get(context.stopped))) {
          return;
        }
        const detail = Exit.isFailure(subscriptionExit)
          ? openCodeRuntimeErrorDetail(Cause.squash(subscriptionExit.cause))
          : `${adapterConfig.displayName} event stream ended.`;
        if (consecutiveDisconnects < 2) {
          continue;
        }
        yield* emit(context, {
          ...buildEventBase({ threadId: context.session.threadId }),
          type: "runtime.warning",
          payload: {
            message: `${adapterConfig.displayName} event stream disconnected; reconnecting.`,
            detail,
          },
        });
      }
    }).pipe(Effect.forkIn(context.sessionScope));

    if (!context.server.external && context.server.exitCode !== null) {
      yield* context.server.exitCode.pipe(
        Effect.flatMap((code) =>
          Effect.gen(function* () {
            if (yield* Ref.get(context.stopped)) {
              return;
            }
            yield* emitUnexpectedExit(
              context,
              `${adapterConfig.displayName} server exited unexpectedly (${code}).`,
            );
          }),
        ),
        Effect.forkIn(context.sessionScope),
      );
    }
  });

  return {
    settlePendingHumanPermission,
    settlePendingQuestion,
    captureTurnSnapshotWatchdogBaseline,
    startTurnSnapshotWatchdog,
    startEventPump,
  };
}
