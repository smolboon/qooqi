import * as fs from "node:fs/promises";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { REMOTE_MODEL_CATALOG_URL } from "@qooqi/contracts";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentTablesService } from "./agentTables/Services/AgentTablesService";
import { AutomationDagService } from "./automationDag/Services/AutomationDagService";
import { AutomationWebhookService } from "./automationWebhooks/Services/AutomationWebhookService";
import { ServerConfig } from "./config";
import { ExternalChannelService } from "./externalChannels/Services/ExternalChannelService";
import { ExternalPasswordVaultService } from "./externalPasswordVaults/Services/ExternalPasswordVaultService";
import { McpConnectorCatalogService } from "./mcpConnectors/McpConnectorCatalogService";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite";
import { ProviderFailoverService } from "./providerFailover/Services/ProviderFailoverService";
import { makeServerProviderLayer, makeServerRuntimeServicesLayer } from "./serverLayers";
import { ServerSettingsService } from "./serverSettings";
import { SkillsInstallerService } from "./skillsInstaller/Services/SkillsInstallerService";
import { VoiceDictationService } from "./voiceDictation/Services/VoiceDictationService";

describe("makeServerRuntimeServicesLayer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("boots the production runtime composition with server settings available to snapshots", async () => {
    const download = Promise.withResolvers<AbortSignal>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url !== REMOTE_MODEL_CATALOG_URL || !init?.signal) throw new Error("Unexpected request");
      const signal = init.signal;
      download.resolve(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "qooqi-server-layers-test-",
    }).pipe(Layer.provide(NodeServices.layer));
    const productionLayer = Layer.empty.pipe(
      Layer.provideMerge(makeServerRuntimeServicesLayer()),
      Layer.provideMerge(makeServerProviderLayer()),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(serverConfigLayer),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(ServerSettingsService.layerTest()),
    );

    const counts = await Effect.runPromise(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsService;
        yield* serverSettings.start;

        const snapshotQuery = yield* ProjectionSnapshotQuery;
        yield* Effect.promise(() => download.promise);
        return yield* snapshotQuery.getCounts();
      }).pipe(Effect.provide(productionLayer)),
    );

    expect((await download.promise).aborted).toBe(true);
    expect(counts).toEqual({ projectCount: 0, threadCount: 0 });
  });

  it("provides Wave 2-4 services lazily with zero startup disk I/O on non-Stable builds", async () => {
    const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "qooqi-server-layers-wave-remote-",
    }).pipe(Layer.provide(NodeServices.layer));
    const runtimeLayer = Layer.empty.pipe(
      Layer.provideMerge(makeServerRuntimeServicesLayer({ desktopFlavor: "remote" })),
      Layer.provideMerge(makeServerProviderLayer()),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(serverConfigLayer),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(ServerSettingsService.layerTest()),
    );

    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const catalog = yield* McpConnectorCatalogService;
        const agentTables = yield* AgentTablesService;
        const externalChannels = yield* ExternalChannelService;
        const webhooks = yield* AutomationWebhookService;
        const dag = yield* AutomationDagService;
        const voice = yield* VoiceDictationService;
        const vaults = yield* ExternalPasswordVaultService;
        const skills = yield* SkillsInstallerService;
        const failover = yield* ProviderFailoverService;

        // Before invoking any lazy method, none of the feature subdirectories exist on disk.
        const preExistingDirs = yield* Effect.promise(() =>
          Promise.all(
            [
              "agent-tables",
              "external-channels",
              "automation-webhooks",
              "automation-dag",
              "voice-models",
            ].map(async (dir) => {
              try {
                await fs.access(path.join(config.stateDir, dir));
                return true;
              } catch {
                return false;
              }
            }),
          ),
        );

        const catalogSnapshot = yield* catalog.getCatalog();
        const channelsSnapshot = yield* externalChannels.getStatusSnapshot();
        const dagLinks = yield* dag.listLinks();
        const voiceModels = yield* voice.listModelCatalog();
        const installedSkills = yield* skills.listInstalledSkills();
        const pools = yield* failover.listPools();

        return {
          preExistingDirs,
          flags: {
            agentTables: agentTables.enabled,
            externalChannels: externalChannels.enabled,
            webhooks: webhooks.enabled,
            dag: dag.enabled,
            voice: voice.enabled,
            vaults: vaults.enabled,
            failover: failover.enabled,
          },
          catalogCount: catalogSnapshot.catalog.connectors.length,
          channelsFeatureEnabled: channelsSnapshot.featureEnabled,
          dagLinkCount: dagLinks.length,
          voiceModelCount: voiceModels.length,
          installedSkillCount: installedSkills.length,
          poolCount: pools.length,
        };
      }).pipe(Effect.provide(runtimeLayer)),
    );

    expect(summary.preExistingDirs).toEqual([false, false, false, false, false]);
    expect(summary.flags).toEqual({
      agentTables: true,
      externalChannels: true,
      webhooks: true,
      dag: true,
      voice: true,
      vaults: true,
      failover: true,
    });
    expect(summary.catalogCount).toBe(54);
    expect(summary.channelsFeatureEnabled).toBe(true);
    expect(summary.dagLinkCount).toBe(0);
    expect(summary.voiceModelCount).toBeGreaterThan(0);
    expect(summary.installedSkillCount).toBe(0);
    expect(summary.poolCount).toBe(0);
  });

  it("keeps all beta-gated Wave 2-4 services disabled with zero startup I/O on Stable builds", async () => {
    const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "qooqi-server-layers-wave-stable-",
    }).pipe(Layer.provide(NodeServices.layer));
    const runtimeLayer = Layer.empty.pipe(
      Layer.provideMerge(makeServerRuntimeServicesLayer({ desktopFlavor: "production" })),
      Layer.provideMerge(makeServerProviderLayer()),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(serverConfigLayer),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(ServerSettingsService.layerTest()),
    );

    const stableResult = await Effect.runPromise(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const agentTables = yield* AgentTablesService;
        const externalChannels = yield* ExternalChannelService;
        const webhooks = yield* AutomationWebhookService;
        const dag = yield* AutomationDagService;
        const voice = yield* VoiceDictationService;
        const vaults = yield* ExternalPasswordVaultService;
        const failover = yield* ProviderFailoverService;

        const webhookErr = yield* webhooks.listWebhooks().pipe(Effect.flip);
        const dagErr = yield* dag.listLinks().pipe(Effect.flip);
        const vaultErr = yield* vaults.listItems({ provider: "onepassword" }).pipe(Effect.flip);

        const createdDirs = yield* Effect.promise(() =>
          Promise.all(
            [
              "agent-tables",
              "external-channels",
              "automation-webhooks",
              "automation-dag",
              "voice-models",
            ].map(async (dir) => {
              try {
                await fs.access(path.join(config.stateDir, dir));
                return true;
              } catch {
                return false;
              }
            }),
          ),
        );

        return {
          flags: {
            agentTables: agentTables.enabled,
            externalChannels: externalChannels.enabled,
            webhooks: webhooks.enabled,
            dag: dag.enabled,
            voice: voice.enabled,
            vaults: vaults.enabled,
            failover: failover.enabled,
          },
          errorCodes: [webhookErr.code, dagErr.code, vaultErr.code],
          createdDirs,
        };
      }).pipe(Effect.provide(runtimeLayer)),
    );

    expect(stableResult.flags).toEqual({
      agentTables: false,
      externalChannels: false,
      webhooks: false,
      dag: false,
      voice: false,
      vaults: false,
      failover: false,
    });
    expect(stableResult.errorCodes).toEqual([
      "FEATURE_DISABLED",
      "FEATURE_DISABLED",
      "FEATURE_DISABLED",
    ]);
    expect(stableResult.createdDirs).toEqual([false, false, false, false, false]);
  });
});
