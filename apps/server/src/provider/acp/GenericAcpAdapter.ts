// FILE: GenericAcpAdapter.ts
// Purpose: Reusable declarative Effect adapter factory for ACP-backed coding agents.
// Layer: Provider ACP flavor engine
// Exports: makeGenericAcpAdapter, makeGenericAcpAdapterLayer, buildGenericAcpSpawnInput,
//          prepareGenericAcpConfinedSpawn, makeGenericAcpRuntime, resolveGenericAcpAuthMethodId.

import type * as Acp from "@agentclientprotocol/sdk";
import {
  ApprovalRequestId,
  type ProviderApprovalDecision,
  type ProviderComposerCapabilities,
  type ProviderDriverKind,
  type ProviderInteractionMode,
  type ProviderKind,
  type ProviderListCommandsResult,
  type ProviderListModelsResult,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderUserInputAnswers,
  RuntimeRequestId,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import { isBetaFeatureEnabled as defaultIsBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { resolveExecutable } from "@qooqi/shared/executable";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  PubSub,
  Scope,
  Semaphore,
  ServiceMap,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/unstable/process";

import {
  type QooqiHarnessPolicyDeliveryState,
  takeQooqiHarnessPolicyTextPartForProviderSession,
} from "../../agentGateway/harnessPolicy.ts";
import { buildAcpQooqiMcpServers } from "../../agentGateway/mcpInjection.ts";
import { AgentGatewayCredentials } from "../../agentGateway/Services/AgentGatewayCredentials.ts";
import {
  type AgentGatewaySessionLease,
  acquireAgentGatewaySessionLease,
  cancelAgentGatewayTurn,
  startAgentGatewaySessionLeaseExitWatcher,
  withAgentGatewayTurnCancellation,
} from "../../agentGateway/sessionLease.ts";
import { SERVER_DESKTOP_FLAVOR } from "../../betaFeatureGate.ts";
import { ServerConfig } from "../../config.ts";
import { buildProviderChildEnvironment } from "../../providerChildEnvironment.ts";
import { appendFileAttachmentsPromptBlock } from "../attachmentProjection.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "../Layers/EventNdjsonLogger.ts";
import { loadProviderPromptImageBlocks } from "../promptAttachments.ts";
import { appendProviderReferencesPromptBlock } from "../promptReferenceProjection.ts";
import {
  PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY,
  type ProviderAdapterCapabilities,
  type ProviderAdapterShape,
} from "../Services/ProviderAdapter.ts";
import { settleConcurrentTeardowns } from "../settleConcurrentTeardowns.ts";
import { snapshotProviderTurns } from "../snapshotProviderTurns.ts";
import {
  ACP_MAX_TURN_TOOL_CALL_IDS,
  clearAcpActiveTurn,
  finalizeAcpActiveTurnCost,
  forkAcpAdapterTurnIdleWatchdog,
  formatAcpJsonPreview,
  isRenderableAcpAssistantDelta,
  makeAcpSessionLookup,
  makeAcpThreadLock,
  readAcpResumeSessionId,
  recordAcpSessionCost,
  resolveAcpSessionCwd,
  resolveAcpTurnInteractionMode,
  resolveRequestedAcpSessionModeId,
  scopeAcpRuntimeItemIdForTurn,
  scopeAcpToolCallStateForTurn,
  setAcpDiscoveryCacheEntry,
  setBoundedAcpMapEntry,
  settleAcpPendingApprovalsAsCancelled,
  settleAcpPendingUserInputsAsEmptyAnswers,
  shouldIgnoreAcpInterrupt,
  waitForAcpQueuedTurnEventsDrained,
  withAcpPlanModePrompt,
} from "./AcpAdapterSessionSupport.ts";
import {
  classifyAcpPromptTurnCompletion,
  mapAcpToAdapterError,
  readAcpFailedToolDetail,
  resolveAcpPermissionPolicy,
  selectAcpPermissionOptionId,
} from "./AcpAdapterSupport.ts";
import {
  availableAuthMethodIds,
  buildAcpModelDescriptor,
  findSelectConfig,
  flattenConfigOptions,
} from "./AcpConfigOptions.ts";
import {
  makeAcpAssistantItemEvent,
  makeAcpContentDeltaEvent,
  makeAcpRequestOpenedEvent,
  makeAcpRequestResolvedEvent,
  makeAcpSessionEvents,
  makeAcpTokenUsageEvent,
  makeAcpToolCallEvent,
  stampAcpRuntimeEventLifecycleGeneration,
} from "./AcpCoreRuntimeEvents.ts";
import {
  elicitationQuestionsFromRequest,
  elicitationResponseFromAnswers,
  isFormElicitationRequest,
} from "./AcpElicitationSupport.ts";
import * as AcpErrors from "./AcpErrors.ts";
import {
  DEFAULT_ACP_FLAVOR_MODE_ALIASES,
  type AcpFlavorDefinition,
  type AcpFlavorDefinitionInput,
  decodeAcpFlavorDefinition,
  isAllowedAcpFlavorEnvKey,
  isSafeAcpCommand,
  resolveAcpFlavorStartupTimeouts,
} from "./AcpFlavor.ts";
import { forkViaAcpRuntime } from "./acpFork.ts";
import { makeAcpNativeLoggers } from "./AcpNativeLogging.ts";
import {
  type PrepareConfinedAcpSpawnInput,
  prepareConfinedAcpSpawn,
} from "./AcpProcessConfinement.ts";
import { parsePermissionRequest } from "./AcpRuntimeModel.ts";
import {
  AcpSessionRuntime,
  type AcpSessionRuntimeOptions,
  type AcpSessionRuntimeShape,
  type AcpSpawnInput,
} from "./AcpSessionRuntime.ts";
import {
  type TurnIdlePolicy,
  isAcpTurnProgressEventTag,
  turnIdleBudgetMs,
} from "./AcpTurnIdleWatchdog.ts";
import { makeSessionTeardownGate } from "./SessionTeardownGate.ts";
import { cancelTurnAndWait, promptNeedsTeardown } from "./TurnCancellation.ts";

const GENERIC_ACP_RESUME_VERSION = 1 as const;
const DEFAULT_GENERIC_ACP_TURN_IDLE_TIMEOUT_MS = 600_000;
const DEFAULT_GENERIC_ACP_TURN_WATCHDOG_INTERVAL_MS = 15_000;
const DEFAULT_GENERIC_ACP_CANCEL_GRACE_MS = 5_000;
const DEFAULT_GENERIC_ACP_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_GENERIC_ACP_STARTUP_REPLAY_WAIT_MS = 3_000;
const DEFAULT_GENERIC_ACP_DRAIN_MAX_WAIT_MS = 1_000;
const DEFAULT_GENERIC_ACP_DRAIN_POLL_MS = 25;
const DEFAULT_GENERIC_ACP_DISCOVERY_CACHE_MS = 5 * 60_000;

export interface GenericAcpAdapterShape extends Omit<
  ProviderAdapterShape<ProviderAdapterError>,
  "provider"
> {
  readonly provider: ProviderDriverKind;
  readonly flavor: AcpFlavorDefinition;
}

export interface GenericAcpSpawnBuildOptions {
  readonly cwd: string;
  readonly binaryPath?: string | undefined;
  readonly environment?: Readonly<Record<string, string>> | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly workspaceConfined?: boolean | undefined;
  readonly resolveCommand?: ((command: string, env: NodeJS.ProcessEnv) => string) | undefined;
}

export interface GenericAcpRuntimeFactoryInput extends Omit<
  AcpSessionRuntimeOptions,
  "authMethodId" | "authPolicy" | "resolveAuthMethodId" | "spawn"
> {
  readonly flavor: AcpFlavorDefinition;
  readonly spawn: AcpSpawnInput;
  readonly authPolicy: "always" | "on-demand";
  readonly resolveAuthMethodId: (
    initializeResult: Acp.InitializeResponse,
  ) => Effect.Effect<string, AcpErrors.AcpError>;
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}

export interface GenericAcpAdapterDeps extends TurnIdlePolicy {
  /** Overrides the active desktop flavor (defaults to `SERVER_DESKTOP_FLAVOR`). */
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Overrides beta feature evaluation (defaults to shared `isBetaFeatureEnabled`). */
  readonly isBetaFeatureEnabled?:
    | ((feature: string, desktopFlavor: QooqiDesktopFlavor | "unknown") => boolean)
    | undefined;
  /** Overrides executable lookup for the flavor command. */
  readonly resolveCommand?: ((command: string, env: NodeJS.ProcessEnv) => string) | undefined;
  /** Seam for injecting a mock or instrumented ACP runtime in tests. */
  readonly createRuntime?:
    | ((
        input: GenericAcpRuntimeFactoryInput,
      ) => Effect.Effect<AcpSessionRuntimeShape, AcpErrors.AcpError, Scope.Scope>)
    | undefined;
  readonly binaryPath?: string | undefined;
  readonly environment?: Readonly<Record<string, string>> | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly workspaceConfined?: boolean | undefined;
  readonly nativeEventLogPath?: string | undefined;
  readonly nativeEventLogger?: EventNdjsonLogger | undefined;
  readonly turnIdleTimeoutMs?: number | undefined;
  readonly turnWatchdogIntervalMs?: number | undefined;
  readonly cancelGraceMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly drainMaxWaitMs?: number | undefined;
  readonly drainPollMs?: number | undefined;
  readonly teardownProcessTree?: AcpSessionRuntimeOptions["teardownProcessTree"];
}

interface PendingApproval {
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
  readonly kind: string | "unknown";
}

interface PendingUserInput {
  readonly answers: Deferred.Deferred<ProviderUserInputAnswers>;
}

interface GenericAcpSessionContext extends QooqiHarnessPolicyDeliveryState {
  readonly enableComputerControl?: boolean;
  readonly autoApproveQooqiTools?: boolean;
  readonly gatewaySessionLease?: AgentGatewaySessionLease;
  readonly threadId: ThreadId;
  readonly lifecycleGeneration?: string;
  session: ProviderSession;
  readonly scope: Scope.Closeable;
  readonly acp: AcpSessionRuntimeShape;
  notificationFiber: Fiber.Fiber<void, never> | undefined;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly turns: Array<{ id: TurnId; items: Array<unknown> }>;
  lastPlanFingerprint: string | undefined;
  activeInteractionMode: ProviderInteractionMode | undefined;
  activeTurnId: TurnId | undefined;
  activeTurnHadAssistantContent: boolean;
  readonly activeAssistantItemsWithContent: Set<string>;
  activeTurnFailedToolDetail: string | undefined;
  activePromptFiber: Fiber.Fiber<void, never> | undefined;
  lastTurnActivityAt: number | undefined;
  readonly turnToolCallIds: Map<string, TurnId>;
  readonly nestedTaskLifecycleByToolCallId: Map<string, "active" | "completed">;
  sessionConfigReady: Deferred.Deferred<void> | undefined;
  readonly teardownComplete: Deferred.Deferred<void>;
  latestSessionCostUsd: number | undefined;
  sessionUpdatesProcessed: number;
  turnStarting: boolean;
  pendingTurnInterrupted: boolean;
  stopped: boolean;
}

function defaultResolveCommand(command: string, env: NodeJS.ProcessEnv): string {
  return resolveExecutable(command, { env }) ?? command;
}

function defaultPlanModePromptPrefix(flavor: AcpFlavorDefinition): string {
  return (
    flavor.planModePromptPrefix ??
    [
      `Qooqi ${flavor.displayName} plan mode is active.`,
      "Do not implement or mutate files in this turn.",
      "Do not ask follow-up questions or wait for confirmation; if scope is ambiguous, choose a reasonable default and state the assumption in the plan.",
      "When ready, provide the final implementation plan.",
    ].join("\n")
  );
}

function sanitizeOverrideEnvironment(
  environment: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (!environment) return undefined;
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (!isAllowedAcpFlavorEnvKey(key) || value.includes("\u0000")) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

/**
 * Resolves the child-process spawn specification for a declarative ACP flavor.
 * Workspace confinement defaults to `flavor.workspaceConfined` (`true` for third-party flavors).
 */
export function buildGenericAcpSpawnInput(
  flavor: AcpFlavorDefinition,
  options: GenericAcpSpawnBuildOptions,
): AcpSpawnInput {
  const configuredBinary = options.binaryPath?.trim();
  if (configuredBinary && !isSafeAcpCommand(configuredBinary)) {
    throw new ProviderAdapterValidationError({
      provider: flavor.id,
      operation: "buildSpawnInput",
      issue: `Unsafe executable path '${configuredBinary}' rejected for ACP flavor '${flavor.id}'.`,
    });
  }
  const mergedBaseEnv: NodeJS.ProcessEnv = {
    ...(options.baseEnv ?? process.env),
    ...flavor.env,
    ...sanitizeOverrideEnvironment(options.environment),
  };
  const resolveCommand = options.resolveCommand ?? defaultResolveCommand;
  const rawCommand = configuredBinary || flavor.command;
  const command = resolveCommand(rawCommand, mergedBaseEnv);

  return {
    command,
    args: [...flavor.args],
    cwd: options.cwd,
    env: buildProviderChildEnvironment({
      provider: "acp",
      baseEnv: mergedBaseEnv,
    }),
    workspaceConfined: options.workspaceConfined ?? flavor.workspaceConfined,
  };
}

/**
 * Prepares an OS-confined spawn plan for a declarative ACP flavor using Qooqi's
 * shared `AcpProcessConfinement` bridge.
 */
export function prepareGenericAcpConfinedSpawn(
  flavor: AcpFlavorDefinition,
  options: GenericAcpSpawnBuildOptions &
    Omit<
      PrepareConfinedAcpSpawnInput,
      "driver" | "command" | "args" | "workspacePath" | "env" | "workspaceConfined"
    >,
) {
  const spawn = buildGenericAcpSpawnInput(flavor, options);
  return prepareConfinedAcpSpawn({
    ...options,
    driver: flavor.id,
    command: spawn.command,
    args: spawn.args,
    workspacePath: spawn.cwd ?? options.cwd,
    env: spawn.env,
    workspaceConfined: spawn.workspaceConfined,
  });
}

/**
 * Resolves an ACP authentication method for a declarative flavor.
 * - `authStrategy: "none"` fails cleanly if the agent unexpectedly demands auth.
 * - `authStrategy: "always"` / `"on-demand"` prefers configured `preferredAuthMethodIds`
 *   before falling back to the first advertised ACP auth method.
 */
export const resolveGenericAcpAuthMethodId =
  (flavor: AcpFlavorDefinition) =>
  (initializeResult: Acp.InitializeResponse): Effect.Effect<string, AcpErrors.AcpError> => {
    if (flavor.authStrategy === "none") {
      return Effect.fail(
        new AcpErrors.AcpRequestError({
          code: -32000,
          errorMessage: `${flavor.displayName} is configured with authStrategy "none", but the ACP agent required authentication.${
            flavor.installHint ? ` ${flavor.installHint}` : ""
          }`,
          data: {
            flavorId: flavor.id,
            authMethods: [...availableAuthMethodIds(initializeResult)],
          },
        }),
      );
    }

    const advertisedIds = availableAuthMethodIds(initializeResult);
    for (const preferred of flavor.preferredAuthMethodIds ?? []) {
      if (advertisedIds.has(preferred)) {
        return Effect.succeed(preferred);
      }
    }
    for (const advertised of advertisedIds) {
      if (advertised.length > 0) {
        return Effect.succeed(advertised);
      }
    }
    return Effect.fail(
      new AcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: `${flavor.displayName} ACP authentication is unavailable (no auth methods advertised).${
          flavor.installHint ? ` ${flavor.installHint}` : ""
        }`,
        data: {
          flavorId: flavor.id,
          authMethods: [...advertisedIds],
        },
      }),
    );
  };

export const makeGenericAcpRuntime = (
  input: GenericAcpRuntimeFactoryInput,
): Effect.Effect<AcpSessionRuntimeShape, AcpErrors.AcpError, Scope.Scope> =>
  Effect.gen(function* () {
    const { childProcessSpawner, flavor: _flavor, ...runtimeOptions } = input;
    const acpContext = yield* Layer.build(
      AcpSessionRuntime.layer(runtimeOptions).pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner)),
      ),
    );
    return ServiceMap.getUnsafe(acpContext, AcpSessionRuntime);
  });

function discoveryCacheKey(input: {
  readonly flavorId: string;
  readonly command: string;
  readonly cwd: string;
  readonly instanceId?: string | undefined;
}): string {
  return JSON.stringify([input.flavorId, input.instanceId ?? null, input.command, input.cwd]);
}

function applyGenericAcpModelSelection(input: {
  readonly runtime: Pick<
    AcpSessionRuntimeShape,
    "getConfigOptions" | "setConfigOption" | "setModel"
  >;
  readonly provider: ProviderKind;
  readonly threadId: ThreadId;
  readonly model: string;
}): Effect.Effect<void, ProviderAdapterError> {
  const model = input.model.trim();
  if (!model) return Effect.void;
  return Effect.gen(function* () {
    const configOptions = yield* input.runtime.getConfigOptions.pipe(
      Effect.mapError((cause) =>
        mapAcpToAdapterError(input.provider, input.threadId, "session/config_options", cause),
      ),
    );
    const modelConfig = findSelectConfig(configOptions, { id: "model", category: "model" });
    if (modelConfig) {
      yield* input.runtime.setConfigOption(modelConfig.id, model).pipe(
        Effect.mapError((cause) =>
          mapAcpToAdapterError(input.provider, input.threadId, "session/set_config_option", cause),
        ),
        Effect.asVoid,
      );
      return;
    }
    yield* input.runtime.setModel(model).pipe(
      Effect.catchIf(
        (cause) => cause._tag === "AcpRequestError" && cause.code === -32601,
        () => Effect.void,
      ),
      Effect.mapError((cause) =>
        mapAcpToAdapterError(input.provider, input.threadId, "session/set_model", cause),
      ),
    );
  });
}

function applyGenericAcpInteractionMode(input: {
  readonly runtime: Pick<AcpSessionRuntimeShape, "getModeState" | "setMode">;
  readonly flavor: AcpFlavorDefinition;
  readonly provider: ProviderKind;
  readonly threadId: ThreadId;
  readonly interactionMode: ProviderInteractionMode;
  readonly runtimeMode: "approval-required" | "full-access";
}): Effect.Effect<void, ProviderAdapterError> {
  return Effect.gen(function* () {
    const modeState = yield* input.runtime.getModeState.pipe(
      Effect.mapError((cause) =>
        mapAcpToAdapterError(input.provider, input.threadId, "session/modes", cause),
      ),
    );
    const targetModeId = resolveRequestedAcpSessionModeId({
      interactionMode: input.interactionMode,
      runtimeMode: input.runtimeMode,
      modeState,
      aliases: input.flavor.modeAliases ?? DEFAULT_ACP_FLAVOR_MODE_ALIASES,
    });
    if (!targetModeId || targetModeId === modeState?.currentModeId) {
      return;
    }
    yield* input.runtime.setMode(targetModeId).pipe(
      Effect.catchIf(
        (cause) => cause._tag === "AcpRequestError" && cause.code === -32601,
        () => Effect.void,
      ),
      Effect.mapError((cause) =>
        mapAcpToAdapterError(input.provider, input.threadId, "session/set_mode", cause),
      ),
      Effect.asVoid,
    );
  });
}

function discoverGenericAcpModels(
  flavor: AcpFlavorDefinition,
  runtime: Pick<AcpSessionRuntimeShape, "getConfigOptions">,
): Effect.Effect<ProviderListModelsResult, AcpErrors.AcpError> {
  return Effect.gen(function* () {
    const options = yield* runtime.getConfigOptions;
    const modelConfig = findSelectConfig(options, { id: "model", category: "model" });
    const effortConfig = findSelectConfig(options, {
      id: "reasoning_effort",
      category: "thought_level",
    });
    const models = modelConfig ? flattenConfigOptions(modelConfig.options) : [];
    return {
      models: models.map((model) => buildAcpModelDescriptor(model, effortConfig)),
      source: `${flavor.id}-acp`,
      cached: false,
    } satisfies ProviderListModelsResult;
  });
}

/**
 * Creates a reusable ACP provider adapter from a declarative `AcpFlavorDefinition`.
 *
 * Enforces the flavor's `betaFeatureKey` authoritatively on Stable builds and forwards
 * `workspaceConfined` (default `true` for third-party flavors) into `AcpSessionRuntime`
 * and `AcpProcessConfinement`.
 */
export function makeGenericAcpAdapter(
  flavorInput: AcpFlavorDefinition | AcpFlavorDefinitionInput,
  deps: GenericAcpAdapterDeps = {},
) {
  return Effect.gen(function* () {
    const flavor = yield* decodeAcpFlavorDefinition(flavorInput).pipe(
      Effect.mapError(
        (error) =>
          new ProviderAdapterValidationError({
            provider: error.flavorId ?? "acp",
            operation: "makeGenericAcpAdapter",
            issue: error.message,
            cause: error,
          }),
      ),
    );

    const providerId: ProviderDriverKind = flavor.id;
    // Shared ACP event/error helpers accept ProviderKind at the type level while storing
    // plain strings at runtime; keep the single narrowing boundary here.
    const providerKind = providerId as ProviderKind;

    const fileSystem = yield* FileSystem.FileSystem;
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const serverConfig = yield* Effect.service(ServerConfig);
    const agentGatewayCredentials = Option.getOrUndefined(
      yield* Effect.serviceOption(AgentGatewayCredentials),
    );
    const nativeEventLogger =
      deps.nativeEventLogger ??
      (deps.nativeEventLogPath !== undefined
        ? yield* makeEventNdjsonLogger(deps.nativeEventLogPath, { stream: "native" })
        : undefined);
    const managedNativeEventLogger =
      deps.nativeEventLogger === undefined ? nativeEventLogger : undefined;

    const desktopFlavor = deps.desktopFlavor ?? SERVER_DESKTOP_FLAVOR;
    const checkBetaFeatureEnabled = deps.isBetaFeatureEnabled ?? defaultIsBetaFeatureEnabled;
    const createRuntime = deps.createRuntime ?? makeGenericAcpRuntime;
    const defaultIdleTimeoutMs =
      deps.turnIdleTimeoutMs ??
      flavor.turnIdleTimeoutMs ??
      DEFAULT_GENERIC_ACP_TURN_IDLE_TIMEOUT_MS;
    const watchdogIntervalMs =
      deps.turnWatchdogIntervalMs ?? DEFAULT_GENERIC_ACP_TURN_WATCHDOG_INTERVAL_MS;
    const cancelGraceMs = deps.cancelGraceMs ?? DEFAULT_GENERIC_ACP_CANCEL_GRACE_MS;
    const requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_GENERIC_ACP_REQUEST_TIMEOUT_MS;
    const drainMaxWaitMs = deps.drainMaxWaitMs ?? DEFAULT_GENERIC_ACP_DRAIN_MAX_WAIT_MS;
    const drainPollMs = deps.drainPollMs ?? DEFAULT_GENERIC_ACP_DRAIN_POLL_MS;
    const startupTimeouts = resolveAcpFlavorStartupTimeouts(flavor.startupTimeouts);
    const startupTimeoutMs = startupTimeouts?.totalMs ?? requestTimeoutMs;

    const assertBetaEnabled = (operation: string): Effect.Effect<void, ProviderAdapterError> => {
      if (flavor.betaFeatureKey === null) {
        return Effect.void;
      }
      if (checkBetaFeatureEnabled(flavor.betaFeatureKey, desktopFlavor)) {
        return Effect.void;
      }
      return Effect.fail(
        new ProviderAdapterValidationError({
          provider: providerId,
          operation,
          issue: `${flavor.displayName} (${flavor.id}) is disabled on Stable builds (gated by '${flavor.betaFeatureKey}').`,
        }),
      );
    };

    const timeoutError = (method: string): ProviderAdapterRequestError =>
      new ProviderAdapterRequestError({
        provider: providerId,
        method,
        detail: `${flavor.displayName} ACP did not respond to ${method} within ${Math.round(requestTimeoutMs / 1000)}s.`,
      });

    const sessions = new Map<ThreadId, GenericAcpSessionContext>();
    const sessionTeardownGate = makeSessionTeardownGate();
    const modelDiscoveryCache = new Map<
      string,
      { readonly expiresAt: number; readonly result: ProviderListModelsResult }
    >();
    const commandDiscoveryCache = new Map<
      string,
      { readonly expiresAt: number; readonly result: ProviderListCommandsResult }
    >();
    const withThreadLock = yield* makeAcpThreadLock();
    const discoveryLock = yield* Semaphore.make(1);
    const runtimeEventPubSub = yield* PubSub.bounded<ProviderRuntimeEvent>(
      PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY,
    );

    const offerRuntimeEvent = (
      lifecycleGeneration: string | undefined,
      event: ProviderRuntimeEvent,
    ) =>
      PubSub.publish(
        runtimeEventPubSub,
        stampAcpRuntimeEventLifecycleGeneration(event, lifecycleGeneration),
      ).pipe(Effect.asVoid);

    const { nowIso, makeEventStamp, logNative, emitPlanUpdate, emitNestedTaskLifecycle } =
      makeAcpSessionEvents<GenericAcpSessionContext>(
        providerKind,
        nativeEventLogger,
        (ctx, event) => offerRuntimeEvent(ctx.lifecycleGeneration, event),
      );

    const requireSession = makeAcpSessionLookup(providerKind, sessions);

    const buildSpawnForCwd = (input: {
      readonly cwd: string;
      readonly binaryPath?: string | undefined;
      readonly environment?: Readonly<Record<string, string>> | undefined;
    }): Effect.Effect<AcpSpawnInput, ProviderAdapterValidationError> =>
      Effect.try({
        try: () =>
          buildGenericAcpSpawnInput(flavor, {
            cwd: input.cwd,
            binaryPath: input.binaryPath ?? deps.binaryPath,
            environment: {
              ...deps.environment,
              ...input.environment,
            },
            baseEnv: deps.baseEnv,
            workspaceConfined: deps.workspaceConfined ?? flavor.workspaceConfined,
            resolveCommand: deps.resolveCommand,
          }),
        catch: (cause) =>
          cause instanceof ProviderAdapterValidationError
            ? cause
            : new ProviderAdapterValidationError({
                provider: providerId,
                operation: "buildSpawnInput",
                issue: cause instanceof Error ? cause.message : String(cause),
                cause,
              }),
      });

    const createFlavorRuntime = (input: {
      readonly cwd: string;
      readonly spawn: AcpSpawnInput;
      readonly clientName: string;
      readonly resumeSessionId?: string | undefined;
      readonly threadId?: ThreadId | undefined;
      readonly gatewaySessionLease?: AgentGatewaySessionLease | undefined;
    }) => {
      const acpNativeLoggers =
        input.threadId !== undefined
          ? makeAcpNativeLoggers({
              nativeEventLogger,
              provider: providerKind,
              threadId: input.threadId,
            })
          : {};
      return createRuntime({
        flavor,
        childProcessSpawner,
        spawn: input.spawn,
        cwd: input.cwd,
        ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
        ...(flavor.capabilities.elicitation !== false
          ? { clientCapabilities: { elicitation: { form: {} } } }
          : {}),
        clientInfo: { name: input.clientName, version: "0.0.0" },
        authPolicy: flavor.authStrategy === "always" ? "always" : "on-demand",
        resolveAuthMethodId: resolveGenericAcpAuthMethodId(flavor),
        ...(flavor.authenticateMeta ? { authenticateMeta: flavor.authenticateMeta } : {}),
        ...(startupTimeouts ? { startupTimeouts } : {}),
        ...(deps.teardownProcessTree ? { teardownProcessTree: deps.teardownProcessTree } : {}),
        ...(agentGatewayCredentials && input.gatewaySessionLease
          ? {
              buildMcpServers: (initializeResult: Acp.InitializeResponse) =>
                buildAcpQooqiMcpServers({
                  connection: input.gatewaySessionLease!.connection,
                  initializeResult,
                  stdioProxy: agentGatewayCredentials.stdioProxy,
                }),
            }
          : {}),
        ...acpNativeLoggers,
      });
    };

    const stopSessionInternal = (
      ctx: GenericAcpSessionContext,
      options?: {
        readonly exitKind?: "graceful" | "error";
        readonly reason?: string;
        readonly awaitTermination?: boolean;
      },
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!ctx.stopped) {
            ctx.stopped = true;
            sessionTeardownGate.track(ctx.threadId, ctx.teardownComplete);
            yield* cancelAgentGatewayTurn(ctx.gatewaySessionLease, ctx.activeTurnId);
            ctx.gatewaySessionLease?.release();
            if (sessions.get(ctx.threadId) === ctx) {
              sessions.delete(ctx.threadId);
            }
            yield* settleAcpPendingApprovalsAsCancelled(ctx.pendingApprovals);
            yield* settleAcpPendingUserInputsAsEmptyAnswers(ctx.pendingUserInputs);
            if (ctx.sessionConfigReady !== undefined) {
              yield* Deferred.succeed(ctx.sessionConfigReady, undefined);
              ctx.sessionConfigReady = undefined;
            }
            if (ctx.notificationFiber) {
              yield* Fiber.interrupt(ctx.notificationFiber);
            }
            ctx.activeAssistantItemsWithContent.clear();
            ctx.turnToolCallIds.clear();
            ctx.nestedTaskLifecycleByToolCallId.clear();

            const completeTeardown = sessionTeardownGate.complete(
              ctx.threadId,
              ctx.teardownComplete,
            );
            const teardown = Effect.gen(function* () {
              yield* Effect.ignore(Scope.close(ctx.scope, Exit.void));
              yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
                type: "session.exited",
                ...(yield* makeEventStamp()),
                provider: providerId,
                threadId: ctx.threadId,
                payload: {
                  exitKind: options?.exitKind ?? "graceful",
                  ...(options?.reason ? { reason: options.reason } : {}),
                },
              });
            }).pipe(Effect.ensuring(completeTeardown));

            yield* teardown.pipe(Effect.forkDetach, Effect.asVoid);
          }

          if (options?.awaitTermination !== false) {
            yield* restore(Deferred.await(ctx.teardownComplete));
          }
        }),
      );

    const waitForQueuedEventsDrained = (ctx: GenericAcpSessionContext) =>
      waitForAcpQueuedTurnEventsDrained({
        sessionUpdatesEnqueuedCount: ctx.acp.sessionUpdatesEnqueuedCount,
        sessionUpdatesProcessed: () => ctx.sessionUpdatesProcessed,
        maxWaitMs: drainMaxWaitMs,
        pollMs: drainPollMs,
      });

    const cancelPromptWithGrace = (
      ctx: GenericAcpSessionContext,
      promptFiber: Fiber.Fiber<void, never> | undefined,
    ) =>
      Effect.gen(function* () {
        const result = yield* cancelTurnAndWait({
          cancel: ctx.acp.cancel,
          promptFiber,
          graceMs: cancelGraceMs,
        });
        if (result.cancelRequest !== "sent" || promptNeedsTeardown(result.prompt)) {
          yield* Effect.logWarning("generic.acp.cancel_escalated", {
            provider: providerId,
            threadId: ctx.threadId,
            turnId: ctx.activeTurnId,
            cancelRequest: result.cancelRequest,
            prompt: result.prompt,
            ...(result.cancelFailure ? { reason: result.cancelFailure } : {}),
          });
        }
        return result;
      });

    const runConfigurationAfterReplay = <A, E>(input: {
      readonly runtime: Pick<AcpSessionRuntimeShape, "awaitLoadReplayReady">;
      readonly threadId: ThreadId;
      readonly effect: Effect.Effect<A, E>;
    }): Effect.Effect<A, E | ProviderAdapterError> =>
      input.runtime.awaitLoadReplayReady.pipe(
        Effect.mapError((cause) =>
          mapAcpToAdapterError(providerKind, input.threadId, "session/load", cause),
        ),
        Effect.andThen(
          input.effect.pipe(
            Effect.timeoutOption(requestTimeoutMs),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(timeoutError("session/set_config_option")),
                onSome: Effect.succeed,
              }),
            ),
          ),
        ),
      );

    const startSession: GenericAcpAdapterShape["startSession"] = (input) =>
      withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          yield* assertBetaEnabled("startSession");

          if (input.provider !== undefined && input.provider !== providerId) {
            return yield* new ProviderAdapterValidationError({
              provider: providerId,
              operation: "startSession",
              issue: `Expected provider '${providerId}' but received '${input.provider}'.`,
            });
          }
          yield* sessionTeardownGate.awaitPending(input.threadId);
          const cwd = resolveAcpSessionCwd(input.cwd, serverConfig);
          if (cwd === undefined) {
            return yield* new ProviderAdapterValidationError({
              provider: providerId,
              operation: "startSession",
              issue: "cwd is required and no server cwd fallback is available.",
            });
          }

          const existing = sessions.get(input.threadId);
          if (existing && !existing.stopped) {
            yield* stopSessionInternal(existing);
          }

          const requestedModel =
            input.modelSelection && input.modelSelection.provider === providerId
              ? input.modelSelection.model
              : undefined;

          const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
          const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
          const sessionScope = yield* Scope.make("sequential");
          let sessionScopeTransferred = false;
          const gatewaySessionLease = acquireAgentGatewaySessionLease(
            agentGatewayCredentials,
            input.threadId,
            providerKind,
            input,
          );
          yield* Effect.addFinalizer(() =>
            sessionScopeTransferred ? Effect.void : Scope.close(sessionScope, Exit.void),
          );
          yield* Effect.addFinalizer(() =>
            sessionScopeTransferred || !gatewaySessionLease
              ? Effect.void
              : Effect.sync(gatewaySessionLease.release),
          );

          const resumeSessionId = flavor.capabilities.resume
            ? readAcpResumeSessionId(input.resumeCursor, GENERIC_ACP_RESUME_VERSION)
            : undefined;

          const spawn = yield* buildSpawnForCwd({ cwd });

          let ctx!: GenericAcpSessionContext;

          const acp = yield* createFlavorRuntime({
            cwd,
            spawn,
            clientName: "Qooqi",
            resumeSessionId,
            threadId: input.threadId,
            gatewaySessionLease,
          }).pipe(
            Effect.provideService(Scope.Scope, sessionScope),
            Effect.mapError((cause) =>
              mapAcpToAdapterError(providerKind, input.threadId, "session/start", cause),
            ),
          );
          yield* startAgentGatewaySessionLeaseExitWatcher(gatewaySessionLease, acp.awaitExit);

          const started = yield* Effect.gen(function* () {
            yield* acp.handleRequestPermission((params) =>
              Effect.gen(function* () {
                yield* logNative(input.threadId, "session/request_permission", params);
                const policyOutcome = resolveAcpPermissionPolicy({
                  runtimeMode: input.runtimeMode,
                  interactionMode: ctx?.activeInteractionMode,
                  options: params.options,
                  computerControlEnabled: ctx?.enableComputerControl === true,
                  activeTurn: ctx?.activeTurnId !== undefined,
                  autoApproveQooqiTools: ctx?.autoApproveQooqiTools === true,
                  gatewaySessionActive: ctx?.gatewaySessionLease !== undefined,
                  toolCall: params.toolCall,
                });
                if (policyOutcome !== undefined) {
                  return policyOutcome.outcome === "selected"
                    ? {
                        outcome: {
                          outcome: "selected" as const,
                          optionId: policyOutcome.optionId,
                        },
                      }
                    : { outcome: { outcome: "cancelled" as const } };
                }

                const permissionRequest = parsePermissionRequest(params);
                const requestId = ApprovalRequestId.makeUnsafe(crypto.randomUUID());
                const runtimeRequestId = RuntimeRequestId.makeUnsafe(requestId);
                const decision = yield* Deferred.make<ProviderApprovalDecision>();
                pendingApprovals.set(requestId, { decision, kind: permissionRequest.kind });
                return yield* Effect.gen(function* () {
                  yield* offerRuntimeEvent(
                    input.lifecycleGeneration,
                    makeAcpRequestOpenedEvent({
                      stamp: yield* makeEventStamp(),
                      provider: providerKind,
                      threadId: input.threadId,
                      turnId: ctx?.activeTurnId,
                      requestId: runtimeRequestId,
                      permissionRequest,
                      detail: permissionRequest.detail ?? formatAcpJsonPreview(params, 2_000),
                      args: params,
                      source: "acp.jsonrpc",
                      method: "session/request_permission",
                      rawPayload: params,
                    }),
                  );
                  const resolved = yield* Deferred.await(decision);
                  pendingApprovals.delete(requestId);
                  yield* offerRuntimeEvent(
                    input.lifecycleGeneration,
                    makeAcpRequestResolvedEvent({
                      stamp: yield* makeEventStamp(),
                      provider: providerKind,
                      threadId: input.threadId,
                      turnId: ctx?.activeTurnId,
                      requestId: runtimeRequestId,
                      permissionRequest,
                      decision: resolved,
                    }),
                  );
                  if (resolved === "cancel") {
                    return { outcome: { outcome: "cancelled" as const } };
                  }
                  const selectedOptionId = selectAcpPermissionOptionId(resolved, params.options);
                  return selectedOptionId === undefined
                    ? { outcome: { outcome: "cancelled" as const } }
                    : {
                        outcome: {
                          outcome: "selected" as const,
                          optionId: selectedOptionId,
                        },
                      };
                }).pipe(
                  Effect.ensuring(Effect.sync(() => void pendingApprovals.delete(requestId))),
                );
              }),
            );

            if (flavor.capabilities.elicitation !== false) {
              yield* acp.handleElicitation((params) =>
                Effect.gen(function* () {
                  yield* logNative(input.threadId, "session/elicitation", params);
                  if (!isFormElicitationRequest(params)) {
                    return { action: "decline" as const };
                  }
                  const questions = elicitationQuestionsFromRequest(params);
                  if (questions.length === 0) {
                    return { action: "decline" as const };
                  }
                  const requestId = ApprovalRequestId.makeUnsafe(crypto.randomUUID());
                  const runtimeRequestId = RuntimeRequestId.makeUnsafe(requestId);
                  const answers = yield* Deferred.make<ProviderUserInputAnswers>();
                  pendingUserInputs.set(requestId, { answers });
                  return yield* Effect.gen(function* () {
                    yield* offerRuntimeEvent(input.lifecycleGeneration, {
                      type: "user-input.requested",
                      ...(yield* makeEventStamp()),
                      provider: providerId,
                      threadId: input.threadId,
                      turnId: ctx?.activeTurnId,
                      requestId: runtimeRequestId,
                      payload: { questions },
                      raw: {
                        source: "acp.jsonrpc",
                        method: "session/elicitation",
                        payload: params,
                      },
                    });
                    const resolved = yield* Deferred.await(answers);
                    pendingUserInputs.delete(requestId);
                    yield* offerRuntimeEvent(input.lifecycleGeneration, {
                      type: "user-input.resolved",
                      ...(yield* makeEventStamp()),
                      provider: providerId,
                      threadId: input.threadId,
                      turnId: ctx?.activeTurnId,
                      requestId: runtimeRequestId,
                      payload: { answers: resolved },
                    });
                    return elicitationResponseFromAnswers(params, resolved);
                  }).pipe(
                    Effect.ensuring(Effect.sync(() => void pendingUserInputs.delete(requestId))),
                  );
                }),
              );
            }

            const startedOption = yield* acp.start().pipe(Effect.timeoutOption(startupTimeoutMs));
            return yield* Option.match(startedOption, {
              onNone: () => Effect.fail(timeoutError("session/start")),
              onSome: Effect.succeed,
            });
          }).pipe(
            Effect.mapError((error) =>
              error instanceof ProviderAdapterRequestError
                ? error
                : mapAcpToAdapterError(providerKind, input.threadId, "session/start", error),
            ),
          );

          if (resumeSessionId !== undefined && started.sessionSetupMethod === "new") {
            return yield* new ProviderAdapterRequestError({
              provider: providerId,
              method: "session/resume",
              detail: `${flavor.displayName} could not resume the requested native session; refused fresh fallback to preserve context.`,
            });
          }

          const sessionConfigReady = yield* Deferred.make<void>();
          const teardownComplete = yield* Deferred.make<void>();
          const now = yield* nowIso;
          const session: ProviderSession = {
            provider: providerId,
            ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
            status: "ready",
            runtimeMode: input.runtimeMode,
            cwd,
            ...(requestedModel ? { model: requestedModel } : {}),
            threadId: input.threadId,
            resumeCursor: {
              schemaVersion: GENERIC_ACP_RESUME_VERSION,
              sessionId: started.sessionId,
            },
            createdAt: now,
            updatedAt: now,
          };

          ctx = {
            enableComputerControl: input.enableComputerControl === true,
            autoApproveQooqiTools: input.autoApproveQooqiTools === true,
            threadId: input.threadId,
            ...(gatewaySessionLease ? { gatewaySessionLease } : {}),
            ...(input.lifecycleGeneration !== undefined
              ? { lifecycleGeneration: input.lifecycleGeneration }
              : {}),
            session,
            scope: sessionScope,
            acp,
            notificationFiber: undefined,
            pendingApprovals,
            pendingUserInputs,
            turns: [],
            lastPlanFingerprint: undefined,
            activeInteractionMode: undefined,
            activeTurnId: undefined,
            activeTurnHadAssistantContent: false,
            activeAssistantItemsWithContent: new Set(),
            activeTurnFailedToolDetail: undefined,
            activePromptFiber: undefined,
            lastTurnActivityAt: undefined,
            turnToolCallIds: new Map(),
            nestedTaskLifecycleByToolCallId: new Map(),
            sessionConfigReady,
            teardownComplete,
            latestSessionCostUsd: undefined,
            sessionUpdatesProcessed: 0,
            turnStarting: false,
            pendingTurnInterrupted: false,
            stopped: false,
          };

          const notificationFiber = yield* Stream.runDrain(
            Stream.mapEffect(acp.getEvents(), (event) =>
              Effect.gen(function* () {
                if (isAcpTurnProgressEventTag(event._tag)) {
                  ctx.lastTurnActivityAt = Date.now();
                }
                switch (event._tag) {
                  case "ModeChanged":
                  case "AssistantItemStarted":
                    return;
                  case "AssistantItemCompleted": {
                    const activeTurnId = ctx.activeTurnId;
                    if (activeTurnId === undefined) return;
                    const scopedItemId = scopeAcpRuntimeItemIdForTurn(
                      providerId,
                      activeTurnId,
                      event.itemId,
                    );
                    if (!ctx.activeAssistantItemsWithContent.has(scopedItemId)) return;
                    ctx.activeAssistantItemsWithContent.delete(scopedItemId);
                    yield* offerRuntimeEvent(
                      ctx.lifecycleGeneration,
                      makeAcpAssistantItemEvent({
                        stamp: yield* makeEventStamp(),
                        provider: providerKind,
                        threadId: ctx.threadId,
                        turnId: activeTurnId,
                        itemId: scopedItemId,
                        lifecycle: "item.completed",
                      }),
                    );
                    return;
                  }
                  case "PlanUpdated": {
                    if (ctx.activeTurnId === undefined) return;
                    yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                    yield* emitPlanUpdate(ctx, event.payload, event.rawPayload);
                    return;
                  }
                  case "ToolCallUpdated": {
                    const lateTurnId =
                      ctx.activeTurnId === undefined
                        ? ctx.turnToolCallIds.get(event.toolCall.toolCallId)
                        : undefined;
                    const targetTurnId = lateTurnId ?? ctx.activeTurnId;
                    if (targetTurnId === undefined) return;
                    if (lateTurnId === undefined) {
                      setBoundedAcpMapEntry(
                        ctx.turnToolCallIds,
                        event.toolCall.toolCallId,
                        targetTurnId,
                        ACP_MAX_TURN_TOOL_CALL_IDS,
                      );
                      const failedToolDetail = readAcpFailedToolDetail(event.toolCall);
                      if (failedToolDetail !== undefined) {
                        ctx.activeTurnFailedToolDetail = failedToolDetail;
                      }
                    }
                    yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                    yield* emitNestedTaskLifecycle(ctx, event.toolCall, targetTurnId);
                    yield* offerRuntimeEvent(
                      ctx.lifecycleGeneration,
                      makeAcpToolCallEvent({
                        stamp: yield* makeEventStamp(),
                        provider: providerKind,
                        threadId: ctx.threadId,
                        turnId: targetTurnId,
                        toolCall: scopeAcpToolCallStateForTurn(
                          providerId,
                          targetTurnId,
                          event.toolCall,
                        ),
                        rawPayload: event.rawPayload,
                      }),
                    );
                    return;
                  }
                  case "ContentDelta": {
                    const activeTurnId = ctx.activeTurnId;
                    if (activeTurnId === undefined) return;
                    yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                    const scopedItemId = event.itemId
                      ? scopeAcpRuntimeItemIdForTurn(providerId, activeTurnId, event.itemId)
                      : undefined;
                    if (isRenderableAcpAssistantDelta(event)) {
                      ctx.activeTurnHadAssistantContent = true;
                      if (scopedItemId !== undefined) {
                        ctx.activeAssistantItemsWithContent.add(scopedItemId);
                      }
                    }
                    yield* offerRuntimeEvent(
                      ctx.lifecycleGeneration,
                      makeAcpContentDeltaEvent({
                        stamp: yield* makeEventStamp(),
                        provider: providerKind,
                        threadId: ctx.threadId,
                        turnId: activeTurnId,
                        ...(scopedItemId ? { itemId: scopedItemId } : {}),
                        text: event.text,
                        ...(event.streamKind ? { streamKind: event.streamKind } : {}),
                        rawPayload: event.rawPayload,
                      }),
                    );
                    return;
                  }
                  case "UsageUpdated": {
                    const activeTurnId = ctx.activeTurnId;
                    if (activeTurnId === undefined) return;
                    yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                    recordAcpSessionCost(ctx, event.cost);
                    yield* offerRuntimeEvent(
                      ctx.lifecycleGeneration,
                      makeAcpTokenUsageEvent({
                        stamp: yield* makeEventStamp(),
                        provider: providerKind,
                        threadId: ctx.threadId,
                        turnId: activeTurnId,
                        usage: event.usage,
                        rawPayload: event.rawPayload,
                      }),
                    );
                    return;
                  }
                }
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    ctx.sessionUpdatesProcessed += 1;
                  }),
                ),
              ),
            ),
          ).pipe(Effect.forkIn(sessionScope));

          ctx.notificationFiber = notificationFiber;
          sessions.set(input.threadId, ctx);
          sessionScopeTransferred = true;

          yield* Effect.gen(function* () {
            const configurationFiber = yield* runConfigurationAfterReplay({
              runtime: acp,
              threadId: input.threadId,
              effect: Effect.gen(function* () {
                if (flavor.capabilities.models && requestedModel) {
                  yield* applyGenericAcpModelSelection({
                    runtime: acp,
                    provider: providerKind,
                    threadId: input.threadId,
                    model: requestedModel,
                  });
                }
                yield* Deferred.succeed(sessionConfigReady, undefined);
                ctx.sessionConfigReady = undefined;
              }),
            }).pipe(
              Effect.onError((cause) =>
                stopSessionInternal(ctx, {
                  exitKind: "error",
                  reason: Cause.pretty(cause),
                  awaitTermination: false,
                }),
              ),
              Effect.forkIn(ctx.scope),
            );

            yield* Fiber.join(configurationFiber).pipe(
              Effect.timeoutOption(DEFAULT_GENERIC_ACP_STARTUP_REPLAY_WAIT_MS),
            );

            yield* offerRuntimeEvent(input.lifecycleGeneration, {
              type: "session.started",
              ...(yield* makeEventStamp()),
              provider: providerId,
              threadId: input.threadId,
              payload: { resume: started.initializeResult },
            });
            yield* offerRuntimeEvent(input.lifecycleGeneration, {
              type: "session.state.changed",
              ...(yield* makeEventStamp()),
              provider: providerId,
              threadId: input.threadId,
              payload: { state: "ready", reason: `${flavor.displayName} ACP session ready` },
            });
            yield* offerRuntimeEvent(input.lifecycleGeneration, {
              type: "thread.started",
              ...(yield* makeEventStamp()),
              provider: providerId,
              threadId: input.threadId,
              payload: { providerThreadId: started.sessionId },
            });
          }).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Effect.void
                : Effect.ignore(stopSessionInternal(ctx, { awaitTermination: false })),
            ),
          );

          return session;
        }).pipe(Effect.scoped),
      );

    const failTurnAsTimedOut = (ctx: GenericAcpSessionContext, turnId: TurnId, idleMs: number) =>
      Effect.gen(function* () {
        const promptFiber = ctx.activePromptFiber;
        if (ctx.activeTurnId !== turnId) return;
        yield* cancelAgentGatewayTurn(ctx.gatewaySessionLease, turnId);
        if (!clearAcpActiveTurn(ctx, turnId)) return;
        const completedCost = finalizeAcpActiveTurnCost(ctx);
        const idleSeconds = Math.round(idleMs / 1_000);
        const detail = `${flavor.displayName} stopped responding (no activity for ${idleSeconds}s); the turn was timed out.`;
        ctx.turns.push({ id: turnId, items: [{ prompt: turnId, timedOut: true, idleMs }] });
        ctx.session = {
          ...ctx.session,
          status: "error",
          updatedAt: yield* nowIso,
          lastError: detail,
        };
        yield* Effect.logWarning("generic.acp.turn_idle_timeout", {
          provider: providerId,
          threadId: ctx.threadId,
          turnId,
          idleMs,
        });
        yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
          type: "turn.completed",
          ...(yield* makeEventStamp()),
          provider: providerId,
          threadId: ctx.threadId,
          turnId,
          payload: {
            state: "failed",
            stopReason: null,
            errorMessage: detail,
            ...completedCost,
          },
        });
        yield* cancelPromptWithGrace(ctx, promptFiber);
        yield* stopSessionInternal(ctx, {
          exitKind: "error",
          reason: detail,
          awaitTermination: false,
        });
      });

    const startTurn = (
      ctx: GenericAcpSessionContext,
      input: Parameters<GenericAcpAdapterShape["sendTurn"]>[0],
    ) =>
      Effect.gen(function* () {
        if (ctx.sessionConfigReady !== undefined) {
          yield* Deferred.await(ctx.sessionConfigReady);
        }
        if (ctx.stopped) {
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: providerId,
            threadId: input.threadId,
          });
        }
        if (ctx.activeTurnId !== undefined) {
          return yield* new ProviderAdapterValidationError({
            provider: providerId,
            operation: "sendTurn",
            reason: "session-busy",
            issue: `A ${flavor.displayName} turn is already active for this thread.`,
          });
        }

        const turnId = TurnId.makeUnsafe(crypto.randomUUID());
        const turnModel =
          input.modelSelection && input.modelSelection.provider === providerId
            ? input.modelSelection.model
            : ctx.session.model;
        const interactionMode = resolveAcpTurnInteractionMode(input.interactionMode);
        const runtimeMode = ctx.session.runtimeMode;
        if (runtimeMode === "auto") {
          return yield* new ProviderAdapterValidationError({
            provider: providerId,
            operation: "sendTurn",
            issue: "Auto runtime mode is available only to Codex and Claude.",
          });
        }

        yield* runConfigurationAfterReplay({
          runtime: ctx.acp,
          threadId: input.threadId,
          effect: Effect.gen(function* () {
            if (flavor.capabilities.models && turnModel !== undefined) {
              yield* applyGenericAcpModelSelection({
                runtime: ctx.acp,
                provider: providerKind,
                threadId: input.threadId,
                model: turnModel,
              });
            }
            if (flavor.capabilities.modes) {
              yield* applyGenericAcpInteractionMode({
                runtime: ctx.acp,
                flavor,
                provider: providerKind,
                threadId: input.threadId,
                interactionMode,
                runtimeMode,
              });
            }
          }),
        }).pipe(
          Effect.onError((cause) =>
            stopSessionInternal(ctx, {
              exitKind: "error",
              reason: Cause.pretty(cause),
            }),
          ),
        );

        const promptParts: Array<Acp.ContentBlock> = [];
        const promptText = appendFileAttachmentsPromptBlock({
          text: appendProviderReferencesPromptBlock({
            text: input.input?.trim()
              ? withAcpPlanModePrompt({
                  text: input.input.trim(),
                  interactionMode,
                  promptPrefix: defaultPlanModePromptPrefix(flavor),
                })
              : undefined,
            mentions: input.mentions,
          }),
          attachments: input.attachments,
          attachmentsDir: serverConfig.attachmentsDir,
          include: "all-files",
        });
        if (promptText) {
          promptParts.push({ type: "text", text: promptText });
        }
        if (flavor.capabilities.images) {
          promptParts.push(
            ...(yield* loadProviderPromptImageBlocks({
              attachments: input.attachments,
              attachmentsDir: serverConfig.attachmentsDir,
              provider: providerKind,
              method: "session/prompt",
              readFile: fileSystem.readFile,
            })),
          );
        }

        if (promptParts.length === 0) {
          return yield* new ProviderAdapterValidationError({
            provider: providerId,
            operation: "sendTurn",
            issue: "Turn requires non-empty text or supported attachments.",
          });
        }

        const harnessPolicy = takeQooqiHarnessPolicyTextPartForProviderSession(ctx, {
          provider: providerKind,
          scopedGatewayConnectionAvailable: agentGatewayCredentials !== undefined,
        });
        if (harnessPolicy) {
          promptParts.unshift(harnessPolicy);
        }

        if (ctx.stopped) {
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: providerId,
            threadId: input.threadId,
          });
        }

        ctx.activeTurnId = turnId;
        ctx.activeTurnHadAssistantContent = false;
        ctx.activeAssistantItemsWithContent.clear();
        ctx.activeTurnFailedToolDetail = undefined;
        ctx.turnToolCallIds.clear();
        ctx.nestedTaskLifecycleByToolCallId.clear();
        ctx.activeInteractionMode = interactionMode;
        ctx.lastPlanFingerprint = undefined;
        ctx.lastTurnActivityAt = Date.now();
        const { lastError: _lastError, ...sessionWithoutLastError } = ctx.session;
        ctx.session = {
          ...sessionWithoutLastError,
          status: "running",
          activeTurnId: turnId,
          updatedAt: yield* nowIso,
        };

        yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
          type: "turn.started",
          ...(yield* makeEventStamp()),
          provider: providerId,
          threadId: input.threadId,
          turnId,
          payload: turnModel ? { model: turnModel } : {},
        });

        const runPrompt = Effect.suspend(() =>
          ctx.pendingTurnInterrupted || ctx.stopped
            ? Effect.interrupt
            : ctx.acp.prompt({ prompt: promptParts }),
        ).pipe(
          Effect.mapError((error) =>
            mapAcpToAdapterError(providerKind, input.threadId, "session/prompt", error),
          ),
          Effect.matchEffect({
            onFailure: (error) =>
              Effect.gen(function* () {
                yield* waitForQueuedEventsDrained(ctx);
                if (ctx.activeTurnId !== turnId) return;
                yield* cancelAgentGatewayTurn(ctx.gatewaySessionLease, turnId);
                if (!clearAcpActiveTurn(ctx, turnId)) return;
                const completedCost = finalizeAcpActiveTurnCost(ctx);
                ctx.turns.push({ id: turnId, items: [{ prompt: promptParts, error }] });
                const detail = error.message;
                ctx.session = {
                  ...ctx.session,
                  status: "error",
                  updatedAt: yield* nowIso,
                  ...(turnModel ? { model: turnModel } : {}),
                  lastError: detail,
                };
                yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
                  type: "turn.completed",
                  ...(yield* makeEventStamp()),
                  provider: providerId,
                  threadId: input.threadId,
                  turnId,
                  payload: {
                    state: "failed",
                    stopReason: null,
                    errorMessage: detail,
                    ...completedCost,
                  },
                });
                yield* stopSessionInternal(ctx, {
                  exitKind: "error",
                  reason: detail,
                  awaitTermination: false,
                });
              }),
            onSuccess: (result) =>
              Effect.gen(function* () {
                yield* waitForQueuedEventsDrained(ctx);
                const failedToolDetail = ctx.activeTurnFailedToolDetail;
                if (ctx.activeTurnId !== turnId) return;
                yield* cancelAgentGatewayTurn(ctx.gatewaySessionLease, turnId);
                if (!clearAcpActiveTurn(ctx, turnId)) return;
                const completedCost = finalizeAcpActiveTurnCost(ctx);
                ctx.turns.push({ id: turnId, items: [{ prompt: promptParts, result }] });
                const { lastError: _lastErr, ...sessionClean } = ctx.session;
                ctx.session = {
                  ...sessionClean,
                  status: "ready",
                  updatedAt: yield* nowIso,
                  ...(turnModel ? { model: turnModel } : {}),
                };
                const completion = classifyAcpPromptTurnCompletion({
                  stopReason: result.stopReason,
                  ...(failedToolDetail !== undefined ? { failedToolDetail } : {}),
                });
                yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
                  type: "turn.completed",
                  ...(yield* makeEventStamp()),
                  provider: providerId,
                  threadId: input.threadId,
                  turnId,
                  payload: {
                    state: completion.state,
                    stopReason: result.stopReason ?? null,
                    ...(completion.errorMessage !== undefined
                      ? { errorMessage: completion.errorMessage }
                      : {}),
                    ...(result.usage ? { usage: result.usage } : {}),
                    ...completedCost,
                  },
                });
              }),
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              if (!clearAcpActiveTurn(ctx, turnId)) return;
              const completedCost = finalizeAcpActiveTurnCost(ctx);
              ctx.turns.push({ id: turnId, items: [{ prompt: promptParts, interrupted: true }] });
              const { lastError: _lastErr, ...sessionClean } = ctx.session;
              ctx.session = {
                ...sessionClean,
                status: "ready",
                updatedAt: yield* nowIso,
                ...(turnModel ? { model: turnModel } : {}),
              };
              yield* offerRuntimeEvent(ctx.lifecycleGeneration, {
                type: "turn.completed",
                ...(yield* makeEventStamp()),
                provider: providerId,
                threadId: input.threadId,
                turnId,
                payload: {
                  state: "cancelled",
                  stopReason: "cancelled",
                  ...completedCost,
                },
              });
            }),
          ),
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(ctx.scope),
        );
        ctx.activePromptFiber = yield* runPrompt;

        const idleTimeoutMs = turnIdleBudgetMs(deps, defaultIdleTimeoutMs);
        if (Number.isFinite(idleTimeoutMs)) {
          yield* forkAcpAdapterTurnIdleWatchdog({
            context: ctx,
            turnId,
            idleTimeoutMs,
            checkIntervalMs: watchdogIntervalMs,
            onIdleTimeout: (idleMs) => failTurnAsTimedOut(ctx, turnId, idleMs),
          });
        }

        return {
          threadId: input.threadId,
          turnId,
          ...(ctx.session.resumeCursor !== undefined
            ? { resumeCursor: ctx.session.resumeCursor }
            : {}),
        };
      });

    const sendTurn: GenericAcpAdapterShape["sendTurn"] = (input) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(input.threadId);
        if (ctx.turnStarting) {
          return yield* new ProviderAdapterValidationError({
            provider: providerId,
            operation: "sendTurn",
            reason: "session-busy",
            issue: `Another ${flavor.displayName} turn is still starting for this thread.`,
          });
        }
        ctx.turnStarting = true;
        ctx.pendingTurnInterrupted = false;
        return yield* startTurn(ctx, input).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              ctx.turnStarting = false;
            }),
          ),
        );
      });

    const interruptTurn: GenericAcpAdapterShape["interruptTurn"] = (threadId, turnId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        if (shouldIgnoreAcpInterrupt(turnId, ctx.activeTurnId)) {
          return;
        }
        if (!ctx.turnStarting && ctx.activeTurnId === undefined) {
          return;
        }
        const activeTurnId = turnId ?? ctx.activeTurnId;
        if (ctx.turnStarting && ctx.activePromptFiber === undefined) {
          ctx.pendingTurnInterrupted = true;
        }
        yield* withAgentGatewayTurnCancellation(
          ctx.gatewaySessionLease,
          activeTurnId,
          Effect.gen(function* () {
            yield* settleAcpPendingApprovalsAsCancelled(ctx.pendingApprovals);
            yield* settleAcpPendingUserInputsAsEmptyAnswers(ctx.pendingUserInputs);
            const result = yield* cancelPromptWithGrace(ctx, ctx.activePromptFiber);
            if (promptNeedsTeardown(result.prompt)) {
              yield* stopSessionInternal(ctx, {
                exitKind: "graceful",
                reason: `${flavor.displayName} turn cancellation timed out; session stopped.`,
              });
            }
          }),
        );
      });

    const respondToRequest: GenericAcpAdapterShape["respondToRequest"] = (
      threadId,
      requestId,
      decision,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.pendingApprovals.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: providerId,
            method: "session/request_permission",
            detail: `Unknown pending approval request: ${requestId}`,
          });
        }
        yield* Deferred.succeed(pending.decision, decision);
      });

    const respondToUserInput: GenericAcpAdapterShape["respondToUserInput"] = (
      threadId,
      requestId,
      answers,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.pendingUserInputs.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: providerId,
            method: "session/elicitation",
            detail: `Unknown pending user-input request: ${requestId}`,
          });
        }
        yield* Deferred.succeed(pending.answers, answers);
      });

    const readThread: GenericAcpAdapterShape["readThread"] = (threadId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        return { threadId, turns: snapshotProviderTurns(ctx.turns) };
      });

    const rollbackThread: GenericAcpAdapterShape["rollbackThread"] = (threadId, numTurns) =>
      Effect.gen(function* () {
        yield* requireSession(threadId);
        if (!Number.isInteger(numTurns) || numTurns < 1) {
          return yield* new ProviderAdapterValidationError({
            provider: providerId,
            operation: "rollbackThread",
            issue: "numTurns must be an integer >= 1.",
          });
        }
        return yield* new ProviderAdapterValidationError({
          provider: providerId,
          operation: "rollbackThread",
          issue: `${flavor.displayName} does not expose a native rewind cursor; rollback must restart the session with retained transcript context.`,
        });
      });

    const forkThread: NonNullable<GenericAcpAdapterShape["forkThread"]> = (input) =>
      Effect.gen(function* () {
        yield* assertBetaEnabled("forkThread");
        if (!flavor.capabilities.fork) {
          return yield* new ProviderAdapterValidationError({
            provider: providerId,
            operation: "forkThread",
            issue: `${flavor.displayName} does not declare native ACP session/fork support.`,
          });
        }
        const sourceCwd = resolveAcpSessionCwd(input.sourceCwd ?? input.cwd, serverConfig);
        const targetCwd = resolveAcpSessionCwd(input.cwd ?? input.sourceCwd, serverConfig);
        if (!sourceCwd || !targetCwd) {
          return yield* new ProviderAdapterValidationError({
            provider: providerId,
            operation: "forkThread",
            issue: `A source and target cwd are required to fork a ${flavor.displayName} session.`,
          });
        }

        const forkRuntime = (runtime: AcpSessionRuntimeShape) =>
          forkViaAcpRuntime({
            provider: providerId,
            runtime,
            targetCwd,
            unsupportedIssue: `This ${flavor.displayName} ACP version does not advertise session/fork; Qooqi will rebuild the fork from its retained transcript.`,
            requestTimeoutMs,
            timeoutError,
          });

        const activeSource = sessions.get(input.sourceThreadId);
        if (activeSource?.activeTurnId !== undefined) {
          return yield* new ProviderAdapterValidationError({
            provider: providerId,
            operation: "forkThread",
            issue: `The source ${flavor.displayName} session has a turn in flight.`,
          });
        }

        const forked = activeSource
          ? yield* forkRuntime(activeSource.acp)
          : yield* Effect.gen(function* () {
              const sourceSessionId = readAcpResumeSessionId(
                input.sourceResumeCursor,
                GENERIC_ACP_RESUME_VERSION,
              );
              if (!sourceSessionId) {
                return yield* new ProviderAdapterValidationError({
                  provider: providerId,
                  operation: "forkThread",
                  issue: `The source ${flavor.displayName} session has no resumable native cursor.`,
                });
              }
              const spawn = yield* buildSpawnForCwd({ cwd: sourceCwd });
              const runtime = yield* createFlavorRuntime({
                cwd: sourceCwd,
                spawn,
                clientName: "Qooqi Fork",
                resumeSessionId: sourceSessionId,
              });
              yield* runtime.start().pipe(
                Effect.timeoutOption(startupTimeoutMs),
                Effect.flatMap(
                  Option.match({
                    onNone: () => Effect.fail(timeoutError("session/resume")),
                    onSome: Effect.succeed,
                  }),
                ),
              );
              return yield* forkRuntime(runtime);
            }).pipe(Effect.scoped);

        return {
          threadId: input.threadId,
          resumeCursor: {
            schemaVersion: GENERIC_ACP_RESUME_VERSION,
            sessionId: forked.sessionId,
          },
        };
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof ProviderAdapterRequestError ||
          cause instanceof ProviderAdapterProcessError ||
          cause instanceof ProviderAdapterSessionClosedError ||
          cause instanceof ProviderAdapterSessionNotFoundError ||
          cause instanceof ProviderAdapterValidationError
            ? cause
            : mapAcpToAdapterError(providerKind, input.sourceThreadId, "session/fork", cause),
        ),
      );

    const stopSession: GenericAcpAdapterShape["stopSession"] = (threadId) =>
      withThreadLock(
        threadId,
        Effect.gen(function* () {
          const ctx = sessions.get(threadId);
          if (ctx !== undefined && !ctx.stopped) {
            yield* stopSessionInternal(ctx);
            return;
          }
          if (sessionTeardownGate.isPending(threadId)) {
            yield* sessionTeardownGate.awaitPending(threadId);
          }
        }),
      );

    const listSessions: GenericAcpAdapterShape["listSessions"] = () =>
      Effect.sync(() => Array.from(sessions.values(), (ctx) => ({ ...ctx.session })));

    const hasSession: GenericAcpAdapterShape["hasSession"] = (threadId) =>
      Effect.sync(() => {
        const ctx = sessions.get(threadId);
        return ctx !== undefined && !ctx.stopped;
      });

    const getComposerCapabilities: NonNullable<
      GenericAcpAdapterShape["getComposerCapabilities"]
    > = () =>
      Effect.succeed({
        provider: providerKind,
        supportsSkillMentions: false,
        supportsSkillDiscovery: false,
        supportsNativeSlashCommandDiscovery: flavor.capabilities.commands !== false,
        supportsPluginMentions: false,
        supportsPluginDiscovery: false,
        supportsRuntimeModelList: flavor.capabilities.models,
        supportsThreadCompaction: false,
        supportsThreadImport: false,
      } satisfies ProviderComposerCapabilities);

    const listModels: NonNullable<GenericAcpAdapterShape["listModels"]> = (input) =>
      discoveryLock.withPermits(1)(
        Effect.gen(function* () {
          yield* assertBetaEnabled("listModels");
          const cwd = resolveAcpSessionCwd(input.cwd, serverConfig);
          if (!cwd) {
            return yield* new ProviderAdapterValidationError({
              provider: providerId,
              operation: "listModels",
              issue: "cwd is required and no server cwd fallback is available.",
            });
          }
          const spawn = yield* buildSpawnForCwd({
            cwd,
            binaryPath: input.binaryPath,
            environment: input.environment,
          });
          const key = discoveryCacheKey({
            flavorId: flavor.id,
            command: spawn.command,
            cwd,
            instanceId: input.instanceId,
          });
          const cached = modelDiscoveryCache.get(key);
          if (cached && cached.expiresAt > Date.now()) {
            return { ...cached.result, cached: true };
          }
          const runtime = yield* createFlavorRuntime({
            cwd,
            spawn,
            clientName: "Qooqi Model Discovery",
          });
          yield* runtime.start();
          const result = yield* discoverGenericAcpModels(flavor, runtime);
          setAcpDiscoveryCacheEntry(modelDiscoveryCache, key, {
            expiresAt: Date.now() + DEFAULT_GENERIC_ACP_DISCOVERY_CACHE_MS,
            result,
          });
          return result;
        }).pipe(
          Effect.scoped,
          Effect.mapError((cause) =>
            cause instanceof ProviderAdapterRequestError ||
            cause instanceof ProviderAdapterProcessError ||
            cause instanceof ProviderAdapterSessionClosedError ||
            cause instanceof ProviderAdapterSessionNotFoundError ||
            cause instanceof ProviderAdapterValidationError
              ? cause
              : mapAcpToAdapterError(
                  providerKind,
                  ThreadId.makeUnsafe(`${flavor.id}-model-discovery`),
                  "model/list",
                  cause,
                ),
          ),
          Effect.timeoutOption(requestTimeoutMs),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(timeoutError("model/list")),
              onSome: Effect.succeed,
            }),
          ),
        ),
      );

    const listCommands: NonNullable<GenericAcpAdapterShape["listCommands"]> = (input) =>
      discoveryLock.withPermits(1)(
        Effect.gen(function* () {
          yield* assertBetaEnabled("listCommands");
          const cwd = resolveAcpSessionCwd(input.cwd, serverConfig);
          if (!cwd) {
            return yield* new ProviderAdapterValidationError({
              provider: providerId,
              operation: "listCommands",
              issue: "cwd is required and no server cwd fallback is available.",
            });
          }
          const spawn = yield* buildSpawnForCwd({
            cwd,
            binaryPath: input.binaryPath,
            environment: input.environment,
          });
          const key = discoveryCacheKey({
            flavorId: flavor.id,
            command: spawn.command,
            cwd,
            instanceId: input.instanceId,
          });
          const cached = commandDiscoveryCache.get(key);
          if (input.forceReload !== true && cached && cached.expiresAt > Date.now()) {
            return { ...cached.result, cached: true };
          }
          const runtime = yield* createFlavorRuntime({
            cwd,
            spawn,
            clientName: "Qooqi Command Discovery",
          });
          yield* runtime.start();
          const commands = yield* runtime.getAvailableCommands;
          const result: ProviderListCommandsResult = {
            commands: commands.map((command) =>
              command.description
                ? { name: command.name, description: command.description }
                : { name: command.name },
            ),
            source: `${flavor.id}-acp`,
            cached: false,
          };
          setAcpDiscoveryCacheEntry(commandDiscoveryCache, key, {
            expiresAt: Date.now() + DEFAULT_GENERIC_ACP_DISCOVERY_CACHE_MS,
            result,
          });
          return result;
        }).pipe(
          Effect.scoped,
          Effect.mapError((cause) =>
            cause instanceof ProviderAdapterRequestError ||
            cause instanceof ProviderAdapterProcessError ||
            cause instanceof ProviderAdapterSessionClosedError ||
            cause instanceof ProviderAdapterSessionNotFoundError ||
            cause instanceof ProviderAdapterValidationError
              ? cause
              : mapAcpToAdapterError(
                  providerKind,
                  ThreadId.makeUnsafe(`${flavor.id}-command-discovery`),
                  "command/list",
                  cause,
                ),
          ),
          Effect.timeoutOption(requestTimeoutMs),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(timeoutError("command/list")),
              onSome: Effect.succeed,
            }),
          ),
        ),
      );

    const stopAll = () => settleConcurrentTeardowns(sessions.values(), stopSessionInternal);

    yield* Effect.addFinalizer(() =>
      stopAll().pipe(
        Effect.tap(() => PubSub.shutdown(runtimeEventPubSub)),
        Effect.tap(() => managedNativeEventLogger?.close() ?? Effect.void),
      ),
    );

    const streamEvents = Stream.fromPubSub(runtimeEventPubSub);

    const capabilities: ProviderAdapterCapabilities = {
      sessionModelSwitch: flavor.capabilities.models ? "in-session" : "restart-session",
      conversationRollback: "restart-session",
      ...(flavor.capabilities.models ? { supportsRuntimeModelList: true } : {}),
      ...(flavor.capabilities.commands !== false
        ? { supportsNativeSlashCommandDiscovery: true }
        : {}),
    };

    return {
      provider: providerId,
      flavor,
      capabilities,
      startSession,
      sendTurn,
      interruptTurn,
      readThread,
      rollbackThread,
      ...(flavor.capabilities.fork ? { forkThread } : {}),
      respondToRequest,
      respondToUserInput,
      stopSession,
      listSessions,
      getComposerCapabilities,
      ...(flavor.capabilities.models ? { listModels } : {}),
      ...(flavor.capabilities.commands !== false ? { listCommands } : {}),
      hasSession,
      stopAll,
      streamEvents,
    } satisfies GenericAcpAdapterShape;
  });
}

/** Effect Layer factory binding a declarative ACP flavor adapter to a ServiceMap tag. */
export function makeGenericAcpAdapterLayer<Id>(
  serviceTag: ServiceMap.Service<Id, GenericAcpAdapterShape>,
  flavor: AcpFlavorDefinition | AcpFlavorDefinitionInput,
  deps?: GenericAcpAdapterDeps,
) {
  return Layer.effect(serviceTag, makeGenericAcpAdapter(flavor, deps));
}
