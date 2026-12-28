import { SwarmRepository } from "./persistence/Services/SwarmRepository";
import { makeSwarmRpcHandlers } from "./wsSwarmRpc";
import { convertLocalWebsite } from "./agentGateway/artifactTools";
import { inlineVisualActivityId, makeVisualInputs } from "./agentGateway/visualInputs";
import { artifactDeviceAllowed, hasArtifactDevice } from "./artifactSessions";
import { previewWebsite } from "./websitePreview";
import { artifactAccess, handleArtifactRequest } from "./artifacts";
import { onProEntitlementChange } from "./proEntitlementRegistry";
import { designCanvasAccess } from "./designCanvasAccess";
import { makeCanvasRpcHandlers, projectExistsFrom } from "./wsCanvasRpc";
import { AgentGateway } from "./agentGateway/Services/AgentGateway";
import {
  hasDesktopUpdateThreadWork,
  hasDesktopUpdateProviderWork,
  makeDesktopUpdateRpcHandlers,
} from "./desktopUpdateRpc";
import { QueuedTurnPromotionRepository } from "./persistence/Services/QueuedTurnPromotions";
import { AutomationRepository } from "./persistence/Services/AutomationRepository";
import { type ArtifactResult, RemoteAgentResult } from "@qooqi/contracts";
import { parseComputerInvocation } from "@qooqi/shared/computerInvocation";
import { createCompactThreadStreamEncoder } from "@qooqi/shared/wsCompactWire";
import { superviseHostConnections } from "./hostConnections/supervisor";
import { remoteConnectionsUnavailableReason } from "./remoteFeaturePolicy";
import { accountStateDirectory } from "./accountAuth";
import { REMOTE_NATIVE_UNAVAILABLE } from "@qooqi/shared/remoteCapabilities";
import { AuthControlPlane } from "./auth/Services/AuthControlPlane";
import { RemoteDeviceTrustRepository } from "./persistence/Services/RemoteDeviceTrust";
import { makeRemoteAccessManagement, remotePairingChannel } from "./remotePairing/management";
import { RemoteHostTrustRepository } from "./persistence/Services/RemoteHostTrust";
import { readAccountCredentials, accountApiIssuer } from "./accountAuth";
import { EditorDebugService } from "./editor/debugService";
import type { EditorLanguageService } from "./editor/languageService";
import { requireNativeEditor } from "./editor/nativeEditorGate";
import { readEventLoopStatus } from "./eventLoopMonitor";
import { AgentGatewaySessionRegistry } from "./agentGateway/Services/AgentGatewaySessionRegistry";

import {
  CommandId,
  COMPUTER_WS_METHODS,
  TASKS_UNAVAILABLE_ERROR_CODE,
  DEFAULT_TERMINAL_ID,
  DEVICE_WS_METHODS,
  ORCHESTRATION_WS_METHODS,
  ORCHESTRATION_STREAM_OVERFLOW_CODE,
  REMOTE_THREAD_HANDOFF_COMMAND_PREFIX,
  ThreadId,
  WS_METHODS,
  WsComputerRpcGroup,
  WsDeviceRpcGroup,
  WsMatesRpcGroup,
  WsInboxRecapsRpcGroup,
  WsFeatureRpcGroup,
  WsProjectAgentRpcGroup,
  WsSwarmRpcGroup,
  WsRpcError,
  type DeviceEvent,
  type ComputerEvent,
  type GitHubProjectProvisionProgressEvent,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type ProjectDevServerEvent,
  type ProviderPrewarmDraft,
  type OrchestrationShellWireStreamItem,
  type OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadStreamItem,
  type OrchestrationThreadWireStreamItem,
  type ServerConfigStreamEvent,
  type ServerDiagnosticsResult,
  type ServerLifecycleStreamEvent,
} from "@qooqi/contracts";
import { clamp } from "effect/Number";
import { Effect, FileSystem, Layer, Option, Path, Queue, Schedule, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { Headers } from "effect/unstable/http";
import { RpcSerialization } from "effect/unstable/rpc";

import { createAccountSession } from "./accountSession";
import { AutomationService } from "./automation/Services/AutomationService";
import { TodoService } from "./todo/Services/TodoService";
import { isServerBetaFeatureEnabled } from "./betaFeatureGate";
import { readInlineVisual } from "./inlineVisualStore";
import { INLINE_VISUALS_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { ProjectAgentService } from "./projectAgent/Services/ProjectAgentService";
import {
  GROUPS_BETA_ONLY_MESSAGE,
  isGroupProjectCommand,
  isServerGroupsEnabled,
} from "./projectAgent/groupsBetaGate";
import { CheckpointDiffQuery } from "./checkpointing/Services/CheckpointDiffQuery";
import { resolveThreadWorkspaceCwd } from "./checkpointing/Utils";
import { ServerConfig } from "./config";
import { realpathNearestExisting } from "./realpathNearestExisting";
import { isGroupContainerKind } from "@qooqi/shared/projectContainers";
import { workspaceRootsEqual } from "@qooqi/shared/threadWorkspace";
import { resolveThreadWorkspaceState } from "@qooqi/shared/threadEnvironment";
import { WORKSPACE_FILE_WRITE_CONFLICT_CODE } from "@qooqi/shared/workspaceFileWrite";
import { WORKSPACE_PATH_IS_DIRECTORY_CODE } from "@qooqi/shared/workspacePathErrors";
import {
  providerStartOptionsFromInstance,
  resolveProviderInstance,
} from "@qooqi/shared/providerInstances";
import {
  isThreadDetailEventFor,
  THREAD_DETAIL_EVENT_TYPES,
} from "@qooqi/shared/threadDetailEvents";
import { listStudioThreadOutputs } from "./studioOutputs";
import {
  ensureStudioWorkspaceInstructionsFiles,
  STUDIO_WORKSPACE_SUBDIRECTORIES,
} from "./studioWorkspaceScaffold";
import { ensureGroupWorkspaceInstructionsFiles } from "./groupWorkspaceScaffold";
import { DevServerManager, findProjectDevServerForLocalServer } from "./devServerManager";
import { DeviceService } from "./device/Services/DeviceService";
import { makeWsDeviceHandlers } from "./device/wsDeviceHandlers";
import { ComputerService } from "./computer/Services/ComputerService";
import { makeWsComputerHandlers } from "./computer/wsComputerHandlers";
import { ComputerEventInterests } from "./computer/computerEventInterests";
import { GitCore } from "./git/Services/GitCore";
import { GitHubCli } from "./git/Services/GitHubCli";
import { TextGeneration } from "./git/Services/TextGeneration";
import { DEFAULT_RESOLVED_KEYBINDINGS, Keybindings } from "./keybindings";
import { createLocalPreviewGrant } from "./localImageFiles";
import { findLocalServerForStop, listLocalServers, stopLocalServer } from "./localServerMonitor";
import { listManagedWorktrees, pruneProjectedArchivedManagedWorktrees } from "./managedWorktrees";
import { makeStorageUsage } from "./storageUsage";
import { CurrentManagedAttachmentPrincipal } from "./managedAttachmentPrincipal";
import { Open } from "./open";
import { makeEditorDiscovery } from "./editorDiscovery";
import {
  makeDispatchCommandNormalizer,
  withoutRemoteResumeComputerGrant,
} from "./orchestration/dispatchCommandNormalization";
import { makeRemoteThreadHandoffHandlers } from "./orchestration/remoteThreadHandoff";
import { OrchestrationCommandReceiptRepository } from "./persistence/Services/OrchestrationCommandReceipts";
import { sanitizeOrchestrationEventProviderOptions } from "./orchestration/providerOptionsSecurity";
import { prepareQuitResume } from "./orchestration/quitResume";
import { makeImportThreadHandler } from "./orchestration/importThreadRoute";
import { makeProjectImportHandlers } from "./orchestration/projectImportRoute";
import { makeProjectImportRepository } from "./persistence/projectImportRepository";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine";
import { ProviderCommandReactor } from "./orchestration/Services/ProviderCommandReactor";
import { SidechatExpiryReactor } from "./orchestration/Services/SidechatExpiryReactor";
import { makeShellStreamProjector } from "./wsShellStream";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery";
import {
  isShellRelevantEvent,
  keepLatestShellEventPerThread,
  SHELL_REPLAY_FILTER,
} from "./orchestration/threadShellEvents";
import { draftSessionStartInput } from "./provider/draftSessionPrewarm";
import { ProviderDiscoveryService } from "./provider/Services/ProviderDiscoveryService";
import { discoverSkillsCatalog, qooqiSkillsDir } from "./provider/skillsCatalog";
import { recoverUnregisteredGitHubCheckout } from "./project/githubProjectRegistration";
import { ProviderAdapterRegistry } from "./provider/Services/ProviderAdapterRegistry";
import { ProviderHealth } from "./provider/Services/ProviderHealth";
import { ProviderService } from "./provider/Services/ProviderService";
import { consumeCodexResetCreditEffect, listProviderUsage } from "./providerUsage";
import { getProviderUsageSnapshot } from "./providerUsageSnapshot";
import { ProfileStatsQuery } from "./profileStats";
import { RecapStatsQuery } from "./recapStats";
import { UsageAnalyticsQuery } from "./usageAnalyticsStats";
import { CanvasMediaQuery } from "./canvasMediaQuery";
import { ThreadSearchQuery } from "./threadSearch";
import { SecretRequestError, secretRequestGate } from "./secrets/SecretRequestGate.ts";
import { ServerEnvironment } from "./environment/Services/ServerEnvironment";
import { ExternalMcpService } from "./externalMcp/Services/ExternalMcpService";
import { McpConnectorCatalogService } from "./mcpConnectors/McpConnectorCatalogService";
import { McpConnectors } from "./mcpConnectors/Services/McpConnectors";
import { ExternalChannelService } from "./externalChannels/Services/ExternalChannelService";
import { AutomationWebhookService } from "./automationWebhooks/Services/AutomationWebhookService";
import { AutomationDagService } from "./automationDag/Services/AutomationDagService";
import { VoiceDictationService } from "./voiceDictation/Services/VoiceDictationService";
import { ExternalPasswordVaultService } from "./externalPasswordVaults/Services/ExternalPasswordVaultService";
import { SkillsInstallerService } from "./skillsInstaller/Services/SkillsInstallerService";
import { ProviderFailoverService } from "./providerFailover/Services/ProviderFailoverService";
import { ServerLifecycleEvents } from "./serverLifecycleEvents";
import { ServerRuntimeStartup } from "./serverRuntimeStartup";
import { KeepAwakeService } from "./keepAwake";
import { ServerSettingsService } from "./serverSettings";
import { isLoopbackHost } from "./startupAccess";
import { TerminalManager } from "./terminal/Services/Manager";
import { TerminalThreadTitleTracker } from "./terminal/terminalThreadTitleTracker";
import { resolveOutOfRootFileReference } from "./workspace/outOfRootFileReference";
import { listLocalPreviewWorktreeRoots } from "./workspace/localPreviewWorktrees";
import { makeWorktreeSetupRuns } from "./worktreeSetup";
import { watchWorkspaceFile } from "./workspaceFileChanges";
import { WorkspaceEntries } from "./workspace/Services/WorkspaceEntries";
import {
  WorkspaceFileConflictError,
  WorkspaceFileDeletedError,
  WorkspaceFileSystem,
  WorkspacePathIsDirectoryError,
} from "./workspace/Services/WorkspaceFileSystem";
import {
  MAX_STREAMS_PER_RPC_CLIENT,
  MAX_THREAD_STREAMS_PER_RPC_CLIENT,
  makeWsStreamAdmission,
} from "./wsStreamAdmission";
import { ThreadDiagnosticsQuery } from "./diagnostics/Services/ThreadDiagnosticsQuery";
import { makeOwnerThreadDiagnosticReader } from "./diagnostics/ownerThreadDiagnostics";
import { OrchestrationEventStore } from "./persistence/Services/OrchestrationEventStore";
import { ProviderRuntimeEventRepository } from "./persistence/Services/ProviderRuntimeEvents";
import { requireUsageAnalyticsAccess, requireWsOwnerSession } from "./wsOwnerAuthorization";
import {
  WsRequestAdmissionMiddleware,
  wsRequestAdmissionMiddlewareLayer,
} from "./wsRequestAdmission";
import { voiceUploadAdmissionGate } from "./voiceUploadAdmission";
import {
  withoutWsConnectionSessionHeaders,
  WS_CONNECTION_SESSION_HEADER,
  WsConnectionSessions,
  WsConnectionSessionsLive,
} from "./wsConnectionSessions";
import { makeAccountRpcHandlers } from "./wsAccountRpc";
import {
  makeAutomationExtensionsRpcHandlers,
  WsAutomationExtensionsRpcGroup,
} from "./wsAutomationExtensionsRpc";
import {
  makeExternalChannelsRpcHandlers,
  WsExternalChannelsRpcGroup,
} from "./wsExternalChannelsRpc";
import { makeMcpCatalogRpcHandlers, WsMcpCatalogRpcGroup } from "./wsMcpCatalogRpc";
import { makeMcpConnectorRpcHandlers } from "./wsMcpConnectorRpc";
import { makeHostsRpcHandlers } from "./wsHostsRpc";
import { makeVoiceAndVaultsRpcHandlers, WsVoiceAndVaultsRpcGroup } from "./wsVoiceAndVaultsRpc";
import { RemoteSessionRegistryService } from "./remoteSessions/sessionRegistry";
import { HostConnectionRegistryService } from "./hostConnections/registry";
import { makeHostConnectionsPort } from "./hostConnections/port";
import { makeSshHostRuntime } from "./hostConnections/sshHostRuntime";
import { version as serverVersion } from "../package.json" with { type: "json" };
import { requireOwnerRole, projectProviderStatusesForWsSession } from "./wsOwnerOnly";
import { bufferLiveUiStream, type LiveUiStreamDropReport } from "./wsStreamBackpressure";
import { toWindowedHttpEffectWebsocket } from "./wsStreamWindow";
import { snapshotEventStream } from "./wsSnapshotEventStream";
import { terminalEventStream } from "./wsTerminalEventStream";
import { makeCursorSafeSnapshotLiveStream } from "./wsSnapshotLiveStream";
import { ComposerPredictionService } from "./composerPrediction/Services/ComposerPredictionService";
import {
  GitHubProjectProvisioningError,
  makeGitHubProjectProvisioner,
} from "./project/githubProjectProvisioning";

import {
  MAX_DIAGNOSTIC_CHILD_PROCESSES,
  THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_TIMEOUT_MS,
  THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_INITIAL_POLL_MS,
  THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_MAX_POLL_MS,
  CHAT_WORKSPACE_SUBDIRECTORIES,
  readDescendantProcesses,
  toWsRpcError,
  toLocalPreviewGrantError,
  resnapshotEscalationTracker,
  resolveTextGenerationRouting,
  failLiveUiStreamForSnapshotResync,
  SHELL_RESUME_MAX_GAP,
} from "./wsRpcHelpers.ts";
import { makeWsGitRpcHandlers } from "./wsRpcGitHandlers.ts";
import { makeWsProjectMatesRpcHandlers } from "./wsRpcProjectMatesHandlers.ts";
import {
  makeWebsocketRpcRouteLayer,
  makeWebsocketNegotiationRouteLayer,
  deviceFrameRouteLayer,
  computerFrameRouteLayer,
} from "./wsRpcRoutes.ts";

export { canManageExternalMcp, toWsRpcError } from "./wsRpcHelpers.ts";
export {
  authenticateRpcWebSocketUpgrade,
  authorizeDeviceFrameWebSocketUpgrade,
  authorizeComputerFrameWebSocketUpgrade,
  makeWebsocketRpcRouteLayer,
  makeWebsocketNegotiationRouteLayer,
} from "./wsRpcRoutes.ts";

// Partition handler layers so TypeScript does not hit TS2589 on a single oversized `toLayer` call.
const AdmittedCoreWsFeatureRpcGroup = WsFeatureRpcGroup.merge(WsDeviceRpcGroup)
  .merge(WsComputerRpcGroup)
  .merge(WsProjectAgentRpcGroup)
  .merge(WsMatesRpcGroup)
  .merge(WsInboxRecapsRpcGroup)
  .middleware(WsRequestAdmissionMiddleware);
// A separate handler layer: one more method in the group above exceeds TypeScript's instantiation limit.
const AdmittedWsSwarmRpcGroup = WsSwarmRpcGroup.middleware(WsRequestAdmissionMiddleware);

const AdmittedWaveExtensionsRpcGroup = WsMcpCatalogRpcGroup.merge(WsExternalChannelsRpcGroup)
  .merge(WsAutomationExtensionsRpcGroup)
  .merge(WsVoiceAndVaultsRpcGroup)
  .middleware(WsRequestAdmissionMiddleware);

const AdmittedWsFeatureRpcGroup = AdmittedCoreWsFeatureRpcGroup.merge(
  AdmittedWaveExtensionsRpcGroup,
);

/** Exposes the live admitted RPC method set without exporting the oversized merged group type. */
export const ADMITTED_WS_FEATURE_RPC_METHODS: ReadonlySet<string> = new Set([
  ...AdmittedWsFeatureRpcGroup.requests.keys(),
  ...AdmittedWsSwarmRpcGroup.requests.keys(),
]);

const makeWsRpcHandlersLayer = () =>
  AdmittedCoreWsFeatureRpcGroup.toLayer(
    Effect.gen(function* () {
      const checkpointDiffQuery = yield* CheckpointDiffQuery;
      const automationService = yield* AutomationService;
      const todoService = yield* TodoService;
      const projectAgentService = yield* ProjectAgentService;
      const config = yield* ServerConfig;
      let editorLanguagesDisposed = false;
      let editorLanguagesInstance: EditorLanguageService | null = null;
      let editorLanguagesPromise: Promise<EditorLanguageService> | null = null;
      const getEditorLanguages = (): Promise<EditorLanguageService> => {
        if (editorLanguagesInstance) {
          return Promise.resolve(editorLanguagesInstance);
        }
        editorLanguagesPromise ??= import("./editor/languageService").then(
          ({ EditorLanguageService: EditorLanguageServiceCtor }) => {
            const service = new EditorLanguageServiceCtor();
            if (editorLanguagesDisposed) {
              service.dispose();
              throw new Error("Language service has been disposed.");
            }
            editorLanguagesInstance = service;
            return service;
          },
        );
        return editorLanguagesPromise;
      };
      const worktreeSetupRuns = makeWorktreeSetupRuns();
      yield* Effect.addFinalizer(() => Effect.promise(() => worktreeSetupRuns.stopAll()));
      let editorDebugInstance: EditorDebugService | null = null;
      const getEditorDebug = (): EditorDebugService => {
        editorDebugInstance ??= new EditorDebugService(config.stateDir);
        return editorDebugInstance;
      };
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => editorDebugInstance?.dispose() ?? Promise.resolve()),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          editorLanguagesDisposed = true;
          editorLanguagesInstance?.dispose();
          editorLanguagesInstance = null;
        }),
      );
      const devServerManager = yield* DevServerManager;
      const fileSystem = yield* FileSystem.FileSystem;
      const externalMcp = yield* ExternalMcpService;
      const mcpConnectors = yield* McpConnectors;
      const git = yield* GitCore;
      const github = yield* GitHubCli;
      const keybindings = yield* Keybindings;
      const open = yield* Open;
      const orchestrationEngine = yield* OrchestrationEngineService;
      const providerCommandReactor = yield* ProviderCommandReactor;
      const sidechatExpiryReactor = yield* SidechatExpiryReactor;
      const path = yield* Path.Path;
      const composerPrediction = yield* ComposerPredictionService;
      const profileStatsQuery = yield* ProfileStatsQuery;
      const recapStatsQuery = yield* RecapStatsQuery;
      const usageAnalyticsQuery = yield* UsageAnalyticsQuery;
      const threadSearchQuery = yield* ThreadSearchQuery;
      const canvasMediaQuery = yield* CanvasMediaQuery;
      const projectionReadModelQuery = yield* ProjectionSnapshotQuery;
      const lifecycleEvents = yield* ServerLifecycleEvents;
      const runtimeStartup = yield* ServerRuntimeStartup;
      const serverEnvironment = yield* ServerEnvironment;
      const queuedTurnPromotions = yield* QueuedTurnPromotionRepository;
      const automationRepository = yield* AutomationRepository;
      const desktopUpdates = makeDesktopUpdateRpcHandlers(
        Effect.gen(function* () {
          const [sessions, model, queued, servers, automations] = yield* Effect.all(
            [
              providerService.listSessions(),
              orchestrationEngine.getReadModel(),
              queuedTurnPromotions.listPendingThreadIds,
              devServerManager.list,
              automationRepository.listRecoverableRuns({ limit: 1 }),
            ],
            { concurrency: "unbounded" },
          );
          if (
            model.threads.some(hasDesktopUpdateThreadWork) ||
            queued.length > 0 ||
            servers.servers.length > 0 ||
            automations.length > 0
          )
            return true;
          return yield* hasDesktopUpdateProviderWork(
            sessions,
            model.threads.map((thread) => thread.id),
            providerService.hasLiveRuntimeTasks,
            providerService.listRetainedSessions,
          );
        }),
      );
      const agentGateway = Option.getOrUndefined(yield* Effect.serviceOption(AgentGateway));
      const serverSettings = yield* ServerSettingsService;
      const prewarmDraftThread = (threadId: ThreadId, draft: ProviderPrewarmDraft | null) =>
        Effect.gen(function* () {
          if (draft === null) {
            yield* providerService.releaseDraftPrewarm?.(threadId) ?? Effect.void;
            return false;
          }
          if (!providerService.prewarmDraftSession) return false;
          const [thread, project, settings] = yield* Effect.all([
            projectionReadModelQuery.getThreadShellById(threadId),
            projectionReadModelQuery.getProjectShellById(draft.projectId),
            serverSettings.getSettings,
          ]);
          const startInput = Option.isSome(thread)
            ? undefined
            : draftSessionStartInput({
                threadId,
                draft,
                settings,
                project: Option.getOrUndefined(project),
              });
          if (startInput === undefined) {
            yield* providerService.releaseDraftPrewarm?.(threadId) ?? Effect.void;
            return false;
          }
          return yield* providerService.prewarmDraftSession(threadId, startInput);
        });

      const prewarmExistingThread = (threadId: ThreadId) =>
        Effect.gen(function* () {
          if (!providerService.prewarmSession) return false;
          const thread = Option.getOrUndefined(
            yield* projectionReadModelQuery
              .getThreadShellById(threadId)
              .pipe(Effect.catch(() => Effect.succeed(Option.none()))),
          );
          const inWorktree =
            thread !== undefined &&
            resolveThreadWorkspaceState({
              envMode: thread.envMode,
              worktreePath: thread.worktreePath,
            }) === "worktree-ready";
          const project = inWorktree
            ? Option.getOrUndefined(
                yield* projectionReadModelQuery
                  .getProjectShellById(thread.projectId)
                  .pipe(Effect.catch(() => Effect.succeed(Option.none()))),
              )
            : undefined;
          return yield* providerService.prewarmSession({
            threadId,
            ...(project?.workspaceRoot ? { projectRoot: project.workspaceRoot } : {}),
          });
        });

      const providerAdapterRegistry = yield* ProviderAdapterRegistry;
      const providerDiscoveryService = yield* ProviderDiscoveryService;
      const providerHealth = yield* ProviderHealth;
      const providerService = yield* ProviderService;
      const keepAwake = yield* KeepAwakeService;
      const terminalManager = yield* TerminalManager;
      const textGeneration = yield* TextGeneration;
      const workspaceEntries = yield* WorkspaceEntries;
      const workspaceFileSystem = yield* WorkspaceFileSystem;
      const threadDiagnostics = yield* ThreadDiagnosticsQuery;
      const remoteSessions = yield* RemoteSessionRegistryService;
      const eventStore = yield* OrchestrationEventStore;
      const providerRuntimeEvents = yield* ProviderRuntimeEventRepository;
      const readOwnerThreadDiagnostics = makeOwnerThreadDiagnosticReader({
        eventStore,
        providerRuntimeEvents,
        requireThreadShell: (threadId) =>
          projectionReadModelQuery.getThreadShellById(ThreadId.makeUnsafe(threadId)).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(new Error("Thread was not found.")),
                onSome: Effect.succeed,
              }),
            ),
          ),
      });
      const deviceService = Option.getOrUndefined(yield* Effect.serviceOption(DeviceService));
      // One per server: it owns the credential file, and pending sign-ins must outlive the WebSocket so a reconnecting client can finish.
      const accountSession = createAccountSession({
        baseDir: config.baseDir,
        ...(config.devUrl ? { devUrl: config.devUrl } : {}),
      });
      const computerService = Option.getOrUndefined(yield* Effect.serviceOption(ComputerService));
      const connectionSessions = yield* WsConnectionSessions;
      const computerInterests = new ComputerEventInterests(connectionSessions.onClose);
      const computerHandlers = makeWsComputerHandlers(
        computerService,
        Option.getOrUndefined(yield* Effect.serviceOption(AgentGatewaySessionRegistry)),
      );
      const githubProjectProvisioner = yield* makeGitHubProjectProvisioner({
        homeDir: config.homeDir,
        fileSystem,
        path,
        git,
        github,
      });
      const streamAdmission = yield* makeWsStreamAdmission({
        recordRejection: (incident) =>
          threadDiagnostics
            .recordOperationalDiagnostic({
              ...(incident.threadId ? { threadId: incident.threadId } : {}),
              source: "server",
              kind: "ws.stream-admission-rejected",
              severity: "warning",
              code: incident.errorCode,
              detail: {
                reason: incident.reason,
                active: incident.active,
                activeThreads: incident.activeThreads,
                streamLimit: MAX_STREAMS_PER_RPC_CLIENT,
                threadLimit: MAX_THREAD_STREAMS_PER_RPC_CLIENT,
              },
              occurredAt: new Date().toISOString(),
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Failed to persist streaming RPC rejection diagnostic.", {
                  error: String(error),
                }),
              ),
            ),
      });
      const trackSidechatVisibility =
        (threadId: ThreadId) =>
        <A, E, R>(stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
          Stream.unwrap(
            Effect.acquireRelease(sidechatExpiryReactor.viewStarted(threadId), () =>
              sidechatExpiryReactor.viewEnded(threadId),
            ).pipe(Effect.as(stream)),
          );
      const recordThreadStreamOverflow = (threadId: string, report: LiveUiStreamDropReport) =>
        threadDiagnostics
          .recordOperationalDiagnostic({
            threadId,
            source: "server",
            kind: "ws.thread-stream-overflow",
            severity: "warning",
            code: ORCHESTRATION_STREAM_OVERFLOW_CODE,
            detail: {
              label: report.label,
              capacity: report.capacity,
              retainedSerializedBytes: report.retainedSerializedBytes ?? null,
              maxSerializedBytes: report.maxSerializedBytes ?? null,
              retryable: true,
            },
            occurredAt: new Date().toISOString(),
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to persist thread stream overflow diagnostic.", {
                error: String(error),
              }),
            ),
          );
      const recordThreadResnapshotRequired = (
        threadId: string,
        report: {
          readonly snapshotSequence: number;
          readonly highWaterSequence: number;
          readonly replayCount: number;
          readonly replayLimit: number;
        },
      ) =>
        threadDiagnostics
          .recordOperationalDiagnostic({
            threadId,
            source: "server",
            kind: "ws.thread-stream-resnapshot-required",
            severity: "warning",
            code: "ORCHESTRATION_RESNAPSHOT_REQUIRED",
            detail: {
              snapshotSequence: report.snapshotSequence,
              highWaterSequence: report.highWaterSequence,
              replayCount: report.replayCount,
              replayLimit: report.replayLimit,
            },
            occurredAt: new Date().toISOString(),
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to persist thread resnapshot diagnostic.", {
                error: String(error),
              }),
            ),
          );

      // The client subscribes as soon as a create RPC resolves, before the projector commits; waiting is safe as the live tap attaches first.
      const loadThreadDetailSnapshotWithBootstrapWait = (threadId: ThreadId) =>
        Effect.gen(function* () {
          const immediate = yield* projectionReadModelQuery.getThreadDetailSnapshotById(threadId);
          if (Option.isSome(immediate)) {
            return immediate;
          }
          const deadline = Date.now() + THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_TIMEOUT_MS;
          const wake = yield* Queue.sliding<void>(1);
          const domainEventSubscription = orchestrationEngine.subscribeDomainEvents;
          if (domainEventSubscription) {
            const domainEvents = yield* domainEventSubscription;
            yield* domainEvents.pipe(
              Stream.filter((event) => isThreadDetailEventFor(event, threadId)),
              Stream.runForEach(() => Effect.sync(() => Queue.offerUnsafe(wake, undefined))),
              Effect.forkScoped,
            );
          }
          let pollDelayMs = THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_INITIAL_POLL_MS;
          while (true) {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              return Option.none<OrchestrationThreadDetailSnapshot>();
            }
            yield* Effect.sleep(Math.min(pollDelayMs, remainingMs)).pipe(
              Effect.raceFirst(Queue.take(wake)),
              Effect.asVoid,
            );
            const detail = yield* projectionReadModelQuery.getThreadDetailSnapshotById(threadId);
            if (Option.isSome(detail) || Date.now() >= deadline) {
              return detail;
            }
            pollDelayMs = Math.min(THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_MAX_POLL_MS, pollDelayMs * 2);
          }
        }).pipe(Effect.scoped);

      const canonicalizeProjectWorkspaceRoot = Effect.fnUntraced(function* (
        workspaceRoot: string,
        options: { readonly createIfMissing?: boolean } = {},
      ) {
        const rawWorkspaceRoot = workspaceRoot.trim();
        const expandedWorkspaceRoot =
          rawWorkspaceRoot === "~"
            ? config.homeDir
            : rawWorkspaceRoot.startsWith("~/") || rawWorkspaceRoot.startsWith("~\\")
              ? path.join(config.homeDir, rawWorkspaceRoot.slice(2))
              : rawWorkspaceRoot;
        const normalizedWorkspaceRoot = path.resolve(expandedWorkspaceRoot);
        let workspaceStat = yield* fileSystem
          .stat(normalizedWorkspaceRoot)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (!workspaceStat) {
          if (!options.createIfMissing) {
            return yield* new WsRpcError({
              message: `Project directory does not exist: ${normalizedWorkspaceRoot}`,
            });
          }
          yield* fileSystem.makeDirectory(normalizedWorkspaceRoot, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new WsRpcError({
                  message: `Failed to create project directory: ${normalizedWorkspaceRoot}`,
                  cause,
                }),
            ),
          );
          workspaceStat = yield* fileSystem
            .stat(normalizedWorkspaceRoot)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (!workspaceStat) {
            return yield* new WsRpcError({
              message: `Failed to create project directory: ${normalizedWorkspaceRoot}`,
            });
          }
        }
        if (workspaceStat.type !== "Directory") {
          return yield* new WsRpcError({
            message: `Project path is not a directory: ${normalizedWorkspaceRoot}`,
          });
        }
        return yield* realpathNearestExisting(normalizedWorkspaceRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      });
      const prepareWorkspaceSubdirectories = Effect.fnUntraced(function* (
        workspaceRoot: string,
        relativeDirnames: readonly string[],
      ) {
        for (const dirname of relativeDirnames) {
          const childPath = path.join(workspaceRoot, dirname);
          yield* fileSystem.makeDirectory(childPath, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new WsRpcError({
                  message: `Failed to create workspace directory: ${childPath}`,
                  cause,
                }),
            ),
          );
        }
      });
      const prepareChatWorkspaceRoot = (workspaceRoot: string) =>
        prepareWorkspaceSubdirectories(workspaceRoot, CHAT_WORKSPACE_SUBDIRECTORIES);
      const prepareStudioWorkspaceRoot = (workspaceRoot: string) =>
        prepareWorkspaceSubdirectories(workspaceRoot, STUDIO_WORKSPACE_SUBDIRECTORIES).pipe(
          Effect.andThen(
            ensureStudioWorkspaceInstructionsFiles(workspaceRoot).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("failed to write studio workspace instructions", {
                  workspaceRoot,
                  cause,
                }),
              ),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
          ),
        );
      const prepareGroupWorkspaceRoot = (workspaceRoot: string) =>
        fileSystem.makeDirectory(workspaceRoot, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new WsRpcError({
                message: `Failed to create hub workspace: ${workspaceRoot}`,
                cause,
              }),
          ),
          Effect.andThen(
            ensureGroupWorkspaceInstructionsFiles(workspaceRoot).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("failed to write hub workspace instructions", {
                  workspaceRoot,
                  cause,
                }),
              ),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
          ),
        );

      const normalizeDispatchCommand = makeDispatchCommandNormalizer<WsRpcError>({
        attachmentsDir: config.attachmentsDir,
        chatWorkspaceRoot: config.chatWorkspaceRoot,
        studioWorkspaceRoot: config.studioWorkspaceRoot,
        groupsWorkspaceRoot: config.groupsWorkspaceRoot,
        fileSystem,
        path,
        canonicalizeProjectWorkspaceRoot,
        listGroupWorkspaceRoots: () =>
          projectionReadModelQuery.getCommandReadModel().pipe(
            Effect.map((readModel) =>
              readModel.projects
                .filter((project) => project.kind === "group" && project.deletedAt === null)
                .map((project) => ({
                  projectId: project.id,
                  workspaceRoot: project.workspaceRoot,
                })),
            ),
            Effect.mapError(
              (cause) =>
                new WsRpcError({
                  message: "Failed to list hub workspace roots.",
                  cause,
                }),
            ),
          ),
        prepareChatWorkspaceRoot,
        prepareStudioWorkspaceRoot,
        prepareGroupWorkspaceRoot,
      });

      const importThread = makeImportThreadHandler({
        fileSystem,
        orchestrationEngine,
        path,
        platform: process.platform,
        projectionSnapshotQuery: projectionReadModelQuery,
        providerAdapterRegistry,
        providerService,
        serverSettings,
      });
      const projectImports = makeProjectImportHandlers({
        repository: yield* makeProjectImportRepository,
        orchestrationEngine,
        providerService,
        providerAdapterRegistry,
        serverSettings,
        homeDir: config.homeDir,
        stateDir: config.stateDir,
      });

      const dispatchOrchestrationCommand = (command: OrchestrationCommand) =>
        Effect.gen(function* () {
          const attachmentPrincipal = yield* CurrentManagedAttachmentPrincipal;
          return yield* runtimeStartup.enqueueCommand(
            orchestrationEngine.dispatch(command, {
              attachmentPrincipal,
              readLiveSteerTurn: (ownerThreadId) =>
                providerService
                  .listSessions()
                  .pipe(
                    Effect.map(
                      (sessions) =>
                        sessions.find(
                          (session) =>
                            session.threadId === ownerThreadId && session.status === "running",
                        )?.activeTurnId,
                    ),
                  ),
            }),
          );
        });

      const terminalTitleTracker = new TerminalThreadTitleTracker();
      const resetTerminalTitleBuffer = (threadId: string, terminalId: string | null) =>
        Effect.sync(() => terminalTitleTracker.reset(threadId, terminalId));
      const maybeAutoRenameTerminalThread = Effect.fnUntraced(function* (input: {
        threadId: string;
        terminalId: string;
        data: string;
      }) {
        const readModel = yield* orchestrationEngine.getReadModel();
        const thread = readModel.threads.find((entry) => entry.id === input.threadId);
        if (!thread) {
          return;
        }
        const nextTitle = terminalTitleTracker.consumeWrite({
          currentTitle: thread.title,
          data: input.data,
          terminalId: input.terminalId,
          threadId: input.threadId,
        });
        if (!nextTitle) {
          return;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe(`server:terminal-title-rename:${crypto.randomUUID()}`),
          threadId: ThreadId.makeUnsafe(input.threadId),
          title: nextTitle,
        });
      });

      const stopLocalServerAndTrackedProjectRun = Effect.fnUntraced(function* (input: {
        pid: number;
        port: number;
      }) {
        const localServer = yield* Effect.promise(() => findLocalServerForStop(input));
        const result = yield* Effect.promise(() => stopLocalServer(input, localServer));
        if (localServer?.isStoppable) {
          const devServers = yield* devServerManager.list;
          const trackedServer = findProjectDevServerForLocalServer({
            localServer,
            devServers: devServers.servers,
          });
          if (trackedServer) {
            yield* devServerManager
              .stop({ projectId: trackedServer.projectId })
              .pipe(Effect.catch(() => Effect.void));
          }
        }
        return result;
      });

      const readProviderStatuses = providerHealth.getStatuses.pipe(
        Effect.flatMap(projectProviderStatusesForWsSession),
      );
      const streamProviderStatuses = providerHealth.streamChanges.pipe(
        Stream.mapEffect(projectProviderStatusesForWsSession),
      );
      const discoverEditors = yield* makeEditorDiscovery;
      const loadServerConfig = Effect.gen(function* () {
        const keybindingsConfig = yield* keybindings.loadConfigState;
        const providerStatuses = yield* readProviderStatuses;
        return {
          cwd: config.cwd,
          homeDir: config.homeDir,
          chatWorkspaceRoot: config.chatWorkspaceRoot,
          studioWorkspaceRoot: config.studioWorkspaceRoot,
          groupsWorkspaceRoot: config.groupsWorkspaceRoot,
          worktreesDir: config.worktreesDir,
          keybindingsConfigPath: config.keybindingsConfigPath,
          keybindings: keybindingsConfig.keybindings,
          defaultKeybindings: DEFAULT_RESOLVED_KEYBINDINGS,
          issues: keybindingsConfig.issues,
          providers: providerStatuses,
          availableEditors: yield* discoverEditors.pipe(
            Effect.catch((cause) =>
              Effect.logWarning("editor discovery failed", { cause }).pipe(Effect.as([])),
            ),
          ),
          designCanvas: designCanvasAccess(),
          artifacts: { ...artifactAccess(), canManage: yield* hasArtifactDevice },
        };
      });

      const previewThreadWorkspace = Effect.fnUntraced(function* (threadId: ThreadId) {
        const thread = yield* projectionReadModelQuery.getThreadShellById(threadId);
        if (Option.isNone(thread)) {
          return yield* new WsRpcError({ message: "Preview thread was not found." });
        }
        const project = yield* projectionReadModelQuery.getProjectShellById(thread.value.projectId);
        return resolveThreadWorkspaceCwd({
          thread: thread.value,
          projects: Option.isSome(project) ? [project.value] : [],
        });
      });

      const pruneManagedWorktrees = pruneProjectedArchivedManagedWorktrees({
        homeDir: config.homeDir,
        worktreesDir: config.worktreesDir,
        snapshotQuery: projectionReadModelQuery,
        git,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("managed worktree retention failed", {
            cause: String(cause),
          }).pipe(
            Effect.andThen(
              listManagedWorktrees({ worktreesDir: config.worktreesDir, git }).pipe(
                Effect.catchCause((listCause) =>
                  Effect.logWarning("managed worktree inventory scan failed", {
                    cause: String(listCause),
                  }).pipe(Effect.as([])),
                ),
              ),
            ),
          ),
        ),
      );
      const storageUsage = yield* makeStorageUsage({
        config,
        git,
        listWorktrees: pruneManagedWorktrees,
        readOwners: Effect.all({
          threads: projectionReadModelQuery.listManagedWorktreeThreads(),
          shell: projectionReadModelQuery.getShellSnapshot(),
        }).pipe(
          Effect.map(({ threads, shell }) => ({
            threads,
            activeDirectories: [
              ...shell.projects.map((project) => project.workspaceRoot),
              ...shell.threads.flatMap((thread) =>
                thread.archivedAt ? [] : (thread.workingDirectory ?? []),
              ),
            ],
          })),
        ),
        stopWorktreeSetup: worktreeSetupRuns.stop,
      });
      const getOrchestrationHighWaterSequence = orchestrationEngine.getEventHighWaterSequence.pipe(
        Effect.mapError((cause) =>
          toWsRpcError(cause, "Failed to capture orchestration high-water sequence"),
        ),
      );

      const rpcEffect = <A, E, R>(effect: Effect.Effect<A, E, R>, fallbackMessage: string) =>
        effect.pipe(Effect.mapError((cause) => toWsRpcError(cause, fallbackMessage)));
      const canvasRpcHandlers = makeCanvasRpcHandlers({
        stateDir: config.stateDir,
        projectExists: projectExistsFrom(projectionReadModelQuery.getProjectShellById),
        guardEventStream: (clientId, stream) =>
          streamAdmission.guard(
            clientId,
            { key: "canvas.events" },
            bufferLiveUiStream(stream, {
              label: "canvas.events",
              capacity: 256,
              onDroppedEvents: failLiveUiStreamForSnapshotResync,
            }),
          ),
        listMedia: canvasMediaQuery.list,
        toRpcError: toWsRpcError,
      });

      const accountRpcHandlers = makeAccountRpcHandlers({
        accountSession,
        openBrowser: (url) => open.openBrowser(url),
      });
      const hostConnectionRegistry = yield* HostConnectionRegistryService;
      const hostTrust = yield* RemoteHostTrustRepository;
      const deviceTrust = yield* RemoteDeviceTrustRepository;
      const authControlPlane = yield* AuthControlPlane;
      const readRemoteAccountBinding = async () => {
        const credentials = await readAccountCredentials(
          accountStateDirectory(config.baseDir, config.devUrl),
        );
        if (!credentials?.userId) return undefined;
        const local = await Effect.runPromise(serverEnvironment.getDescriptor);
        return {
          controllerEnvironmentId: local.environmentId,
          accountAuthority: accountApiIssuer(credentials.accountUrl),
          userId: credentials.userId,
          organizationId: credentials.organizationId,
        };
      };
      const sshHosts = makeSshHostRuntime({
        config,
        desktopVersion: serverVersion,
        readBinding: readRemoteAccountBinding,
        remoteEntitlement: () => accountSession.remoteEntitlement(),
      });
      const threadHandoff = makeRemoteThreadHandoffHandlers({
        environment: serverEnvironment,
        registry: hostConnectionRegistry,
        projection: projectionReadModelQuery,
        receipts: yield* OrchestrationCommandReceiptRepository,
        discovery: providerDiscoveryService,
        settings: serverSettings,
        fileSystem,
        git,
        stateDir: config.stateDir,
        worktreesDir: config.worktreesDir,
        awaitReady: runtimeStartup.awaitCommandReady,
        readAccountBinding: readRemoteAccountBinding,
        isPairedHost: async (environmentId, hostId) => {
          if (sshHosts.isSshHost(hostId)) {
            return (await sshHosts.listPaired()).some(
              (pairing) => pairing.hostId === hostId && pairing.environmentId === environmentId,
            );
          }
          const binding = await readRemoteAccountBinding();
          if (!binding) return false;
          const row = await Effect.runPromise(hostTrust.get(binding, environmentId));
          return Boolean(row?.pairedAt && row.hostId === hostId);
        },
        dispatch: dispatchOrchestrationCommand,
      });
      const hostConnections = makeHostConnectionsPort({
        accountSession,
        registry: hostConnectionRegistry,
        sshHosts,
        sshExecutionScope: async (environmentId) => {
          const binding = await readRemoteAccountBinding();
          return binding
            ? {
                environmentId,
                channel: remotePairingChannel(),
                accountAuthority: binding.accountAuthority,
                userId: binding.userId,
                organizationId: binding.organizationId,
              }
            : undefined;
        },
        setDesired: async (hostId, desired) => {
          const binding = await readRemoteAccountBinding();
          if (binding) await Effect.runPromise(hostTrust.setDesired(binding, hostId, desired));
        },
        listPaired: async () => {
          const binding = await readRemoteAccountBinding();
          if (!binding) return [];
          return (await Effect.runPromise(hostTrust.listPaired(binding))).map(
            ({ hostId, environmentId }) => ({ hostId, environmentId }),
          );
        },
        listDesired: async () => {
          const binding = await readRemoteAccountBinding();
          if (!binding) return [];
          return (await Effect.runPromise(hostTrust.listDesired(binding))).map(
            ({ hostId, environmentId, label }) => ({ hostId, environmentId, label }),
          );
        },
        readTrust: async (host) => {
          const credentials = await readAccountCredentials(
            accountStateDirectory(config.baseDir, config.devUrl),
          );
          if (!credentials?.userId) return undefined;
          const local = await Effect.runPromise(serverEnvironment.getDescriptor);
          const trusted = await Effect.runPromise(
            hostTrust.get(
              {
                controllerEnvironmentId: local.environmentId,
                accountAuthority: accountApiIssuer(credentials.accountUrl),
                userId: credentials.userId,
                organizationId: credentials.organizationId,
              },
              host.environmentId,
            ),
          );
          return trusted?.pairedAt && trusted.hostId === host.id
            ? {
                ...trusted,
                executionScope: {
                  environmentId: trusted.environmentId,
                  channel: trusted.channel,
                  accountAuthority: accountApiIssuer(credentials.accountUrl),
                  userId: credentials.userId,
                  organizationId: credentials.organizationId,
                },
              }
            : undefined;
        },
      });
      if (!remoteConnectionsUnavailableReason(config.stateDir)) {
        const stopConnections = superviseHostConnections(hostConnections, hostConnectionRegistry);
        yield* Effect.addFinalizer(() => Effect.sync(stopConnections));
        yield* runtimeStartup.awaitCommandReady.pipe(
          Effect.andThen(
            threadHandoff.reapWorkspace.pipe(
              Effect.ignore,
              Effect.repeat(Schedule.spaced("10 minutes")),
            ),
          ),
          Effect.ignore,
          Effect.forkScoped,
        );
      }
      const hostsRpcHandlers = makeHostsRpcHandlers({
        remoteAccess: makeRemoteAccessManagement({
          config,
          environment: serverEnvironment,
          control: authControlPlane,
          devices: deviceTrust,
          hosts: hostTrust,
          account: accountSession,
          connections: hostConnectionRegistry,
          sshHosts,
        }),
        accountSession,
        remoteSessions,
        hostConnections,
        sshHosts,
      });
      const tasksEnabled = isServerBetaFeatureEnabled("tasks");
      const tasksUnavailableError = () =>
        new WsRpcError({
          message: "Tasks is unavailable on this server.",
          code: TASKS_UNAVAILABLE_ERROR_CODE,
          retryable: false,
        });
      const whenTasksEnabled = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        tasksEnabled ? effect : Effect.fail(tasksUnavailableError());
      const inlineVisualsEnabled = isServerBetaFeatureEnabled(INLINE_VISUALS_BETA_FEATURE);

      const toProjectProvisionRpcError = (cause: unknown) =>
        cause instanceof GitHubProjectProvisioningError
          ? new WsRpcError({
              message: cause.message,
              code: cause.code,
              retryable: cause.retryable,
            })
          : toWsRpcError(cause, "Failed to clone and add the GitHub project");

      const findRegisteredProjectId = (workspaceRoot: string) =>
        orchestrationEngine
          .getReadModel()
          .pipe(
            Effect.map(
              (readModel) =>
                readModel.projects.find(
                  (project) =>
                    project.kind === "project" &&
                    project.deletedAt === null &&
                    workspaceRootsEqual(project.workspaceRoot, workspaceRoot),
                )?.id ?? null,
            ),
          );

      const requireLoopbackOwner = (message: string) =>
        Effect.gen(function* () {
          yield* requireWsOwnerSession;
          if (!isLoopbackHost(config.host) || config.publicUrl !== undefined) {
            return yield* Effect.fail(new WsRpcError({ message }));
          }
        });
      const requireOwner = requireLoopbackOwner(
        "External MCP management is available only on a loopback-only instance.",
      );
      const mcpConnectorRpcHandlers = makeMcpConnectorRpcHandlers({
        connectors: mcpConnectors,
        loopbackOnly: isLoopbackHost(config.host) && config.publicUrl === undefined,
        toRpcError: toWsRpcError,
      });

      const wsGitRpcHandlers = yield* makeWsGitRpcHandlers({
        worktreeSetupRuns,
        dispatchOrchestrationCommand,
        storageUsage,
      });
      const wsProjectMatesRpcHandlers = yield* makeWsProjectMatesRpcHandlers({
        streamAdmission,
      });

      return AdmittedCoreWsFeatureRpcGroup.of({
        [WS_METHODS.remoteThreadHandoff]: (request) =>
          rpcEffect(threadHandoff.handoff(request), "Conversation handoff failed."),
        [WS_METHODS.remoteThreadHandoffExport]: (request) =>
          rpcEffect(threadHandoff.exportToPeer(request), "Conversation handoff export failed."),
        [WS_METHODS.remoteThreadHandoffReceive]: (request) =>
          rpcEffect(threadHandoff.receiveFromPeer(request), "Conversation handoff import failed."),
        [WS_METHODS.remoteThreadHandoffWorkspace]: (request) =>
          rpcEffect(threadHandoff.workspaceFromPeer(request), "Workspace handoff failed."),
        [WS_METHODS.agentGatewayCall]: (call) =>
          rpcEffect(
            Effect.gen(function* () {
              const principal = yield* CurrentManagedAttachmentPrincipal;
              if (!agentGateway?.handleRemoteTool)
                return yield* Effect.fail(
                  new WsRpcError({ message: "Remote agent tools require an updated server." }),
                );
              const result = yield* agentGateway.handleRemoteTool(call, principal.ownerId);
              return yield* Schema.decodeUnknownEffect(RemoteAgentResult)(result);
            }),
            "Remote agent tool failed",
          ),
        [ORCHESTRATION_WS_METHODS.settleTurnDispatch]: ({ command }) =>
          rpcEffect(
            Effect.gen(function* () {
              if (command.commandId.startsWith(REMOTE_THREAD_HANDOFF_COMMAND_PREFIX))
                return yield* new WsRpcError({
                  message: "This command ID is reserved by the server.",
                });
              const { command: normalizedCommand } = yield* normalizeDispatchCommand({ command });
              const attachmentPrincipal = yield* CurrentManagedAttachmentPrincipal;
              return yield* runtimeStartup
                .enqueueCommand(
                  orchestrationEngine.dispatch(normalizedCommand, {
                    attachmentPrincipal,
                    settleOnly: true,
                  }),
                )
                .pipe(
                  Effect.map(({ sequence }) => ({ status: "accepted" as const, sequence })),
                  Effect.catchTag("OrchestrationCommandPreviouslyRejectedError", (error) =>
                    Effect.succeed({ status: "rejected" as const, message: error.detail }),
                  ),
                );
            }),
            "Failed to resolve the original message delivery.",
          ),
        [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command) =>
          rpcEffect(
            Effect.gen(function* () {
              // Only the authenticated receiver may assign cross-computer provenance or receipts.
              if (
                command.commandId.startsWith(REMOTE_THREAD_HANDOFF_COMMAND_PREFIX) ||
                (command.type === "thread.meta.update" &&
                  command.handoff?.sourceEnvironmentId !== undefined)
              )
                return yield* new WsRpcError({
                  message:
                    "Cross-computer handoff metadata and command IDs are reserved by the server.",
                });
              if (
                command.commandId.startsWith("mates:") ||
                (command.type === "thread.turn.start" &&
                  command.message.messageId.startsWith("mates:")) ||
                (command.type === "thread.activity.append" &&
                  command.activity.id.startsWith("mates:"))
              ) {
                return yield* new WsRpcError({
                  message: "Mates command, message, and activity IDs are reserved by the server.",
                });
              }
              const principal = yield* CurrentManagedAttachmentPrincipal;
              if (
                principal.ownerId.startsWith("remote-device:") &&
                (("enableComputerControl" in command && command.enableComputerControl) ||
                  ("computerControlMode" in command &&
                    command.computerControlMode &&
                    command.computerControlMode !== "off") ||
                  (command.type === "thread.turn.start" &&
                    parseComputerInvocation(command.message.text)) ||
                  (command.type === "thread.message.edit-and-resend" &&
                    parseComputerInvocation(command.text)))
              ) {
                return yield* Effect.fail(new WsRpcError({ message: REMOTE_NATIVE_UNAVAILABLE }));
              }
              if (!isServerGroupsEnabled() && isGroupProjectCommand(command)) {
                return yield* Effect.fail(new WsRpcError({ message: GROUPS_BETA_ONLY_MESSAGE }));
              }
              const { command: normalizedCommand, prepareWorkspaceRoot } =
                yield* normalizeDispatchCommand({
                  command: withoutRemoteResumeComputerGrant(command, principal.ownerId),
                });
              if (
                normalizedCommand.type === "thread.turn.start" ||
                normalizedCommand.type === "thread.turn.resume"
              ) {
                yield* projectAgentService.assertGroupCoordinatorTurnAllowed({
                  threadId: normalizedCommand.threadId,
                });
              }
              const result = yield* dispatchOrchestrationCommand(normalizedCommand);
              // Scaffold managed workspace subdirectories only after the decider accepts the command; a rejected dispatch must not touch disk.
              if (prepareWorkspaceRoot) {
                yield* prepareWorkspaceRoot;
              }
              if (normalizedCommand.type === "thread.archive") {
                yield* Effect.forkDetach(pruneManagedWorktrees);
              }
              return result;
            }),
            "Failed to dispatch orchestration command",
          ),
        [ORCHESTRATION_WS_METHODS.importThread]: (input) =>
          rpcEffect(importThread(input), "Failed to import thread"),
        [ORCHESTRATION_WS_METHODS.listProjectImports]: (input) =>
          rpcEffect(projectImports.listProjectImports(input), "Failed to find local projects"),
        [ORCHESTRATION_WS_METHODS.listProjectImportThreads]: (input) =>
          rpcEffect(
            projectImports.listProjectImportThreads(input),
            "Failed to list project conversations",
          ),
        [ORCHESTRATION_WS_METHODS.findProjectImportSessions]: (input) =>
          rpcEffect(
            projectImports.findProjectImportSessions(input),
            "Failed to find local conversations",
          ),
        [ORCHESTRATION_WS_METHODS.loadProjectImportHistory]: (input) =>
          rpcEffect(
            projectImports.loadProjectImportHistory(input),
            "Failed to load imported history",
          ),
        [ORCHESTRATION_WS_METHODS.importProject]: (input) =>
          rpcEffect(projectImports.importProject(input), "Failed to import project"),
        [ORCHESTRATION_WS_METHODS.regenerateThreadTitle]: (input) =>
          rpcEffect(
            providerCommandReactor.regenerateThreadTitle(input),
            "Failed to regenerate thread title",
          ),
        [ORCHESTRATION_WS_METHODS.getSnapshot]: () =>
          rpcEffect(
            projectionReadModelQuery.getSnapshot(),
            "Failed to load orchestration snapshot",
          ),
        [ORCHESTRATION_WS_METHODS.getShellSnapshot]: () =>
          rpcEffect(
            projectionReadModelQuery.getShellSnapshot({
              verifyEmptyThreads: true,
              includeLatestReplyPreview: true,
            }),
            "Failed to load orchestration shell snapshot",
          ),
        [ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot]: (input) =>
          rpcEffect(
            projectionReadModelQuery
              .getThreadDetailSnapshotById(input.threadId)
              .pipe(Effect.map(Option.getOrNull)),
            "Failed to load orchestration thread detail snapshot",
          ),
        [ORCHESTRATION_WS_METHODS.searchThreads]: (input) =>
          rpcEffect(threadSearchQuery.searchThreads(input), "Failed to search threads"),
        [ORCHESTRATION_WS_METHODS.repairState]: () =>
          rpcEffect(orchestrationEngine.repairState(), "Failed to repair orchestration state"),
        [ORCHESTRATION_WS_METHODS.getTurnDiff]: (input) =>
          rpcEffect(checkpointDiffQuery.getTurnDiff(input), "Failed to load turn diff"),
        [ORCHESTRATION_WS_METHODS.getFullThreadDiff]: (input) =>
          rpcEffect(
            checkpointDiffQuery.getFullThreadDiff(input),
            "Failed to load full thread diff",
          ),
        [ORCHESTRATION_WS_METHODS.artifact]: (input) =>
          artifactDeviceAllowed(input.scope).pipe(
            Effect.flatMap((allowed) => (allowed ? Effect.void : requireOwnerRole)),
            Effect.flatMap(
              (): Effect.Effect<ArtifactResult, WsRpcError> =>
                input.action === "convert"
                  ? rpcEffect(
                      convertLocalWebsite(
                        makeVisualInputs(
                          config.attachmentsDir,
                          orchestrationEngine,
                          projectionReadModelQuery,
                        ),
                        input,
                      ),
                      "Unable to make an artifact from this website.",
                    )
                  : Effect.tryPromise({
                      try: () =>
                        handleArtifactRequest(input, config.attachmentsDir, accountSession, () =>
                          Effect.runPromise(
                            projectionReadModelQuery.listThreadWebsiteActivities(
                              input.threadId,
                              inlineVisualActivityId(input.revision),
                            ),
                          ),
                        ),
                      catch: (cause) =>
                        cause instanceof WsRpcError
                          ? cause
                          : new WsRpcError({
                              message: "Unable to load or share this artifact.",
                              retryable: false,
                            }),
                    }),
            ),
          ),
        [ORCHESTRATION_WS_METHODS.getInlineVisual]: (input) =>
          inlineVisualsEnabled
            ? rpcEffect(
                Effect.tryPromise(() =>
                  readInlineVisual({
                    attachmentsDir: config.attachmentsDir,
                    threadId: input.threadId,
                    visualId: input.visualId,
                  }),
                ),
                "Failed to load visual",
              ).pipe(
                Effect.flatMap((html) =>
                  html === null
                    ? Effect.fail(
                        new WsRpcError({
                          message: "This visual is no longer available.",
                          code: "inline-visual-missing",
                          retryable: false,
                        }),
                      )
                    : Effect.succeed({ visualId: input.visualId, html }),
                ),
              )
            : Effect.fail(
                new WsRpcError({
                  message: "Inline visuals are unavailable on this server.",
                  code: "inline-visuals-unavailable",
                  retryable: false,
                }),
              ),
        [ORCHESTRATION_WS_METHODS.replayEvents]: (input) => {
          const fromSequenceExclusive = clamp(input.fromSequenceExclusive, {
            maximum: Number.MAX_SAFE_INTEGER,
            minimum: 0,
          });
          const replay =
            input.threadId === undefined
              ? orchestrationEngine.readEvents(fromSequenceExclusive)
              : orchestrationEngine.readThreadEvents(
                  input.threadId,
                  fromSequenceExclusive,
                  THREAD_DETAIL_EVENT_TYPES,
                );
          return rpcEffect(
            Stream.runCollect(
              replay.pipe(Stream.map(sanitizeOrchestrationEventProviderOptions)),
            ).pipe(Effect.map((events) => Array.from(events))),
            "Failed to replay orchestration events",
          );
        },
        [ORCHESTRATION_WS_METHODS.listProviderDeliveryBlockers]: (input) =>
          rpcEffect(
            providerCommandReactor.listBlockingDeliveries({
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              limit: input.limit ?? 50,
            }),
            "Failed to load provider delivery blockers",
          ),
        [ORCHESTRATION_WS_METHODS.prepareQuitResume]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(() =>
              rpcEffect(
                // Gated as a whole, not just its dispatches, so the record is never written while startup still claims the previous quit's record.
                runtimeStartup.enqueueCommand(
                  prepareQuitResume({
                    request: input,
                    recordPath: config.quitResumeStatePath,
                    getReadModel: orchestrationEngine.getReadModel,
                    dispatch: dispatchOrchestrationCommand,
                  }),
                ),
                "Failed to prepare chats for resume after quit",
              ),
            ),
          ),
        [ORCHESTRATION_WS_METHODS.reconcileProviderDelivery]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const principal = yield* CurrentManagedAttachmentPrincipal;
              const result = yield* providerCommandReactor.reconcileDelivery({
                eventSequence: input.eventSequence,
                threadId: input.threadId,
                expectedState: input.expectedState,
                outcome: input.outcome,
                reconciledBy: `${principal.ownerKind}:${principal.ownerId}`,
                ...(input.note === undefined ? {} : { note: input.note }),
              });
              if (result === null) {
                return yield* new WsRpcError({
                  message:
                    "Provider delivery no longer matches the requested thread and blocking state.",
                  code: "PROVIDER_DELIVERY_RECONCILIATION_CONFLICT",
                  retryable: false,
                });
              }
              return result;
            }),
            "Failed to reconcile provider delivery",
          ),
        [ORCHESTRATION_WS_METHODS.subscribeShell]: (input, { clientId }) => {
          const projectShellItem = makeShellStreamProjector(
            projectionReadModelQuery,
            input.compact === true,
          );
          const replayShellEvents = (
            fromSequenceExclusive: number,
            throughSequenceInclusive: number,
          ) =>
            orchestrationEngine
              .readEventsThrough(
                fromSequenceExclusive,
                throughSequenceInclusive,
                undefined,
                SHELL_REPLAY_FILTER,
              )
              .pipe(
                Stream.filter(isShellRelevantEvent),
                Stream.mapError((cause) => toWsRpcError(cause, "Failed to replay shell events")),
              );
          return streamAdmission.guard(
            clientId,
            { key: "orchestration.shell" },
            makeCursorSafeSnapshotLiveStream({
              resnapshotEscalation: {
                streamKey: `${clientId}:orchestration.shell`,
                tracker: resnapshotEscalationTracker,
              },
              resumeFromSequence: input.afterSequence,
              batchReplay: input.batchReplay,
              emitEmptyBatchReplay: input.batchReplay === true,
              resumeReplayFits: (sequenceExclusive, throughSequenceInclusive) =>
                Effect.succeed(
                  input.batchReplay === true &&
                    throughSequenceInclusive - sequenceExclusive <= SHELL_RESUME_MAX_GAP,
                ),
              validateReplaySuffix: (cursor) =>
                eventStore
                  .hasCompleteShellReplaySuffix(cursor, SHELL_RESUME_MAX_GAP)
                  .pipe(
                    Effect.mapError((cause) =>
                      toWsRpcError(cause, "Failed to verify shell replay"),
                    ),
                  ),
              subscribeLive: orchestrationEngine.subscribeDomainEvents.pipe(
                Effect.map((stream) => stream.pipe(Stream.filter(isShellRelevantEvent))),
              ),
              liveBufferOptions: {
                label: "orchestration.shell",
                onDroppedEvents: () => Effect.void,
              },
              snapshot: projectionReadModelQuery
                .getShellSnapshot({ includeLatestReplyPreview: true })
                .pipe(
                  Effect.mapError((cause) => toWsRpcError(cause, "Failed to load shell snapshot")),
                ),
              snapshotSequence: (snapshot) => snapshot.snapshotSequence,
              getHighWaterSequence: getOrchestrationHighWaterSequence,
              replay: replayShellEvents,
              coalescedReplay: (fromSequenceExclusive, throughSequenceInclusive) =>
                replayShellEvents(fromSequenceExclusive, throughSequenceInclusive).pipe(
                  Stream.mapArray(
                    (page) =>
                      keepLatestShellEventPerThread(
                        page,
                      ) as unknown as Arr.NonEmptyReadonlyArray<OrchestrationEvent>,
                  ),
                ),
            }).pipe(
              // Preserve Effect chunk batching so bursts of shell events share one RPC Chunk + Ack.
              Stream.mapArrayEffect((items) =>
                Effect.forEach(items, projectShellItem).pipe(
                  Effect.map(
                    (resolved) =>
                      resolved as Arr.NonEmptyReadonlyArray<
                        Option.Option<OrchestrationShellWireStreamItem>
                      >,
                  ),
                ),
              ),
              Stream.filter(Option.isSome),
              Stream.map((entry) => entry.value),
            ),
          );
        },
        [ORCHESTRATION_WS_METHODS.unsubscribeShell]: () => Effect.void,
        [ORCHESTRATION_WS_METHODS.subscribeThread]: (input, { clientId }) => {
          const compactEncoder =
            input.compact === true ? createCompactThreadStreamEncoder(input.threadId) : null;
          return streamAdmission.guard(
            clientId,
            {
              key: `orchestration.thread:${input.threadId}`,
              threadId: input.threadId,
            },
            makeCursorSafeSnapshotLiveStream({
              resnapshotEscalation: {
                streamKey: `${clientId}:orchestration.thread:${input.threadId}`,
                tracker: resnapshotEscalationTracker,
              },
              resumeFromSequence: input.afterSequence,
              resumeReplayFits: (sequenceExclusive, throughSequenceInclusive, limit) =>
                eventStore
                  .canReplayThreadEventsInRange({
                    threadId: input.threadId,
                    sequenceExclusive,
                    throughSequenceInclusive,
                    limit,
                  })
                  .pipe(
                    Effect.mapError((cause) =>
                      toWsRpcError(cause, "Failed to verify thread replay range"),
                    ),
                  ),
              batchReplay: input.batchReplay,
              // A hard-purged thread leaves nothing to replay above the cursor, so verify it exists and else fall through to the snapshot path.
              resumeSubjectExists: projectionReadModelQuery.getThreadShellById(input.threadId).pipe(
                Effect.map(Option.isSome),
                Effect.mapError((cause) =>
                  toWsRpcError(cause, "Failed to verify thread before cursor resume"),
                ),
              ),
              onResnapshotRequired: (report) =>
                recordThreadResnapshotRequired(input.threadId, report),
              subscribeLive: orchestrationEngine.subscribeDomainEvents.pipe(
                Effect.map((stream) =>
                  stream.pipe(
                    Stream.filter((event) => isThreadDetailEventFor(event, input.threadId)),
                    Stream.map(sanitizeOrchestrationEventProviderOptions),
                  ),
                ),
              ),
              liveBufferOptions: {
                label: "orchestration.thread-detail",
                onDroppedEvents: (report) => recordThreadStreamOverflow(input.threadId, report),
              },
              ...(input.progressiveSnapshot === true &&
              input.afterSequence === undefined &&
              projectionReadModelQuery.getThreadDetailPreviewById
                ? {
                    preview: projectionReadModelQuery
                      .getThreadDetailPreviewById(input.threadId)
                      .pipe(
                        Effect.map(
                          Option.map((detail) => ({
                            detail: Option.some(detail),
                            snapshotSequence: detail.snapshotSequence,
                          })),
                        ),
                        Effect.mapError((cause) =>
                          toWsRpcError(cause, "Failed to load thread preview snapshot"),
                        ),
                      ),
                  }
                : {}),
              snapshot: loadThreadDetailSnapshotWithBootstrapWait(input.threadId).pipe(
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      projectionReadModelQuery.getSnapshotSequence().pipe(
                        Effect.map(({ snapshotSequence }) => ({
                          detail: Option.none<OrchestrationThreadDetailSnapshot>(),
                          snapshotSequence,
                        })),
                      ),
                    onSome: (detail) =>
                      Effect.succeed({
                        detail: Option.some(detail),
                        snapshotSequence: detail.snapshotSequence,
                      }),
                  }),
                ),
                Effect.mapError((cause) => toWsRpcError(cause, "Failed to load thread snapshot")),
              ),
              snapshotSequence: (snapshot) => snapshot.snapshotSequence,
              getHighWaterSequence: getOrchestrationHighWaterSequence,
              replay: (fromSequenceExclusive, throughSequenceInclusive) =>
                orchestrationEngine
                  .readThreadEventsThrough(
                    input.threadId,
                    fromSequenceExclusive,
                    throughSequenceInclusive,
                    THREAD_DETAIL_EVENT_TYPES,
                  )
                  .pipe(
                    Stream.filter((event) => isThreadDetailEventFor(event, input.threadId)),
                    Stream.map(sanitizeOrchestrationEventProviderOptions),
                    Stream.mapError((cause) =>
                      toWsRpcError(cause, "Failed to replay thread events"),
                    ),
                  ),
            }).pipe(
              // Map whole batches: each RPC chunk waits for a client ACK, so one-event chunks capped streamed replies at one event per round trip.
              Stream.mapArrayEffect((items) =>
                items.some(
                  (item) => item.kind === "snapshot" && Option.isNone(item.snapshot.detail),
                )
                  ? Effect.fail(
                      new WsRpcError({
                        message: `Thread detail snapshot not found for thread ${input.threadId}.`,
                        code: "THREAD_SNAPSHOT_NOT_FOUND",
                        retryable: false,
                      }),
                    )
                  : Effect.succeed(
                      Arr.map(items, (item): OrchestrationThreadWireStreamItem => {
                        let decoded: OrchestrationThreadStreamItem;
                        switch (item.kind) {
                          case "event":
                            decoded = { kind: "event", event: item.event };
                            break;
                          case "replay":
                            decoded = { kind: "replay", events: item.events };
                            break;
                          case "preview":
                            decoded = {
                              kind: "preview",
                              snapshot: Option.getOrThrow(item.snapshot.detail),
                            };
                            break;
                          case "snapshot":
                            decoded = {
                              kind: "snapshot",
                              snapshot: Option.getOrThrow(item.snapshot.detail),
                            };
                            break;
                        }
                        return compactEncoder ? compactEncoder.encode(decoded) : decoded;
                      }),
                    ),
              ),
              trackSidechatVisibility(input.threadId),
            ),
          );
        },
        [ORCHESTRATION_WS_METHODS.unsubscribeThread]: () => Effect.void,
        [WS_METHODS.subscribeOrchestrationDomainEvents]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "orchestration.domain-events" },
            bufferLiveUiStream(
              orchestrationEngine.streamDomainEvents.pipe(
                Stream.map(sanitizeOrchestrationEventProviderOptions),
              ),
              {
                label: "orchestration.domain-events",
              },
            ),
          ),

        [WS_METHODS.projectsListDirectories]: (input) =>
          rpcEffect(
            workspaceEntries.listDirectories(input),
            "Failed to list workspace directories",
          ),
        [WS_METHODS.projectsSearchEntries]: (input) =>
          rpcEffect(workspaceEntries.search(input), "Failed to search workspace entries"),
        [WS_METHODS.projectsSearchContent]: (input) =>
          rpcEffect(workspaceEntries.searchContent(input), "Failed to search workspace content"),
        [WS_METHODS.projectsPrewarmSearchIndex]: (input) =>
          rpcEffect(
            workspaceEntries.prewarmSearchIndex(input),
            "Failed to prewarm workspace search index",
          ),
        [WS_METHODS.projectsDiscoverScripts]: (input) =>
          rpcEffect(workspaceEntries.discoverScripts(input), "Failed to discover project scripts"),
        [WS_METHODS.projectsSearchLocalEntries]: (input) =>
          rpcEffect(workspaceEntries.searchLocal(input), "Failed to search local entries"),
        [WS_METHODS.projectsReadFile]: (input) =>
          workspaceFileSystem.readFile(input).pipe(
            Effect.mapError((cause) =>
              cause instanceof WorkspacePathIsDirectoryError
                ? new WsRpcError({
                    message: cause.message,
                    code: WORKSPACE_PATH_IS_DIRECTORY_CODE,
                    retryable: false,
                  })
                : toWsRpcError(cause, "Failed to read workspace file"),
            ),
          ),
        [WS_METHODS.projectsSubscribeFileChange]: (input, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: `projects.file-change:${input.cwd}\0${input.relativePath}` },
            watchWorkspaceFile(input).pipe(
              Stream.mapError(
                (cause) =>
                  new WsRpcError({
                    message:
                      cause instanceof Error && cause.message.length > 0
                        ? cause.message
                        : "Failed to watch workspace file",
                    code: "PROJECT_FILE_WATCH_FAILED",
                    retryable: false,
                    cause,
                  }),
              ),
            ),
          ),
        [WS_METHODS.projectsResolveWorkspaceFileReferences]: (input) =>
          rpcEffect(
            workspaceEntries.resolveFileReferences(input),
            "Failed to resolve workspace file references",
          ),
        [WS_METHODS.projectsResolveOutOfRootFileReference]: (input) =>
          rpcEffect(
            Effect.promise(async () => ({
              fullPath: await resolveOutOfRootFileReference({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                homeDir: config.homeDir,
              }),
            })),
            "Failed to resolve file reference outside the workspace",
          ),
        [WS_METHODS.projectsResolveEntry]: (input) =>
          rpcEffect(workspaceEntries.resolveEntry(input), "Failed to resolve workspace entry"),
        [WS_METHODS.projectsCreateLocalFilePreviewGrant]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              if (path.isAbsolute(input.path)) {
                return yield* Effect.tryPromise({
                  try: () => createLocalPreviewGrant({ requestedPath: input.path }),
                  catch: toLocalPreviewGrantError,
                });
              }
              let workspaceCwd = input.cwd;
              if (input.threadId !== undefined) {
                workspaceCwd = yield* previewThreadWorkspace(input.threadId);
              }
              if (!workspaceCwd) {
                return yield* new WsRpcError({
                  message: "Relative local files need a workspace or thread.",
                });
              }
              const cwd = yield* canonicalizeProjectWorkspaceRoot(workspaceCwd);
              const worktreeRoots = yield* listLocalPreviewWorktreeRoots({
                cwd,
                requestedPaths: [input.path],
              }).pipe(Effect.provideService(GitCore, git));
              return yield* Effect.tryPromise({
                try: () =>
                  createLocalPreviewGrant({
                    requestedPath: input.path,
                    cwd,
                    homeDir: config.homeDir,
                    worktreeRoots,
                  }),
                catch: toLocalPreviewGrantError,
              });
            }),
            "Failed to create local file preview grant",
          ),
        [WS_METHODS.editorDebugStart]: (input, { clientId }) =>
          requireNativeEditor.pipe(
            Effect.andThen(() => requireWsOwnerSession),
            Effect.andThen(() => canonicalizeProjectWorkspaceRoot(input.cwd)),
            Effect.andThen((cwd) =>
              rpcEffect(
                Effect.tryPromise({
                  try: (signal) =>
                    getEditorDebug().start(String(clientId), { ...input, cwd }, signal),
                  catch: (cause) =>
                    cause instanceof Error ? cause : new Error("Debug launch failed."),
                }),
                "Debug launch failed",
              ),
            ),
          ),
        [WS_METHODS.editorDebugAction]: (input, { clientId }) =>
          requireNativeEditor.pipe(
            Effect.andThen(() => requireWsOwnerSession),
            Effect.andThen(() =>
              rpcEffect(
                Effect.tryPromise({
                  try: () => getEditorDebug().action(String(clientId), input),
                  catch: (cause) =>
                    cause instanceof Error ? cause : new Error("Debug command failed."),
                }),
                "Debug command failed",
              ),
            ),
          ),
        [WS_METHODS.editorDebugPoll]: (input, { clientId }) =>
          requireNativeEditor.pipe(
            Effect.andThen(() => requireWsOwnerSession),
            Effect.andThen(() =>
              rpcEffect(
                Effect.try({
                  try: () => getEditorDebug().poll(String(clientId), input.sessionId, input.after),
                  catch: (cause) =>
                    cause instanceof Error ? cause : new Error("Debug session is unavailable."),
                }),
                "Debug session is unavailable",
              ),
            ),
          ),
        [WS_METHODS.editorIntelligence]: (input, { clientId }) =>
          requireNativeEditor.pipe(
            Effect.andThen(() => requireWsOwnerSession),
            Effect.andThen(() => canonicalizeProjectWorkspaceRoot(input.cwd)),
            Effect.andThen((cwd) =>
              rpcEffect(
                Effect.tryPromise({
                  try: async (signal) =>
                    (await getEditorLanguages()).request(
                      String(clientId),
                      { ...input, cwd },
                      signal,
                    ),
                  catch: (cause) =>
                    cause instanceof Error ? cause : new Error("Language service failed."),
                }),
                "Language service failed",
              ),
            ),
          ),
        [WS_METHODS.projectsWriteFile]: (input) =>
          workspaceFileSystem.writeFile(input).pipe(
            Effect.mapError((cause) =>
              cause instanceof WorkspaceFileConflictError
                ? new WsRpcError({
                    message: cause.message,
                    code: WORKSPACE_FILE_WRITE_CONFLICT_CODE,
                    retryable: false,
                  })
                : cause instanceof WorkspaceFileDeletedError
                  ? new WsRpcError({
                      message: cause.message,
                      code: "WORKSPACE_FILE_DELETED",
                      retryable: false,
                    })
                  : toWsRpcError(cause, "Failed to write workspace file"),
            ),
          ),
        [WS_METHODS.projectsRunDevServer]: (input) =>
          rpcEffect(devServerManager.run(input), "Failed to start dev server"),
        [WS_METHODS.projectsStopDevServer]: (input) =>
          rpcEffect(devServerManager.stop(input), "Failed to stop dev server"),
        [WS_METHODS.projectsListDevServers]: () =>
          rpcEffect(devServerManager.list, "Failed to list dev servers"),
        [WS_METHODS.subscribeProjectDevServerEvents]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "projects.dev-servers" },
            Stream.concat(
              Stream.fromEffect(
                devServerManager.list.pipe(
                  Effect.map(
                    (result): ProjectDevServerEvent => ({
                      type: "snapshot",
                      servers: result.servers,
                    }),
                  ),
                ),
              ),
              bufferLiveUiStream(devServerManager.stream, {
                label: "projects.dev-servers",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }),
            ),
          ),
        [WS_METHODS.projectsProvisionFromGitHub]: (input) =>
          bufferLiveUiStream(
            Stream.callback<GitHubProjectProvisionProgressEvent, WsRpcError>((queue) =>
              Effect.gen(function* () {
                const checkout = yield* githubProjectProvisioner.provisionCheckout(input, {
                  publish: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
                });
                let registrationCommitted = false;
                const registerCheckout = Effect.gen(function* () {
                  yield* Queue.offer(queue, {
                    operationId: input.operationId,
                    kind: "phase",
                    phase: "registering",
                    message: "Adding project to Qooqi",
                  });

                  const { command: normalizedCommand, prepareWorkspaceRoot } =
                    yield* normalizeDispatchCommand({
                      command: {
                        type: "project.create",
                        commandId: input.commandId,
                        projectId: input.projectId,
                        kind: "project",
                        title: path.basename(checkout.workspaceRoot),
                        workspaceRoot: checkout.workspaceRoot,
                        createWorkspaceRootIfMissing: false,
                        defaultModelSelection: input.defaultModelSelection,
                        spaceId: input.newProjectSpaceId,
                        createdAt: input.createdAt,
                      },
                    });
                  if (normalizedCommand.type !== "project.create") {
                    return yield* Effect.die(
                      new Error("GitHub project provisioning normalized an unexpected command"),
                    );
                  }

                  const existingProjectId = yield* findRegisteredProjectId(
                    normalizedCommand.workspaceRoot,
                  );
                  const registration = existingProjectId
                    ? { projectId: existingProjectId, created: false }
                    : yield* dispatchOrchestrationCommand(normalizedCommand).pipe(
                        Effect.map(() => ({ projectId: input.projectId, created: true })),
                        Effect.catch((cause) =>
                          findRegisteredProjectId(normalizedCommand.workspaceRoot).pipe(
                            Effect.flatMap((racedProjectId) =>
                              racedProjectId
                                ? Effect.succeed({ projectId: racedProjectId, created: false })
                                : Effect.fail(cause),
                            ),
                          ),
                        ),
                      );
                  // This assignment is synchronous, so a pending interruption cannot run recovery between a successful dispatch and recording it.
                  registrationCommitted = true;
                  if (registration.created && prepareWorkspaceRoot) {
                    yield* prepareWorkspaceRoot;
                  }

                  return {
                    operationId: input.operationId,
                    repository: checkout.repository,
                    workspaceRoot: normalizedCommand.workspaceRoot,
                    projectId: registration.projectId,
                    checkout: checkout.checkout,
                  } as const;
                }).pipe(
                  Effect.onError(() =>
                    recoverUnregisteredGitHubCheckout({
                      checkout,
                      registrationCommitted,
                      moveWorkspaceRoot: (workspaceRoot, recoveryPath) =>
                        fileSystem.rename(workspaceRoot, recoveryPath),
                    }),
                  ),
                  // Promotion and registration are one critical section: cancelling after clone must not move a workspace from under a committed project.
                  Effect.uninterruptible,
                );

                const result = yield* registerCheckout;
                yield* Queue.offer(queue, {
                  operationId: input.operationId,
                  kind: "completed",
                  result,
                });
                yield* Queue.end(queue);
              }).pipe(
                Effect.catch((cause) =>
                  Queue.fail(queue, toProjectProvisionRpcError(cause)).pipe(Effect.asVoid),
                ),
              ),
            ),
            { label: "projects.github-provision" },
          ),
        [WS_METHODS.studioListThreadOutputs]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              yield* prepareStudioWorkspaceRoot(config.studioWorkspaceRoot).pipe(
                Effect.catch(() => Effect.void),
              );
              const context = yield* projectionReadModelQuery.getThreadCheckpointContext(
                input.threadId,
                { includeFileChangeActivityPayloads: true },
              );
              if (Option.isNone(context) || !isGroupContainerKind(context.value.projectKind)) {
                return { entries: [] };
              }
              const workspaceCwd = resolveThreadWorkspaceCwd({
                thread: {
                  projectId: context.value.projectId,
                  envMode: context.value.envMode,
                  worktreePath: context.value.worktreePath,
                  workingDirectory: context.value.workingDirectory,
                },
                projects: [
                  {
                    id: context.value.projectId,
                    kind: context.value.projectKind,
                    workspaceRoot: context.value.workspaceRoot,
                  },
                ],
              });
              if (!workspaceCwd) {
                return { entries: [] };
              }
              return yield* listStudioThreadOutputs({
                workspaceRoot: workspaceCwd,
                checkpoints: context.value.checkpoints,
                ...(context.value.fileChangeActivityPayloads
                  ? { fileChangeActivityPayloads: context.value.fileChangeActivityPayloads }
                  : {}),
              });
            }),
            "Failed to list studio thread outputs",
          ),
        [WS_METHODS.filesystemCreateFolder]: (input) =>
          rpcEffect(workspaceEntries.createFolder(input), "Failed to create folder"),
        [WS_METHODS.filesystemBrowse]: (input) =>
          rpcEffect(workspaceEntries.browse(input), "Failed to browse filesystem"),
        [WS_METHODS.shellOpenInEditor]: (input) =>
          rpcEffect(open.openInEditor(input), "Failed to open editor"),

        ...wsGitRpcHandlers,
        [WS_METHODS.terminalOpen]: (input) =>
          rpcEffect(
            resetTerminalTitleBuffer(input.threadId, input.terminalId ?? DEFAULT_TERMINAL_ID).pipe(
              Effect.andThen(terminalManager.open(input)),
            ),
            "Failed to open terminal",
          ),
        [WS_METHODS.terminalWrite]: (input) =>
          rpcEffect(
            terminalManager.write(input).pipe(
              Effect.tap(() =>
                maybeAutoRenameTerminalThread({
                  threadId: input.threadId,
                  terminalId: input.terminalId ?? DEFAULT_TERMINAL_ID,
                  data: input.data,
                }).pipe(Effect.catch(() => Effect.void)),
              ),
            ),
            "Failed to write terminal",
          ),
        [WS_METHODS.terminalAckOutput]: (input) =>
          rpcEffect(terminalManager.ackOutput(input), "Failed to acknowledge terminal output"),
        [WS_METHODS.terminalResize]: (input) =>
          rpcEffect(terminalManager.resize(input), "Failed to resize terminal"),
        [WS_METHODS.terminalClear]: (input) =>
          rpcEffect(terminalManager.clear(input), "Failed to clear terminal"),
        [WS_METHODS.terminalRestart]: (input) =>
          rpcEffect(
            resetTerminalTitleBuffer(input.threadId, input.terminalId ?? DEFAULT_TERMINAL_ID).pipe(
              Effect.andThen(terminalManager.restart(input)),
            ),
            "Failed to restart terminal",
          ),
        [WS_METHODS.terminalClose]: (input) =>
          rpcEffect(
            resetTerminalTitleBuffer(input.threadId, input.terminalId ?? null).pipe(
              Effect.andThen(terminalManager.close(input)),
            ),
            "Failed to close terminal",
          ),
        [WS_METHODS.subscribeTerminalEvents]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "terminal.events" },
            terminalEventStream(terminalManager.subscribe),
          ),

        [WS_METHODS.serverGetRuntimeStatus]: () =>
          rpcEffect(readEventLoopStatus, "Failed to read runtime status"),
        [WS_METHODS.serverGetConfig]: () =>
          rpcEffect(loadServerConfig, "Failed to load server config"),
        [WS_METHODS.serverGetEnvironment]: () =>
          rpcEffect(serverEnvironment.getDescriptor, "Failed to load server environment"),
        [WS_METHODS.serverDesktopUpdateStatus]: () => desktopUpdates.status,
        [WS_METHODS.serverDesktopUpdate]: (input) => desktopUpdates.action(input),
        [WS_METHODS.serverGetSettings]: () =>
          rpcEffect(serverSettings.getSettingsView, "Failed to load server settings"),
        [WS_METHODS.serverUpdateSettings]: (input) =>
          rpcEffect(
            (input.legacyProviders === undefined && input.legacyProviderInstances === undefined
              ? Effect.void
              : requireWsOwnerSession
            ).pipe(Effect.andThen(serverSettings.updateSettingsView(input))),
            "Failed to update server settings",
          ),
        [WS_METHODS.serverRefreshProviders]: () =>
          rpcEffect(
            providerHealth.refresh.pipe(
              Effect.flatMap(projectProviderStatusesForWsSession),
              Effect.map((providers) => ({ providers })),
            ),
            "Failed to refresh providers",
          ),
        [WS_METHODS.serverUpdateProvider]: (input) =>
          providerHealth.updateProvider(input).pipe(
            Effect.flatMap(({ providers }) => projectProviderStatusesForWsSession(providers)),
            Effect.map((providers) => ({ providers })),
          ),
        [WS_METHODS.serverListExternalMcpIntegrations]: () =>
          rpcEffect(
            requireOwner.pipe(Effect.andThen(externalMcp.listIntegrations())),
            "Failed to list external MCP integrations",
          ),
        [WS_METHODS.serverCreateExternalMcpIntegration]: (input) =>
          rpcEffect(
            requireOwner.pipe(Effect.andThen(externalMcp.createIntegration(input))),
            "Failed to create external MCP integration",
          ),
        [WS_METHODS.serverRevokeExternalMcpIntegration]: (input) =>
          rpcEffect(
            requireOwner.pipe(
              Effect.andThen(externalMcp.revokeIntegration(input.integrationId)),
              Effect.map((revoked) => ({ revoked })),
            ),
            "Failed to revoke external MCP integration",
          ),
        [WS_METHODS.serverRefreshExternalMcpPairing]: (input) =>
          rpcEffect(
            requireOwner.pipe(Effect.andThen(externalMcp.refreshPairing(input))),
            "Failed to refresh external MCP pairing",
          ),
        ...mcpConnectorRpcHandlers,
        [WS_METHODS.serverListWorktrees]: () =>
          rpcEffect(
            pruneManagedWorktrees.pipe(Effect.map((worktrees) => ({ worktrees }))),
            "Failed to list managed worktrees",
          ),
        [WS_METHODS.serverGetStorageUsage]: (input) =>
          rpcEffect(storageUsage.read(input), "Failed to read storage usage"),
        [WS_METHODS.serverGetWorktreeFolders]: (input) =>
          rpcEffect(storageUsage.readFolders(input.path), "Failed to read the worktree's folders"),
        [WS_METHODS.serverCleanStorage]: (input) =>
          rpcEffect(
            (input.target === "logs" ? requireWsOwnerSession : Effect.void).pipe(
              Effect.andThen(storageUsage.clean(input)),
            ),
            "Failed to clean up storage",
          ),
        [WS_METHODS.serverPreviewWebsite]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const cwd = yield* previewThreadWorkspace(input.threadId);
              if (!cwd)
                return yield* new WsRpcError({ message: "This chat has no preview workspace." });
              return yield* Effect.tryPromise({
                try: (signal) => previewWebsite(cwd, input.resource, signal),
                catch: () =>
                  new WsRpcError({
                    message: "This development server is unavailable for this chat.",
                    retryable: false,
                  }),
              });
            }),
            "Unable to preview website",
          ),
        [WS_METHODS.serverListLocalServers]: () =>
          rpcEffect(
            Effect.promise(() => listLocalServers()),
            "Failed to list local servers",
          ),
        [WS_METHODS.serverStopLocalServer]: (input) =>
          rpcEffect(stopLocalServerAndTrackedProjectRun(input), "Failed to stop local server"),
        [WS_METHODS.statsGetProfileStats]: (input) =>
          rpcEffect(profileStatsQuery.getProfileStats(input), "Failed to load profile stats"),
        [WS_METHODS.statsGetProfileTokenStats]: (input) =>
          rpcEffect(
            profileStatsQuery.getProfileTokenStats(input),
            "Failed to load profile token stats",
          ),
        [WS_METHODS.statsGetRecap]: (input) =>
          rpcEffect(recapStatsQuery.getRecap(input), "Failed to load the recap"),
        [WS_METHODS.statsGetUsageAnalytics]: (input) =>
          requireUsageAnalyticsAccess(input.scope).pipe(
            Effect.andThen(() =>
              rpcEffect(
                usageAnalyticsQuery.getUsageAnalytics(input),
                "Failed to load usage analytics",
              ),
            ),
          ),
        [WS_METHODS.serverGetProviderUsageSnapshot]: (input) =>
          rpcEffect(getProviderUsageSnapshot(input), "Failed to load provider usage"),
        [WS_METHODS.serverListProviderUsage]: (input) =>
          rpcEffect(listProviderUsage(input), "Failed to load provider usage"),
        [WS_METHODS.serverConsumeCodexResetCredit]: (input) =>
          rpcEffect(consumeCodexResetCreditEffect(input), "Failed to use Codex reset"),
        [WS_METHODS.serverGetDiagnostics]: () =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                Effect.gen(function* () {
                  const [projection, fullChildProcesses] = yield* Effect.all([
                    projectionReadModelQuery.getCounts(),
                    Effect.promise(() => readDescendantProcesses(process.pid)),
                  ]);
                  const memory = process.memoryUsage();
                  const diagnostics: ServerDiagnosticsResult = {
                    generatedAt: new Date().toISOString(),
                    process: {
                      pid: process.pid,
                      uptimeSeconds: Math.max(0, Math.round(process.uptime())),
                      memory: {
                        rssBytes: Math.max(0, Math.round(memory.rss)),
                        heapTotalBytes: Math.max(0, Math.round(memory.heapTotal)),
                        heapUsedBytes: Math.max(0, Math.round(memory.heapUsed)),
                        externalBytes: Math.max(0, Math.round(memory.external)),
                        arrayBuffersBytes: Math.max(0, Math.round(memory.arrayBuffers)),
                      },
                    },
                    childProcesses: fullChildProcesses.slice(0, MAX_DIAGNOSTIC_CHILD_PROCESSES),
                    childProcessTotalCount: fullChildProcesses.length,
                    childProcessTotalRssBytes: fullChildProcesses.reduce(
                      (total, processRow) => total + processRow.rssBytes,
                      0,
                    ),
                    projection,
                  };
                  return diagnostics;
                }),
                "Failed to load server diagnostics",
              ),
            ),
          ),
        [WS_METHODS.serverReadThreadDiagnostics]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(readOwnerThreadDiagnostics(input), "Failed to read thread diagnostics"),
            ),
          ),
        [WS_METHODS.serverPrewarmVoice]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const settings = yield* serverSettings.getSettings;
              const instance = resolveProviderInstance(settings, {
                provider: input.provider,
                ...(input.providerInstanceId ? { instanceId: input.providerInstanceId } : {}),
              });
              if (!instance || instance.driver !== input.provider || !instance.enabled) {
                return yield* Effect.fail(
                  new Error(
                    `Voice transcription provider instance '${input.providerInstanceId ?? input.provider}' is unavailable.`,
                  ),
                );
              }
              const adapter = yield* providerAdapterRegistry.getByProvider(instance.driver);
              if (!adapter.prewarmVoice) {
                return yield* Effect.fail(
                  new Error(`Voice transcription is unavailable for provider '${input.provider}'.`),
                );
              }
              const { providerOptions: _ignoredProviderOptions, ...prewarmInput } = input;
              void _ignoredProviderOptions;
              const providerOptions = providerStartOptionsFromInstance(instance);
              return yield* adapter.prewarmVoice({
                ...prewarmInput,
                providerInstanceId: instance.instanceId,
                ...(providerOptions ? { providerOptions } : {}),
              });
            }),
            "Voice transcription prewarm failed",
          ),
        [WS_METHODS.serverTranscribeVoice]: (input) =>
          rpcEffect(
            voiceUploadAdmissionGate.run(
              Effect.gen(function* () {
                const settings = yield* serverSettings.getSettings;
                const instance = resolveProviderInstance(settings, {
                  provider: input.provider,
                  ...(input.providerInstanceId ? { instanceId: input.providerInstanceId } : {}),
                });
                if (!instance || instance.driver !== input.provider || !instance.enabled) {
                  return yield* Effect.fail(
                    new Error(
                      `Voice transcription provider instance '${input.providerInstanceId ?? input.provider}' is unavailable.`,
                    ),
                  );
                }
                const adapter = yield* providerAdapterRegistry.getByProvider(instance.driver);
                if (!adapter.transcribeVoice) {
                  return yield* Effect.fail(
                    new Error(
                      `Voice transcription is unavailable for provider '${input.provider}'.`,
                    ),
                  );
                }
                const { providerOptions: _ignoredProviderOptions, ...transcriptionInput } = input;
                void _ignoredProviderOptions;
                const providerOptions = providerStartOptionsFromInstance(instance);
                return yield* adapter.transcribeVoice({
                  ...transcriptionInput,
                  providerInstanceId: instance.instanceId,
                  ...(providerOptions ? { providerOptions } : {}),
                });
              }),
            ),
            "Voice transcription failed",
          ),
        [WS_METHODS.serverGenerateThreadRecap]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const settings = yield* serverSettings.getSettings;
              const routing = resolveTextGenerationRouting(settings, input);
              return yield* textGeneration.generateThreadRecap({
                cwd: input.cwd,
                newMaterial: input.newMaterial,
                ...(input.previousRecap ? { previousRecap: input.previousRecap } : {}),
                ...(input.currentState ? { currentState: input.currentState } : {}),
                ...(input.codexHomePath ? { codexHomePath: input.codexHomePath } : {}),
                model: routing.model,
                ...(routing.modelSelection ? { modelSelection: routing.modelSelection } : {}),
                ...(routing.providerOptions ? { providerOptions: routing.providerOptions } : {}),
              });
            }),
            "Failed to generate thread recap",
          ),
        [WS_METHODS.serverGenerateComposerPrediction]: (input) =>
          rpcEffect(composerPrediction.generate(input), "Failed to generate a composer suggestion"),
        [WS_METHODS.serverGenerateAutomationIntent]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const settings = yield* serverSettings.getSettings;
              const routing = resolveTextGenerationRouting(settings, input);
              return yield* textGeneration.generateAutomationIntent({
                cwd: input.cwd,
                message: input.message,
                ...(input.defaultMode ? { defaultMode: input.defaultMode } : {}),
                nowIso: input.nowIso,
                ...(input.codexHomePath ? { codexHomePath: input.codexHomePath } : {}),
                model: routing.model,
                ...(routing.modelSelection ? { modelSelection: routing.modelSelection } : {}),
                ...(routing.providerOptions ? { providerOptions: routing.providerOptions } : {}),
              });
            }),
            "Failed to generate automation intent",
          ),
        [WS_METHODS.serverUpsertKeybinding]: (input) =>
          rpcEffect(
            keybindings
              .upsertKeybindingRule(input.rule, input.replacing)
              .pipe(
                Effect.map((keybindingsConfig) => ({ keybindings: keybindingsConfig, issues: [] })),
              ),
            "Failed to update keybinding",
          ),
        [WS_METHODS.serverEditKeybindings]: (input) =>
          rpcEffect(
            keybindings
              .editKeybindings(input.edits)
              .pipe(
                Effect.map((keybindingsConfig) => ({ keybindings: keybindingsConfig, issues: [] })),
              ),
            "Failed to update keybindings",
          ),
        [WS_METHODS.subscribeServerLifecycle]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.lifecycle" },
            Stream.concat(
              Stream.fromEffect(
                lifecycleEvents.snapshot.pipe(
                  Effect.map((snapshot) =>
                    Array.from(snapshot.events).toSorted(
                      (left, right) => left.sequence - right.sequence,
                    ),
                  ),
                ),
              ).pipe(Stream.flatMap(Stream.fromIterable)),
              bufferLiveUiStream(lifecycleEvents.stream, {
                label: "server.lifecycle",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }),
            ).pipe(
              Stream.map(
                (event): ServerLifecycleStreamEvent =>
                  event.type === "welcome"
                    ? { type: "welcome", payload: event.payload }
                    : event.type === "ready"
                      ? { type: "ready", payload: event.payload }
                      : { type: "maintenance", payload: event.payload },
              ),
            ),
          ),
        [WS_METHODS.subscribeServerConfig]: (input, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.config" },
            Stream.concat(
              Stream.concat(
                Stream.fromEffect(
                  loadServerConfig.pipe(
                    Effect.map(
                      (config): ServerConfigStreamEvent => ({
                        type: "snapshot" as const,
                        config,
                      }),
                    ),
                  ),
                ),
                input.includeInitialSettings === true
                  ? Stream.fromEffect(
                      serverSettings.getSettingsView.pipe(
                        Effect.map(
                          (settings): ServerConfigStreamEvent => ({
                            type: "settingsUpdated" as const,
                            payload: { settings },
                          }),
                        ),
                      ),
                    )
                  : Stream.empty,
              ),
              Stream.merge(
                bufferLiveUiStream(keybindings.streamChanges, {
                  label: "server.keybindings",
                  onDroppedEvents: failLiveUiStreamForSnapshotResync,
                }).pipe(
                  Stream.map((event) => ({
                    type: "configUpdated" as const,
                    payload: { issues: event.issues, providers: [] },
                  })),
                ),
                Stream.merge(
                  bufferLiveUiStream(streamProviderStatuses, {
                    label: "server.provider-statuses",
                    onDroppedEvents: failLiveUiStreamForSnapshotResync,
                  }).pipe(
                    Stream.map((providers) => ({
                      type: "providerStatuses" as const,
                      payload: { providers },
                    })),
                  ),
                  Stream.merge(
                    bufferLiveUiStream(serverSettings.streamViews, {
                      label: "server.settings",
                      onDroppedEvents: failLiveUiStreamForSnapshotResync,
                    }).pipe(
                      Stream.map((settings) => ({
                        type: "settingsUpdated" as const,
                        payload: { settings },
                      })),
                    ),
                    Stream.callback<ServerConfigStreamEvent>((queue) =>
                      Effect.gen(function* () {
                        const unwatch = onProEntitlementChange(() => {
                          Effect.runFork(
                            Queue.offer(queue, {
                              type: "configUpdated",
                              payload: {
                                issues: [],
                                providers: [],
                                designCanvas: designCanvasAccess(),
                                artifacts: artifactAccess(),
                              },
                            }).pipe(Effect.asVoid),
                          );
                        });
                        yield* Effect.addFinalizer(() => Effect.sync(unwatch));
                      }),
                    ),
                  ),
                ),
              ),
            ).pipe(Stream.mapError((cause) => toWsRpcError(cause, "Server config stream failed"))),
          ),
        [WS_METHODS.subscribeServerProviderStatuses]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.provider-statuses" },
            Stream.concat(
              Stream.fromEffect(
                readProviderStatuses.pipe(Effect.map((providers) => ({ providers }))),
              ),
              bufferLiveUiStream(streamProviderStatuses, {
                label: "server.provider-statuses",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }).pipe(Stream.map((providers) => ({ providers }))),
            ),
          ),
        [WS_METHODS.subscribeServerSettings]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.settings" },
            Stream.concat(
              Stream.fromEffect(
                serverSettings.getSettingsView.pipe(Effect.map((settings) => ({ settings }))),
              ),
              bufferLiveUiStream(serverSettings.streamViews, {
                label: "server.settings",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }).pipe(Stream.map((settings) => ({ settings }))),
            ).pipe(
              Stream.mapError((cause) => toWsRpcError(cause, "Server settings stream failed")),
            ),
          ),
        [WS_METHODS.subscribeServerKeepAwake]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.keep-awake" },
            Stream.concat(
              Stream.fromEffect(
                keepAwake.getState.pipe(Effect.map((state) => ({ keepAwake: state }))),
              ),
              bufferLiveUiStream(keepAwake.streamChanges, {
                label: "server.keep-awake",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }).pipe(Stream.map((state) => ({ keepAwake: state }))),
            ).pipe(
              Stream.mapError((cause) => toWsRpcError(cause, "Server keep-awake stream failed")),
            ),
          ),

        [WS_METHODS.providerGetComposerCapabilities]: (input) =>
          rpcEffect(
            providerDiscoveryService.getComposerCapabilities(input),
            "Failed to get composer capabilities",
          ),
        [WS_METHODS.providerCompactThread]: (input) =>
          rpcEffect(providerService.compactThread(input), "Failed to compact thread"),
        [WS_METHODS.providerPrewarmThread]: (input) =>
          rpcEffect(
            (input.draft === undefined
              ? prewarmExistingThread(input.threadId)
              : prewarmDraftThread(input.threadId, input.draft)
            ).pipe(Effect.map((started) => ({ started }))),
            "Failed to prewarm the thread's provider",
          ),
        [WS_METHODS.providerListCommands]: (input) =>
          rpcEffect(providerDiscoveryService.listCommands(input), "Failed to list commands"),
        [WS_METHODS.providerListSkills]: (input) =>
          rpcEffect(providerDiscoveryService.listSkills(input), "Failed to list skills"),
        [WS_METHODS.providerListSkillsCatalog]: (input) =>
          rpcEffect(
            Effect.tryPromise(() =>
              discoverSkillsCatalog({
                cwd: input.cwd ?? null,
                homeDir: config.homeDir,
                qooqiBaseDir: config.baseDir,
                includeDuplicateOrigins: true,
              }),
            ).pipe(
              Effect.map((skills) => ({
                skills,
                qooqiSkillsDir: qooqiSkillsDir(config.baseDir),
              })),
            ),
            "Failed to list the skills catalog",
          ),
        [WS_METHODS.providerListPlugins]: (input) =>
          rpcEffect(providerDiscoveryService.listPlugins(input), "Failed to list plugins"),
        [WS_METHODS.providerReadPlugin]: (input) =>
          rpcEffect(providerDiscoveryService.readPlugin(input), "Failed to read plugin"),
        [WS_METHODS.providerListModels]: (input) =>
          rpcEffect(providerDiscoveryService.listModels(input), "Failed to list models"),
        [WS_METHODS.providerListAgents]: (input) =>
          rpcEffect(providerDiscoveryService.listAgents(input), "Failed to list agents"),
        ...accountRpcHandlers,
        ...hostsRpcHandlers,
        [WS_METHODS.automationList]: (input) =>
          rpcEffect(automationService.list(input), "Failed to list automations"),
        [WS_METHODS.automationGetMemory]: ({ automationId }) =>
          rpcEffect(automationService.getMemory(automationId), "Failed to load automation memory"),
        [WS_METHODS.automationCreate]: (input) =>
          rpcEffect(automationService.create(input), "Failed to create automation"),
        [WS_METHODS.automationUpdate]: (input) =>
          rpcEffect(automationService.update(input), "Failed to update automation"),
        [WS_METHODS.automationDelete]: (input) =>
          rpcEffect(automationService.delete(input), "Failed to delete automation"),
        [WS_METHODS.automationRunNow]: (input) =>
          rpcEffect(automationService.runNow(input), "Failed to run automation"),
        [WS_METHODS.automationCancelRun]: (input) =>
          rpcEffect(automationService.cancelRun(input), "Failed to cancel automation run"),
        [WS_METHODS.automationMarkRunRead]: (input) =>
          rpcEffect(automationService.markRunRead(input), "Failed to update automation run"),
        [WS_METHODS.automationArchiveRun]: (input) =>
          rpcEffect(automationService.archiveRun(input), "Failed to update automation run"),
        [WS_METHODS.automationResolveProposal]: (input) =>
          rpcEffect(
            automationService.resolveProposal(input),
            "Failed to resolve automation proposal",
          ),
        ...wsProjectMatesRpcHandlers,
        [WS_METHODS.subscribeAutomationEvents]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "automation.events" },
            snapshotEventStream(
              "automation.events",
              Stream.merge(
                Stream.fromEffect(
                  automationService.list({}).pipe(
                    Effect.map(({ definitions, runs, memories }) => ({
                      type: "snapshot" as const,
                      definitions,
                      runs,
                      memories,
                    })),
                  ),
                ),
                automationService.streamEvents,
              ).pipe(
                Stream.mapError((cause) => toWsRpcError(cause, "Automation event stream failed")),
              ),
            ),
          ),
        ...canvasRpcHandlers,
        [WS_METHODS.todoList]: () =>
          whenTasksEnabled(rpcEffect(todoService.list(), "Failed to list tasks")),
        [WS_METHODS.todoCreate]: (input) =>
          whenTasksEnabled(rpcEffect(todoService.create(input), "Failed to create task")),
        [WS_METHODS.todoUpdate]: (input) =>
          whenTasksEnabled(rpcEffect(todoService.update(input), "Failed to update task")),
        [WS_METHODS.todoDelete]: (input) =>
          whenTasksEnabled(rpcEffect(todoService.delete(input), "Failed to delete task")),
        [WS_METHODS.secretRequestAnswer]: (input) =>
          Effect.tryPromise({
            try: (signal) => secretRequestGate.answer(input, signal),
            catch: (cause) =>
              new WsRpcError({
                message:
                  cause instanceof SecretRequestError
                    ? cause.message
                    : "Could not deliver the secret.",
              }),
          }),
        [WS_METHODS.subscribeTodoEvents]: (_, { clientId }) =>
          tasksEnabled
            ? streamAdmission.guard(
                clientId,
                { key: "todo.events" },
                snapshotEventStream(
                  "todo.events",
                  todoService.streamChanges.pipe(
                    Stream.mapError((cause) => toWsRpcError(cause, "Task event stream failed")),
                  ),
                ),
              )
            : Stream.fail(tasksUnavailableError()),

        ...makeWsDeviceHandlers(deviceService),
        [DEVICE_WS_METHODS.subscribeEvents]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "device.events" },
            // Use Stream.never, not empty: the client treats a completed subscription as a zombie socket and reconnects in a loop.
            deviceService?.supported !== true
              ? Stream.never
              : bufferLiveUiStream(
                  Stream.callback<DeviceEvent>((queue) =>
                    Effect.gen(function* () {
                      const unsubscribe = deviceService.manager.onEvent((event) => {
                        Effect.runFork(Queue.offer(queue, event).pipe(Effect.asVoid));
                      });
                      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
                    }),
                  ),
                  { label: "device.events" },
                ),
          ),

        ...computerHandlers,
        [COMPUTER_WS_METHODS.getAuditHistory]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(computerHandlers[COMPUTER_WS_METHODS.getAuditHistory](input)),
          ),
        [COMPUTER_WS_METHODS.getThreadState]: (input, { headers }) =>
          Effect.suspend(() => {
            computerInterests.watch(
              Headers.get(headers, WS_CONNECTION_SESSION_HEADER),
              input.threadId,
            );
            return computerHandlers[COMPUTER_WS_METHODS.getThreadState](input);
          }),
        [COMPUTER_WS_METHODS.subscribeEvents]: (_, { clientId, headers }) =>
          streamAdmission.guard(
            clientId,
            { key: "computer.events" },
            computerService?.supported !== true
              ? Stream.never
              : bufferLiveUiStream(
                  Stream.callback<ComputerEvent>((queue) =>
                    Effect.gen(function* () {
                      const connectionKey = Headers.get(headers, WS_CONNECTION_SESSION_HEADER);
                      const unsubscribe = computerInterests.subscribe(
                        connectionKey,
                        computerService.manager.onEvent.bind(computerService.manager),
                        (event) => {
                          Effect.runFork(Queue.offer(queue, event).pipe(Effect.asVoid));
                        },
                      );
                      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
                    }),
                  ),
                  { label: "computer.events" },
                ),
          ),
      });
    }),
  );

const makeWaveExtensionsRpcHandlersLayer = () =>
  AdmittedWaveExtensionsRpcGroup.toLayer(
    Effect.gen(function* () {
      const mcpConnectors = Option.getOrUndefined(yield* Effect.serviceOption(McpConnectors));
      const mcpConnectorCatalog = Option.getOrUndefined(
        yield* Effect.serviceOption(McpConnectorCatalogService),
      );
      const externalChannels = Option.getOrUndefined(
        yield* Effect.serviceOption(ExternalChannelService),
      );
      const automationWebhooks = Option.getOrUndefined(
        yield* Effect.serviceOption(AutomationWebhookService),
      );
      const automationDag = Option.getOrUndefined(
        yield* Effect.serviceOption(AutomationDagService),
      );
      const voiceDictation = Option.getOrUndefined(
        yield* Effect.serviceOption(VoiceDictationService),
      );
      const externalVaults = Option.getOrUndefined(
        yield* Effect.serviceOption(ExternalPasswordVaultService),
      );
      const skillsInstaller = Option.getOrUndefined(
        yield* Effect.serviceOption(SkillsInstallerService),
      );
      const providerFailover = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderFailoverService),
      );

      return AdmittedWaveExtensionsRpcGroup.of({
        ...makeMcpCatalogRpcHandlers({
          catalogService: mcpConnectorCatalog,
          enabled: mcpConnectors?.enabled,
          toRpcError: toWsRpcError,
        }),
        ...makeExternalChannelsRpcHandlers({
          externalChannels,
          toRpcError: toWsRpcError,
        }),
        ...makeAutomationExtensionsRpcHandlers({
          webhooks: automationWebhooks,
          dag: automationDag,
          toRpcError: toWsRpcError,
        }),
        ...makeVoiceAndVaultsRpcHandlers({
          voiceDictation,
          externalVaults,
          skillsInstaller,
          providerFailover,
          toRpcError: toWsRpcError,
        }),
      });
    }),
  );

const makeWsSwarmRpcHandlersLayer = () =>
  AdmittedWsSwarmRpcGroup.toLayer(
    Effect.gen(function* () {
      return makeSwarmRpcHandlers({
        repository: Option.getOrUndefined(yield* Effect.serviceOption(SwarmRepository)),
        toRpcError: toWsRpcError,
      });
    }),
  );

export const makeWsRpcLayer = () =>
  Layer.mergeAll(
    makeWsRpcHandlersLayer(),
    makeWaveExtensionsRpcHandlersLayer(),
    makeWsSwarmRpcHandlersLayer(),
    wsRequestAdmissionMiddlewareLayer,
  );

const makeRpcWebSocketHttpEffect = Effect.gen(function* () {
  // Keep handler-owned jobs alive for the HTTP server lifetime; Effect.provide with a Layer closes its build scope when this returns.
  const handlers = yield* Layer.buildWithScope(
    makeWsRpcLayer().pipe(
      Layer.provideMerge(
        Layer.succeed(
          RpcSerialization.RpcSerialization,
          withoutWsConnectionSessionHeaders(RpcSerialization.json),
        ),
      ),
    ),
    yield* Effect.scope,
  );
  return yield* toWindowedHttpEffectWebsocket(
    AdmittedWsFeatureRpcGroup.merge(AdmittedWsSwarmRpcGroup),
    {
      spanPrefix: "ws.rpc",
      spanAttributes: {
        "rpc.transport": "websocket",
        "rpc.system": "effect-rpc",
      },
      // JSON keeps the wire format symmetric with any web build; a serialization mismatch on this multiplexed socket is a hard failure.
    },
  ).pipe(Effect.provide(handlers));
});

export const websocketRpcRouteLayer = Layer.mergeAll(
  deviceFrameRouteLayer,
  computerFrameRouteLayer,
  makeWebsocketNegotiationRouteLayer(),
  makeWebsocketRpcRouteLayer(makeRpcWebSocketHttpEffect).pipe(
    Layer.provide(WsConnectionSessionsLive),
  ),
);
