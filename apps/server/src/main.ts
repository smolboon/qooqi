import { shellQuote } from "@qooqi/shared/shell";
import { accountApiIssuer, accountStateDirectory, readAccountFile } from "./accountAuth";
import { startRemoteBillingPolicy } from "./remoteBillingPolicy";
import { DEFAULT_ACCOUNT_URL, resolveConfiguredAccountUrl } from "@qooqi/shared/account";
import { HostConnectionRegistryService } from "./hostConnections/registry";
import { observeControllerAccount } from "./hostConnections/accountObserver";
import { RemoteDeviceTrustRepository } from "./persistence/Services/RemoteDeviceTrust";
import { AuthControlPlane } from "./auth/Services/AuthControlPlane";
import {
  accountLiveActivityEnabled,
  accountProfileSyncUnavailableReason,
  remoteConnectionsUnavailableReason,
} from "./remoteFeaturePolicy";
/**
 * CliConfig - CLI/runtime bootstrap service definitions.
 *
 * Defines startup-only service contracts used while resolving process config
 * and constructing server runtime layers.
 *
 * @module CliConfig
 */
import OS from "node:os";
import { randomUUID } from "node:crypto";
import {
  Config,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  ServiceMap,
  Stream,
} from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { Command, Flag } from "effect/unstable/cli";
import { RemoteThreadHandoffInput, type ServerSettings } from "@qooqi/contracts";
import { NetService } from "@qooqi/shared/Net";
import {
  MIGRATION_DIVERGENCE_CONSENT_ENV,
  MIGRATION_RUNTIME_SOURCE_DIGEST_ENV,
} from "@qooqi/shared/migrationRecovery";
import {
  optionalBooleanEnvironmentConfig,
  optionalBooleanFlag,
  resolveBooleanConfig,
  type BooleanFlagInput,
} from "@qooqi/shared/cli";
import {
  DEFAULT_PORT,
  deriveServerPaths,
  normalizeHttpsPublicOrigin,
  preparePrivateServerPaths,
  remoteAccessPolicyError,
  resolveCanonicalWorkspaceRoots,
  resolveStaticDir,
  ServerConfig,
  type RuntimeMode,
  type ServerConfigShape,
} from "./config";
import { QOOQI_REMOTE_BUNDLE_ID, QOOQI_DESKTOP_BUNDLE_ID_ENV } from "@qooqi/shared/desktopIdentity";
import { startBetaUsageSnapshotJob } from "./betaUsageSnapshot";
import { startHostUsageSnapshotJob } from "./hostUsageSnapshot";
import { fixPath, resolveBaseDir } from "./os-jank";
import { Open } from "./open";
import { ServerAuth } from "./auth/Services/ServerAuth";
import { SessionCredentialService } from "./auth/Services/SessionCredentialService";
import * as SqlitePersistence from "./persistence/Layers/Sqlite";
import { makeServerApplicationLayers } from "./serverLayers";
import { threadHasInFlightTurn } from "./orchestration/commandInvariants";
import { startIdleHeapCompaction } from "./idleHeapCompaction";
import { startServerMemoryDiagnostics } from "./memoryDiagnostics";
import { resumeProviderUsageScans, stopProviderUsageScans } from "./providerUsageSnapshot";
import { resumeProviderUsageReads, stopProviderUsageReads } from "./providerUsage/http";
import {
  claudeCredentialKeepaliveTargets,
  createClaudeCredentialKeepaliveController,
} from "./provider/claudeCredentialKeepalive";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery";
import { ProviderSessionReaperLive } from "./provider/Layers/ProviderSessionReaper";
import { ProviderRuntimeReconcilerLive } from "./provider/Layers/ProviderRuntimeReconciler";
import { Server } from "./effectServer";
import { ServerLoggerLive } from "./serverLogger";
import { ServerSettingsService, withoutNewThreadDefaultsOnlyChanges } from "./serverSettings";
import { formatHostForUrl, isLoopbackHost, isWildcardHost } from "./startupAccess";
import { startHostConnectivity } from "./hostConnectivity";
import { startSshTrustedIngress } from "./hostConnections/sshTrustedIngress";
import { ServerEnvironment } from "./environment/Services/ServerEnvironment";
import { remoteTlsIdentityPath } from "./remoteTransport/certificates";
import { registerRemoteAccessGrantedWake } from "./hostConnectivitySignals";
import { superviseHostConnectivity } from "./hostConnectivitySupervisor";
import { RemoteSessionRegistryService } from "./remoteSessions/sessionRegistry";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine";
import { startThreadRetentionJob } from "./threadRetention";
import { resolveExternalMcpBaseDir } from "./externalMcp/baseDir";
import {
  ACCOUNT_URL_ENV_NAME,
  resolveAccountUrl,
  resolveAuthLoginAccountUrl,
  runAuthLogin,
  runDeviceCodeHostLink,
  runAuthLogout,
  runStatus,
} from "./accountAuth";
import {
  createAccountUsageReporter,
  isAccountUsageRelevantEventType,
} from "./accountUsageReporter";
import { registerAccountUsageReporterNudge } from "./accountUsageReporterRegistry";
import { createAccountLiveActivityReporter } from "./accountLiveActivityReporter";
import { createAccountInboxReporter } from "./accountInboxReporter";
import { RecapStatsQuery } from "./recapStats";
import { canvasTurnEndedThread, endCanvasAgentTurn } from "./agentGateway/canvasTurnLifecycle";
import { isServerBetaFeatureEnabled } from "./betaFeatureGate";
import { ACCOUNT_INBOX_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { accountProBillingSource, createProEntitlementMonitor } from "./proEntitlement";
import { registerProEntitlement } from "./proEntitlementRegistry";
import {
  embeddedMigrationRuntimeSourceDigest,
  verifyMigrationRuntimeIdentity,
} from "./migrationBundleIdentity";

export class StartupError extends Data.TaggedError("StartupError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const DESKTOP_SHUTDOWN_TOKEN_ENV_KEY = "QOOQI_DESKTOP_SHUTDOWN_TOKEN";

function consumeProcessEnvironmentValue(environmentKey: string): string | undefined {
  const matchingKeys =
    process.platform === "win32"
      ? Object.keys(process.env).filter((key) => key.toUpperCase() === environmentKey)
      : [environmentKey];
  let value: string | undefined;

  for (const key of matchingKeys) {
    value ??= process.env[key];
    delete process.env[key];
  }

  return value;
}

interface CliInput {
  readonly mode: Option.Option<RuntimeMode>;
  readonly port: Option.Option<number>;
  readonly host: Option.Option<string>;
  readonly qooqiHome: Option.Option<string>;
  readonly devUrl: Option.Option<URL>;
  readonly publicUrl: Option.Option<URL>;
  readonly sshForwardPort: Option.Option<number>;
  readonly allowInsecureRemote: BooleanFlagInput;
  readonly noBrowser: BooleanFlagInput;
  readonly authToken: Option.Option<string>;
  readonly autoBootstrapProjectFromCwd: BooleanFlagInput;
  readonly logProviderEvents: BooleanFlagInput;
  readonly logWebSocketEvents: BooleanFlagInput;
}

/**
 * CliConfigShape - Startup helpers required while building server layers.
 */
export interface CliConfigShape {
  /**
   * Current process working directory.
   */
  readonly cwd: string;

  /**
   * Apply OS-specific PATH normalization.
   */
  readonly fixPath: Effect.Effect<void>;

  /**
   * Resolve static web asset directory for server mode.
   */
  readonly resolveStaticDir: Effect.Effect<string | undefined>;
}

/**
 * CliConfig - Service tag for startup CLI/runtime helpers.
 */
export class CliConfig extends ServiceMap.Service<CliConfig, CliConfigShape>()(
  "qooqi/main/CliConfig",
) {
  static readonly layer = Layer.effect(
    CliConfig,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return {
        cwd: process.cwd(),
        fixPath: Effect.sync(fixPath),
        resolveStaticDir: resolveStaticDir().pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      } satisfies CliConfigShape;
    }),
  );
}

const CliEnvConfig = Config.all({
  mode: Config.string("QOOQI_MODE").pipe(
    Config.option,
    Config.map(
      Option.match<RuntimeMode, string>({
        onNone: () => "web",
        onSome: (value) => (value === "desktop" ? "desktop" : "web"),
      }),
    ),
  ),
  port: Config.port("QOOQI_PORT").pipe(Config.option, Config.map(Option.getOrUndefined)),
  host: Config.string("QOOQI_HOST").pipe(Config.option, Config.map(Option.getOrUndefined)),
  qooqiHome: Config.string("QOOQI_HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
  devUrl: Config.url("VITE_DEV_SERVER_URL").pipe(Config.option, Config.map(Option.getOrUndefined)),
  publicUrl: Config.url("QOOQI_PUBLIC_URL").pipe(Config.option, Config.map(Option.getOrUndefined)),
  sshForwardPort: Config.port("QOOQI_SSH_FORWARD_PORT").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  allowInsecureRemote: optionalBooleanEnvironmentConfig("QOOQI_ALLOW_INSECURE_REMOTE"),
  noBrowser: optionalBooleanEnvironmentConfig("QOOQI_NO_BROWSER"),
  remoteBillingPolicyRequired: optionalBooleanEnvironmentConfig(
    "QOOQI_REMOTE_BILLING_POLICY_REQUIRED",
  ),
  authToken: Config.string("QOOQI_AUTH_TOKEN").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  desktopShutdownToken: Config.string("QOOQI_DESKTOP_SHUTDOWN_TOKEN").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  migrationDivergenceConsent: Config.string(MIGRATION_DIVERGENCE_CONSENT_ENV).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  migrationRuntimeSourceDigest: Config.string(MIGRATION_RUNTIME_SOURCE_DIGEST_ENV).pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  autoBootstrapProjectFromCwd: optionalBooleanEnvironmentConfig(
    "QOOQI_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
  ),
  trashDir: Config.string("QOOQI_TRASH_DIR").pipe(Config.option, Config.map(Option.getOrUndefined)),
  logProviderEvents: optionalBooleanEnvironmentConfig("QOOQI_LOG_PROVIDER_EVENTS"),
  logWebSocketEvents: optionalBooleanEnvironmentConfig("QOOQI_LOG_WS_EVENTS"),
});

const ServerConfigLive = (input: CliInput) =>
  Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const cliConfig = yield* CliConfig;
      const { findAvailablePort } = yield* NetService;
      const env = yield* CliEnvConfig.asEffect().pipe(
        Effect.mapError(
          (cause) =>
            new StartupError({ message: "Failed to read environment configuration", cause }),
        ),
      );
      const liveProcessDesktopShutdownToken = yield* Effect.sync(() =>
        consumeProcessEnvironmentValue(DESKTOP_SHUTDOWN_TOKEN_ENV_KEY),
      );
      const liveProcessMigrationConsent = yield* Effect.sync(() =>
        consumeProcessEnvironmentValue(MIGRATION_DIVERGENCE_CONSENT_ENV),
      );
      const liveProcessMigrationSourceDigest = yield* Effect.sync(() =>
        consumeProcessEnvironmentValue(MIGRATION_RUNTIME_SOURCE_DIGEST_ENV),
      );

      const launcherMigrationSourceDigest =
        env.migrationRuntimeSourceDigest ?? liveProcessMigrationSourceDigest;
      yield* Effect.try({
        try: () =>
          verifyMigrationRuntimeIdentity({
            cwd: cliConfig.cwd,
            embeddedDigest: embeddedMigrationRuntimeSourceDigest(),
            launcherDigest: launcherMigrationSourceDigest,
          }),
        catch: (cause) =>
          new StartupError({
            message:
              cause instanceof Error
                ? `${cause.name}: ${cause.message}`
                : "Migration bundle check failed",
            cause,
          }),
      });

      const mode = Option.getOrElse(input.mode, () => env.mode);

      const port = yield* Option.match(input.port, {
        onSome: (value) => Effect.succeed(value),
        onNone: () => {
          if (env.port) {
            return Effect.succeed(env.port);
          }
          if (mode === "desktop") {
            return Effect.succeed(DEFAULT_PORT);
          }
          return findAvailablePort(DEFAULT_PORT);
        },
      });

      const devUrl = Option.getOrElse(input.devUrl, () => env.devUrl);
      const configuredPublicUrl = Option.getOrUndefined(input.publicUrl) ?? env.publicUrl;
      const publicUrl = configuredPublicUrl
        ? (normalizeHttpsPublicOrigin(configuredPublicUrl) ?? undefined)
        : undefined;
      if (configuredPublicUrl && publicUrl === undefined) {
        return yield* new StartupError({
          message:
            "QOOQI_PUBLIC_URL/--public-url must be an HTTPS root origin without credentials, path, query, or fragment (for example https://qooqi.example.com).",
        });
      }
      const allowInsecureRemote = resolveBooleanConfig(
        input.allowInsecureRemote,
        env.allowInsecureRemote,
        false,
      );
      const configuredHome = Option.getOrUndefined(input.qooqiHome) ?? env.qooqiHome;
      const baseDir = yield* resolveBaseDir(configuredHome);
      const userHomeDir = OS.homedir();
      const derivedPaths = yield* deriveServerPaths(baseDir, devUrl);
      yield* Effect.try({
        try: () => preparePrivateServerPaths(derivedPaths),
        catch: (cause) =>
          new StartupError({ message: "Failed to secure Qooqi's local state directory", cause }),
      });
      const noBrowser = resolveBooleanConfig(input.noBrowser, env.noBrowser, mode === "desktop");
      const authToken = Option.getOrUndefined(input.authToken) ?? env.authToken;
      const sshForwardPort = Option.getOrUndefined(input.sshForwardPort) ?? env.sshForwardPort;
      const desktopShutdownToken = env.desktopShutdownToken ?? liveProcessDesktopShutdownToken;
      const migrationDivergenceConsent =
        env.migrationDivergenceConsent ?? liveProcessMigrationConsent;
      const autoBootstrapProjectFromCwd = resolveBooleanConfig(
        input.autoBootstrapProjectFromCwd,
        env.autoBootstrapProjectFromCwd,
        mode === "web",
      );
      // Provider event NDJSON logging is helpful for debugging, but it is too
      // expensive to keep enabled on the streaming hot path by default.
      const logProviderEvents = resolveBooleanConfig(
        input.logProviderEvents,
        env.logProviderEvents,
        false,
      );
      // Keep websocket payload logging opt-in in dev. Terminal/TUI traffic is
      // high-volume enough that automatic logging adds noticeable CPU and I/O.
      const logWebSocketEvents = resolveBooleanConfig(
        input.logWebSocketEvents,
        env.logWebSocketEvents,
        false,
      );
      const staticDir = devUrl ? undefined : yield* cliConfig.resolveStaticDir;
      // Omitting Node's host listens on an unspecified address, which exposes
      // the server beyond the local machine on common platforms. Keep every
      // mode loopback-only unless remote access is explicit and authenticated.
      const host = Option.getOrUndefined(input.host) ?? env.host ?? "127.0.0.1";
      const remotePolicyError = remoteAccessPolicyError({
        host,
        authToken,
        devUrl,
        publicUrl,
        allowInsecureRemote,
      });
      if (remotePolicyError) {
        return yield* new StartupError({
          message: remotePolicyError,
        });
      }

      const { homeDir, chatWorkspaceRoot, studioWorkspaceRoot, groupsWorkspaceRoot } =
        yield* resolveCanonicalWorkspaceRoots({ homeDir: userHomeDir });

      const config: ServerConfigShape = {
        mode,
        port,
        cwd: cliConfig.cwd,
        homeDir,
        chatWorkspaceRoot,
        studioWorkspaceRoot,
        groupsWorkspaceRoot,
        host,
        baseDir,
        ...derivedPaths,
        staticDir,
        devUrl,
        publicUrl,
        sshForwardPort,
        allowInsecureRemote,
        noBrowser,
        remoteBillingPolicyRequired: env.remoteBillingPolicyRequired ?? false,
        authToken,
        desktopShutdownToken,
        migrationDivergenceConsent,
        autoBootstrapProjectFromCwd,
        trashDir: env.trashDir,
        logProviderEvents,
        logWebSocketEvents,
      } satisfies ServerConfigShape;

      return config;
    }),
  );

const LayerLive = (input: CliInput) => {
  const { runtimeServicesLayer, providerLayer } = makeServerApplicationLayers();
  const infraLayer = Layer.mergeAll(SqlitePersistence.layerConfig, ServerLoggerLive).pipe(
    Layer.provideMerge(ServerConfigLive(input)),
  );
  const applicationLayer = runtimeServicesLayer.pipe(Layer.provideMerge(providerLayer));
  return Layer.mergeAll(ProviderSessionReaperLive, ProviderRuntimeReconcilerLive).pipe(
    Layer.provideMerge(applicationLayer),
    Layer.provideMerge(infraLayer),
  );
};

export function makeServerStartupLogData(config: ServerConfigShape): Record<string, unknown> {
  const safeConfig: Record<string, unknown> = { ...config };
  delete safeConfig.authToken;
  delete safeConfig.desktopShutdownToken;
  delete safeConfig.migrationDivergenceConsent;
  delete safeConfig.devUrl;

  return {
    ...safeConfig,
    devUrl: config.devUrl?.toString(),
    authEnabled: Boolean(config.authToken),
  };
}

const makeServerProgram = (input: CliInput) =>
  Effect.gen(function* () {
    const cliConfig = yield* CliConfig;
    const { start, stopSignal } = yield* Server;
    const openDeps = yield* Open;
    const serverAuth = yield* ServerAuth;
    const localSessions = yield* SessionCredentialService;
    const serverSettings = yield* ServerSettingsService;
    const remoteSessions = yield* RemoteSessionRegistryService;
    const remoteTrust = yield* RemoteDeviceTrustRepository;
    const authControlPlane = yield* AuthControlPlane;
    yield* cliConfig.fixPath;

    const config = yield* ServerConfig;
    const accountStateDir = accountStateDirectory(config.baseDir, config.devUrl);
    const billingAuthority =
      resolveConfiguredAccountUrl({ env: process.env }) ?? DEFAULT_ACCOUNT_URL;
    const sshCapabilityFile = process.env.QOOQI_SSH_CAPABILITY_FILE?.trim();
    const trustedSshIngress =
      process.env.QOOQI_SSH_TRUSTED_HOST === "1" &&
      sshCapabilityFile &&
      config.sshForwardPort !== undefined
        ? { port: config.sshForwardPort, capabilityFile: sshCapabilityFile }
        : undefined;
    const shouldStartRemoteBillingPolicy =
      config.remoteBillingPolicyRequired === true ||
      (!trustedSshIngress && !remoteConnectionsUnavailableReason(config.stateDir));
    // Qooqi Pro (the design canvas): restore the last confirmation for the signed-in account
    // from disk before serving it, then re-check the subscription in the background.
    const proEntitlement = createProEntitlementMonitor({
      stateDir: accountStateDir,
      ...accountProBillingSource({ baseDir: config.baseDir, devUrl: config.devUrl }),
    });
    // Restore billing policy and Pro entitlement concurrently before opening HTTP;
    // keep the account hint applied before startRemoteBillingPolicy starts polling.
    const [policy] = yield* Effect.promise(() =>
      Promise.all([
        (async () => {
          const storedAccount = await readAccountFile(accountStateDir);
          remoteSessions.setRemoteBillingEnforced(
            storedAccount?.remoteBillingPolicy?.apiIssuer === accountApiIssuer(billingAuthority) &&
              storedAccount.remoteBillingPolicy.enforced === true,
          );
          if (!shouldStartRemoteBillingPolicy) return null;
          return startRemoteBillingPolicy({
            stateDir: accountStateDir,
            accountUrl: billingAuthority,
            required: config.remoteBillingPolicyRequired === true,
            remoteSessions,
            // Without an auth token, a loopback server lets each local request in
            // only while the policy is off (isLegacyTokenAuthorized), so it keeps polling.
            pollWhileIdle: !config.authToken && isLoopbackHost(config.host) && !config.publicUrl,
          });
        })(),
        proEntitlement.start(),
      ]),
    );
    if (policy) {
      yield* Effect.addFinalizer(() => Effect.promise(() => policy.stop()));
    }
    registerProEntitlement(proEntitlement);
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        registerProEntitlement(undefined);
        await proEntitlement.stop();
      }),
    );
    yield* Effect.sync(() => startServerMemoryDiagnostics({ mode: config.mode }));
    // Usage snapshots read local archives, and live usage reads call the provider, in
    // promises that no request owns. Stop them on shutdown, and refuse new ones from then
    // on, so they do not hold the process open after the server has closed.
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        resumeProviderUsageScans();
        resumeProviderUsageReads();
      }),
      () =>
        Effect.sync(() => {
          stopProviderUsageScans();
          stopProviderUsageReads();
        }),
    );

    if (!config.devUrl && !config.staticDir) {
      yield* Effect.logWarning(
        "web bundle missing and no VITE_DEV_SERVER_URL; web UI unavailable",
        {
          hint: "Run `bun run --cwd apps/web build` or set VITE_DEV_SERVER_URL for dev mode.",
        },
      );
    }

    yield* start;
    if (trustedSshIngress) {
      // A desktop-managed SSH host trusts SSH and never links to the account (ADR 0017).
      const { environmentId } = yield* (yield* ServerEnvironment).getDescriptor;
      const stopSshIngress = yield* Effect.tryPromise(() =>
        startSshTrustedIngress({
          ...trustedSshIngress,
          environmentId,
          listeningPort: config.port,
          localSessions,
          remoteSessions,
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(stopSshIngress));
    } else if (!remoteConnectionsUnavailableReason(config.stateDir)) {
      // Follows the credentials file for the server's lifetime: signing in and
      // linking this machine starts managed remote connectivity, and unlinking
      // stops it, with no restart in between.
      const outboundConnections = yield* HostConnectionRegistryService;
      const stopAccountObserver = observeControllerAccount(
        outboundConnections,
        accountStateDirectory(config.baseDir, config.devUrl),
      );
      yield* Effect.addFinalizer(() => Effect.sync(stopAccountObserver));
      const hostConnectivity = yield* Effect.tryPromise(() =>
        superviseHostConnectivity({
          baseDir: accountStateDirectory(config.baseDir, config.devUrl),
          tlsIdentityPath: remoteTlsIdentityPath(config.secretsDir),
          start: () =>
            startHostConnectivity({
              config,
              listeningPort: config.port,
              localSessions,
              remoteSessions,
              remoteTrust,
              authControlPlane,
            }),
          log: (message, detail) => console.warn(`[qooqi] ${message}`, detail ?? ""),
        }),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Host connectivity supervisor did not start.", {
            cause: String(cause),
          }).pipe(
            Effect.as({
              reconcile: () => Promise.resolve(),
              wakeAfterRefusal: () => {},
              stop: async () => {},
            }),
          ),
        ),
      );
      // A billing read showing remote access granted lets a refused host retry its start.
      registerRemoteAccessGrantedWake(hostConnectivity.wakeAfterRefusal);
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => {
          registerRemoteAccessGrantedWake(undefined);
          return hostConnectivity.stop();
        }),
      );
    }

    const localUrl = `http://localhost:${config.port}`;
    const bindUrl =
      config.host && !isWildcardHost(config.host)
        ? `http://${formatHostForUrl(config.host)}:${config.port}`
        : localUrl;
    const pairingBaseUrl = config.publicUrl?.origin ?? bindUrl;
    const startupPairingUrl =
      config.publicUrl || !isLoopbackHost(config.host)
        ? yield* serverAuth.issueStartupPairingUrl(pairingBaseUrl).pipe(
            Effect.mapError(
              (cause) =>
                new StartupError({
                  message: "Failed to create the remote-access startup pairing link.",
                  cause,
                }),
            ),
          )
        : undefined;

    const orchestrationEngine = yield* OrchestrationEngineService;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        startIdleHeapCompaction({
          mode: config.mode,
          hasActiveWork: () => {
            const { threads } = Effect.runSync(orchestrationEngine.getReadModel());
            return threads.some(
              (thread) =>
                threadHasInFlightTurn(thread) ||
                thread.messages.some((message) => message.streaming),
            );
          },
        }),
      ),
      (stop) => Effect.sync(() => stop?.()),
    );
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    // Start the retention loop after the server is live so startup can serve
    // existing history first, then hide inactive threads from the app in the background.
    yield* startThreadRetentionJob(orchestrationEngine, projectionSnapshotQuery);
    // When an agent's turn ends, its canvas activity (the "agent working" outline and layer
    // markers) is cleared. Clearing writes nothing, so it runs with or without Qooqi Pro.
    yield* Effect.forkChild(
      Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
        const threadId = canvasTurnEndedThread(event);
        return threadId
          ? Effect.sync(() => endCanvasAgentTurn(config.stateDir, threadId))
          : Effect.void;
      }),
    );
    if (isServerBetaFeatureEnabled(ACCOUNT_INBOX_BETA_FEATURE)) {
      const inboxReporter = createAccountInboxReporter({
        sql: yield* SqlClient.SqlClient,
        recapQuery: yield* RecapStatsQuery,
        baseDir: config.baseDir,
        ...(config.devUrl ? { devUrl: config.devUrl } : {}),
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => inboxReporter.stop()));
    }
    if (accountLiveActivityEnabled(config.stateDir)) {
      const activityReporter = createAccountLiveActivityReporter({
        sql: yield* SqlClient.SqlClient,
        baseDir: config.baseDir,
        stateDir: config.stateDir,
        hostIdentityPath: config.hostIdentityPath,
        completionPreviewTrust: {
          remoteTrust,
          tlsIdentityPath: remoteTlsIdentityPath(config.secretsDir),
        },
        remoteSessions: {
          open: () => remoteSessions.size > 0,
          onOpened: (listener) => remoteSessions.onRemoteConnectionOpened(listener),
        },
        ...(config.devUrl ? { devUrl: config.devUrl } : {}),
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => activityReporter.stop()));
    }
    // Event-driven account usage sync: every committed usage-relevant domain
    // event nudges the reporter, which debounces, recomputes recent per-minute
    // buckets from the local projections, and pushes absolute values to the
    // account. Best-effort and fully inert while signed out — like the host
    // registration above, it must never delay or fail a boot.
    if (!accountProfileSyncUnavailableReason()) {
      const usageReporterSql = yield* SqlClient.SqlClient;
      const accountUsageReporter = createAccountUsageReporter({
        sql: usageReporterSql,
        baseDir: config.baseDir,
        ...(config.devUrl ? { devUrl: config.devUrl } : {}),
      });
      registerAccountUsageReporterNudge(() => void accountUsageReporter.flushNow());
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          registerAccountUsageReporterNudge(undefined);
          accountUsageReporter.stop();
        }),
      );
      yield* Effect.forkChild(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) =>
          isAccountUsageRelevantEventType(event.type)
            ? Effect.sync(() => accountUsageReporter.notifyActivity())
            : Effect.void,
        ),
      );
    }
    yield* startHostUsageSnapshotJob(config.baseDir);
    // Remote only: anonymous 24h health counts for diagnostics. The desktop
    // relays them only while sharing is on; failures never break startup.
    if (process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV] === QOOQI_REMOTE_BUNDLE_ID) {
      yield* startBetaUsageSnapshotJob(config.baseDir);
    }
    // Optional Claude OAuth keepalive. Disabled by default because it touches
    // Claude Code auth data in the background; users can opt in with
    // QOOQI_CLAUDE_KEEPALIVE=1.
    const claudeKeepalive = createClaudeCredentialKeepaliveController({
      homeDir: config.homeDir,
      log: (message) => Effect.runFork(Effect.logInfo(message)),
    });
    const reconcileClaudeKeepalive = (settings: ServerSettings) =>
      Effect.promise(async () =>
        claudeKeepalive.reconcile(
          await claudeCredentialKeepaliveTargets(settings, {
            homeDir: config.homeDir,
            stateDir: config.stateDir,
          }),
        ),
      );
    // Attach before reading the initial snapshot. The settings PubSub does not
    // replay, so reading first could miss a disable/path update in the small
    // window before the stream consumer subscribes.
    const claudeKeepaliveSettingsChanges = yield* withoutNewThreadDefaultsOnlyChanges(
      serverSettings.streamChanges,
    ).pipe(Stream.toQueue({ capacity: 16, strategy: "sliding" }));
    yield* reconcileClaudeKeepalive(yield* serverSettings.getSettings);
    yield* Stream.fromQueue(claudeKeepaliveSettingsChanges).pipe(
      Stream.runForEach(reconcileClaudeKeepalive),
      Effect.ensuring(Effect.promise(() => claudeKeepalive.stop())),
      Effect.forkChild,
    );

    yield* Effect.logInfo("Qooqi running", makeServerStartupLogData(config));
    if (startupPairingUrl) {
      if (config.allowInsecureRemote && !config.publicUrl) {
        yield* Effect.logWarning(
          "INSECURE REMOTE ACCESS ENABLED: credentials and session traffic are unencrypted",
          {
            pairingUrl: startupPairingUrl,
            hint: "Use only on a trusted LAN. Configure QOOQI_PUBLIC_URL behind HTTPS for protected remote access.",
          },
        );
      }
      yield* Effect.logInfo(
        config.publicUrl
          ? "Remote access requires an authenticated owner session"
          : "Insecure remote pairing link created",
        {
          pairingUrl: startupPairingUrl,
          hint:
            isWildcardHost(config.host) && !config.publicUrl
              ? "Replace localhost in this one-time URL with the server's reachable hostname or IP."
              : "Open this one-time URL to establish the first owner session.",
        },
      );
    }

    if (!config.noBrowser) {
      const target = startupPairingUrl ?? config.devUrl?.toString() ?? bindUrl;
      yield* openDeps.openBrowser(target).pipe(
        Effect.catch(() =>
          Effect.logInfo("browser auto-open unavailable", {
            hint: `Open ${target} in your browser.`,
          }),
        ),
      );
    }

    return yield* stopSignal;
  }).pipe(Effect.scoped, Effect.provide(LayerLive(input)));

/**
 * These flags mirrors the environment variables and the config shape.
 */

const modeFlag = Flag.choice("mode", ["web", "desktop"]).pipe(
  Flag.withDescription("Runtime mode. `desktop` keeps loopback defaults unless overridden."),
  Flag.optional,
);
const portFlag = Flag.integer("port").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  Flag.withDescription("Port for the HTTP/WebSocket server."),
  Flag.optional,
);
const hostFlag = Flag.string("host").pipe(
  Flag.withDescription("Host/interface to bind (for example 127.0.0.1, 0.0.0.0, or a Tailnet IP)."),
  Flag.optional,
);
const qooqiHomeFlag = Flag.string("home-dir").pipe(
  Flag.withDescription("Base directory for all Qooqi data (equivalent to QOOQI_HOME)."),
  Flag.optional,
);
const devUrlFlag = Flag.string("dev-url").pipe(
  Flag.withSchema(Schema.URLFromString),
  Flag.withDescription("Dev web URL to proxy/redirect to (equivalent to VITE_DEV_SERVER_URL)."),
  Flag.optional,
);
const publicUrlFlag = Flag.string("public-url").pipe(
  Flag.withSchema(Schema.URLFromString),
  Flag.withDescription(
    "HTTPS public root origin provided by a TLS-terminating reverse proxy (equivalent to QOOQI_PUBLIC_URL).",
  ),
  Flag.optional,
);
const sshForwardPortFlag = Flag.integer("ssh-forward-port").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  Flag.withDescription(
    "Loopback-only credential-gated WebSocket port for SSH forwarding (equivalent to QOOQI_SSH_FORWARD_PORT).",
  ),
  Flag.optional,
);
const allowInsecureRemoteFlag = optionalBooleanFlag("allow-insecure-remote", {
  description:
    "Explicitly allow unencrypted authenticated remote access on a trusted LAN (equivalent to QOOQI_ALLOW_INSECURE_REMOTE).",
});
const noBrowserFlag = optionalBooleanFlag("no-browser", {
  description: "Disable automatic browser opening.",
  negativeName: "browser",
  negativeDescription: "Enable automatic browser opening.",
});
const authTokenFlag = Flag.string("auth-token").pipe(
  Flag.withDescription("Auth token required for WebSocket connections."),
  Flag.withAlias("token"),
  Flag.optional,
);
const autoBootstrapProjectFromCwdFlag = optionalBooleanFlag("auto-bootstrap-project-from-cwd", {
  description: "Create a project for the current working directory on startup when missing.",
});
const logProviderEventsFlag = optionalBooleanFlag("log-provider-events", {
  description:
    "Emit native/canonical provider NDJSON logs for debugging (equivalent to QOOQI_LOG_PROVIDER_EVENTS).",
});
const logWebSocketEventsFlag = optionalBooleanFlag("log-websocket-events", {
  description:
    "Emit server-side logs for outbound WebSocket push traffic (equivalent to QOOQI_LOG_WS_EVENTS).",
  aliases: ["log-ws-events"],
});

const mcpIntegrationFlag = Flag.string("integration").pipe(
  Flag.withDescription(
    "Paired integration id to serve (required only when more than one is stored).",
  ),
  Flag.optional,
);

// Base `qooqi` command defined before the MCP subcommands so they can yield
// its parsed input (notably `--home-dir` / `qooqiHome`) via Effect's command
// context. This avoids a duplicate `--home-dir` flag between the root command
// and its MCP subcommands, which the Effect CLI assigns to the parent and
// leaves the subcommand flag unset.
const baseServerCommand = Command.make("qooqi", {
  mode: modeFlag,
  port: portFlag,
  host: hostFlag,
  qooqiHome: qooqiHomeFlag,
  devUrl: devUrlFlag,
  publicUrl: publicUrlFlag,
  sshForwardPort: sshForwardPortFlag,
  allowInsecureRemote: allowInsecureRemoteFlag,
  noBrowser: noBrowserFlag,
  authToken: authTokenFlag,
  autoBootstrapProjectFromCwd: autoBootstrapProjectFromCwdFlag,
  logProviderEvents: logProviderEventsFlag,
  logWebSocketEvents: logWebSocketEventsFlag,
}).pipe(Command.withDescription("Run the Qooqi server."));

const mcpServeCommand = Command.make(
  "serve",
  { integration: mcpIntegrationFlag },
  ({ integration }) =>
    Effect.gen(function* () {
      const parent = yield* baseServerCommand;
      const baseDir = resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome));
      yield* Effect.tryPromise({
        try: async () => {
          const { serveExternalMcpStdio } = await import("./cliSubcommandsRuntime");
          return serveExternalMcpStdio({
            baseDir,
            ...(Option.isSome(integration) ? { integrationId: integration.value } : {}),
          });
        },
        catch: (cause) =>
          new StartupError({ message: "External MCP stdio bridge stopped.", cause }),
      });
    }),
).pipe(
  Command.withDescription(
    "Serve the paired Qooqi external MCP integration over stdio for Codex, Claude, and other MCP clients.",
  ),
);

const mcpPairCommand = Command.make(
  "pair",
  {
    code: Flag.string("code").pipe(
      Flag.withDescription("Short-lived pairing code issued by Qooqi Settings."),
    ),
  },
  ({ code }) =>
    Effect.gen(function* () {
      const parent = yield* baseServerCommand;
      const baseDir = resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome));
      const { paired, commandText } = yield* Effect.tryPromise({
        try: async () => {
          const { pairExternalMcpClient, externalMcpLauncher, externalMcpShellCommand } =
            await import("./cliSubcommandsRuntime");
          const pairedResult = await pairExternalMcpClient({
            baseDir,
            pairingCode: code,
          });
          return {
            paired: pairedResult,
            commandText: externalMcpShellCommand(
              externalMcpLauncher([
                "mcp",
                "serve",
                "--integration",
                pairedResult.paired.integrationId,
                "--home-dir",
                baseDir,
              ]),
            ),
          };
        },
        catch: (cause) => new StartupError({ message: "External MCP pairing failed.", cause }),
      });
      process.stdout.write(
        `Paired Qooqi external MCP integration "${paired.paired.name}".\nCredential stored privately at ${paired.storePath}.\nConfigure the MCP client command as: ${commandText}\n`,
      );
      if (process.platform === "win32") {
        process.stdout.write(
          "Windows note: Qooqi stores this credential under your user profile, but Windows does not expose POSIX 0600 permission checks. Protect the profile and its Qooqi data directory.\n",
        );
      }
    }),
).pipe(Command.withDescription("Pair this CLI with a user-approved Qooqi MCP integration."));

const serverStatusCommand = Command.make(
  "status",
  {
    url: Flag.string("url").pipe(
      Flag.withDescription("Qooqi server base URL to probe."),
      Flag.optional,
    ),
    json: Flag.boolean("json").pipe(
      Flag.withDescription("Print machine-readable JSON."),
      Flag.withDefault(false),
    ),
  },
  ({ url, json }) =>
    Effect.gen(function* () {
      const parent = yield* baseServerCommand;
      const { result, formatQooqiServerStatus } = yield* Effect.promise(async () => {
        const {
          discoverServerRuntime,
          fetchQooqiServerStatus,
          formatQooqiServerStatus: formatStatus,
          verifyServerRuntime,
        } = await import("./cliSubcommandsRuntime");
        const discovered = Option.isSome(url)
          ? { url: url.value }
          : await (async () => {
              const baseDir = resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome));
              try {
                const runtime = await discoverServerRuntime(baseDir);
                return { url: runtime.state.origin, runtime };
              } catch (cause) {
                return {
                  error:
                    cause instanceof Error
                      ? cause.message
                      : "Failed to discover a running Qooqi server.",
                };
              }
            })();
        const statusResult =
          "error" in discovered
            ? {
                reachable: false as const,
                ready: false as const,
                url: "[undiscovered]",
                error: discovered.error,
              }
            : await (async () => {
                try {
                  if ("runtime" in discovered) {
                    await verifyServerRuntime(discovered.runtime, globalThis.fetch);
                  }
                  return await fetchQooqiServerStatus({ url: discovered.url });
                } catch (cause) {
                  return {
                    reachable: false as const,
                    ready: false as const,
                    url: discovered.url,
                    error:
                      cause instanceof Error
                        ? cause.message
                        : "Failed to verify the discovered Qooqi server.",
                  };
                }
              })();
        return { result: statusResult, formatQooqiServerStatus: formatStatus };
      });
      process.stdout.write(
        json ? `${JSON.stringify(result, null, 2)}\n` : `${formatQooqiServerStatus(result)}\n`,
      );
      if (!result.ready) {
        process.exitCode = 1;
      }
    }),
).pipe(Command.withDescription("Check whether a Qooqi server is reachable and ready."));

const serverToolsCommand = Command.make("server").pipe(
  Command.withDescription("Inspect and manage a running Qooqi server."),
  Command.withSubcommands([serverStatusCommand]),
);

const mcpCommand = Command.make("mcp").pipe(
  Command.withDescription("Manage Qooqi's loopback external MCP bridge."),
  Command.withSubcommands([mcpServeCommand, mcpPairCommand]),
);

const accountUrlFlag = Flag.string("account-url").pipe(
  Flag.withDescription(`Qooqi account server to talk to (overrides ${ACCOUNT_URL_ENV_NAME}).`),
  Flag.optional,
);

const requireAccountUrl = (flag: Option.Option<string>) =>
  Effect.gen(function* () {
    const accountUrl = resolveAccountUrl({ flag: Option.getOrUndefined(flag) });
    if (!accountUrl) {
      return yield* new StartupError({
        message: `Account features are not configured — set ${ACCOUNT_URL_ENV_NAME} or pass --account-url.`,
      });
    }
    return accountUrl;
  });

// `--account-url` lives only on the base `auth` command: the Effect CLI rejects
// a flag declared on both a parent and its subcommand, so `logout` reads the
// parsed value out of the parent's context (same shape as `--home-dir` above).
const baseAuthCommand = Command.make("auth", {
  accountUrl: accountUrlFlag,
  deviceCode: Flag.boolean("device-code").pipe(
    Flag.withDescription("Link a headless host using a browser approval code."),
  ),
}).pipe(Command.withDescription("Link this machine as an account host."));

const authLogoutCommand = Command.make("logout", {}, () =>
  Effect.gen(function* () {
    const root = yield* baseServerCommand;
    const baseDir = resolveExternalMcpBaseDir(Option.getOrUndefined(root.qooqiHome));
    // No `--account-url` gate: logout uses the URL stored at login, so it must
    // keep working after the ambient env var is unset.
    yield* Effect.tryPromise({
      try: () => runAuthLogout({ baseDir }),
      catch: (cause) => new StartupError({ message: "Sign-out failed.", cause }),
    });
  }),
).pipe(
  Command.withDescription(
    "Sign this machine out, deregistering the host and deleting credentials.",
  ),
);

const authCommand = baseAuthCommand.pipe(
  Command.withHandler(({ accountUrl, deviceCode }) =>
    Effect.gen(function* () {
      const root = yield* baseServerCommand;
      const baseDir = resolveExternalMcpBaseDir(Option.getOrUndefined(root.qooqiHome));
      if (deviceCode) {
        const resolved = yield* requireAccountUrl(accountUrl);
        yield* Effect.tryPromise({
          try: () =>
            runDeviceCodeHostLink({
              accountUrl: resolved,
              baseDir,
              ...(Option.isSome(root.devUrl) ? { devUrl: root.devUrl.value } : {}),
            }),
          catch: (cause) => new StartupError({ message: "Device-code host link failed.", cause }),
        });
        return;
      }
      // Once a session exists, the URL stored at sign-in wins (as refresh,
      // status, and logout already do): the stored tokens belong to THAT
      // service, and a conflicting explicit URL is refused rather than
      // silently sending them elsewhere. Only with no session does the
      // explicit flag/env requirement below apply.
      const sessionUrl = yield* Effect.tryPromise({
        try: () =>
          resolveAuthLoginAccountUrl({
            baseDir,
            explicitUrl: resolveAccountUrl({ flag: Option.getOrUndefined(accountUrl) }),
          }),
        catch: (cause) =>
          new StartupError({
            message: cause instanceof Error ? cause.message : "Host registration failed.",
            cause,
          }),
      });
      const resolved = sessionUrl !== undefined ? sessionUrl : yield* requireAccountUrl(accountUrl);
      yield* Effect.tryPromise({
        try: () =>
          runAuthLogin({
            accountUrl: resolved,
            baseDir,
            ...(Option.isSome(root.devUrl) ? { devUrl: root.devUrl.value } : {}),
          }),
        catch: (cause) => new StartupError({ message: "Host registration failed.", cause }),
      });
    }),
  ),
  Command.withSubcommands([authLogoutCommand]),
);

const statusCommand = Command.make("status", { accountUrl: accountUrlFlag }, ({ accountUrl }) =>
  Effect.gen(function* () {
    const parent = yield* baseServerCommand;
    const baseDir = resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome));
    yield* Effect.tryPromise({
      try: () =>
        runStatus({
          accountUrl: resolveAccountUrl({ flag: Option.getOrUndefined(accountUrl) }),
          baseDir,
          ...(Option.isSome(parent.devUrl) ? { devUrl: parent.devUrl.value } : {}),
        }),
      catch: (cause) => new StartupError({ message: "Failed to read account status.", cause }),
    });
  }),
).pipe(
  Command.withDescription("Show the signed-in account, this host, and every registered host."),
);

const remoteListCommand = Command.make("list", {}, () =>
  Effect.gen(function* () {
    const parent = yield* baseServerCommand;
    const result = yield* Effect.tryPromise({
      try: async () => {
        const { requestLocalRemoteAccess } = await import("./cliSubcommandsRuntime");
        return requestLocalRemoteAccess(
          resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome)),
          { operation: "list" },
        );
      },
      catch: (cause) =>
        new StartupError({ message: "Could not read remote trust on this host.", cause }),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }),
);
const remoteInviteCommand = Command.make(
  "invite",
  {
    output: Flag.string("output").pipe(
      Flag.withDescription("New private invitation file; transfer it through a trusted channel."),
    ),
  },
  ({ output }) =>
    Effect.gen(function* () {
      const parent = yield* baseServerCommand;
      yield* Effect.tryPromise({
        try: async () => {
          const { requestLocalRemoteAccess, saveRemoteInvitation } =
            await import("./cliSubcommandsRuntime");
          const result = await requestLocalRemoteAccess(
            resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome)),
            { operation: "create-invitation" },
          );
          await saveRemoteInvitation(output, result);
        },
        catch: (cause) =>
          new StartupError({ message: "Could not save the remote invitation.", cause }),
      });
      process.stdout.write(
        "Invitation saved privately. It expires in ten minutes. Confirm the requesting device's exact JKT on this host.\n",
      );
    }),
);
const remoteCodeCommand = Command.make(
  "code",
  {
    noQr: Flag.boolean("no-qr").pipe(
      Flag.withDescription("Print the code and link without drawing a QR code."),
    ),
    noWait: Flag.boolean("no-wait").pipe(
      Flag.withDescription("Exit after printing instead of waiting for a device to use the code."),
    ),
  },
  ({ noQr, noWait }) =>
    Effect.gen(function* () {
      const parent = yield* baseServerCommand;
      const home = Option.getOrUndefined(parent.qooqiHome);
      const baseDir = resolveExternalMcpBaseDir(home);
      yield* Effect.tryPromise({
        try: async () => {
          const { requestLocalRemoteAccess, runRemotePairingCode } =
            await import("./cliSubcommandsRuntime");
          return runRemotePairingCode({
            request: (request) => requestLocalRemoteAccess(baseDir, request),
            write: (text) => process.stdout.write(text),
            commandPrefix: home ? `qooqi --home-dir ${shellQuote(home)}` : "qooqi",
            qr: !noQr && process.stdout.isTTY === true,
            wait: !noWait,
          });
        },
        catch: (cause) =>
          new StartupError({
            message: cause instanceof Error ? cause.message : "Could not create a pairing code.",
            cause,
          }),
      });
    }),
).pipe(
  Command.withDescription(
    "Show a single-use code and QR code that pairs a phone, tablet or computer with this host.",
  ),
);
const remoteApproveCommand = Command.make(
  "approve",
  { inviteId: Flag.string("invite-id"), deviceJkt: Flag.string("device-jkt") },
  ({ inviteId, deviceJkt }) =>
    Effect.gen(function* () {
      const parent = yield* baseServerCommand;
      yield* Effect.tryPromise({
        try: async () => {
          const { requestLocalRemoteAccess } = await import("./cliSubcommandsRuntime");
          return requestLocalRemoteAccess(
            resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome)),
            { operation: "approve", inviteId, deviceJkt },
          );
        },
        catch: (cause) =>
          new StartupError({ message: "Could not approve that invitation and device JKT.", cause }),
      });
      process.stdout.write("Device approved on this host.\n");
    }),
);
const remoteRejectCommand = Command.make(
  "reject",
  { inviteId: Flag.string("invite-id") },
  ({ inviteId }) =>
    Effect.gen(function* () {
      const parent = yield* baseServerCommand;
      yield* Effect.tryPromise({
        try: async () => {
          const { requestLocalRemoteAccess } = await import("./cliSubcommandsRuntime");
          return requestLocalRemoteAccess(
            resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome)),
            { operation: "cancel-invitation", inviteId },
          );
        },
        catch: (cause) =>
          new StartupError({ message: "Could not cancel the remote invitation.", cause }),
      });
      process.stdout.write("Invitation cancelled.\n");
    }),
);
const remoteRevokeCommand = Command.make(
  "revoke",
  {
    deviceJkt: Flag.string("device-jkt").pipe(
      Flag.withDescription("Paired device JKT from `qooqi remote list` to revoke on this host."),
    ),
  },
  ({ deviceJkt }) =>
    Effect.gen(function* () {
      const parent = yield* baseServerCommand;
      const trimmedDeviceJkt = deviceJkt.trim();
      if (trimmedDeviceJkt.length === 0 || trimmedDeviceJkt.length > 128) {
        return yield* new StartupError({
          message: "Invalid --device-jkt: expected a non-empty key thumbprint (1-128 characters).",
        });
      }
      yield* Effect.tryPromise({
        try: async () => {
          const { requestLocalRemoteAccess } = await import("./cliSubcommandsRuntime");
          return requestLocalRemoteAccess(
            resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome)),
            { operation: "revoke-device", deviceJkt: trimmedDeviceJkt },
          );
        },
        catch: (cause) =>
          new StartupError({ message: "Could not revoke that remote device on this host.", cause }),
      });
      process.stdout.write("Device revoked on this host.\n");
    }),
).pipe(Command.withDescription("Revoke a paired remote device's access to this host."));
const remoteHandoffCommand = Command.make(
  "handoff",
  {
    sourceEnvironment: Flag.string("source-environment"),
    sourceThread: Flag.string("source-thread"),
    destinationEnvironment: Flag.string("destination-environment"),
    destinationProject: Flag.string("destination-project"),
    operationId: Flag.string("operation-id").pipe(Flag.optional),
    conversationOnly: Flag.boolean("conversation-only").pipe(Flag.withDefault(false)),
    provider: Flag.string("provider").pipe(Flag.optional),
    model: Flag.string("model").pipe(Flag.optional),
    instance: Flag.string("instance").pipe(Flag.optional),
  },
  (flags) =>
    Effect.gen(function* () {
      const parent = yield* baseServerCommand;
      const provider = Option.getOrUndefined(flags.provider);
      const model = Option.getOrUndefined(flags.model);
      const instanceId = Option.getOrUndefined(flags.instance);
      if (Boolean(provider) !== Boolean(model) || (instanceId && !provider)) {
        return yield* new StartupError({
          message: "Pass --provider and --model together. --instance requires both.",
        });
      }
      const operationId = Option.getOrElse(flags.operationId, randomUUID);
      const request = yield* Schema.decodeUnknownEffect(RemoteThreadHandoffInput)({
        operationId,
        mode: flags.conversationOnly ? "conversation" : "workspace",
        source: { environmentId: flags.sourceEnvironment, threadId: flags.sourceThread },
        destination: {
          environmentId: flags.destinationEnvironment,
          projectId: flags.destinationProject,
          ...(provider && model
            ? { model: { provider, model, ...(instanceId ? { instanceId } : {}) } }
            : {}),
        },
      }).pipe(
        Effect.mapError(
          (cause) => new StartupError({ message: "Invalid handoff arguments.", cause }),
        ),
      );
      process.stderr.write(
        `Handoff operation ID: ${operationId}\nReuse --operation-id with the same arguments if no confirmation arrives.\n`,
      );
      const result = yield* Effect.tryPromise({
        try: async () => {
          const { requestLocalThreadHandoff } = await import("./cliSubcommandsRuntime");
          return requestLocalThreadHandoff(
            resolveExternalMcpBaseDir(Option.getOrUndefined(parent.qooqiHome)),
            request,
          );
        },
        catch: (cause) =>
          new StartupError({
            message: cause instanceof Error ? cause.message : "Conversation handoff failed.",
          }),
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }),
).pipe(
  Command.withDescription(
    "Continue a settled conversation and its Git workspace on another connected computer.",
  ),
);

const remoteCommand = Command.make("remote").pipe(
  Command.withDescription(
    "Manage owner-approved remote access on this computer (qualified Node 24 builds only).",
  ),
  Command.withSubcommands([
    remoteListCommand,
    remoteCodeCommand,
    remoteInviteCommand,
    remoteApproveCommand,
    remoteRejectCommand,
    remoteRevokeCommand,
    remoteHandoffCommand,
  ]),
);

const serverCommand = baseServerCommand.pipe(
  Command.withHandler((input) => makeServerProgram(input)),
  Command.withSubcommands([
    serverToolsCommand,
    mcpCommand,
    authCommand,
    statusCommand,
    remoteCommand,
  ]),
);

export const qooqiCli = serverCommand;
