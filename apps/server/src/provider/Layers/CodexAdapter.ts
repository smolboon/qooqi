import {
  type ProviderComposerCapabilities,
  type ProviderEvent,
  type ProviderListModelsResult,
  type ProviderListPluginsResult,
  type ProviderReadPluginResult,
  type ProviderSendTurnInput,
  type ProviderListSkillsResult,
  type ProviderRuntimeEvent,
  type ProviderInstanceId,
  type ServerVoiceTranscriptionResult,
  EventId,
  ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { Cause, Effect, Layer, Option, Queue, ServiceMap, Stream } from "effect";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import { CodexAdapter, type CodexAdapterShape } from "../Services/CodexAdapter.ts";
import { PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY } from "../Services/ProviderAdapter.ts";
import {
  CodexAppServerManager,
  CodexSteerRejectedError,
  CodexSessionAuthInvalidatedError,
  readResumeCursorThreadId,
  type CodexAppServerSendTurnInput,
  type CodexAppServerStartSessionInput,
  type CodexSessionInspection,
} from "../../codexAppServerManager.ts";
import {
  evaluateAcpTurnIdleTick,
  type TurnIdlePolicy,
  turnIdleBudgetMs,
  resolveAcpTurnIdleTimeoutMs,
} from "../acp/AcpTurnIdleWatchdog.ts";
import { AgentGatewayCredentials } from "../../agentGateway/Services/AgentGatewayCredentials.ts";
import {
  acquireAgentGatewaySessionLease,
  AGENT_GATEWAY_NO_CAPABILITIES,
  captureAgentGatewayCapabilityInput,
} from "../../agentGateway/sessionLease.ts";
import { filterProviderPromptImageAttachments } from "../promptAttachments.ts";
import { resolveProviderAttachmentPath } from "../providerAttachmentPaths.ts";
import { type CodexGeneratedImageHomeCandidate } from "../../codexGeneratedImages.ts";
import { CodexSessionStartError } from "../../codexErrorClassification.ts";
import { ServerConfig } from "../../config.ts";
import { qooqiSkillsDir } from "../skillsCatalog.ts";
import { makeBoundedCallbackIngress } from "../boundedCallbackIngress.ts";
import { assignDerivedProviderRuntimeEventIds } from "../providerRuntimeEventIdentity.ts";
import {
  compactProviderRuntimeEventForIngress,
  isTerminalProviderRuntimeEvent,
  PROVIDER_RUNTIME_CALLBACK_BUFFER_MAX_BYTES,
  PROVIDER_RUNTIME_CALLBACK_TERMINAL_RESERVE,
} from "../providerRuntimeEventIngress.ts";
import {
  makeUnmappedProviderEventGate,
  sanitizeUnmappedProviderEvent,
} from "../unmappedProviderEvents.ts";
import { invalidateHotSessionPrediction } from "../../composerPrediction/hotSessionPredictions.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";
import {
  CODEX_RUNTIME_WARNING_METHODS,
  DIAGNOSTIC_ONLY_CODEX_METHODS,
  type CodexUsageLimitContext,
  codexModelSelectionOverrides,
  compactCodexNativeEventForIngress,
  composeCodexInputWithFileAttachments,
  isCodexSafetyRefusalTurnFailure,
  mapToRuntimeEvents,
  toMessage,
  toRequestError,
} from "../codexEventNormalization.ts";

export { isCodexSafetyRefusalTurnFailure } from "../codexEventNormalization.ts";

const PROVIDER = "codex" as const;

// Silent codex app-server backstop: no activity this long aborts the turn; approvals pause it. Env QOOQI_CODEX_TURN_IDLE_TIMEOUT_MS.
const CODEX_TURN_IDLE_TIMEOUT_MS = resolveAcpTurnIdleTimeoutMs({
  envVar: "QOOQI_CODEX_TURN_IDLE_TIMEOUT_MS",
  defaultMs: 900_000,
});
const CODEX_TURN_WATCHDOG_INTERVAL_MS = 15_000;

interface CodexTurnWatchdogEntry {
  readonly idleTimeoutMs: number;
  readonly turnId: TurnId;
  lastActivityAt: number;
}

const stampEvent = (event: ProviderEvent, instanceId: string | undefined): ProviderEvent =>
  event.providerInstanceId === undefined && instanceId
    ? { ...event, providerInstanceId: instanceId }
    : event;

type CodexRuntimeIngressItem = {
  readonly nativeEvent: ProviderEvent;
  readonly inspect: () => Promise<CodexSessionInspection | undefined>;
  readonly isAuthRejected: () => boolean;
  readonly validationKey: object | undefined;
  readonly rejectInspection: () => void;
  readonly trustedClose: boolean;
  readonly runtimeEvents: ReadonlyArray<ProviderRuntimeEvent>;
  readonly bytes: number;
};

export interface CodexAdapterLiveOptions extends TurnIdlePolicy {
  readonly manager?: CodexAppServerManager;
  readonly makeManager?: (services?: ServiceMap.ServiceMap<never>) => CodexAppServerManager;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
}

const makeCodexAdapter = (options?: CodexAdapterLiveOptions) =>
  Effect.gen(function* () {
    const serverConfig = yield* Effect.service(ServerConfig);
    const agentGatewayCredentials = Option.getOrUndefined(
      yield* Effect.serviceOption(AgentGatewayCredentials),
    );
    const nativeEventLogger =
      options?.nativeEventLogger ??
      (options?.nativeEventLogPath !== undefined
        ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
            stream: "native",
          })
        : undefined);

    const manager = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        if (options?.manager) {
          return options.manager;
        }
        const services = yield* Effect.services<never>();
        return (
          options?.makeManager?.(services) ??
          new CodexAppServerManager(services, {
            qooqiSkillsDir: qooqiSkillsDir(serverConfig.baseDir),
            ...(agentGatewayCredentials
              ? {
                  agentGatewayMcp: {
                    endpointUrl: () => agentGatewayCredentials.mcpEndpointUrl,
                    // Codex leases inside the app-server manager, which owns session restarts; review runtimes request no capabilities.
                    acquireSessionLease: (threadId, capabilityInput) =>
                      acquireAgentGatewaySessionLease(
                        agentGatewayCredentials,
                        threadId,
                        PROVIDER,
                        capabilityInput ?? AGENT_GATEWAY_NO_CAPABILITIES,
                      )!,
                  },
                }
              : {}),
          })
        );
      }),
      (manager) => Effect.promise(() => manager.stopAll()),
    );

    const runtimeEventQueue = yield* Queue.bounded<ProviderRuntimeEvent>(
      PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY,
    );
    const shouldSurfaceUnmappedEvent = makeUnmappedProviderEventGate();

    // One shared ticker drives the idle backstop because codex activity arrives on a single manager event stream, not per-session fibers.
    const turnWatchdogs = new Map<ThreadId, CodexTurnWatchdogEntry>();
    const pendingSafetyExcisions = new Map<ThreadId, Promise<void>>();
    const excisedSafetyTurnIds = new Map<ThreadId, TurnId>();
    let watchdogTicker: ReturnType<typeof setInterval> | undefined;
    let watchdogTickerDisposed = false;

    const scheduleSafetyRefusalExcision = (
      threadId: ThreadId,
      turnId: TurnId | undefined,
    ): void => {
      if (turnId !== undefined && excisedSafetyTurnIds.get(threadId) === turnId) {
        return;
      }
      if (!manager.hasSession(threadId)) {
        return;
      }
      if (turnId !== undefined) {
        excisedSafetyTurnIds.set(threadId, turnId);
      }
      const prior = pendingSafetyExcisions.get(threadId) ?? Promise.resolve();
      const task = prior
        .then(async () => {
          if (!manager.hasSession(threadId)) return;
          await manager.rollbackThread(threadId, 1);
        })
        .catch((cause: unknown) => {
          void Effect.runPromise(
            Effect.logWarning("Codex safety-refused turn excision failed", {
              threadId,
              ...(turnId !== undefined ? { turnId } : {}),
              detail: toMessage(cause, "thread/revert failed"),
            }),
          );
        })
        .finally(() => {
          if (pendingSafetyExcisions.get(threadId) === task) {
            pendingSafetyExcisions.delete(threadId);
          }
        });
      pendingSafetyExcisions.set(threadId, task);
    };

    const awaitPendingSafetyExcision = (threadId: ThreadId): Effect.Effect<void> => {
      const pending = pendingSafetyExcisions.get(threadId);
      return pending ? Effect.promise(() => pending) : Effect.void;
    };

    const stopWatchdogTicker = (): void => {
      if (watchdogTicker === undefined) return;
      clearInterval(watchdogTicker);
      watchdogTicker = undefined;
    };

    const ensureWatchdogTicker = (): void => {
      if (watchdogTickerDisposed || watchdogTicker !== undefined || turnWatchdogs.size === 0) {
        return;
      }
      watchdogTicker = setInterval(() => {
        evaluateTurnWatchdogs();
      }, CODEX_TURN_WATCHDOG_INTERVAL_MS);
      watchdogTicker.unref();
    };

    const armTurnWatchdog = (threadId: ThreadId, turnId: TurnId): void => {
      const previous = turnWatchdogs.get(threadId);
      const idleTimeoutMs =
        previous?.turnId === turnId
          ? previous.idleTimeoutMs
          : turnIdleBudgetMs(options, CODEX_TURN_IDLE_TIMEOUT_MS);
      turnWatchdogs.set(threadId, { turnId, idleTimeoutMs, lastActivityAt: Date.now() });
      ensureWatchdogTicker();
    };

    const trackTurnWatchdogActivity = (
      threadId: ThreadId,
      runtimeEvents: ReadonlyArray<ProviderRuntimeEvent>,
    ): void => {
      const entry = turnWatchdogs.get(threadId);
      if (entry) {
        entry.lastActivityAt = Date.now();
      }
      for (const runtimeEvent of runtimeEvents) {
        if (
          runtimeEvent.type === "turn.started" &&
          runtimeEvent.turnId &&
          runtimeEvent.providerRefs?.providerParentThreadId === undefined
        ) {
          armTurnWatchdog(threadId, runtimeEvent.turnId);
        }
      }
    };

    const abandonStalledTurn = (threadId: ThreadId, turnId: TurnId, idleMs: number): void => {
      const idleSeconds = Math.round(idleMs / 1000);
      void manager
        .abandonTurn(
          threadId,
          turnId,
          `Codex stopped responding (no activity for ${idleSeconds}s); the turn was aborted.`,
        )
        .catch((cause: unknown) => {
          void Effect.runPromise(
            Effect.logError("Codex idle turn abandon failed", {
              threadId,
              turnId,
              idleMs,
              cause,
            }),
          );
        });
    };

    const evaluateTurnWatchdogs = (): void => {
      const now = Date.now();
      for (const [threadId, entry] of turnWatchdogs) {
        const idleMs = now - entry.lastActivityAt;
        const decision = evaluateAcpTurnIdleTick({
          isTurnActive: manager.isTurnActive(threadId, entry.turnId),
          isAwaitingHuman: manager.isAwaitingHumanResponse(threadId),
          idleMs,
          idleTimeoutMs: entry.idleTimeoutMs,
        });
        if (decision === "continue") {
          continue;
        }
        if (decision === "touch") {
          entry.lastActivityAt = now;
          continue;
        }
        turnWatchdogs.delete(threadId);
        if (decision === "timeout") {
          abandonStalledTurn(threadId, entry.turnId, idleMs);
        }
      }
      if (turnWatchdogs.size === 0) {
        stopWatchdogTicker();
      }
    };

    const prepareCodexManagerTurnInput = (
      input: ProviderSendTurnInput,
      method: "turn/start" | "turn/steer",
    ): Effect.Effect<CodexAppServerSendTurnInput, ProviderAdapterRequestError> =>
      Effect.gen(function* () {
        const nativeCodexAttachments = yield* Effect.forEach(
          filterProviderPromptImageAttachments(input.attachments),
          (attachment) => {
            const attachmentPath = resolveProviderAttachmentPath({
              attachmentsDir: serverConfig.attachmentsDir,
              attachment,
            });
            if (!attachmentPath) {
              const cause = new Error(`Invalid attachment id '${attachment.id}'.`);
              return Effect.fail(
                new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method,
                  detail: cause.message,
                  cause,
                }),
              );
            }
            return Effect.succeed({ type: "localImage" as const, path: attachmentPath });
          },
          { concurrency: 1 },
        );
        const composedInput = composeCodexInputWithFileAttachments({
          input: input.input,
          attachments: input.attachments,
          attachmentsDir: serverConfig.attachmentsDir,
        });

        return {
          threadId: input.threadId,
          ...(composedInput !== undefined ? { input: composedInput } : {}),
          ...(input.skills !== undefined ? { skills: input.skills } : {}),
          ...(input.mentions !== undefined ? { mentions: input.mentions } : {}),
          ...codexModelSelectionOverrides(input.modelSelection),
          ...(input.interactionMode !== undefined
            ? { interactionMode: input.interactionMode }
            : {}),
          ...(nativeCodexAttachments.length > 0 ? { attachments: nativeCodexAttachments } : {}),
        } satisfies CodexAppServerSendTurnInput;
      });

    const startSession: CodexAdapterShape["startSession"] = (input) => {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return Effect.fail(
          new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          }),
        );
      }

      const managerInput: CodexAppServerStartSessionInput = {
        ...(input.backgroundCompactionEnabled ? { backgroundCompactionEnabled: true } : {}),
        threadId: input.threadId,
        provider: "codex",
        ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
        ...(input.lifecycleGeneration !== undefined
          ? { lifecycleGeneration: input.lifecycleGeneration }
          : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
        ...(input.codexImportHome ? { codexImportHome: input.codexImportHome } : {}),
        ...(input.expectedCodexContinuationGeneration
          ? { expectedCodexContinuationGeneration: input.expectedCodexContinuationGeneration }
          : {}),
        ...(input.forkSourceResumeCursor !== undefined
          ? { forkSourceResumeCursor: input.forkSourceResumeCursor }
          : {}),
        ...(input.providerOptions !== undefined ? { providerOptions: input.providerOptions } : {}),
        ...(input.additionalDirectories !== undefined
          ? { additionalDirectories: input.additionalDirectories }
          : {}),
        agentGatewayCapabilityInput: captureAgentGatewayCapabilityInput(input),
        ...(input.autoApproveQooqiTools !== undefined
          ? { autoApproveQooqiTools: input.autoApproveQooqiTools }
          : {}),
        runtimeMode: input.runtimeMode,
        ...codexModelSelectionOverrides(input.modelSelection),
      };

      return Effect.tryPromise({
        try: () => manager.startSession(managerInput),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: input.threadId,
            detail: toMessage(cause, "Failed to start Codex adapter session."),
            ...(cause instanceof CodexSessionStartError
              ? { reason: "startup-failed" as const }
              : {}),
            cause,
          }),
      });
    };

    // Note on Composer Predictions warm fast path: Qooqi's Codex app-server
    // protocol (`codexAppServerManager.ts`) does not currently expose a
    // `thread/sample` or equivalent warm sampling RPC method, so Codex composer
    // predictions continue using the cold text-generation path via
    // `ComposerPredictionService` (which already provides the
    // `HotSessionPredictionSampler` hook for future RPC support).
    const sendTurn: CodexAdapterShape["sendTurn"] = (input) =>
      Effect.gen(function* () {
        invalidateHotSessionPrediction(input.threadId);
        yield* awaitPendingSafetyExcision(input.threadId);
        const managerInput = yield* prepareCodexManagerTurnInput(input, "turn/start");

        return yield* Effect.tryPromise({
          try: () => manager.sendTurn(managerInput),
          catch: (cause) => toRequestError(input.threadId, "turn/start", cause),
        }).pipe(
          Effect.tap((result) => Effect.sync(() => armTurnWatchdog(input.threadId, result.turnId))),
          Effect.map((result) => ({
            ...result,
            threadId: input.threadId,
          })),
        );
      });

    const steerTurn: CodexAdapterShape["steerTurn"] = (input, options) =>
      Effect.gen(function* () {
        yield* awaitPendingSafetyExcision(input.threadId);
        const managerInput = yield* prepareCodexManagerTurnInput(input, "turn/steer");

        return yield* Effect.tryPromise({
          try: () => manager.steerTurn(managerInput, options?.expectedTurnId),
          catch: (cause) =>
            cause instanceof CodexSteerRejectedError && options?.expectedTurnId !== undefined
              ? new ProviderAdapterValidationError({
                  provider: PROVIDER,
                  operation: "turn/steer.stale",
                  issue: cause.message,
                })
              : toRequestError(input.threadId, "turn/steer", cause),
        }).pipe(
          Effect.tap((result) => Effect.sync(() => armTurnWatchdog(input.threadId, result.turnId))),
          // The `turn/steer` response emits no runtime event and the model reads injected input only at its next turn boundary.
          Effect.tap((result) => {
            const message = input.input?.trim();
            if (!message) {
              return Effect.void;
            }
            return Queue.offer(runtimeEventQueue, {
              type: "turn.steered",
              eventId: EventId.makeUnsafe(crypto.randomUUID()),
              provider: PROVIDER,
              threadId: input.threadId,
              turnId: result.turnId,
              createdAt: new Date().toISOString(),
              payload: { message, target: "turn" },
            });
          }),
          Effect.map((result) => ({
            ...result,
            threadId: input.threadId,
          })),
        );
      });

    const startReview: CodexAdapterShape["startReview"] = (input) =>
      Effect.tryPromise({
        try: () => manager.startReview(input),
        catch: (cause) => toRequestError(input.threadId, "review/start", cause),
      }).pipe(
        Effect.tap((result) => Effect.sync(() => armTurnWatchdog(input.threadId, result.turnId))),
        Effect.map((result) => ({
          ...result,
          threadId: input.threadId,
        })),
      );

    const interruptTurn: CodexAdapterShape["interruptTurn"] = (
      threadId,
      turnId,
      providerThreadId,
    ) =>
      Effect.tryPromise({
        try: () => manager.interruptTurn(threadId, turnId, providerThreadId),
        catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
      });

    const readThread: CodexAdapterShape["readThread"] = (threadId) =>
      Effect.tryPromise({
        try: () => manager.readThread(threadId),
        catch: (cause) => toRequestError(threadId, "thread/read", cause),
      }).pipe(
        Effect.map((snapshot) => ({
          threadId,
          turns: snapshot.turns,
          cwd: snapshot.cwd ?? null,
        })),
      );

    const readExternalThread: NonNullable<CodexAdapterShape["readExternalThread"]> = (input) =>
      Effect.tryPromise({
        try: () =>
          manager.readExternalThread({
            externalThreadId: input.externalThreadId,
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(input.providerOptions?.codex ? { codexOptions: input.providerOptions.codex } : {}),
          }),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "thread/read",
            detail: toMessage(cause, "Failed to read external Codex thread."),
            cause,
          }),
      }).pipe(
        Effect.map((snapshot) => ({
          threadId: ThreadId.makeUnsafe(snapshot.threadId),
          turns: snapshot.turns,
          cwd: snapshot.cwd ?? null,
        })),
      );

    const readExternalThreadPage: NonNullable<CodexAdapterShape["readExternalThreadPage"]> = (
      input,
    ) =>
      Effect.tryPromise({
        try: () =>
          manager.readExternalThreadPage({
            externalThreadId: input.externalThreadId,
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.cwd ? { cwd: input.cwd } : {}),
            codexOptions: {
              ...input.providerOptions?.codex,
              ...(input.codexImportHome ? { codexImportHome: input.codexImportHome } : {}),
              ...(input.expectedCodexContinuationGeneration
                ? { expectedCodexContinuationGeneration: input.expectedCodexContinuationGeneration }
                : {}),
            },
          }),
        catch: (cause) =>
          toRequestError(ThreadId.makeUnsafe(input.externalThreadId), "thread/turns/list", cause),
      }).pipe(Effect.map((page) => ({ ...page, threadId: ThreadId.makeUnsafe(page.threadId) })));

    const rollbackThread: CodexAdapterShape["rollbackThread"] = (threadId, numTurns) => {
      if (!Number.isInteger(numTurns) || numTurns < 1) {
        return Effect.fail(
          new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "rollbackThread",
            issue: "numTurns must be an integer >= 1.",
          }),
        );
      }

      return Effect.tryPromise({
        try: () => manager.rollbackThread(threadId, numTurns),
        catch: (cause) => toRequestError(threadId, "thread/revert", cause),
      }).pipe(
        Effect.map((snapshot) => ({
          threadId,
          turns: snapshot.turns,
        })),
      );
    };

    const compactThread: NonNullable<CodexAdapterShape["compactThread"]> = (threadId) =>
      Effect.tryPromise({
        try: () => manager.compactThread(threadId),
        catch: (cause) => toRequestError(threadId, "thread/compact/start", cause),
      });

    const forkThread: CodexAdapterShape["forkThread"] = (input) =>
      Effect.tryPromise({
        try: (signal) => manager.forkThread(input, signal),
        catch: (cause) => toRequestError(input.sourceThreadId, "thread/fork", cause),
      });

    const respondToRequest: CodexAdapterShape["respondToRequest"] = (
      threadId,
      requestId,
      decision,
    ) =>
      Effect.tryPromise({
        try: () => manager.respondToRequest(threadId, requestId, decision),
        catch: (cause) => toRequestError(threadId, "item/requestApproval/decision", cause),
      });

    const respondToUserInput: CodexAdapterShape["respondToUserInput"] = (
      threadId,
      requestId,
      answers,
    ) =>
      Effect.tryPromise({
        try: () => manager.respondToUserInput(threadId, requestId, answers),
        catch: (cause) => toRequestError(threadId, "item/tool/requestUserInput", cause),
      });

    const stopSession: CodexAdapterShape["stopSession"] = (threadId) =>
      Effect.sync(() => {
        invalidateHotSessionPrediction(threadId);
        pendingSafetyExcisions.delete(threadId);
        excisedSafetyTurnIds.delete(threadId);
      }).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () => manager.stopSession(threadId),
            catch: (cause) =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId,
                detail: toMessage(cause, "Failed to stop Codex adapter session."),
                cause,
              }),
          }),
        ),
      );

    const listSessions: CodexAdapterShape["listSessions"] = () =>
      Effect.sync(() => manager.listSessions());

    const listGeneratedImageHomePaths: NonNullable<
      CodexAdapterShape["listGeneratedImageHomePaths"]
    > = (input) =>
      Effect.sync(() => {
        const homePaths = new Map<string, CodexGeneratedImageHomeCandidate>();
        for (const { session, codexOptions } of manager.inspectSessions()) {
          const instanceId = session.providerInstanceId ?? (PROVIDER as ProviderInstanceId);
          if (
            input?.enabledProviderInstanceIds &&
            !input.enabledProviderInstanceIds.has(instanceId)
          ) {
            continue;
          }
          if (!codexOptions) {
            continue;
          }
          const candidateKey =
            typeof codexOptions === "string"
              ? `path:${codexOptions}`
              : JSON.stringify(codexOptions);
          homePaths.set(candidateKey, codexOptions);
        }
        return [...homePaths.values()];
      });

    const hasSession: CodexAdapterShape["hasSession"] = (threadId) =>
      Effect.sync(() => manager.hasSession(threadId));

    const stopAll: CodexAdapterShape["stopAll"] = () =>
      Effect.sync(() => {
        pendingSafetyExcisions.clear();
        excisedSafetyTurnIds.clear();
      }).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () => manager.stopAll(),
            catch: (cause) =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId: ThreadId.makeUnsafe("codex:all"),
                detail: toMessage(cause, "Failed to stop all Codex app-server processes."),
                cause,
              }),
          }),
        ),
      );

    const getComposerCapabilities: NonNullable<CodexAdapterShape["getComposerCapabilities"]> = () =>
      Effect.succeed(manager.getComposerCapabilities() satisfies ProviderComposerCapabilities);

    const listSkills: NonNullable<CodexAdapterShape["listSkills"]> = (input) =>
      Effect.tryPromise({
        try: () =>
          manager.listSkills({
            cwd: input.cwd,
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            codexOptions: {
              ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
              ...(input.homePath ? { homePath: input.homePath } : {}),
              ...(input.shadowHomePath ? { shadowHomePath: input.shadowHomePath } : {}),
              ...(input.accountId ? { accountId: input.accountId } : {}),
              ...(input.environment ? { environment: input.environment } : {}),
            },
            ...(input.forceReload !== undefined ? { forceReload: input.forceReload } : {}),
          }),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "skills/list",
            detail: toMessage(cause, "skills/list failed"),
            cause,
          }),
      }).pipe(Effect.map((result) => result satisfies ProviderListSkillsResult));

    const listPlugins: NonNullable<CodexAdapterShape["listPlugins"]> = (input) =>
      Effect.tryPromise({
        try: () =>
          manager.listPlugins({
            ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            codexOptions: {
              ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
              ...(input.homePath ? { homePath: input.homePath } : {}),
              ...(input.shadowHomePath ? { shadowHomePath: input.shadowHomePath } : {}),
              ...(input.accountId ? { accountId: input.accountId } : {}),
              ...(input.environment ? { environment: input.environment } : {}),
            },
            ...(input.forceRemoteSync !== undefined
              ? { forceRemoteSync: input.forceRemoteSync }
              : {}),
            ...(input.forceReload !== undefined ? { forceReload: input.forceReload } : {}),
          }),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "plugin/list",
            detail: toMessage(cause, "plugin/list failed"),
            cause,
          }),
      }).pipe(Effect.map((result) => result satisfies ProviderListPluginsResult));

    const readPlugin: NonNullable<CodexAdapterShape["readPlugin"]> = (input) =>
      Effect.tryPromise({
        try: () =>
          manager.readPlugin({
            marketplacePath: input.marketplacePath,
            pluginName: input.pluginName,
            ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            codexOptions: {
              ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
              ...(input.homePath ? { homePath: input.homePath } : {}),
              ...(input.shadowHomePath ? { shadowHomePath: input.shadowHomePath } : {}),
              ...(input.accountId ? { accountId: input.accountId } : {}),
              ...(input.environment ? { environment: input.environment } : {}),
            },
          }),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "plugin/read",
            detail: toMessage(cause, "plugin/read failed"),
            cause,
          }),
      }).pipe(Effect.map((result) => result satisfies ProviderReadPluginResult));

    const listModels: NonNullable<CodexAdapterShape["listModels"]> = (input) =>
      Effect.tryPromise({
        try: () =>
          manager.listModels({
            ...(input.cwd ? { cwd: input.cwd } : {}),
            codexOptions: {
              ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
              ...(input.homePath ? { homePath: input.homePath } : {}),
              ...(input.shadowHomePath ? { shadowHomePath: input.shadowHomePath } : {}),
              ...(input.accountId ? { accountId: input.accountId } : {}),
              ...(input.environment ? { environment: input.environment } : {}),
            },
          }),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "model/list",
            detail: toMessage(cause, "model/list failed"),
            cause,
          }),
      }).pipe(Effect.map((result) => result satisfies ProviderListModelsResult));

    const transcribeVoice: NonNullable<CodexAdapterShape["transcribeVoice"]> = (input) =>
      Effect.tryPromise({
        try: () =>
          manager.transcribeVoice({
            ...input,
            ...(input.providerOptions?.codex ? { codexOptions: input.providerOptions.codex } : {}),
          }),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "voice/transcribe",
            detail: toMessage(cause, "voice/transcribe failed"),
            cause,
          }),
      }).pipe(Effect.map((result) => result satisfies ServerVoiceTranscriptionResult));

    const prewarmVoice: NonNullable<CodexAdapterShape["prewarmVoice"]> = (input) =>
      Effect.tryPromise({
        try: () =>
          manager.prewarmVoice({
            cwd: input.cwd,
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            ...(input.providerOptions?.codex ? { codexOptions: input.providerOptions.codex } : {}),
          }),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "voice/prewarm",
            detail: toMessage(cause, "voice/prewarm failed"),
            cause,
          }),
      });

    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const writeNativeEvent = (event: ProviderEvent) =>
          Effect.gen(function* () {
            if (!nativeEventLogger) {
              return;
            }
            yield* nativeEventLogger.write(event, event.threadId);
          });
        const filterRuntimeEvents = (
          event: ProviderEvent,
          events: ReadonlyArray<ProviderRuntimeEvent>,
        ) =>
          events.filter(
            (runtimeEvent) =>
              runtimeEvent.type !== "event.unmapped" ||
              (!DIAGNOSTIC_ONLY_CODEX_METHODS.has(event.method) &&
                shouldSurfaceUnmappedEvent(event)),
          );

        const ingress = yield* makeBoundedCallbackIngress<
          CodexRuntimeIngressItem,
          never,
          never,
          CodexSessionInspection | null | undefined
        >(
          (item, inspection) =>
            Effect.gen(function* () {
              if (!item.trustedClose && (inspection === null || item.isAuthRejected())) return;
              yield* writeNativeEvent(item.nativeEvent).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Codex native event logging failed", {
                    threadId: item.nativeEvent.threadId,
                    method: item.nativeEvent.method,
                    cause: Cause.pretty(cause),
                  }),
                ),
              );
              const runtimeEvents = item.runtimeEvents;
              if (runtimeEvents.length === 0) {
                yield* Effect.logDebug("ignoring unhandled Codex provider event", {
                  method: item.nativeEvent.method,
                  threadId: item.nativeEvent.threadId,
                  turnId: item.nativeEvent.turnId,
                  itemId: item.nativeEvent.itemId,
                });
                return;
              }
              if (item.trustedClose || !item.isAuthRejected())
                yield* Queue.offerAll(runtimeEventQueue, runtimeEvents);
            }),
          {
            prepareConcurrency: 8,
            prepareKey: (item) => (item.trustedClose ? undefined : item.validationKey),
            prepare: ({
              inspect,
              trustedClose,
              isAuthRejected,
              rejectInspection,
              nativeEvent: { threadId },
            }) => {
              if (trustedClose) return Promise.resolve(undefined);
              if (isAuthRejected()) return Promise.resolve(null);
              return Promise.resolve()
                .then(inspect)
                .catch((error: unknown) => {
                  if (error instanceof CodexSessionAuthInvalidatedError) return null;
                  rejectInspection();
                  void Effect.runPromise(
                    Effect.logError("Codex callback auth inspection failed; origin rejected", {
                      threadId,
                    }),
                  );
                  return null;
                });
            },
            capacity: PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY,
            maxBufferedBytes: PROVIDER_RUNTIME_CALLBACK_BUFFER_MAX_BYTES,
            terminalReserve: PROVIDER_RUNTIME_CALLBACK_TERMINAL_RESERVE,
            isTerminal: (item) => item.runtimeEvents.some(isTerminalProviderRuntimeEvent),
            sizeOf: (item) => item.bytes,
          },
        );
        const usageLimitContexts = new WeakMap<object, CodexUsageLimitContext>();
        let nextDroppedWarning = 1;
        const listener = (event: ProviderEvent) => {
          const origin = manager.getSessionEventOrigin(event.threadId, event.lifecycleGeneration);
          const stampedEvent = stampEvent(event, origin.providerInstanceId);
          const usageLimitOwner =
            stampedEvent.providerParentThreadId === undefined ? origin.validationKey : undefined;
          let usageLimitContext = usageLimitOwner
            ? usageLimitContexts.get(usageLimitOwner)
            : undefined;
          if (usageLimitOwner && !usageLimitContext) {
            usageLimitContext = {};
            usageLimitContexts.set(usageLimitOwner, usageLimitContext);
          }
          const mappedRuntimeEvents = assignDerivedProviderRuntimeEventIds(
            mapToRuntimeEvents(
              stampedEvent,
              stampedEvent.threadId,
              origin.codexOptions,
              usageLimitContext,
            ),
          );
          const hasUnmappedEvent = mappedRuntimeEvents.some(
            (runtimeEvent) => runtimeEvent.type === "event.unmapped",
          );
          const sizedRuntimeEvents = filterRuntimeEvents(stampedEvent, mappedRuntimeEvents).map(
            compactProviderRuntimeEventForIngress,
          );
          const runtimeEvents = sizedRuntimeEvents.map((item) => item.event);
          trackTurnWatchdogActivity(stampedEvent.threadId, runtimeEvents);
          if (stampedEvent.providerParentThreadId === undefined) {
            for (const runtimeEvent of runtimeEvents) {
              if (
                runtimeEvent.type === "turn.completed" &&
                isCodexSafetyRefusalTurnFailure({
                  state: runtimeEvent.payload.state,
                  errorCode: runtimeEvent.payload.errorCode,
                  errorMessage: runtimeEvent.payload.errorMessage,
                  stopReason: runtimeEvent.payload.stopReason ?? undefined,
                })
              ) {
                scheduleSafetyRefusalExcision(stampedEvent.threadId, runtimeEvent.turnId);
              }
            }
          }
          const nativeEvent = compactCodexNativeEventForIngress(
            hasUnmappedEvent ||
              mappedRuntimeEvents.some((runtimeEvent) => runtimeEvent.type === "runtime.warning") ||
              stampedEvent.method === "mcpServer/startupStatus/updated" ||
              CODEX_RUNTIME_WARNING_METHODS.has(stampedEvent.method)
              ? sanitizeUnmappedProviderEvent(stampedEvent)
              : stampedEvent,
          );
          const result = ingress.offer({
            nativeEvent: nativeEvent.event,
            inspect: origin.inspect,
            isAuthRejected: origin.isAuthRejected,
            validationKey: origin.validationKey,
            rejectInspection: origin.rejectInspection,
            // This notice is authored by the manager, not provider stdout; stale auth must suppress provider output but still close its session durably.
            trustedClose: event.kind === "session" && event.method === "session/closed",
            runtimeEvents,
            bytes:
              nativeEvent.bytes + sizedRuntimeEvents.reduce((total, item) => total + item.bytes, 0),
          });
          if (result === "dropped" || result === "evicted-for-terminal") {
            const status = ingress.status();
            if (status.dropped >= nextDroppedWarning) {
              while (nextDroppedWarning <= status.dropped) nextDroppedWarning *= 2;
              void Effect.runPromise(
                Effect.logWarning("Codex callback ingress dropped provider events", {
                  threadId: stampedEvent.threadId,
                  method: stampedEvent.method,
                  status,
                }),
              );
            }
          }
          if (result === "terminal-overflow") {
            void Effect.runPromise(
              Effect.logError("Codex callback ingress exhausted terminal reserve", {
                threadId: stampedEvent.threadId,
                method: stampedEvent.method,
                status: ingress.status(),
              }),
            );
          }
        };
        manager.on("event", listener);
        ensureWatchdogTicker();
        return { ingress, listener };
      }),
      ({ ingress, listener }) =>
        Effect.gen(function* () {
          yield* Effect.sync(() => {
            watchdogTickerDisposed = true;
            stopWatchdogTicker();
            turnWatchdogs.clear();
            pendingSafetyExcisions.clear();
            excisedSafetyTurnIds.clear();
            manager.off("event", listener);
          });
          yield* ingress.abort;
          yield* Queue.shutdown(runtimeEventQueue);
        }),
    );

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "in-session",
        supportsSkillMentions: true,
        supportsSkillDiscovery: true,
        supportsNativeSlashCommandDiscovery: false,
        supportsPluginMentions: true,
        supportsPluginDiscovery: true,
        supportsRuntimeModelList: true,
        supportsTurnSteering: true,
        supportsLiveTurnDiffPatch: true,
      },
      startSession,
      didResumeSession: (input, session) => {
        const requestedThreadId = readResumeCursorThreadId(input.resumeCursor);
        return (
          requestedThreadId !== undefined &&
          readResumeCursorThreadId(session.resumeCursor) === requestedThreadId
        );
      },
      sendTurn,
      steerTurn,
      startReview,
      interruptTurn,
      readThread,
      readExternalThread,
      readExternalThreadPage,
      rollbackThread,
      compactThread,
      forkThread,
      respondToRequest,
      respondToUserInput,
      stopSession,
      renewAgentGatewayCredential: (threadId) =>
        Effect.tryPromise({
          try: () => manager.renewAgentGatewayCredential(threadId),
          catch: (cause) => toRequestError(threadId, "thread/resume", cause),
        }),
      agentGatewayCredentialRetired: (threadId) =>
        Effect.sync(() => manager.isAgentGatewayCredentialRetired(threadId)),
      listSessions,
      listGeneratedImageHomePaths,
      hasSession,
      stopAll,
      getComposerCapabilities,
      listSkills,
      listPlugins,
      readPlugin,
      listModels,
      prewarmVoice,
      transcribeVoice,
      streamEvents: Stream.fromQueue(runtimeEventQueue),
      runtimeEventDelivery: "fresh-ids-once",
    } satisfies CodexAdapterShape;
  });

export const CodexAdapterLive = Layer.effect(CodexAdapter, makeCodexAdapter());

export function makeCodexAdapterLive(options?: CodexAdapterLiveOptions) {
  return Layer.effect(CodexAdapter, makeCodexAdapter(options));
}
