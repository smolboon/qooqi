import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import { type ProviderListCommandsResult, ThreadId } from "@qooqi/contracts";
import { Cause, Effect, Exit } from "effect";

import type { ServerConfig } from "../config.ts";
import { ProviderAdapterRequestError, ProviderAdapterValidationError } from "./Errors.ts";
import {
  buildOpenCodeModelContextLimitMap,
  emptyOpenCodeModelInventory,
  flattenOpenCodeAgents,
  flattenOpenCodeCommands,
  flattenOpenCodeModels,
  isUnsupportedOpenCodeCommandListError,
  mergeOpenCodeCliModelDescriptors,
} from "./OpenCodeDiscovery.ts";
import type { OpenCodeAdapterShape } from "./Services/OpenCodeAdapter.ts";
import { requireIdleForkSource } from "./forkSource.ts";
import {
  buildOpenCodeThreadSnapshot,
  extractResumeCwd,
  extractResumeSessionId,
  type OpenCodeAdapterLiveOptions,
  type OpenCodeCompatibleAdapterConfig,
  type OpenCodeMessageSnapshot,
  type OpenCodeSessionContext,
  openCodeDiscoveryEnvironmentKey,
  replaceModelContextLimits,
  serverPasswordForOpenCodeClient,
} from "./openCodeAdapterHelpers.ts";
import { canUseDefaultOpenCodeServerPassword } from "./openCodeServerPassword.ts";
import { isOpenCodeV2Client } from "./openCodeV2Client.ts";
import {
  type OpenCodeCliModelDescriptor,
  type OpenCodeInventory,
  type OpenCodeRuntimeError,
  type OpenCodeRuntimeShape,
  openCodeRuntimeErrorDetail,
  parseOpenCodeModelSlug,
  runOpenCodeSdk,
} from "./opencodeRuntime.ts";

export interface OpenCodeDiscoveryAndThreadOpsDeps {
  readonly adapterConfig: Pick<
    OpenCodeCompatibleAdapterConfig,
    | "provider"
    | "displayName"
    | "defaultBinaryPath"
    | "providerOptionsKey"
    | "cliSpec"
    | "cliModelSource"
    | "fallbackModelSource"
  >;
  readonly serverConfig: Pick<typeof ServerConfig.Service, "cwd" | "homeDir" | "stateDir">;
  readonly openCodeRuntime: OpenCodeRuntimeShape;
  readonly sessions: ReadonlyMap<ThreadId, OpenCodeSessionContext>;
  readonly ensureAdapterSessionContext: (threadId: ThreadId) => OpenCodeSessionContext;
  readonly toAdapterRequestError: (cause: OpenCodeRuntimeError) => ProviderAdapterRequestError;
  readonly resolveServerPassword?: OpenCodeAdapterLiveOptions["resolveServerPassword"];
}

export function createOpenCodeDiscoveryAndThreadOps(deps: OpenCodeDiscoveryAndThreadOpsDeps) {
  const {
    adapterConfig,
    serverConfig,
    openCodeRuntime,
    sessions,
    ensureAdapterSessionContext,
    toAdapterRequestError,
    resolveServerPassword,
  } = deps;
  const provider = adapterConfig.provider;

  const readThread: OpenCodeAdapterShape["readThread"] = Effect.fn("readThread")(
    function* (threadId) {
      const context = ensureAdapterSessionContext(threadId);
      const messages = yield* runOpenCodeSdk("session.messages", () =>
        context.client.session.messages({
          sessionID: context.openCodeSessionId,
        }),
      ).pipe(Effect.mapError(toAdapterRequestError));

      return buildOpenCodeThreadSnapshot({
        threadId,
        messages: (messages.data ?? []).flatMap((entry) =>
          entry.info.role === "user" || entry.info.role === "assistant"
            ? [
                {
                  info: {
                    id: entry.info.id,
                    role: entry.info.role,
                  },
                  parts: entry.parts,
                } satisfies OpenCodeMessageSnapshot,
              ]
            : [],
        ),
        cwd: context.directory,
      });
    },
  );

  const readExternalThread: NonNullable<OpenCodeAdapterShape["readExternalThread"]> = (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = input.cwd ?? serverConfig.cwd;
        const providerOptions = input.providerOptions?.[adapterConfig.providerOptionsKey];
        const binaryPath = providerOptions?.binaryPath?.trim() || adapterConfig.defaultBinaryPath;
        const serverUrl = providerOptions?.serverUrl?.trim();
        const serverPassword = providerOptions?.serverPassword?.trim();
        const environment = providerOptions?.environment;
        const experimentalWebSockets =
          adapterConfig.providerOptionsKey === "opencode"
            ? input.providerOptions?.opencode?.experimentalWebSockets
            : undefined;
        const server = yield* openCodeRuntime
          .connectToOpenCodeServer({
            binaryPath,
            cliSpec: adapterConfig.cliSpec,
            cwd: directory,
            homeDir: serverConfig.homeDir,
            isolationRootDir: serverConfig.stateDir,
            ...(input.providerInstanceId !== undefined
              ? { instanceId: input.providerInstanceId }
              : {}),
            ...(serverUrl ? { serverUrl } : {}),
            ...(environment !== undefined ? { environment } : {}),
            ...(provider === "opencode" && experimentalWebSockets
              ? { experimentalWebSockets: true }
              : {}),
          })
          .pipe(Effect.mapError(toAdapterRequestError));
        const clientServerPassword = server.external ? serverPassword : server.serverPassword;
        const client = openCodeRuntime.createOpenCodeSdkClient({
          baseUrl: server.url,
          directory,
          cliSpec: adapterConfig.cliSpec,
          ...(clientServerPassword ? { serverPassword: clientServerPassword } : {}),
        });
        const session = yield* runOpenCodeSdk("session.get", () =>
          client.session.get({
            sessionID: input.externalThreadId,
          }),
        ).pipe(Effect.mapError(toAdapterRequestError));
        const messages = yield* runOpenCodeSdk("session.messages", () =>
          client.session.messages({
            sessionID: input.externalThreadId,
          }),
        ).pipe(Effect.mapError(toAdapterRequestError));

        return buildOpenCodeThreadSnapshot({
          threadId: ThreadId.makeUnsafe(input.externalThreadId),
          messages: (messages.data ?? []).flatMap((entry) =>
            entry.info.role === "user" || entry.info.role === "assistant"
              ? [
                  {
                    info: {
                      id: entry.info.id,
                      role: entry.info.role,
                    },
                    parts: entry.parts,
                  } satisfies OpenCodeMessageSnapshot,
                ]
              : [],
          ),
          cwd: session.data?.directory ?? directory,
        });
      }),
    );

  const rollbackThread: OpenCodeAdapterShape["rollbackThread"] = Effect.fn("rollbackThread")(
    function* (threadId, numTurns) {
      const context = ensureAdapterSessionContext(threadId);
      const messages = yield* runOpenCodeSdk("session.messages", () =>
        context.client.session.messages({
          sessionID: context.openCodeSessionId,
        }),
      ).pipe(Effect.mapError(toAdapterRequestError));

      const assistantMessages = (messages.data ?? []).filter(
        (entry) => entry.info.role === "assistant",
      );
      const targetIndex = assistantMessages.length - numTurns - 1;
      // A V2 execution may contain many assistant steps, so rollback counts user turns, including interrupted turns with no assistant message.
      const userMessages = (messages.data ?? []).filter((entry) => entry.info.role === "user");
      const target = isOpenCodeV2Client(context.client)
        ? userMessages[Math.max(0, userMessages.length - numTurns)]
        : targetIndex >= 0
          ? assistantMessages[targetIndex]
          : null;
      yield* runOpenCodeSdk("session.revert", () =>
        context.client.session.revert({
          sessionID: context.openCodeSessionId,
          ...(target ? { messageID: target.info.id } : {}),
        }),
      ).pipe(Effect.mapError(toAdapterRequestError));

      return yield* readThread(threadId);
    },
  );

  const compactThread: NonNullable<OpenCodeAdapterShape["compactThread"]> = (threadId) =>
    Effect.gen(function* () {
      const context = ensureAdapterSessionContext(threadId);
      if (isOpenCodeV2Client(context.client)) context.allowNativeContinuation = true;
      const parsedModel = parseOpenCodeModelSlug(context.session.model);
      if (!parsedModel) {
        return yield* new ProviderAdapterValidationError({
          provider,
          operation: "compactThread",
          issue: `${adapterConfig.displayName} compaction requires a current 'provider/model' selection.`,
        });
      }

      yield* runOpenCodeSdk("session.summarize", () =>
        context.client.session.summarize({
          sessionID: context.openCodeSessionId,
          providerID: parsedModel.providerID,
          modelID: parsedModel.modelID,
        }),
      ).pipe(Effect.mapError(toAdapterRequestError));
    });

  const forkThread: NonNullable<OpenCodeAdapterShape["forkThread"]> = (input) =>
    Effect.gen(function* () {
      const sourceContext = sessions.get(input.sourceThreadId);
      const providerInstanceId =
        sourceContext?.session.providerInstanceId ?? input.modelSelection?.instanceId;
      yield* requireIdleForkSource({
        provider,
        displayName: adapterConfig.displayName,
        activeTurnId: sourceContext?.activeTurnId,
      });
      const sourceSessionId =
        sourceContext?.openCodeSessionId ?? extractResumeSessionId(input.sourceResumeCursor);
      if (!sourceSessionId) {
        return yield* new ProviderAdapterValidationError({
          provider,
          operation: "forkThread",
          issue: `${adapterConfig.displayName} native fork requires a resumable source session id.`,
        });
      }

      const providerOptions = input.providerOptions?.[adapterConfig.providerOptionsKey];
      const binaryPath = providerOptions?.binaryPath?.trim() || adapterConfig.defaultBinaryPath;
      const serverUrl = providerOptions?.serverUrl?.trim();
      const serverPassword =
        providerOptions?.serverPassword?.trim() ||
        (resolveServerPassword && canUseDefaultOpenCodeServerPassword(provider, providerInstanceId)
          ? yield* resolveServerPassword(provider)
          : undefined);
      const environment = providerOptions?.environment;
      const persistedSourceDirectory =
        sourceContext?.directory ?? input.sourceCwd ?? extractResumeCwd(input.sourceResumeCursor);
      const targetDirectory = input.cwd ?? persistedSourceDirectory ?? serverConfig.cwd;
      const sourceDirectory = persistedSourceDirectory ?? targetDirectory;
      if (sourceDirectory !== targetDirectory) {
        return yield* new ProviderAdapterValidationError({
          provider,
          operation: "forkThread",
          issue: `${adapterConfig.displayName} native fork cannot cross cwd boundaries.`,
        });
      }

      let client: OpencodeClient;
      if (sourceContext) {
        client = sourceContext.client;
      } else {
        client = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* openCodeRuntime
              .connectToOpenCodeServer({
                binaryPath,
                cliSpec: adapterConfig.cliSpec,
                cwd: sourceDirectory,
                homeDir: serverConfig.homeDir,
                isolationRootDir: serverConfig.stateDir,
                ...(providerInstanceId !== undefined ? { instanceId: providerInstanceId } : {}),
                ...(serverUrl ? { serverUrl } : {}),
                ...(environment !== undefined ? { environment } : {}),
              })
              .pipe(Effect.mapError(toAdapterRequestError));
            const clientServerPassword = serverPasswordForOpenCodeClient(server, serverPassword);
            return openCodeRuntime.createOpenCodeSdkClient({
              baseUrl: server.url,
              directory: sourceDirectory,
              cliSpec: adapterConfig.cliSpec,
              ...(clientServerPassword ? { serverPassword: clientServerPassword } : {}),
            });
          }),
        );
      }

      const forked = yield* runOpenCodeSdk("session.fork", () =>
        client.session.fork({
          sessionID: sourceSessionId,
        }),
      ).pipe(Effect.mapError(toAdapterRequestError));

      const forkedSessionId = forked.data?.id?.trim();
      if (!forkedSessionId) {
        return yield* new ProviderAdapterRequestError({
          provider,
          method: "session.fork",
          detail: `${adapterConfig.displayName} session.fork returned no session payload.`,
        });
      }

      return {
        threadId: input.threadId,
        resumeCursor: { openCodeSessionId: forkedSessionId, cwd: targetDirectory },
      };
    });

  const withDiscoveryClient = <A>(
    input: {
      readonly threadId?: string | null;
      readonly instanceId?: string | null;
      readonly binaryPath?: string | null;
      readonly cwd?: string | null;
      readonly serverUrl?: string | null;
      readonly serverPassword?: string | null;
      readonly experimentalWebSockets?: boolean;
      readonly environment?: Readonly<Record<string, string>>;
      readonly reuseAnyActiveContext?: boolean;
      readonly poolIsolationKey?: string;
    },
    fn: (input: {
      readonly client: OpencodeClient;
      readonly activeContext?: OpenCodeSessionContext;
    }) => Effect.Effect<A, ProviderAdapterRequestError>,
  ): Effect.Effect<A, ProviderAdapterRequestError> =>
    Effect.gen(function* () {
      const requestedCwd = input.cwd?.trim();
      const requestedServerUrl = input.serverUrl?.trim();
      const requestedEnvironmentKey = openCodeDiscoveryEnvironmentKey(input.environment);
      const activeContext = input.threadId
        ? sessions.get(ThreadId.makeUnsafe(input.threadId))
        : input.reuseAnyActiveContext
          ? [...sessions.values()].find(
              (context) =>
                !input.instanceId || context.session.providerInstanceId === input.instanceId,
            )
          : undefined;
      if (
        activeContext &&
        (!input.instanceId || activeContext.session.providerInstanceId === input.instanceId) &&
        (!requestedCwd || requestedCwd === activeContext.directory) &&
        (!requestedServerUrl || requestedServerUrl === activeContext.server.url) &&
        requestedEnvironmentKey === activeContext.discoveryEnvironmentKey
      ) {
        return yield* fn({
          client: activeContext.client,
          activeContext,
        });
      }

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const serverUrl = input.serverUrl?.trim();
          const serverPassword =
            input.serverPassword?.trim() ||
            (resolveServerPassword &&
            canUseDefaultOpenCodeServerPassword(provider, input.instanceId ?? undefined)
              ? yield* resolveServerPassword(provider).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapterRequestError({
                        provider,
                        method: cause.operation,
                        detail: cause.issue,
                        cause,
                      }),
                  ),
                )
              : undefined);
          const server = yield* openCodeRuntime
            .connectToOpenCodeServer({
              binaryPath: input.binaryPath?.trim() || adapterConfig.defaultBinaryPath,
              cliSpec: adapterConfig.cliSpec,
              cwd: input.cwd?.trim() || serverConfig.cwd,
              homeDir: serverConfig.homeDir,
              isolationRootDir: serverConfig.stateDir,
              ...(input.instanceId != null ? { instanceId: input.instanceId } : {}),
              ...(serverUrl ? { serverUrl } : {}),
              ...(input.environment !== undefined ? { environment: input.environment } : {}),
              ...(input.experimentalWebSockets ? { experimentalWebSockets: true } : {}),
              ...(input.poolIsolationKey ? { poolIsolationKey: input.poolIsolationKey } : {}),
            })
            .pipe(Effect.mapError(toAdapterRequestError));
          const clientServerPassword = serverPasswordForOpenCodeClient(server, serverPassword);
          const client = openCodeRuntime.createOpenCodeSdkClient({
            baseUrl: server.url,
            ...(server.external ? { external: true } : {}),
            directory: input.cwd?.trim() || serverConfig.cwd,
            cliSpec: adapterConfig.cliSpec,
            ...(clientServerPassword ? { serverPassword: clientServerPassword } : {}),
          });
          return yield* fn({ client });
        }),
      );
    });

  const withDiscoveryInventory = <A>(
    input: {
      readonly instanceId?: string | null;
      readonly binaryPath?: string | null;
      readonly cwd?: string | null;
      readonly serverUrl?: string | null;
      readonly serverPassword?: string | null;
      readonly experimentalWebSockets?: boolean;
      readonly environment?: Readonly<Record<string, string>>;
      readonly poolIsolationKey?: string;
    },
    fn: (input: {
      readonly client: OpencodeClient;
      readonly inventory: OpenCodeInventory;
      readonly credentialProviderIDs: ReadonlyArray<string>;
    }) => Effect.Effect<A, ProviderAdapterRequestError>,
  ): Effect.Effect<A, ProviderAdapterRequestError> =>
    withDiscoveryClient(
      {
        ...input,
        reuseAnyActiveContext: input.poolIsolationKey === undefined,
      },
      ({ activeContext, client }) =>
        Effect.gen(function* () {
          const inventory = yield* openCodeRuntime
            .loadOpenCodeInventory(client)
            .pipe(Effect.mapError(toAdapterRequestError));
          if (activeContext) {
            replaceModelContextLimits(activeContext, buildOpenCodeModelContextLimitMap(inventory));
          }
          const credentialProviderIDs = yield* openCodeRuntime.loadOpenCodeCredentialProviderIDs(
            client,
            inventory.providerList,
            adapterConfig.cliSpec,
          );
          return yield* fn({
            client,
            inventory,
            credentialProviderIDs,
          });
        }),
    );

  const listModels: NonNullable<OpenCodeAdapterShape["listModels"]> = (input) => {
    const binaryPath = input.binaryPath?.trim() || adapterConfig.defaultBinaryPath;
    return Effect.gen(function* () {
      const external = Boolean(input.serverUrl?.trim());
      let cliDiscoveryFailed = false;
      const cliModelsEffect = openCodeRuntime
        .listOpenCodeCliModels({
          binaryPath,
          cliSpec: adapterConfig.cliSpec,
          homeDir: serverConfig.homeDir,
          isolationRootDir: serverConfig.stateDir,
          ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.environment !== undefined ? { environment: input.environment } : {}),
        })
        .pipe(
          Effect.catch((error) => {
            cliDiscoveryFailed = true;
            return Effect.logDebug(`${adapterConfig.displayName} CLI model discovery failed`, {
              binaryPath,
              detail: openCodeRuntimeErrorDetail(error),
            }).pipe(Effect.as([] as ReadonlyArray<OpenCodeCliModelDescriptor>));
          }),
        );
      const inventoryEffect = withDiscoveryInventory(
        {
          ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
          binaryPath,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.serverUrl ? { serverUrl: input.serverUrl } : {}),
          ...(input.serverPassword ? { serverPassword: input.serverPassword } : {}),
          ...(input.experimentalWebSockets !== undefined
            ? { experimentalWebSockets: input.experimentalWebSockets }
            : {}),
          ...(input.environment !== undefined ? { environment: input.environment } : {}),
          ...(input.localConfigRevision !== undefined
            ? { poolIsolationKey: `model-catalog:${input.localConfigRevision}` }
            : {}),
        },
        ({ client, inventory, credentialProviderIDs }) =>
          Effect.succeed({
            inventory,
            credentialProviderIDs,
            nativeV2: isOpenCodeV2Client(client),
          }),
      ).pipe(Effect.exit);
      const [cliModels, inventoryExit] = yield* external
        ? inventoryEffect.pipe(
            Effect.flatMap((inventoryExit) =>
              Exit.isSuccess(inventoryExit) && inventoryExit.value.nativeV2
                ? Effect.succeed([[], inventoryExit] as const)
                : cliModelsEffect.pipe(
                    Effect.map((cliModels) => [cliModels, inventoryExit] as const),
                  ),
            ),
          )
        : Effect.all([cliModelsEffect, inventoryEffect], { concurrency: "unbounded" });

      if (Exit.isSuccess(inventoryExit)) {
        const { inventory, credentialProviderIDs, nativeV2 } = inventoryExit.value;
        const inventoryModels = flattenOpenCodeModels({
          inventory,
          credentialProviderIDs,
        });
        const models = mergeOpenCodeCliModelDescriptors({
          inventory,
          models: inventoryModels,
          cliModels,
        });
        const inventoryByProvider = new Map(
          inventory.providerList.all.map((provider) => [provider.id, provider.models]),
        );
        const missingConfiguredProviders = credentialProviderIDs.filter(
          (providerID) => !inventoryByProvider.has(providerID),
        );
        const missingNativeModel =
          nativeV2 &&
          cliModels.some(
            ({ providerID, modelID }) =>
              !Object.hasOwn(inventoryByProvider.get(providerID) ?? {}, modelID),
          );
        const inventoryMissing =
          (nativeV2 && inventory.providerList.modelCatalogUnsettled === true) ||
          (cliModels.length > 0 &&
            (inventoryByProvider.size === 0 ||
              missingConfiguredProviders.length > 0 ||
              missingNativeModel));
        yield* Effect.logDebug(`${adapterConfig.displayName} model discovery resolved`, {
          binaryPath,
          connectedProviders: inventory.providerList.connected,
          inventoryModelCount: inventoryModels.length,
          cliModelCount: cliModels.length,
          modelCount: models.length,
          inventoryMissing,
          ...(missingConfiguredProviders.length > 0 ? { missingConfiguredProviders } : {}),
          sampleModels: models.slice(0, 12).map((model) => model.slug),
        });
        return {
          models,
          source:
            cliModels.length > 0 ? adapterConfig.cliModelSource : adapterConfig.fallbackModelSource,
          cached: false,
          degraded: cliDiscoveryFailed || inventoryMissing,
        };
      }

      if (cliModels.length > 0) {
        const models = mergeOpenCodeCliModelDescriptors({
          inventory: emptyOpenCodeModelInventory(),
          models: [],
          cliModels,
        });
        yield* Effect.logDebug(
          `${adapterConfig.displayName} model discovery resolved from CLI only`,
          {
            binaryPath,
            cliModelCount: cliModels.length,
            modelCount: models.length,
            sampleModels: models.slice(0, 12).map((model) => model.slug),
          },
        );
        return {
          models,
          source: adapterConfig.cliModelSource,
          cached: false,
          degraded: true,
        };
      }

      const inventoryFailure = Cause.squash(inventoryExit.cause);
      return yield* new ProviderAdapterRequestError({
        provider,
        method: "listModels",
        detail: openCodeRuntimeErrorDetail(inventoryFailure),
        cause: inventoryFailure,
      });
    });
  };

  const listAgents: NonNullable<OpenCodeAdapterShape["listAgents"]> = (input) => {
    const binaryPath = input.binaryPath?.trim() || adapterConfig.defaultBinaryPath;
    return withDiscoveryInventory(
      {
        ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
        binaryPath,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.serverUrl ? { serverUrl: input.serverUrl } : {}),
        ...(input.serverPassword ? { serverPassword: input.serverPassword } : {}),
        ...(input.experimentalWebSockets !== undefined
          ? { experimentalWebSockets: input.experimentalWebSockets }
          : {}),
        ...(input.environment !== undefined ? { environment: input.environment } : {}),
      },
      ({ inventory }) =>
        Effect.succeed({
          agents: flattenOpenCodeAgents(inventory.agents),
          source: adapterConfig.fallbackModelSource,
          cached: false,
        }),
    );
  };

  const listCommands: NonNullable<OpenCodeAdapterShape["listCommands"]> = (input) => {
    const discoveryInput = {
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
      ...(input.binaryPath !== undefined ? { binaryPath: input.binaryPath } : {}),
      cwd: input.cwd,
      ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
      ...(input.serverPassword !== undefined ? { serverPassword: input.serverPassword } : {}),
      ...(input.experimentalWebSockets !== undefined
        ? { experimentalWebSockets: input.experimentalWebSockets }
        : {}),
      ...(input.environment !== undefined ? { environment: input.environment } : {}),
    };

    return withDiscoveryClient(discoveryInput, ({ client }) =>
      runOpenCodeSdk("command.list", () => client.command.list()).pipe(
        Effect.map(
          (commands) =>
            ({
              commands: flattenOpenCodeCommands(commands.data ?? []),
              source: adapterConfig.fallbackModelSource,
              cached: false,
            }) satisfies ProviderListCommandsResult,
        ),
        Effect.catch((cause) =>
          isUnsupportedOpenCodeCommandListError(cause)
            ? Effect.succeed({
                commands: [],
                source: "unsupported",
                cached: false,
              } satisfies ProviderListCommandsResult)
            : Effect.fail(cause),
        ),
        Effect.mapError(toAdapterRequestError),
      ),
    );
  };

  return {
    readThread,
    readExternalThread,
    rollbackThread,
    compactThread,
    forkThread,
    listModels,
    listAgents,
    listCommands,
  };
}
