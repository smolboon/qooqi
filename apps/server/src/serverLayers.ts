import { RemoteHostTrustRepositoryLive } from "./persistence/Layers/RemoteHostTrust";
import { RemoteDeviceTrustRepositoryLive } from "./persistence/Layers/RemoteDeviceTrust";
import { ProjectionThreadMessageRepositoryLive } from "./persistence/Layers/ProjectionThreadMessages";
import { OrchestrationCommandReceiptRepositoryLive } from "./persistence/Layers/OrchestrationCommandReceipts";
import { QueuedTurnPromotionRepositoryLive } from "./persistence/Layers/QueuedTurnPromotions";
import { HubWorkRepositoryLive } from "./persistence/Layers/HubWorkRepository";
import { ManagedAttachmentRepositoryLive } from "./persistence/Layers/ManagedAttachments";
import * as path from "node:path";

import {
  EXTERNAL_CHANNELS_DIR_NAME,
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
  VOICE_MODELS_DIR_NAME,
} from "@qooqi/contracts";
import {
  AGENT_TABLES_BETA_FEATURE,
  AUTOMATION_DAG_BETA_FEATURE,
  AUTOMATION_WEBHOOKS_BETA_FEATURE,
  EXTERNAL_CHANNELS_BETA_FEATURE,
  EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE,
  OFFLINE_VOICE_DICTATION_BETA_FEATURE,
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Exit, Layer, Option, Scope } from "effect";

import {
  AgentTablesService,
  type AgentTablesServiceShape,
} from "./agentTables/Services/AgentTablesService";
import { AutomationWatchGates } from "./automation/Services/AutomationWatchGates";
import {
  AutomationDagService,
  type AutomationDagServiceShape,
} from "./automationDag/Services/AutomationDagService";
import {
  AutomationWebhookService,
  type AutomationWebhookServiceShape,
} from "./automationWebhooks/Services/AutomationWebhookService";
import { SERVER_DESKTOP_FLAVOR } from "./betaFeatureGate";
import { ServerConfig } from "./config";
import {
  ExternalChannelService,
  type ExternalChannelServiceShape,
} from "./externalChannels/Services/ExternalChannelService";
import {
  ExternalPasswordVaultService,
  type ExternalPasswordVaultServiceShape,
} from "./externalPasswordVaults/Services/ExternalPasswordVaultService";
import { McpConnectorCatalogServiceLive } from "./mcpConnectors/McpConnectorCatalogService";
import {
  ProviderFailoverService,
  type ProviderFailoverServiceShape,
} from "./providerFailover/Services/ProviderFailoverService";
import {
  SkillsInstallerService,
  type SkillsInstallerServiceShape,
} from "./skillsInstaller/Services/SkillsInstallerService";
import {
  VoiceDictationService,
  type VoiceDictationServiceShape,
} from "./voiceDictation/Services/VoiceDictationService";

import { AgentGatewayLive } from "./agentGateway/Layers/AgentGateway";
import { AgentGatewayOperationRepositoryLive } from "./agentGateway/Layers/AgentGatewayOperationRepository";
import { AgentGatewayCredentialsWithSecretsLive } from "./agentGateway/Layers/AgentGatewayCredentials";
import { BrowserAutomationHostLive } from "./browserAutomation/Layers/BrowserAutomationHost";
import { AutomationRunReactorLive } from "./automation/Layers/AutomationRunReactor";
import { AutomationSchedulerLive } from "./automation/Layers/AutomationScheduler";
import { AutomationServiceLive } from "./automation/Layers/AutomationService";
import { AutomationWatchGatesLive } from "./automation/Layers/AutomationWatchGates";
import { CheckpointDiffQueryLive } from "./checkpointing/Layers/CheckpointDiffQuery";
import { CheckpointStoreLive } from "./checkpointing/Layers/CheckpointStore";
import { CheckpointReactorLive } from "./orchestration/Layers/CheckpointReactor";
import { OrchestrationReactorLive } from "./orchestration/Layers/OrchestrationReactor";
import { HubOutputReactorLive } from "./orchestration/Layers/HubOutputReactor";
import { ThreadGitMetadataReactorLive } from "./orchestration/Layers/ThreadGitMetadataReactor";
import { ProviderCommandReactorLive } from "./orchestration/Layers/ProviderCommandReactor";
import { ProviderRuntimeIngestionLive } from "./orchestration/Layers/ProviderRuntimeIngestion";
import { RuntimeReceiptBusLive } from "./orchestration/Layers/RuntimeReceiptBus";
import { SidechatExpiryReactorLive } from "./orchestration/Layers/SidechatExpiryReactor";
import { ThreadSnoozeReactorLive } from "./orchestration/Layers/ThreadSnoozeReactor";
import { UsageLimitRecoveryReactorLive } from "./orchestration/Layers/UsageLimitRecoveryReactor";
import { ThreadDeletionReactorLive } from "./orchestration/Layers/ThreadDeletionReactor";
import { TurnCheckpointCoordinatorLive } from "./orchestration/Layers/TurnCheckpointCoordinator";
import { OrchestrationLayerLive } from "./orchestration/runtimeLayer";

import { DevServerManagerLive } from "./devServerManager";
import { DeviceServiceLive } from "./device/Layers/DeviceService";
import type { DeviceService } from "./device/Services/DeviceService";
import { ComputerServiceLive } from "./computer/Layers/ComputerService";
import { KeybindingsLive } from "./keybindings";
import { GitCoreLive } from "./git/Layers/GitCore";
import { GitLayerLive, TextGenerationLayerLive } from "./git/runtimeLayer";
import { TerminalLayerLive } from "./terminal/runtimeLayer";
import { AuthControlPlaneLive } from "./auth/Layers/AuthControlPlane";
import { BootstrapCredentialServiceLive } from "./auth/Layers/BootstrapCredentialService";
import { ServerAuthLive } from "./auth/Layers/ServerAuth";
import { ServerAuthPolicyLive } from "./auth/Layers/ServerAuthPolicy";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore";
import { SessionCredentialServiceLive } from "./auth/Layers/SessionCredentialService";
import { ProfileStatsQueryLive } from "./profileStats";
import { RecapStatsQueryLive } from "./recapStats";
import { UsageAnalyticsQueryLive } from "./usageAnalyticsStats";
import { ThreadSearchQueryLive } from "./threadSearch";
import { ProfileStatsArchiveLive } from "./profileStatsArchive";
import { ServerEventLoopMonitorLive } from "./eventLoopMonitor";
import { ServerLifecycleEventsLive } from "./serverLifecycleEvents";
import { ServerRuntimeStartupLive } from "./serverRuntimeStartup";
import { KeepAwakeLive } from "./keepAwake";
import { ServerSettingsLive } from "./serverSettings";
import { WorkspaceLayerLive } from "./workspace/runtimeLayer";
import { ProjectFaviconResolverLive } from "./project/Layers/ProjectFaviconResolver";
import { ExternalMcpRepositoryLive } from "./externalMcp/Layers/ExternalMcpRepository";
import { ExternalMcpServiceLive } from "./externalMcp/Layers/ExternalMcpService";
import { ExternalMcpGatewayLive } from "./externalMcp/Layers/ExternalMcpGateway";
import { McpConnectorsLive } from "./mcpConnectors/Layers/McpConnectors";
import { ServerEnvironmentLive } from "./environment/Layers/ServerEnvironment";
import { AutomationRepositoryLive } from "./persistence/Layers/AutomationRepository";
import { TodoRepositoryLive } from "./persistence/Layers/TodoRepository";
import { TodoServiceLive } from "./todo/Layers/TodoService";
import { ProjectAgentRepositoryLive } from "./persistence/Layers/ProjectAgentRepository";
import { ProjectAgentReactorLive } from "./projectAgent/Layers/ProjectAgentReactor";
import { ProjectAgentServiceLive } from "./projectAgent/Layers/ProjectAgentService";
import { MateReactorLive } from "./mates/Layers/MateReactor";
import { MateServiceLive } from "./mates/Layers/MateService";
import { MateRepositoryLive } from "./persistence/Layers/MateRepository";
import { ProjectPullRequestPinsLive } from "./persistence/Layers/ProjectPullRequestPins";
import { ProjectionTurnRepositoryLive } from "./persistence/Layers/ProjectionTurns";
import { OrchestrationEventDeliveryRepositoryLive } from "./persistence/Layers/OrchestrationEventDeliveries";
import { ProviderRuntimeEventRepositoryLive } from "./persistence/Layers/ProviderRuntimeEvents";
import { ThreadDiagnosticsQueryLive } from "./diagnostics/Layers/ThreadDiagnosticsQuery";
import { ManagedAttachmentCleanupLive } from "./managedAttachmentCleanup";
import { PullRequestServiceLive } from "./pullRequests/Layers/PullRequestService";
import { PullRequestAutoFixRepositoryLive } from "./persistence/Layers/PullRequestAutoFixRepository";
import { PullRequestAutoFixServiceLive } from "./pullRequestAutoFix/Layers/PullRequestAutoFixService";
import { ComposerPredictionServiceLive } from "./composerPrediction/Layers/ComposerPredictionService";
import { ChatRecapServiceLive } from "./chatRecaps/Layers/ChatRecapService";
import { GitHubInboxServiceLive } from "./githubInbox/Layers/GitHubInboxService";
import { GitLabCliLive } from "./git/Layers/GitLabCli";
import { ProviderHealthLive } from "./provider/Layers/ProviderHealth";
import { makeServerProviderLayer } from "./provider/runtimeLayer";
import { RemoteSessionRegistryLive } from "./remoteSessions/sessionRegistry";
import { HostConnectionRegistryLive } from "./hostConnections/registry";

export { makeServerProviderLayer } from "./provider/runtimeLayer";

export function provideThreadDeletionReactorDeviceService<
  ReactorServices,
  ReactorError,
  ReactorRequirements,
  DeviceError,
  DeviceRequirements,
>(
  reactorLayer: Layer.Layer<ReactorServices, ReactorError, ReactorRequirements>,
  deviceServiceLayer: Layer.Layer<DeviceService, DeviceError, DeviceRequirements>,
) {
  return reactorLayer.pipe(Layer.provideMerge(deviceServiceLayer));
}

/**
 * Lazily loads a scoped service implementation on first method call while
 * preserving synchronous metadata properties (`enabled`, `rootDir`, etc.) and
 * attaching all resource finalizers to the owning layer scope. Keeps optional
 * beta engines and forbidden boot imports (such as `yaml`) completely off the
 * cold boot path and performs zero startup I/O or timers on Stable builds.
 */
function makeLazyScopedService<S extends object, E = never>(
  staticProps: Partial<S>,
  load: () => Promise<Effect.Effect<S, E, Scope.Scope>>,
): Effect.Effect<S, never, Scope.Scope> {
  return Effect.gen(function* () {
    const childScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    let cached: S | null = null;
    let inFlight: Promise<Exit.Exit<S, E>> | null = null;
    let disposed = false;

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disposed = true;
        cached = null;
        inFlight = null;
      }),
    );

    const resolve = (): Effect.Effect<S, E> =>
      Effect.suspend(() => {
        if (cached !== null) {
          return Effect.succeed(cached);
        }
        if (disposed) {
          return Effect.die(new Error("Lazy server service has been disposed."));
        }
        inFlight ??= load()
          .then((effect) => Effect.runPromiseExit(Scope.provide(effect, childScope)))
          .then((exit) => {
            if (Exit.isSuccess(exit)) {
              if (!disposed) {
                cached = exit.value;
              }
            } else {
              inFlight = null;
            }
            return exit;
          })
          .catch((error) => {
            inFlight = null;
            return Exit.die(error);
          });
        return Effect.promise(() => inFlight!).pipe(
          Effect.flatMap((exit) =>
            Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause),
          ),
        );
      });

    return new Proxy(staticProps as S, {
      get(target, prop, receiver) {
        if (
          typeof prop === "symbol" ||
          prop === "then" ||
          prop === "toJSON" ||
          Reflect.has(target, prop)
        ) {
          return Reflect.get(target, prop, receiver);
        }
        return (...args: readonly unknown[]) =>
          Effect.flatMap(resolve(), (service) => {
            const member = Reflect.get(service, prop);
            if (typeof member !== "function") {
              return Effect.succeed(member);
            }
            return Reflect.apply(member, service, args) as Effect.Effect<unknown, unknown, unknown>;
          });
      },
    });
  });
}

function makeWaveExtensionBaseLayers(desktopFlavor: QooqiDesktopFlavor | "unknown") {
  const agentTablesLayer = Layer.effect(
    AgentTablesService,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const enabled = isBetaFeatureEnabled(AGENT_TABLES_BETA_FEATURE, desktopFlavor);
      const rootDir = path.join(config.stateDir, "agent-tables");
      return yield* makeLazyScopedService<AgentTablesServiceShape>({ enabled, rootDir }, () =>
        import("./agentTables/Layers/AgentTablesService").then((mod) =>
          mod
            .makeAgentTablesService({ rootDir, enabled })
            .pipe(Effect.provideService(ServerConfig, config)),
        ),
      );
    }),
  );

  const externalChannelsLayer = Layer.effect(
    ExternalChannelService,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const enabled = isBetaFeatureEnabled(EXTERNAL_CHANNELS_BETA_FEATURE, desktopFlavor);
      const rootDir = path.join(config.stateDir, EXTERNAL_CHANNELS_DIR_NAME);
      return yield* makeLazyScopedService<ExternalChannelServiceShape>({ enabled, rootDir }, () =>
        import("./externalChannels/Layers/ExternalChannelService").then((mod) =>
          mod
            .makeExternalChannelService({ rootDir, enabled })
            .pipe(Effect.provideService(ServerConfig, config)),
        ),
      );
    }),
  );

  const automationWebhooksLayer = Layer.effect(
    AutomationWebhookService,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const enabled = isBetaFeatureEnabled(AUTOMATION_WEBHOOKS_BETA_FEATURE, desktopFlavor);
      const rootDir = path.join(config.stateDir, "automation-webhooks");
      return yield* makeLazyScopedService<AutomationWebhookServiceShape>({ enabled, rootDir }, () =>
        import("./automationWebhooks/Layers/AutomationWebhookService").then((mod) =>
          mod
            .makeAutomationWebhookService({ rootDir, enabled, desktopFlavor })
            .pipe(Effect.provideService(ServerConfig, config)),
        ),
      );
    }),
  );

  const voiceDictationLayer = Layer.effect(
    VoiceDictationService,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const enabled = isBetaFeatureEnabled(OFFLINE_VOICE_DICTATION_BETA_FEATURE, desktopFlavor);
      const rootDir = path.join(config.stateDir, VOICE_MODELS_DIR_NAME);
      return yield* makeLazyScopedService<VoiceDictationServiceShape>({ enabled, rootDir }, () =>
        import("./voiceDictation/Layers/VoiceDictationService").then((mod) =>
          mod
            .makeVoiceDictationService({ rootDir, enabled, desktopFlavor })
            .pipe(Effect.provideService(ServerConfig, config)),
        ),
      );
    }),
  );

  const externalVaultsLayer = Layer.effect(
    ExternalPasswordVaultService,
    Effect.gen(function* () {
      const enabled = isBetaFeatureEnabled(EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE, desktopFlavor);
      return yield* makeLazyScopedService<ExternalPasswordVaultServiceShape>({ enabled }, () =>
        import("./externalPasswordVaults/Layers/ExternalPasswordVaultService").then((mod) =>
          mod.makeExternalPasswordVaultService({ desktopFlavor, enabled }),
        ),
      );
    }),
  );

  const skillsInstallerLayer = Layer.effect(
    SkillsInstallerService,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const qooqiHome = path.resolve(config.baseDir);
      const skillsDir = path.join(qooqiHome, "skills");
      const lockfilePath = path.join(qooqiHome, "skills-lock.json");
      return yield* makeLazyScopedService<SkillsInstallerServiceShape>(
        { qooqiHome, skillsDir, lockfilePath },
        () =>
          import("./skillsInstaller/Layers/SkillsInstallerService").then((mod) =>
            mod
              .makeSkillsInstallerService({ qooqiHome })
              .pipe(Effect.provideService(ServerConfig, config)),
          ),
      );
    }),
  );

  const providerFailoverLayer = Layer.effect(
    ProviderFailoverService,
    Effect.gen(function* () {
      const enabled = isBetaFeatureEnabled(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE, desktopFlavor);
      return yield* makeLazyScopedService<ProviderFailoverServiceShape>(
        {
          enabled,
          desktopFlavor,
          betaFeatureKey: PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
        },
        () =>
          import("./providerFailover/Layers/ProviderFailoverService").then((mod) =>
            mod.makeProviderFailoverService({ desktopFlavor, enabled }),
          ),
      );
    }),
  );

  return Layer.mergeAll(
    McpConnectorCatalogServiceLive,
    agentTablesLayer,
    externalChannelsLayer,
    automationWebhooksLayer,
    voiceDictationLayer,
    externalVaultsLayer,
    skillsInstallerLayer,
    providerFailoverLayer,
  );
}

function makeAutomationDagLazyLayer(desktopFlavor: QooqiDesktopFlavor | "unknown") {
  return Layer.effect(
    AutomationDagService,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const watchGates = Option.getOrUndefined(yield* Effect.serviceOption(AutomationWatchGates));
      const enabled = isBetaFeatureEnabled(AUTOMATION_DAG_BETA_FEATURE, desktopFlavor);
      const rootDir = path.join(config.stateDir, "automation-dag");
      return yield* makeLazyScopedService<AutomationDagServiceShape, unknown>(
        { enabled, rootDir },
        () =>
          import("./automationDag/Layers/AutomationDagService").then((mod) =>
            mod
              .makeAutomationDagService({
                rootDir,
                enabled,
                desktopFlavor,
                ...(watchGates !== undefined
                  ? { probes: { evaluateWatchGate: watchGates.evaluate } }
                  : {}),
              })
              .pipe(Effect.provideService(ServerConfig, config)),
          ),
      );
    }),
  );
}

export function makeServerRuntimeServicesLayer(
  options: {
    readonly agentGatewayCredentialsLayer?: typeof AgentGatewayCredentialsWithSecretsLive;
    readonly desktopFlavor?: QooqiDesktopFlavor | "unknown";
  } = {},
) {
  const agentGatewayCredentialsLayer =
    options.agentGatewayCredentialsLayer ?? AgentGatewayCredentialsWithSecretsLive;
  const desktopFlavor = options.desktopFlavor ?? SERVER_DESKTOP_FLAVOR;

  // Build the runtime graph in flat dependency tiers instead of nesting repeated
  // Layer.provideMerge chains per service. Effect memoizes every layer by reference,
  // so shared services (ServerSettings, Terminal, DeviceService, ComputerService,
  // TodoService, GitHubInboxService, AgentGatewayCredentials) remain singletons while
  // avoiding redundant DAG traversal and ServiceMap merges during Layer.build.

  // Tier 1: Foundation services and leaf repositories (depend only on NodeServices / external inputs).
  const tier1 = Layer.mergeAll(
    ServerSettingsLive,
    agentGatewayCredentialsLayer,
    GitCoreLive,
    GitLayerLive,
    // GitHubInboxService lists GitLab issues through glab.
    GitLabCliLive,
    TextGenerationLayerLive,
    TerminalLayerLive,
    WorkspaceLayerLive,
    ProjectFaviconResolverLive,
    ServerSecretStoreLive,
    ServerAuthPolicyLive,
    BootstrapCredentialServiceLive,
    RemoteSessionRegistryLive,
    RemoteDeviceTrustRepositoryLive,
    RemoteHostTrustRepositoryLive,
    HostConnectionRegistryLive,
    ServerEnvironmentLive,
    ServerLifecycleEventsLive,
    ServerEventLoopMonitorLive,
    ServerRuntimeStartupLive,
    KeybindingsLive,
    BrowserAutomationHostLive,
    DeviceServiceLive,
    ComputerServiceLive,
    ProfileStatsQueryLive,
    RecapStatsQueryLive,
    UsageAnalyticsQueryLive,
    ThreadSearchQueryLive,
    OrchestrationLayerLive,
    RuntimeReceiptBusLive,
    TurnCheckpointCoordinatorLive,
    AutomationRepositoryLive,
    ProjectionTurnRepositoryLive,
    ProjectionThreadMessageRepositoryLive,
    OrchestrationCommandReceiptRepositoryLive,
    QueuedTurnPromotionRepositoryLive,
    HubWorkRepositoryLive,
    ProjectAgentRepositoryLive,
    MateRepositoryLive,
    ManagedAttachmentRepositoryLive,
    AgentGatewayOperationRepositoryLive,
    OrchestrationEventDeliveryRepositoryLive,
    ProviderRuntimeEventRepositoryLive,
    TodoRepositoryLive,
    ExternalMcpRepositoryLive,
    ProjectPullRequestPinsLive,
    PullRequestAutoFixRepositoryLive,
    ThreadDiagnosticsQueryLive,
    makeWaveExtensionBaseLayers(desktopFlavor),
  ).pipe(Layer.provideMerge(NodeServices.layer));

  // Tier 2: Services depending on Tier 1.
  const tier2 = Layer.mergeAll(
    ProviderHealthLive,
    CheckpointStoreLive,
    DevServerManagerLive,
    SessionCredentialServiceLive,
    TodoServiceLive,
    McpConnectorsLive,
    ManagedAttachmentCleanupLive,
    HubOutputReactorLive,
    ThreadGitMetadataReactorLive,
    SidechatExpiryReactorLive,
    ThreadSnoozeReactorLive,
    KeepAwakeLive,
    ExternalMcpServiceLive,
    GitHubInboxServiceLive,
    PullRequestAutoFixServiceLive,
    ComposerPredictionServiceLive,
    // Inbox chat recaps (Beta): listens for finished turns; inert on Stable.
    ChatRecapServiceLive,
    AutomationServiceLive,
  ).pipe(Layer.provideMerge(tier1));

  // Tier 3: Services depending on Tier 2 (CheckpointStore, SessionCredential, Automation, GitHubInbox, ExternalMcpService).
  const tier3 = Layer.mergeAll(
    CheckpointDiffQueryLive,
    CheckpointReactorLive,
    ProfileStatsArchiveLive,
    AuthControlPlaneLive,
    PullRequestServiceLive,
    ProviderRuntimeIngestionLive,
    ExternalMcpGatewayLive,
    ProjectAgentServiceLive,
    AutomationRunReactorLive,
  ).pipe(Layer.provideMerge(tier2));

  // QooMate shares the initialized Hub and pull request services with the runtime.
  // Watch gates also depend on PullRequestService (tier 3) and are provided here so
  // AutomationDagService can wire them before AgentGatewayLive (tier 4).
  const tier3WithMates = Layer.mergeAll(MateServiceLive, AutomationWatchGatesLive).pipe(
    Layer.provideMerge(tier3),
  );

  const tier3WithDag = makeAutomationDagLazyLayer(desktopFlavor).pipe(
    Layer.provideMerge(tier3WithMates),
  );

  // Tier 4: Services depending on Tier 3 (AuthControlPlane, ProfileStatsArchive, ProjectAgentService).
  const tier4 = Layer.mergeAll(
    ServerAuthLive,
    ThreadDeletionReactorLive,
    ProviderCommandReactorLive,
    ProjectAgentReactorLive,
    MateReactorLive,
    AgentGatewayLive,
  ).pipe(Layer.provideMerge(tier3WithDag));

  // Tier 5: Top-level orchestration reactors depending on ProviderCommandReactor & ProviderRuntimeIngestion.
  // The automation scheduler hands each due pass the watch gate checker (tier 4).
  return Layer.mergeAll(
    OrchestrationReactorLive,
    UsageLimitRecoveryReactorLive,
    AutomationSchedulerLive,
  ).pipe(Layer.provideMerge(tier4));
}

/**
 * Compose the two top-level server graphs around one credential layer. Provider
 * adapters issue tokens from this registry and the HTTP gateway verifies those
 * same tokens, so constructing them independently would break scoped MCP.
 */
export function makeServerApplicationLayers() {
  const agentGatewayCredentialsLayer = AgentGatewayCredentialsWithSecretsLive;
  const runtimeServicesLayer = makeServerRuntimeServicesLayer({
    agentGatewayCredentialsLayer,
  });
  // Provider start/discovery gates must observe the same settings instance as
  // the RPC layer. Reusing this layer in the final graph lets Effect memoize a
  // single ServerSettings service instead of capturing private defaults.
  const providerLayer = makeServerProviderLayer({ agentGatewayCredentialsLayer }).pipe(
    Layer.provideMerge(ServerSettingsLive),
  );
  return {
    runtimeServicesLayer,
    providerLayer,
  } as const;
}
