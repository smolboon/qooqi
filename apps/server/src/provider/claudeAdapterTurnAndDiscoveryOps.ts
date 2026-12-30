import type { ModelInfo, PermissionMode, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type ProviderInteractionMode,
  type ProviderListAgentsResult,
  type ProviderListCommandsInput,
  type ProviderListCommandsResult,
  type ProviderListModelsResult,
  type ProviderListSkillsInput,
  type ProviderListSkillsResult,
  type ProviderSendTurnInput,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import {
  getEffectiveClaudeCodeEffort,
  getModelCapabilities,
  hasEffortLevel,
  normalizeClaudeModelOptions,
  resolveApiModelId,
  stripClaudeContextWindowSuffix,
  trimOrNull,
} from "@qooqi/shared/model";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Fiber,
  Option,
  Queue,
  Random,
  type Scope,
} from "effect";

import { withAgentGatewayTurnCancellation } from "../agentGateway/sessionLease.ts";
import { invalidateHotSessionPrediction } from "../composerPrediction/hotSessionPredictions.ts";
import type { ServerConfigShape } from "../config.ts";
import { buildFileAttachmentsPromptBlock } from "./attachmentProjection.ts";
import { claudeCacheForModel, claudeCacheContextTokens } from "./claudeCacheObservation.ts";
import { claudeImportCopy } from "./claudeImportCopy.ts";
import { withClaudeArtifactOptIn } from "./claudeProcessEnv.ts";
import {
  ambientClaudeConfigDir,
  claudeAccountSessionStore,
  readClaudeSessionMessagesInEnvironment,
} from "./claudeSessionStore.ts";
import { hasOnlyCompletedClaudeTasks, hasUnfinishedClaudeTasks } from "./claudeTaskTracker.ts";
import {
  resolveClaudeApiModelIdContextWindowMaxTokens,
  resolveSelectedClaudeAutoCompactWindow,
} from "./claudeTokenUsage.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
} from "./Errors.ts";
import type { ClaudeAdapterShape } from "./Services/ClaudeAdapter.ts";
import { assessClaudeCache } from "@qooqi/shared/claudeCache";
import {
  type ClaudeAdapterEventSupport,
  cancelPendingTurnRetry,
  readClaudeContextUsage,
  updateResumeCursor,
} from "./claudeAdapterEventSupport.ts";
import {
  type ClaudeAdapterSessionLaunch,
  verifyClaudeAutoModelSupport,
} from "./claudeAdapterSessionLaunch.ts";
import {
  CLAUDE_COMPOSER_CAPABILITIES,
  CLAUDE_DISCOVERY_THREAD_ID,
  CLAUDE_INTERRUPT_TIMEOUT,
  CLAUDE_NATIVE_COMMAND_LOOKUP_TIMEOUT_MS,
  CLAUDE_SETTING_SOURCES,
  PROVIDER,
  awaitCancelledCompactionPublication,
  buildUserMessageEffect,
  claudeDiscoveryKey,
  claudeExecutable,
  claudeModelCapabilities,
  hasActiveClaudeCompactionWork,
  isClaudeCompactionCommand,
  isClaudeNativeSlashCommand,
  makeEventStamp,
  mapClaudeModelInfo,
  mapSupportedCommands,
  nativeProviderRefs,
  neverResolvingUserMessageStream,
  nowIso,
  readClaudeResumeState,
  requireSession,
  resolveClaudeArtifactsState,
  resolveClaudeAutoModeModel,
  resolveSelectedClaudeThinkingToggle,
  syncClaudeCacheResumeCursor,
  toMessage,
  toRequestError,
} from "./claudeAdapterHelpers.ts";
import type {
  ClaudeAdapterLiveOptions,
  ClaudeProcessOwner,
  ClaudeQueryRuntime,
  ClaudeSessionContext,
  ClaudeTurnState,
  CreateClaudeQueryFn,
  ForkNativeSessionFn,
  PendingUserInputResult,
  ReadNativeSessionMessagesFn,
} from "./claudeAdapterTypes.ts";

export interface ClaudeAdapterTurnAndDiscoveryOpsDeps {
  readonly adapterScope: Scope.Scope;
  readonly fileSystem: FileSystem.FileSystem;
  readonly serverConfig: ServerConfigShape;
  readonly options: ClaudeAdapterLiveOptions | undefined;
  readonly createQuery: CreateClaudeQueryFn;
  readonly forkNativeSession: ForkNativeSessionFn;
  readonly readNativeSessionMessages: ReadNativeSessionMessagesFn;
  readonly sessions: Map<ThreadId, ClaudeSessionContext>;
  readonly cachedAgentsByKey: Map<string, ProviderListAgentsResult>;
  readonly discoveredModelsByKey: Map<string, ReadonlyArray<ModelInfo>>;
  readonly eventSupport: ClaudeAdapterEventSupport;
  readonly sessionLaunch: Pick<
    ClaudeAdapterSessionLaunch,
    "resolveClaudeSdkEnv" | "bindClaudeProcessOwner" | "teardownClaudeProcess"
  >;
}

function snapshotThread(context: ClaudeSessionContext): Effect.Effect<
  {
    threadId: ThreadId;
    turns: ReadonlyArray<{
      id: TurnId;
      items: ReadonlyArray<unknown>;
    }>;
  },
  ProviderAdapterValidationError
> {
  return Effect.gen(function* () {
    const threadId = context.session.threadId;
    if (!threadId) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "readThread",
        issue: "Session thread id is not initialized yet.",
      });
    }
    return {
      threadId,
      turns: context.turns.map((turn) => ({ id: turn.id, items: [] })),
    };
  });
}

function resolveNativeCommandNames(
  context: ClaudeSessionContext,
  text: string | undefined,
): Effect.Effect<ReadonlySet<string> | undefined> {
  return isClaudeNativeSlashCommand(text)
    ? Effect.tryPromise(() => context.query.supportedCommands()).pipe(
        Effect.timeoutOption(CLAUDE_NATIVE_COMMAND_LOOKUP_TIMEOUT_MS),
        Effect.map((commands) =>
          Option.isSome(commands)
            ? new Set(
                commands.value.flatMap((command) => [command.name, ...(command.aliases ?? [])]),
              )
            : undefined,
        ),
        Effect.orElseSucceed(() => undefined),
      )
    : Effect.succeed(undefined);
}

// Skip the mode switch only on the first turn at the spawn mode; later the CLI mode is opaque (canUseTool is shadowed in bypass).
function applyInteractionModePermission(
  context: ClaudeSessionContext,
  threadId: ThreadId,
  interactionMode: ProviderSendTurnInput["interactionMode"],
): Effect.Effect<ProviderInteractionMode, ProviderAdapterError> {
  return Effect.gen(function* () {
    const effectiveInteractionMode = interactionMode ?? "default";
    const desiredPermissionMode: PermissionMode | undefined =
      effectiveInteractionMode === "plan"
        ? "plan"
        : context.basePermissionMode !== undefined || context.lastInteractionMode === "plan"
          ? (context.basePermissionMode ?? "default")
          : undefined;
    const canSkipRedundantSpawnModeRequest =
      context.firstTurnSpawnModeAuthoritative &&
      desiredPermissionMode === context.spawnPermissionMode;
    if (desiredPermissionMode !== undefined && !canSkipRedundantSpawnModeRequest) {
      yield* Effect.tryPromise({
        try: () => context.query.setPermissionMode(desiredPermissionMode),
        catch: (cause) => toRequestError(threadId, "turn/setPermissionMode", cause),
      });
    }
    return effectiveInteractionMode;
  });
}

function staleTurnError() {
  return new ProviderAdapterValidationError({
    provider: PROVIDER,
    operation: "turn/steer.stale",
    issue: "Claude's original turn ended while your message was preparing. It was not sent.",
  });
}

function forkCopyError(cause: unknown) {
  return new ProviderAdapterRequestError({
    provider: PROVIDER,
    method: "session/fork",
    detail: toMessage(cause, "Failed to fork the Claude session transcript."),
    cause,
  });
}

const rollbackThread: ClaudeAdapterShape["rollbackThread"] = (threadId, _numTurns) =>
  Effect.fail(
    new ProviderAdapterValidationError({
      provider: PROVIDER,
      operation: "rollbackThread",
      issue:
        `Claude rollback requires a session restart for thread '${threadId}'. ` +
        "ProviderService owns that restart and retained-transcript bootstrap.",
    }),
  );

const listSkills: NonNullable<ClaudeAdapterShape["listSkills"]> = (
  _input: ProviderListSkillsInput,
) =>
  Effect.succeed({
    skills: [],
    source: "unsupported",
    cached: false,
  } satisfies ProviderListSkillsResult);

const getComposerCapabilities: NonNullable<ClaudeAdapterShape["getComposerCapabilities"]> = () =>
  Effect.succeed(CLAUDE_COMPOSER_CAPABILITIES);

export function createClaudeAdapterTurnAndDiscoveryOps(deps: ClaudeAdapterTurnAndDiscoveryOpsDeps) {
  const {
    offerRuntimeEvent,
    emitCompactionProgress,
    cancelReservedCompaction,
    emitClaudeCacheObservation,
    emitTrackedTasksUpdated,
    settlePendingApproval,
    settlePendingUserInput,
    completeTurn,
    releaseForegroundWorkForSteer,
  } = deps.eventSupport;

  const { resolveClaudeSdkEnv, bindClaudeProcessOwner, teardownClaudeProcess } = deps.sessionLaunch;

  const failedDiscoveryProcessOwners = new Set<ClaudeProcessOwner>();

  const teardownFailedDiscoveryProcesses = () =>
    Effect.forEach(
      failedDiscoveryProcessOwners,
      (owner) =>
        teardownClaudeProcess(CLAUDE_DISCOVERY_THREAD_ID, owner).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              failedDiscoveryProcessOwners.delete(owner);
            }),
          ),
        ),
      { discard: true },
    );

  const teardownDiscoveryProcess = (owner: ClaudeProcessOwner) =>
    teardownClaudeProcess(CLAUDE_DISCOVERY_THREAD_ID, owner).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          if (owner.process) {
            failedDiscoveryProcessOwners.add(owner);
          }
        }),
      ),
    );

  const getClaudeCacheObservation: NonNullable<ClaudeAdapterShape["getClaudeCacheObservation"]> = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const context = yield* requireSession(deps.sessions, threadId);
      // A fresh session with no cache metadata has no prompt cache; skipping `getContextUsage` avoids blocking the first turn on the CLI handshake.
      if (!context.resumeSessionId && context.turns.length === 0 && !context.cacheObservation) {
        return undefined;
      }
      const usage = yield* readClaudeContextUsage(context);
      if (context.stopped || deps.sessions.get(threadId) !== context) return undefined;
      const observedAt = yield* nowIso;
      const previous = claudeCacheForModel(context.cacheObservation, context.currentApiModelId);
      const contextTokens =
        (usage ? claudeCacheContextTokens(usage) : undefined) ?? previous?.contextTokens;
      if (!previous && contextTokens === undefined) return undefined;
      // SessionStart can report cache size without a model; bind it to the current runtime before preflight compares a requested switch.
      const model = previous?.model ?? context.currentApiModelId;
      const observation = {
        ...(previous ?? {
          observedAt,
          state: "unknown" as const,
          source: "local-estimate" as const,
          ...(context.resumeSessionId ? { nativeSessionId: context.resumeSessionId } : {}),
        }),
        processId: context.cacheProcessId,
        ...(model ? { model } : {}),
        ...(context.lifecycleGeneration
          ? { lifecycleGeneration: context.lifecycleGeneration }
          : {}),
        ...(contextTokens !== undefined ? { contextTokens } : {}),
      };
      const state = assessClaudeCache(observation, Date.parse(observedAt)).state;
      context.cacheObservation = { ...observation, state };
      syncClaudeCacheResumeCursor(context);
      yield* emitClaudeCacheObservation(context);
      return context.cacheObservation;
    });

  const sendTurnCore = (
    input: ProviderSendTurnInput,
    compactionTurnId?: TurnId,
    cancelled?: Deferred.Deferred<void>,
    ordinaryChat = false,
  ): ReturnType<ClaudeAdapterShape["sendTurn"]> =>
    Effect.gen(function* () {
      const context = yield* requireSession(deps.sessions, input.threadId);
      const isCompaction = compactionTurnId !== undefined || isClaudeCompactionCommand(input.input);
      if (isCompaction && (input.attachments?.length ?? 0) > 0) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startClaudeCompaction",
          issue:
            "Native Claude compaction does not accept attachments. Remove them before compacting.",
        });
      }
      let nativeCommandNames: ReadonlySet<string> | undefined;
      if (isCompaction) {
        const commands = yield* Effect.tryPromise({
          try: () => context.query.supportedCommands(),
          catch: (cause) =>
            new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startClaudeCompaction",
              issue: `Could not discover native compaction support: ${toMessage(cause, "Command discovery failed.")}`,
            }),
        }).pipe(
          // SDK initialization can outlive the context-meter deadline; keep this wait short so the ordered delivery source is not held for a minute.
          Effect.raceFirst(
            Deferred.await(context.stoppedSignal).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderAdapterValidationError({
                    provider: PROVIDER,
                    operation: "startClaudeCompaction",
                    issue: "Claude's session changed while preparing compaction. Try again.",
                  }),
                ),
              ),
            ),
          ),
          Effect.raceFirst(
            Deferred.await(cancelled!).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderAdapterValidationError({
                    provider: PROVIDER,
                    operation: "startClaudeCompaction",
                    issue: "Claude compaction preparation was cancelled. Try again.",
                  }),
                ),
              ),
            ),
          ),
          Effect.timeoutOption(Duration.seconds(5)),
        );
        if (Option.isNone(commands)) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startClaudeCompaction",
            issue: "Claude command discovery timed out before compaction. Try again.",
          });
        }
        if (!commands.value.some((command) => command.name === "compact")) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startClaudeCompaction",
            issue: "Native context compaction is unavailable in this Claude runtime.",
          });
        }
        const discoveredCommandNames = new Set<string>();
        for (const command of commands.value) {
          discoveredCommandNames.add(command.name);
          if (command.aliases) {
            for (const alias of command.aliases) {
              discoveredCommandNames.add(alias);
            }
          }
        }
        nativeCommandNames = discoveredCommandNames;
        if (context.stopped || deps.sessions.get(input.threadId) !== context) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startClaudeCompaction",
            issue: "Claude's session changed while preparing compaction. Try again.",
          });
        }
      }
      if (isCompaction && hasActiveClaudeCompactionWork(context)) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startClaudeCompaction",
          issue: "Wait for Claude's active turn and shared tasks to finish before compacting.",
        });
      }
      if (isCompaction && !context.resumeSessionId) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startClaudeCompaction",
          issue: "Claude's native session identity is unavailable for compaction.",
        });
      }
      const modelSelection =
        !isCompaction && input.modelSelection?.provider === "claudeAgent"
          ? input.modelSelection
          : undefined;
      const requestedAutoCompactWindow = resolveSelectedClaudeAutoCompactWindow(
        modelSelection?.model,
        normalizeClaudeModelOptions(modelSelection?.model, modelSelection?.options)
          ?.autoCompactWindow,
      );

      if (context.turnState) {
        yield* completeTurn(context, "completed");
      }

      if (hasOnlyCompletedClaudeTasks(context.trackedTasks)) {
        context.trackedTasks.clear();
        yield* updateResumeCursor(context);
      }

      let apiModelChanged = false;
      if (modelSelection?.model) {
        const apiModelId = resolveApiModelId(modelSelection);
        if (apiModelId !== context.currentApiModelId) {
          apiModelChanged = true;
          if (context.session.runtimeMode === "auto") {
            yield* verifyClaudeAutoModelSupport({
              queryRuntime: context.query,
              discoveryKey: context.accountDiscoveryKey,
              selectedModel: modelSelection.model,
              apiModelId,
              operation: "sendTurn",
            });
          }
          yield* Effect.tryPromise({
            try: () => context.query.setModel(apiModelId),
            catch: (cause) => toRequestError(input.threadId, "turn/setModel", cause),
          });
        }
        context.currentApiModelId = apiModelId;
        context.rerouteOriginalApiModelId = undefined;
        if (apiModelChanged) {
          context.cacheObservation = claudeCacheForModel(context.cacheObservation, apiModelId);
          context.lastKnownContextWindow =
            resolveClaudeApiModelIdContextWindowMaxTokens(apiModelId);
          context.lastKnownAutoCompactThreshold = requestedAutoCompactWindow;
        }
        yield* updateResumeCursor(context);
      }

      if (modelSelection && apiModelChanged) {
        context.emittedContextUsageWarnings.delete("near-window");
        context.emittedContextUsageWarnings.delete("large-prompt");

        const configuredWindow = {
          autoCompactWindow: requestedAutoCompactWindow ?? null,
          model: modelSelection.model,
          apiModelId: context.currentApiModelId,
        };
        const configuredStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent(context, {
          type: "session.configured",
          eventId: configuredStamp.eventId,
          provider: PROVIDER,
          createdAt: configuredStamp.createdAt,
          threadId: input.threadId,
          payload: { config: configuredWindow },
          providerRefs: nativeProviderRefs(context),
        });
      }

      const cachedAccountModels = modelSelection
        ? deps.discoveredModelsByKey.get(context.accountDiscoveryKey)
        : undefined;
      const useSpawnDefaults =
        modelSelection !== undefined &&
        !apiModelChanged &&
        context.turns.length === 0 &&
        context.firstTurnSpawnModeAuthoritative &&
        modelSelection.options?.effort === undefined &&
        modelSelection.options?.thinking === undefined &&
        modelSelection.options?.fastMode === undefined &&
        context.currentEffort === getEffectiveClaudeCodeEffort(null) &&
        !context.currentFastMode &&
        !context.currentUltracode &&
        context.currentAlwaysThinkingEnabled ===
          resolveSelectedClaudeThinkingToggle(modelSelection.model, undefined);
      const turnModels = useSpawnDefaults
        ? cachedAccountModels
        : modelSelection
          ? yield* Effect.tryPromise(() => context.query.supportedModels()).pipe(
              Effect.timeoutOption(Duration.seconds(5)),
              Effect.catch(() => Effect.succeed(Option.none<ReadonlyArray<ModelInfo>>())),
              Effect.map((models) =>
                Option.isSome(models)
                  ? models.value
                  : deps.discoveredModelsByKey.get(context.accountDiscoveryKey),
              ),
            )
          : undefined;
      const turnModelResolution =
        modelSelection && turnModels
          ? resolveClaudeAutoModeModel(turnModels, new Set([modelSelection.model]))
          : undefined;
      const nativeTurnModel =
        turnModelResolution?.status === "matched" ? turnModelResolution.model : undefined;
      const turnCaps = nativeTurnModel ? claudeModelCapabilities(nativeTurnModel) : undefined;

      const requestedThinking = resolveSelectedClaudeThinkingToggle(
        modelSelection?.model,
        modelSelection?.options?.thinking,
        turnCaps,
      );
      if (modelSelection && requestedThinking !== context.currentAlwaysThinkingEnabled) {
        yield* Effect.tryPromise({
          try: () =>
            context.query.applyFlagSettings({
              alwaysThinkingEnabled: requestedThinking ?? null,
            }),
          catch: (cause) => toRequestError(input.threadId, "turn/applyFlagSettings", cause),
        });
        context.currentAlwaysThinkingEnabled = requestedThinking;
      }

      // Effort, fast mode and ultracode are Settings keys so they apply live; `max` has none and restarts upstream (claudeSelectionRequiresRestart).
      if (modelSelection) {
        const selectedCaps = turnCaps ?? getModelCapabilities("claudeAgent", modelSelection.model);
        const requestedEffortOption = trimOrNull(modelSelection.options?.effort ?? null);
        const validEffort =
          requestedEffortOption && hasEffortLevel(selectedCaps, requestedEffortOption)
            ? requestedEffortOption
            : null;
        if (
          requestedEffortOption &&
          validEffort === null &&
          nativeTurnModel &&
          (nativeTurnModel.supportsEffort === false ||
            nativeTurnModel.supportedEffortLevels !== undefined)
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: `The Claude CLI does not support effort "${requestedEffortOption}" for model "${modelSelection.model}". Refresh the model list and select a supported level.`,
          });
        }
        const requestedEffort = getEffectiveClaudeCodeEffort(validEffort);
        const requestedUltracode =
          validEffort === "ultracode" && hasEffortLevel(selectedCaps, "xhigh");
        const requestedFastMode =
          modelSelection.options?.fastMode === true && selectedCaps.supportsFastMode;
        const effortChanged =
          requestedEffort !== context.currentEffort &&
          requestedEffort !== "max" &&
          context.currentEffort !== "max";
        const ultracodeChanged = requestedUltracode !== context.currentUltracode;
        const fastModeChanged = requestedFastMode !== context.currentFastMode;
        if (effortChanged || ultracodeChanged || fastModeChanged) {
          yield* Effect.tryPromise({
            try: () =>
              context.query.applyFlagSettings({
                ...(effortChanged
                  ? { effortLevel: requestedEffort as Exclude<typeof requestedEffort, "max"> }
                  : {}),
                ...(ultracodeChanged ? { ultracode: requestedUltracode ? true : null } : {}),
                ...(fastModeChanged ? { fastMode: requestedFastMode ? true : null } : {}),
              }),
            catch: (cause) => toRequestError(input.threadId, "turn/applyFlagSettings", cause),
          });
          if (effortChanged) {
            context.currentEffort = requestedEffort;
          }
          context.currentUltracode = requestedUltracode;
          context.currentFastMode = requestedFastMode;
        }
      }

      const effectiveInteractionMode = isCompaction
        ? (context.lastInteractionMode ?? "default")
        : yield* applyInteractionModePermission(context, input.threadId, input.interactionMode);

      const turnId = compactionTurnId ?? TurnId.makeUnsafe(yield* Random.nextUUIDv4);
      context.processedTokenTurnBaseline = context.processedTokenTotal;
      const cleanAssistantUuidBeforeTurn =
        context.lastAssistantUuid ?? context.turnBoundaries.at(-1)?.assistantUuid;
      const turnState: ClaudeTurnState = {
        turnId,
        startedAt: yield* nowIso,
        interactionMode: effectiveInteractionMode,
        ...(cleanAssistantUuidBeforeTurn ? { cleanAssistantUuidBeforeTurn } : {}),
        compactionSelection:
          ordinaryChat &&
          !isCompaction &&
          !!context.backgroundCompaction &&
          !input.input?.trimStart().startsWith("/")
            ? modelSelection
            : undefined,
        ...(isCompaction
          ? {
              explicitCompaction: {
                nativeSessionId: context.resumeSessionId!,
                boundaryObserved: false,
              },
            }
          : {}),
        assistantTextBlocks: new Map(),
        reasoningBlocks: new Map(),
        assistantTextBlockOrder: [],
        capturedProposedPlanKeys: new Set(),
        sawFileChange: false,
        nextSyntheticAssistantBlockIndex: -1,
        assistantMessageBlockBase: 0,
      };

      const updatedAt = yield* nowIso;
      if (
        isCompaction &&
        (context.stopped ||
          deps.sessions.get(input.threadId) !== context ||
          hasActiveClaudeCompactionWork(context))
      ) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startClaudeCompaction",
          issue: "Claude's session became active while preparing compaction. Try again when idle.",
        });
      }
      if (isCompaction && cancelled && (yield* Deferred.isDone(cancelled))) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startClaudeCompaction",
          issue: "Claude compaction preparation was cancelled. Try again.",
        });
      }
      context.turnState = turnState;
      context.lastTurnId = turnId;
      context.lastCompletedTurnStatus = undefined;
      invalidateHotSessionPrediction(context.session.threadId);
      context.session = {
        ...context.session,
        status: "running",
        activeTurnId: turnId,
        updatedAt,
      };

      const turnStartedStamp = yield* makeEventStamp();
      const publication = Effect.gen(function* () {
        yield* offerRuntimeEvent(context, {
          type: "turn.started",
          eventId: turnStartedStamp.eventId,
          provider: PROVIDER,
          createdAt: turnStartedStamp.createdAt,
          threadId: context.session.threadId,
          turnId,
          payload: context.currentApiModelId
            ? { model: stripClaudeContextWindowSuffix(context.currentApiModelId) }
            : modelSelection?.model
              ? { model: modelSelection.model }
              : {},
          providerRefs: {},
        });

        if (isCompaction) yield* emitCompactionProgress(context, turnState);

        if (hasUnfinishedClaudeTasks(context.trackedTasks)) {
          yield* emitTrackedTasksUpdated(context, {
            rawPayload: {
              source: "claude.resume-cursor",
              trackedTaskCount: context.trackedTasks.size,
            },
          });
        }
      });
      let compactionPublication: Fiber.Fiber<void> | undefined;
      if (isCompaction) {
        compactionPublication = yield* publication.pipe(Effect.forkIn(deps.adapterScope));
        const published = yield* Fiber.join(compactionPublication).pipe(
          Effect.as(true),
          Effect.raceFirst(Deferred.await(cancelled!).pipe(Effect.as(false))),
          Effect.raceFirst(Deferred.await(context.stoppedSignal).pipe(Effect.as(false))),
          Effect.onInterrupt(() =>
            cancelReservedCompaction(context, turnState, compactionPublication!),
          ),
        );
        if (!published) {
          yield* cancelReservedCompaction(context, turnState, compactionPublication);
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startClaudeCompaction",
            issue: "Claude compaction preparation was cancelled. Try again.",
          });
        }
      } else {
        yield* publication;
      }

      const message = yield* buildUserMessageEffect(input, {
        fileSystem: deps.fileSystem,
        attachmentsDir: deps.serverConfig.attachmentsDir,
        nativeCommandNames:
          nativeCommandNames ?? (yield* resolveNativeCommandNames(context, input.input)),
      });

      const enqueued = isCompaction
        ? yield* Effect.sync(
            () =>
              !Deferred.isDoneUnsafe(cancelled!) &&
              !context.stopped &&
              deps.sessions.get(input.threadId) === context &&
              Queue.offerUnsafe(context.promptQueue, { type: "message", message }),
          )
        : yield* Queue.offer(context.promptQueue, { type: "message", message }).pipe(
            Effect.mapError((cause) => toRequestError(input.threadId, "turn/start", cause)),
          );
      if (isCompaction && !enqueued) {
        yield* cancelReservedCompaction(context, turnState, compactionPublication!);
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startClaudeCompaction",
          issue: "Claude compaction preparation was cancelled. Try again.",
        });
      }

      context.firstTurnSpawnModeAuthoritative = false;

      return {
        threadId: context.session.threadId,
        turnId,
        ...(context.session.resumeCursor !== undefined
          ? { resumeCursor: context.session.resumeCursor }
          : {}),
      };
    });

  const withPendingDispatch = (
    input: ProviderSendTurnInput,
    dispatch: (cancelled?: Deferred.Deferred<void>) => ReturnType<ClaudeAdapterShape["sendTurn"]>,
    cancellation?: Deferred.Deferred<void>,
  ): ReturnType<ClaudeAdapterShape["sendTurn"]> =>
    Effect.gen(function* () {
      let context = yield* requireSession(deps.sessions, input.threadId);
      if (context.pendingCompactionPublication) {
        if (isClaudeCompactionCommand(input.input)) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startClaudeCompaction",
            issue: "Claude's cancelled compaction events are still being published. Try again.",
          });
        }
        yield* awaitCancelledCompactionPublication(context);
        context = yield* requireSession(deps.sessions, input.threadId);
      }
      const selection = isClaudeCompactionCommand(input.input) ? undefined : input.modelSelection;
      if (
        selection?.provider === "claudeAgent" &&
        resolveSelectedClaudeAutoCompactWindow(
          selection.model,
          normalizeClaudeModelOptions(selection.model, selection.options)?.autoCompactWindow,
        ) !== context.currentAutoCompactWindow
      ) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "session/reconfigure",
          issue:
            "Claude's auto-compact setting requires an idle session restart with resume before sending.",
        });
      }
      const cancelled = isClaudeCompactionCommand(input.input)
        ? (cancellation ?? (yield* Deferred.make<void>()))
        : undefined;
      if (cancelled && (yield* Deferred.isDone(cancelled))) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startClaudeCompaction",
          issue: "Claude compaction preparation was cancelled. Try again.",
        });
      }
      context.backgroundCompaction?.job.cancel();
      if (cancelled) context.pendingCompactionPreparations.add(cancelled);
      context.pendingDispatches = (context.pendingDispatches ?? 0) + 1;
      return yield* dispatch(cancelled).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            context.pendingDispatches = (context.pendingDispatches ?? 1) - 1;
            if (cancelled) context.pendingCompactionPreparations.delete(cancelled);
          }),
        ),
      );
    });

  const sendTurn: ClaudeAdapterShape["sendTurn"] = (input, options) =>
    withPendingDispatch(
      input,
      (cancelled) =>
        sendTurnCore(input, undefined, cancelled, options?.usePreparedClaudeCompaction),
      options?.claudeCompactionCancellation,
    );

  const startClaudeCompaction: NonNullable<ClaudeAdapterShape["startClaudeCompaction"]> = (input) =>
    withPendingDispatch(
      { threadId: input.threadId, input: "/compact", attachments: [] },
      (cancelled) =>
        sendTurnCore(
          { threadId: input.threadId, input: "/compact", attachments: [] },
          input.turnId,
          cancelled,
        ),
      input.cancellation,
    );

  const cancelClaudeCompactionDiscovery: NonNullable<
    ClaudeAdapterShape["cancelClaudeCompactionDiscovery"]
  > = (threadId) =>
    Effect.gen(function* () {
      const context = deps.sessions.get(threadId);
      if (!context) return;
      for (const cancelled of Array.from(context.pendingCompactionPreparations)) {
        yield* Deferred.succeed(cancelled, undefined);
      }
    });

  // The CLI reads a steer only when it builds the next API request, so one parked behind long tools waits for them.
  const steerTurn: ClaudeAdapterShape["steerTurn"] = (input, options) => {
    if (options?.expectedTurnId === undefined && isClaudeCompactionCommand(input.input))
      return sendTurn(input, options);
    return withPendingDispatch(input, () =>
      Effect.gen(function* () {
        const context = yield* requireSession(deps.sessions, input.threadId);
        const liveTurnState = context.turnState;
        if (
          options?.expectedTurnId !== undefined &&
          (liveTurnState?.turnId !== options.expectedTurnId || liveTurnState.synthetic === true)
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "turn/steer.stale",
            issue: "The requested steering turn has already ended or changed.",
          });
        }
        if (liveTurnState === undefined || liveTurnState.synthetic === true) {
          return yield* sendTurn(input);
        }

        const originalTurn = () => {
          const current = context.turnState;
          return context.stopped ||
            deps.sessions.get(input.threadId) !== context ||
            current === undefined ||
            current.turnId !== liveTurnState.turnId
            ? undefined
            : current;
        };
        const requireOriginalTurn = Effect.suspend(() => {
          const current = originalTurn();
          return current ? Effect.succeed(current) : Effect.fail(staleTurnError());
        });

        const message = yield* Effect.gen(function* () {
          const effectiveInteractionMode = yield* applyInteractionModePermission(
            context,
            input.threadId,
            input.interactionMode,
          );
          const modeUpdated = yield* Effect.sync(() => {
            const current = originalTurn();
            if (!current) return false;
            if (effectiveInteractionMode !== current.interactionMode) {
              context.turnState = { ...current, interactionMode: effectiveInteractionMode };
            }
            return true;
          });
          if (!modeUpdated) return yield* staleTurnError();

          return yield* buildUserMessageEffect(input, {
            fileSystem: deps.fileSystem,
            attachmentsDir: deps.serverConfig.attachmentsDir,
            nativeCommandNames: yield* resolveNativeCommandNames(context, input.input),
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : requireOriginalTurn.pipe(Effect.andThen(Effect.failCause(cause))),
          ),
        );
        const commandUuid = yield* Random.nextUUIDv4;
        const steerMessage = { ...message, uuid: commandUuid } as SDKUserMessage;
        const admission = yield* Effect.sync(() => {
          if (!originalTurn()) return "stale";
          const pending = context.pendingTurnRetry;
          const waitingSteers =
            pending?.turnId === liveTurnState.turnId ? pending.steersWaitingForRefresh : undefined;
          if (waitingSteers) {
            waitingSteers.push(steerMessage);
          } else if (
            !Queue.offerUnsafe(context.promptQueue, { type: "message", message: steerMessage })
          ) {
            return "closed";
          }
          context.pendingSteers.set(commandUuid, liveTurnState.turnId);
          return "accepted";
        });
        if (admission === "stale") return yield* staleTurnError();
        if (admission === "closed")
          return yield* toRequestError(
            input.threadId,
            "turn/steer",
            new Error("Claude's prompt queue is closed."),
          );
        yield* cancelPendingTurnRetry(context, liveTurnState.turnId, {
          preserveCredentialRefresh: true,
        });
        if (context.foregroundTasks.size > 0) {
          yield* releaseForegroundWorkForSteer(context);
        }

        const steerText = input.input?.trim();
        if (steerText) {
          const stamp = yield* makeEventStamp();
          yield* offerRuntimeEvent(context, {
            type: "turn.steered",
            eventId: stamp.eventId,
            provider: PROVIDER,
            createdAt: stamp.createdAt,
            threadId: context.session.threadId,
            turnId: liveTurnState.turnId,
            payload: { message: steerText, target: "turn" },
            providerRefs: nativeProviderRefs(context),
          });
        }

        return {
          threadId: context.session.threadId,
          turnId: liveTurnState.turnId,
          ...(context.session.resumeCursor !== undefined
            ? { resumeCursor: context.session.resumeCursor }
            : {}),
        };
      }),
    );
  };

  const interruptTurn: ClaudeAdapterShape["interruptTurn"] = (threadId, turnId, providerThreadId) =>
    Effect.gen(function* () {
      const context = yield* requireSession(deps.sessions, threadId);

      if (providerThreadId !== undefined) {
        if (context.settledSubagentToolUseIds.has(providerThreadId)) {
          return;
        }
        const taskId = context.subagentRuns.get(providerThreadId)?.taskId;
        const stopChild =
          taskId === undefined
            ? Effect.sync(() => {
                context.pendingSubagentStops.add(providerThreadId);
              })
            : Effect.tryPromise({
                try: () => context.query.stopTask(taskId),
                catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
              });
        // Subagents share the parent's MCP transport, so their browser calls register under the parent turn.
        // Revoke the shared bearer before either async stop can yield so a delayed request cannot inherit authority from the next turn.
        yield* withAgentGatewayTurnCancellation(
          context.gatewaySessionLease,
          context.turnState?.turnId,
          stopChild,
        );
        return;
      }

      // Only a different live turn makes a Stop stale; with no live turn the CLI may still emit output, and an idle CLI acks an interrupt at once.
      if (
        turnId !== undefined &&
        context.turnState !== undefined &&
        turnId !== context.turnState.turnId
      ) {
        yield* Effect.logWarning("claude.stale_interrupt_ignored", {
          threadId,
          requestedTurnId: turnId,
          activeTurnId: context.turnState.turnId,
        });
        return;
      }
      const activeTurnId = turnId ?? context.turnState?.turnId;
      if (activeTurnId) {
        context.interruptRequestedTurnId = activeTurnId;
      }
      const cancelledTurnRetry =
        activeTurnId !== undefined && (yield* cancelPendingTurnRetry(context, activeTurnId));
      const acknowledged = yield* withAgentGatewayTurnCancellation(
        context.gatewaySessionLease,
        activeTurnId,
        Effect.tryPromise({
          try: () => context.query.interrupt(),
          catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
        }).pipe(Effect.timeoutOption(CLAUDE_INTERRUPT_TIMEOUT)),
      );
      if (cancelledTurnRetry && context.turnState?.turnId === activeTurnId) {
        yield* completeTurn(
          context,
          "interrupted",
          undefined,
          context.turnState.retriedLegs?.lastResult,
        );
      }
      if (Option.isNone(acknowledged)) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "turn/interrupt",
          detail: `The Claude CLI did not acknowledge the interrupt within ${Duration.toMillis(
            CLAUDE_INTERRUPT_TIMEOUT,
          )}ms.`,
        });
      }
    });

  const stopTask: ClaudeAdapterShape["stopTask"] = (threadId, taskId) =>
    Effect.gen(function* () {
      const context = yield* requireSession(deps.sessions, threadId);
      yield* Effect.tryPromise({
        try: () => context.query.stopTask(taskId),
        catch: (cause) => toRequestError(threadId, "task/stop", cause),
      });
    });

  const backgroundTask: ClaudeAdapterShape["backgroundTask"] = (threadId, toolUseId) =>
    Effect.gen(function* () {
      const context = yield* requireSession(deps.sessions, threadId);
      yield* Effect.tryPromise({
        try: () => context.query.backgroundTasks(toolUseId).then(() => undefined),
        catch: (cause) => toRequestError(threadId, "task/background", cause),
      });
    });

  const steerSubagent: ClaudeAdapterShape["steerSubagent"] = (threadId, providerThreadId, input) =>
    Effect.gen(function* () {
      const context = yield* requireSession(deps.sessions, threadId);
      if (!context.subagentRuns.has(providerThreadId)) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "turn/steerSubagent",
          issue: `Subagent '${providerThreadId}' already finished; the message was not delivered.`,
        });
      }
      const attachmentsBlock = buildFileAttachmentsPromptBlock({
        attachments: input.attachments,
        attachmentsDir: deps.serverConfig.attachmentsDir,
        include: "all-files",
        includeImage: () => true,
      });
      const message = [input.input, attachmentsBlock]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join("\n\n");
      const pending = context.pendingSubagentSteers.get(providerThreadId) ?? [];
      pending.push(message);
      context.pendingSubagentSteers.set(providerThreadId, pending);
    });

  const readThread: ClaudeAdapterShape["readThread"] = (threadId) =>
    Effect.gen(function* () {
      const context = yield* requireSession(deps.sessions, threadId);
      return yield* snapshotThread(context);
    });

  const forkThread: NonNullable<ClaudeAdapterShape["forkThread"]> = (input) =>
    Effect.gen(function* () {
      const liveSource = deps.sessions.get(input.sourceThreadId);
      if (liveSource?.turnState !== undefined && input.throughTurnId === undefined) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkThread",
          issue:
            "The source Claude session has a turn in flight; Qooqi will rebuild the fork from its retained transcript.",
        });
      }
      const importSource = input.requireCompletedSource ? input.importSource : undefined;
      const claudeOptions = importSource
        ? importSource.providerOptions?.claudeAgent
        : input.providerOptions?.claudeAgent;
      const storeInstanceId = importSource
        ? importSource.providerInstanceId
        : input.modelSelection?.instanceId;
      const requiresScopedSessionStore =
        (storeInstanceId !== undefined && storeInstanceId !== "claudeAgent") ||
        claudeOptions?.homePath !== undefined ||
        claudeOptions?.environment !== undefined;
      // The SDK only reads process.env, so another account's store is reached through a short-lived child process with that account's environment.
      const importSessionStore =
        !liveSource && requiresScopedSessionStore && input.requireCompletedSource
          ? claudeAccountSessionStore(
              yield* resolveClaudeSdkEnv(
                claudeOptions?.homePath,
                claudeOptions?.environment,
                importSource
                  ? importSource.providerInstanceId
                  : (input.providerInstanceId ?? input.modelSelection?.instanceId),
              ),
            )
          : undefined;
      const scopedEnvironment = importSessionStore?.environment;
      if (!liveSource && requiresScopedSessionStore && !importSessionStore) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkThread",
          issue:
            "A stopped account-scoped Claude session cannot be forked safely through the default SDK store; Qooqi will rebuild the fork from its retained transcript.",
        });
      }
      const sourceState = readClaudeResumeState(input.sourceResumeCursor);
      const sourceSessionId = liveSource?.resumeSessionId ?? sourceState?.resume;
      if (!sourceSessionId) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkThread",
          issue: "The source Claude session has no resumable native cursor.",
        });
      }
      let upToMessageId = liveSource?.lastAssistantUuid ?? sourceState?.resumeSessionAt;
      if (input.throughTurnId !== undefined) {
        const boundary = (liveSource?.turnBoundaries ?? sourceState?.turnBoundaries ?? []).findLast(
          (entry) => entry.turnId === input.throughTurnId && entry.sessionId === sourceSessionId,
        );
        if (!boundary) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "forkThread",
            issue:
              "The source Claude session has no native boundary for the chosen turn; Qooqi will rebuild the fork from its retained transcript.",
          });
        }
        upToMessageId = boundary.assistantUuid;
      }
      const sourceCwd = liveSource?.session.cwd ?? input.sourceCwd;
      const importCopy =
        input.requireCompletedSource && (scopedEnvironment || !deps.options?.forkNativeSession)
          ? claudeImportCopy({
              stateDir: deps.serverConfig.stateDir,
              threadId: input.threadId,
              sourceConfigDir: importSessionStore?.configDir ?? ambientClaudeConfigDir(),
              sourceSessionId,
              sourceCwd,
              environment: scopedEnvironment ?? process.env,
            })
          : undefined;
      const recovered = importCopy
        ? yield* Effect.tryPromise({ try: importCopy.recover, catch: forkCopyError }).pipe(
            Effect.uninterruptible,
          )
        : undefined;
      let importedSourceMessages;
      if (input.requireCompletedSource && !recovered) {
        const messages = yield* Effect.tryPromise({
          try: async () => {
            if (scopedEnvironment) {
              return readClaudeSessionMessagesInEnvironment({
                sessionId: sourceSessionId,
                dir: sourceCwd,
                environment: scopedEnvironment,
              });
            }
            return deps.readNativeSessionMessages(
              sourceSessionId,
              sourceCwd ? { dir: sourceCwd } : {},
            );
          },
          catch: (cause) =>
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session/read",
              detail: toMessage(cause, "Failed to read the source Claude transcript."),
              cause,
            }),
        });
        const cutoffIndex =
          input.throughTurnId === undefined
            ? messages.length - 1
            : messages.findIndex((message) => message.uuid === upToMessageId);
        if (input.throughTurnId !== undefined && cutoffIndex < 0) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "forkThread",
            issue:
              "The chosen Claude turn is no longer in the native transcript; Qooqi will rebuild the fork from its retained transcript.",
          });
        }
        const completedMessages = messages.slice(0, cutoffIndex + 1);
        const lastMessage = completedMessages.at(-1);
        const message = lastMessage?.message;
        const stopReason =
          message && typeof message === "object" && "stop_reason" in message
            ? message.stop_reason
            : undefined;
        const content =
          message && typeof message === "object" && "content" in message
            ? message.content
            : undefined;
        const legacyTextOnly =
          stopReason === undefined &&
          ((typeof content === "string" && content.trim().length > 0) ||
            (Array.isArray(content) &&
              content.length > 0 &&
              content.every((block) => block?.type === "text")));
        const hasPendingToolUse =
          Array.isArray(content) && content.some((block) => block?.type === "tool_use");
        if (
          lastMessage?.type !== "assistant" ||
          hasPendingToolUse ||
          (!legacyTextOnly &&
            stopReason !== "end_turn" &&
            stopReason !== "stop_sequence" &&
            stopReason !== "max_tokens")
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "forkThread",
            issue:
              "Wait for the source Claude conversation to finish its turn before importing it.",
          });
        }
        upToMessageId = lastMessage.uuid;
        importedSourceMessages = completedMessages;
      }
      const forked =
        recovered ??
        (yield* importCopy && upToMessageId && importedSourceMessages
          ? Effect.tryPromise({
              try: () => importCopy.prepare(upToMessageId!, importedSourceMessages!),
              catch: forkCopyError,
            }).pipe(Effect.uninterruptible)
          : Effect.tryPromise({
              try: () =>
                deps.forkNativeSession(sourceSessionId, {
                  ...(sourceCwd ? { dir: sourceCwd } : {}),
                  ...(upToMessageId ? { upToMessageId } : {}),
                }),
              catch: forkCopyError,
            }));
      // The SDK fork remaps every message uuid, so resumeSessionAt and tracked tasks must not carry over.
      // A live context restarts `turns` at [] on resume, so keep the larger count.
      const resumeCursor = {
        threadId: input.threadId,
        resume: forked.sessionId,
        turnCount: Math.max(liveSource?.turns.length ?? 0, sourceState?.turnCount ?? 0),
        processedTokenTotal: 0,
        tokenAccountingVersion: 1,
      };
      return { threadId: input.threadId, resumeCursor };
    });

  const respondToRequest: ClaudeAdapterShape["respondToRequest"] = (
    threadId,
    requestId,
    decision,
  ) =>
    Effect.gen(function* () {
      const context = yield* requireSession(deps.sessions, threadId);
      const pending = context.pendingApprovals.get(requestId);
      if (!pending) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "item/requestApproval/decision",
          detail: `Unknown pending approval request: ${requestId}`,
        });
      }

      const settledDecision = yield* settlePendingApproval(context, requestId, pending, decision);
      if (settledDecision !== decision) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "item/requestApproval/decision",
          detail: `Approval request ${requestId} was already resolved as ${settledDecision}.`,
        });
      }
    });

  const respondToUserInput: ClaudeAdapterShape["respondToUserInput"] = (
    threadId,
    requestId,
    answers,
  ) =>
    Effect.gen(function* () {
      const context = yield* requireSession(deps.sessions, threadId);
      const pending = context.pendingUserInputs.get(requestId);
      if (!pending) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "item/tool/respondToUserInput",
          detail: `Unknown pending user-input request: ${requestId}`,
        });
      }

      const submittedResult: PendingUserInputResult = {
        answers,
        cancelled: false,
      };
      const settledResult = yield* settlePendingUserInput(
        context,
        requestId,
        pending,
        submittedResult,
      );
      if (settledResult !== submittedResult) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "item/tool/respondToUserInput",
          detail: `User-input request ${requestId} was already resolved.`,
        });
      }
    });

  const listSessions: ClaudeAdapterShape["listSessions"] = () =>
    Effect.sync(() => Array.from(deps.sessions.values(), ({ session }) => ({ ...session })));

  const hasSession: ClaudeAdapterShape["hasSession"] = (threadId) =>
    Effect.sync(() => {
      const context = deps.sessions.get(threadId);
      return context !== undefined && !context.stopped;
    });

  let commandsCache: {
    result: ProviderListCommandsResult;
    key: string;
    enableArtifacts: boolean;
  } | null = null;
  // Keyed by everything the process depends on so a lookup never joins a discovery for another instance, workspace or Artifact opt-in.
  const pendingCommandDiscoveries = new Map<string, Promise<ProviderListCommandsResult>>();
  let commandDiscoveryTail: Promise<unknown> = Promise.resolve();

  const activeDiscoveries = new Map<AbortController, Promise<void>>();
  const stopDiscoveries = () =>
    Effect.promise(async () => {
      const pending = [...activeDiscoveries];
      for (const [controller] of pending) controller.abort();
      await Promise.all(pending.map(([, done]) => done));
    }).pipe(Effect.andThen(teardownFailedDiscoveryProcesses()));

  async function discoverViaTemporaryProcess<T>(
    cwd: string,
    env: NodeJS.ProcessEnv,
    binaryPath: string,
    discover: (queryRuntime: ClaudeQueryRuntime) => Promise<T>,
    previous?: Promise<unknown>,
  ): Promise<T> {
    const controller = new AbortController();
    const done = Promise.withResolvers<void>();
    activeDiscoveries.set(controller, done.promise);

    // SDK capability methods await an initialization promise that resolves only once the async generator is iterated (the subprocess handshake).
    const processOwner: ClaudeProcessOwner = {};
    let tempQuery: ClaudeQueryRuntime | undefined;

    try {
      if (previous) {
        await previous.catch(() => undefined);
        controller.signal.throwIfAborted();
      }
      await Effect.runPromise(teardownFailedDiscoveryProcesses());
      controller.signal.throwIfAborted();
      tempQuery = await deps.createQuery({
        prompt: neverResolvingUserMessageStream(),
        options: {
          cwd,
          abortController: controller,
          pathToClaudeCodeExecutable: claudeExecutable(binaryPath),
          settingSources: [...CLAUDE_SETTING_SOURCES],
          permissionMode: "plan" as PermissionMode,
          persistSession: false,
          env,
          spawnClaudeCodeProcess: bindClaudeProcessOwner(processOwner, false, controller.signal),
        },
      });
      controller.signal.throwIfAborted();
      const queryRuntime = tempQuery;

      void (async () => {
        for await (const message of queryRuntime) {
          void message;
        }
      })().catch(() => undefined);

      const cancelled = new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
          once: true,
        });
      });
      return await Promise.race([discover(queryRuntime), cancelled]);
    } finally {
      try {
        tempQuery?.close();
      } finally {
        try {
          await Effect.runPromise(teardownDiscoveryProcess(processOwner));
        } finally {
          activeDiscoveries.delete(controller);
          done.resolve();
        }
      }
    }
  }

  const discoverCommandsViaTemporaryProcess = (
    cwd: string,
    env: NodeJS.ProcessEnv,
    binaryPath: string,
    artifactsEnabled: boolean,
  ): Promise<ProviderListCommandsResult> =>
    discoverViaTemporaryProcess(
      cwd,
      env,
      binaryPath,
      async (queryRuntime) => {
        const commands = await queryRuntime.supportedCommands();
        return mapSupportedCommands(
          commands,
          resolveClaudeArtifactsState({ artifactsEnabled, commands }),
        );
      },
      commandDiscoveryTail,
    );

  const discoverModelsViaTemporaryProcess = async (
    cwd: string,
    env: NodeJS.ProcessEnv,
    binaryPath: string,
    discoveryKey: string,
  ): Promise<ProviderListModelsResult> => {
    const models = await discoverViaTemporaryProcess(cwd, env, binaryPath, (queryRuntime) =>
      queryRuntime.supportedModels(),
    );
    deps.discoveredModelsByKey.set(discoveryKey, models);
    return { models: models.map(mapClaudeModelInfo), source: "sdk", cached: false };
  };

  const listCommands: NonNullable<ClaudeAdapterShape["listCommands"]> = (
    input: ProviderListCommandsInput,
  ) =>
    Effect.gen(function* () {
      const enableArtifacts = input.enableArtifacts === true;
      const discoveryKey = claudeDiscoveryKey(input);
      // A thread's own session answers only for the same account; others are borrowed with the same Artifact opt-in or `/design` misreports.
      const ownContext = input.threadId
        ? deps.sessions.get(ThreadId.makeUnsafe(input.threadId))
        : undefined;
      const accountDiscoveryKey = claudeDiscoveryKey({ ...input, includeCwd: false });
      const context =
        ownContext && !ownContext.stopped && ownContext.accountDiscoveryKey === accountDiscoveryKey
          ? ownContext
          : input.threadId
            ? undefined
            : [...deps.sessions.values()].find(
                (s) =>
                  !s.stopped &&
                  s.commandDiscoveryKey === discoveryKey &&
                  s.artifactsEnabled === enableArtifacts,
              );

      if (context && !context.stopped) {
        const commands = yield* Effect.tryPromise({
          try: () => context.query.supportedCommands(),
          catch: (cause) => toRequestError(context.session.threadId, "listCommands", cause),
        });
        const result = mapSupportedCommands(
          commands,
          resolveClaudeArtifactsState({
            artifactsEnabled: context.artifactsEnabled,
            commands,
            initToolNames: context.initToolNames,
          }),
        );
        commandsCache = { result, key: discoveryKey, enableArtifacts: context.artifactsEnabled };
        return result;
      }

      if (
        commandsCache &&
        commandsCache.key === discoveryKey &&
        commandsCache.enableArtifacts === enableArtifacts &&
        !input.forceReload
      ) {
        return { ...commandsCache.result, cached: true } satisfies ProviderListCommandsResult;
      }

      const claudeSdkEnv = yield* resolveClaudeSdkEnv(
        input.homePath,
        input.environment,
        input.instanceId,
      );
      const binaryPath = claudeExecutable(input.binaryPath);
      const pendingKey = JSON.stringify([discoveryKey, enableArtifacts]);
      let discoveryPromise = pendingCommandDiscoveries.get(pendingKey);
      if (!discoveryPromise) {
        const started = discoverCommandsViaTemporaryProcess(
          input.cwd,
          withClaudeArtifactOptIn(claudeSdkEnv, enableArtifacts),
          binaryPath,
          enableArtifacts,
        );
        discoveryPromise = started;
        commandDiscoveryTail = started;
        pendingCommandDiscoveries.set(pendingKey, started);
        const forget = () => {
          if (pendingCommandDiscoveries.get(pendingKey) === started) {
            pendingCommandDiscoveries.delete(pendingKey);
          }
        };
        void started.then(forget, forget);
      }
      const pendingDiscovery = discoveryPromise;

      const result = yield* Effect.tryPromise({
        try: () => pendingDiscovery,
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: ThreadId.makeUnsafe("discovery"),
            detail: toMessage(cause, "Failed to discover Claude commands."),
            cause,
          }),
      });

      commandsCache = { result, key: discoveryKey, enableArtifacts };
      return result;
    });

  const listModels: NonNullable<ClaudeAdapterShape["listModels"]> = (input) =>
    Effect.gen(function* () {
      // The SDK's supportedModels() returns initialization metadata, so an existing session cannot discover models added by a CLI update.
      const claudeSdkEnv = yield* resolveClaudeSdkEnv(
        input.homePath,
        input.environment,
        input.instanceId,
      );
      return yield* Effect.tryPromise({
        try: () =>
          discoverModelsViaTemporaryProcess(
            input.cwd ?? deps.serverConfig.cwd,
            claudeSdkEnv,
            claudeExecutable(input.binaryPath),
            claudeDiscoveryKey({ ...input, includeCwd: false }),
          ),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: CLAUDE_DISCOVERY_THREAD_ID,
            detail: toMessage(cause, "Failed to discover Claude models."),
            cause,
          }),
      });
    });

  const listAgents: NonNullable<ClaudeAdapterShape["listAgents"]> = (input) =>
    Effect.sync(() => {
      const discoveryKey = claudeDiscoveryKey({ ...input, includeCwd: false });
      const cachedAgents = deps.cachedAgentsByKey.get(discoveryKey);
      if (cachedAgents) {
        return { ...cachedAgents, cached: true };
      }
      for (const [, context] of deps.sessions) {
        if (!context.stopped && context.query && context.accountDiscoveryKey === discoveryKey) {
          context.query
            .supportedAgents()
            .then((agents) => {
              deps.cachedAgentsByKey.set(discoveryKey, {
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
          break;
        }
      }
      return { agents: [], source: "pending", cached: false };
    });

  return {
    getClaudeCacheObservation,
    sendTurn,
    startClaudeCompaction,
    cancelClaudeCompactionDiscovery,
    steerTurn,
    interruptTurn,
    stopTask,
    backgroundTask,
    steerSubagent,
    readThread,
    rollbackThread,
    forkThread,
    respondToRequest,
    respondToUserInput,
    listSessions,
    hasSession,
    stopDiscoveries,
    getComposerCapabilities,
    listCommands,
    listSkills,
    listModels,
    listAgents,
  };
}

export type ClaudeAdapterTurnAndDiscoveryOps = ReturnType<
  typeof createClaudeAdapterTurnAndDiscoveryOps
>;
