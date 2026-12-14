// FILE: wsVoiceAndVaultsRpc.test.ts
// Purpose: Verifies strict owner-only auth, Stable beta-gate refusals, secret-free projections,
//          and end-to-end RPC wiring for voiceDictation, externalVaults, skillsInstaller, and
//          providerFailover.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  ExternalVaultItemId,
  ExternalVaultsListItemsResult,
  ProviderFailoverStatusResult,
  ProviderInstanceId,
  VoiceDictationHealthResult,
  WS_METHODS,
} from "@qooqi/contracts";
import { isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ExternalPasswordVaultServiceShape } from "./externalPasswordVaults/Services/ExternalPasswordVaultService";
import { makeProviderFailoverServiceLayer } from "./providerFailover/Layers/ProviderFailoverService";
import {
  ProviderFailoverService,
  type ProviderFailoverServiceShape,
} from "./providerFailover/Services/ProviderFailoverService";
import { makeSkillsInstallerServiceLayer } from "./skillsInstaller/Layers/SkillsInstallerService";
import {
  SkillsInstallerService,
  type SkillsInstallerServiceShape,
} from "./skillsInstaller/Services/SkillsInstallerService";
import { buildTestZip } from "./skillsInstaller/skillsInstaller.testUtils";
import type { VoiceDictationServiceShape } from "./voiceDictation/Services/VoiceDictationService";
import { CurrentWsSessionRole, type WsSessionRole } from "./wsConnectionSessions";
import { makeVoiceAndVaultsRpcHandlers } from "./wsVoiceAndVaultsRpc";

const as = <A, E>(role: WsSessionRole, effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(effect.pipe(Effect.provideService(CurrentWsSessionRole, role)));

const failureAs = <A, E>(role: WsSessionRole, effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(effect.pipe(Effect.flip, Effect.provideService(CurrentWsSessionRole, role)));

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

const VAULT_CONFIG = {
  provider: "onepassword" as const,
  vaultName: "Shared with Qooqi",
  originMatchMode: "same-registrable-domain" as const,
  allowLoopbackHttp: false,
  timeoutMs: 10_000,
};

function makeMockServices() {
  const getStatusSnapshot = vi.fn(() =>
    Effect.succeed({
      featureEnabled: true,
      config: {
        enabled: true,
        providerOrder: ["local-sherpa-onnx", "openai"] as const,
        localModelId: "parakeet-tdt-0.6b-v3-int8" as const,
        enableVad: true,
        utteranceTimeoutMs: 30_000,
        idleUnloadMs: 300_000,
        allowLegacyCodexFallback: false,
        cloudProviders: {
          openai: {
            enabled: true,
            model: "whisper-1",
            credentialConfigured: true,
            credentialFingerprint: "abcdef0123456789",
            // Extraneous raw secret injected to verify strict projection strips it.
            apiKey: "sk-proj-SHOULD_NEVER_SERIALIZE_OPENAI_KEY",
          } as never,
        },
      },
      providers: [
        {
          provider: "openai" as const,
          state: "ready" as const,
          configured: true,
          available: true,
          credentialFingerprint: "abcdef0123456789",
          activeModelId: "whisper-1",
          checkedAt: "2026-12-14T10:00:00.000Z",
          apiKey: "sk-proj-PROVIDER_KEY_SHOULD_STRIP",
        } as never,
      ],
      installedModels: ["parakeet-tdt-0.6b-v3-int8" as const],
      capturedAt: "2026-12-14T10:00:00.000Z",
    }),
  );
  const listModelCatalog = vi.fn(() => Effect.succeed([]));
  const listInstalledModels = vi.fn(() => Effect.succeed([]));

  const listItems = vi.fn(() =>
    Effect.succeed([
      {
        itemId: ExternalVaultItemId.makeUnsafe("item_1"),
        title: "GitHub Login",
        usernameHint: "octocat",
        origins: ["https://github.com"],
        provider: "onepassword" as const,
        // Extraneous vault secrets injected to prove projection drops them.
        password: "SUPER_SECRET_VAULT_PASSWORD_1234",
        totp: "123456",
        notes: "recovery-codes-secret",
      } as never,
    ]),
  );
  const listItemsForOrigin = vi.fn(() => listItems());

  const listInstalledSkills = vi.fn(() => Effect.succeed([]));
  const verifyInstalledSkill = vi.fn(() =>
    Effect.succeed({
      valid: false as const,
      skillId: "demo-skill",
      reason: "NOT_IN_LOCKFILE" as const,
      code: "SKILL_NOT_FOUND" as const,
      message: "Not installed",
    }),
  );
  const setSkillEnabled = vi.fn(() => Effect.succeed({} as never));
  const uninstallSkill = vi.fn(() => Effect.succeed({ skillId: "demo-skill", removed: false }));

  const listPools = vi.fn(() => Effect.succeed([]));
  const getAuditEvents = vi.fn(() => Effect.succeed([]));

  const voiceDictation = {
    enabled: true,
    rootDir: "/tmp/voice",
    getStatusSnapshot,
    listModelCatalog,
    listInstalledModels,
  } as unknown as VoiceDictationServiceShape;
  const externalVaults = {
    enabled: true,
    listItems,
    listItemsForOrigin,
  } as unknown as ExternalPasswordVaultServiceShape;
  const skillsInstaller = {
    qooqiHome: "/tmp/home",
    skillsDir: "/tmp/home/skills",
    lockfilePath: "/tmp/home/skills-lock.json",
    listInstalledSkills,
    verifyInstalledSkill,
    setSkillEnabled,
    uninstallSkill,
  } as unknown as SkillsInstallerServiceShape;
  const providerFailover = {
    enabled: true,
    desktopFlavor: "remote" as const,
    betaFeatureKey: "providerAccountPools" as const,
    listPools,
    getAuditEvents,
  } as unknown as ProviderFailoverServiceShape;

  return {
    voiceDictation,
    externalVaults,
    skillsInstaller,
    providerFailover,
    spies: [
      getStatusSnapshot,
      listModelCatalog,
      listInstalledModels,
      listItems,
      listItemsForOrigin,
      listInstalledSkills,
      verifyInstalledSkill,
      setSkillEnabled,
      uninstallSkill,
      listPools,
      getAuditEvents,
    ],
  };
}

describe("voiceDictation.*, externalVaults.*, skillsInstaller.*, providerFailover.* RPC handlers", () => {
  it("rejects paired client sessions across all 8 methods with zero service calls", async () => {
    const mocks = makeMockServices();
    const handlers = makeVoiceAndVaultsRpcHandlers({
      voiceDictation: mocks.voiceDictation,
      externalVaults: mocks.externalVaults,
      skillsInstaller: mocks.skillsInstaller,
      providerFailover: mocks.providerFailover,
      desktopFlavor: "remote",
    });

    const errors = await Promise.all([
      failureAs("client", handlers[WS_METHODS.voiceDictationHealth]()),
      failureAs("client", handlers[WS_METHODS.voiceDictationListModels]()),
      failureAs("client", handlers[WS_METHODS.externalVaultsListItems]({ config: VAULT_CONFIG })),
      failureAs("client", handlers[WS_METHODS.skillsInstallerList]()),
      failureAs("client", handlers[WS_METHODS.skillsInstallerVerify]({ skillId: "demo-skill" })),
      failureAs(
        "client",
        handlers[WS_METHODS.skillsInstallerSetEnabled]({ skillId: "demo-skill", enabled: false }),
      ),
      failureAs("client", handlers[WS_METHODS.skillsInstallerUninstall]({ skillId: "demo-skill" })),
      failureAs("client", handlers[WS_METHODS.providerFailoverStatus]({})),
    ]);

    for (const error of errors) {
      expect(error.message).toBe("Owner authorization is required for this operation.");
    }
    for (const spy of mocks.spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("refuses all 8 methods on Stable (production) with FEATURE_DISABLED and zero I/O", async () => {
    const mocks = makeMockServices();
    const stableFlavorHandlers = makeVoiceAndVaultsRpcHandlers({
      voiceDictation: mocks.voiceDictation,
      externalVaults: mocks.externalVaults,
      skillsInstaller: mocks.skillsInstaller,
      providerFailover: mocks.providerFailover,
      desktopFlavor: "production",
    });
    const stableGateFnHandlers = makeVoiceAndVaultsRpcHandlers({
      voiceDictation: mocks.voiceDictation,
      externalVaults: mocks.externalVaults,
      skillsInstaller: mocks.skillsInstaller,
      providerFailover: mocks.providerFailover,
      isFeatureEnabled: (feature) => isBetaFeatureEnabled(feature, "production"),
    });

    for (const handlers of [stableFlavorHandlers, stableGateFnHandlers]) {
      const errors = await Promise.all([
        failureAs("owner", handlers[WS_METHODS.voiceDictationHealth]()),
        failureAs("owner", handlers[WS_METHODS.voiceDictationListModels]()),
        failureAs("owner", handlers[WS_METHODS.externalVaultsListItems]({ config: VAULT_CONFIG })),
        failureAs("owner", handlers[WS_METHODS.skillsInstallerList]()),
        failureAs("owner", handlers[WS_METHODS.skillsInstallerVerify]({ skillId: "demo-skill" })),
        failureAs(
          "owner",
          handlers[WS_METHODS.skillsInstallerSetEnabled]({
            skillId: "demo-skill",
            enabled: false,
          }),
        ),
        failureAs(
          "owner",
          handlers[WS_METHODS.skillsInstallerUninstall]({ skillId: "demo-skill" }),
        ),
        failureAs("owner", handlers[WS_METHODS.providerFailoverStatus]({})),
      ]);
      for (const error of errors) {
        expect(error.code).toBe("FEATURE_DISABLED");
        expect(error.retryable).toBe(false);
      }
    }

    for (const spy of mocks.spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("strictly strips cloud API keys and vault passwords from RPC responses", async () => {
    const mocks = makeMockServices();
    const handlers = makeVoiceAndVaultsRpcHandlers({
      voiceDictation: mocks.voiceDictation,
      externalVaults: mocks.externalVaults,
      skillsInstaller: mocks.skillsInstaller,
      providerFailover: mocks.providerFailover,
      desktopFlavor: "remote",
    });

    const voiceHealth = await as("owner", handlers[WS_METHODS.voiceDictationHealth]());
    const decodedHealth = Schema.decodeUnknownSync(VoiceDictationHealthResult)(voiceHealth);
    const voiceJson = JSON.stringify(decodedHealth);
    expect(voiceJson).not.toContain("SHOULD_NEVER_SERIALIZE");
    expect(voiceJson).not.toContain("PROVIDER_KEY_SHOULD_STRIP");
    expect(decodedHealth.providers[0]?.credentialFingerprint).toBe("abcdef0123456789");

    const vaultItems = await as(
      "owner",
      handlers[WS_METHODS.externalVaultsListItems]({
        config: VAULT_CONFIG,
        targetOrigin: "https://github.com",
      }),
    );
    const decodedVault = Schema.decodeUnknownSync(ExternalVaultsListItemsResult)(vaultItems);
    const vaultJson = JSON.stringify(decodedVault);
    expect(vaultJson).not.toContain("SUPER_SECRET_VAULT_PASSWORD");
    expect(vaultJson).not.toContain("123456");
    expect(vaultJson).not.toContain("recovery-codes-secret");
    expect(decodedVault.items).toEqual([
      {
        itemId: "item_1",
        title: "GitHub Login",
        usernameHint: "octocat",
        origins: ["https://github.com"],
        provider: "onepassword",
      },
    ]);
  });

  it("executes skillsInstaller and providerFailover lifecycles end-to-end against live services", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-ws-skills-failover-"));
    tempDirs.push(tmpDir);

    const skillsLayer = makeSkillsInstallerServiceLayer({ qooqiHome: tmpDir });
    const failoverLayer = makeProviderFailoverServiceLayer({ desktopFlavor: "remote" });

    await Effect.runPromise(
      Effect.gen(function* () {
        const skillsInstaller = yield* SkillsInstallerService;
        const providerFailover = yield* ProviderFailoverService;

        const archiveBytes = buildTestZip([
          {
            name: "demo-skill/SKILL.md",
            data: "---\nname: demo-skill\ndescription: Safe skill\n---\n# Demo\n",
          },
        ]);
        yield* skillsInstaller.installSkillFromArchive({
          archiveBytes,
          source: "catalog:demo-skill",
        });

        yield* providerFailover.upsertPool({
          poolId: "pool-claude",
          provider: "claudeAgent",
          strategy: "fill-first",
          spreadHysteresisRatio: 1.25,
          minRemainingQuotaPercent: 5,
          members: [
            {
              accountId: "acct-primary",
              instanceId: ProviderInstanceId.makeUnsafe("claudeAgent"),
              priority: 0,
              enabled: true,
            },
          ],
        });
        yield* providerFailover.selectTarget({
          primary: {
            provider: "claudeAgent",
            model: "claude-sonnet-4-6",
            instanceId: ProviderInstanceId.makeUnsafe("claudeAgent"),
          },
          policy: { primaryAccountPoolId: "pool-claude" },
        });

        const handlers = makeVoiceAndVaultsRpcHandlers({
          skillsInstaller,
          providerFailover,
          desktopFlavor: "remote",
        });

        const listed = yield* handlers[WS_METHODS.skillsInstallerList]().pipe(
          Effect.provideService(CurrentWsSessionRole, "owner"),
        );
        expect(listed.skills).toHaveLength(1);
        expect(listed.skills[0]?.skillId).toBe("demo-skill");

        const verified = yield* handlers[WS_METHODS.skillsInstallerVerify]({
          skillId: "demo-skill",
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(verified.valid).toBe(true);

        const toggled = yield* handlers[WS_METHODS.skillsInstallerSetEnabled]({
          skillId: "demo-skill",
          enabled: false,
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(toggled.skill.enabled).toBe(false);

        const uninstalled = yield* handlers[WS_METHODS.skillsInstallerUninstall]({
          skillId: "demo-skill",
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(uninstalled).toEqual({ skillId: "demo-skill", removed: true });

        const failoverStatus = yield* handlers[WS_METHODS.providerFailoverStatus]({
          auditLimit: 10,
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        const decodedFailover = Schema.decodeUnknownSync(ProviderFailoverStatusResult)(
          failoverStatus,
        );
        expect(decodedFailover.featureEnabled).toBe(true);
        expect(decodedFailover.pools).toHaveLength(1);
        expect(decodedFailover.recentAuditEvents.length).toBeGreaterThanOrEqual(1);
      }).pipe(Effect.provide(skillsLayer), Effect.provide(failoverLayer)),
    );
  });
});
