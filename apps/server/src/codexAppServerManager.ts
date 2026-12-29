import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import {
  EventId,
  ThreadId,
  TurnId,
  type ApprovalRequestId,
  type ProviderApprovalDecision,
  type ProviderComposerCapabilities,
  type ProviderEvent,
  type ProviderForkThreadResult,
  type ProviderListModelsResult,
  type ProviderListPluginsResult,
  type ProviderListSkillsResult,
  type ProviderReadPluginResult,
  type ProviderSession,
  type ProviderStartReviewInput,
  type ProviderTurnStartResult,
  type ProviderUserInputAnswers,
  type ServerVoiceTranscriptionInput,
  type ServerVoiceTranscriptionResult,
} from "@qooqi/contracts";
import { Effect, Semaphore, ServiceMap } from "effect";

import {
  buildCodexMcpConfigToml,
  buildCodexMcpThreadConfig,
  QOOQI_AGENT_GATEWAY_TOKEN_ENV,
} from "./agentGateway/mcpInjection.ts";
import type {
  AgentGatewayCapabilityInput,
  AgentGatewaySessionLease,
} from "./agentGateway/sessionLease.ts";
import { createCodexAppServerDiscovery } from "./codexAppServerDiscovery.ts";
import {
  buildCodexInitializeParams,
  buildCodexThreadOpenRequest,
  CODEX_DISCOVERY_SESSION_IDLE_MS,
  CodexSessionAuthInvalidatedError,
  codexAuthFingerprintForOptions,
  codexProcessEnvInputForOptions,
  formatCodexThreadResumeError,
  historicalOpenTerminalError,
  isRecoverableThreadResumeError,
  mapCodexRuntimeMode,
  normalizeCodexDiscoveryOptions,
  normalizeCodexModelSlug,
  readCodexAccountSnapshot,
  readCodexProviderOptions,
  readObject,
  readResumeCursorThreadId,
  readResumeThreadId,
  readString,
  resolveCodexModelForAccount,
  resolveCodexThreadOpenMinimumVersion,
  shouldWarnCodexFreshStartWithoutResume,
  spawnCodexAppServer,
  withCodexPendingSettleDeadline,
  type CodexAppServerManagerEvents,
  type CodexAppServerSendTurnInput,
  type CodexAppServerStartSessionInput,
  type CodexDiscoveryOptions,
  type CodexPluginListInput,
  type CodexPluginReadInput,
  type CodexSessionContext,
  type CodexSessionInspection,
  type CodexSkillListInput,
  type CodexThreadSnapshot,
  type CodexVoiceTranscriptionAuthContext,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type PendingApprovalRequest,
} from "./codexAppServerHelpers.ts";
import { createCodexAppServerProtocol } from "./codexAppServerProtocol.ts";
import { createCodexAppServerThreadOps } from "./codexAppServerThreadOps.ts";
import { CodexJsonlFramer, CodexJsonlWriter } from "./codexAppServerTransport.ts";
import { assertSupportedCodexCliVersion } from "./codexCliVersionGate.ts";
import { CodexSessionStartError } from "./codexErrorClassification.ts";
import {
  buildCodexProcessLaunchContext,
  codexBackgroundCompactionArgs,
  CodexPreparedHomeFileSnapshotError,
  prepareCodexAuthTracking,
  readCodexAuthFingerprintAsync,
  readCodexPreparedAuthTrackingFingerprint,
} from "./codexProcessEnv.ts";
import { startEventLoopDeadline } from "./eventLoopDeadline.ts";
import { createLogger } from "./logger.ts";
import type { ProviderAdapterForkThreadInput } from "./provider/Services/ProviderAdapter.ts";
import { compareCodexCliVersions } from "./provider/codexCliVersion.ts";
import { listCodexEagerComputerTools } from "./provider/codexComputerTools.ts";
import type { stageCodexImportRollout } from "./provider/codexImportRollout.ts";
import {
  teardownChildProcessTree,
  teardownProviderProcessTree,
} from "./provider/supervisedProcessTeardown.ts";
import { providerProcessPriorityEnabled } from "./providerProcessPriority.ts";
import { resolveScratchWorkspaceCwd } from "./scratchWorkspaces.ts";

export {
  CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
  CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
  CodexSessionAuthInvalidatedError,
  CodexSteerRejectedError,
  buildCodexCollaborationMode,
  buildCodexThreadOpenRequest,
  classifyCodexStderrLine,
  formatCodexThreadResumeError,
  isRecoverableThreadResumeError,
  isUnsupportedCodexMethodError,
  normalizeCodexModelSlug,
  parseCodexUserInputQuestions,
  readCodexAccountSnapshot,
  readResumeCursorThreadId,
  resolveCodexModelForAccount,
  resolveCodexThreadOpenMinimumVersion,
  shouldWarnCodexFreshStartWithoutResume,
} from "./codexAppServerHelpers.ts";

export type {
  CodexAppServerManagerEvents,
  CodexAppServerSendTurnInput,
  CodexAppServerStartSessionInput,
  CodexSessionInspection,
  CodexThreadSnapshot,
  CodexThreadTurnSnapshot,
} from "./codexAppServerHelpers.ts";

export { __codexCliVersionGateTesting } from "./codexCliVersionGate.ts";

const log = createLogger("codex");

export class CodexAppServerManager extends EventEmitter<CodexAppServerManagerEvents> {
  private readonly sessions = new Map<ThreadId, CodexSessionContext>();
  private readonly previouslyBoundThreadIds = new Set<ThreadId>();
  private readonly discoverySessions = new Map<string, CodexSessionContext>();
  private discoveryShutdown = new AbortController();
  private readonly discoverySessionStartups = new Map<string, Promise<CodexSessionContext>>();

  private runPromise: (effect: Effect.Effect<unknown, never>) => Promise<unknown>;
  private readonly qooqiSkillsDir: string | undefined;
  private readonly agentGatewayMcp:
    | {
        readonly endpointUrl: () => string;
        readonly acquireSessionLease: (
          threadId: ThreadId,
          capabilityInput?: AgentGatewayCapabilityInput,
        ) => AgentGatewaySessionLease;
      }
    | undefined;
  private readonly spawnAppServer: typeof spawnCodexAppServer;
  private readonly teardownProcessTree: typeof teardownProviderProcessTree;
  private readonly taskCompleteFallbackGraceMs: number;
  private readonly discoverySessionIdleMs: number;
  private readonly authRevalidationTimeoutMs: number;
  // Native fs promises cannot be cancelled, so keep permits until they settle; stay below libuv's four-worker pool so auth reads cannot fill it.
  private readonly authReadSlots = Semaphore.makeUnsafe(2);

  private readonly discovery: ReturnType<typeof createCodexAppServerDiscovery>;
  private readonly protocol: ReturnType<typeof createCodexAppServerProtocol>;
  private readonly threadOps: ReturnType<typeof createCodexAppServerThreadOps>;

  constructor(
    services?: ServiceMap.ServiceMap<never>,
    options?: {
      readonly qooqiSkillsDir?: string;
      readonly agentGatewayMcp?: {
        readonly endpointUrl: () => string;
        readonly acquireSessionLease: (
          threadId: ThreadId,
          capabilityInput?: AgentGatewayCapabilityInput,
        ) => AgentGatewaySessionLease;
      };
      readonly spawnAppServer?: typeof spawnCodexAppServer;
      readonly teardownProcessTree?: typeof teardownProviderProcessTree;
      readonly taskCompleteFallbackGraceMs?: number;
      readonly discoverySessionIdleMs?: number;
      readonly authRevalidationTimeoutMs?: number;
    },
  ) {
    super();
    this.runPromise = services ? Effect.runPromiseWith(services) : Effect.runPromise;
    this.qooqiSkillsDir = options?.qooqiSkillsDir;
    this.agentGatewayMcp = options?.agentGatewayMcp;
    this.spawnAppServer = options?.spawnAppServer ?? spawnCodexAppServer;
    this.teardownProcessTree = options?.teardownProcessTree ?? teardownProviderProcessTree;
    this.taskCompleteFallbackGraceMs = Math.max(0, options?.taskCompleteFallbackGraceMs ?? 750);
    this.discoverySessionIdleMs = Math.max(
      0,
      options?.discoverySessionIdleMs ?? CODEX_DISCOVERY_SESSION_IDLE_MS,
    );
    this.authRevalidationTimeoutMs = Math.max(1, options?.authRevalidationTimeoutMs ?? 5_000);

    this.protocol = createCodexAppServerProtocol({
      sessions: this.sessions,
      discoverySessions: this.discoverySessions,
      previouslyBoundThreadIds: this.previouslyBoundThreadIds,
      taskCompleteFallbackGraceMs: this.taskCompleteFallbackGraceMs,
      emitEvent: (event) => this.emitEvent(event),
      emitLifecycleEvent: (context, method, message) =>
        this.emitLifecycleEvent(context, method, message),
      emitErrorEvent: (context, method, message) => this.emitErrorEvent(context, method, message),
      updateSession: (context, updates) => this.updateSession(context, updates),
      isContextAuthCurrent: (context) => this.isContextAuthCurrent(context),
      assertContextAuthCurrent: (context) => this.assertContextAuthCurrent(context),
      isContextRoutable: (context) => this.isContextRoutable(context),
      stopSessionContext: (...args) => this.stopSessionContext(...args),
      stopDiscoverySessionContext: (...args) => this.stopDiscoverySessionContext(...args),
      settlePendingHumanRequests: (...args) => this.settlePendingHumanRequests(...args),
      resolveApprovalRequest: (...args) => this.resolveApprovalRequest(...args),
      retireGatewayTurn: (...args) => this.retireGatewayTurn(...args),
      restartDiscoverySessionIdleTimer: (...args) => this.restartDiscoverySessionIdleTimer(...args),
      clearTaskCompleteFallback: (...args) => this.clearTaskCompleteFallback(...args),
      settleTrackedReview: (...args) => this.settleTrackedReview(...args),
      handleTransportFailure: (...args) => this.handleTransportFailure(...args),
      handleStdoutLine: (...args) => this.handleStdoutLine(...args),
      handleServerNotification: (...args) => this.handleServerNotification(...args),
      handleServerRequest: (...args) => this.handleServerRequest(...args),
      handleResponse: (...args) => this.handleResponse(...args),
      sendRequest: (...args) => this.sendRequest(...args),
      writeMessage: (...args) => this.writeMessage(...args),
    });

    this.discovery = createCodexAppServerDiscovery({
      sessions: this.sessions,
      discoverySessions: this.discoverySessions,
      discoverySessionStartups: this.discoverySessionStartups,
      discoverySessionIdleMs: this.discoverySessionIdleMs,
      getDiscoveryShutdownSignal: () => this.discoveryShutdown.signal,
      spawnAppServer: (...args) => this.spawnAppServer(...args),
      assertSupportedCodexCliVersion: (...args) => this.assertSupportedCodexCliVersion(...args),
      buildSessionProcessEnv: (...args) => this.buildSessionProcessEnv(...args),
      registerQooqiSkillsRoot: (...args) => this.registerQooqiSkillsRoot(...args),
      teardownContextProcess: (...args) => this.teardownContextProcess(...args),
      rejectPendingRequests: (...args) => this.rejectPendingRequests(...args),
      attachProcessListeners: (...args) => this.attachProcessListeners(...args),
      sendRequest: (...args) => this.sendRequest(...args),
      writeMessage: (...args) => this.writeMessage(...args),
      updateSession: (...args) => this.updateSession(...args),
      requireSession: (...args) => this.requireSession(...args),
      isContextAuthCurrent: (...args) => this.isContextAuthCurrent(...args),
      assertContextAuthCurrent: (...args) => this.assertContextAuthCurrent(...args),
      assertDiscoveryAuthMatchesRequest: (...args) =>
        this.assertDiscoveryAuthMatchesRequest(...args),
      assertDiscoveryRequestAuthCurrent: (...args) =>
        this.assertDiscoveryRequestAuthCurrent(...args),
      isContextInitializedAndRoutable: (...args) => this.isContextInitializedAndRoutable(...args),
      resolveContextForDiscovery: (...args) => this.resolveContextForDiscovery(...args),
      resolveVoiceTranscriptionAuth: (...args) => this.resolveVoiceTranscriptionAuth(...args),
      loadVoiceTranscriptionAuth: (...args) => this.loadVoiceTranscriptionAuth(...args),
      getOrCreateDiscoverySession: (...args) => this.getOrCreateDiscoverySession(...args),
      createDiscoverySession: (...args) => this.createDiscoverySession(...args),
      scheduleDiscoverySessionIdleStop: (...args) => this.scheduleDiscoverySessionIdleStop(...args),
      stopDiscoverySession: (...args) => this.stopDiscoverySession(...args),
      stopDiscoverySessionContext: (...args) => this.stopDiscoverySessionContext(...args),
    });

    this.threadOps = createCodexAppServerThreadOps({
      sessions: this.sessions,
      runPromise: this.runPromise,
      ...(this.agentGatewayMcp ? { agentGatewayMcp: this.agentGatewayMcp } : {}),
      spawnAppServer: (...args) => this.spawnAppServer(...args),
      requireSession: (...args) => this.requireSession(...args),
      stopSession: (...args) => this.stopSession(...args),
      stopSessionContext: (...args) => this.stopSessionContext(...args),
      assertSupportedCodexCliVersion: (...args) => this.assertSupportedCodexCliVersion(...args),
      buildSessionProcessEnv: (...args) => this.buildSessionProcessEnv(...args),
      gatewayThreadConfig: (...args) => this.gatewayThreadConfig(...args),
      registerQooqiSkillsRoot: (...args) => this.registerQooqiSkillsRoot(...args),
      attachProcessListeners: (...args) => this.attachProcessListeners(...args),
      assertContextAuthCurrent: (...args) => this.assertContextAuthCurrent(...args),
      markSessionReadyAfterThreadOpen: (...args) => this.markSessionReadyAfterThreadOpen(...args),
      sendThreadOpenRequest: (...args) => this.sendThreadOpenRequest(...args),
      sendRequest: (...args) => this.sendRequest(...args),
      writeMessage: (...args) => this.writeMessage(...args),
      updateSession: (...args) => this.updateSession(...args),
      emitEvent: (...args) => this.emitEvent(...args),
      emitLifecycleEvent: (...args) => this.emitLifecycleEvent(...args),
      emitErrorEvent: (...args) => this.emitErrorEvent(...args),
      handleServerNotification: (...args) => this.handleServerNotification(...args),
      clearTaskCompleteFallback: (...args) => this.clearTaskCompleteFallback(...args),
      settleTrackedReview: (...args) => this.settleTrackedReview(...args),
      getOrCreateDiscoverySession: (...args) => this.getOrCreateDiscoverySession(...args),
      resolveContextForDiscovery: (...args) => this.resolveContextForDiscovery(...args),
      createDiscoverySession: (...args) => this.createDiscoverySession(...args),
      stopDiscoverySession: (...args) => this.stopDiscoverySession(...args),
      resolveApprovalRequest: (...args) => this.resolveApprovalRequest(...args),
      hasPendingHumanRequests: (...args) => this.hasPendingHumanRequests(...args),
      settlePendingHumanRequests: (...args) => this.settlePendingHumanRequests(...args),
      sendTurn: (...args) => this.sendTurn(...args),
      interruptTurn: (...args) => this.interruptTurn(...args),
      isTurnActive: (...args) => this.isTurnActive(...args),
      readThread: (...args) => this.readThread(...args),
      readPublishedImportTurns: (...args) => this.readPublishedImportTurns(...args),
    });
  }

  /** Codex deep-merges MCP tables: never mix a connector with the user's server. */
  private async gatewayThreadConfig(
    context: CodexSessionContext,
    connection: AgentGatewaySessionLease["connection"],
  ): Promise<ReturnType<typeof buildCodexMcpThreadConfig>> {
    if (!connection.connectors?.length) return buildCodexMcpThreadConfig(connection);
    let configured: Record<string, unknown>;
    try {
      const response = readObject(
        await this.sendRequest(context, "config/read", {
          includeLayers: false,
          cwd: context.session.cwd,
        }),
      );
      const config = readObject(response, "config");
      if (!config) throw new Error("Missing Codex configuration.");
      configured = readObject(config, "mcp_servers") ?? {};
    } catch {
      // Do not guess a free namespace or log raw config errors, which can contain secrets.
      log.warn(
        "Codex connector configuration could not be checked; connectors omitted for this session",
      );
      return buildCodexMcpThreadConfig({ ...connection, connectors: [] });
    }
    const connectors = connection.connectors.filter((connector) => {
      if (!Object.hasOwn(configured, connector.name)) return true;
      log.warn("Codex connector name is already configured; preserving the user's MCP server", {
        server: connector.name,
      });
      return false;
    });
    return buildCodexMcpThreadConfig({ ...connection, connectors });
  }

  private async buildSessionProcessEnv(
    codexOptions: CodexDiscoveryOptions | undefined,
    expectedCodexContinuationGeneration = codexOptions?.expectedCodexContinuationGeneration,
  ) {
    const processEnvInput = {
      ...codexProcessEnvInputForOptions(codexOptions),
      ...(expectedCodexContinuationGeneration
        ? { expectedSharedContinuationGeneration: expectedCodexContinuationGeneration }
        : {}),
      ...(this.agentGatewayMcp
        ? {
            appendConfigToml: buildCodexMcpConfigToml(this.agentGatewayMcp.endpointUrl(), "thread"),
          }
        : {}),
    };
    const processLaunch = await buildCodexProcessLaunchContext(processEnvInput);
    const env = processLaunch.env;
    delete env[QOOQI_AGENT_GATEWAY_TOKEN_ENV];
    return {
      env,
      authTracking: processLaunch.authTracking,
      authFingerprint: processLaunch.authFingerprint,
    };
  }

  // Verified live: skill items with paths outside known roots are silently ignored by codex app-server, so this registration is required.
  private async registerQooqiSkillsRoot(context: CodexSessionContext): Promise<void> {
    if (!this.qooqiSkillsDir) {
      return;
    }
    try {
      await this.sendRequest(context, "skills/extraRoots/set", {
        extraRoots: [this.qooqiSkillsDir],
      });
    } catch (error) {
      if (!this.isContextRoutable(context)) throw error;
      log.warn("skills/extraRoots/set unavailable", { error });
    }
  }

  async startSession(input: CodexAppServerStartSessionInput): Promise<ProviderSession> {
    if (input.agentGatewayCapabilityInput === undefined) {
      throw new Error(
        "Codex session start requires an explicit agentGatewayCapabilityInput. Pass AGENT_GATEWAY_NO_CAPABILITIES when the session leases no gateway capabilities.",
      );
    }
    const threadId = input.threadId;
    const now = new Date().toISOString();
    let context: CodexSessionContext | undefined;
    let gatewaySessionLease: AgentGatewaySessionLease | undefined;
    let previousSessionStopped = false;

    if (input.resumeCursor !== undefined && !input.expectedCodexContinuationGeneration) {
      throw new Error("Codex native resume requires a verified continuation source generation.");
    }

    try {
      const existing = this.sessions.get(threadId);
      if (existing) {
        await this.stopSession(threadId);
      }
      previousSessionStopped = true;

      const resolvedCwd = await resolveScratchWorkspaceCwd(threadId, input.cwd);

      const session: ProviderSession = {
        provider: "codex",
        ...(input.backgroundCompactionEnabled ? { backgroundCompactionEnabled: true } : {}),
        ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
        status: "connecting",
        runtimeMode: input.runtimeMode,
        model: normalizeCodexModelSlug(input.model),
        cwd: resolvedCwd,
        threadId,
        createdAt: now,
        updatedAt: now,
      };

      const resumeThreadId = readResumeThreadId(input);
      const forkSourceThreadId = readResumeCursorThreadId(input.forkSourceResumeCursor);
      const threadOpenMethodForVersion = forkSourceThreadId
        ? "thread/fork"
        : resumeThreadId
          ? "thread/resume"
          : "thread/start";
      const minimumVersion = resolveCodexThreadOpenMinimumVersion({
        runtimeMode: input.runtimeMode,
        threadOpenMethod: threadOpenMethodForVersion,
      });

      const codexOptions = readCodexProviderOptions(input);
      const normalizedCodexOptions = normalizeCodexDiscoveryOptions({
        ...codexOptions,
        ...(input.codexImportHome ? { codexImportHome: input.codexImportHome } : {}),
      });
      const codexBinaryPath = codexOptions.binaryPath ?? "codex";
      const codexHomePath = codexOptions.homePath;
      const codexShadowHomePath = codexOptions.shadowHomePath;
      const codexAccountId = codexOptions.accountId;
      const codexEnvironment = codexOptions.environment;
      const cliVersion = await this.assertSupportedCodexCliVersion({
        binaryPath: codexBinaryPath,
        cwd: resolvedCwd,
        ...(minimumVersion
          ? {
              minimumVersion,
              minimumVersionRequirement:
                threadOpenMethodForVersion === "thread/start"
                  ? "Auto mode"
                  : "Codex thread resume and fork",
            }
          : {}),
        ...(codexHomePath ? { homePath: codexHomePath } : {}),
        ...(codexShadowHomePath ? { shadowHomePath: codexShadowHomePath } : {}),
        ...(codexAccountId ? { accountId: codexAccountId } : {}),
        ...(codexEnvironment ? { environment: codexEnvironment } : {}),
        ...(input.codexImportHome ? { codexImportHome: input.codexImportHome } : {}),
        ...(input.expectedCodexContinuationGeneration
          ? { expectedSharedContinuationGeneration: input.expectedCodexContinuationGeneration }
          : {}),
      });
      gatewaySessionLease = this.agentGatewayMcp?.acquireSessionLease(
        threadId,
        input.agentGatewayCapabilityInput,
      );
      const processLaunch = await this.buildSessionProcessEnv(
        normalizedCodexOptions,
        input.expectedCodexContinuationGeneration,
      );
      const launchAuthFingerprint = processLaunch.authFingerprint;
      const child = this.spawnAppServer({
        compactionArgs: input.backgroundCompactionEnabled
          ? codexBackgroundCompactionArgs(
              cliVersion,
              processLaunch.authTracking.sourceConfigSnapshot,
            )
          : [],
        lowerPriority: (await this.runPromise(providerProcessPriorityEnabled)) as boolean,
        binaryPath: codexBinaryPath,
        cwd: resolvedCwd,
        env: processLaunch.env,
      });

      context = {
        autoApproveQooqiTools: input.autoApproveQooqiTools === true,
        ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
        enableComputerControl:
          gatewaySessionLease !== undefined &&
          input.agentGatewayCapabilityInput.enableComputerControl === true,
        eagerComputerTools:
          cliVersion !== undefined &&
          compareCodexCliVersions(cliVersion, "0.172.0") >= 0 &&
          (input.runtimeMode === "approval-required" || input.runtimeMode === "full-access"),
        ...(gatewaySessionLease ? { gatewaySessionLease } : {}),
        session,
        ...(input.lifecycleGeneration !== undefined
          ? { lifecycleGeneration: input.lifecycleGeneration }
          : {}),
        account: {
          type: "unknown",
          planType: null,
          sparkEnabled: true,
        },
        child,
        stdoutFramer: new CodexJsonlFramer(),
        stdinWriter: new CodexJsonlWriter(child.stdin),
        pending: new Map(),
        pendingApprovals: new Map(),
        pendingUserInputs: new Map(),
        collabReceiverTurns: new Map(),
        collabReceiverParents: new Map(),
        reviewTurnIds: new Set(),
        nextRequestId: 1,
        stopping: false,
        sessionAttemptId: randomUUID(),
        authTracking: processLaunch.authTracking,
        authFingerprint: launchAuthFingerprint,
        ...(input.additionalDirectories?.length
          ? { additionalDirectories: [...input.additionalDirectories] }
          : {}),
        ...(normalizedCodexOptions ? { codexOptions: normalizedCodexOptions } : {}),
      };

      this.sessions.set(threadId, context);
      this.attachProcessListeners(context);

      this.emitLifecycleEvent(context, "session/connecting", "Starting codex app-server");

      await this.sendRequest(context, "initialize", buildCodexInitializeParams());
      this.assertContextAuthCurrent(context);

      await this.writeMessage(context, { method: "initialized" });

      const initializedContext = context;
      const [dynamicTools, gatewayConfig] = await Promise.all([
        threadOpenMethodForVersion === "thread/start" &&
        context.enableComputerControl &&
        context.eagerComputerTools &&
        gatewaySessionLease
          ? listCodexEagerComputerTools(gatewaySessionLease.connection).catch(() => undefined)
          : undefined,
        gatewaySessionLease
          ? this.gatewayThreadConfig(context, gatewaySessionLease.connection)
          : undefined,
        this.registerQooqiSkillsRoot(context),
        this.sendRequest(context, "account/read", {}).then(
          (accountReadResponse) => {
            log.info("account/read response", { accountReadResponse });
            initializedContext.account = readCodexAccountSnapshot(accountReadResponse);
            log.info("subscription status", {
              type: initializedContext.account.type,
              planType: initializedContext.account.planType,
              sparkEnabled: initializedContext.account.sparkEnabled,
            });
          },
          (error) => {
            if (!this.isContextRoutable(initializedContext)) throw error;
            log.warn("account/read failed", { error });
          },
        ),
      ]);

      const normalizedModel = resolveCodexModelForAccount(
        normalizeCodexModelSlug(input.model),
        context.account,
      );
      const sessionOverrides = {
        ...(gatewayConfig ? { config: gatewayConfig } : {}),
        model: normalizedModel ?? null,
        ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
        cwd: resolvedCwd,
        ...mapCodexRuntimeMode(input.runtimeMode ?? "full-access"),
      };

      const threadOpenRequest = buildCodexThreadOpenRequest({
        ...(forkSourceThreadId ? { forkSourceThreadId } : {}),
        ...(resumeThreadId ? { resumeThreadId } : {}),
        sessionOverrides,
        ...(dynamicTools ? { dynamicTools } : {}),
      });
      const previouslyBound =
        this.previouslyBoundThreadIds.has(threadId) || input.resumeCursor !== undefined;
      if (
        shouldWarnCodexFreshStartWithoutResume({
          threadOpenMethod: threadOpenRequest.method,
          previouslyBound,
        })
      ) {
        this.emitLifecycleEvent(
          context,
          "session/threadStartWithoutResume",
          "Starting a new Codex thread for a Qooqi thread that previously had a provider binding.",
        );
        await Effect.logWarning(
          "codex app-server starting a fresh thread for a previously bound Qooqi thread",
          {
            threadId,
            threadOpenMethod: "thread/start",
            resumeThreadId: resumeThreadId ?? null,
          },
        ).pipe(this.runPromise);
      }
      this.emitLifecycleEvent(
        context,
        "session/threadOpenRequested",
        threadOpenRequest.method === "thread/fork"
          ? `Forking Codex thread ${forkSourceThreadId}.`
          : threadOpenRequest.method === "thread/resume"
            ? `Attempting to resume thread ${resumeThreadId}.`
            : "Starting a new Codex thread.",
      );
      await Effect.logInfo("codex app-server opening thread", {
        threadId,
        threadOpenMethod: threadOpenRequest.method,
        requestedRuntimeMode: input.runtimeMode,
        requestedModel: normalizedModel ?? null,
        requestedCwd: resolvedCwd,
        resumeThreadId: resumeThreadId ?? null,
        forkSourceThreadId: forkSourceThreadId ?? null,
      }).pipe(this.runPromise);

      let threadOpenMethod = threadOpenRequest.method;
      let threadOpenResponse: unknown;
      try {
        threadOpenResponse = await this.sendThreadOpenRequest(
          context,
          threadOpenRequest.method,
          threadOpenRequest.params,
        );
      } catch (error) {
        if (context.terminalFailure) {
          throw context.terminalFailure.error;
        }
        const recoverableResumeFailure =
          threadOpenRequest.method === "thread/resume" && isRecoverableThreadResumeError(error);
        if (!recoverableResumeFailure) {
          const threadOpenError =
            threadOpenRequest.method === "thread/resume" && resumeThreadId
              ? formatCodexThreadResumeError(error, resumeThreadId)
              : error instanceof Error
                ? error
                : new Error(String(error));
          this.emitErrorEvent(
            context,
            threadOpenRequest.method === "thread/fork"
              ? "session/threadForkFailed"
              : threadOpenRequest.method === "thread/resume"
                ? "session/threadResumeFailed"
                : "session/threadStartFailed",
            threadOpenError.message,
          );
          await Effect.logWarning(`codex app-server ${threadOpenRequest.method} failed`, {
            threadId,
            requestedRuntimeMode: input.runtimeMode,
            resumeThreadId: resumeThreadId ?? null,
            forkSourceThreadId: forkSourceThreadId ?? null,
            recoverable: false,
            cause: threadOpenError.message,
          }).pipe(this.runPromise);
          throw threadOpenError;
        }

        threadOpenMethod = "thread/start";
        this.emitLifecycleEvent(
          context,
          "session/threadResumeFallback",
          `Could not resume thread ${resumeThreadId}; started a new thread instead.`,
        );
        await Effect.logWarning("codex app-server thread resume fell back to fresh start", {
          threadId,
          requestedRuntimeMode: input.runtimeMode,
          resumeThreadId,
          recoverable: true,
          cause: error instanceof Error ? error.message : String(error),
        }).pipe(this.runPromise);
        const fallbackRequest = buildCodexThreadOpenRequest({ sessionOverrides });
        threadOpenResponse = await this.sendThreadOpenRequest(
          context,
          fallbackRequest.method,
          fallbackRequest.params,
        );
      }

      const threadOpenRecord = readObject(threadOpenResponse);
      const threadIdRaw =
        readString(readObject(threadOpenRecord, "thread"), "id") ??
        readString(threadOpenRecord, "threadId");
      if (!threadIdRaw) {
        throw new Error(`${threadOpenMethod} response did not include a thread id.`);
      }
      const providerThreadId = threadIdRaw;

      this.markSessionReadyAfterThreadOpen(context, {
        threadOpenMethod,
        providerThreadId,
      });
      await Effect.logInfo("codex app-server thread open resolved", {
        threadId,
        threadOpenMethod,
        requestedResumeThreadId: resumeThreadId ?? null,
        requestedForkSourceThreadId: forkSourceThreadId ?? null,
        resolvedThreadId: providerThreadId,
        requestedRuntimeMode: input.runtimeMode,
      }).pipe(this.runPromise);
      return { ...context.session };
    } catch (error) {
      const failureError =
        context?.terminalFailure?.error ??
        (error instanceof Error
          ? error
          : new Error("Failed to start Codex session.", { cause: error }));
      const cause = context?.transportError ?? failureError;
      const message = context?.terminalFailure?.message ?? failureError.message;
      if (context) {
        if (
          !context.terminalFailure &&
          (!context.stopping || context.failureStopping === true) &&
          this.sessions.get(threadId) === context
        ) {
          this.updateSession(context, {
            status: "error",
            lastError: message,
          });
          this.emitErrorEvent(context, "session/startFailed", message);
        }
        if (context.stopPromise) {
          await context.stopPromise;
        } else if (context.teardownError) {
          throw context.teardownError;
        } else {
          await this.stopSessionContext(context);
        }
      } else {
        gatewaySessionLease?.release();
        this.emitEvent({
          id: EventId.makeUnsafe(randomUUID()),
          kind: "error",
          provider: "codex",
          threadId,
          createdAt: new Date().toISOString(),
          ...(input.lifecycleGeneration !== undefined
            ? { lifecycleGeneration: input.lifecycleGeneration }
            : {}),
          method: "session/startFailed",
          message,
        });
      }
      // A post-exit snapshot can miss reparented children even when cleanup succeeds; only pre-exit capture certifies a safe rejection.
      throw previousSessionStopped && (!context || context.teardownCapturedBeforeExit === true)
        ? new CodexSessionStartError(message, { cause })
        : new Error(message, { cause });
    }
  }

  sendTurn(input: CodexAppServerSendTurnInput): Promise<ProviderTurnStartResult> {
    return this.threadOps.sendTurn(input);
  }

  steerTurn(
    input: CodexAppServerSendTurnInput,
    expectedTurnId?: TurnId,
  ): Promise<ProviderTurnStartResult> {
    return this.threadOps.steerTurn(input, expectedTurnId);
  }

  startReview(input: ProviderStartReviewInput): Promise<ProviderTurnStartResult> {
    return this.threadOps.startReview(input);
  }

  interruptTurn(
    threadId: ThreadId,
    turnId?: TurnId,
    providerThreadIdOverride?: string,
  ): Promise<void> {
    return this.threadOps.interruptTurn(threadId, turnId, providerThreadIdOverride);
  }

  isTurnActive(threadId: ThreadId, turnId: TurnId): boolean {
    return this.threadOps.isTurnActive(threadId, turnId);
  }

  isAwaitingHumanResponse(threadId: ThreadId): boolean {
    return this.threadOps.isAwaitingHumanResponse(threadId);
  }

  abandonTurn(threadId: ThreadId, turnId: TurnId, detail: string): Promise<void> {
    return this.threadOps.abandonTurn(threadId, turnId, detail);
  }

  readThread(threadId: ThreadId): Promise<CodexThreadSnapshot> {
    return this.threadOps.readThread(threadId);
  }

  readExternalThread(input: {
    externalThreadId: string;
    cwd?: string;
    codexOptions?: CodexDiscoveryOptions;
  }): Promise<CodexThreadSnapshot> {
    return this.threadOps.readExternalThread(input);
  }

  readExternalThreadPage(input: {
    externalThreadId: string;
    cursor?: string;
    cwd?: string;
    codexOptions?: CodexDiscoveryOptions;
  }): Promise<CodexThreadSnapshot & { nextCursor: string | null }> {
    return this.threadOps.readExternalThreadPage(input);
  }

  forkThread(
    input: ProviderAdapterForkThreadInput,
    signal?: AbortSignal,
  ): Promise<ProviderForkThreadResult> {
    return this.threadOps.forkThread(input, signal);
  }

  rollbackThread(threadId: ThreadId, numTurns: number): Promise<CodexThreadSnapshot> {
    return this.threadOps.rollbackThread(threadId, numTurns);
  }

  compactThread(threadId: ThreadId): Promise<void> {
    return this.threadOps.compactThread(threadId);
  }

  respondToRequest(
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ): Promise<void> {
    return this.threadOps.respondToRequest(threadId, requestId, decision);
  }

  respondToUserInput(
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
  ): Promise<void> {
    return this.threadOps.respondToUserInput(threadId, requestId, answers);
  }

  private async teardownContextProcess(context: CodexSessionContext): Promise<void> {
    try {
      const result = await teardownChildProcessTree(context.child, this.teardownProcessTree);
      context.teardownCapturedBeforeExit = result.capturedBeforeRootExit === true;
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `Failed to prove Codex app-server process-tree exit for '${context.session.threadId}': ${detail}`,
        { cause },
      );
    }
  }

  async stopSession(threadId: ThreadId): Promise<void> {
    const context = this.sessions.get(threadId);
    if (!context) {
      return;
    }
    return this.stopSessionContext(context);
  }

  async renewAgentGatewayCredential(threadId: ThreadId): Promise<boolean> {
    const context = this.sessions.get(threadId);
    const providerThreadId = context && readResumeCursorThreadId(context.session.resumeCursor);
    if (
      !context ||
      !providerThreadId ||
      !this.agentGatewayMcp ||
      !context.gatewaySessionLease ||
      context.gatewayCredentialRetired !== true ||
      context.gatewayCredentialRenewable !== true ||
      context.gatewayRenewalInProgress ||
      context.session.activeTurnId !== undefined ||
      context.sessionApprovalOverride ||
      this.hasPendingHumanRequests(context) ||
      !this.isContextInitializedAndRoutable(context)
    )
      return false;

    let replacement: AgentGatewaySessionLease | undefined;
    context.gatewayRenewalInProgress = true;
    context.gatewayCredentialRenewable = false;
    try {
      this.assertContextAuthCurrent(context);
      context.gatewaySessionLease.release();
      // A settled native child can keep its own MCP client; restart the process if it holds more than the parent thread.
      const loaded = readObject(
        await this.sendRequest(context, "thread/loaded/list", { limit: 100 }, 1_000),
      );
      if (
        !Array.isArray(loaded?.data) ||
        loaded.data.length !== 1 ||
        loaded.data[0] !== providerThreadId ||
        loaded.nextCursor !== null
      )
        return false;
      await this.sendRequest(context, "thread/unsubscribe", { threadId: providerThreadId }, 1_000);
      // Unsubscribe acknowledges detachment, not shutdown; never resume until Codex confirms the old thread is gone.
      // Older CLIs that ignore the zero unload delay take the process-restart path.
      let unloaded = false;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        this.assertContextAuthCurrent(context);
        const response = readObject(
          await this.sendRequest(context, "thread/loaded/list", { limit: 100 }, 1_000),
        );
        if (
          Array.isArray(response?.data) &&
          response.data.length === 0 &&
          response.nextCursor === null
        ) {
          unloaded = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      if (!unloaded || !this.isContextRoutable(context)) return false;
      replacement = this.agentGatewayMcp.acquireSessionLease(threadId, {
        enableComputerControl: context.enableComputerControl === true,
      });
      const resumed = readObject(
        await this.sendThreadOpenRequest(context, "thread/resume", {
          threadId: providerThreadId,
          excludeTurns: true,
          cwd: context.session.cwd,
          model: context.session.model ?? null,
          ...(context.serviceTier !== undefined ? { serviceTier: context.serviceTier } : {}),
          ...mapCodexRuntimeMode(context.session.runtimeMode),
          config: await this.gatewayThreadConfig(context, replacement.connection),
        }),
      );
      if (
        readString(readObject(resumed, "thread"), "id") !== providerThreadId ||
        !this.isContextRoutable(context)
      )
        return false;
      this.assertContextAuthCurrent(context);
      context.gatewaySessionLease = replacement;
      replacement = undefined;
      context.gatewayCredentialRetired = false;
      this.markSessionReadyAfterThreadOpen(context, {
        threadOpenMethod: "thread/resume",
        providerThreadId,
      });
      return true;
    } catch {
      // Do not log protocol errors here: a config error can quote a credential.
      log.info("Codex gateway renewal requires a full process restart", { threadId });
      return false;
    } finally {
      replacement?.release();
      context.gatewayRenewalInProgress = false;
    }
  }

  isAgentGatewayCredentialRetired(threadId: ThreadId): boolean {
    const context = this.sessions.get(threadId);
    return context !== undefined && context.gatewayCredentialRetired === true;
  }

  private async stopSessionContext(
    context: CodexSessionContext,
    emitClosedLifecycle = true,
  ): Promise<void> {
    const threadId = context.session.threadId;
    if (context.stopPromise) {
      return context.stopPromise;
    }
    if (context.stopping && context.teardownFailed !== true) {
      return;
    }
    delete context.teardownError;
    context.teardownFailed = false;

    let settleBeforeTeardown: Promise<void> | undefined;
    if (!context.stopping) {
      context.stopping = true;
      this.clearTaskCompleteFallback(context);
      context.collabReceiverTurns.clear();
      context.collabReceiverParents.clear();
      context.gatewaySessionLease?.release();

      const stopError =
        historicalOpenTerminalError(context) ??
        new Error("Session stopped before request completed.");
      this.rejectPendingRequests(context, stopError);
      this.settleAcknowledgedInterrupt(context);
      if (this.hasPendingHumanRequests(context)) {
        // Answer parked server requests while stdin is writable, then close; time-boxed so a child not reading stdin cannot stall teardown.
        settleBeforeTeardown = withCodexPendingSettleDeadline(
          this.settlePendingHumanRequests(context, "session stopped"),
        ).finally(() => {
          context.stdinWriter?.close(stopError);
        });
      } else {
        context.stdinWriter?.close(stopError);
      }

      context.detachStdout?.();

      // Keep the closed session in the map as a replacement barrier until teardown proves exit, or startSession could spawn a second process.
      this.updateSession(context, {
        status: "closed",
        activeTurnId: undefined,
      });
      if (emitClosedLifecycle && this.sessions.get(threadId) === context) {
        this.emitLifecycleEvent(context, "session/closed", "Session stopped");
      }
    }
    let stopPromise: Promise<void>;
    const teardown = settleBeforeTeardown
      ? settleBeforeTeardown.then(() => this.teardownContextProcess(context))
      : this.teardownContextProcess(context);
    stopPromise = teardown.then(
      () => {
        if (this.sessions.get(threadId) === context) {
          this.sessions.delete(threadId);
        }
      },
      (error: unknown) => {
        context.teardownError =
          error instanceof Error
            ? error
            : new Error("Failed to stop Codex app-server process tree.", { cause: error });
        log.error("codex app-server teardown did not prove process-tree exit", {
          threadId,
          error,
        });
        if (context.stopPromise === stopPromise) {
          context.teardownFailed = true;
          delete context.stopPromise;
        }
        throw error;
      },
    );
    context.stopPromise = stopPromise;
    return stopPromise;
  }

  listSessions(): ProviderSession[] {
    this.pruneStaleAuthSessions();
    const sessions: ProviderSession[] = [];
    for (const context of this.sessions.values()) {
      if (this.isContextRoutable(context)) {
        sessions.push({ ...context.session });
      }
    }
    return sessions;
  }

  inspectSessions(): CodexSessionInspection[] {
    const inspections: CodexSessionInspection[] = [];
    for (const context of this.sessions.values()) {
      if (!this.isContextAuthCurrent(context)) {
        continue;
      }

      const { session, codexOptions } = context;
      const snapshotOptions = normalizeCodexDiscoveryOptions(codexOptions);
      inspections.push({
        session: { ...session },
        ...(snapshotOptions ? { codexOptions: snapshotOptions } : {}),
      });
    }
    return inspections;
  }

  getSessionEventOrigin(
    threadId: ThreadId,
    lifecycleGeneration?: string,
  ): {
    readonly providerInstanceId: string | undefined;
    readonly codexOptions: CodexDiscoveryOptions | undefined;
    readonly inspect: () => Promise<CodexSessionInspection | undefined>;
    readonly isAuthRejected: () => boolean;
    readonly validationKey: object | undefined;
    readonly rejectInspection: () => void;
  } {
    const context = this.sessions.get(threadId);
    const matches =
      context &&
      (lifecycleGeneration === undefined || context.lifecycleGeneration === lifecycleGeneration);
    return {
      providerInstanceId: matches ? context.session.providerInstanceId : undefined,
      codexOptions: matches ? normalizeCodexDiscoveryOptions(context.codexOptions) : undefined,
      validationKey: matches ? context : undefined,
      isAuthRejected: () => context?.authInvalidation !== undefined,
      rejectInspection: () => {
        if (matches)
          this.invalidateContextAuth(
            context,
            "Codex configuration or authentication state could not be safely revalidated; the stale app-server session was stopped and must be restarted.",
          );
      },
      inspect: async () => {
        if (context?.authInvalidation)
          throw new CodexSessionAuthInvalidatedError(context.authInvalidation);
        return matches && this.sessions.get(threadId) === context
          ? this.inspectSessionAsync(threadId, context.lifecycleGeneration)
          : undefined;
      },
    };
  }

  async inspectSessionAsync(
    threadId: ThreadId,
    lifecycleGeneration?: string,
  ): Promise<CodexSessionInspection | undefined> {
    const context = this.sessions.get(threadId);
    if (context?.authInvalidation)
      throw new CodexSessionAuthInvalidatedError(context.authInvalidation);
    if (
      !context ||
      !this.isContextRoutable(context) ||
      (lifecycleGeneration !== undefined && context.lifecycleGeneration !== lifecycleGeneration)
    )
      return undefined;
    let stalenessMessage: string | undefined;
    if (context.authTracking && context.authFingerprint !== undefined) {
      try {
        let expired = false;
        const abort = new AbortController();
        let cancelDeadline: (() => void) | undefined;
        const read = async () => {
          for (let attempt = 0; ; attempt++) {
            if (expired || context.authInvalidation)
              throw new CodexSessionAuthInvalidatedError("Codex auth revalidation expired.");
            try {
              return await readCodexAuthFingerprintAsync(
                codexProcessEnvInputForOptions(context.codexOptions),
              );
            } catch (error) {
              // A token refresh may rewrite auth between descriptor checks; retry the entire security algorithm, never a partial snapshot.
              if (
                !(error instanceof CodexPreparedHomeFileSnapshotError) ||
                error.failure !== "file-changed" ||
                attempt >= 2
              )
                throw error;
            }
          }
        };
        let fingerprint: string;
        try {
          fingerprint = await Promise.race([
            Effect.runPromise(
              this.authReadSlots.withPermit(Effect.uninterruptible(Effect.promise(read))),
              { signal: abort.signal },
            ),
            // A timeout stops the session, so a server event-loop stall must not count against the read; only a hung read expires.
            new Promise<never>((_, reject) => {
              cancelDeadline = startEventLoopDeadline(this.authRevalidationTimeoutMs, () => {
                expired = true;
                abort.abort();
                reject(new Error("Codex auth revalidation timed out."));
              });
            }),
          ]);
        } finally {
          cancelDeadline?.();
        }
        if (fingerprint !== context.authFingerprint) {
          stalenessMessage =
            "Codex authentication changed on disk; the stale app-server session was stopped and must be restarted.";
        }
      } catch (error) {
        log.warn("codex session auth freshness revalidation failed", {
          threadId,
          cause: error instanceof Error ? error.message : String(error),
        });
        stalenessMessage =
          "Codex configuration or authentication state could not be safely revalidated; the stale app-server session was stopped and must be restarted.";
      }
    }
    if (stalenessMessage) this.invalidateContextAuth(context, stalenessMessage);
    if (context.authInvalidation)
      throw new CodexSessionAuthInvalidatedError(context.authInvalidation);
    // Filesystem awaits must not attach a replacement session's identity to an old event.
    if (this.sessions.get(threadId) !== context || !this.isContextRoutable(context))
      return undefined;
    const codexOptions = normalizeCodexDiscoveryOptions(context.codexOptions);
    return { session: { ...context.session }, ...(codexOptions ? { codexOptions } : {}) };
  }

  hasSession(threadId: ThreadId): boolean {
    const context = this.sessions.get(threadId);
    if (!context || !this.isContextRoutable(context)) return false;
    const stalenessMessage = this.contextAuthStalenessMessage(context);
    if (stalenessMessage) {
      this.invalidateContextAuth(context, stalenessMessage);
      return false;
    }
    return true;
  }

  getSessionCodexOptions(threadId: ThreadId): CodexDiscoveryOptions | undefined {
    return this.hasSession(threadId) ? this.sessions.get(threadId)?.codexOptions : undefined;
  }

  async stopAll(): Promise<void> {
    this.discoveryShutdown.abort();
    this.discoveryShutdown = new AbortController();
    const discoveryKeys = new Set([
      ...this.discoverySessions.keys(),
      ...this.discoverySessionStartups.keys(),
    ]);
    const results = await Promise.allSettled([
      ...Array.from(this.sessions.keys(), (threadId) => this.stopSession(threadId)),
      ...Array.from(discoveryKeys, async (key) => {
        const startup = this.discoverySessionStartups.get(key);
        await startup?.catch(() => undefined);
        await this.stopDiscoverySession(key);
      }),
    ]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        "One or more Codex app-server process trees did not exit.",
      );
    }
  }

  listSkills(input: CodexSkillListInput): Promise<ProviderListSkillsResult> {
    return this.discovery.listSkills(input);
  }

  listPlugins(input: CodexPluginListInput): Promise<ProviderListPluginsResult> {
    return this.discovery.listPlugins(input);
  }

  readPlugin(input: CodexPluginReadInput): Promise<ProviderReadPluginResult> {
    return this.discovery.readPlugin(input);
  }

  listModels(
    input?:
      | string
      | {
          readonly threadId?: string;
          readonly cwd?: string;
          readonly codexOptions?: CodexDiscoveryOptions;
        },
  ): Promise<ProviderListModelsResult> {
    return this.discovery.listModels(input);
  }

  transcribeVoice(
    input: ServerVoiceTranscriptionInput & { codexOptions?: CodexDiscoveryOptions },
  ): Promise<ServerVoiceTranscriptionResult> {
    return this.discovery.transcribeVoice(input);
  }

  prewarmVoice(input: {
    readonly cwd?: string;
    readonly threadId?: string;
    readonly codexOptions?: CodexDiscoveryOptions;
  }): Promise<{ readonly ready: true }> {
    return this.discovery.prewarmVoice(input);
  }

  getComposerCapabilities(): ProviderComposerCapabilities {
    return this.discovery.getComposerCapabilities();
  }

  private requireSession(threadId: ThreadId): CodexSessionContext {
    const context = this.sessions.get(threadId);
    if (!context) {
      throw new Error(`Unknown session for thread: ${threadId}`);
    }

    // "Session is closed" is the phrase CodexAdapter maps to its recoverable session error; only transport health controls routability.
    if (!this.isContextRoutable(context)) {
      throw new Error(`Session is closed for thread: ${threadId}`);
    }

    const stalenessMessage = this.contextAuthStalenessMessage(context);
    if (stalenessMessage) {
      this.invalidateContextAuth(context, stalenessMessage);
      throw new Error(stalenessMessage);
    }

    return context;
  }

  private invalidateContextAuth(context: CodexSessionContext, message: string): void {
    if (context.authInvalidation && context.teardownFailed !== true) return;
    context.authInvalidation = message;
    const threadId = context.session.threadId;
    if (this.sessions.get(threadId) === context) {
      void this.stopSession(threadId).catch((error) => {
        log.warn("failed to stop stale Codex session", { threadId, error });
      });
    }
  }

  private contextAuthStalenessMessage(context: CodexSessionContext): string | undefined {
    if (context.authInvalidation) return context.authInvalidation;
    if (!context.authTracking || context.authFingerprint === undefined) return undefined;
    try {
      const codexOptions = context.codexOptions;
      const currentTracking = prepareCodexAuthTracking(
        codexProcessEnvInputForOptions(codexOptions),
      );
      return readCodexPreparedAuthTrackingFingerprint(currentTracking) === context.authFingerprint
        ? undefined
        : "Codex authentication changed on disk; the stale app-server session was stopped and must be restarted.";
    } catch (error) {
      log.warn("codex session auth freshness revalidation failed", {
        threadId: context.session.threadId,
        cause: error instanceof Error ? error.message : String(error),
      });
      return "Codex configuration or authentication state could not be safely revalidated; the stale app-server session was stopped and must be restarted.";
    }
  }

  private isContextAuthCurrent(context: CodexSessionContext): boolean {
    return this.contextAuthStalenessMessage(context) === undefined;
  }

  private assertContextAuthCurrent(context: CodexSessionContext): void {
    const stalenessMessage = this.contextAuthStalenessMessage(context);
    if (stalenessMessage) throw new Error(stalenessMessage);
  }

  private assertDiscoveryAuthMatchesRequest(
    context: CodexSessionContext,
    codexOptions: CodexDiscoveryOptions | undefined,
    expectedFingerprint: string,
  ): void {
    this.assertContextAuthCurrent(context);
    this.assertDiscoveryRequestAuthCurrent(codexOptions, expectedFingerprint);
    if (context.authFingerprint !== undefined && context.authFingerprint !== expectedFingerprint) {
      throw new Error(
        "Codex authentication changed while resolving discovery metadata; retry the request.",
      );
    }
  }

  private assertDiscoveryRequestAuthCurrent(
    codexOptions: CodexDiscoveryOptions | undefined,
    expectedFingerprint: string,
  ): void {
    if (codexAuthFingerprintForOptions(codexOptions) !== expectedFingerprint) {
      throw new Error(
        "Codex authentication changed while resolving discovery metadata; retry the request.",
      );
    }
  }

  private pruneStaleAuthSessions(): void {
    for (const context of this.sessions.values()) {
      const stalenessMessage = this.contextAuthStalenessMessage(context);
      if (stalenessMessage) this.invalidateContextAuth(context, stalenessMessage);
    }
  }

  private isContextRoutable(context: CodexSessionContext): boolean {
    const stdin = context.child.stdin;
    return (
      !context.stopping &&
      context.session.status !== "closed" &&
      context.child.exitCode === null &&
      context.child.signalCode === null &&
      !context.child.killed &&
      stdin.writable &&
      !stdin.writableEnded &&
      !stdin.destroyed
    );
  }

  private isContextInitializedAndRoutable(context: CodexSessionContext): boolean {
    return (
      this.isContextRoutable(context) &&
      this.isContextAuthCurrent(context) &&
      (context.session.status === "ready" || context.session.status === "running")
    );
  }

  private emitLifecycleEvent(context: CodexSessionContext, method: string, message: string): void {
    if (context.discovery) {
      return;
    }
    this.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "session",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      ...(context.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: context.lifecycleGeneration }
        : {}),
      ...(context.session.providerInstanceId
        ? { providerInstanceId: context.session.providerInstanceId }
        : {}),
      method,
      message,
    });
  }

  private emitErrorEvent(context: CodexSessionContext, method: string, message: string): void {
    if (context.discovery) {
      return;
    }
    this.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "error",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      ...(context.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: context.lifecycleGeneration }
        : {}),
      ...(context.session.providerInstanceId
        ? { providerInstanceId: context.session.providerInstanceId }
        : {}),
      method,
      message,
    });
  }

  private emitEvent(event: ProviderEvent): void {
    this.emit("event", event);
  }

  private assertSupportedCodexCliVersion(input: {
    readonly binaryPath: string;
    readonly cwd: string;
    readonly homePath?: string;
    readonly shadowHomePath?: string;
    readonly accountId?: string;
    readonly environment?: Readonly<Record<string, string>>;
    readonly minimumVersion?: string;
    readonly minimumVersionRequirement?: string;
    readonly expectedSharedContinuationGeneration?: string;
    readonly codexImportHome?: string;
  }): Promise<string> {
    return assertSupportedCodexCliVersion(input);
  }

  private updateSession(context: CodexSessionContext, updates: Partial<ProviderSession>): void {
    context.session = {
      ...context.session,
      ...updates,
      updatedAt: new Date().toISOString(),
    };
    if (context.session.activeTurnId === undefined || context.session.status !== "running") {
      context.activeInteractionMode = undefined;
    }
  }

  private rejectPendingRequests(context: CodexSessionContext, error: Error): void {
    this.protocol.rejectPendingRequests(context, error);
  }

  private settleAcknowledgedInterrupt(context: CodexSessionContext): void {
    this.protocol.settleAcknowledgedInterrupt(context);
  }

  private attachProcessListeners(context: CodexSessionContext): void {
    this.protocol.attachProcessListeners(context);
  }

  private handleTransportFailure(context: CodexSessionContext, cause: unknown): void {
    this.protocol.handleTransportFailure(context, cause);
  }

  private handleStdoutLine(context: CodexSessionContext, rawLine: string): void {
    this.protocol.handleStdoutLine(context, rawLine);
  }

  private handleServerNotification(
    context: CodexSessionContext,
    notification: JsonRpcNotification,
    rawLine?: string,
  ): void {
    this.protocol.handleServerNotification(context, notification, rawLine);
  }

  private handleServerRequest(
    context: CodexSessionContext,
    request: JsonRpcRequest,
  ): Promise<void> {
    return this.protocol.handleServerRequest(context, request);
  }

  private handleResponse(context: CodexSessionContext, response: JsonRpcResponse): void {
    this.protocol.handleResponse(context, response);
  }

  private sendRequest<TResponse>(
    context: CodexSessionContext,
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<TResponse> {
    return this.protocol.sendRequest(context, method, params, timeoutMs);
  }

  private sendThreadOpenRequest<TResponse>(
    context: CodexSessionContext,
    method: "thread/start" | "thread/resume" | "thread/fork",
    params: unknown,
  ): Promise<TResponse> {
    return this.protocol.sendThreadOpenRequest(context, method, params);
  }

  private writeMessage(context: CodexSessionContext, message: unknown): Promise<void> {
    return this.protocol.writeMessage(context, message);
  }

  private markSessionReadyAfterThreadOpen(
    context: CodexSessionContext,
    input: {
      readonly threadOpenMethod: string;
      readonly providerThreadId: string;
    },
  ): void {
    this.protocol.markSessionReadyAfterThreadOpen(context, input);
  }

  private clearTaskCompleteFallback(context: CodexSessionContext, turnId?: TurnId): void {
    this.protocol.clearTaskCompleteFallback(context, turnId);
  }

  private settleTrackedReview(
    context: CodexSessionContext,
    input: {
      readonly completedTurnId?: TurnId;
      readonly reason: string;
    },
  ): void {
    this.protocol.settleTrackedReview(context, input);
  }

  private retireGatewayTurn(context: CodexSessionContext, turnId: TurnId): Promise<void> {
    return this.threadOps.retireGatewayTurn(context, turnId);
  }

  private resolveApprovalRequest(
    context: CodexSessionContext,
    pendingRequest: PendingApprovalRequest,
    decision: ProviderApprovalDecision,
  ): Promise<void> {
    return this.threadOps.resolveApprovalRequest(context, pendingRequest, decision);
  }

  private hasPendingHumanRequests(context: CodexSessionContext): boolean {
    return this.threadOps.hasPendingHumanRequests(context);
  }

  private settlePendingHumanRequests(
    context: CodexSessionContext,
    reason: string,
    owner?: { readonly providerThreadId: string; readonly turnId?: TurnId },
  ): Promise<void> {
    return this.threadOps.settlePendingHumanRequests(context, reason, owner);
  }

  private readPublishedImportTurns(
    snapshot: Awaited<ReturnType<typeof stageCodexImportRollout>>,
    importHome: string,
    cwd: string,
    options: CodexDiscoveryOptions,
  ): Promise<CodexThreadSnapshot & { nextCursor: string | null }> {
    return this.threadOps.readPublishedImportTurns(snapshot, importHome, cwd, options);
  }

  private resolveContextForDiscovery(
    threadId?: string,
    cwd?: string,
    codexOptions?: CodexDiscoveryOptions,
    expectedAuthFingerprint?: string,
    dedicated?: boolean,
  ): Promise<CodexSessionContext> {
    return this.discovery.resolveContextForDiscovery(
      threadId,
      cwd,
      codexOptions,
      expectedAuthFingerprint,
      dedicated,
    );
  }

  private resolveVoiceTranscriptionAuth(input: {
    readonly cwd?: string;
    readonly threadId?: string;
    readonly codexOptions?: CodexDiscoveryOptions;
    readonly refreshToken: boolean;
  }): Promise<CodexVoiceTranscriptionAuthContext> {
    return this.discovery.resolveVoiceTranscriptionAuth(input);
  }

  private loadVoiceTranscriptionAuth(input: {
    readonly cwd?: string;
    readonly threadId?: string;
    readonly codexOptions?: CodexDiscoveryOptions;
    readonly refreshToken: boolean;
  }): Promise<CodexVoiceTranscriptionAuthContext> {
    return this.discovery.loadVoiceTranscriptionAuth(input);
  }

  private getOrCreateDiscoverySession(
    cwd: string,
    codexOptions?: CodexDiscoveryOptions,
    expectedAuthFingerprint?: string,
  ): Promise<CodexSessionContext> {
    return this.discovery.getOrCreateDiscoverySession(cwd, codexOptions, expectedAuthFingerprint);
  }

  private createDiscoverySession(
    discoveryKey: string,
    normalizedCwd: string,
    normalizedCodexOptions: CodexDiscoveryOptions | undefined,
    expectedAuthFingerprint: string,
  ): Promise<CodexSessionContext> {
    return this.discovery.createDiscoverySession(
      discoveryKey,
      normalizedCwd,
      normalizedCodexOptions,
      expectedAuthFingerprint,
    );
  }

  private scheduleDiscoverySessionIdleStop(discoveryKey: string): void {
    this.discovery.scheduleDiscoverySessionIdleStop(discoveryKey);
  }

  private restartDiscoverySessionIdleTimer(context: CodexSessionContext): void {
    this.discovery.restartDiscoverySessionIdleTimer(context);
  }

  private stopDiscoverySession(discoveryKey: string): Promise<void> {
    return this.discovery.stopDiscoverySession(discoveryKey);
  }

  private stopDiscoverySessionContext(context: CodexSessionContext): Promise<void> {
    return this.discovery.stopDiscoverySessionContext(context);
  }
}
