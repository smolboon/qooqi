import { isDeepStrictEqual } from "node:util";

import type {
  CanUseTool,
  HookInput,
  HookJSONOutput,
  ModelInfo,
  PermissionResult,
  SpawnOptions as ClaudeSpawnOptions,
  SpawnedProcess as ClaudeSpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ApprovalRequestId,
  type ClaudeCacheObservation,
  type ProviderApprovalDecision,
  type ProviderListAgentsResult,
  type ProviderSession,
  RuntimeTaskId,
  type ThreadId,
  type UserInputQuestion,
} from "@qooqi/contracts";
import { approvalSessionGrantWidensSessionPolicy } from "@qooqi/shared/approvalSessionGrant";
import {
  getDefaultModel,
  getEffectiveClaudeCodeEffort,
  getModelCapabilities,
  hasEffortLevel,
  normalizeClaudeModelOptions,
  resolveApiModelId,
  trimOrNull,
} from "@qooqi/shared/model";
import { approvalRequestKindFromRequestType } from "@qooqi/shared/threadSummary";
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Queue, Random, Ref } from "effect";
import * as Stream from "effect/Stream";

import {
  isQooqiGatewayToolName,
  shouldAllowQooqiComputerProviderTool,
} from "../agentGateway/computerToolPermission.ts";
import { buildClaudeMcpServers, QOOQI_MCP_SERVER_NAME } from "../agentGateway/mcpInjection.ts";
import {
  type AgentGatewaySessionLease,
  cancelAgentGatewayTurn,
} from "../agentGateway/sessionLease.ts";
import { invalidateHotSessionPrediction } from "../composerPrediction/hotSessionPredictions.ts";
import type { ServerConfigShape } from "../config.ts";
import { providerProcessPriorityEnabled } from "../providerProcessPriority.ts";
import { redactSensitiveJsonFields } from "../sensitiveKeys.ts";
import { makeClaudeBackgroundCompaction } from "./claudeBackgroundCompaction.ts";
import { claudeCacheForModel, claudeCacheFromSessionStart } from "./claudeCacheObservation.ts";
import {
  checkClaudeChatIdentity,
  QOOQI_CLAUDE_CHAT_ENV,
  shouldCheckClaudeChatIdentity,
} from "./claudeChatIdentity.ts";
import {
  isClaudeAutoModeCliVersionSupported,
  MINIMUM_CLAUDE_AUTO_MODE_CLI_VERSION,
} from "./claudeCliVersion.ts";
import { compactClaudeCopy } from "./claudeCompactCopy.ts";
import { makeClaudeCompactionCopyStore } from "./claudeCompactionCopyStore.ts";
import { cancellableClaudeMessageStream } from "./claudeMessageStream.ts";
import { makeClaudeMonitorEventCursor } from "./claudeMonitorEvents.ts";
import { spawnOwnedClaudeCodeProcess } from "./claudeOwnedProcess.ts";
import { withClaudeArtifactOptIn } from "./claudeProcessEnv.ts";
import { ClaudeRequestUsage } from "./claudeRequestUsage.ts";
import { claudeConfigDirForEnvironment, hasClaudeResumeTranscript } from "./claudeSessionStore.ts";
import type { ClaudeTrackedTask } from "./claudeTaskTracker.ts";
import {
  resolveClaudeApiModelIdContextWindowMaxTokens,
  resolveSelectedClaudeAutoCompactWindow,
} from "./claudeTokenUsage.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterProcessError,
  ProviderAdapterValidationError,
} from "./Errors.ts";
import { makeKeyedLock } from "./keyedLock.ts";
import { compareSemverVersions } from "./providerMaintenance.ts";
import type { ClaudeAdapterShape } from "./Services/ClaudeAdapter.ts";
import type { ProviderHealthShape } from "./Services/ProviderHealth.ts";
import { settleConcurrentTeardowns } from "./settleConcurrentTeardowns.ts";
import {
  teardownChildProcessTree,
  type teardownProviderProcessTree,
} from "./supervisedProcessTeardown.ts";
import {
  type ClaudeAdapterEventSupport,
  cancelPendingTurnRetry,
  resolveTaskEventOwner,
  stopWorkflowRuntimePoller,
} from "./claudeAdapterEventSupport.ts";
import {
  CLAUDE_SETTING_SOURCES,
  CLAUDE_WARM_LAUNCH_IDLE,
  PROVIDER,
  asCanonicalTurnId,
  asRuntimeRequestId,
  awaitCancelledCompactionPublication,
  buildClaudeSdkSubagents,
  buildEmbeddedClaudeSystemPromptAppend,
  canCompactInBackground,
  classifyRequestType,
  claudeDiscoveryKey,
  claudeEnvironment,
  claudeExecutable,
  claudeSubagentSteerContext,
  claudeWarmLaunchKey,
  didResumeSession,
  discoveredClaudeModelCapabilities,
  extractExitPlanModePlan,
  hasActiveClaudeRuntimeWork,
  makeEventStamp,
  nativeProviderRefs,
  nowIso,
  readClaudeResumeState,
  remapAnswersToClaudeQuestionText,
  resolveClaudeAutoModeModel,
  resolveSelectedClaudeThinkingToggle,
  subagentLauncherContext,
  summarizeToolRequest,
  syncClaudeCacheResumeCursor,
  toMessage,
  toPermissionMode,
} from "./claudeAdapterHelpers.ts";
import type {
  ClaudeAdapterLiveOptions,
  ClaudeChatLaunchRoute,
  ClaudePreflight,
  ClaudeProcessOwner,
  ClaudeQueryRuntime,
  ClaudeSessionContext,
  ClaudeStopSessionOptions,
  ClaudeSubagentRun,
  CreateClaudeQueryFn,
  PendingApproval,
  PendingUserInput,
  PendingUserInputResult,
  PromptQueueItem,
  ToolInFlight,
} from "./claudeAdapterTypes.ts";

interface ClaudeLaunch {
  readonly cleanupIncompleteInstallation: Effect.Effect<void>;
  readonly install: (
    generation: string | undefined,
  ) => Effect.Effect<ProviderSession, ProviderAdapterError>;
  readonly discard: Effect.Effect<void, ProviderAdapterProcessError>;
  readonly retire: Effect.Effect<void>;
  readonly processOwner: ClaudeProcessOwner;
  readonly reconnectGateway: Effect.Effect<void, ProviderAdapterProcessError>;
  readonly hasExited: () => boolean;
}

interface ClaudeWarmLaunch {
  readonly threadId: ThreadId;
  readonly key: string;
  readonly launch: ClaudeLaunch;
  reaper: Fiber.Fiber<void> | undefined;
}

interface RetiringWarmProcess {
  readonly threadId: ThreadId;
  readonly owner: ClaudeProcessOwner;
  unproven: boolean;
}

export interface ClaudeAdapterSessionLaunchDeps {
  readonly serverConfig: ServerConfigShape;
  readonly providerHealth: ProviderHealthShape | undefined;
  readonly cacheClock: Clock.Clock;
  readonly options: ClaudeAdapterLiveOptions | undefined;
  readonly createQuery: CreateClaudeQueryFn;
  readonly teardownProcessTree: typeof teardownProviderProcessTree;
  readonly readClaudeCliVersion: NonNullable<ClaudeAdapterLiveOptions["readClaudeCliVersion"]>;
  readonly acquireGatewaySessionLease: (
    input: Parameters<ClaudeAdapterShape["startSession"]>[0],
  ) => AgentGatewaySessionLease | undefined;
  readonly sessions: Map<ThreadId, ClaudeSessionContext>;
  readonly failedStartupProcessOwners: Map<ThreadId, ClaudeProcessOwner>;
  readonly cachedAgentsByKey: Map<string, ProviderListAgentsResult>;
  readonly discoveredModelsByKey: Map<string, ReadonlyArray<ModelInfo>>;
  readonly eventSupport: ClaudeAdapterEventSupport;
  readonly runSdkStream: (context: ClaudeSessionContext) => Effect.Effect<void, Error>;
  readonly handleStreamExit: (
    context: ClaudeSessionContext,
    exit: Exit.Exit<void, Error>,
  ) => Effect.Effect<void, ProviderAdapterProcessError>;
}

export function verifyClaudeAutoModelSupport(input: {
  readonly queryRuntime: ClaudeQueryRuntime;
  readonly discoveryKey: string;
  readonly selectedModel: string | undefined;
  readonly apiModelId: string | undefined;
  readonly operation: "startSession" | "sendTurn";
}) {
  return Effect.gen(function* () {
    const requestedModel = input.selectedModel ?? input.apiModelId ?? "selected model";
    const discoveredModels = yield* Effect.tryPromise({
      try: () => input.queryRuntime.supportedModels(),
      catch: (cause) =>
        new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: input.operation,
          issue:
            `Claude model capability discovery failed while verifying Auto mode support for "${requestedModel}": ` +
            toMessage(cause, "unknown discovery error"),
        }),
    }).pipe(
      // ProviderService gives startup 60 seconds; cold discovery uses nearly that while keeping cleanup headroom.
      Effect.timeout(Duration.seconds(input.operation === "startSession" ? 55 : 5)),
      Effect.mapError((cause) =>
        cause instanceof ProviderAdapterValidationError
          ? cause
          : new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: input.operation,
              issue: `Could not verify that Claude model "${requestedModel}" supports Auto mode before the model discovery timeout.`,
            }),
      ),
    );
    const requestedModels = new Set(
      [input.selectedModel, input.apiModelId].filter(
        (model): model is string => model !== undefined,
      ),
    );
    const resolution = resolveClaudeAutoModeModel(discoveredModels, requestedModels);
    if (resolution.status === "absent") {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: input.operation,
        issue: `Claude model "${requestedModel}" was not returned by Claude model discovery, so Auto mode support cannot be verified.`,
      });
    }
    if (resolution.status === "conflicting") {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: input.operation,
        issue: `Claude model "${requestedModel}" has conflicting Auto mode capability metadata across context-window variants.`,
      });
    }
    if (resolution.model.supportsAutoMode !== true) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: input.operation,
        issue: `Claude model "${resolution.model.displayName}" does not support Auto mode.`,
      });
    }
  });
}

function discardLaunch(threadId: ThreadId, launch: ClaudeLaunch) {
  return launch.discard.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("claude.session.warm_launch_teardown_unproven", {
        threadId,
        detail: error.message,
      }),
    ),
  );
}

export function createClaudeAdapterSessionLaunch(deps: ClaudeAdapterSessionLaunchDeps) {
  const {
    offerRuntimeEvent,
    emitRuntimeError,
    emitClaudeCacheObservation,
    emitProposedPlanCompleted,
    settlePendingApproval,
    settlePendingUserInput,
    settlePendingHumanInteractions,
    dropPendingSubagentSteers,
    completeTurn,
    emitSubagentFinalState,
    emitSubagentSteerDelivered,
  } = deps.eventSupport;

  const sessionLifecycleLock = makeKeyedLock<ThreadId>();
  const withSessionLifecycleLock = sessionLifecycleLock.withLock;

  const resolveClaudeSdkEnv = (
    homePath?: string | null,
    environment?: Readonly<Record<string, string>>,
    providerInstanceId?: string,
  ) =>
    Effect.promise(() =>
      claudeEnvironment(
        homePath,
        deps.serverConfig.homeDir,
        environment,
        providerInstanceId,
        deps.serverConfig.stateDir,
      ),
    );

  const bindClaudeProcessOwner =
    (owner: ClaudeProcessOwner, lowerPriority: boolean, signal: AbortSignal) =>
    (spawnOptions: ClaudeSpawnOptions): ClaudeSpawnedProcess => {
      // A cancelled SDK import can still reach the spawn callback after cleanup.
      signal.throwIfAborted();
      const process = deps.options?.spawnClaudeCodeProcess
        ? deps.options.spawnClaudeCodeProcess(spawnOptions)
        : spawnOwnedClaudeCodeProcess(spawnOptions, { lowerPriority });
      owner.process = process;
      return process;
    };

  const teardownClaudeProcess = (
    threadId: ThreadId,
    owner: ClaudeProcessOwner,
  ): Effect.Effect<void, ProviderAdapterProcessError> => {
    const process = owner.process;
    if (!process) {
      return Effect.void;
    }
    return Effect.tryPromise({
      try: () => teardownChildProcessTree(process, deps.teardownProcessTree),
      catch: (cause) =>
        new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId,
          detail: toMessage(cause, "Failed to prove Claude process-tree exit."),
          cause,
        }),
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (owner.process === process) {
            delete owner.process;
          }
        }),
      ),
      Effect.asVoid,
    );
  };

  const teardownFailedStartupProcess = Effect.fnUntraced(function* (
    threadId: ThreadId,
    owner: ClaudeProcessOwner,
  ) {
    yield* teardownClaudeProcess(threadId, owner).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          if (owner.process) deps.failedStartupProcessOwners.set(threadId, owner);
        }),
      ),
    );
    if (deps.failedStartupProcessOwners.get(threadId) === owner) {
      deps.failedStartupProcessOwners.delete(threadId);
    }
  });

  const performStopSessionInternal = (
    context: ClaudeSessionContext,
    options?: ClaudeStopSessionOptions,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Effect.gen(function* () {
      context.stopped = true;
      if (!context.subagentRefs) {
        invalidateHotSessionPrediction(context.session.threadId);
      }
      context.backgroundCompaction?.job.cancel();
      yield* Deferred.succeed(context.stoppedSignal, undefined);
      yield* cancelPendingTurnRetry(context);
      yield* cancelAgentGatewayTurn(context.gatewaySessionLease, context.turnState?.turnId);
      context.gatewaySessionLease?.release();

      yield* settlePendingHumanInteractions(context, { type: "session" });

      for (const run of context.subagentRuns.values()) {
        yield* dropPendingSubagentSteers(context, run);
        if (run.context.turnState) {
          yield* completeTurn(run.context, "interrupted", "Session stopped.");
        }
      }
      // Keep each live task's launching tool call and owner for the stopped completions; async_launched drops it from foreground early.
      const retiredTasks = new Map<
        string,
        { readonly target: ClaudeSessionContext; readonly toolUseId: string | undefined }
      >();
      for (const taskId of new Set([
        ...Array.from(context.subagentRuns.values()).flatMap((run) =>
          run.taskId !== undefined ? [run.taskId] : [],
        ),
        ...context.knownBackgroundTaskIds,
        ...context.foregroundTasks.keys(),
      ])) {
        const owner = resolveTaskEventOwner(context, taskId);
        retiredTasks.set(taskId, {
          target: owner.run ? context : owner.target,
          toolUseId: owner.run?.toolUseId ?? context.foregroundTasks.get(taskId),
        });
      }
      const retiredBackgroundRuns = Array.from(context.subagentRuns.values())
        .filter((run) => run.background && run.launchTool !== undefined)
        .map((run) => ({ run, launcher: subagentLauncherContext(context, run) }));
      context.subagentRuns.clear();
      context.subagentRunHistory.clear();
      context.subagentToolOwners.clear();
      context.subagentToolUseIdByTaskId.clear();
      context.subagentToolUseIdAliases.clear();
      context.subagentTaskOwners.clear();
      context.settledSubagentToolUseIds.clear();
      context.pendingSubagentSteers.clear();
      context.pendingSubagentStops.clear();

      for (const taskId of Array.from(context.workflowRuntimePollers.keys())) {
        yield* stopWorkflowRuntimePoller(context, taskId);
      }
      context.liveWorkflowTaskIds.clear();
      context.knownWorkflowTaskIds.clear();

      if (context.turnState) {
        yield* completeTurn(context, "interrupted", "Session stopped.");
      }

      yield* Queue.shutdown(context.promptQueue);

      const streamFiber = context.streamFiber;
      context.streamFiber = undefined;
      if (
        options?.interruptStream !== false &&
        streamFiber &&
        streamFiber.pollUnsafe() === undefined
      ) {
        yield* Fiber.interrupt(streamFiber);
      }

      try {
        context.query.close();
      } catch (cause) {
        yield* emitRuntimeError(context, "Failed to close Claude runtime query.", cause);
      }
      yield* teardownClaudeProcess(context.session.threadId, context.processOwner);
      const background = context.backgroundCompaction;
      if (background) {
        yield* Effect.promise(() => background.job.stop());
        yield* teardownClaudeProcess(context.session.threadId, background.owner);
      }

      // Publish terminal evidence only after the process exited so a replacement session cannot resurrect retired tasks.
      for (const taskId of new Set([
        ...retiredTasks.keys(),
        ...context.knownBackgroundTaskIds,
        ...context.foregroundTasks.keys(),
      ])) {
        if (context.terminalTaskIds.has(taskId)) continue;
        context.terminalTaskIds.add(taskId);
        const retired = retiredTasks.get(taskId);
        const target = retired?.target ?? context;
        const toolUseId = retired?.toolUseId ?? context.foregroundTasks.get(taskId);
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(target, {
          type: "task.completed",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: target.session.threadId,
          ...(target === context && context.taskTurnIds.has(taskId)
            ? { turnId: context.taskTurnIds.get(taskId)! }
            : {}),
          payload: {
            taskId: RuntimeTaskId.makeUnsafe(taskId),
            status: "stopped",
            ...(toolUseId !== undefined ? { toolUseId } : {}),
          },
          providerRefs: nativeProviderRefs(target),
        });
      }
      for (const { run, launcher } of retiredBackgroundRuns) {
        yield* emitSubagentFinalState(context, run, "stopped", launcher);
      }
      context.knownBackgroundTaskIds.clear();
      context.foregroundTasks.clear();
      context.turnEndSettledTaskIds.clear();
      context.taskTurnIds.clear();

      const updatedAt = yield* nowIso;
      context.session = {
        ...context.session,
        status: "closed",
        activeTurnId: undefined,
        updatedAt,
      };

      if (options?.emitExitEvent !== false) {
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "session.exited",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          payload: {
            reason: "Session stopped",
            exitKind: "graceful",
          },
          providerRefs: {},
        });
      }

      if (deps.sessions.get(context.session.threadId) === context) {
        deps.sessions.delete(context.session.threadId);
      }
    });

  const stopSessionInternal = (
    context: ClaudeSessionContext,
    options?: ClaudeStopSessionOptions,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Effect.suspend(() => {
      if (context.stopDeferred) {
        return Deferred.await(context.stopDeferred);
      }
      const stopDeferred = Deferred.makeUnsafe<void, ProviderAdapterProcessError>();
      context.stopDeferred = stopDeferred;
      return performStopSessionInternal(context, options).pipe(
        Effect.onExit((exit) =>
          Deferred.done(stopDeferred, exit).pipe(
            Effect.andThen(
              Exit.isFailure(exit)
                ? Effect.sync(() => {
                    if (context.stopDeferred === stopDeferred) {
                      delete context.stopDeferred;
                    }
                  })
                : Effect.void,
            ),
            Effect.asVoid,
          ),
        ),
      );
    });

  const assertSessionReplaceable = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const context = deps.sessions.get(threadId);
      if (context) yield* awaitCancelledCompactionPublication(context);
      const current = deps.sessions.get(threadId);
      if (current && (current.pendingDispatches || hasActiveClaudeRuntimeWork(current))) {
        return yield* Effect.fail(
          new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "session/reconfigure",
            reason: "session-busy",
            issue:
              "Wait for Claude's active turn, shared tasks, approvals and questions to finish before changing session settings.",
          }),
        );
      }
    });

  const resolveClaudeStartPreflight = (
    input: Parameters<ClaudeAdapterShape["startSession"]>[0],
  ): Effect.Effect<ClaudePreflight, ProviderAdapterValidationError> =>
    Effect.gen(function* () {
      const claudeSdkEnv = yield* resolveClaudeSdkEnv(
        input.providerOptions?.claudeAgent?.homePath,
        input.providerOptions?.claudeAgent?.environment,
        input.providerInstanceId,
      );
      if (input.runtimeMode !== "auto") return { claudeSdkEnv, snapshotSupported: false };
      const binaryPath = input.providerOptions?.claudeAgent?.binaryPath ?? "claude";
      const installedVersion = yield* Effect.tryPromise({
        try: () =>
          deps.readClaudeCliVersion({
            binaryPath,
            ...(input.cwd ? { cwd: input.cwd } : {}),
            env: claudeSdkEnv,
          }),
        catch: (cause) =>
          new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Could not verify Auto mode support for Claude CLI at "${binaryPath}": ${toMessage(cause, "version probe failed")}`,
          }),
      });
      if (!isClaudeAutoModeCliVersionSupported(installedVersion)) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue:
            installedVersion === null
              ? `Could not determine whether Claude CLI at "${binaryPath}" supports Auto mode.`
              : `Claude CLI ${installedVersion} at "${binaryPath}" does not support Auto mode; upgrade to ${MINIMUM_CLAUDE_AUTO_MODE_CLI_VERSION} or newer.`,
        });
      }
      return {
        claudeSdkEnv,
        snapshotSupported:
          installedVersion !== null && compareSemverVersions(installedVersion, "2.1.267") >= 0,
      };
    });

  const resolveChatLaunch = (
    input: Parameters<ClaudeAdapterShape["startSession"]>[0],
    preflight?: ClaudePreflight,
  ): Effect.Effect<ClaudeChatLaunchRoute, ProviderAdapterValidationError> =>
    Effect.gen(function* () {
      if (!input.cwd || !input.interactiveChat || !shouldCheckClaudeChatIdentity(input)) {
        return { preflight, qooqiChatIdentity: false };
      }
      const checked = preflight ?? (yield* resolveClaudeStartPreflight(input));
      const qooqiChatIdentity = yield* checkClaudeChatIdentity(
        checked.claudeSdkEnv,
        input.cwd,
        input.interactiveChat,
        deps.providerHealth,
      );
      return { preflight: checked, qooqiChatIdentity };
    });

  let warmLaunch: ClaudeWarmLaunch | undefined;
  const retiringWarmProcesses = new Set<RetiringWarmProcess>();

  const proveRetiringWarmProcess = (entry: RetiringWarmProcess) =>
    teardownClaudeProcess(entry.threadId, entry.owner).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          retiringWarmProcesses.delete(entry);
        }),
      ),
      Effect.tapError(() =>
        Effect.sync(() => {
          entry.unproven = true;
        }),
      ),
    );

  const retireLaunch = (threadId: ThreadId, launch: ClaudeLaunch) =>
    Effect.gen(function* () {
      yield* launch.retire;
      if (!launch.processOwner.process) return;
      const entry: RetiringWarmProcess = {
        threadId,
        owner: launch.processOwner,
        unproven: false,
      };
      retiringWarmProcesses.add(entry);
      yield* proveRetiringWarmProcess(entry).pipe(
        Effect.catch((error) =>
          Effect.logWarning("claude.session.warm_launch_teardown_unproven", {
            threadId,
            detail: error.message,
          }),
        ),
        Effect.forkDetach,
      );
    });

  const takeWarmLaunch = (threadId?: ThreadId) =>
    Effect.suspend(() => {
      const slot = warmLaunch;
      if (!slot || (threadId !== undefined && slot.threadId !== threadId)) {
        return Effect.succeed(undefined);
      }
      warmLaunch = undefined;
      return (slot.reaper ? Fiber.interrupt(slot.reaper) : Effect.void).pipe(Effect.as(slot));
    });

  const drainWarmLaunch = (threadId?: ThreadId) =>
    takeWarmLaunch(threadId).pipe(
      Effect.flatMap((slot) => (slot ? discardLaunch(slot.threadId, slot.launch) : Effect.void)),
      Effect.uninterruptible,
    );

  const retireWarmLaunch = () =>
    takeWarmLaunch().pipe(
      Effect.flatMap((slot) => (slot ? retireLaunch(slot.threadId, slot.launch) : Effect.void)),
    );

  const armWarmLaunchReaper = (slot: ClaudeWarmLaunch) =>
    Effect.gen(function* () {
      const previous = slot.reaper;
      slot.reaper = yield* Effect.sleep(CLAUDE_WARM_LAUNCH_IDLE).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (warmLaunch !== slot) return Effect.void;
            warmLaunch = undefined;
            return discardLaunch(slot.threadId, slot.launch).pipe(Effect.ignore);
          }),
        ),
        Effect.forkDetach,
      );
      if (previous) yield* Fiber.interrupt(previous);
    });

  const claimWarmLaunch = (
    input: Parameters<ClaudeAdapterShape["startSession"]>[0],
    qooqiChatIdentity: boolean,
  ) =>
    Effect.gen(function* () {
      const slot = yield* takeWarmLaunch(input.threadId);
      if (!slot) return undefined;
      if (
        slot.key === claudeWarmLaunchKey(input, qooqiChatIdentity) &&
        !deps.sessions.has(input.threadId) &&
        !slot.launch.hasExited()
      ) {
        return slot.launch;
      }
      yield* retireLaunch(slot.threadId, slot.launch);
      return undefined;
    });

  const launchClaudeSession = (
    input: Parameters<ClaudeAdapterShape["startSession"]>[0],
    { preflight, qooqiChatIdentity }: ClaudeChatLaunchRoute,
    expectedCopyId?: string,
  ): Effect.Effect<ClaudeLaunch, ProviderAdapterError> =>
    Effect.gen(function* () {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
        });
      }

      let lifecycleGeneration = input.lifecycleGeneration;
      // Ownership generations and native session IDs may be reused, so this ID belongs only to this query and never comes from resume state.
      const cacheProcessId = crypto.randomUUID();
      const { claudeSdkEnv, snapshotSupported } =
        preflight ?? (yield* resolveClaudeStartPreflight(input));
      let resumeState = readClaudeResumeState(input.resumeCursor);
      if (resumeState?.resume) {
        const sessionId = resumeState.resume;
        const configDir = claudeConfigDirForEnvironment(claudeSdkEnv);
        const found = yield* Effect.tryPromise(() =>
          (deps.options?.hasResumeTranscript ?? hasClaudeResumeTranscript)(sessionId, configDir),
        ).pipe(Effect.orElseSucceed(() => true));
        // Returning a fresh cursor lets ProviderService mark the retained transcript for bootstrap before the original prompt is dispatched.
        if (!found) resumeState = undefined;
      }
      const threadId = input.threadId;
      const existingResumeSessionId = resumeState?.resume;
      const newSessionId =
        existingResumeSessionId === undefined ? yield* Random.nextUUIDv4 : undefined;
      const sessionId = existingResumeSessionId ?? newSessionId;

      const promptQueue = yield* Queue.unbounded<PromptQueueItem>();
      const prompt = Stream.fromQueue(promptQueue).pipe(
        Stream.filter((item) => item.type === "message"),
        Stream.map((item) => item.message),
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
        ),
        Stream.toAsyncIterable,
      );

      const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
      const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
      const pendingSubagentSteers = new Map<string, Array<string>>();
      const pendingSubagentStops = new Set<string>();
      const inFlightTools = new Map<number, ToolInFlight>();
      const trackedTasks = new Map<string, ClaudeTrackedTask>(
        (resumeState?.trackedTasks ?? []).map((task) => [task.id, task]),
      );

      const contextRef = yield* Ref.make<ClaudeSessionContext | undefined>(undefined);
      // Auto initialization can run hooks before contextRef is installed, so keep one observation in this start's closure, not a global buffer.
      let startupCacheObservation: ClaudeCacheObservation | undefined;
      const sessionStartHook = async (
        hookInput: HookInput,
        _toolUseId: string | undefined,
        hookOptions: { signal: AbortSignal },
      ): Promise<HookJSONOutput> => {
        if (hookOptions.signal.aborted || hookInput.hook_event_name !== "SessionStart") return {};
        if (sessionId && hookInput.session_id !== sessionId) return {};
        const current = Effect.runSync(Ref.get(contextRef));
        const previous = current ? current.cacheObservation : resumeState?.claudeCache;
        const nativeObservation = claudeCacheFromSessionStart(
          hookInput as unknown as Record<string, unknown>,
          new Date(deps.cacheClock.currentTimeMillisUnsafe()).toISOString(),
          lifecycleGeneration,
          previous,
        );
        if (!nativeObservation) return {};
        const observation = { ...nativeObservation, processId: cacheProcessId };
        if (!current) startupCacheObservation = observation;
        else if (
          !current.stopped &&
          deps.sessions.get(threadId) === current &&
          current.resumeSessionId === observation.nativeSessionId &&
          !current.hasObservedCacheRequest
        ) {
          current.cacheObservation = claudeCacheForModel(observation, current.currentApiModelId);
          syncClaudeCacheResumeCursor(current);
          Effect.runFork(emitClaudeCacheObservation(current));
        }
        return {};
      };

      const handleAskUserQuestion = (
        context: ClaudeSessionContext,
        toolInput: Record<string, unknown>,
        callbackOptions: Parameters<CanUseTool>[2],
      ) =>
        Effect.gen(function* () {
          if (
            callbackOptions.signal.aborted ||
            context.stopped ||
            (callbackOptions.agentID !== undefined &&
              context.terminalTaskIds.has(callbackOptions.agentID))
          ) {
            return {
              behavior: "deny",
              message: "User cancelled tool execution.",
            } satisfies PermissionResult;
          }
          const requestId = ApprovalRequestId.makeUnsafe(yield* Random.nextUUIDv4);
          const interactionTurnId =
            context.turnState?.turnId ??
            (callbackOptions.agentID !== undefined ? context.lastTurnId : undefined);

          const rawQuestions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
          const questions: Array<UserInputQuestion> = rawQuestions.map(
            (q: Record<string, unknown>, idx: number) => ({
              id: typeof q.header === "string" ? q.header : `q-${idx}`,
              header: typeof q.header === "string" ? q.header : `Question ${idx + 1}`,
              question: typeof q.question === "string" ? q.question : "",
              options: Array.isArray(q.options)
                ? q.options.map((opt: Record<string, unknown>) => ({
                    label: typeof opt.label === "string" ? opt.label : "",
                    description: typeof opt.description === "string" ? opt.description : "",
                  }))
                : [],
              multiSelect: typeof q.multiSelect === "boolean" ? q.multiSelect : false,
            }),
          );

          const resultDeferred = yield* Deferred.make<PendingUserInputResult>();
          const settledDeferred = yield* Deferred.make<PendingUserInputResult>();
          const pendingInput: PendingUserInput = {
            questions,
            result: resultDeferred,
            settled: settledDeferred,
            ...(interactionTurnId !== undefined ? { turnId: interactionTurnId } : {}),
            ...(callbackOptions.toolUseID ? { providerItemId: callbackOptions.toolUseID } : {}),
            ...(callbackOptions.agentID !== undefined ? { agentId: callbackOptions.agentID } : {}),
            settlementStarted: false,
          };

          // Stamp before registering ownership so terminal settlement cannot publish a resolution before its request while the clock yields.
          const requestedStamp = yield* makeEventStamp();
          pendingUserInputs.set(requestId, pendingInput);
          yield* offerRuntimeEvent(context, {
            type: "user-input.requested",
            eventId: requestedStamp.eventId,
            provider: PROVIDER,
            createdAt: requestedStamp.createdAt,
            threadId: context.session.threadId,
            ...(interactionTurnId !== undefined
              ? { turnId: asCanonicalTurnId(interactionTurnId) }
              : {}),
            requestId: asRuntimeRequestId(requestId),
            payload: { questions },
            providerRefs: nativeProviderRefs(context, {
              providerItemId: callbackOptions.toolUseID,
            }),
            raw: {
              source: "claude.sdk.permission",
              method: "canUseTool/AskUserQuestion",
              payload: { toolName: "AskUserQuestion", input: toolInput },
            },
          });

          if (
            callbackOptions.agentID !== undefined &&
            context.terminalTaskIds.has(callbackOptions.agentID)
          ) {
            yield* settlePendingUserInput(context, requestId, pendingInput, {
              answers: {},
              cancelled: true,
            });
          }

          const onAbort = () => {
            Effect.runFork(
              settlePendingUserInput(context, requestId, pendingInput, {
                answers: {},
                cancelled: true,
              }),
            );
          };
          callbackOptions.signal.addEventListener("abort", onAbort, { once: true });
          if (callbackOptions.signal.aborted) onAbort();

          const result = yield* Deferred.await(resultDeferred).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                callbackOptions.signal.removeEventListener("abort", onAbort);
              }),
            ),
          );

          if (result.cancelled) {
            return {
              behavior: "deny",
              message: "User cancelled tool execution.",
            } satisfies PermissionResult;
          }

          return {
            behavior: "allow",
            updatedInput: {
              questions: toolInput.questions,
              answers: remapAnswersToClaudeQuestionText(questions, result.answers),
            },
          } satisfies PermissionResult;
        });

      // PreToolUse is the only SDK channel that reaches a RUNNING subagent (inbound messages with parent_tool_use_id become main-thread turns).
      // It fires on every tool call, so the no-steer path must stay trivial.
      const subagentSteerHook = async (hookInput: HookInput): Promise<HookJSONOutput> => {
        const agentId = "agent_id" in hookInput ? hookInput.agent_id : undefined;
        if (pendingSubagentSteers.size === 0 || typeof agentId !== "string") {
          return {};
        }
        return Effect.runPromise(
          Effect.gen(function* () {
            const context = yield* Ref.get(contextRef);
            if (!context) {
              return {};
            }
            let run: ClaudeSubagentRun | undefined;
            for (const candidate of context.subagentRuns.values()) {
              if (candidate.taskId === agentId) {
                run = candidate;
                break;
              }
            }
            const pending = run ? pendingSubagentSteers.get(run.toolUseId) : undefined;
            if (!run || !pending || pending.length === 0) {
              return {};
            }
            pendingSubagentSteers.delete(run.toolUseId);
            const message = pending.join("\n\n");
            yield* emitSubagentSteerDelivered(run, message);
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                additionalContext: claudeSubagentSteerContext(message),
              },
            } satisfies HookJSONOutput;
          }),
        ).catch(() => ({}));
      };

      const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const context = yield* Ref.get(contextRef);
            if (!context) {
              return {
                behavior: "deny",
                message: "Claude session context is unavailable.",
              } satisfies PermissionResult;
            }

            if (toolName === "AskUserQuestion") {
              return yield* handleAskUserQuestion(context, toolInput, callbackOptions);
            }

            if (toolName === "ExitPlanMode") {
              const planMarkdown = extractExitPlanModePlan(toolInput);
              if (planMarkdown) {
                yield* emitProposedPlanCompleted(context, {
                  planMarkdown,
                  toolUseId: callbackOptions.toolUseID,
                  rawSource: "claude.sdk.permission",
                  rawMethod: "canUseTool/ExitPlanMode",
                  rawPayload: {
                    toolName,
                    input: toolInput,
                  },
                });
              }

              return {
                behavior: "deny",
                message:
                  "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
              } satisfies PermissionResult;
            }

            const runtimeMode = input.runtimeMode ?? "full-access";
            const interactionTurnId =
              context.turnState?.turnId ??
              (callbackOptions.agentID !== undefined ? context.lastTurnId : undefined);
            if (
              shouldAllowQooqiComputerProviderTool({
                computerControlEnabled:
                  input.enableComputerControl === true && context.gatewaySessionLease !== undefined,
                activeTurn: context.turnState !== undefined && interactionTurnId !== undefined,
                interactionMode: context.turnState?.interactionMode,
                runtimeMode,
                permission: { name: toolName },
              })
            ) {
              return {
                behavior: "allow",
                updatedInput: toolInput,
              } satisfies PermissionResult;
            }
            // A gateway-only principal like a group coordinator must not stall on approval for its own Qooqi tools; the gateway authorizes them.
            if (
              input.autoApproveQooqiTools === true &&
              context.gatewaySessionLease !== undefined &&
              isQooqiGatewayToolName(toolName)
            ) {
              return {
                behavior: "allow",
                updatedInput: toolInput,
              } satisfies PermissionResult;
            }
            if (runtimeMode === "full-access" || context.approvalsAlwaysAllowedForSession) {
              return {
                behavior: "allow",
                updatedInput: toolInput,
              } satisfies PermissionResult;
            }

            // In native Auto mode canUseTool fires only for the classifier's "ask" outcome; keep this prompt so risky calls still reach the user.
            const requestId = ApprovalRequestId.makeUnsafe(yield* Random.nextUUIDv4);
            const requestType = classifyRequestType(toolName);
            const detail = summarizeToolRequest(
              toolName,
              toolInput,
              JSON.stringify(toolInput, redactSensitiveJsonFields),
            );
            const decisionDeferred = yield* Deferred.make<ProviderApprovalDecision>();
            const settledDeferred = yield* Deferred.make<ProviderApprovalDecision>();
            const pendingApproval: PendingApproval = {
              requestType,
              detail,
              decision: decisionDeferred,
              settled: settledDeferred,
              ...(interactionTurnId !== undefined ? { turnId: interactionTurnId } : {}),
              ...(callbackOptions.toolUseID ? { providerItemId: callbackOptions.toolUseID } : {}),
              ...(callbackOptions.agentID !== undefined
                ? { agentId: callbackOptions.agentID }
                : {}),
              settlementStarted: false,
              ...(callbackOptions.suggestions && callbackOptions.suggestions.length > 0
                ? { suggestions: callbackOptions.suggestions }
                : {}),
            };

            const requestedStamp = yield* makeEventStamp();
            yield* offerRuntimeEvent(context, {
              type: "request.opened",
              eventId: requestedStamp.eventId,
              provider: PROVIDER,
              createdAt: requestedStamp.createdAt,
              threadId: context.session.threadId,
              ...(interactionTurnId !== undefined
                ? { turnId: asCanonicalTurnId(interactionTurnId) }
                : {}),
              requestId: asRuntimeRequestId(requestId),
              payload: {
                requestType,
                detail,
                args: {
                  toolName,
                  input: toolInput,
                  sessionApprovalAvailable:
                    callbackOptions.suggestions !== undefined &&
                    callbackOptions.suggestions.length > 0,
                  ...(callbackOptions.toolUseID ? { toolUseId: callbackOptions.toolUseID } : {}),
                },
                ...(callbackOptions.toolUseID?.trim()
                  ? { toolCallId: callbackOptions.toolUseID.trim() }
                  : {}),
              },
              providerRefs: nativeProviderRefs(context, {
                providerItemId: callbackOptions.toolUseID,
              }),
              raw: {
                source: "claude.sdk.permission",
                method: "canUseTool/request",
                payload: {
                  toolName,
                  input: toolInput,
                },
              },
            });

            pendingApprovals.set(requestId, pendingApproval);
            if (
              callbackOptions.agentID !== undefined &&
              context.terminalTaskIds.has(callbackOptions.agentID)
            ) {
              yield* settlePendingApproval(context, requestId, pendingApproval, "cancel");
            }

            const onAbort = () => {
              Effect.runFork(settlePendingApproval(context, requestId, pendingApproval, "cancel"));
            };

            callbackOptions.signal.addEventListener("abort", onAbort, {
              once: true,
            });

            const decision = yield* Deferred.await(decisionDeferred).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  callbackOptions.signal.removeEventListener("abort", onAbort);
                }),
              ),
            );

            if (decision === "accept" || decision === "acceptForSession") {
              // Only command and file prompts widen the whole session; a tool grant stays scoped to that tool via the SDK's permission suggestions.
              const requestKind = approvalRequestKindFromRequestType(requestType);
              if (
                decision === "acceptForSession" &&
                runtimeMode !== "auto" &&
                requestKind !== null &&
                approvalSessionGrantWidensSessionPolicy(requestKind)
              ) {
                // The SDK's permission suggestions cover only some requests; supervised mode keeps its "always allow" fallback, Auto stays reviewer-gated.
                context.approvalsAlwaysAllowedForSession = true;
              }
              return {
                behavior: "allow",
                updatedInput: toolInput,
                ...(decision === "acceptForSession" && pendingApproval.suggestions
                  ? { updatedPermissions: [...pendingApproval.suggestions] }
                  : {}),
              } satisfies PermissionResult;
            }

            return {
              behavior: "deny",
              message:
                decision === "cancel"
                  ? "User cancelled tool execution."
                  : "User declined tool execution.",
            } satisfies PermissionResult;
          }),
        );

      const providerOptions = input.providerOptions?.claudeAgent;
      const modelSelection =
        input.modelSelection?.provider === "claudeAgent" ? input.modelSelection : undefined;
      const providerInstanceId = input.providerInstanceId ?? modelSelection?.instanceId;
      const commandDiscoveryKey = claudeDiscoveryKey({
        instanceId: providerInstanceId,
        binaryPath: providerOptions?.binaryPath,
        homePath: providerOptions?.homePath,
        environment: providerOptions?.environment,
        cwd: input.cwd,
      });
      const accountDiscoveryKey = claudeDiscoveryKey({
        instanceId: providerInstanceId,
        binaryPath: providerOptions?.binaryPath,
        homePath: providerOptions?.homePath,
        environment: providerOptions?.environment,
        includeCwd: false,
      });
      const requestedEffort = trimOrNull(modelSelection?.options?.effort ?? null);
      const requestedAutoCompactWindow = normalizeClaudeModelOptions(
        modelSelection?.model,
        modelSelection?.options,
      )?.autoCompactWindow;
      const effectiveClaudeModel = modelSelection?.model ?? getDefaultModel("claudeAgent");
      const runtimeCaps = discoveredClaudeModelCapabilities(
        effectiveClaudeModel,
        deps.discoveredModelsByKey.get(accountDiscoveryKey),
      );
      const caps = runtimeCaps ?? getModelCapabilities("claudeAgent", effectiveClaudeModel);
      const requestedAutoCompactWindowTokens = resolveSelectedClaudeAutoCompactWindow(
        effectiveClaudeModel,
        requestedAutoCompactWindow,
      );
      const apiModelId = modelSelection ? resolveApiModelId(modelSelection) : undefined;
      const effort =
        requestedEffort &&
        (hasEffortLevel(caps, requestedEffort) ||
          (requestedEffort === "max" && runtimeCaps === undefined))
          ? requestedEffort
          : null;
      const fastMode = modelSelection?.options?.fastMode === true && caps.supportsFastMode;
      const thinking = resolveSelectedClaudeThinkingToggle(
        effectiveClaudeModel,
        modelSelection?.options?.thinking,
        caps,
      );
      const effectiveEffort = getEffectiveClaudeCodeEffort(effort);
      const ultracode = effort === "ultracode" && hasEffortLevel(caps, "xhigh");
      // With the option omitted, Claude Code uses settings' `permissions.defaultMode` (maybe `auto`), silently dropping this mode's prompts.
      const permissionMode =
        input.runtimeMode === "auto"
          ? "auto"
          : (toPermissionMode(providerOptions?.permissionMode) ??
            (input.runtimeMode === "full-access"
              ? "bypassPermissions"
              : input.runtimeMode === "approval-required"
                ? "default"
                : undefined));
      const settings = {
        // Non-SDK entrypoints can enable Artifacts by default; keep the user's opt-in authoritative.
        ...(qooqiChatIdentity && !providerOptions?.enableArtifacts
          ? { enableArtifact: false }
          : {}),
        // SDK entrypoints never run background memory consolidation; keep it off so the identity adds no requests the user did not send.
        ...(qooqiChatIdentity ? { autoDreamEnabled: false } : {}),
        ...(requestedAutoCompactWindowTokens !== undefined
          ? { autoCompactWindow: requestedAutoCompactWindowTokens }
          : {}),
        ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
        // Non-max effort lives in flag settings so it applies live; `max` has no Settings equivalent (effortLevel caps at xhigh).
        ...(effectiveEffort && effectiveEffort !== "max" ? { effortLevel: effectiveEffort } : {}),
        ...(fastMode ? { fastMode: true } : {}),
        ...(ultracode ? { ultracode: true } : {}),
      };
      const claudeSubagents = buildClaudeSdkSubagents();
      const failedStartupProcessOwner = deps.failedStartupProcessOwners.get(threadId);
      if (failedStartupProcessOwner) {
        yield* teardownFailedStartupProcess(threadId, failedStartupProcessOwner);
      }
      for (const retiring of retiringWarmProcesses) {
        if (retiring.unproven && retiring.threadId === threadId) {
          yield* proveRetiringWarmProcess(retiring);
        }
      }
      const existing = deps.sessions.get(threadId);
      if (existing) {
        yield* assertSessionReplaceable(threadId);
        yield* stopSessionInternal(existing, { emitExitEvent: false });
      }
      const processOwner: ClaudeProcessOwner = {};
      const lowerPriority = yield* providerProcessPriorityEnabled;
      const controller = new AbortController();

      const gatewaySessionLease = deps.acquireGatewaySessionLease(input);
      const queryOptions = {
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(apiModelId ? { model: apiModelId } : {}),
        pathToClaudeCodeExecutable: claudeExecutable(providerOptions?.binaryPath),
        settingSources: [...CLAUDE_SETTING_SOURCES],
        systemPrompt: {
          type: "preset" as const,
          preset: "claude_code" as const,
          append: buildEmbeddedClaudeSystemPromptAppend(
            gatewaySessionLease !== undefined,
            input.enableComputerControl === true,
          ),
          // Per-user dynamic sections move into the first user message so the cached system-prompt prefix stays static.
          excludeDynamicSections: true,
          ...(snapshotSupported ? { snapshot: true } : {}),
        },
        ...(Object.keys(claudeSubagents).length > 0 ? { agents: claudeSubagents } : {}),
        // Only `max` effort is spawn-fixed; other levels ride in `settings.effortLevel` so they can change live.
        ...(effectiveEffort === "max" ? { effort: "max" as const } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(permissionMode === "bypassPermissions"
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        ...(providerOptions?.maxThinkingTokens !== undefined
          ? { maxThinkingTokens: providerOptions.maxThinkingTokens }
          : {}),
        settings,
        ...(existingResumeSessionId ? { resume: existingResumeSessionId } : {}),
        ...(existingResumeSessionId && resumeState?.exciseToAssistantUuid
          ? { resumeSessionAt: resumeState.exciseToAssistantUuid }
          : {}),
        ...(newSessionId ? { sessionId: newSessionId } : {}),
        includePartialMessages: true,
        // Reuse the live session's prompt cache for turn-end composer predictions without a cold CLI spawn.
        promptSuggestions: true,
        forwardSubagentText: true,
        hooks: {
          SessionStart: [{ hooks: [sessionStartHook] }],
          PreToolUse: [{ hooks: [subagentSteerHook] }],
        },
        abortController: controller,
        canUseTool,
        env: withClaudeArtifactOptIn(
          qooqiChatIdentity ? { ...claudeSdkEnv, ...QOOQI_CLAUDE_CHAT_ENV } : claudeSdkEnv,
          providerOptions?.enableArtifacts,
        ),
        spawnClaudeCodeProcess: bindClaudeProcessOwner(
          processOwner,
          lowerPriority,
          controller.signal,
        ),
        ...(input.cwd || input.additionalDirectories?.length
          ? {
              additionalDirectories: [
                ...(input.cwd ? [input.cwd] : []),
                ...(input.additionalDirectories ?? []),
              ],
            }
          : {}),
        ...(gatewaySessionLease
          ? {
              mcpServers: buildClaudeMcpServers(gatewaySessionLease.connection),
            }
          : {}),
      };

      const queryRuntime = yield* Effect.tryPromise({
        try: async () => {
          const runtime = await deps.createQuery({ prompt, options: queryOptions });
          if (controller.signal.aborted) runtime.close();
          return runtime;
        },
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId,
            detail: toMessage(cause, "Failed to start Claude runtime session."),
            cause,
          }),
      }).pipe(
        Effect.onError(() =>
          Effect.gen(function* () {
            controller.abort();
            gatewaySessionLease?.release();
            yield* Queue.shutdown(promptQueue);
            yield* teardownFailedStartupProcess(threadId, processOwner).pipe(
              Effect.catch((error) =>
                Effect.logWarning("claude.session.failed_start_teardown_unproven", {
                  threadId,
                  detail: error.message,
                }),
              ),
            );
          }),
        ),
      );
      const messageStream = cancellableClaudeMessageStream(queryRuntime, {
        prestart: !!expectedCopyId || input.runtimeMode === "auto",
      });

      let installationContext: ClaudeSessionContext | undefined;
      let installationComplete = false;
      let installationCleanupStarted = false;

      const retire = Effect.gen(function* () {
        gatewaySessionLease?.release();
        yield* Queue.shutdown(promptQueue);
        const closeExit = yield* Effect.exit(Effect.sync(() => queryRuntime.close()));
        if (Exit.isFailure(closeExit)) {
          yield* Effect.logWarning("claude.session.failed_install_cleanup", {
            threadId,
            cause: Cause.pretty(closeExit.cause),
          });
        }
      });
      const discard = retire.pipe(
        Effect.andThen(Effect.suspend(() => teardownFailedStartupProcess(threadId, processOwner))),
      );

      const cleanupIncompleteInstallation = Effect.suspend(() => {
        if (installationComplete || installationCleanupStarted) return Effect.void;
        installationCleanupStarted = true;
        return (
          installationContext
            ? stopSessionInternal(installationContext, { emitExitEvent: false })
            : discard
        ).pipe(Effect.ignore);
      });

      const installSession = Effect.gen(function* () {
        if (expectedCopyId) {
          const resumed = yield* Effect.tryPromise(async () => {
            if (!queryRuntime.initializationResult || existingResumeSessionId !== expectedCopyId)
              return false;
            // The CLI rejects initialization for a missing --resume target. SessionStart may wait for the first prompt.
            await queryRuntime.initializationResult();
            return true;
          }).pipe(
            Effect.timeout(Duration.seconds(10)),
            Effect.orElseSucceed(() => false),
          );
          if (!resumed)
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "session/reconfigure",
              issue: "Claude did not confirm the compacted session.",
            });
        }
        const startedAt = yield* nowIso;
        if (input.runtimeMode === "auto") {
          yield* verifyClaudeAutoModelSupport({
            queryRuntime,
            discoveryKey: accountDiscoveryKey,
            selectedModel: effectiveClaudeModel,
            apiModelId,
            operation: "startSession",
          });
        }

        if (!deps.cachedAgentsByKey.has(accountDiscoveryKey)) {
          queryRuntime
            .supportedAgents()
            .then((agents) => {
              deps.cachedAgentsByKey.set(accountDiscoveryKey, {
                agents: agents.map((a) => ({
                  name: a.name,
                  displayName: a.name,
                  ...(a.description ? { description: a.description } : {}),
                  ...(a.model ? { model: a.model } : {}),
                })),
                source: "sdk",
                cached: false,
              });
            })
            .catch(() => {});
        }

        const processedTokenBaselineKnown =
          resumeState === undefined || resumeState.processedTokenTotal !== undefined;
        const cacheObservation = claudeCacheForModel(
          startupCacheObservation ?? resumeState?.claudeCache,
          apiModelId,
        );
        const initialCacheObservation = cacheObservation
          ? {
              ...cacheObservation,
              processId: cacheProcessId,
              ...(lifecycleGeneration ? { lifecycleGeneration } : {}),
            }
          : undefined;
        const session: ProviderSession = {
          threadId,
          provider: PROVIDER,
          ...(input.backgroundCompactionEnabled ? { backgroundCompactionEnabled: true } : {}),
          ...(providerInstanceId ? { providerInstanceId } : {}),
          status: "ready",
          runtimeMode: input.runtimeMode,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(modelSelection?.model ? { model: modelSelection.model } : {}),
          ...(threadId ? { threadId } : {}),
          resumeCursor: {
            ...(initialCacheObservation ? { claudeCache: initialCacheObservation } : {}),
            ...(threadId ? { threadId } : {}),
            ...(existingResumeSessionId ? { resume: existingResumeSessionId } : {}),
            ...(resumeState?.resumeSessionAt
              ? { resumeSessionAt: resumeState.resumeSessionAt }
              : {}),
            turnCount: resumeState?.turnCount ?? 0,
            ...(trackedTasks.size > 0 ? { trackedTasks: Array.from(trackedTasks.values()) } : {}),
            ...(processedTokenBaselineKnown
              ? {
                  processedTokenTotal: resumeState?.processedTokenTotal ?? 0,
                  tokenAccountingVersion: 1,
                }
              : {}),
          },
          createdAt: startedAt,
          updatedAt: startedAt,
        };

        const context: ClaudeSessionContext = {
          ...(initialCacheObservation ? { cacheObservation: initialCacheObservation } : {}),
          ...(existingResumeSessionId
            ? {
                resultUsageMayIncludeResumedTotals: true,
                resumedTurnCount: resumeState?.turnCount ?? 0,
              }
            : {}),
          ...(gatewaySessionLease ? { gatewaySessionLease } : {}),
          session,
          artifactsEnabled: providerOptions?.enableArtifacts === true,
          ...(lifecycleGeneration !== undefined ? { lifecycleGeneration } : {}),
          promptQueue,
          query: queryRuntime,
          commandDiscoveryKey,
          accountDiscoveryKey,
          messageStream,
          processOwner,
          cacheProcessId,
          stoppedSignal: Deferred.makeUnsafe<void>(),
          pendingCompactionPreparations: new Set(),
          streamFiber: undefined,
          startedAt,
          basePermissionMode: permissionMode,
          spawnPermissionMode: permissionMode ?? "default",
          firstTurnSpawnModeAuthoritative: true,
          lastInteractionMode: undefined,
          currentApiModelId: apiModelId,
          resumeSessionId: existingResumeSessionId,
          pendingApprovals,
          approvalsAlwaysAllowedForSession: false,
          pendingUserInputs,
          turns: [],
          inFlightTools,
          trackedTasks,
          turnState: undefined,
          lastTurnId: undefined,
          lastCompletedTurnStatus: undefined,
          interruptRequestedTurnId: undefined,
          lastKnownContextWindow: resolveClaudeApiModelIdContextWindowMaxTokens(
            apiModelId ?? effectiveClaudeModel,
          ),
          currentAutoCompactWindow: requestedAutoCompactWindowTokens,
          currentAlwaysThinkingEnabled: thinking,
          currentEffort: effectiveEffort,
          currentUltracode: ultracode,
          currentFastMode: fastMode,
          lastKnownAutoCompactThreshold: requestedAutoCompactWindowTokens,
          contextUsageControlEnabled: true,
          lastKnownTokenUsage: undefined,
          tokenUsageState: "current",
          compactionMessageId: undefined,
          processedTokenTotal: resumeState?.processedTokenTotal ?? 0,
          processedTokenTurnBaseline: resumeState?.processedTokenTotal ?? 0,
          processedTokenResultBaseline: resumeState?.processedTokenTotal ?? 0,
          processedTokenBaselineKnown,
          requestUsage: new ClaudeRequestUsage(),
          lastResultUuid: undefined,
          lastFastModeSignature: undefined,
          lastAssistantUuid: resumeState?.resumeSessionAt,
          exciseToAssistantUuid: undefined,
          turnBoundaries: [...(resumeState?.turnBoundaries ?? [])],
          lastThreadStartedId: undefined,
          rerouteOriginalApiModelId: undefined,
          emittedContextUsageWarnings: new Set(),
          stopped: false,
          warnedUnhandledSdkKinds: new Set(),
          subagentRuns: new Map(),
          pendingSubagentSteers,
          pendingSubagentStops,
          knownBackgroundTaskIds: new Set(),
          taskTurnIds: new Map(),
          terminalTaskIds: new Set(),
          foregroundTasks: new Map(),
          pendingSteers: new Map(),
          turnEndSettledTaskIds: new Set(),
          settledSubagentToolUseIds: new Map(),
          subagentToolOwners: new Map(),
          subagentRunHistory: new Map(),
          subagentToolUseIdByTaskId: new Map(),
          subagentToolUseIdAliases: new Map(),
          subagentTaskOwners: new Map(),
          liveWorkflowTaskIds: new Set(),
          knownWorkflowTaskIds: new Set(),
          workflowTaskIdByMemberTaskId: new Map(),
          workflowRuntimePollers: new Map(),
          workflowAgentLabels: new Map(),
          workflowRuntimeStates: new Map(),
          ...(claudeSdkEnv.CLAUDE_CONFIG_DIR
            ? { claudeConfigDir: claudeSdkEnv.CLAUDE_CONFIG_DIR }
            : {}),
          credentialRefresh: {
            binaryPath: providerOptions?.binaryPath ?? "claude",
            env: claudeSdkEnv,
          },
          monitorEventCursor: makeClaudeMonitorEventCursor(),
        };
        if (input.backgroundCompactionEnabled && input.cwd && modelSelection && apiModelId) {
          const cwd = input.cwd;
          const owner: ClaudeProcessOwner = {};
          const store = (deps.options?.makeCompactionStore ?? makeClaudeCompactionCopyStore)({
            cwd,
            env: claudeSdkEnv,
          });
          const job = makeClaudeBackgroundCompaction({
            cwd,
            env: claudeSdkEnv,
            store,
            query: queryRuntime,
            canDiscard: () => !owner.process,
            reportFailure: (stage) => {
              Effect.runFork(Effect.logWarning("claude.compaction.copy_failed", { stage }));
            },
            compact: async (id, abort) => {
              if (owner.process) throw new Error("Previous Claude copy is still retiring.");
              try {
                return await compactClaudeCopy({
                  sessionId: id,
                  cwd,
                  model: context.currentApiModelId ?? apiModelId,
                  env: claudeSdkEnv,
                  binaryPath: claudeExecutable(providerOptions?.binaryPath),
                  controller: abort,
                  spawnClaudeCodeProcess: bindClaudeProcessOwner(owner, true, abort.signal),
                  createQuery: deps.createQuery,
                });
              } finally {
                await Effect.runPromise(teardownClaudeProcess(threadId, owner));
              }
            },
          });
          context.backgroundCompaction = { job, owner, launch: input };
        }
        installationContext = context;
        yield* Effect.gen(function* () {
          yield* Ref.set(contextRef, context);
          deps.sessions.set(threadId, context);

          if (qooqiChatIdentity) {
            yield* Effect.logInfo("claude.session.qooqi_chat_identity");
          }
          const sessionStartedStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "session.started",
            eventId: sessionStartedStamp.eventId,
            provider: PROVIDER,
            createdAt: sessionStartedStamp.createdAt,
            threadId,
            payload: resumeState !== undefined ? { resume: input.resumeCursor } : {},
            providerRefs: {},
          });
          yield* emitClaudeCacheObservation(context);

          const configuredStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "session.configured",
            eventId: configuredStamp.eventId,
            provider: PROVIDER,
            createdAt: configuredStamp.createdAt,
            threadId,
            payload: {
              config: {
                ...(modelSelection?.model ? { model: modelSelection.model } : {}),
                ...(apiModelId ? { apiModelId } : {}),
                autoCompactWindow: requestedAutoCompactWindowTokens ?? null,
                ...(input.cwd ? { cwd: input.cwd } : {}),
                ...(effectiveEffort ? { effort: effectiveEffort } : {}),
                ...(permissionMode ? { permissionMode } : {}),
                ...(providerOptions?.maxThinkingTokens !== undefined
                  ? { maxThinkingTokens: providerOptions.maxThinkingTokens }
                  : {}),
                ...(fastMode ? { fastMode: true } : {}),
                ...(ultracode ? { ultracode: true } : {}),
              },
            },
            providerRefs: {},
          });

          const readyStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "session.state.changed",
            eventId: readyStamp.eventId,
            provider: PROVIDER,
            createdAt: readyStamp.createdAt,
            threadId,
            payload: {
              state: "ready",
            },
            providerRefs: {},
          });

          const streamFiber = Effect.runFork(deps.runSdkStream(context));
          context.streamFiber = streamFiber;
          streamFiber.addObserver((exit) => {
            if (context.stopped) {
              return;
            }
            if (context.streamFiber === streamFiber) {
              context.streamFiber = undefined;
            }
            Effect.runFork(deps.handleStreamExit(context, exit));
          });
        });

        installationComplete = true;
        return {
          ...context.session,
        };
      }).pipe(Effect.ensuring(cleanupIncompleteInstallation));

      return {
        cleanupIncompleteInstallation,
        install: (generation: string | undefined) =>
          Effect.suspend(() => {
            lifecycleGeneration = generation;
            return installSession;
          }),
        discard,
        retire,
        processOwner,
        reconnectGateway: gatewaySessionLease
          ? Effect.tryPromise({
              try: () =>
                queryRuntime.reconnectMcpServer?.(QOOQI_MCP_SERVER_NAME) ??
                Promise.reject(new Error("This Claude runtime cannot reconnect MCP servers.")),
              catch: (cause) =>
                new ProviderAdapterProcessError({
                  provider: PROVIDER,
                  threadId,
                  detail: toMessage(cause, "Failed to reconnect the Qooqi gateway."),
                  cause,
                }),
            })
          : Effect.void,
        hasExited: () => {
          const child = processOwner.process;
          return child !== undefined && (child.exitCode !== null || child.signalCode !== null);
        },
      };
    });

  const startSessionUnlocked = (
    input: Parameters<ClaudeAdapterShape["startSession"]>[0],
    preflight?: ClaudePreflight,
    expectedCopyId?: string,
  ): ReturnType<ClaudeAdapterShape["startSession"]> =>
    Effect.gen(function* () {
      const route = yield* resolveChatLaunch(input, preflight).pipe(
        Effect.onError(() => discardWarmLaunch(input.threadId)),
      );
      let retiredAfterReconnectFailure = false;
      return yield* Effect.acquireUseRelease(
        expectedCopyId
          ? Effect.succeed(undefined)
          : claimWarmLaunch(input, route.qooqiChatIdentity),
        (warm) =>
          Effect.gen(function* () {
            // The gateway cannot serve a draft until its thread exists; if it still cannot connect, revoke the warm credential and start cold.
            const adopted = warm
              ? yield* warm.reconnectGateway.pipe(
                  Effect.as(warm),
                  Effect.catch((error) =>
                    Effect.logWarning("claude.session.warm_launch_gateway_reconnect_failed", {
                      threadId: input.threadId,
                      detail: error.message,
                    }).pipe(
                      Effect.andThen(
                        Effect.uninterruptible(
                          retireLaunch(input.threadId, warm).pipe(
                            Effect.tap(() =>
                              Effect.sync(() => {
                                retiredAfterReconnectFailure = true;
                              }),
                            ),
                          ),
                        ),
                      ),
                      Effect.as(undefined),
                    ),
                  ),
                )
              : undefined;
            const launch = adopted ?? (yield* launchClaudeSession(input, route, expectedCopyId));
            return yield* launch.install(input.lifecycleGeneration);
          }),
        (warm) =>
          warm && !retiredAfterReconnectFailure ? warm.cleanupIncompleteInstallation : Effect.void,
      );
    });

  const prepareClaudeCompactionSwap: NonNullable<
    ClaudeAdapterShape["prepareClaudeCompactionSwap"]
  > = (input, expectedGeneration) =>
    withSessionLifecycleLock(
      input.threadId,
      Effect.gen(function* () {
        const context = deps.sessions.get(input.threadId);
        const background = context?.backgroundCompaction;
        const sourceId = context?.resumeSessionId;
        const cut = context?.lastAssistantUuid;
        const selection = input.modelSelection;
        if (
          !context ||
          !background ||
          !sourceId ||
          !cut ||
          !selection ||
          context.lifecycleGeneration !== expectedGeneration ||
          input.input?.trimStart().startsWith("/") ||
          !isDeepStrictEqual(selection, background.selection)
        ) {
          return;
        }
        const idle = () =>
          deps.sessions.get(input.threadId) === context &&
          canCompactInBackground(context) &&
          !context.pendingCompactionPublication &&
          context.session.status === "ready" &&
          context.resumeSessionId === sourceId &&
          context.lastAssistantUuid === cut &&
          context.currentApiModelId === resolveApiModelId(selection);
        if (!idle()) return;
        const copy = yield* Effect.tryPromise(() => background.job.claim(sourceId, cut, idle)).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (!copy) return;
        const original = context.session.resumeCursor;
        const originalState = readClaudeResumeState(original);
        const discard = Effect.promise(copy.discard);
        if (!idle() || originalState?.resume !== sourceId) {
          yield* discard;
          return;
        }
        yield* stopSessionInternal(context, { emitExitEvent: false }).pipe(
          Effect.onError(() => discard),
        );
        // The fork has new message UUIDs. Only the turn count carries over.
        const cursor = {
          threadId: input.threadId,
          resume: copy.copyId,
          turnCount: originalState.turnCount ?? context.turns.length,
          processedTokenTotal: 0,
          tokenAccountingVersion: 1,
        };
        return (generation: string) =>
          withSessionLifecycleLock(
            input.threadId,
            Effect.gen(function* () {
              const resume = (resumeCursor: unknown) =>
                Effect.gen(function* () {
                  const launch = {
                    ...background.launch,
                    modelSelection: selection,
                    lifecycleGeneration: generation,
                    resumeCursor,
                  };
                  const session = yield* startSessionUnlocked(
                    launch,
                    undefined,
                    resumeCursor === cursor ? copy.copyId : undefined,
                  );
                  if (!didResumeSession(launch, session)) {
                    return yield* new ProviderAdapterValidationError({
                      provider: PROVIDER,
                      operation: "session/reconfigure",
                      issue: "Claude did not resume the requested conversation.",
                    });
                  }
                  return session;
                });
              const started = yield* Effect.result(resume(cursor));
              if (started._tag === "Failure") {
                const failed = deps.sessions.get(input.threadId);
                if (failed) yield* stopSessionInternal(failed, { emitExitEvent: false });
                yield* discard;
                return yield* resume(original).pipe(
                  Effect.onError(() => {
                    const failedRestore = deps.sessions.get(input.threadId);
                    return failedRestore
                      ? stopSessionInternal(failedRestore, { emitExitEvent: false }).pipe(
                          Effect.ignore,
                        )
                      : Effect.void;
                  }),
                );
              }
              const current = deps.sessions.get(input.threadId);
              current?.backgroundCompaction?.job.reset(copy.after);
              if (current) {
                const stamp = yield* makeEventStamp();
                yield* offerRuntimeEvent(current, {
                  ...stamp,
                  type: "thread.state.changed",
                  provider: PROVIDER,
                  threadId: input.threadId,
                  payload: { state: "compacted" },
                  providerRefs: nativeProviderRefs(current),
                });
              }
              return started.success;
            }),
          );
      }),
    );

  const prepareSessionReplacement: NonNullable<ClaudeAdapterShape["prepareSessionReplacement"]> = (
    input,
  ) =>
    withSessionLifecycleLock(
      input.threadId,
      Effect.gen(function* () {
        const context = deps.sessions.get(input.threadId);
        if (!context) return undefined;
        const preflight = yield* resolveClaudeStartPreflight(input).pipe(
          // Only preflight is reversible; never abandon process retirement under a deadline while the persisted binding still claims ownership.
          Effect.timeoutOrElse({
            duration: Duration.seconds(60),
            onTimeout: () =>
              Effect.fail(
                new ProviderAdapterValidationError({
                  provider: PROVIDER,
                  operation: "session/reconfigure",
                  issue:
                    "Claude session preparation timed out. Check the provider runtime and try again.",
                }),
              ),
          }),
          Effect.mapError(
            (error) =>
              new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "session/reconfigure",
                issue: error.issue,
              }),
          ),
        );
        yield* assertSessionReplaceable(input.threadId);
        const session = context.session;
        yield* stopSessionInternal(context, { emitExitEvent: false });
        return {
          previousSession: session,
          startSession: (startInput) =>
            withSessionLifecycleLock(
              startInput.threadId,
              startSessionUnlocked(startInput, preflight),
            ),
        };
      }),
    );

  const prewarmSession: NonNullable<ClaudeAdapterShape["prewarmSession"]> = (input) =>
    withSessionLifecycleLock(
      input.threadId,
      Effect.gen(function* () {
        if (
          (input.provider !== undefined && input.provider !== PROVIDER) ||
          input.resumeCursor !== undefined ||
          input.runtimeMode === "auto" ||
          deps.sessions.has(input.threadId) ||
          deps.failedStartupProcessOwners.has(input.threadId)
        ) {
          return false;
        }
        const route = yield* resolveChatLaunch(input);
        const key = claudeWarmLaunchKey(input, route.qooqiChatIdentity);
        const current = warmLaunch;
        if (
          current?.threadId === input.threadId &&
          current.key === key &&
          !current.launch.hasExited()
        ) {
          yield* armWarmLaunchReaper(current);
          return false;
        }
        // Not interruptible from spawn to slot: a cancelled request (a dropped socket) would otherwise leave a CLI that nothing owns.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            // The replaced launch is closed here and its exit proven in the background, so a send after a model or draft switch is not held behind it.
            yield* retireWarmLaunch();
            const launch = yield* launchClaudeSession(input, route);
            yield* retireWarmLaunch();
            const slot: ClaudeWarmLaunch = {
              threadId: input.threadId,
              key,
              launch,
              reaper: undefined,
            };
            warmLaunch = slot;
            yield* armWarmLaunchReaper(slot);
            return true;
          }),
        );
      }),
    );

  const discardWarmLaunch = (threadId: ThreadId) => drainWarmLaunch(threadId).pipe(Effect.ignore);

  const startSession: ClaudeAdapterShape["startSession"] = (input) =>
    withSessionLifecycleLock(input.threadId, startSessionUnlocked(input));

  const stopSession: ClaudeAdapterShape["stopSession"] = (threadId) =>
    withSessionLifecycleLock(
      threadId,
      Effect.gen(function* () {
        const failedOwner = deps.failedStartupProcessOwners.get(threadId);
        if (failedOwner) yield* teardownFailedStartupProcess(threadId, failedOwner);
        const context = deps.sessions.get(threadId);
        if (!context) {
          return;
        }
        yield* stopSessionInternal(context, {
          emitExitEvent: true,
        });
      }),
    );

  const drainWarmAndRetiring = () =>
    settleConcurrentTeardowns(
      [
        drainWarmLaunch(),
        settleConcurrentTeardowns([...retiringWarmProcesses], proveRetiringWarmProcess),
      ],
      (teardown) => teardown,
    );

  return {
    resolveClaudeSdkEnv,
    bindClaudeProcessOwner,
    teardownClaudeProcess,
    teardownFailedStartupProcess,
    stopSessionInternal,
    prepareClaudeCompactionSwap,
    prepareSessionReplacement,
    prewarmSession,
    releasePrewarmedSession: discardWarmLaunch,
    startSession,
    stopSession,
    drainWarmAndRetiring,
  };
}

export type ClaudeAdapterSessionLaunch = ReturnType<typeof createClaudeAdapterSessionLaunch>;
