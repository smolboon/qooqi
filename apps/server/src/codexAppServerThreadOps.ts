import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import {
  EventId,
  ThreadId,
  TurnId,
  type ApprovalRequestId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderForkThreadResult,
  type ProviderSession,
  type ProviderStartReviewInput,
  type ProviderTurnStartResult,
  type ProviderUserInputAnswers,
} from "@qooqi/contracts";
import { approvalSessionGrantWidensSessionPolicy } from "@qooqi/shared/approvalSessionGrant";
import { Effect } from "effect";

import type { buildCodexMcpThreadConfig } from "./agentGateway/mcpInjection.ts";
import {
  AGENT_GATEWAY_TURN_AUTHORITY_RETIRED,
  type AgentGatewayCapabilityInput,
  type AgentGatewaySessionLease,
} from "./agentGateway/sessionLease.ts";
import {
  buildCodexCollaborationMode,
  buildCodexInitializeParams,
  CODEX_ALWAYS_ALLOW_SESSION_TURN_OVERRIDES,
  CODEX_INTERRUPT_START_WAIT_MS,
  CODEX_SPARK_MODEL,
  CodexSteerRejectedError,
  codexAuthFingerprintForOptions,
  findLatestReviewTurnId,
  GATEWAY_TURN_CANCELLATION_TIMEOUT_MS,
  isExitedReviewTurn,
  isPermissionApprovalRequest,
  isTurnAlreadyIdleError,
  isTurnInterruptTimeout,
  isUnsupportedCodexMethodError,
  mapCodexRuntimeMode,
  normalizeCodexDiscoveryOptions,
  normalizeCodexModelSlug,
  parseThreadSnapshot,
  readArray,
  readCodexAccountSnapshot,
  readCodexProviderOptions,
  readObject,
  readResumeCursorThreadId,
  readResumeThreadId,
  readString,
  readThreadIdFromResponse,
  resolveCodexModelForAccount,
  resolveCodexThreadOpenMinimumVersion,
  resolveCodexTurnOverrides,
  toCodexReviewTarget,
  toCodexUserInputAnswers,
  type CodexApprovalPolicy,
  type CodexApprovalsReviewer,
  type CodexAppServerSendTurnInput,
  type CodexDiscoveryOptions,
  type CodexSessionContext,
  type CodexThreadSnapshot,
  type CodexThreadTurnSnapshot,
  type CodexTurnSandboxPolicy,
  type JsonRpcNotification,
  type PendingApprovalRequest,
  type PendingUserInputRequest,
  type spawnCodexAppServer,
} from "./codexAppServerHelpers.ts";
import { CodexJsonlFramer, CodexJsonlWriter } from "./codexAppServerTransport.ts";
import {
  codexBackgroundCompactionArgs,
  type PreparedCodexAuthTracking,
} from "./codexProcessEnv.ts";
import { resolveCodexServiceTier } from "./codexServiceTier.ts";
import { startEventLoopDeadline } from "./eventLoopDeadline.ts";
import { resolveExecutable } from "./executableLookup.ts";
import { createLogger } from "./logger.ts";
import type { ProviderAdapterForkThreadInput } from "./provider/Services/ProviderAdapter.ts";
import {
  publishCodexImportLineage,
  stageCodexImportRollout,
} from "./provider/codexImportRollout.ts";
import { providerProcessPriorityEnabled } from "./providerProcessPriority.ts";
import { buildCodexTurnInput, type CodexTurnInputItem } from "./codexTurnInput.ts";
import { ensureIsolatedScratchWorkspace } from "./scratchWorkspaces.ts";

const log = createLogger("codex");

function hasPendingHumanRequests(context: CodexSessionContext): boolean {
  return context.pendingApprovals.size > 0 || context.pendingUserInputs.size > 0;
}

export interface CodexAppServerThreadOpsDeps {
  readonly sessions: Map<ThreadId, CodexSessionContext>;
  readonly runPromise: (effect: Effect.Effect<unknown, never>) => Promise<unknown>;
  readonly agentGatewayMcp?: {
    readonly endpointUrl: () => string;
    readonly acquireSessionLease: (
      threadId: ThreadId,
      capabilityInput?: AgentGatewayCapabilityInput,
    ) => AgentGatewaySessionLease;
  };
  readonly spawnAppServer: typeof spawnCodexAppServer;
  readonly requireSession: (threadId: ThreadId) => CodexSessionContext;
  readonly stopSession: (threadId: ThreadId) => Promise<void>;
  readonly stopSessionContext: (
    context: CodexSessionContext,
    emitClosedLifecycle?: boolean,
  ) => Promise<void>;
  readonly assertSupportedCodexCliVersion: (input: {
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
  }) => Promise<string>;
  readonly buildSessionProcessEnv: (
    codexOptions: CodexDiscoveryOptions | undefined,
    expectedCodexContinuationGeneration?: string,
  ) => Promise<{
    env: NodeJS.ProcessEnv;
    authTracking: PreparedCodexAuthTracking;
    authFingerprint: string;
  }>;
  readonly gatewayThreadConfig: (
    context: CodexSessionContext,
    connection: AgentGatewaySessionLease["connection"],
  ) => Promise<ReturnType<typeof buildCodexMcpThreadConfig>>;
  readonly registerQooqiSkillsRoot: (context: CodexSessionContext) => Promise<void>;
  readonly attachProcessListeners: (context: CodexSessionContext) => void;
  readonly assertContextAuthCurrent: (context: CodexSessionContext) => void;
  readonly markSessionReadyAfterThreadOpen: (
    context: CodexSessionContext,
    input: { readonly threadOpenMethod: string; readonly providerThreadId: string },
  ) => void;
  readonly sendThreadOpenRequest: <TResponse>(
    context: CodexSessionContext,
    method: "thread/start" | "thread/resume" | "thread/fork",
    params: unknown,
  ) => Promise<TResponse>;
  readonly sendRequest: <TResponse>(
    context: CodexSessionContext,
    method: string,
    params: unknown,
    timeoutMs?: number,
  ) => Promise<TResponse>;
  readonly writeMessage: (context: CodexSessionContext, message: unknown) => Promise<void>;
  readonly updateSession: (context: CodexSessionContext, updates: Partial<ProviderSession>) => void;
  readonly emitEvent: (event: ProviderEvent) => void;
  readonly emitLifecycleEvent: (
    context: CodexSessionContext,
    method: string,
    message: string,
  ) => void;
  readonly emitErrorEvent: (context: CodexSessionContext, method: string, message: string) => void;
  readonly handleServerNotification: (
    context: CodexSessionContext,
    notification: JsonRpcNotification,
    rawLine?: string,
  ) => void;
  readonly clearTaskCompleteFallback: (context: CodexSessionContext, turnId?: TurnId) => void;
  readonly settleTrackedReview: (
    context: CodexSessionContext,
    input: { readonly completedTurnId?: TurnId; readonly reason: string },
  ) => void;
  readonly getOrCreateDiscoverySession: (
    cwd: string,
    codexOptions?: CodexDiscoveryOptions,
    expectedAuthFingerprint?: string,
  ) => Promise<CodexSessionContext>;
  readonly resolveContextForDiscovery: (
    threadId?: string,
    cwd?: string,
    codexOptions?: CodexDiscoveryOptions,
    expectedAuthFingerprint?: string,
    dedicated?: boolean,
  ) => Promise<CodexSessionContext>;
  readonly createDiscoverySession: (
    discoveryKey: string,
    normalizedCwd: string,
    normalizedCodexOptions: CodexDiscoveryOptions | undefined,
    expectedAuthFingerprint: string,
  ) => Promise<CodexSessionContext>;
  readonly stopDiscoverySession: (discoveryKey: string) => Promise<void>;
  readonly resolveApprovalRequest: (
    context: CodexSessionContext,
    pendingRequest: PendingApprovalRequest,
    decision: ProviderApprovalDecision,
  ) => Promise<void>;
  readonly hasPendingHumanRequests: (context: CodexSessionContext) => boolean;
  readonly settlePendingHumanRequests: (
    context: CodexSessionContext,
    reason: string,
    owner?: { readonly providerThreadId: string; readonly turnId?: TurnId },
  ) => Promise<void>;
  readonly sendTurn: (input: CodexAppServerSendTurnInput) => Promise<ProviderTurnStartResult>;
  readonly interruptTurn: (
    threadId: ThreadId,
    turnId?: TurnId,
    providerThreadIdOverride?: string,
  ) => Promise<void>;
  readonly isTurnActive: (threadId: ThreadId, turnId: TurnId) => boolean;
  readonly readThread: (threadId: ThreadId) => Promise<CodexThreadSnapshot>;
  readonly readPublishedImportTurns: (
    snapshot: Awaited<ReturnType<typeof stageCodexImportRollout>>,
    importHome: string,
    cwd: string,
    options: CodexDiscoveryOptions,
  ) => Promise<CodexThreadSnapshot & { nextCursor: string | null }>;
}

export function createCodexAppServerThreadOps(deps: CodexAppServerThreadOpsDeps) {
  function acknowledgeTurn(
    context: CodexSessionContext,
    turnId: TurnId,
    model?: string,
  ): ProviderTurnStartResult {
    // One stdout read can deliver the response and completion before await resumes.
    const settled = context.recentParentTurns?.get(turnId) != null;
    if (!settled && context.pendingNativeStart?.turnId !== turnId) {
      context.pendingNativeStart?.observed.resolve();
      delete context.pendingNativeStart;
      if (!context.recentParentTurns?.has(turnId)) {
        context.pendingNativeStart = { turnId, observed: Promise.withResolvers<void>() };
      }
    }
    deps.updateSession(context, {
      ...(!settled ? { status: "running" as const, activeTurnId: turnId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(context.session.resumeCursor !== undefined
        ? { resumeCursor: context.session.resumeCursor }
        : {}),
    });

    return {
      threadId: context.session.threadId,
      turnId,
      ...(context.session.resumeCursor !== undefined
        ? { resumeCursor: context.session.resumeCursor }
        : {}),
    };
  }

  async function sendTurn(input: CodexAppServerSendTurnInput): Promise<ProviderTurnStartResult> {
    const context = deps.requireSession(input.threadId);
    if (context.gatewayCredentialRetired === true) {
      throw new Error(
        "Codex session gateway authority is retired; resume the provider runtime before starting another turn.",
      );
    }

    const turnInput = buildCodexTurnInput(input);
    if (turnInput.length === 0) {
      throw new Error("Turn input must include text or attachments.");
    }

    const providerThreadId = readResumeThreadId({
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing provider resume thread id.");
    }
    const turnStartParams: {
      threadId: string;
      input: CodexTurnInputItem[];
      model?: string;
      serviceTier?: string | null;
      effort?: string;
      summary: "auto" | "none";
      approvalPolicy?: CodexApprovalPolicy;
      approvalsReviewer?: CodexApprovalsReviewer;
      sandboxPolicy?: CodexTurnSandboxPolicy;
      collaborationMode?: {
        mode: "default" | "plan";
        settings: {
          model: string;
          reasoning_effort: string;
          developer_instructions: string;
        };
      };
    } = {
      threadId: providerThreadId,
      input: turnInput,
      summary: "auto",
      ...resolveCodexTurnOverrides(context),
    };
    const normalizedModel = resolveCodexModelForAccount(
      normalizeCodexModelSlug(input.model ?? context.session.model),
      context.account,
    );
    if (normalizedModel) {
      turnStartParams.model = normalizedModel;
      if (normalizedModel === CODEX_SPARK_MODEL) {
        turnStartParams.summary = "none";
      }
    }
    const switchingAwayFromUltrafast =
      context.serviceTier === "ultrafast" &&
      normalizedModel !== undefined &&
      normalizedModel !== context.session.model;
    const serviceTier =
      input.serviceTier === undefined && switchingAwayFromUltrafast ? "default" : input.serviceTier;
    if (serviceTier !== undefined) turnStartParams.serviceTier = serviceTier;
    if (input.effort) {
      turnStartParams.effort = input.effort;
    }
    const collaborationMode = buildCodexCollaborationMode({
      enableComputerControl: context.enableComputerControl === true,
      ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
      ...(normalizedModel !== undefined ? { model: normalizedModel } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
    });
    if (collaborationMode) {
      if (!turnStartParams.model) {
        turnStartParams.model = collaborationMode.settings.model;
      }
      turnStartParams.collaborationMode = collaborationMode;
    }

    context.activeInteractionMode = input.interactionMode ?? "default";
    const response = await deps.sendRequest(context, "turn/start", turnStartParams);
    const turnIdRaw = readString(readObject(readObject(response), "turn"), "id");
    if (!turnIdRaw) {
      throw new Error("turn/start response did not include a turn id.");
    }
    const turnId = TurnId.makeUnsafe(turnIdRaw);

    if (serviceTier !== undefined) context.serviceTier = serviceTier;

    return acknowledgeTurn(context, turnId, normalizedModel);
  }

  async function steerTurn(
    input: CodexAppServerSendTurnInput,
    expectedTurnId?: TurnId,
  ): Promise<ProviderTurnStartResult> {
    const context = deps.requireSession(input.threadId);

    const activeTurnId = context.session.activeTurnId;
    if (
      expectedTurnId !== undefined &&
      (context.session.status !== "running" || activeTurnId !== expectedTurnId)
    ) {
      throw new CodexSteerRejectedError(
        "The requested steering turn has already ended or changed.",
      );
    }
    if (context.session.status !== "running" || activeTurnId === undefined) {
      return deps.sendTurn(input);
    }

    const turnInput = buildCodexTurnInput(input);
    if (turnInput.length === 0) {
      throw new Error("Turn input must include text or attachments.");
    }

    const providerThreadId = readResumeThreadId({
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing provider resume thread id.");
    }

    const response = await deps.sendRequest(context, "turn/steer", {
      threadId: providerThreadId,
      input: turnInput,
      expectedTurnId: activeTurnId,
    });

    const turnIdRaw = readString(readObject(response), "turnId");
    if (!turnIdRaw) {
      throw new Error("turn/steer response did not include a turn id.");
    }
    const turnId = TurnId.makeUnsafe(turnIdRaw);

    return acknowledgeTurn(context, turnId);
  }

  async function startReview(input: ProviderStartReviewInput): Promise<ProviderTurnStartResult> {
    const context = deps.requireSession(input.threadId);
    if (context.gatewayCredentialRetired === true) {
      throw new Error(
        "Codex session gateway authority is retired; resume the provider runtime before starting another review.",
      );
    }
    const providerThreadId = readResumeThreadId({
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing a provider resume thread id.");
    }

    const response = await deps.sendRequest(context, "review/start", {
      threadId: providerThreadId,
      delivery: "inline",
      target: toCodexReviewTarget(input.target),
    });

    const turn = readObject(readObject(response), "turn");
    const turnIdRaw = readString(turn, "id");
    if (!turnIdRaw) {
      throw new Error("review/start response did not include a turn id.");
    }
    const turnId = TurnId.makeUnsafe(turnIdRaw);
    log.info("[codex-review] review/start acknowledged", {
      threadId: context.session.threadId,
      providerThreadId,
      turnId,
      target: input.target.type,
    });

    if (context.recentParentTurns?.get(turnId) == null) context.reviewTurnIds.add(turnId);
    return acknowledgeTurn(context, turnId);
  }

  function runGatewayTurnCleanup(
    context: CodexSessionContext,
    turnId: TurnId,
    operation: "cancellation" | "retirement",
    cleanup: () => Promise<void> | void,
  ): Promise<void> {
    let cleanupResult: Promise<void> | void;
    try {
      cleanupResult = cleanup();
    } catch (error) {
      log.warn(`gateway turn ${operation} failed to start`, {
        threadId: context.session.threadId,
        turnId,
        error: error instanceof Error ? error.message : String(error),
      });
      return Promise.resolve();
    }
    if (!cleanupResult || typeof cleanupResult.then !== "function") {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        resolve();
      };
      timeout = setTimeout(() => {
        log.warn(`gateway turn ${operation} cleanup timed out`, {
          threadId: context.session.threadId,
          turnId,
          timeoutMs: GATEWAY_TURN_CANCELLATION_TIMEOUT_MS,
        });
        finish();
      }, GATEWAY_TURN_CANCELLATION_TIMEOUT_MS);
      timeout.unref?.();
      cleanupResult.then(finish, (error) => {
        log.warn(`gateway turn ${operation} cleanup failed`, {
          threadId: context.session.threadId,
          turnId,
          error: error instanceof Error ? error.message : String(error),
        });
        finish();
      });
    });
  }

  function cancelGatewayTurn(context: CodexSessionContext, turnId: TurnId): Promise<void> {
    const lease = context.gatewaySessionLease;
    if (!lease) return Promise.resolve();
    return runGatewayTurnCleanup(context, turnId, "cancellation", () => lease.cancelTurn(turnId));
  }

  function retireGatewayTurn(context: CodexSessionContext, turnId: TurnId): Promise<void> {
    const lease = context.gatewaySessionLease;
    if (!lease) return Promise.resolve();
    context.gatewayCredentialRetired = true;
    context.gatewayCredentialRenewable = false;
    return runGatewayTurnCleanup(context, turnId, "retirement", () => lease.retireTurn(turnId));
  }

  async function interruptTurn(
    threadId: ThreadId,
    turnId?: TurnId,
    providerThreadIdOverride?: string,
  ): Promise<void> {
    const context = deps.requireSession(threadId);
    context.gatewayCredentialRenewable = false;
    const effectiveTurnId = turnId ?? context.session.activeTurnId;
    const pendingStart =
      providerThreadIdOverride === undefined ? context.pendingNativeStart : undefined;

    // Stop must also unpark codex from any question/approval it is blocked on; turn/interrupt alone does not settle those requests.
    await deps.settlePendingHumanRequests(
      context,
      "turn interrupted",
      providerThreadIdOverride === undefined
        ? undefined
        : {
            providerThreadId: providerThreadIdOverride,
            ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}),
          },
    );

    const providerThreadId =
      providerThreadIdOverride ??
      readResumeThreadId({
        resumeCursor: context.session.resumeCursor,
      });
    if (!effectiveTurnId || !providerThreadId) {
      log.info("[codex-review] turn/interrupt skipped", {
        threadId,
        requestedTurnId: turnId ?? null,
        activeTurnId: context.session.activeTurnId ?? null,
        providerThreadId: providerThreadId ?? null,
      });
      return;
    }

    const interruptNativeTurn = async (nativeTurnId: TurnId) => {
      await deps.sendRequest(context, "turn/interrupt", {
        threadId: providerThreadId,
        turnId: nativeTurnId,
      });
      if (providerThreadIdOverride === undefined) {
        context.acknowledgedInterruptTurnId = nativeTurnId;
      }
    };

    log.info("[codex-review] turn/interrupt requested", {
      threadId,
      providerThreadId,
      turnId: effectiveTurnId,
      isTrackedReviewTurn: context.reviewTurnIds.has(effectiveTurnId),
    });
    // Codex turn/interrupt does not reliably forward MCP notifications/cancelled, so on a child stop tombstone the parent gateway turn.
    // This disables gateway tools for the rest of that parent turn, since late child requests look identical.
    const gatewayTurnId =
      providerThreadIdOverride === undefined ? effectiveTurnId : context.session.activeTurnId;
    const gatewayCancellation = gatewayTurnId
      ? cancelGatewayTurn(context, gatewayTurnId)
      : Promise.resolve();
    let gatewayRevocationError: unknown;
    try {
      // A session bearer has no per-turn provenance, so revoke it before asking Codex to interrupt; ProviderService retires the runtime.
      context.gatewaySessionLease?.release();
      if (context.gatewaySessionLease) context.gatewayCredentialRetired = true;
    } catch (error) {
      gatewayRevocationError = error;
    }
    try {
      await Promise.all([interruptNativeTurn(effectiveTurnId), gatewayCancellation]);
      if (gatewayRevocationError !== undefined) throw gatewayRevocationError;
      log.info("[codex-review] turn/interrupt acknowledged", {
        threadId,
        providerThreadId,
        turnId: effectiveTurnId,
      });
    } catch (error) {
      log.warn("[codex-review] turn/interrupt failed", {
        threadId,
        providerThreadId,
        turnId: effectiveTurnId,
        isTrackedReviewTurn: context.reviewTurnIds.has(effectiveTurnId),
        error: error instanceof Error ? error.message : String(error),
      });
      if (isTurnAlreadyIdleError(error)) {
        if (pendingStart?.turnId === effectiveTurnId) {
          // Codex may report idle between the RPC ack and the native start; retry only after observing the start.
          let cancelDeadline: (() => void) | undefined;
          try {
            await Promise.race([
              pendingStart.observed.promise,
              new Promise<never>((_, reject) => {
                cancelDeadline = startEventLoopDeadline(CODEX_INTERRUPT_START_WAIT_MS, () =>
                  reject(error),
                );
              }),
            ]);
          } finally {
            cancelDeadline?.();
          }
          await gatewayCancellation;
          if (gatewayRevocationError !== undefined) throw gatewayRevocationError;
          const nativeState = context.recentParentTurns?.get(effectiveTurnId);
          if (nativeState != null && nativeState !== "error") return;
          if (
            context.stopping ||
            (nativeState !== null && nativeState !== "error") ||
            context.session.activeTurnId !== effectiveTurnId
          ) {
            throw error;
          }
          try {
            await interruptNativeTurn(effectiveTurnId);
          } catch (retryError) {
            if (!isTurnAlreadyIdleError(retryError)) throw retryError;
            const retryNativeState = context.recentParentTurns?.get(effectiveTurnId);
            if (retryNativeState != null && retryNativeState !== "error") return;
            deps.handleServerNotification(context, {
              method: "turn/aborted",
              params: {
                threadId: providerThreadId,
                turn: { id: effectiveTurnId },
                reason: "provider-already-idle",
              },
            });
          }
          return;
        }
        log.info("[codex-review] settling stale local turn after provider reported idle", {
          threadId,
          providerThreadId,
          turnId: effectiveTurnId,
        });
        deps.handleServerNotification(context, {
          method: "turn/aborted",
          params: {
            threadId: providerThreadId,
            turn: { id: effectiveTurnId },
            reason: "provider-already-idle",
          },
        });
        return;
      }
      if (!context.reviewTurnIds.has(effectiveTurnId) || !isTurnInterruptTimeout(error)) {
        throw error;
      }

      const snapshot = await deps.readThread(threadId);
      const latestReviewTurnId = findLatestReviewTurnId(snapshot);
      log.info("[codex-review] review interrupt recovery snapshot", {
        threadId,
        currentTurnId: effectiveTurnId,
        latestReviewTurnId: latestReviewTurnId ?? null,
        latestReviewTurnExited: latestReviewTurnId
          ? isExitedReviewTurn(snapshot, latestReviewTurnId)
          : false,
        snapshotTurnIds: snapshot.turns.map((turn) => String(turn.id)),
      });

      if (latestReviewTurnId && isExitedReviewTurn(snapshot, latestReviewTurnId)) {
        log.info("[codex-review] settling review from thread/read exitedReviewMode", {
          threadId,
          turnId: latestReviewTurnId,
        });
        deps.settleTrackedReview(context, {
          completedTurnId: latestReviewTurnId,
          reason: "review exited via thread/read",
        });
        return;
      }

      if (latestReviewTurnId && latestReviewTurnId !== effectiveTurnId) {
        log.info("[codex-review] retrying turn/interrupt with refreshed review turn", {
          threadId,
          previousTurnId: effectiveTurnId,
          nextTurnId: latestReviewTurnId,
        });
        await Promise.all([
          interruptNativeTurn(latestReviewTurnId),
          cancelGatewayTurn(context, latestReviewTurnId),
        ]);
        context.reviewTurnIds.add(latestReviewTurnId);
        deps.updateSession(context, {
          activeTurnId: latestReviewTurnId,
        });
        return;
      }

      throw error;
    }
  }

  function isTurnActive(threadId: ThreadId, turnId: TurnId): boolean {
    const context = deps.sessions.get(threadId);
    return (
      context !== undefined &&
      !context.stopping &&
      context.session.status === "running" &&
      context.session.activeTurnId === turnId
    );
  }

  function isAwaitingHumanResponse(threadId: ThreadId): boolean {
    const context = deps.sessions.get(threadId);
    return context !== undefined && deps.hasPendingHumanRequests(context);
  }

  async function abandonTurn(threadId: ThreadId, turnId: TurnId, detail: string): Promise<void> {
    const context = deps.sessions.get(threadId);
    if (!context || !deps.isTurnActive(threadId, turnId)) {
      return;
    }

    log.warn("abandoning stalled codex turn", { threadId, turnId, detail });
    try {
      await deps.interruptTurn(threadId, turnId);
    } catch (error) {
      log.warn("turn/interrupt failed while abandoning a stalled codex turn", {
        threadId,
        turnId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (!deps.isTurnActive(threadId, turnId)) {
      return;
    }

    deps.clearTaskCompleteFallback(context);
    context.reviewTurnIds.delete(turnId);
    deps.updateSession(context, {
      status: "ready",
      activeTurnId: undefined,
      lastError: detail,
    });
    deps.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "notification",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      ...(context.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: context.lifecycleGeneration }
        : {}),
      method: "turn/aborted",
      turnId,
      message: detail,
      payload: {
        turn: {
          id: turnId,
          status: "aborted",
        },
        abandonedBy: "turnIdleWatchdog",
        ...(context.gatewayCredentialRetired === true
          ? { [AGENT_GATEWAY_TURN_AUTHORITY_RETIRED]: true }
          : {}),
      },
    });
  }

  async function readImportTurnsPage(
    context: CodexSessionContext,
    threadId: string,
    cursor: string | undefined,
    itemsView: "summary" | "notLoaded",
  ): Promise<CodexThreadSnapshot & { nextCursor: string | null }> {
    let response: unknown;
    try {
      response = await deps.sendRequest(context, "thread/turns/list", {
        threadId,
        itemsView,
        sortDirection: "desc",
        limit: 1,
        ...(cursor !== undefined ? { cursor } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        /method not found|unknown (?:method|variant)|unsupported|invalid.*itemsView/i.test(message)
      ) {
        throw new Error(
          "This Codex version cannot page imported history. Update the configured Codex CLI and retry.",
          { cause: error },
        );
      }
      throw error;
    }
    const record = readObject(response);
    const data = readArray(record, "data");
    if (!data || data.length > 1) throw new Error("Codex returned an invalid history page.");
    if (
      data.some((turn) => {
        const view = readString(readObject(turn), "itemsView");
        return view !== undefined && view !== itemsView;
      })
    )
      throw new Error(
        "This Codex version ignored the requested history view. Update the configured Codex CLI and retry.",
      );
    const nextCursor = readString(record, "nextCursor") ?? null;
    if (nextCursor && (nextCursor === cursor || data.length === 0)) {
      throw new Error("Codex did not advance the conversation history cursor.");
    }
    return {
      ...parseThreadSnapshot("thread/turns/list", { threadId, turns: data }),
      nextCursor,
    };
  }

  async function readThreadSnapshot(
    context: CodexSessionContext,
    providerThreadId: string,
  ): Promise<CodexThreadSnapshot> {
    try {
      const response = await deps.sendRequest(context, "thread/read", {
        threadId: providerThreadId,
        includeTurns: true,
      });
      return parseThreadSnapshot("thread/read", response);
    } catch (error) {
      // Older app-servers expose only thread/read; new paginated stores reject its full-history flag.
      const message = error instanceof Error ? error.message : String(error);
      if (!/include.?turns|paginated|thread\/turns\/list|full.history/i.test(message)) {
        throw error;
      }
    }
    const metadata = await deps.sendRequest(context, "thread/read", {
      threadId: providerThreadId,
      includeTurns: false,
    });
    const snapshot = parseThreadSnapshot("thread/read", metadata);
    const turns: CodexThreadTurnSnapshot[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 1_000; page += 1) {
      const response = await deps.sendRequest(context, "thread/turns/list", {
        threadId: providerThreadId,
        itemsView: "full",
        sortDirection: "asc",
        limit: 100,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      const record = readObject(response);
      const data = readArray(record, "data");
      if (!data) throw new Error("thread/turns/list response did not include turns.");
      if (
        data.some((turn) => {
          const view = readString(readObject(turn), "itemsView");
          return view !== undefined && view !== "full";
        })
      )
        throw new Error("Codex did not return full conversation items.");
      turns.push(
        ...parseThreadSnapshot("thread/turns/list", {
          threadId: snapshot.threadId,
          turns: data,
        }).turns,
      );
      cursor = readString(record, "nextCursor");
      if (!cursor) return { ...snapshot, turns };
      if (seenCursors.has(cursor)) throw new Error("Codex repeated a conversation page cursor.");
      seenCursors.add(cursor);
    }
    throw new Error("Codex conversation exceeds the supported import page limit.");
  }

  async function readThread(threadId: ThreadId): Promise<CodexThreadSnapshot> {
    const context = deps.requireSession(threadId);
    const providerThreadId = readResumeThreadId({
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing a provider resume thread id.");
    }

    return readThreadSnapshot(context, providerThreadId);
  }

  async function readExternalThread(input: {
    externalThreadId: string;
    cwd?: string;
    codexOptions?: CodexDiscoveryOptions;
  }): Promise<CodexThreadSnapshot> {
    const codexOptions = normalizeCodexDiscoveryOptions(input.codexOptions);
    const context =
      codexOptions !== undefined
        ? await deps.getOrCreateDiscoverySession(input.cwd?.trim() || process.cwd(), codexOptions)
        : await deps.resolveContextForDiscovery(undefined, input.cwd);
    return readThreadSnapshot(context, input.externalThreadId);
  }

  async function readExternalThreadPage(input: {
    externalThreadId: string;
    cursor?: string;
    cwd?: string;
    codexOptions?: CodexDiscoveryOptions;
  }): Promise<CodexThreadSnapshot & { nextCursor: string | null }> {
    const context = await deps.getOrCreateDiscoverySession(
      input.cwd?.trim() || process.cwd(),
      normalizeCodexDiscoveryOptions(input.codexOptions),
    );
    const turns: CodexThreadTurnSnapshot[] = [];
    let cursor = input.cursor;
    let bytes = 0;
    const seen = new Set(cursor ? [cursor] : []);
    for (let count = 0; count < 10; count += 1) {
      const page = await readImportTurnsPage(context, input.externalThreadId, cursor, "summary");
      const size = Buffer.byteLength(JSON.stringify(page.turns));
      if (size > 1024 * 1024) {
        throw new Error(
          "A Codex message is too large to display during import (over 1 MiB). The native conversation has not been truncated.",
        );
      }
      if (turns.length > 0 && bytes + size > 1024 * 1024) break;
      turns.push(...page.turns);
      bytes += size;
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
      if (seen.has(cursor)) throw new Error("Codex repeated a conversation history cursor.");
      seen.add(cursor);
    }
    return {
      threadId: input.externalThreadId,
      turns: turns.toReversed(),
      nextCursor: cursor ?? null,
    };
  }

  async function readStagedImportTurns(home: string, binaryPath: string, threadId: string) {
    const key = randomUUID();
    const options = { binaryPath, homePath: home, environment: { QOOQI_HOME: home } };
    try {
      const reader = await deps.createDiscoverySession(
        key,
        home,
        options,
        codexAuthFingerprintForOptions(options),
      );
      return await readImportTurnsPage(reader, threadId, undefined, "notLoaded");
    } finally {
      await deps.stopDiscoverySession(key);
    }
  }

  /** Codex resolves a paginated fork inside its own store and lists a copied rollout only after a fork has indexed it, oldest first; these indexing forks are never written. */
  async function readPublishedImportTurns(
    snapshot: Awaited<ReturnType<typeof stageCodexImportRollout>>,
    importHome: string,
    cwd: string,
    options: CodexDiscoveryOptions,
  ) {
    await publishCodexImportLineage(snapshot, importHome);
    const key = randomUUID();
    try {
      const reader = await deps.createDiscoverySession(
        key,
        cwd,
        options,
        codexAuthFingerprintForOptions(options),
      );
      reader.ignoresNotifications = true;
      for (const { threadId } of snapshot.lineage) {
        await deps.sendRequest(reader, "thread/fork", {
          threadId,
          ephemeral: true,
          excludeTurns: true,
          cwd,
        });
      }
      return await readImportTurnsPage(
        reader,
        snapshot.lineage.at(-1)!.threadId,
        undefined,
        "notLoaded",
      );
    } finally {
      await deps.stopDiscoverySession(key);
    }
  }

  async function forkThread(
    input: ProviderAdapterForkThreadInput,
    signal?: AbortSignal,
  ): Promise<ProviderForkThreadResult> {
    const threadId = input.threadId;
    const now = new Date().toISOString();
    let context: CodexSessionContext | undefined;
    let gatewaySessionLease: AgentGatewaySessionLease | undefined;
    let snapshot: Awaited<ReturnType<typeof stageCodexImportRollout>> | undefined;

    if (!input.expectedCodexContinuationGeneration) {
      throw new Error("Codex native fork requires a verified continuation source generation.");
    }

    try {
      signal?.throwIfAborted();
      const existing = deps.sessions.get(threadId);
      if (existing) {
        await deps.stopSession(threadId);
      }

      const sourceProviderThreadId = readResumeCursorThreadId(input.sourceResumeCursor);
      if (!sourceProviderThreadId) {
        throw new Error("Provider fork is missing the source thread resume id.");
      }

      if (input.codexImportSource) {
        if (!input.codexImportHome) throw new Error("Qooqi's Codex import storage is unavailable.");
        snapshot = await stageCodexImportRollout(
          input.codexImportSource,
          sourceProviderThreadId,
          signal,
        );
        signal?.throwIfAborted();
      }

      const resolvedCwd = input.cwd ?? (await ensureIsolatedScratchWorkspace(threadId));
      const session: ProviderSession = {
        provider: "codex",
        ...(input.backgroundCompactionEnabled ? { backgroundCompactionEnabled: true } : {}),
        ...(input.providerInstanceId
          ? { providerInstanceId: input.providerInstanceId }
          : input.modelSelection?.provider === "codex" && input.modelSelection.instanceId
            ? { providerInstanceId: input.modelSelection.instanceId }
            : {}),
        status: "connecting",
        runtimeMode: input.runtimeMode,
        model:
          input.modelSelection?.provider === "codex"
            ? normalizeCodexModelSlug(input.modelSelection.model)
            : undefined,
        cwd: resolvedCwd,
        threadId,
        createdAt: now,
        updatedAt: now,
      };

      const codexOptions = readCodexProviderOptions(
        input.providerOptions !== undefined ? { providerOptions: input.providerOptions } : {},
      );
      const normalizedCodexOptions = normalizeCodexDiscoveryOptions({
        ...codexOptions,
        ...(input.codexImportHome ? { codexImportHome: input.codexImportHome } : {}),
      });
      const codexBinaryPath = codexOptions.binaryPath ?? "codex";
      const codexHomePath = codexOptions.homePath;
      const codexShadowHomePath = codexOptions.shadowHomePath;
      const codexAccountId = codexOptions.accountId;
      const codexEnvironment = codexOptions.environment;
      const minimumVersion = resolveCodexThreadOpenMinimumVersion({
        runtimeMode: input.runtimeMode,
        threadOpenMethod: "thread/fork",
      });
      const cliVersion = await deps.assertSupportedCodexCliVersion({
        binaryPath: codexBinaryPath,
        cwd: resolvedCwd,
        ...(minimumVersion
          ? {
              minimumVersion,
              minimumVersionRequirement: "Codex thread resume and fork",
            }
          : {}),
        ...(codexHomePath ? { homePath: codexHomePath } : {}),
        ...(codexShadowHomePath ? { shadowHomePath: codexShadowHomePath } : {}),
        ...(codexAccountId ? { accountId: codexAccountId } : {}),
        ...(codexEnvironment ? { environment: codexEnvironment } : {}),
        ...(input.codexImportHome ? { codexImportHome: input.codexImportHome } : {}),
        expectedSharedContinuationGeneration: input.expectedCodexContinuationGeneration,
      });
      signal?.throwIfAborted();
      gatewaySessionLease = deps.agentGatewayMcp?.acquireSessionLease(threadId, {
        enableComputerControl: input.enableComputerControl === true,
      });
      const processLaunch = await deps.buildSessionProcessEnv(
        normalizedCodexOptions,
        input.expectedCodexContinuationGeneration,
      );
      signal?.throwIfAborted();
      const launchAuthFingerprint = processLaunch.authFingerprint;
      const lowerPriority = (await deps.runPromise(providerProcessPriorityEnabled)) as boolean;
      signal?.throwIfAborted();
      const child = deps.spawnAppServer({
        compactionArgs: input.backgroundCompactionEnabled
          ? codexBackgroundCompactionArgs(
              cliVersion,
              processLaunch.authTracking.sourceConfigSnapshot,
            )
          : [],
        lowerPriority,
        binaryPath: codexBinaryPath,
        cwd: resolvedCwd,
        env: processLaunch.env,
      });

      context = {
        ...(gatewaySessionLease ? { gatewaySessionLease } : {}),
        enableComputerControl:
          gatewaySessionLease !== undefined && input.enableComputerControl === true,
        ...(input.lifecycleGeneration !== undefined
          ? { lifecycleGeneration: input.lifecycleGeneration }
          : {}),
        session,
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

      deps.sessions.set(threadId, context);
      deps.attachProcessListeners(context);
      deps.emitLifecycleEvent(context, "session/connecting", "Starting codex app-server");

      await deps.sendRequest(context, "initialize", buildCodexInitializeParams());
      deps.assertContextAuthCurrent(context);
      await deps.writeMessage(context, { method: "initialized" });
      await deps.registerQooqiSkillsRoot(context);
      try {
        const accountReadResponse = await deps.sendRequest(context, "account/read", {});
        context.account = readCodexAccountSnapshot(accountReadResponse);
      } catch {}

      const normalizedModel =
        input.modelSelection?.provider === "codex"
          ? resolveCodexModelForAccount(
              normalizeCodexModelSlug(input.modelSelection.model),
              context.account,
            )
          : undefined;
      const serviceTier = resolveCodexServiceTier(input.modelSelection);
      if (serviceTier !== undefined) context.serviceTier = serviceTier;
      signal?.throwIfAborted();
      let lastTurnId: TurnId | undefined;
      const paginatedImport = snapshot !== undefined && snapshot.lineage.length > 0;
      const publishedSource =
        snapshot && paginatedImport
          ? await deps.readPublishedImportTurns(snapshot, input.codexImportHome!, resolvedCwd, {
              ...normalizedCodexOptions,
              expectedCodexContinuationGeneration: input.expectedCodexContinuationGeneration,
            })
          : undefined;
      signal?.throwIfAborted();
      if (input.requireCompletedSource) {
        const source =
          publishedSource ??
          (snapshot
            ? await readStagedImportTurns(
                snapshot.home,
                resolveExecutable(codexBinaryPath, { env: processLaunch.env }) ?? codexBinaryPath,
                sourceProviderThreadId,
              )
            : await readImportTurnsPage(context, sourceProviderThreadId, undefined, "notLoaded"));
        const lastTurn = source.turns.at(-1);
        const completedAt = lastTurn?.completedAt;
        const hasCompletionDate =
          typeof completedAt === "number"
            ? Number.isFinite(completedAt) && completedAt > 0
            : typeof completedAt === "string" && Number.isFinite(Date.parse(completedAt));
        const completed =
          lastTurn?.status === undefined
            ? hasCompletionDate
            : ["completed", "interrupted", "failed"].includes(lastTurn.status);
        if (lastTurn && !completed) {
          throw new Error(
            "Wait for the source Codex conversation to finish its turn before importing it.",
          );
        }
        lastTurnId = lastTurn?.id;
      }
      const forkParams = {
        ...(gatewaySessionLease
          ? { config: await deps.gatewayThreadConfig(context, gatewaySessionLease.connection) }
          : {}),
        threadId: sourceProviderThreadId,
        ...(snapshot && !paginatedImport ? { path: snapshot.snapshotPath } : {}),
        excludeTurns: true,
        deferGoalContinuation: true,
        ...(lastTurnId !== undefined ? { lastTurnId } : {}),
        ...(normalizedModel ? { model: normalizedModel } : {}),
        ...(serviceTier !== undefined ? { serviceTier } : {}),
        cwd: resolvedCwd,
        ...mapCodexRuntimeMode(input.runtimeMode),
      };

      deps.emitLifecycleEvent(
        context,
        "session/threadOpenRequested",
        `Forking Codex thread ${sourceProviderThreadId}.`,
      );
      signal?.throwIfAborted();
      const response = await deps
        .sendThreadOpenRequest(context, "thread/fork", forkParams)
        .catch((error: unknown) => {
          if (error instanceof Error && /identifies an in-progress turn/i.test(error.message)) {
            throw new Error(
              "Codex still reports this conversation's turn as in progress. Finish or stop it in Codex, then retry the import.",
              { cause: error },
            );
          }
          throw error;
        });
      const forkedProviderThreadId = readThreadIdFromResponse("thread/fork", response);

      deps.markSessionReadyAfterThreadOpen(context, {
        threadOpenMethod: "thread/fork",
        providerThreadId: forkedProviderThreadId,
      });

      return {
        threadId,
        resumeCursor: {
          threadId: forkedProviderThreadId,
        },
      };
    } catch (error) {
      const failureError =
        context?.terminalFailure?.error ??
        (error instanceof Error
          ? error
          : new Error("Failed to fork Codex thread.", { cause: error }));
      const cause = context?.transportError ?? failureError;
      const message = context?.terminalFailure?.message ?? failureError.message;
      if (context) {
        if (
          !context.terminalFailure &&
          (!context.stopping || context.failureStopping === true) &&
          deps.sessions.get(threadId) === context
        ) {
          deps.updateSession(context, {
            status: "error",
            lastError: message,
          });
          deps.emitErrorEvent(context, "session/threadForkFailed", message);
        }
        if (context.stopPromise) {
          await context.stopPromise;
        } else if (context.teardownError) {
          throw context.teardownError;
        } else {
          await deps.stopSessionContext(context);
        }
      } else {
        gatewaySessionLease?.release();
      }
      // `cause` already carries the caught error (or the transport error that explains it).
      const forkFailure = new Error(message, { cause });
      throw forkFailure;
    } finally {
      if (snapshot) await rm(snapshot.home, { recursive: true, force: true });
    }
  }

  async function findRevertBoundaryTurnId(
    context: CodexSessionContext,
    providerThreadId: string,
    numTurns: number,
  ): Promise<string | undefined> {
    let remaining = numTurns;
    let beforeTurnId: string | undefined;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    while (remaining > 0) {
      const response = await deps.sendRequest(context, "thread/turns/list", {
        threadId: providerThreadId,
        itemsView: "notLoaded",
        sortDirection: "desc",
        limit: Math.min(remaining, 100),
        ...(cursor !== undefined ? { cursor } : {}),
      });
      const record = readObject(response);
      const data = readArray(record, "data");
      if (!data) throw new Error("Codex returned an invalid history page.");
      for (const turn of data) {
        const turnId = readString(readObject(turn), "id");
        if (!turnId) throw new Error("Codex returned a history turn without an id.");
        beforeTurnId = turnId;
        remaining -= 1;
        if (remaining === 0) break;
      }
      cursor = readString(record, "nextCursor");
      if (!cursor || data.length === 0) break;
      if (seenCursors.has(cursor)) throw new Error("Codex repeated a conversation history cursor.");
      seenCursors.add(cursor);
    }
    return beforeTurnId;
  }

  /** Codex 0.156 replaced count-based thread/rollback with thread/revert; older app-servers keep the count-based request. */
  async function revertProviderThread(
    context: CodexSessionContext,
    providerThreadId: string,
    numTurns: number,
  ): Promise<unknown> {
    const rollback = () =>
      deps.sendRequest(context, "thread/rollback", { threadId: providerThreadId, numTurns });
    let beforeTurnId: string | undefined;
    try {
      beforeTurnId = await findRevertBoundaryTurnId(context, providerThreadId, numTurns);
    } catch (error) {
      if (!isUnsupportedCodexMethodError(error, "thread/turns/list")) throw error;
      return rollback();
    }
    if (beforeTurnId === undefined) {
      return deps.sendRequest(context, "thread/read", {
        threadId: providerThreadId,
        includeTurns: false,
      });
    }
    try {
      return await deps.sendRequest(context, "thread/revert", {
        threadId: providerThreadId,
        beforeTurnId,
      });
    } catch (error) {
      if (!isUnsupportedCodexMethodError(error, "thread/revert")) throw error;
      return rollback();
    }
  }

  async function rollbackThread(
    threadId: ThreadId,
    numTurns: number,
  ): Promise<CodexThreadSnapshot> {
    const context = deps.requireSession(threadId);
    const providerThreadId = readResumeThreadId({
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing a provider resume thread id.");
    }
    if (!Number.isInteger(numTurns) || numTurns < 1) {
      throw new Error("numTurns must be an integer >= 1.");
    }

    const response = await revertProviderThread(context, providerThreadId, numTurns);
    deps.updateSession(context, {
      status: "ready",
      activeTurnId: undefined,
    });
    return parseThreadSnapshot("thread/revert", response);
  }

  async function compactThread(threadId: ThreadId): Promise<void> {
    const context = deps.requireSession(threadId);
    const providerThreadId = readResumeThreadId({
      resumeCursor: context.session.resumeCursor,
    });
    if (!providerThreadId) {
      throw new Error("Session is missing a provider resume thread id.");
    }

    await Effect.logInfo("codex app-server compact requested", {
      threadId: context.session.threadId,
      providerThreadId,
      runtimeMode: context.session.runtimeMode,
      activeTurnId: context.session.activeTurnId ?? null,
    }).pipe(deps.runPromise);

    // Compaction outside a turn must not claim "running": no turn id exists to settle it back to ready.
    if (context.session.activeTurnId !== undefined) {
      deps.updateSession(context, {
        status: "running",
      });
    }
    deps.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "notification",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      ...(context.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: context.lifecycleGeneration }
        : {}),
      ...(context.session.activeTurnId ? { turnId: context.session.activeTurnId } : {}),
      method: "thread/compacting",
      message: "Compacting context",
      payload: {
        threadId: providerThreadId,
        state: "compacting",
      },
    });
    try {
      await deps.sendRequest(context, "thread/compact/start", {
        threadId: providerThreadId,
      });
      await Effect.logInfo("codex app-server compact start acknowledged", {
        threadId: context.session.threadId,
        providerThreadId,
      }).pipe(deps.runPromise);
    } catch (error) {
      deps.updateSession(context, {
        status: "error",
        lastError: error instanceof Error ? error.message : context.session.lastError,
      });
      await Effect.logWarning("codex app-server compact failed", {
        threadId: context.session.threadId,
        providerThreadId,
        cause: error,
      }).pipe(deps.runPromise);
      throw error;
    }
  }

  async function resolveApprovalRequest(
    context: CodexSessionContext,
    pendingRequest: PendingApprovalRequest,
    decision: ProviderApprovalDecision,
  ): Promise<void> {
    const requestedPermissions = pendingRequest.requestedPermissions ?? {};
    const grantedPermissions = {
      ...(requestedPermissions.network !== null && requestedPermissions.network !== undefined
        ? { network: requestedPermissions.network }
        : {}),
      ...(requestedPermissions.fileSystem !== null && requestedPermissions.fileSystem !== undefined
        ? { fileSystem: requestedPermissions.fileSystem }
        : {}),
    };
    const result =
      pendingRequest.method === "mcpServer/elicitation/request"
        ? {
            action:
              decision === "accept" || decision === "acceptForSession"
                ? ("accept" as const)
                : decision,
            content: null,
            _meta:
              decision === "acceptForSession" && pendingRequest.mcpSessionPersistenceAdvertised
                ? { persist: "session" as const }
                : null,
          }
        : pendingRequest.method === "item/permissions/requestApproval"
          ? {
              permissions:
                decision === "accept" || decision === "acceptForSession" ? grantedPermissions : {},
              scope: decision === "acceptForSession" ? ("session" as const) : ("turn" as const),
            }
          : { decision };
    await deps.writeMessage(context, {
      id: pendingRequest.jsonRpcId,
      result,
    });

    deps.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "notification",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      ...(context.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: context.lifecycleGeneration }
        : {}),
      method: "item/requestApproval/decision",
      turnId: pendingRequest.turnId,
      parentTurnId: pendingRequest.parentTurnId,
      itemId: pendingRequest.itemId,
      providerThreadId: pendingRequest.providerThreadId,
      providerParentThreadId: pendingRequest.providerParentThreadId,
      requestId: pendingRequest.requestId,
      requestKind: pendingRequest.requestKind,
      payload: {
        requestId: pendingRequest.requestId,
        requestKind: pendingRequest.requestKind,
        decision,
      },
    });
  }

  async function resolveRemainingSessionApprovalRequests(
    context: CodexSessionContext,
  ): Promise<void> {
    const remainingRequests = Array.from(context.pendingApprovals.values()).filter((request) =>
      approvalSessionGrantWidensSessionPolicy(request.requestKind),
    );
    for (const pendingRequest of remainingRequests) {
      context.pendingApprovals.delete(pendingRequest.requestId);
      await deps.resolveApprovalRequest(context, pendingRequest, "acceptForSession");
    }
  }

  async function respondToRequest(
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ): Promise<void> {
    const context = deps.requireSession(threadId);
    const pendingRequest = context.pendingApprovals.get(requestId);
    if (!pendingRequest) {
      throw new Error(`Unknown pending approval request: ${requestId}`);
    }

    context.pendingApprovals.delete(requestId);
    const isPermissionRequest = isPermissionApprovalRequest(pendingRequest);
    // acceptForSession widens every later approval, so only command/file-change prompts set it; MCP tool requests persist via _meta.persist.
    const overridesSessionPolicy =
      decision === "acceptForSession" &&
      approvalSessionGrantWidensSessionPolicy(pendingRequest.requestKind);
    if (overridesSessionPolicy) {
      context.sessionApprovalOverride = CODEX_ALWAYS_ALLOW_SESSION_TURN_OVERRIDES;
    }
    await deps.resolveApprovalRequest(context, pendingRequest, decision);
    if (decision === "cancel" && (isPermissionRequest || pendingRequest.requestKind === "tool")) {
      await deps.interruptTurn(threadId, pendingRequest.turnId, pendingRequest.providerThreadId);
    }
    if (overridesSessionPolicy) {
      await resolveRemainingSessionApprovalRequests(context);
    }
  }

  async function resolveUserInputRequest(
    context: CodexSessionContext,
    pendingRequest: PendingUserInputRequest,
    answers: ProviderUserInputAnswers,
  ): Promise<void> {
    const codexAnswers = toCodexUserInputAnswers(answers);
    // The pending entry survives a failed write so the request stays answerable; dropping it first strands codex on an unanswerable id.
    await deps.writeMessage(context, {
      id: pendingRequest.jsonRpcId,
      result: {
        answers: codexAnswers,
      },
    });
    context.pendingUserInputs.delete(pendingRequest.requestId);

    deps.emitEvent({
      id: EventId.makeUnsafe(randomUUID()),
      kind: "notification",
      provider: "codex",
      threadId: context.session.threadId,
      createdAt: new Date().toISOString(),
      ...(context.lifecycleGeneration !== undefined
        ? { lifecycleGeneration: context.lifecycleGeneration }
        : {}),
      method: "item/tool/requestUserInput/answered",
      turnId: pendingRequest.turnId,
      parentTurnId: pendingRequest.parentTurnId,
      itemId: pendingRequest.itemId,
      providerThreadId: pendingRequest.providerThreadId,
      providerParentThreadId: pendingRequest.providerParentThreadId,
      requestId: pendingRequest.requestId,
      payload: {
        requestId: pendingRequest.requestId,
        answers: codexAnswers,
      },
    });
  }

  async function respondToUserInput(
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
  ): Promise<void> {
    const context = deps.requireSession(threadId);
    const pendingRequest = context.pendingUserInputs.get(requestId);
    if (!pendingRequest) {
      throw new Error(`Unknown pending user-input request: ${requestId}`);
    }

    await resolveUserInputRequest(context, pendingRequest, answers);
  }

  /** Abnormal paths drop an entry even when its write fails: the request is abandoned and a surviving entry would leak into the next turn. */
  async function settlePendingHumanRequests(
    context: CodexSessionContext,
    reason: string,
    owner?: { readonly providerThreadId: string; readonly turnId?: TurnId },
  ): Promise<void> {
    const belongs = (pending: PendingApprovalRequest | PendingUserInputRequest) =>
      !owner ||
      (pending.providerThreadId === owner.providerThreadId &&
        (owner.turnId === undefined || pending.turnId === owner.turnId));
    const pendingApprovals = Array.from(context.pendingApprovals.values()).filter(belongs);
    const pendingUserInputs = Array.from(context.pendingUserInputs.values()).filter(belongs);
    if (pendingApprovals.length === 0 && pendingUserInputs.length === 0) {
      return;
    }

    log.info("settling pending codex human requests", {
      threadId: context.session.threadId,
      reason,
      pendingApprovals: pendingApprovals.length,
      pendingUserInputs: pendingUserInputs.length,
    });

    for (const pendingRequest of pendingApprovals) {
      try {
        await deps.resolveApprovalRequest(context, pendingRequest, "cancel");
      } catch (error) {
        log.warn("failed to settle pending codex approval request", {
          threadId: context.session.threadId,
          reason,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        context.pendingApprovals.delete(pendingRequest.requestId);
      }
    }

    for (const pendingRequest of pendingUserInputs) {
      try {
        await resolveUserInputRequest(context, pendingRequest, {});
      } catch (error) {
        log.warn("failed to settle pending codex user-input request", {
          threadId: context.session.threadId,
          reason,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        context.pendingUserInputs.delete(pendingRequest.requestId);
      }
    }
  }

  return {
    sendTurn,
    steerTurn,
    startReview,
    interruptTurn,
    isTurnActive,
    isAwaitingHumanResponse,
    abandonTurn,
    readThread,
    readExternalThread,
    readExternalThreadPage,
    forkThread,
    readPublishedImportTurns,
    rollbackThread,
    compactThread,
    resolveApprovalRequest,
    respondToRequest,
    respondToUserInput,
    hasPendingHumanRequests,
    settlePendingHumanRequests,
    retireGatewayTurn,
  };
}
