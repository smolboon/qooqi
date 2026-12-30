import { isDeepStrictEqual } from "node:util";
import {
  type ChatAttachment,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationThreadShell,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type PendingClaudeCacheReview,
  type ProviderInteractionMode,
  type ProviderKind,
  type ProviderMentionReference,
  type ProviderReviewTarget,
  type ProviderSession,
  type ProviderSkillReference,
  type ProviderStartOptions,
  type ProviderTurnStartResult,
  type RuntimeMode,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import { MCP_CONNECTORS_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { assessClaudeCache } from "@qooqi/shared/claudeCache";
import { parseComputerInvocation } from "@qooqi/shared/computerInvocation";
import { resolveApiModelId } from "@qooqi/shared/model";
import { buildProjectFoldersPreamble } from "@qooqi/shared/projectFolders";
import { resolveModelSelectionInstanceId } from "@qooqi/shared/providerInstances";
import { resolveThreadWorkspaceState } from "@qooqi/shared/threadEnvironment";
import { resolveExecutionWorkingDirectory, resolveWslWorkspace } from "@qooqi/shared/wslBridge";
import { Cause, Deferred, Duration, Effect, Option } from "effect";

import { gatewayWakeOperationId } from "../../../agentGateway/gatewayWake.ts";
import { isServerBetaFeatureEnabled } from "../../../betaFeatureGate.ts";
import { canvasTurnContext } from "../../../canvasTurnContext.ts";
import { checkpointRefForThreadMessageStart } from "../../../checkpointing/Utils.ts";
import { computerActivationMetadata } from "../../../computer/computerActivation.ts";
import {
  ProviderAdapterValidationError,
  type ProviderServiceError,
} from "../../../provider/Errors.ts";
import { appendAppSnapPromptContext } from "../../../provider/appSnapPromptContext.ts";
import { claudeCacheForModel } from "../../../provider/claudeCacheObservation.ts";
import { projectConnectorMentions } from "../../../provider/connectorMentionContext.ts";
import { activeThreadGoal, providerGoalPromptOverheadChars } from "../../../provider/goalMode.ts";
import { extractPromptSkillTokenNames } from "../../../provider/promptSkillReferences.ts";
import { resolveProviderDispatchAttachments } from "../../../provider/providerAttachmentPaths.ts";
import {
  buildInlineSkillInstructions,
  formatInlineSkillInstructions,
  loadInlineSkillBlocks,
  selectSkillsToInline,
} from "../../../provider/skillPromptInjection.ts";
import {
  appendThreadMentionContextBlocks,
  resolveThreadMentionPromptProjection,
  threadMentionContextSuffix,
} from "../../../provider/threadMentionContext.ts";
import {
  NATIVE_REVIEW_ATTACHMENTS_UNSUPPORTED,
  STEER_TARGET_TURN_NOT_RUNNING,
} from "../../Errors.ts";
import {
  buildForkBootstrapText,
  buildHandoffBootstrapText,
  buildPriorTranscriptBootstrap,
  hasNativeAssistantMessagesBefore,
  listImportedForkMessages,
  listPriorTranscriptMessages,
} from "../../handoff.ts";
import type { ProviderIntentEvent } from "../../providerIntentClassification.ts";
import {
  type BootstrapContextSelection,
  PRE_TURN_BASELINE_REF_PROBE_TIMEOUT,
  PROVIDER_INPUT_SAFETY_MARGIN_CHARS,
  type PendingContextBootstrapAttempt,
  type ProviderContextLifecycleEvidence,
  type ProviderContextLifecycleReason,
  availableProviderContextChars,
  availableThreadMentionContextChars,
  claudeCacheReviewCoversObservation,
  debugModePromptOverheadChars,
  isStaleClaudeResumeError,
  normalizeSkillMentionTextForProvider,
  persistsPriorTranscriptBootstrap,
  providerPromptOverflowIssue,
  resolveSubagentProviderThreadId,
  serverCommandId,
  sidechatBoundaryInstruction,
  toNonEmptyProviderInput,
  withProviderThreadStatePrompts,
  wrapProviderContext,
} from "./classify.ts";
import type { ReactorContext } from "./context.ts";
import type { ContextLifecycle } from "./contextLifecycle.ts";
import type { SessionEnsure } from "./sessionEnsure.ts";

export function createTurnDispatchPrompt(
  ctx: ReactorContext,
  contextLifecycle: ContextLifecycle,
  sessionEnsure: SessionEnsure,
) {
  const dispatchTurnForThreadCore = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly sourceEventSequence: number;
    readonly completionEventSequence?: number;
    readonly messageId: string;
    readonly messageText: string;
    readonly dispatchOrigin: "user" | "automation" | "agent";
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly skills?: ReadonlyArray<ProviderSkillReference>;
    readonly mentions?: ReadonlyArray<ProviderMentionReference>;
    readonly reviewTarget?: ProviderReviewTarget;
    readonly modelSelection?: ModelSelection;
    readonly providerOptions?: ProviderStartOptions;
    readonly enableComputerControl?: boolean;
    readonly computerControlMode?: "off" | "request" | "chat";
    readonly computerControlGeneration?: number;
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly dispatchMode?: "queue" | "steer";
    readonly antigravitySteeringSession?: ProviderSession;
    readonly expectedActiveTurnId?: TurnId;
    readonly turnKind?: "user" | "goal-continuation";
    readonly usageLimitRecovery?: NonNullable<OrchestrationThreadShell["usageLimitRecovery"]>;
    readonly createdAt: string;
    readonly cacheReviewSource?: Extract<
      ProviderIntentEvent,
      { type: "thread.turn-start-requested" }
    >;
    readonly acceptedCacheReview?: PendingClaudeCacheReview;
    readonly claudeCompactionCancellation?: Deferred.Deferred<void>;
    readonly claudeCompactionUsesPersistedProfile?: boolean;
  }) {
    const thread = yield* ctx.resolveThread(input.threadId);
    if (!thread) {
      return;
    }
    if (input.reviewTarget !== undefined && (input.attachments?.length ?? 0) > 0) {
      return yield* new ProviderAdapterValidationError({
        provider: thread.modelSelection.provider,
        operation: "thread.turn.start",
        issue: NATIVE_REVIEW_ATTACHMENTS_UNSUPPORTED,
      });
    }
    const executingIntentSequence = input.completionEventSequence ?? input.sourceEventSequence;
    let usageLimitAdmissionSequence: number | undefined;
    if ((input.dispatchMode ?? "queue") !== "steer" && thread.parentThreadId == null) {
      const settings = yield* ctx.serverSettings.getSettings;
      if (
        input.usageLimitRecovery &&
        (!settings.autoResumeAfterUsageLimits ||
          settings.usageLimitRecoveryEpoch !== input.usageLimitRecovery.policyEpoch)
      )
        return;
      if (settings.autoResumeAfterUsageLimits) {
        yield* ctx.orchestrationEngine.dispatch({
          type: "thread.usage-limit.admit",
          ...(input.usageLimitRecovery ? { recoveryId: input.usageLimitRecovery.id } : {}),
          commandId: serverCommandId("usage-limit-send-admission"),
          threadId: input.threadId,
          admissionSequence: executingIntentSequence,
          policyEpoch: input.usageLimitRecovery?.policyEpoch ?? settings.usageLimitRecoveryEpoch,
          createdAt: new Date().toISOString(),
        });
        usageLimitAdmissionSequence = executingIntentSequence;
        if (input.usageLimitRecovery) {
          const admitted = yield* ctx.resolveThreadShell(input.threadId);
          const admissionSettings = yield* ctx.serverSettings.getSettings;
          if (
            !admissionSettings.autoResumeAfterUsageLimits ||
            admissionSettings.usageLimitRecoveryEpoch !== input.usageLimitRecovery.policyEpoch ||
            admitted?.usageLimitRecovery?.id !== input.usageLimitRecovery.id ||
            admitted.usageLimitRecovery.state !== "resuming" ||
            admitted.usageLimitRecoverySource?.bindingKey !== "admission" ||
            admitted.usageLimitRecoverySource.admissionSequence !== executingIntentSequence
          )
            return;
        }
      }
    }
    const hubContextPacket = yield* (
      Option.isSome(ctx.projectAgentService)
        ? ctx.projectAgentService.value.formatContextPacketForTurn(input.threadId)
        : Effect.succeed("")
    ).pipe(Effect.catch(() => Effect.succeed("")));
    const mateContextSection = Option.isSome(ctx.mateService)
      ? yield* ctx.mateService.value.formatContextForTurn({
          threadId: input.threadId,
          messageId: input.messageId,
        })
      : "";
    const projectContextPacket = [hubContextPacket, mateContextSection]
      .filter((block) => block.trim().length > 0)
      .join("\n\n");
    const threadProject = yield* ctx.resolveThreadWorkspaceProject(thread);
    const threadWorktreePath =
      resolveThreadWorkspaceState({
        envMode: thread.envMode,
        worktreePath: thread.worktreePath,
      }) === "worktree-ready"
        ? thread.worktreePath
        : null;
    const projectCwd = threadWorktreePath ?? threadProject?.workspaceRoot;
    const guestWorkspace =
      (threadProject?.additionalFolders?.length ?? 0) > 0 &&
      (input.modelSelection?.provider ?? thread.modelSelection.provider) === "antigravity" &&
      projectCwd !== undefined
        ? resolveWslWorkspace(projectCwd)
        : null;
    const worktreeSource = threadWorktreePath ? (threadProject?.workspaceRoot ?? null) : null;
    const guestSource =
      guestWorkspace && worktreeSource ? resolveWslWorkspace(worktreeSource) : null;
    const projectFoldersPreamble =
      threadProject && projectCwd
        ? buildProjectFoldersPreamble({
            primaryFolder: guestWorkspace?.linuxPath ?? projectCwd,
            additionalFolders: guestWorkspace
              ? (threadProject.additionalFolders ?? []).map((path) =>
                  resolveExecutionWorkingDirectory(path),
                )
              : (threadProject.additionalFolders ?? []),
            worktreeOf:
              guestSource &&
              guestSource.distribution.toLowerCase() === guestWorkspace?.distribution.toLowerCase()
                ? guestSource.linuxPath
                : worktreeSource,
          })
        : null;
    const canvasContext = yield* Effect.tryPromise({
      try: () =>
        canvasTurnContext(
          ctx.serverConfig.stateDir,
          input.threadId,
          input.modelSelection?.provider ?? thread.modelSelection.provider,
        ),
      catch: (error) => error,
    }).pipe(Effect.catch(() => Effect.succeed("")));
    const projectContext = [projectContextPacket, projectFoldersPreamble ?? "", canvasContext]
      .filter((block) => block.trim().length > 0)
      .join("\n\n");
    const debugPromptOverheadChars = debugModePromptOverheadChars(input.interactionMode);
    const goalPromptOverheadChars = providerGoalPromptOverheadChars(activeThreadGoal(thread));
    const providerPromptOverheadChars = debugPromptOverheadChars + goalPromptOverheadChars;
    const computerInvocation =
      input.dispatchOrigin === "user" ? parseComputerInvocation(input.messageText) : null;
    const authoredMessageText = computerInvocation
      ? computerInvocation.prompt || "Use Qooqi Computer for this task."
      : input.messageText;
    const resolveTypedSkills =
      input.dispatchOrigin !== "agent" &&
      input.turnKind !== "goal-continuation" &&
      extractPromptSkillTokenNames(authoredMessageText).length > 0;
    const hasSkills = resolveTypedSkills || (input.skills?.length ?? 0) > 0;
    const projectContextPrefix = projectContext.trim().length > 0 ? `${projectContext}\n\n` : "";
    const promptWithProjectContext = `${projectContextPrefix}${authoredMessageText}`;
    const connectorMentionProjection = projectConnectorMentions({
      mentions: input.mentions,
      enabled: isServerBetaFeatureEnabled(MCP_CONNECTORS_BETA_FEATURE),
    });
    const threadMentionProjection = yield* resolveThreadMentionPromptProjection({
      mentions: connectorMentionProjection.otherMentions,
      snapshotQuery: ctx.projectionSnapshotQuery,
      maxTotalContextChars: availableThreadMentionContextChars(
        promptWithProjectContext,
        providerPromptOverheadChars +
          threadMentionContextSuffix(connectorMentionProjection.contextBlocks).length,
      ),
    });
    const mentionContextBlocks = [
      ...threadMentionProjection.contextBlocks,
      ...connectorMentionProjection.contextBlocks,
    ];
    const messageText = appendThreadMentionContextBlocks({
      text: promptWithProjectContext,
      contextBlocks: mentionContextBlocks,
    });
    let mentionContextSuffix = threadMentionContextSuffix(mentionContextBlocks);
    const providerMentions = threadMentionProjection.providerMentions;
    const providerThread = yield* ctx.resolveProviderSessionThread(input.threadId);
    const subagentProviderThreadId = providerThread
      ? resolveSubagentProviderThreadId(thread.id, providerThread.id)
      : undefined;
    if (providerThread && subagentProviderThreadId) {
      const steerProvider = (providerThread.session?.providerName ??
        providerThread.modelSelection.provider) as ProviderKind;
      const steerInstanceId =
        providerThread.session?.providerInstanceId ?? providerThread.modelSelection.instanceId;
      const steerClaudeConfigDir =
        steerProvider === "claudeAgent" && hasSkills
          ? yield* ctx.resolveClaudeSkillConfigDir(providerThread.id, steerInstanceId)
          : undefined;
      const steerSkills = yield* ctx.resolveTurnSkills({
        provider: steerProvider,
        threadId: providerThread.id,
        instanceId: steerInstanceId,
        claudeConfigDir: steerClaudeConfigDir,
        cwd: yield* ctx.resolveProjectedThreadWorkspaceCwd(
          steerProvider === "codex" ? providerThread : thread,
        ),
        messageText: authoredMessageText,
        attached: input.skills,
        resolveTypedSkills,
      });
      const steerSkillInlineText =
        steerSkills !== undefined && steerSkills.length > 0
          ? yield* Effect.tryPromise(() =>
              buildInlineSkillInstructions({
                provider: steerProvider,
                skills: steerSkills,
                maxChars: Math.max(
                  0,
                  PROVIDER_SEND_TURN_MAX_INPUT_CHARS -
                    messageText.length -
                    PROVIDER_INPUT_SAFETY_MARGIN_CHARS -
                    providerPromptOverheadChars,
                ),
              }),
            ).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to inline portable skill instructions", {
                  threadId: input.threadId,
                  error,
                }).pipe(Effect.as("")),
              ),
            )
          : "";
      const steerMessageWithSkills = steerSkillInlineText
        ? `${messageText}\n\n${steerSkillInlineText}`
        : messageText;
      const composedSteerInput = withProviderThreadStatePrompts({
        interactionMode: input.interactionMode,
        goal: activeThreadGoal(thread),
        text: normalizeSkillMentionTextForProvider({
          provider: steerProvider,
          messageText: appendAppSnapPromptContext(
            steerMessageWithSkills,
            input.attachments,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS - providerPromptOverheadChars,
          ),
          skills: steerSkills,
          claudeConfigDir: steerClaudeConfigDir,
        }),
      });
      if (
        providerPromptOverheadChars > 0 &&
        composedSteerInput.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      ) {
        return yield* new ProviderAdapterValidationError({
          provider: steerProvider,
          operation: "thread.turn.start",
          issue: providerPromptOverflowIssue(goalPromptOverheadChars),
        });
      }
      const normalizedSteerInput = toNonEmptyProviderInput(composedSteerInput);
      const normalizedSteerAttachments = yield* resolveProviderDispatchAttachments({
        attachments: input.attachments,
        attachmentsDir: ctx.serverConfig.attachmentsDir,
        repository: ctx.managedAttachments,
        threadId: input.threadId,
        messageId: input.messageId,
        provider: steerProvider,
        operation: "thread.turn.start",
      });
      yield* ctx.providerService.steerSubagent({
        threadId: providerThread.id,
        providerThreadId: subagentProviderThreadId,
        ...(normalizedSteerInput ? { input: normalizedSteerInput } : {}),
        ...(normalizedSteerAttachments.length > 0
          ? { attachments: normalizedSteerAttachments }
          : {}),
        ...(steerSkills !== undefined ? { skills: steerSkills } : {}),
        ...(providerMentions !== undefined ? { mentions: providerMentions } : {}),
      });
      return;
    }
    const interactiveChat =
      input.dispatchOrigin === "user" &&
      input.turnKind !== "goal-continuation" &&
      input.usageLimitRecovery === undefined &&
      input.reviewTarget === undefined
        ? worktreeSource
          ? { projectRoot: worktreeSource }
          : {}
        : undefined;
    const activation = computerActivationMetadata(input);
    const requestedMode = activation.computerControlMode;
    const generation = activation.computerControlGeneration;
    const computerService = Option.getOrUndefined(ctx.computerService);
    const enableComputerControl = input.claudeCompactionCancellation
      ? input.claudeCompactionUsesPersistedProfile
        ? (input.enableComputerControl ?? false)
        : Option.isSome(ctx.gatewaySessions) && ctx.gatewaySessions.value.computerControlProvisioned
          ? ctx.gatewaySessions.value.computerControlProvisioned(input.threadId, "claudeAgent")
          : (ctx.threadSessionComputerControl.get(input.threadId) ?? false)
      : computerService === undefined
        ? activation.enableComputerControl
        : input.turnKind === "goal-continuation"
          ? computerService.manager.canContinueChatControl(input.threadId)
          : input.dispatchMode === "steer" && requestedMode === "off"
            ? false
            : yield* Effect.promise(() =>
                computerService.manager.admitControl(
                  input.threadId,
                  requestedMode,
                  generation,
                  requestedMode === "request" && computerInvocation !== null,
                ),
              );
    yield* Effect.logDebug("provider command reactor computer inputs", {
      threadId: input.threadId,
      mode: activation.computerControlMode,
      generation,
      enableComputerControl,
    });
    const transcriptBoundaryMessageId =
      input.turnKind === "goal-continuation" ? undefined : input.messageId;
    let selectedProvider =
      input.modelSelection?.provider ??
      ctx.threadSessionModelSelections.get(input.threadId)?.provider ??
      thread.session?.providerName ??
      thread.modelSelection.provider;
    const registerPriorTranscriptBootstrapOnFreshStart =
      selectedProvider === "opencode" &&
      listPriorTranscriptMessages(thread, transcriptBoundaryMessageId).length > 0;
    const spawnedSelection = ctx.threadSessionModelSelections.get(input.threadId);
    const sessionModelSelection =
      input.modelSelection ??
      (spawnedSelection !== undefined &&
      resolveModelSelectionInstanceId(spawnedSelection) ===
        resolveModelSelectionInstanceId(thread.modelSelection) &&
      !isDeepStrictEqual(spawnedSelection, thread.modelSelection)
        ? thread.modelSelection
        : undefined);
    const antigravitySteer = input.antigravitySteeringSession;
    const guardedSteerSession =
      input.expectedActiveTurnId !== undefined
        ? yield* ctx.resolveLiveProviderSession(input.threadId)
        : undefined;
    if (
      input.expectedActiveTurnId !== undefined &&
      (guardedSteerSession?.status !== "running" ||
        guardedSteerSession.activeTurnId !== input.expectedActiveTurnId)
    ) {
      return yield* new ProviderAdapterValidationError({
        provider: selectedProvider,
        operation: "turn/steer.stale",
        issue: STEER_TARGET_TURN_NOT_RUNNING,
      });
    }
    const existingSteerSession = guardedSteerSession ?? antigravitySteer;
    const {
      activeSessionBeforeEnsure,
      activeSession,
      nativeResumeSucceeded,
      nativeResumeFailed,
      nativeSessionRestarted,
      computerControlRestartDeferred,
      forkComputerControl,
    } = existingSteerSession
      ? {
          activeSessionBeforeEnsure: existingSteerSession,
          activeSession: existingSteerSession,
          nativeResumeSucceeded: false,
          nativeResumeFailed: false,
          nativeSessionRestarted: false,
          computerControlRestartDeferred: false,
          forkComputerControl: undefined,
        }
      : yield* ctx.awaitClaudeCompactionPreparation(
          sessionEnsure.ensureSessionForThread(input.threadId, input.createdAt, {
            interactiveChat,
            ...(sessionModelSelection !== undefined
              ? { modelSelection: sessionModelSelection }
              : {}),
            ...(input.providerOptions !== undefined
              ? { providerOptions: input.providerOptions }
              : {}),
            ...(input.dispatchMode === "steer"
              ? {}
              : {
                  enableComputerControl,
                  deferChatComputerEnable:
                    input.dispatchOrigin === "user" &&
                    requestedMode === "chat" &&
                    computerInvocation === null,
                }),
            ...(input.runtimeMode !== undefined ? { runtimeMode: input.runtimeMode } : {}),
            ...(registerPriorTranscriptBootstrapOnFreshStart
              ? { registerPriorTranscriptBootstrapOnFreshStart: true }
              : {}),
          }),
          input.claudeCompactionCancellation,
        );
    // ensureSessionForThread is authoritative: a stopped projected session can name the old provider after a model switch.
    selectedProvider = activeSession.provider;
    if (activeSession.provider === "claudeAgent" && input.dispatchMode !== "steer") {
      const latestThread = yield* ctx.resolveThreadShell(input.threadId);
      const pendingReview = latestThread?.claudeCacheReview;
      if (input.acceptedCacheReview) {
        if (
          !(yield* ctx.isClaudeReviewAuthorized(
            input.threadId,
            input.acceptedCacheReview.reviewId,
            "responding",
          ))
        )
          return;
      } else if (pendingReview) return;
      const cacheReviewSource = input.cacheReviewSource;
      const reviewsColdCache =
        cacheReviewSource !== undefined &&
        input.dispatchOrigin === "user" &&
        (yield* ctx.serverSettings.getSettings.pipe(
          Effect.map((settings) => settings.providers.claudeAgent.confirmColdCacheResume),
          Effect.catch(() => Effect.succeed(false)),
        ));
      const nativeObservation =
        reviewsColdCache && ctx.providerService.getClaudeCacheObservation
          ? yield* ctx.awaitClaudeCompactionPreparation(
              ctx.providerService
                .getClaudeCacheObservation(input.threadId)
                .pipe(Effect.catch(() => Effect.succeed(undefined))),
              input.claudeCompactionCancellation,
            )
          : undefined;
      const requestedSelection = input.modelSelection ?? thread.modelSelection;
      const observation = claudeCacheForModel(
        nativeObservation,
        requestedSelection.provider === "claudeAgent"
          ? resolveApiModelId(requestedSelection)
          : undefined,
      );
      const assessment = assessClaudeCache(observation, Date.now());
      if (
        cacheReviewSource &&
        observation &&
        assessment.requiresConfirmation &&
        !/^\/compact(?:\s|$)/.test(input.messageText.trim()) &&
        (!input.acceptedCacheReview ||
          !claudeCacheReviewCoversObservation(input.acceptedCacheReview, observation))
      ) {
        const createdAt = new Date().toISOString();
        const hold = {
          sourceEventSequence: input.sourceEventSequence,
          session: {
            threadId: input.threadId,
            runtimeMode: activeSession.runtimeMode,
            providerName: activeSession.provider,
            status: "ready" as const,
            lastError: null,
            activeTurnId: null,
            updatedAt: createdAt,
          },
        };
        yield* ctx.setClaudeCacheReview(
          input.threadId,
          {
            reviewId: `claude-cache:${cacheReviewSource.eventId}:${crypto.randomUUID()}`,
            messageId: MessageId.makeUnsafe(input.messageId),
            sourceEventSequence: cacheReviewSource.sequence,
            assessment: { ...observation, state: assessment.state },
            requestedAt: cacheReviewSource.payload.createdAt,
            ...(cacheReviewSource.payload.sourceProposedPlan
              ? { sourceProposedPlan: cacheReviewSource.payload.sourceProposedPlan }
              : {}),
            status: "pending",
            createdAt,
          },
          pendingReview?.reviewId ?? null,
          hold,
        );
        return;
      }
    }
    if (sessionModelSelection !== undefined && guardedSteerSession === undefined) {
      ctx.threadSessionModelSelections.set(input.threadId, sessionModelSelection);
    }
    if (input.dispatchMode !== "steer" && computerControlRestartDeferred !== true) {
      // A fork provisions the parent-derived flag and a deferred restart provisions nothing, so the resolved value must not overwrite the cache.
      ctx.threadSessionComputerControl.set(
        input.threadId,
        forkComputerControl ?? enableComputerControl,
      );
    }
    const completionContext =
      input.cacheReviewSource &&
      ((input.cacheReviewSource.payload.dispatchOrigin ?? "user") === "user" ||
        gatewayWakeOperationId(input.cacheReviewSource.payload.messageId) !== null) &&
      input.dispatchMode !== "steer" &&
      input.reviewTarget === undefined &&
      !input.messageText.trimStart().startsWith("/")
        ? yield* ctx.gatewayOperations.completions.claimContext(
            input.threadId,
            input.completionEventSequence ?? input.sourceEventSequence,
            Math.max(
              0,
              Math.min(
                16_000,
                PROVIDER_SEND_TURN_MAX_INPUT_CHARS -
                  input.messageText.length -
                  mentionContextSuffix.length -
                  providerPromptOverheadChars -
                  PROVIDER_INPUT_SAFETY_MARGIN_CHARS,
              ),
            ),
          )
        : "";
    mentionContextSuffix += completionContext;
    const sidechatBoundary = sidechatBoundaryInstruction(thread);
    const boundaryMessageText =
      sidechatBoundary !== null
        ? `<sidechat_boundary>\n${sidechatBoundary}\n</sidechat_boundary>\n\n<latest_user_message>\n${authoredMessageText}\n</latest_user_message>`
        : authoredMessageText;
    const bootstrapBudgetMessageText = `${projectContextPrefix}${boundaryMessageText}${mentionContextSuffix}`;
    const shouldBootstrapHandoff =
      thread.handoff?.bootstrapStatus === "pending" &&
      !hasNativeAssistantMessagesBefore(thread, transcriptBoundaryMessageId);
    const handoffBootstrapAvailableChars = availableProviderContextChars({
      tag: "handoff_context",
      messageText: bootstrapBudgetMessageText,
      wrapLatestUserMessage: true,
      reservedChars: providerPromptOverheadChars,
    });
    const handoffBootstrapText =
      shouldBootstrapHandoff && handoffBootstrapAvailableChars > 0
        ? buildHandoffBootstrapText(thread, handoffBootstrapAvailableChars)
        : null;
    if (
      shouldBootstrapHandoff &&
      thread.handoff?.sourceEnvironmentId !== undefined &&
      !handoffBootstrapText
    ) {
      return yield* new ProviderAdapterValidationError({
        provider: selectedProvider as ProviderKind,
        operation: "thread.turn.start",
        issue:
          "Shorten the message to leave room for the conversation handed off from the other computer.",
      });
    }
    if (
      providerPromptOverheadChars > 0 &&
      withProviderThreadStatePrompts({
        interactionMode: input.interactionMode,
        goal: activeThreadGoal(thread),
        text: bootstrapBudgetMessageText,
      }).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    ) {
      return yield* new ProviderAdapterValidationError({
        provider: selectedProvider as ProviderKind,
        operation: "thread.turn.start",
        issue: providerPromptOverflowIssue(goalPromptOverheadChars),
      });
    }
    const interruptEscalation = ctx.pendingInterruptEscalations.get(input.threadId);
    const priorEscalationEvidence = interruptEscalation?.evidence;
    const hasPendingFreshSessionTranscriptBootstrap = ctx.freshSessionContextBootstrapThreadIds.has(
      input.threadId,
    );
    const hasPendingRollbackTranscriptBootstrap = ctx.rollbackContextBootstrapThreadIds.has(
      input.threadId,
    );
    const hasPendingPriorTranscriptBootstrap =
      hasPendingFreshSessionTranscriptBootstrap ||
      hasPendingRollbackTranscriptBootstrap ||
      (input.dispatchMode !== "steer" && priorEscalationEvidence?.recapText != null);
    const shouldBootstrapSidechatContext =
      thread.sidechatSourceThreadId !== null &&
      ctx.sidechatContextBootstrapThreadIds.has(input.threadId) &&
      !hasNativeAssistantMessagesBefore(thread, transcriptBoundaryMessageId) &&
      !shouldBootstrapHandoff &&
      !hasPendingRollbackTranscriptBootstrap &&
      (!hasPendingFreshSessionTranscriptBootstrap || selectedProvider === "opencode");
    const sidechatBootstrapAvailableChars = availableProviderContextChars({
      tag: "sidechat_context",
      messageText: bootstrapBudgetMessageText,
      wrapLatestUserMessage: false,
      reservedChars: providerPromptOverheadChars,
    });
    const sidechatBootstrapText =
      shouldBootstrapSidechatContext && sidechatBootstrapAvailableChars > 0
        ? buildForkBootstrapText(thread, sidechatBootstrapAvailableChars)
        : null;
    const hasSidechatBootstrapContent =
      shouldBootstrapSidechatContext && listImportedForkMessages(thread).length > 0;
    if (
      input.reviewTarget === undefined &&
      hasSidechatBootstrapContent &&
      sidechatBootstrapAvailableChars === 0
    ) {
      return yield* new ProviderAdapterValidationError({
        provider: selectedProvider as ProviderKind,
        operation: "thread.turn.start",
        issue:
          "The latest message is too long to include the sidechat context required by this provider session. Shorten the message and retry.",
      });
    }
    const shouldBootstrapPriorTranscriptContext =
      ((selectedProvider === "opencode" &&
        activeSessionBeforeEnsure === undefined &&
        !nativeResumeSucceeded) ||
        hasPendingPriorTranscriptBootstrap) &&
      !shouldBootstrapHandoff &&
      !shouldBootstrapSidechatContext;

    const priorTranscriptMessages = listPriorTranscriptMessages(
      thread,
      transcriptBoundaryMessageId,
    );
    const hasPriorTranscriptBootstrapContent =
      shouldBootstrapPriorTranscriptContext && priorTranscriptMessages.length > 0;
    const priorTranscriptBootstrapAvailableChars = availableProviderContextChars({
      tag: "thread_context",
      messageText: bootstrapBudgetMessageText,
      wrapLatestUserMessage: true,
      reservedChars: providerPromptOverheadChars,
    });
    if (
      input.reviewTarget === undefined &&
      hasPendingPriorTranscriptBootstrap &&
      shouldBootstrapPriorTranscriptContext &&
      priorTranscriptBootstrapAvailableChars === 0 &&
      hasPriorTranscriptBootstrapContent
    ) {
      return yield* new ProviderAdapterValidationError({
        provider: selectedProvider as ProviderKind,
        operation: "thread.turn.start",
        issue:
          "The latest message is too long to include the transcript context required by the restarted provider session. Shorten the message and retry.",
      });
    }
    const priorTranscriptBootstrap =
      shouldBootstrapPriorTranscriptContext && priorTranscriptBootstrapAvailableChars > 0
        ? buildPriorTranscriptBootstrap(
            thread,
            transcriptBoundaryMessageId,
            priorTranscriptBootstrapAvailableChars,
          )
        : null;
    const priorTranscriptBootstrapText = priorTranscriptBootstrap?.text ?? null;
    const restartReason: ProviderContextLifecycleReason = interruptEscalation
      ? "interrupt-escalation"
      : nativeResumeFailed
        ? "native-resume-failed"
        : ctx.rollbackContextBootstrapThreadIds.has(input.threadId)
          ? "conversation-rebuilt"
          : ctx.freshSessionContextBootstrapThreadIds.has(input.threadId)
            ? ctx.forkFromEarlierTurnContextThreadIds.has(input.threadId)
              ? "fork-from-earlier-turn"
              : "fresh-session"
            : "native-history-unavailable";
    const followsProviderHandoff = ctx.providerHandoffContextThreadIds.delete(input.threadId);
    let providerContextLifecycleEvidence: ProviderContextLifecycleEvidence | null =
      !followsProviderHandoff &&
      input.reviewTarget === undefined &&
      input.dispatchMode !== "steer" &&
      !shouldBootstrapHandoff &&
      !shouldBootstrapSidechatContext &&
      priorTranscriptMessages.length > 0 &&
      (priorTranscriptBootstrapText !== null ||
        (nativeSessionRestarted && !nativeResumeSucceeded) ||
        priorEscalationEvidence != null)
        ? {
            nativeHistory:
              priorEscalationEvidence?.nativeHistory ??
              (nativeResumeSucceeded ? "available" : "unavailable"),
            recapText: priorTranscriptBootstrapText,
            ...(priorTranscriptBootstrap ? { recapCoverage: priorTranscriptBootstrap } : {}),
            reason: restartReason,
            sessionRestarted:
              nativeSessionRestarted || priorEscalationEvidence?.sessionRestarted === true,
          }
        : null;
    if (interruptEscalation && providerContextLifecycleEvidence !== null) {
      interruptEscalation.evidence = providerContextLifecycleEvidence;
    }
    const selectedBootstrapContext: BootstrapContextSelection | null =
      handoffBootstrapText !== null
        ? { tag: "handoff_context", contextText: handoffBootstrapText, wrapLatestUserMessage: true }
        : sidechatBootstrapText !== null
          ? {
              tag: "sidechat_context",
              contextText: sidechatBootstrapText,
              wrapLatestUserMessage: false,
            }
          : priorTranscriptBootstrapText !== null
            ? {
                tag: "thread_context",
                contextText: priorTranscriptBootstrapText,
                wrapLatestUserMessage: true,
              }
            : null;
    const composeProviderInput = (bootstrap: BootstrapContextSelection | null): string =>
      `${projectContextPrefix}${
        bootstrap
          ? wrapProviderContext({ ...bootstrap, messageText: boundaryMessageText })
          : boundaryMessageText
      }`;
    const providerWorkspaceCwd =
      activeSession.cwd ?? (yield* ctx.resolveProjectedThreadWorkspaceCwd(thread));
    const claudeConfigDir =
      selectedProvider === "claudeAgent" && hasSkills
        ? yield* ctx.resolveClaudeSkillConfigDir(
            activeSession.threadId,
            activeSession.providerInstanceId,
          )
        : undefined;
    const turnSkills = yield* ctx.resolveTurnSkills({
      provider: selectedProvider as ProviderKind,
      threadId: activeSession.threadId,
      instanceId: activeSession.providerInstanceId,
      claudeConfigDir,
      cwd: providerWorkspaceCwd,
      messageText: authoredMessageText,
      attached: input.skills,
      resolveTypedSkills,
    });
    const inlineSkillBlocks: ReadonlyMap<string, string> =
      turnSkills !== undefined && turnSkills.length > 0
        ? yield* Effect.tryPromise(() =>
            loadInlineSkillBlocks(
              selectSkillsToInline({
                provider: selectedProvider as ProviderKind,
                skills: turnSkills,
              }),
            ),
          ).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to inline portable skill instructions", {
                threadId: input.threadId,
                error,
              }).pipe(Effect.as(new Map<string, string>())),
            ),
          )
        : new Map<string, string>();
    const finalizeProviderInput = (bootstrap: BootstrapContextSelection | null) => {
      // Native control commands must remain the first token in every mode.
      if (
        selectedProvider === "claudeAgent" &&
        /^\/compact(?:\s|$)/.test(input.messageText.trim())
      ) {
        return input.messageText.trim();
      }
      const withMentionContext = `${composeProviderInput(bootstrap)}${mentionContextSuffix}`;
      const promptWithoutSkills = withProviderThreadStatePrompts({
        interactionMode: input.interactionMode,
        goal: activeThreadGoal(thread),
        text: withMentionContext,
      });
      const skillInlineText =
        turnSkills !== undefined && turnSkills.length > 0
          ? formatInlineSkillInstructions({
              skills: selectSkillsToInline({
                provider: selectedProvider as ProviderKind,
                skills: turnSkills,
                claudeConfigDir,
                ...(input.dispatchMode === "steer" ? {} : { providerInput: promptWithoutSkills }),
              }),
              blocks: inlineSkillBlocks,
              maxChars: Math.max(
                0,
                PROVIDER_SEND_TURN_MAX_INPUT_CHARS -
                  promptWithoutSkills.length -
                  PROVIDER_INPUT_SAFETY_MARGIN_CHARS,
              ),
            })
          : "";
      const withSkills = skillInlineText
        ? `${withMentionContext}\n\n${skillInlineText}`
        : withMentionContext;
      return toNonEmptyProviderInput(
        withProviderThreadStatePrompts({
          interactionMode: input.interactionMode,
          goal: activeThreadGoal(thread),
          text: normalizeSkillMentionTextForProvider({
            provider: selectedProvider as ProviderKind,
            messageText: appendAppSnapPromptContext(
              withSkills,
              input.attachments,
              PROVIDER_SEND_TURN_MAX_INPUT_CHARS - providerPromptOverheadChars,
            ),
            skills: turnSkills,
            claudeConfigDir,
          }),
        }),
      );
    };
    const normalizedInput = finalizeProviderInput(selectedBootstrapContext);
    const normalizedAttachments = yield* resolveProviderDispatchAttachments({
      attachments: input.attachments,
      attachmentsDir: ctx.serverConfig.attachmentsDir,
      repository: ctx.managedAttachments,
      threadId: input.threadId,
      messageId: input.messageId,
      provider: selectedProvider as ProviderKind,
      operation: "thread.turn.start",
    });
    const sessionModelSwitch = (yield* ctx.providerService.getCapabilities(
      selectedProvider as ProviderKind,
    )).sessionModelSwitch;
    const requestedModelSelection =
      input.modelSelection ??
      ctx.threadSessionModelSelections.get(input.threadId) ??
      thread.modelSelection;
    const modelForTurn =
      sessionModelSwitch === "unsupported"
        ? activeSession.model !== undefined
          ? {
              ...requestedModelSelection,
              model: activeSession.model,
            }
          : requestedModelSelection
        : requestedModelSelection;
    const providerTurnInput = {
      threadId: input.threadId,
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
      ...(turnSkills !== undefined ? { skills: turnSkills } : {}),
      ...(providerMentions !== undefined ? { mentions: providerMentions } : {}),
      ...(modelForTurn !== undefined && !existingSteerSession
        ? { modelSelection: modelForTurn }
        : {}),
      ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
    };
    // Baseline capture may time out but provider execution must never bypass an Undo that owns this checkout; wait outside the deadline.
    const withProviderWorkspaceLease = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      providerWorkspaceCwd
        ? ctx.withCancelableClaudeCompactionLease(
            input.threadId,
            effect,
            input.claudeCompactionCancellation,
            providerWorkspaceCwd,
          )
        : effect;
    const claudeChat = selectedProvider === "claudeAgent" ? interactiveChat : undefined;
    const usePreparedClaudeCompaction =
      claudeChat &&
      input.dispatchMode !== "steer" &&
      !input.acceptedCacheReview &&
      !input.claudeCompactionCancellation &&
      !input.messageText.trimStart().startsWith("/");
    const claudeDispatchOptions =
      input.claudeCompactionCancellation || claudeChat
        ? {
            ...(input.claudeCompactionCancellation
              ? { claudeCompactionCancellation: input.claudeCompactionCancellation }
              : {}),
            ...(claudeChat ? { interactiveChat: claudeChat } : {}),
            ...(usePreparedClaudeCompaction ? { usePreparedClaudeCompaction: true as const } : {}),
          }
        : undefined;
    const sendQueuedProviderTurn = (messageText: string | undefined) =>
      withProviderWorkspaceLease(
        Effect.gen(function* () {
          if (input.acceptedCacheReview && input.completionEventSequence !== undefined) {
            const response = ctx.pendingClaudeCacheResponses.get(input.completionEventSequence);
            if (response) {
              yield* ctx.cancelClaudeCompactionFromJournal(
                input.threadId,
                input.completionEventSequence,
                response.cancelled,
              );
              if (yield* Deferred.isDone(response.cancelled)) {
                return yield* new ProviderAdapterValidationError({
                  provider: selectedProvider,
                  operation: "thread.turn.start",
                  issue: "The saved send was cancelled before delivery.",
                });
              }
            }
          }
          if (
            input.acceptedCacheReview &&
            !(yield* ctx.isClaudeReviewAuthorized(
              input.threadId,
              input.acceptedCacheReview.reviewId,
              "responding",
            ))
          ) {
            return yield* new ProviderAdapterValidationError({
              provider: selectedProvider,
              operation: "thread.turn.start",
              issue: "The saved send was cancelled before delivery.",
            });
          }
          if (input.claudeCompactionCancellation) {
            yield* ctx.cancelClaudeCompactionFromJournal(
              input.threadId,
              input.sourceEventSequence,
              input.claudeCompactionCancellation,
            );
            yield* ctx.requireClaudeCompactionPreparationActive(input.claudeCompactionCancellation);
          }
          if (input.usageLimitRecovery) {
            const current = (yield* ctx.orchestrationEngine.getReadModel()).threads.find(
              (entry) => entry.id === input.threadId,
            );
            const settings = yield* ctx.serverSettings.getSettings.pipe(
              Effect.mapError(
                () =>
                  new ProviderAdapterValidationError({
                    provider: selectedProvider,
                    operation: "thread.turn.start",
                    issue: "Recovery settings could not be verified before delivery.",
                  }),
              ),
            );
            if (
              current?.usageLimitRecovery?.id !== input.usageLimitRecovery.id ||
              current.usageLimitRecovery.state !== "resuming" ||
              !settings.autoResumeAfterUsageLimits ||
              settings.usageLimitRecoveryEpoch !== input.usageLimitRecovery.policyEpoch
            ) {
              return yield* new ProviderAdapterValidationError({
                provider: selectedProvider,
                operation: "thread.turn.start",
                issue: "The automatic continuation was cancelled before delivery.",
              });
            }
          }
          const turnInput = {
            ...providerTurnInput,
            ...(messageText ? { input: messageText } : {}),
          };
          return yield* claudeDispatchOptions
            ? ctx.providerService.sendTurn(turnInput, claudeDispatchOptions)
            : ctx.providerService.sendTurn(turnInput);
        }),
      );

    let baselineFailure: string | undefined;
    let checkpointPreparation: "captured" | "not-applicable" | "unavailable" = "unavailable";
    let hubPreparation: "completed" | "not-applicable" | "unavailable" = "unavailable";
    let checkpointCaptureCwd: string | undefined;
    const captureMessageStartCheckpoint = Effect.gen(function* () {
      if ((input.dispatchMode ?? "queue") === "steer") {
        checkpointPreparation = "not-applicable";
        return;
      }

      const currentThread = yield* ctx.resolveThreadShell(input.threadId);
      if (!currentThread) {
        checkpointPreparation = "not-applicable";
        return;
      }

      const cwd = yield* ctx.resolveProjectedThreadWorkspaceCwd(currentThread);
      if (!cwd || !(yield* ctx.checkpointStore.isGitRepository(cwd))) {
        checkpointPreparation = "not-applicable";
        return;
      }

      checkpointCaptureCwd = cwd;
      yield* ctx.turnCheckpointCoordinator.withWorkspaceLease(
        cwd,
        ctx.checkpointStore.captureCheckpoint({
          cwd,
          checkpointRef: checkpointRefForThreadMessageStart(
            input.threadId,
            MessageId.makeUnsafe(input.messageId),
          ),
          skipIfExists: true,
        }),
      );
      checkpointPreparation = "captured";
    }).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        baselineFailure = [baselineFailure, Cause.pretty(cause)].filter(Boolean).join("\n");
        return Effect.logWarning("failed to capture provider turn start checkpoint", {
          threadId: input.threadId,
          messageId: input.messageId,
          cause: Cause.pretty(cause),
        });
      }),
    );

    const capturePreTurnBaselines = Effect.all(
      [
        captureMessageStartCheckpoint,
        ctx.hubOutputReactor.captureBaselineBeforeTurn(input.threadId).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (result.status === "failed") {
                baselineFailure = [baselineFailure, result.detail].filter(Boolean).join("\n");
              } else {
                hubPreparation = result.status;
              }
            }),
          ),
        ),
      ],
      { concurrency: 2, discard: true },
    ).pipe(
      Effect.timeoutOption(ctx.preTurnBaselineTimeout),
      Effect.flatMap((captured) =>
        Effect.gen(function* () {
          // Publication may finish before interruption stops the assignment; probe only this message's exact ref, never recapture.
          if (checkpointPreparation === "unavailable" && checkpointCaptureCwd !== undefined) {
            const existing = yield* ctx.checkpointStore
              .hasCheckpointRef({
                cwd: checkpointCaptureCwd,
                checkpointRef: checkpointRefForThreadMessageStart(
                  input.threadId,
                  MessageId.makeUnsafe(input.messageId),
                ),
              })
              .pipe(
                Effect.timeoutOption(PRE_TURN_BASELINE_REF_PROBE_TIMEOUT),
                Effect.catch(() => Effect.succeed(Option.none())),
              );
            if (Option.isSome(existing) && existing.value) checkpointPreparation = "captured";
          }
          const checkpointUnavailable = checkpointPreparation === "unavailable";
          const hubUnavailable = hubPreparation === "unavailable";
          if (!checkpointUnavailable && !hubUnavailable) return;
          if (Option.isSome(captured) && baselineFailure === undefined) return;
          const unavailable =
            checkpointUnavailable && hubUnavailable
              ? "checkpoint and Hub baselines"
              : checkpointUnavailable
                ? "checkpoint baseline"
                : "Hub baseline";
          const consequence =
            checkpointUnavailable && hubUnavailable
              ? "Checkpoint diff, file undo and Hub output indexing may be unavailable."
              : checkpointUnavailable
                ? `Checkpoint diff and file undo may be unavailable. ${hubPreparation === "completed" ? "Completed Hub preparation is preserved." : "Hub preparation is not applicable to this workspace."}`
                : `Hub output indexing may be unavailable. ${checkpointPreparation === "captured" ? "The independently prepared checkpoint is preserved." : "Checkpoint capture is not applicable to this workspace."}`;
          const detail = `${Option.isNone(captured) ? `The pre-turn ${unavailable} did not finish within ${Duration.toMillis(ctx.preTurnBaselineTimeout)}ms.` : `The pre-turn ${unavailable} could not be prepared.`} The turn continued. ${consequence}${baselineFailure === undefined ? "" : ` ${baselineFailure}`}`;
          return yield* (
            hubPreparation !== "unavailable"
              ? Effect.void
              : ctx.hubOutputReactor.cancelPendingTurnBaseline(input.threadId)
          ).pipe(
            Effect.andThen(
              ctx.orchestrationEngine.dispatch({
                type: "thread.activity.append",
                commandId: serverCommandId("checkpoint-baseline-skipped"),
                threadId: input.threadId,
                activity: {
                  id: EventId.makeUnsafe(
                    `checkpoint-baseline-skipped:${checkpointRefForThreadMessageStart(input.threadId, MessageId.makeUnsafe(input.messageId))}`,
                  ),
                  tone: "info",
                  kind: "checkpoint.baseline.skipped",
                  summary: `Turn continued without ${unavailable}`,
                  payload: {
                    detail,
                    messageId: input.messageId,
                    checkpointBaseline: checkpointPreparation,
                    // Keep the legacy key compatible with persisted activities.
                    studioPreparation: hubPreparation,
                  },
                  turnId: null,
                  createdAt: input.createdAt,
                },
                createdAt: input.createdAt,
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("failed to surface skipped pre-turn baseline", { error }),
            ),
            Effect.asVoid,
          );
        }),
      ),
    );
    const cancelPendingHubBaseline = ctx.hubOutputReactor.cancelPendingTurnBaseline(input.threadId);
    const priorTranscriptBootstrapRetiresOnAcceptedTurn =
      shouldBootstrapPriorTranscriptContext &&
      (priorTranscriptBootstrapText !== null || !hasPriorTranscriptBootstrapContent);
    const specializedBootstrapCompletesFreshSessionContext =
      handoffBootstrapText !== null || sidechatBootstrapText !== null;
    let pendingContextBootstrapAttempt: PendingContextBootstrapAttempt | undefined;
    let startedTurn: ProviderTurnStartResult | undefined;

    if (input.reviewTarget !== undefined) {
      yield* capturePreTurnBaselines;
      startedTurn = yield* withProviderWorkspaceLease(
        Effect.suspend(() =>
          ctx.providerService.startReview({
            threadId: input.threadId,
            target: input.reviewTarget!,
          }),
        ),
      ).pipe(Effect.onError(() => cancelPendingHubBaseline));
    } else if (input.dispatchMode === "steer") {
      startedTurn = yield* withProviderWorkspaceLease(
        Effect.gen(function* () {
          if (input.claudeCompactionCancellation) {
            yield* ctx.cancelClaudeCompactionFromJournal(
              input.threadId,
              input.sourceEventSequence,
              input.claudeCompactionCancellation,
            );
            yield* ctx.requireClaudeCompactionPreparationActive(input.claudeCompactionCancellation);
          }
          const turnInput = {
            ...providerTurnInput,
            ...(normalizedInput ? { input: normalizedInput } : {}),
          };
          return yield* antigravitySteer?.activeTurnId
            ? ctx.providerService.steerTurn(turnInput, {
                expectedTurnId: input.expectedActiveTurnId ?? antigravitySteer.activeTurnId,
                onSteerDeliveryFailure: (detail) =>
                  ctx
                    .appendProviderFailureActivity({
                      threadId: input.threadId,
                      kind: "provider.turn.start.failed",
                      summary: "Antigravity could not deliver the steering message.",
                      detail,
                      turnId: null,
                      messageId: MessageId.makeUnsafe(input.messageId),
                      createdAt: new Date().toISOString(),
                    })
                    .pipe(
                      Effect.catch((cause) =>
                        Effect.logWarning(
                          "could not record Antigravity steering delivery failure",
                          {
                            threadId: input.threadId,
                            messageId: input.messageId,
                            cause,
                          },
                        ),
                      ),
                      Effect.asVoid,
                    ),
              })
            : ctx.providerService.steerTurn(
                turnInput,
                input.expectedActiveTurnId !== undefined
                  ? { ...claudeDispatchOptions, expectedTurnId: input.expectedActiveTurnId }
                  : claudeDispatchOptions,
              );
        }),
      );
    } else {
      yield* ctx
        .awaitClaudeCompactionPreparation(
          capturePreTurnBaselines,
          input.claudeCompactionCancellation,
        )
        .pipe(Effect.onError(() => cancelPendingHubBaseline));
      const tracksDroidContextAcceptance =
        activeSession?.provider === "droid" &&
        (sidechatBootstrapText !== null || priorTranscriptBootstrapText !== null);
      const tracksDurableContextAcceptance =
        selectedProvider !== "codex" &&
        persistsPriorTranscriptBootstrap(selectedProvider) &&
        ((hasPendingFreshSessionTranscriptBootstrap &&
          (priorTranscriptBootstrapRetiresOnAcceptedTurn ||
            specializedBootstrapCompletesFreshSessionContext)) ||
          (hasPendingRollbackTranscriptBootstrap && priorTranscriptBootstrapRetiresOnAcceptedTurn));
      // Only Codex awaits a turn/start ack; other adapters launch before acceptance, so their terminal success confirms recovery.
      const tracksEscalationAcceptance =
        interruptEscalation !== undefined && selectedProvider !== "codex";
      pendingContextBootstrapAttempt =
        tracksDroidContextAcceptance || tracksDurableContextAcceptance || tracksEscalationAcceptance
          ? {
              clearSidechat:
                sidechatBootstrapText !== null || priorTranscriptBootstrapText !== null,
              clearFreshSessionTranscript:
                priorTranscriptBootstrapText !== null ||
                (tracksDurableContextAcceptance && hasPendingFreshSessionTranscriptBootstrap),
              clearRollbackTranscript:
                priorTranscriptBootstrapText !== null ||
                (tracksDurableContextAcceptance && priorTranscriptBootstrapRetiresOnAcceptedTurn),
              completeDurablePriorTranscript:
                tracksDurableContextAcceptance && hasPendingFreshSessionTranscriptBootstrap,
              lifecycleEvidence: providerContextLifecycleEvidence,
              lifecycleEvidenceCreatedAt: input.createdAt,
              ...(interruptEscalation ? { interruptEscalation } : {}),
            }
          : undefined;
      if (pendingContextBootstrapAttempt) {
        ctx.pendingContextBootstrapAttempts.set(input.threadId, pendingContextBootstrapAttempt);
      }
      const ensureSessionForStaleRetry = sessionEnsure.ensureSessionForThread(
        input.threadId,
        input.createdAt,
        {
          interactiveChat,
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          ...(input.providerOptions !== undefined
            ? { providerOptions: input.providerOptions }
            : {}),
          enableComputerControl,
          ...(input.runtimeMode !== undefined ? { runtimeMode: input.runtimeMode } : {}),
        },
      );
      const replayWithTranscriptBootstrap = (
        cause: ProviderServiceError,
        preserveActiveRuntime = false,
      ) =>
        Effect.gen(function* () {
          yield* ctx.clearStaleProviderResumeState({
            threadId: input.threadId,
            cause,
            ...(preserveActiveRuntime ? { preserveActiveRuntime: true } : {}),
          });
          yield* ensureSessionForStaleRetry;

          const retryBootstrap =
            priorTranscriptBootstrapAvailableChars > 0
              ? buildPriorTranscriptBootstrap(
                  thread,
                  transcriptBoundaryMessageId,
                  priorTranscriptBootstrapAvailableChars,
                )
              : null;
          const retryBootstrapText = retryBootstrap?.text ?? null;
          providerContextLifecycleEvidence = {
            nativeHistory: "unavailable",
            recapText: retryBootstrapText,
            ...(retryBootstrap ? { recapCoverage: retryBootstrap } : {}),
            reason: interruptEscalation ? "interrupt-escalation" : "native-resume-failed",
            sessionRestarted: !preserveActiveRuntime,
          };
          if (interruptEscalation) {
            interruptEscalation.evidence = providerContextLifecycleEvidence;
          }
          const retryNormalizedInput = finalizeProviderInput(
            retryBootstrapText !== null
              ? {
                  tag: "thread_context",
                  contextText: retryBootstrapText,
                  wrapLatestUserMessage: true,
                }
              : null,
          );

          yield* Effect.logWarning(
            "provider command reactor retrying claude turn after stale resume",
            {
              threadId: input.threadId,
              messageId: input.messageId,
              bootstrappedPriorTranscript: retryBootstrapText !== null,
            },
          );
          return yield* sendQueuedProviderTurn(retryNormalizedInput);
        });
      const sentTurn = yield* sendQueuedProviderTurn(normalizedInput).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (selectedProvider !== "claudeAgent" || !isStaleClaudeResumeError(error)) {
              return yield* Effect.fail(error);
            }

            // Stale-resume errors can be transient CLI or session-file races, so retry the native resume id once before the transcript bootstrap.
            if (!ctx.providerService.stopRuntimeSession) {
              return yield* replayWithTranscriptBootstrap(error);
            }
            // Background tasks share the runtime subprocess, so stopping it for a resume retry would kill them; recover via transcript bootstrap.
            const liveBackgroundTasks = ctx.providerService.hasLiveRuntimeTasks
              ? yield* ctx.providerService.hasLiveRuntimeTasks({ threadId: input.threadId })
              : false;
            if (liveBackgroundTasks) {
              yield* Effect.logWarning(
                "provider command reactor skipping native resume retry: live background tasks",
                {
                  threadId: input.threadId,
                  messageId: input.messageId,
                },
              );
              return yield* replayWithTranscriptBootstrap(error, true);
            }
            yield* ctx.providerService
              .stopRuntimeSession({ threadId: input.threadId })
              .pipe(Effect.catch(() => Effect.void));
            yield* ensureSessionForStaleRetry;
            yield* Effect.logWarning(
              "provider command reactor retrying claude turn with native resume",
              {
                threadId: input.threadId,
                messageId: input.messageId,
              },
            );
            return yield* sendQueuedProviderTurn(normalizedInput).pipe(
              Effect.catch((retryError) =>
                isStaleClaudeResumeError(retryError)
                  ? replayWithTranscriptBootstrap(retryError)
                  : Effect.fail(retryError),
              ),
            );
          }),
        ),
        Effect.onError(() =>
          Effect.gen(function* () {
            yield* Effect.sync(() => {
              if (
                pendingContextBootstrapAttempt &&
                ctx.pendingContextBootstrapAttempts.get(input.threadId) ===
                  pendingContextBootstrapAttempt
              ) {
                ctx.pendingContextBootstrapAttempts.delete(input.threadId);
              }
            });
            yield* cancelPendingHubBaseline;
          }),
        ),
      );
      startedTurn = sentTurn;
      if (completionContext)
        ctx.acceptedCompletionContexts.add(
          input.completionEventSequence ?? input.sourceEventSequence,
        );
      if (!pendingContextBootstrapAttempt) {
        ctx.completeInterruptEscalation(input.threadId, interruptEscalation);
      }
      if (pendingContextBootstrapAttempt) {
        // Claude can replace recovery evidence while retrying a stale resume.
        // Refresh it before reconciling a terminal event that preceded send's return.
        pendingContextBootstrapAttempt.lifecycleEvidence = providerContextLifecycleEvidence;
        pendingContextBootstrapAttempt.turnId = sentTurn.turnId;
        const terminalEvent = pendingContextBootstrapAttempt.terminalEvent;
        if (terminalEvent?.turnId === sentTurn.turnId) {
          if (
            terminalEvent.type !== "turn.completed" ||
            terminalEvent.payload.state !== "completed"
          ) {
            ctx.pendingContextBootstrapAttempts.delete(input.threadId);
          } else {
            yield* contextLifecycle.completePendingContextBootstrapAttempt(
              input.threadId,
              pendingContextBootstrapAttempt,
              terminalEvent,
            );
          }
        }
      }
      if (
        providerContextLifecycleEvidence !== null &&
        pendingContextBootstrapAttempt === undefined
      ) {
        yield* contextLifecycle.retainAndAppendProviderContextLifecycleActivity(
          contextLifecycle.toProviderContextLifecycleActivityRecord({
            threadId: input.threadId,
            turnId: sentTurn.turnId,
            provider: selectedProvider as ProviderKind,
            evidence: providerContextLifecycleEvidence,
            createdAt: input.createdAt,
          }),
        );
      }
    }
    if (input.reviewTarget !== undefined) {
      ctx.completeInterruptEscalation(input.threadId, interruptEscalation);
    }
    if (handoffBootstrapText && thread.handoff !== null && input.reviewTarget === undefined) {
      yield* ctx.orchestrationEngine.dispatch({
        type: "thread.meta.update",
        commandId: serverCommandId("handoff-bootstrap-complete"),
        threadId: input.threadId,
        handoff: {
          ...thread.handoff,
          bootstrapStatus: "completed",
        },
      });
    }
    if (
      shouldBootstrapSidechatContext &&
      input.reviewTarget === undefined &&
      input.dispatchMode !== "steer" &&
      pendingContextBootstrapAttempt === undefined &&
      (sidechatBootstrapText !== null || !hasSidechatBootstrapContent)
    ) {
      ctx.sidechatContextBootstrapThreadIds.delete(input.threadId);
    }
    const retiresPriorTranscriptBootstrap =
      priorTranscriptBootstrapRetiresOnAcceptedTurn &&
      input.reviewTarget === undefined &&
      input.dispatchMode !== "steer" &&
      pendingContextBootstrapAttempt === undefined;
    const completesSpecializedBootstrapImmediately =
      specializedBootstrapCompletesFreshSessionContext &&
      input.reviewTarget === undefined &&
      input.dispatchMode !== "steer" &&
      pendingContextBootstrapAttempt === undefined;
    if (retiresPriorTranscriptBootstrap || completesSpecializedBootstrapImmediately) {
      let durableCompletionSucceeded = true;
      if (
        hasPendingFreshSessionTranscriptBootstrap &&
        persistsPriorTranscriptBootstrap(selectedProvider) &&
        ctx.providerService.completePriorTranscriptBootstrap
      ) {
        durableCompletionSucceeded =
          yield* contextLifecycle.persistPriorTranscriptBootstrapCompletion(
            input.threadId,
            selectedProvider,
          );
      }
      if (durableCompletionSucceeded) {
        ctx.freshSessionContextBootstrapThreadIds.delete(input.threadId);
        ctx.forkFromEarlierTurnContextThreadIds.delete(input.threadId);
        if (retiresPriorTranscriptBootstrap) {
          ctx.rollbackContextBootstrapThreadIds.delete(input.threadId);
        }
        ctx.sidechatContextBootstrapThreadIds.delete(input.threadId);
      }
    }
    return startedTurn === undefined
      ? undefined
      : {
          ...startedTurn,
          ...(usageLimitAdmissionSequence !== undefined ? { usageLimitAdmissionSequence } : {}),
        };
  });

  return { dispatchTurnForThreadCore };
}

export type TurnDispatchPrompt = ReturnType<typeof createTurnDispatchPrompt>;
