import { isDeepStrictEqual } from "node:util";
import {
  type ModelSelection,
  ProviderKind,
  type ProviderSession,
  type ProviderStartOptions,
  type RuntimeMode,
  type ThreadId,
} from "@qooqi/contracts";
import { claudeSelectionRequiresRestart } from "@qooqi/shared/model";
import { projectFoldersSessionIssue } from "@qooqi/shared/projectFolders";
import {
  isProviderKind,
  mergeProviderStartOptions,
  providerStartOptionsFromInstance,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import { providerStartOptionsFromServerSettings } from "@qooqi/shared/serverSettings";
import { resolveThreadWorkspaceState } from "@qooqi/shared/threadEnvironment";
import { Effect, Option, Schema } from "effect";

import { isServerBetaFeatureEnabled } from "../../../betaFeatureGate.ts";
import { resolveThreadWorkspaceCwd } from "../../../checkpointing/Utils.ts";
import { isServerGroupsEnabled } from "../../../projectAgent/groupsBetaGate.ts";
import { ProviderAdapterValidationError } from "../../../provider/Errors.ts";
import type { ProviderInteractiveChat } from "../../../provider/Services/ProviderAdapter.ts";
import { providerDisabledSettingsMessage } from "../../../provider/enabledProviderAdapter.ts";
import { resolveForkSourceCutoff } from "../../forkSourceCutoff.ts";
import { providerWorkspaceChanged } from "../../projectRelocationPaths.ts";
import {
  hasBoundProviderSession,
  isOpenCodeCompatibleResumeError,
  persistsPriorTranscriptBootstrap,
  shouldDropResumeCursorForProviderOptionsChange,
  shouldRestartForProviderOptionsChange,
} from "./classify.ts";
import type { ReactorContext } from "./context.ts";
import type { ContextLifecycle } from "./contextLifecycle.ts";

export function createSessionEnsure(ctx: ReactorContext, contextLifecycle: ContextLifecycle) {
  const resolveActiveSession = (threadId: ThreadId) =>
    ctx.providerService
      .listSessions()
      .pipe(Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)));

  const ensureSessionForThread = Effect.fnUntraced(function* (
    threadId: ThreadId,
    createdAt: string,
    options?: {
      readonly modelSelection?: ModelSelection;
      readonly providerOptions?: ProviderStartOptions;
      readonly enableComputerControl?: boolean;
      readonly deferChatComputerEnable?: boolean;
      readonly interactiveChat?: ProviderInteractiveChat | undefined;
      readonly runtimeMode?: RuntimeMode;
      readonly registerPriorTranscriptBootstrapOnFreshStart?: boolean;
      readonly providerHandoff?: boolean;
    },
  ) {
    const thread = yield* ctx.resolveThreadShell(threadId);
    if (!thread) {
      return yield* Effect.die(
        new Error(`Thread '${threadId}' was not found in projection state.`),
      );
    }
    const desiredRuntimeMode = options?.runtimeMode ?? thread.runtimeMode;
    const previousAutoApproveQooqiTools =
      ctx.threadSessionAutoApproveQooqiTools.get(threadId) ?? false;
    const currentProvider: ProviderKind | undefined = Schema.is(ProviderKind)(
      thread.session?.providerName,
    )
      ? thread.session.providerName
      : undefined;
    const requestedModelSelection = options?.modelSelection;
    const desiredModelSelection = requestedModelSelection ?? thread.modelSelection;
    const desiredProviderInstanceId =
      desiredModelSelection.instanceId ?? desiredModelSelection.provider;
    const settings = yield* ctx.serverSettings.getSettings;
    const desiredProviderInstance = resolveProviderInstance(settings, {
      instanceId: desiredProviderInstanceId,
    });
    const desiredProvider = desiredProviderInstance?.driver ?? desiredModelSelection.provider;
    const currentProviderInstanceId =
      thread.session?.providerInstanceId ??
      thread.modelSelection.instanceId ??
      thread.modelSelection.provider;
    const requestedProviderInstanceChanged =
      requestedModelSelection !== undefined &&
      desiredProviderInstanceId !== currentProviderInstanceId;
    const desiredRoutedModelSelection =
      desiredProviderInstance && desiredProvider !== desiredModelSelection.provider
        ? ({
            provider: desiredProvider,
            instanceId: desiredProviderInstance.instanceId,
            model: desiredModelSelection.model,
          } as ModelSelection)
        : desiredProviderInstance
          ? ({
              ...desiredModelSelection,
              provider: desiredProvider,
              instanceId: desiredProviderInstance.instanceId,
            } as ModelSelection)
          : desiredModelSelection;
    // The runtime-session lookup costs a provider round-trip; it only matters for an optimistic placeholder row or a diverging stored selection.
    const isBoundProviderSession = hasBoundProviderSession(thread.session);
    const activeSession =
      isBoundProviderSession &&
      currentProvider !== undefined &&
      ((thread.latestTurn === null &&
        requestedModelSelection !== undefined &&
        (desiredProvider !== currentProvider || requestedProviderInstanceChanged)) ||
        thread.modelSelection.provider !== currentProvider)
        ? yield* resolveActiveSession(threadId)
        : undefined;
    // A session row alone can be an optimistic placeholder; the provider is bound only with a real runtime session or a run turn.
    const establishedProvider =
      isBoundProviderSession &&
      currentProvider !== undefined &&
      (activeSession !== undefined || thread.latestTurn !== null)
        ? currentProvider
        : undefined;
    // The projected provider is repainted from the stored selection each turn, so the binding is the provider the session was spawned with.
    const boundProvider: ProviderKind | undefined =
      (isProviderKind(activeSession?.provider) ? activeSession.provider : undefined) ??
      ctx.threadSessionModelSelections.get(threadId)?.provider ??
      establishedProvider;
    const providerRebindRequested =
      boundProvider !== undefined &&
      boundProvider !== thread.modelSelection.provider &&
      (requestedModelSelection === undefined || desiredProvider === thread.modelSelection.provider);
    if (
      boundProvider !== undefined &&
      requestedModelSelection !== undefined &&
      desiredProvider !== boundProvider &&
      desiredProvider !== thread.modelSelection.provider
    ) {
      return yield* new ProviderAdapterValidationError({
        provider: boundProvider,
        operation: "thread.turn.start",
        issue: `Thread '${threadId}' is bound to provider '${boundProvider}' and cannot switch to '${desiredProvider}'.`,
      });
    }
    // A provider rebind cannot resume natively, so the transcript bootstrap is the only context carry; stop's suppression does not apply.
    if (providerRebindRequested) {
      ctx.suppressContextBootstrapOnNextStartThreadIds.delete(threadId);
    }
    const shouldRegisterContextBootstrap =
      !ctx.suppressContextBootstrapOnNextStartThreadIds.has(threadId);
    const preferredProvider: ProviderKind = providerRebindRequested
      ? thread.modelSelection.provider
      : (boundProvider ?? desiredProvider);
    if (
      establishedProvider !== undefined &&
      requestedProviderInstanceChanged &&
      !providerRebindRequested &&
      options?.providerHandoff !== true
    ) {
      return yield* new ProviderAdapterValidationError({
        provider: preferredProvider,
        operation: "thread.turn.start",
        issue: `Thread '${threadId}' is bound to provider instance '${currentProviderInstanceId}' and cannot switch to '${desiredProviderInstanceId}'.`,
      });
    }
    if (!desiredProviderInstance) {
      return yield* new ProviderAdapterValidationError({
        provider: desiredProvider,
        operation: "thread.turn.start",
        issue: `Unknown provider instance '${desiredProviderInstanceId}'.`,
      });
    }
    if (!desiredProviderInstance.enabled) {
      return yield* new ProviderAdapterValidationError({
        provider: preferredProvider,
        operation: "thread.turn.start",
        issue:
          desiredProviderInstance.instanceId === desiredProviderInstance.driver
            ? isServerBetaFeatureEnabled(preferredProvider)
              ? `${providerDisabledSettingsMessage(preferredProvider)} Re-enable it to continue this thread.`
              : providerDisabledSettingsMessage(preferredProvider)
            : `Provider instance '${desiredProviderInstance.displayName}' is disabled in Settings > Providers. Re-enable it to continue this thread.`,
      });
    }
    const resolvedProviderOptions = mergeProviderStartOptions(
      providerStartOptionsFromServerSettings(settings),
      desiredProviderInstance.driver === preferredProvider
        ? providerStartOptionsFromInstance(desiredProviderInstance)
        : undefined,
    );
    const workspaceState = resolveThreadWorkspaceState({
      envMode: thread.envMode,
      worktreePath: thread.worktreePath,
    });
    if (workspaceState === "worktree-pending") {
      return yield* new ProviderAdapterValidationError({
        provider: preferredProvider,
        operation: "thread.turn.start",
        issue: `Thread '${threadId}' targets a worktree that has not been created yet.`,
      });
    }
    const workspaceProject = yield* ctx.projectionSnapshotQuery
      .getProjectShellById(thread.projectId)
      .pipe(
        Effect.mapError(
          () =>
            new ProviderAdapterValidationError({
              provider: preferredProvider,
              operation: "thread.turn.start",
              issue: "Could not load the project's folder access configuration. Retry the turn.",
            }),
        ),
      );
    const project = Option.getOrUndefined(workspaceProject);
    const effectiveCwd = project
      ? resolveThreadWorkspaceCwd({
          thread,
          projects: [project],
          dedicatedChatWorkspaceParent:
            preferredProvider === "pi" ? ctx.serverConfig.chatWorkspaceRoot : undefined,
        })
      : undefined;
    const additionalDirectories = project?.additionalFolders ?? [];
    if (additionalDirectories.length > 0) {
      const folderIssue = projectFoldersSessionIssue({ provider: preferredProvider });
      if (folderIssue !== null) {
        return yield* new ProviderAdapterValidationError({
          provider: preferredProvider,
          operation: "thread.turn.start",
          issue: folderIssue,
        });
      }
    }
    // The gateway authorizes Qooqi group tools server-side, so skip interactive approval for them; file edits and shell still ask.
    const autoApproveQooqiTools =
      !isServerGroupsEnabled() || Option.isNone(ctx.projectAgentRepository)
        ? false
        : yield* ctx.projectAgentRepository.value.getConfigByCoordinatorThread(threadId).pipe(
            Effect.map(
              (config) =>
                Option.isSome(config) &&
                config.value.enabled &&
                config.value.pausedAt === null &&
                config.value.archivedAt === null,
            ),
            Effect.catch(() => Effect.succeed(false)),
          );
    const providerSessionOptions = {
      threadId,
      providerInstanceId: desiredProviderInstanceId,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      modelSelection: desiredRoutedModelSelection,
      providerOptions: resolvedProviderOptions,
      ...(options?.enableComputerControl !== undefined
        ? { enableComputerControl: options.enableComputerControl }
        : {}),
      ...(autoApproveQooqiTools ? { autoApproveQooqiTools: true } : {}),
      runtimeMode: desiredRuntimeMode,
    };
    const autoApproveQooqiToolsChanged = autoApproveQooqiTools !== previousAutoApproveQooqiTools;

    const providerSessionStartInput = (resumeCursor?: unknown) => ({
      ...providerSessionOptions,
      ...(preferredProvider ? { provider: preferredProvider } : {}),
      ...(resumeCursor !== undefined ? { resumeCursor } : {}),
    });

    const startsStoredProvider = preferredProvider === thread.modelSelection.provider;
    const startProviderSessionWithOutcome = (
      resumeCursor?: unknown,
      registerPriorTranscriptBootstrapOnFreshStart = false,
    ) =>
      Effect.gen(function* () {
        const pendingReconciliations =
          preferredProvider === "devin"
            ? yield* ctx.pendingDevinTaskReconciliations(yield* ctx.resolveThreadShell(threadId))
            : [];
        const startInput = {
          ...providerSessionStartInput(resumeCursor),
          ...(pendingReconciliations.length > 0
            ? { pendingTaskReconciliations: pendingReconciliations }
            : {}),
        };
        const startEffect = ctx.providerService.startSessionWithOutcome
          ? ctx.providerService.startSessionWithOutcome(threadId, startInput, {
              registerPriorTranscriptBootstrapOnFreshStart,
              ...(options?.interactiveChat && preferredProvider === "claudeAgent"
                ? { interactiveChat: options.interactiveChat }
                : {}),
              ...(startsStoredProvider ? { abandonOtherProviderContinuation: true } : {}),
              ...(options?.providerHandoff ? { startFreshForAccountHandoff: true } : {}),
            })
          : ctx.providerService.startSession(threadId, startInput).pipe(
              Effect.map((session) => ({
                session,
                nativeResumeAttempted: resumeCursor !== undefined && resumeCursor !== null,
                nativeResumeSucceeded: resumeCursor !== undefined && resumeCursor !== null,
                priorTranscriptBootstrapPending: registerPriorTranscriptBootstrapOnFreshStart,
              })),
            );
        return yield* startEffect;
      });

    const bindSessionToThread = (session: ProviderSession) =>
      ctx.setThreadSession({
        threadId,
        session: {
          threadId,
          status:
            session.status === "connecting"
              ? "starting"
              : session.status === "closed"
                ? "stopped"
                : session.status,
          providerName: session.provider,
          providerInstanceId: session.providerInstanceId ?? desiredProviderInstanceId,
          ...(session.supportsNativeTurnSteering !== undefined
            ? { supportsNativeTurnSteering: session.supportsNativeTurnSteering }
            : {}),
          runtimeMode: desiredRuntimeMode,
          activeTurnId: null,
          lastError: session.lastError ?? null,
          updatedAt: session.updatedAt,
        },
        createdAt,
      });

    const activeSessionBeforeEnsure = yield* resolveActiveSession(threadId);
    const workspaceChanged =
      activeSessionBeforeEnsure !== undefined &&
      providerWorkspaceChanged(activeSessionBeforeEnsure.cwd, effectiveCwd);
    const previousAdditionalDirectories =
      ctx.threadSessionAdditionalDirectories.get(threadId) ??
      (activeSessionBeforeEnsure !== undefined &&
      ctx.providerService.getSessionAdditionalDirectories
        ? yield* ctx.providerService.getSessionAdditionalDirectories(threadId).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("provider command reactor could not read session folder grants", {
                threadId,
                cause,
              }),
            ),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined);
    if (previousAdditionalDirectories !== undefined) {
      ctx.threadSessionAdditionalDirectories.set(threadId, previousAdditionalDirectories);
    }
    const additionalDirectoriesChanged =
      activeSessionBeforeEnsure !== undefined &&
      previousAdditionalDirectories !== undefined &&
      !isDeepStrictEqual(previousAdditionalDirectories, additionalDirectories);
    const replacesOtherProviderRuntime =
      activeSessionBeforeEnsure !== undefined &&
      activeSessionBeforeEnsure.provider !== preferredProvider;
    if (
      (workspaceChanged || additionalDirectoriesChanged || replacesOtherProviderRuntime) &&
      ctx.providerService.hasLiveRuntimeTasks &&
      (yield* ctx.providerService.hasLiveRuntimeTasks({ threadId }))
    ) {
      return yield* new ProviderAdapterValidationError({
        provider: preferredProvider,
        operation: "thread.turn.start",
        issue: replacesOtherProviderRuntime
          ? "Finish or stop this thread's background tasks before switching providers."
          : workspaceChanged
            ? "Finish or stop this thread's background tasks before resuming in the new project path."
            : "Finish or stop this thread's background tasks before using the project's updated folders.",
      });
    }
    const reusableSession =
      thread.session && thread.session.status !== "stopped" ? activeSessionBeforeEnsure : undefined;
    if (reusableSession) {
      const existingSessionThreadId = thread.id;
      const runtimeModeChanged = desiredRuntimeMode !== reusableSession.runtimeMode;
      const providerChanged =
        providerRebindRequested ||
        activeSessionBeforeEnsure?.provider !== preferredProvider ||
        (requestedModelSelection !== undefined && desiredProvider !== boundProvider);
      const currentActiveProviderInstanceId =
        activeSession?.providerInstanceId ?? currentProviderInstanceId;
      const providerInstanceChanged =
        requestedModelSelection !== undefined &&
        desiredProviderInstanceId !== currentActiveProviderInstanceId;
      const sessionModelSwitch =
        currentProvider === undefined
          ? "in-session"
          : (yield* ctx.providerService.getCapabilities(currentProvider)).sessionModelSwitch;
      const modelChanged =
        requestedModelSelection !== undefined &&
        requestedModelSelection.model !== activeSessionBeforeEnsure?.model;
      const shouldRestartForModelChange = modelChanged && sessionModelSwitch === "restart-session";
      const previousModelSelection = ctx.threadSessionModelSelections.get(threadId);
      // Spawn-fixed overrides resume the same conversation; with no cache entry compare against the projected selection so changes still restart.
      const shouldRestartForModelSelectionChange =
        currentProvider === "claudeAgent"
          ? claudeSelectionRequiresRestart(
              previousModelSelection ?? thread.modelSelection,
              desiredModelSelection,
            )
          : (currentProvider === "droid" ||
              currentProvider === "grok" ||
              currentProvider === "devin") &&
            requestedModelSelection !== undefined &&
            !isDeepStrictEqual(previousModelSelection, requestedModelSelection);
      const requestedComputerControl = options?.enableComputerControl;
      // A missing cache entry means default off: compare with false, or every legacy-started session restarts on its first web turn.
      const previousComputerControl =
        Option.isSome(ctx.gatewaySessions) &&
        ctx.gatewaySessions.value.computerControlProvisioned &&
        currentProvider !== undefined
          ? ctx.gatewaySessions.value.computerControlProvisioned(threadId, currentProvider)
          : (ctx.threadSessionComputerControl.get(threadId) ?? false);
      const computerControlChanged =
        requestedComputerControl !== undefined &&
        requestedComputerControl !== previousComputerControl;
      // Both CLIs read this at launch. Defer the restart while the session owns work.
      const compactionChanged =
        (currentProvider === "codex" || currentProvider === "claudeAgent") &&
        (reusableSession.backgroundCompactionEnabled === true) !==
          settings.backgroundCompactionEnabled;
      const canRestartForCompaction =
        compactionChanged &&
        reusableSession.resumeCursor != null &&
        reusableSession.status === "ready" &&
        reusableSession.activeTurnId == null &&
        !(
          ctx.providerService.hasLiveRuntimeTasks &&
          (yield* ctx.providerService.hasLiveRuntimeTasks({ threadId }))
        );
      const pendingForCompaction = canRestartForCompaction
        ? yield* ctx.pendingInteractions.getPendingCountsByThreadId({ threadId })
        : undefined;
      const restartForCompaction =
        pendingForCompaction?.pendingApprovalCount === 0 &&
        pendingForCompaction.pendingUserInputCount === 0;
      const previousProviderOptions = ctx.threadProviderOptions.get(threadId);
      const providerOptionsChanged = shouldRestartForProviderOptionsChange({
        requestedProvider: desiredRoutedModelSelection.provider,
        previousProviderOptions,
        requestedProviderOptions: resolvedProviderOptions,
      });

      if (
        !runtimeModeChanged &&
        !providerChanged &&
        !workspaceChanged &&
        !additionalDirectoriesChanged &&
        !providerInstanceChanged &&
        !shouldRestartForModelChange &&
        !shouldRestartForModelSelectionChange &&
        !restartForCompaction &&
        !computerControlChanged &&
        !autoApproveQooqiToolsChanged &&
        !providerOptionsChanged
      ) {
        return {
          activeSessionBeforeEnsure,
          activeSession: reusableSession,
          nativeResumeSucceeded: false,
          nativeResumeFailed: false,
          nativeSessionRestarted: false,
          computerControlRestartDeferred: false,
          forkComputerControl: undefined,
        };
      }

      // A computer-control-only change never restarts under a live turn; it waits for the boundary (liveness from the runtime).
      const computerControlOnlyChange =
        computerControlChanged &&
        !runtimeModeChanged &&
        !providerChanged &&
        !workspaceChanged &&
        !additionalDirectoriesChanged &&
        !providerInstanceChanged &&
        !providerOptionsChanged &&
        !shouldRestartForModelChange &&
        !shouldRestartForModelSelectionChange &&
        !autoApproveQooqiToolsChanged;
      const deferComputerControlRestart = {
        activeSessionBeforeEnsure,
        activeSession: reusableSession,
        nativeResumeSucceeded: false,
        nativeResumeFailed: false,
        nativeSessionRestarted: false,
        computerControlRestartDeferred: true,
        forkComputerControl: undefined,
      };
      if (computerControlOnlyChange && (yield* ctx.hasLiveProviderTurn(threadId))) {
        return deferComputerControlRestart;
      }

      if (currentProvider === "claudeAgent" && reusableSession.activeTurnId != null) {
        return yield* new ProviderAdapterValidationError({
          provider: currentProvider,
          operation: "session/reconfigure",
          issue: "Wait for Claude's active turn to finish before changing session settings.",
        });
      }

      const resumeCursor =
        providerChanged ||
        providerInstanceChanged ||
        shouldRestartForModelChange ||
        runtimeModeChanged ||
        shouldDropResumeCursorForProviderOptionsChange({
          requestedProvider: desiredRoutedModelSelection.provider,
          providerOptionsChanged,
          previousProviderOptions,
          requestedProviderOptions: resolvedProviderOptions,
        })
          ? undefined
          : (activeSessionBeforeEnsure?.resumeCursor ?? undefined);
      yield* Effect.logInfo("provider command reactor restarting provider session", {
        threadId,
        existingSessionThreadId,
        currentProvider,
        desiredProvider: desiredRoutedModelSelection.provider,
        currentRuntimeMode: thread.session?.runtimeMode,
        desiredRuntimeMode,
        runtimeModeChanged,
        providerChanged,
        workspaceChanged,
        additionalDirectoriesChanged,
        modelChanged,
        shouldRestartForModelChange,
        shouldRestartForModelSelectionChange,
        computerControlChanged,
        restartForCompaction,
        providerOptionsChanged,
        hasResumeCursor: resumeCursor !== undefined,
      });
      // Keep the cursor when only cwd changes; a provider change or forced model restart drops it, so register the transcript bootstrap.
      const restartedOutcome = yield* startProviderSessionWithOutcome(
        resumeCursor,
        (workspaceChanged ||
          additionalDirectoriesChanged ||
          providerChanged ||
          shouldRestartForModelChange) &&
          shouldRegisterContextBootstrap,
      ).pipe(
        Effect.catchIf(
          (error): error is ProviderAdapterValidationError =>
            computerControlOnlyChange &&
            (requestedComputerControl === false || options?.deferChatComputerEnable === true) &&
            error instanceof ProviderAdapterValidationError &&
            error.operation === "session/reconfigure" &&
            error.reason === "session-busy",
          (error) =>
            Effect.logInfo("provider command reactor deferred computer-control restart", {
              threadId,
              issue: error.issue,
            }).pipe(Effect.as(undefined)),
        ),
      );
      if (restartedOutcome === undefined) {
        return deferComputerControlRestart;
      }
      const restartedSession = restartedOutcome.session;
      // Dropping the cursor does not make the restart fresh: ProviderService reuses a compatible persisted cursor and Droid reloads its history.
      if (
        shouldRegisterContextBootstrap &&
        ((currentProvider === "droid" &&
          !providerChanged &&
          resumeCursor === undefined &&
          !restartedOutcome.nativeResumeSucceeded) ||
          restartedOutcome.priorTranscriptBootstrapPending === true)
      ) {
        ctx.freshSessionContextBootstrapThreadIds.add(threadId);
      }
      ctx.threadSessionModelSelections.set(threadId, desiredModelSelection);
      ctx.threadSessionAdditionalDirectories.set(threadId, additionalDirectories);
      if (options?.enableComputerControl !== undefined) {
        ctx.threadSessionComputerControl.set(threadId, options.enableComputerControl);
      }
      ctx.setThreadProviderOptions(threadId, resolvedProviderOptions);
      yield* Effect.logInfo("provider command reactor restarted provider session", {
        threadId,
        previousSessionId: existingSessionThreadId,
        restartedSessionThreadId: restartedSession.threadId,
        provider: restartedSession.provider,
        runtimeMode: restartedSession.runtimeMode,
      });
      yield* bindSessionToThread(restartedSession);
      ctx.suppressContextBootstrapOnNextStartThreadIds.delete(threadId);
      return {
        activeSessionBeforeEnsure,
        activeSession: restartedSession,
        nativeResumeSucceeded: restartedOutcome.nativeResumeSucceeded,
        nativeResumeFailed:
          restartedOutcome.nativeResumeAttempted && !restartedOutcome.nativeResumeSucceeded,
        nativeSessionRestarted: true,
        computerControlRestartDeferred: false,
        forkComputerControl: undefined,
      };
    }

    let bootstrapTranscriptIfResumeFails = false;
    if (ctx.providerService.forkThread && thread.forkSourceThreadId) {
      // Forks mint fresh control state: the fork command carries no computer options, so derive it from the parent's live chat intent.
      const computerService = Option.getOrUndefined(ctx.computerService);
      const parentCanContinueChatControl =
        computerService !== undefined &&
        computerService.manager.canContinueChatControl(thread.forkSourceThreadId);
      const forkComputerControl = computerService
        ? yield* Effect.promise(() =>
            computerService.manager.admitControl(
              threadId,
              parentCanContinueChatControl ? "chat" : "off",
              0,
            ),
          )
        : (options?.enableComputerControl ?? false);
      // Fork from this turn must not hand the model turns the transcript left out; without a native boundary, rebuild from the transcript.
      const forkCutoff = resolveForkSourceCutoff({
        throughMessageId: thread.forkSourceMessageId,
        sourceMessages: thread.forkSourceMessageId
          ? (yield* ctx.resolveThread(thread.forkSourceThreadId))?.messages
          : undefined,
      });
      if (forkCutoff.kind === "unavailable") {
        yield* Effect.logInfo(
          "provider native fork skipped because the fork point has no boundary",
          {
            threadId,
            sourceThreadId: thread.forkSourceThreadId,
            reason: forkCutoff.reason,
          },
        );
      }
      const forked =
        forkCutoff.kind === "unavailable"
          ? null
          : yield* ctx.providerService.forkThread({
              ...providerSessionOptions,
              sourceThreadId: thread.forkSourceThreadId,
              ...(forkCutoff.kind === "turn" ? { throughTurnId: forkCutoff.turnId } : {}),
              enableComputerControl: forkComputerControl,
              ...(autoApproveQooqiTools ? { autoApproveQooqiTools: true } : {}),
            });
      if (!forked && forkCutoff.kind !== "latest") {
        ctx.forkFromEarlierTurnContextThreadIds.add(threadId);
      }
      if (forked) {
        if (
          shouldRegisterContextBootstrap &&
          preferredProvider === "droid" &&
          thread.sidechatSourceThreadId
        ) {
          // Droid's ACP fork preserves the native session but does not guarantee
          // that the imported sidechat transcript is model-visible on its first prompt.
          ctx.sidechatContextBootstrapThreadIds.add(threadId);
        }
        ctx.threadSessionModelSelections.set(threadId, desiredModelSelection);
        ctx.threadSessionAdditionalDirectories.set(threadId, additionalDirectories);
        ctx.threadSessionComputerControl.set(threadId, forkComputerControl);
        ctx.threadSessionAutoApproveQooqiTools.set(threadId, autoApproveQooqiTools);
        ctx.setThreadProviderOptions(threadId, resolvedProviderOptions);
        const forkedSession =
          (yield* resolveActiveSession(threadId)) ??
          ({
            provider: preferredProvider,
            status: "ready",
            runtimeMode: desiredRuntimeMode,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            model: desiredModelSelection.model,
            threadId,
            ...(forked.resumeCursor !== undefined ? { resumeCursor: forked.resumeCursor } : {}),
            createdAt,
            updatedAt: createdAt,
          } satisfies ProviderSession);
        yield* bindSessionToThread(forkedSession);
        ctx.suppressContextBootstrapOnNextStartThreadIds.delete(threadId);
        return {
          activeSessionBeforeEnsure,
          activeSession: forkedSession,
          nativeResumeSucceeded: false,
          nativeResumeFailed: false,
          nativeSessionRestarted: false,
          computerControlRestartDeferred: false,
          forkComputerControl,
        };
      }
      bootstrapTranscriptIfResumeFails =
        shouldRegisterContextBootstrap && !thread.sidechatSourceThreadId;
    }

    if (
      shouldRegisterContextBootstrap &&
      thread.sidechatSourceThreadId &&
      thread.forkSourceThreadId
    ) {
      ctx.sidechatContextBootstrapThreadIds.add(threadId);
    }

    const registerPriorTranscriptBootstrapOnFreshStart =
      shouldRegisterContextBootstrap &&
      (options?.registerPriorTranscriptBootstrapOnFreshStart === true || providerRebindRequested);
    const startOutcome = yield* startProviderSessionWithOutcome(
      undefined,
      registerPriorTranscriptBootstrapOnFreshStart,
    ).pipe(
      Effect.map((outcome) => ({
        ...outcome,
        nativeResumeFailed: outcome.nativeResumeAttempted && !outcome.nativeResumeSucceeded,
      })),
      Effect.catch((error) => {
        if (!isOpenCodeCompatibleResumeError(error)) {
          return Effect.fail(error);
        }
        return Effect.gen(function* () {
          yield* ctx.clearStaleProviderResumeState({
            threadId,
            cause: error,
          });
          yield* Effect.logWarning(
            "provider command reactor retrying OpenCode-compatible session without stale resume",
            {
              threadId,
              provider: preferredProvider,
            },
          );
          const recoveryOutcome = yield* startProviderSessionWithOutcome(
            undefined,
            registerPriorTranscriptBootstrapOnFreshStart,
          );
          return { ...recoveryOutcome, nativeResumeFailed: true };
        });
      }),
    );
    if (bootstrapTranscriptIfResumeFails && !startOutcome.nativeResumeSucceeded) {
      ctx.freshSessionContextBootstrapThreadIds.add(threadId);
    }
    let retainContextBootstrapSuppression = false;
    if (startOutcome.priorTranscriptBootstrapPending) {
      if (shouldRegisterContextBootstrap) {
        ctx.freshSessionContextBootstrapThreadIds.add(threadId);
      } else if (
        persistsPriorTranscriptBootstrap(preferredProvider) &&
        ctx.providerService.completePriorTranscriptBootstrap
      ) {
        // An explicit stop discards pending synthetic context; finish its interrupted persistence cleanup before starting the fresh session.
        const completed = yield* contextLifecycle.persistPriorTranscriptBootstrapCompletion(
          threadId,
          preferredProvider,
        );
        retainContextBootstrapSuppression = !completed;
      }
    }
    const startedSession = startOutcome.session;
    ctx.threadSessionModelSelections.set(threadId, desiredModelSelection);
    ctx.threadSessionAdditionalDirectories.set(threadId, additionalDirectories);
    ctx.threadSessionAutoApproveQooqiTools.set(threadId, autoApproveQooqiTools);
    if (options?.enableComputerControl !== undefined) {
      ctx.threadSessionComputerControl.set(threadId, options.enableComputerControl);
    }
    ctx.setThreadProviderOptions(threadId, resolvedProviderOptions);
    yield* bindSessionToThread(startedSession);
    if (!retainContextBootstrapSuppression) {
      ctx.suppressContextBootstrapOnNextStartThreadIds.delete(threadId);
    }
    return {
      activeSessionBeforeEnsure,
      activeSession: startedSession,
      nativeResumeSucceeded: startOutcome.nativeResumeSucceeded,
      nativeResumeFailed: startOutcome.nativeResumeFailed,
      nativeSessionRestarted: true,
      computerControlRestartDeferred: false,
      forkComputerControl: undefined,
    };
  });

  return { ensureSessionForThread };
}

export type SessionEnsure = ReturnType<typeof createSessionEnsure>;
