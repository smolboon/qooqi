import { Effect, Layer, Stream } from "effect";

import { AgentGatewayCredentialsWithSecretsLive } from "../agentGateway/Layers/AgentGatewayCredentials";
import { ServerSecretStoreLive } from "../auth/Layers/ServerSecretStore";
import { resolveCodexImportHome } from "../codexHomePaths";
import { ServerConfig } from "../config";
import { makeMateCoordinatorLookup } from "../persistence/Layers/MateRepository";
import {
  makeProviderServerPasswordResolver,
  ProviderCredentials,
  ProviderCredentialsLive,
} from "../providerCredentials";
import { ServerSettingsService } from "../serverSettings";
import { makeEventNdjsonLogger } from "./Layers/EventNdjsonLogger";
import { ProviderAdapterRegistryLive } from "./Layers/ProviderAdapterRegistry";
import { makeRemoteModelCatalog, RemoteModelCatalog } from "./remoteModelCatalog";
import { ProviderHealthLive } from "./Layers/ProviderHealth";
import { ProviderSessionDirectoryLive } from "./Layers/ProviderSessionDirectory";
import { ProviderSessionRuntimeRepositoryLive } from "../persistence/Layers/ProviderSessionRuntime";
import { ProviderRuntimeEventRepositoryLive } from "../persistence/Layers/ProviderRuntimeEvents";

export function makeServerProviderLayer(
  options: {
    readonly agentGatewayCredentialsLayer?: typeof AgentGatewayCredentialsWithSecretsLive;
  } = {},
) {
  return Effect.gen(function* () {
    const {
      makeClaudeAdapterLive,
      makeCodexAdapterLive,
      makeCursorAdapterLive,
      makeDevinAdapterLive,
      makeAntigravityAdapterLive,
      makeDroidAdapterLive,
      makeGrokAdapterLive,
      makeOpenCodeAdapterLive,
      makePiAdapterLive,
      makeOmpAdapterLive,
      ProviderDiscoveryServiceLive,
      makeDurableProviderServiceLive,
    } = yield* Effect.promise(() => import("./providerAdaptersRuntime"));
    const credentials = yield* ProviderCredentials;
    const serverSettings = yield* ServerSettingsService;
    yield* serverSettings.start.pipe(Effect.orDie);
    const changes = yield* serverSettings.subscribeChanges;
    let idleTimeout = (yield* serverSettings.getSettings.pipe(Effect.orDie)).turnIdleTimeout;
    yield* changes.pipe(
      Stream.runForEach((settings) =>
        Effect.sync(() => {
          idleTimeout = settings.turnIdleTimeout;
        }),
      ),
      Effect.forkScoped,
    );
    const watchdogOptions = { readTurnIdleTimeout: () => idleTimeout };

    const resolveProviderServerPassword = makeProviderServerPasswordResolver(credentials);
    const { logProviderEvents, providerEventLogPath, stateDir } = yield* ServerConfig;
    const nativeEventLogger = logProviderEvents
      ? yield* makeEventNdjsonLogger(providerEventLogPath, {
          stream: "native",
        })
      : undefined;
    const canonicalEventLogger = logProviderEvents
      ? yield* makeEventNdjsonLogger(providerEventLogPath, {
          stream: "canonical",
        })
      : undefined;
    const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(ProviderSessionRuntimeRepositoryLive),
    );
    const agentGatewayCredentialsLayer =
      options.agentGatewayCredentialsLayer ?? AgentGatewayCredentialsWithSecretsLive;
    const settingsLayer = Layer.succeed(ServerSettingsService, serverSettings);
    const providerHealthLayer = ProviderHealthLive.pipe(Layer.provide(settingsLayer));
    const timedAdapterOptions = {
      ...watchdogOptions,
      ...(nativeEventLogger ? { nativeEventLogger } : {}),
    };
    const adaptersLayer = Layer.mergeAll(
      makeCodexAdapterLive(timedAdapterOptions),
      makeClaudeAdapterLive(nativeEventLogger ? { nativeEventLogger } : undefined).pipe(
        Layer.provide(providerHealthLayer),
      ),
      makeCursorAdapterLive({}, timedAdapterOptions),
      makeDevinAdapterLive({}, timedAdapterOptions),
      makeAntigravityAdapterLive(watchdogOptions),
      makeGrokAdapterLive({}, timedAdapterOptions),
      makeDroidAdapterLive({}, timedAdapterOptions),
      makeOpenCodeAdapterLive({
        ...(nativeEventLogger ? { nativeEventLogger } : {}),
        resolveServerPassword: resolveProviderServerPassword,
      }),
      makePiAdapterLive(nativeEventLogger ? { nativeEventLogger } : undefined),
      makeOmpAdapterLive({}, timedAdapterOptions),
    ).pipe(Layer.provide(agentGatewayCredentialsLayer));
    const adapterRegistryLayer = ProviderAdapterRegistryLive.pipe(
      Layer.provide(Layer.mergeAll(adaptersLayer, providerSessionDirectoryLayer, settingsLayer)),
    );
    const providerServiceLayer = makeDurableProviderServiceLive({
      codexImportHome: resolveCodexImportHome(stateDir),
      isMateCoordinator: yield* makeMateCoordinatorLookup,
      ...(canonicalEventLogger ? { canonicalEventLogger } : {}),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          adapterRegistryLayer,
          providerSessionDirectoryLayer,
          ProviderRuntimeEventRepositoryLive,
          settingsLayer,
          ServerSecretStoreLive,
        ),
      ),
    );
    const providerDiscoveryLayer = ProviderDiscoveryServiceLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          adapterRegistryLayer,
          providerHealthLayer,
          settingsLayer,
          Layer.effect(
            RemoteModelCatalog,
            Effect.acquireRelease(
              Effect.sync(() => makeRemoteModelCatalog({ stateDir })),
              (catalog) => Effect.promise(catalog.close),
            ),
          ),
        ),
      ),
    );
    return Layer.mergeAll(
      providerServiceLayer,
      providerDiscoveryLayer,
      adapterRegistryLayer,
      providerSessionDirectoryLayer,
    );
  }).pipe(Effect.provide(ProviderCredentialsLive.pipe(Layer.orDie)), Layer.unwrap);
}
