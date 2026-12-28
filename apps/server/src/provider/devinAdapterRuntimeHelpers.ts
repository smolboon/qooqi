import {
  type EventId,
  type ProviderListModelsResult,
  type ProviderRuntimeEvent,
  RuntimeItemId,
  RuntimeTaskId,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { Cause, Deferred, Effect, Exit, Fiber, Option, type Semaphore } from "effect";
import type { ChildProcessSpawner } from "effect/unstable/process";
import { makeEffectProcessCommand } from "../platform/effectProcessRuntime.ts";
import { buildProviderChildEnvironment } from "../providerChildEnvironment.ts";
import {
  ProviderAdapterRequestError,
  type ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "./Errors.ts";
import { ACP_SUBAGENT_TOOL_KIND, mapAcpToAdapterError } from "./acp/AcpAdapterSupport.ts";
import {
  type AcpThreadLock,
  scopeAcpToolCallStateForTurn,
} from "./acp/AcpAdapterSessionSupport.ts";
import { makeAcpToolCallEvent } from "./acp/AcpCoreRuntimeEvents.ts";
import type { AcpToolCallState } from "./acp/AcpRuntimeModel.ts";
import { runDevinAcpCompactionCommand } from "./acp/DevinAcpSupport.ts";
import type { DevinAdapterShape } from "./Services/DevinAdapter.ts";
import {
  asDevinSubagentToolCallState,
  buildDevinStaticModelDescriptors,
  collectStreamAsString,
  DEVIN_COMPACT_ABANDON_QUIET_MS,
  DEVIN_COMPACT_CANCEL_WAIT_MS,
  DEVIN_COMPACT_OUTCOME_MAX_WAIT_MS,
  DEVIN_COMPACT_OUTCOME_QUIET_MS,
  DEVIN_COMPACT_TIMEOUT_MS,
  DEVIN_MODEL_DISCOVERY_TIMEOUT_MS,
  devinProviderRefsForAgent,
  makeCachedDevinModelDiscovery,
  mergeDevinModelDescriptors,
  parseDevinCliModelList,
  PROVIDER,
  redactDevinDiscoveryError,
  type DevinBackgroundShellState,
  type DevinSessionContext,
  type DevinSubagentState,
} from "./devinAdapterHelpers.ts";

export type DevinMakeEventStamp = () => Effect.Effect<{
  readonly eventId: EventId;
  readonly createdAt: string;
}>;

export type DevinOfferRuntimeEvent = (
  lifecycleGeneration: string | undefined,
  event: ProviderRuntimeEvent,
) => Effect.Effect<void>;

export function createDevinModelDiscovery(deps: {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly discoveryLock: Semaphore.Semaphore;
}) {
  const { childProcessSpawner, discoveryLock } = deps;
  const discoverDevinModelsUncached = (
    binaryPath: string,
    environment?: Readonly<Record<string, string>>,
  ) => {
    const fallbackResult = {
      models: buildDevinStaticModelDescriptors(),
      source: "devin.static",
      cached: false,
    } satisfies ProviderListModelsResult;

    return Effect.gen(function* () {
      let discoveryError: string | undefined;
      const cliModels = yield* Effect.gen(function* () {
        const childEnv = buildProviderChildEnvironment({
          provider: PROVIDER,
          ...(environment ? { baseEnv: { ...process.env, ...environment } } : {}),
        });
        const child = yield* childProcessSpawner.spawn(
          makeEffectProcessCommand(binaryPath, ["models", "list", "--format", "json"], {
            env: childEnv,
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectStreamAsString(child.stdout),
            collectStreamAsString(child.stderr),
            child.exitCode.pipe(Effect.map(Number)),
          ],
          { concurrency: "unbounded" },
        );
        if (exitCode !== 0) {
          discoveryError = redactDevinDiscoveryError(
            stderr.trim() ||
              `Devin model discovery failed because '${binaryPath} models list' exited with code ${exitCode}.`,
          );
          return [];
        }
        return parseDevinCliModelList(stdout);
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            discoveryError = redactDevinDiscoveryError(error);
            return [];
          }),
        ),
      );

      if (cliModels.length === 0 && discoveryError === undefined) {
        discoveryError = `'${binaryPath} models list' returned no models.`;
      }

      const models =
        cliModels.length > 0 ? mergeDevinModelDescriptors([cliModels]) : fallbackResult.models;

      return {
        models,
        source: cliModels.length > 0 ? "devin-cli" : fallbackResult.source,
        cached: false,
        ...(discoveryError !== undefined ? { error: discoveryError } : {}),
      } satisfies ProviderListModelsResult;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(DEVIN_MODEL_DISCOVERY_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.succeed({
              ...fallbackResult,
              error: `Timed out after ${Math.round(DEVIN_MODEL_DISCOVERY_TIMEOUT_MS / 1000)}s while discovering Devin models via CLI.`,
            } satisfies ProviderListModelsResult),
          onSome: (result) => Effect.succeed(result),
        }),
      ),
    );
  };
  const discoverDevinModels = makeCachedDevinModelDiscovery({
    discoveryLock,
    discover: discoverDevinModelsUncached,
  });
  return discoverDevinModels;
}

export function createDevinSubagentAndShellEmitters(deps: {
  readonly offerRuntimeEvent: DevinOfferRuntimeEvent;
  readonly makeEventStamp: DevinMakeEventStamp;
}) {
  const { offerRuntimeEvent, makeEventStamp } = deps;
  const emitDevinSubagentStarted = (
    ctx: DevinSessionContext,
    subagent: DevinSubagentState,
    turnId: TurnId | undefined,
  ) =>
    Effect.gen(function* () {
      const providerRefs = devinProviderRefsForAgent(ctx, subagent.parentAgentId);
      const taskId = RuntimeTaskId.makeUnsafe(subagent.agentId);
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
        type: "task.started",
        ...stamp,
        provider: PROVIDER,
        threadId: ctx.threadId,
        turnId,
        ...(providerRefs ? { providerRefs } : {}),
        payload: {
          taskId,
          ...(subagent.interactionMode ? { interactionMode: subagent.interactionMode } : {}),
          ...((subagent.task ?? subagent.title)
            ? { description: subagent.task ?? subagent.title }
            : {}),
          taskType: "subagent",
          ...(subagent.profile ? { subagentType: subagent.profile } : {}),
          toolUseId: subagent.toolCallId,
        },
      });
      yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
        type: "task.updated",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId: ctx.threadId,
        turnId,
        ...(providerRefs ? { providerRefs } : {}),
        payload: {
          taskId,
          ...(subagent.interactionMode ? { interactionMode: subagent.interactionMode } : {}),
          status: "running",
          isBackgrounded: subagent.isBackground,
          toolUseId: subagent.toolCallId,
        },
      });
    });

  const emitDevinSubagentCompleted = (
    ctx: DevinSessionContext,
    subagent: DevinSubagentState,
    status: "completed" | "failed" | "stopped",
    turnId: TurnId | undefined,
    summary?: string,
    reconcilesStop = false,
    awaitingProviderConfirmation = false,
  ) =>
    Effect.gen(function* () {
      const providerRefs = devinProviderRefsForAgent(ctx, subagent.parentAgentId);
      yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
        type: "task.completed",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId: ctx.threadId,
        turnId,
        ...(providerRefs ? { providerRefs } : {}),
        payload: {
          taskId: RuntimeTaskId.makeUnsafe(subagent.agentId),
          ...(subagent.interactionMode ? { interactionMode: subagent.interactionMode } : {}),
          status,
          toolUseId: subagent.toolCallId,
          ...(summary ? { summary } : {}),
          ...(reconcilesStop ? { reconcilesStop: true } : {}),
          ...(awaitingProviderConfirmation ? { awaitingProviderConfirmation: true } : {}),
        },
      });
    });

  const emitDevinSubagentItemUpdate = (ctx: DevinSessionContext, subagent: DevinSubagentState) =>
    Effect.gen(function* () {
      const toolCall =
        ctx.devinToolCallStateById.get(subagent.toolCallId) ??
        ({
          toolCallId: subagent.toolCallId,
          kind: ACP_SUBAGENT_TOOL_KIND,
          data: {},
        } satisfies AcpToolCallState);
      const turnId = subagent.turnId;
      yield* offerRuntimeEvent(
        ctx.lifecycleGeneration,
        makeAcpToolCallEvent({
          stamp: yield* makeEventStamp(),
          provider: PROVIDER,
          threadId: ctx.threadId,
          turnId,
          toolCall: turnId
            ? scopeAcpToolCallStateForTurn(
                PROVIDER,
                turnId,
                asDevinSubagentToolCallState(toolCall, subagent),
              )
            : asDevinSubagentToolCallState(toolCall, subagent),
          providerRefs: devinProviderRefsForAgent(ctx, subagent.parentAgentId),
          rawPayload: {
            source: "qooqi-devin.subagent-control",
            toolCallId: subagent.toolCallId,
            agentId: subagent.agentId,
            status: subagent.status,
            background: subagent.isBackground,
          },
        }),
      );
    });

  const emitDevinBackgroundShellStarted = (
    ctx: DevinSessionContext,
    shell: DevinBackgroundShellState,
  ) =>
    Effect.gen(function* () {
      const providerRefs = devinProviderRefsForAgent(ctx, shell.parentAgentId);
      const taskId = RuntimeTaskId.makeUnsafe(shell.shellId);
      yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
        type: "task.started",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId: ctx.threadId,
        turnId: shell.turnId,
        ...(providerRefs ? { providerRefs } : {}),
        payload: {
          taskId,
          ...(shell.command ? { description: shell.command } : {}),
          taskType: "local_bash",
          toolUseId: shell.toolCallId,
        },
      });
      yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
        type: "task.updated",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId: ctx.threadId,
        turnId: shell.turnId,
        ...(providerRefs ? { providerRefs } : {}),
        payload: {
          taskId,
          status: "running",
          isBackgrounded: true,
          toolUseId: shell.toolCallId,
        },
      });
    });

  const emitDevinBackgroundShellCompleted = (
    ctx: DevinSessionContext,
    shell: DevinBackgroundShellState,
    status: "completed" | "failed" | "stopped",
    summary?: string,
    reconcilesStop = false,
    awaitingProviderConfirmation = false,
  ) =>
    Effect.gen(function* () {
      const providerRefs = devinProviderRefsForAgent(ctx, shell.parentAgentId);
      yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
        type: "task.completed",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId: ctx.threadId,
        turnId: shell.turnId,
        ...(providerRefs ? { providerRefs } : {}),
        payload: {
          taskId: RuntimeTaskId.makeUnsafe(shell.shellId),
          status,
          toolUseId: shell.toolCallId,
          ...(summary ? { summary } : {}),
          ...(reconcilesStop ? { reconcilesStop: true } : {}),
          ...(awaitingProviderConfirmation ? { awaitingProviderConfirmation: true } : {}),
        },
      });
    });
  return {
    emitDevinSubagentStarted,
    emitDevinSubagentCompleted,
    emitDevinSubagentItemUpdate,
    emitDevinBackgroundShellStarted,
    emitDevinBackgroundShellCompleted,
  };
}

export function createDevinCompactionController(deps: {
  readonly requireSession: (
    threadId: ThreadId,
  ) => Effect.Effect<DevinSessionContext, ProviderAdapterSessionNotFoundError>;
  readonly withThreadLock: AcpThreadLock;
  readonly offerRuntimeEvent: DevinOfferRuntimeEvent;
  readonly makeEventStamp: DevinMakeEventStamp;
  readonly waitForDevinQueuedTurnEventsDrained: (ctx: DevinSessionContext) => Effect.Effect<void>;
}) {
  const {
    requireSession,
    withThreadLock,
    offerRuntimeEvent,
    makeEventStamp,
    waitForDevinQueuedTurnEventsDrained,
  } = deps;
  const emitDevinContextCompactionRuntimeEvent = (
    ctx: DevinSessionContext,
    input: {
      readonly lifecycle: "item.updated" | "item.completed";
      readonly status: "inProgress" | "completed" | "failed";
      readonly title: string;
      readonly detail?: string;
    },
  ) =>
    Effect.gen(function* () {
      yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
        type: input.lifecycle,
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId: ctx.threadId,
        itemId: RuntimeItemId.makeUnsafe(`devin-compaction:${ctx.threadId}`),
        payload: {
          itemType: "context_compaction",
          status: input.status,
          title: input.title,
          ...(input.detail ? { detail: input.detail } : {}),
        },
      });
    });

  const settleDevinCompactionOutcome = (ctx: DevinSessionContext) =>
    Effect.gen(function* () {
      yield* waitForDevinQueuedTurnEventsDrained(ctx);
      const startedAt = Date.now();
      while (true) {
        const now = Date.now();
        const lastActivityAt = Math.max(ctx.lastTurnActivityAt ?? 0, startedAt);
        if (
          now - lastActivityAt >= DEVIN_COMPACT_OUTCOME_QUIET_MS ||
          now - startedAt >= DEVIN_COMPACT_OUTCOME_MAX_WAIT_MS
        ) {
          return;
        }
        yield* Effect.sleep(50);
      }
    });

  const waitForAbandonedDevinCompaction = (ctx: DevinSessionContext) =>
    Effect.gen(function* () {
      const cancelFiber = ctx.compactionCancelFiber;
      if (cancelFiber !== undefined) {
        yield* Fiber.join(cancelFiber).pipe(
          Effect.ignoreCause(),
          Effect.timeoutOption(DEVIN_COMPACT_CANCEL_WAIT_MS),
        );
        ctx.compactionCancelFiber = undefined;
        if (ctx.compactionQuietUntil !== undefined) {
          ctx.compactionQuietUntil = Math.max(
            ctx.compactionQuietUntil,
            Date.now() + DEVIN_COMPACT_ABANDON_QUIET_MS,
          );
        }
      }
      const compactionQuietUntil = ctx.compactionQuietUntil;
      if (compactionQuietUntil !== undefined) {
        const waitMs = compactionQuietUntil - Date.now();
        if (waitMs > 0) {
          yield* Effect.sleep(waitMs);
        }
        ctx.compactionQuietUntil = undefined;
      }
    });

  const compactThread: NonNullable<DevinAdapterShape["compactThread"]> = (threadId) =>
    Effect.gen(function* () {
      // Wait for a settling resume replay before the thread lock: stopping the session resolves it, so waiting under the lock stalls stop/restart.
      const preLockCtx = yield* requireSession(threadId);
      if (preLockCtx.sessionConfigReady !== undefined) {
        yield* Deferred.await(preLockCtx.sessionConfigReady);
      }
      if (preLockCtx.resumeReplayReady !== undefined) {
        yield* Deferred.await(preLockCtx.resumeReplayReady);
      }
      // Run the long /compact prompt outside the thread lock; stopSession/restart take it and a hung compaction must not block killing the child.
      const ctx = yield* withThreadLock(threadId, claimDevinCompactionSlot(threadId, preLockCtx));
      return yield* runDevinCompaction(ctx).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            ctx.compactingThread = false;
          }),
        ),
      );
    });

  const claimDevinCompactionSlot = (threadId: ThreadId, preLockCtx: DevinSessionContext) =>
    Effect.gen(function* () {
      const ctx = yield* requireSession(threadId);
      if (ctx !== preLockCtx) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "compactThread",
          issue: "The Devin session was restarted while waiting to compact; retry once it settles.",
        });
      }
      if (ctx.resumeReplayReady !== undefined) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "compactThread",
          issue: "Cannot compact while the resumed Devin thread is still replaying history.",
        });
      }
      if (ctx.compactingThread) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "compactThread",
          issue: "A Devin context compaction is already in progress.",
        });
      }
      if (ctx.activeTurnId !== undefined || ctx.turnStarting) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "compactThread",
          issue: "Cannot compact while a Devin turn is still active.",
        });
      }
      ctx.compactingThread = true;
      ctx.compactionFailedToolDetail = undefined;
      return ctx;
    });

  const failDevinCompaction = (ctx: DevinSessionContext, title: string, detail: string) =>
    Effect.gen(function* () {
      yield* emitDevinContextCompactionRuntimeEvent(ctx, {
        lifecycle: "item.completed",
        status: "failed",
        title,
        detail,
      });
      return yield* Effect.fail(
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "session/prompt",
          detail,
        }),
      );
    });

  const runDevinCompaction = (ctx: DevinSessionContext) =>
    Effect.gen(function* () {
      yield* waitForAbandonedDevinCompaction(ctx);
      yield* emitDevinContextCompactionRuntimeEvent(ctx, {
        lifecycle: "item.updated",
        status: "inProgress",
        title: "Compacting context",
      });

      const compactResult = yield* runDevinAcpCompactionCommand(ctx.acp).pipe(
        Effect.mapError((error) =>
          mapAcpToAdapterError(PROVIDER, ctx.threadId, "session/prompt", error),
        ),
        Effect.timeoutOption(DEVIN_COMPACT_TIMEOUT_MS),
        Effect.exit,
      );

      if (Exit.isFailure(compactResult)) {
        if (Cause.hasInterruptsOnly(compactResult.cause)) {
          return yield* Effect.failCause(compactResult.cause);
        }
        const squashed = Cause.squash(compactResult.cause);
        const detail = squashed instanceof Error ? squashed.message : String(squashed);
        return yield* failDevinCompaction(ctx, "Context compaction failed", detail);
      }

      const promptResponse = Option.getOrUndefined(compactResult.value);
      if (promptResponse === undefined) {
        // The cancel is forked, not awaited: a hung session/cancel would keep compactingThread set forever; stragglers are suppressed.
        ctx.compactionQuietUntil = Date.now() + DEVIN_COMPACT_ABANDON_QUIET_MS;
        ctx.compactionCancelFiber = yield* Effect.ignore(ctx.acp.cancel).pipe(
          Effect.forkIn(ctx.scope),
        );
        const detail = `Devin did not finish context compaction within ${Math.round(DEVIN_COMPACT_TIMEOUT_MS / 1000)}s; the compaction was abandoned.`;
        yield* Effect.logWarning("devin.acp.compact_timeout", {
          threadId: ctx.threadId,
          timeoutMs: DEVIN_COMPACT_TIMEOUT_MS,
        });
        return yield* failDevinCompaction(ctx, "Context compaction timed out", detail);
      }

      yield* settleDevinCompactionOutcome(ctx);

      // ACP can answer a /compact prompt successfully with stopReason "cancelled" (user interrupt); that is not a completed compaction.
      if (promptResponse.stopReason === "cancelled") {
        const detail = "Devin context compaction was cancelled before it completed.";
        return yield* failDevinCompaction(ctx, "Context compaction cancelled", detail);
      }

      const failedToolDetail = ctx.compactionFailedToolDetail;
      if (failedToolDetail !== undefined) {
        return yield* failDevinCompaction(ctx, "Context compaction failed", failedToolDetail);
      }

      // thread.state.changed is the single terminal signal, projected into the "Context compacted manually" row; item.completed would duplicate it.
      yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
        type: "thread.state.changed",
        ...(yield* makeEventStamp()),
        provider: PROVIDER,
        threadId: ctx.threadId,
        payload: {
          state: "compacted",
          detail: { reason: "provider.compactThread" },
        },
      });
    });
  return {
    emitDevinContextCompactionRuntimeEvent,
    settleDevinCompactionOutcome,
    waitForAbandonedDevinCompaction,
    compactThread,
  };
}
