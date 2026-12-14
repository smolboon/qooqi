import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  AutomationId,
  AutomationRunId,
  ChatRecapId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ExternalChannelId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  WebhookDeliveryId,
  WebhookReceiptId,
  WebhookRouteId,
  AutomationWebhookId,
  type AutomationRun,
  type ChatRecap,
  type ProviderInstanceId,
  type ProviderKind,
} from "@qooqi/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Exit, Layer, Scope, ServiceMap } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AutomationService } from "./automation/Services/AutomationService";
import { AutomationDagLiveRuntimeBridge } from "./automationDag/liveRuntimeBridge";
import { AutomationDagService } from "./automationDag/Services/AutomationDagService";
import { AutomationWebhookLiveDispatchBridge } from "./automationWebhooks/liveDispatchBridge";
import { AutomationWebhookService } from "./automationWebhooks/Services/AutomationWebhookService";
import { signQooqiWebhook } from "./automationWebhooks/webhookSignature";
import { ServerConfig } from "./config";
import { EmailDigestBridge } from "./externalChannels/emailDigestBridge";
import { LiveExternalChannelOrchestrationBridge } from "./externalChannels/liveOrchestrationBridge";
import { ExternalChannelService } from "./externalChannels/Services/ExternalChannelService";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite";
import { ProviderUnsupportedError } from "./provider/Errors";
import {
  ProviderAdapterRegistry,
  type ProviderAdapterRegistryShape,
} from "./provider/Services/ProviderAdapterRegistry";
import { clearRegisteredSecrets } from "./secrets/runtimeSecretRedaction";
import {
  makeServerAcpProviderRegistryLayer,
  makeServerApplicationLayers,
  makeServerProviderLayer,
  makeServerRuntimeServicesLayer,
} from "./serverLayers";
import { ServerSettingsService } from "./serverSettings";

const CORE_PROVIDER_IDS: readonly string[] = [
  "codex",
  "claudeAgent",
  "cursor",
  "devin",
  "antigravity",
  "grok",
  "droid",
  "opencode",
  "omp",
  "pi",
];

const BUILTIN_ACP_FLAVOR_IDS: readonly string[] = [
  "copilot",
  "kimi",
  "cline",
  "mistralVibe",
  "hermes",
];

const FEATURE_STATE_DIRS = [
  "agent-tables",
  "external-channels",
  "automation-webhooks",
  "automation-dag",
  "voice-models",
] as const;

function makeSyntheticOpenAiSecret(): string {
  return ["sk", "live", "Wave7BootWiringSecret9876543210"].join("-");
}

function makeSyntheticGithubSecret(): string {
  return ["ghp", "Wave7BootWiringSecretToken1234567890"].join("_");
}

function makeSyntheticWebhookSigningSecret(): string {
  return ["whsec", "wave7", "boot", "wiring", "signing", "secret", "0123456789abcdef"].join("_");
}

async function listExistingFeatureDirs(stateDir: string): Promise<readonly boolean[]> {
  return Promise.all(
    FEATURE_STATE_DIRS.map(async (dir) => {
      try {
        await fs.access(path.join(stateDir, dir));
        return true;
      } catch {
        return false;
      }
    }),
  );
}

function makeFullTestLayer(
  desktopFlavor: "production" | "development" | "remote" | "canary",
  prefix: string,
) {
  const serverConfigLayer = ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
    Layer.provide(NodeServices.layer),
  );
  return Layer.empty.pipe(
    Layer.provideMerge(makeServerRuntimeServicesLayer({ desktopFlavor })),
    Layer.provideMerge(makeServerProviderLayer({ desktopFlavor })),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(serverConfigLayer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(ServerSettingsService.layerTest()),
  );
}

function makeSyntheticSettledRun(input: {
  readonly runId: AutomationRunId;
  readonly automationId: AutomationId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly nowIso: string;
}): AutomationRun {
  return {
    id: input.runId,
    automationId: input.automationId,
    projectId: input.projectId,
    threadId: input.threadId,
    turnId: TurnId.makeUnsafe(`turn-${input.runId}`),
    trigger: { type: "manual" },
    status: "succeeded",
    scheduledFor: input.nowIso,
    deferredUntil: null,
    claimedBy: "wave7-test",
    claimedAt: input.nowIso,
    leaseExpiresAt: input.nowIso,
    startedAt: input.nowIso,
    finishedAt: input.nowIso,
    threadCreateCommandId: CommandId.makeUnsafe(`create-${input.runId}`),
    turnStartCommandId: CommandId.makeUnsafe(`turn-${input.runId}`),
    messageId: MessageId.makeUnsafe(`msg-${input.runId}`),
    error: null,
    result: {
      outcome: "findings",
      summary: "Upstream automation finished cleanly.",
      decision: "notify",
      unread: true,
      archivedAt: null,
    },
    permissionSnapshot: {
      provider: "codex",
      modelSelection: { provider: "codex", model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      worktreeMode: "worktree",
      allowedCapabilities: ["send-turn", "create-worktree"],
      createdAt: input.nowIso,
    },
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
  };
}

function makeSyntheticRecap(input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly secret: string;
}): ChatRecap {
  return {
    id: ChatRecapId.makeUnsafe("recap-wave7-1"),
    threadId: input.threadId,
    projectId: input.projectId,
    turnId: TurnId.makeUnsafe("turn-wave7-recap-1"),
    outcome: "completed",
    recap: `Completed Wave 7 check (must scrub ${input.secret}).`,
    needsYou: true,
    filesChanged: 2,
    durationMs: 12_000,
    createdAt: "2026-12-14T22:00:00.000Z",
    readAt: null,
  };
}

describe("Wave 7 lazy server boot wiring", () => {
  beforeEach(() => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("refuses all 5 Wave 6 bridges on Stable (production) with zero I/O, zero timers, and verbatim legacy ProviderAdapterRegistry", async () => {
    const activeIntervals = new Set<ReturnType<typeof setInterval>>();
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((
      ...args: Parameters<typeof setInterval>
    ) => {
      const handle = realSetInterval(...args);
      activeIntervals.add(handle);
      return handle;
    }) as typeof setInterval);
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((
      handle: Parameters<typeof clearInterval>[0],
    ) => {
      if (handle !== undefined) {
        activeIntervals.delete(handle as ReturnType<typeof setInterval>);
      }
      return realClearInterval(handle);
    }) as typeof clearInterval);

    const layer = makeFullTestLayer("production", "qooqi-wave7-stable-");
    const scope = Effect.runSync(Scope.make());
    try {
      const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
      const config = ServiceMap.get(services, ServerConfig);
      const dagBridge = ServiceMap.get(services, AutomationDagLiveRuntimeBridge);
      const webhookBridge = ServiceMap.get(services, AutomationWebhookLiveDispatchBridge);
      const channelBridge = ServiceMap.get(services, LiveExternalChannelOrchestrationBridge);
      const emailBridge = ServiceMap.get(services, EmailDigestBridge);
      const registry = ServiceMap.get(services, ProviderAdapterRegistry);

      const preExistingDirs = await listExistingFeatureDirs(config.stateDir);
      expect(preExistingDirs).toEqual([false, false, false, false, false]);

      // All 4 runtime bridges expose synchronous disabled flags.
      expect(dagBridge.enabled).toBe(false);
      expect(webhookBridge.enabled).toBe(false);
      expect(channelBridge.enabled).toBe(false);
      expect(emailBridge.enabled).toBe(false);

      // start() / stop() and refused bridge calls on Stable schedule zero new timers.
      const intervalsBeforeBridgeCalls = setIntervalSpy.mock.calls.length;
      await Effect.runPromise(Effect.scoped(dagBridge.start()));
      await Effect.runPromise(Effect.scoped(webhookBridge.start()));
      await Effect.runPromise(channelBridge.stop());

      // Authoritative FEATURE_DISABLED refusal across every bridge with zero disk mutations.
      const dagPolicyErr = await Effect.runPromise(
        dagBridge
          .registerOutputPolicy({
            automationId: AutomationId.makeUnsafe("auto-stable-1"),
            fields: [{ name: "status", type: "string", required: true }],
          })
          .pipe(Effect.flip),
      );
      expect(dagPolicyErr.code).toBe("FEATURE_DISABLED");

      const dagSettled = await Effect.runPromise(
        dagBridge.handleRunSettled(
          makeSyntheticSettledRun({
            runId: AutomationRunId.makeUnsafe("run-stable-1"),
            automationId: AutomationId.makeUnsafe("auto-stable-1"),
            projectId: ProjectId.makeUnsafe("proj-stable-1"),
            threadId: ThreadId.makeUnsafe("thread-stable-1"),
            nowIso: "2026-12-14T22:00:00.000Z",
          }),
        ),
      );
      expect(dagSettled.status).toBe("feature-disabled");
      expect(dagSettled.plan).toBeNull();
      expect(dagSettled.executedDispatches).toEqual([]);

      const webhookErr = await Effect.runPromise(
        webhookBridge
          .dispatchDelivery({
            webhookId: AutomationWebhookId.makeUnsafe("wh-stable-1"),
            automationId: AutomationId.makeUnsafe("auto-stable-1"),
            projectId: ProjectId.makeUnsafe("proj-stable-1"),
            routeId: WebhookRouteId.makeUnsafe("whr-stable-1"),
            deliveryId: WebhookDeliveryId.makeUnsafe("deliv-stable-1"),
            receiptId: WebhookReceiptId.makeUnsafe("rcpt-stable-1"),
            signatureScheme: "qooqi-hmac-sha256",
            receivedAt: "2026-12-14T22:00:00.000Z",
            runtimeMode: "approval-required",
            useWorktree: true,
            worktreeMode: "worktree",
            payloadBytes: 32,
            spilledOver: false,
            spilloverPath: null,
            framedPrompt: "test",
            boundaryNonce: "nonce0123456789",
            redactedPayload: { ok: true },
          })
          .pipe(Effect.flip),
      );
      expect(webhookErr.code).toBe("FEATURE_DISABLED");

      const channelStartErr = await Effect.runPromise(channelBridge.start().pipe(Effect.flip));
      expect(channelStartErr.code).toBe("FEATURE_DISABLED");

      const channelStatus = await Effect.runPromise(channelBridge.getStatusSnapshot());
      expect(channelStatus.enabled).toBe(false);
      expect(channelStatus.started).toBe(false);
      expect(channelStatus.recapSubscriptionActive).toBe(false);
      expect(channelStatus.channels).toEqual([]);

      const emailRenderErr = await Effect.runPromise(
        emailBridge
          .renderDigest({
            recaps: [
              makeSyntheticRecap({
                projectId: ProjectId.makeUnsafe("proj-stable-1"),
                threadId: ThreadId.makeUnsafe("thread-stable-1"),
                secret: makeSyntheticGithubSecret(),
              }),
            ],
            from: "qooqi@example.com",
            to: "owner@example.com",
          })
          .pipe(Effect.flip),
      );
      expect(emailRenderErr.code).toBe("FEATURE_DISABLED");

      const emailStatus = await Effect.runPromise(emailBridge.getStatusSnapshot());
      expect(emailStatus.enabled).toBe(false);
      expect(emailStatus.digestsSent).toBe(0);
      expect(emailStatus.triggersDispatched).toBe(0);

      // Verbatim legacy ProviderAdapterRegistry: exact 10 core providers, zero ACP flavors.
      const providers = await Effect.runPromise(registry.listProviders());
      expect(providers).toEqual(CORE_PROVIDER_IDS);
      for (const acpId of BUILTIN_ACP_FLAVOR_IDS) {
        const lookupErr = await Effect.runPromise(
          registry.getByProvider(acpId as ProviderKind).pipe(Effect.flip),
        );
        expect(lookupErr).toBeInstanceOf(ProviderUnsupportedError);
      }

      // Zero feature directories created on disk and zero new intervals scheduled by bridges.
      const postCallDirs = await listExistingFeatureDirs(config.stateDir);
      expect(postCallDirs).toEqual([false, false, false, false, false]);
      expect(setIntervalSpy.mock.calls.length).toBe(intervalsBeforeBridgeCalls);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }

    // No leaked intervals left active after Scope close.
    expect(activeIntervals.size).toBe(0);
  });

  it("passes through the exact upstream ProviderAdapterRegistry reference verbatim on Stable", async () => {
    const upstreamRegistry: ProviderAdapterRegistryShape = {
      getByProvider: (provider) => Effect.fail(new ProviderUnsupportedError({ provider })),
      listProviders: () => Effect.succeed(["codex"] as readonly ProviderKind[]),
    };
    const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "qooqi-wave7-acp-stable-passthrough-",
    }).pipe(Layer.provide(NodeServices.layer));

    const resolved = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ProviderAdapterRegistry;
      }).pipe(
        Effect.provide(
          makeServerAcpProviderRegistryLayer({ desktopFlavor: "production" }).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ProviderAdapterRegistry, upstreamRegistry),
                ServerSettingsService.layerTest(),
                serverConfigLayer,
                NodeServices.layer,
              ),
            ),
          ),
        ),
      ),
    );

    expect(resolved).toBe(upstreamRegistry);
  });

  it.each(["development", "remote", "canary"] as const)(
    "wires all 5 Wave 6 bridges cleanly on %s with zero startup feature dirs and clean Scope teardown",
    async (flavor) => {
      const layer = makeFullTestLayer(flavor, `qooqi-wave7-${flavor}-`);
      const scope = Effect.runSync(Scope.make());
      try {
        const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
        const config = ServiceMap.get(services, ServerConfig);
        const dagBridge = ServiceMap.get(services, AutomationDagLiveRuntimeBridge);
        const webhookBridge = ServiceMap.get(services, AutomationWebhookLiveDispatchBridge);
        const channelBridge = ServiceMap.get(services, LiveExternalChannelOrchestrationBridge);
        const emailBridge = ServiceMap.get(services, EmailDigestBridge);
        const registry = ServiceMap.get(services, ProviderAdapterRegistry);

        const preExistingDirs = await listExistingFeatureDirs(config.stateDir);
        expect(preExistingDirs).toEqual([false, false, false, false, false]);

        expect(dagBridge.enabled).toBe(true);
        expect(webhookBridge.enabled).toBe(true);
        expect(channelBridge.enabled).toBe(true);
        expect(emailBridge.enabled).toBe(true);

        const providers = await Effect.runPromise(registry.listProviders());
        for (const coreId of CORE_PROVIDER_IDS) {
          expect(providers).toContain(coreId);
        }
        for (const acpId of BUILTIN_ACP_FLAVOR_IDS) {
          expect(providers).toContain(acpId);
        }

        // Smoke-check an ACP flavor adapter and core provider precedence.
        const copilotAdapter = await Effect.runPromise(
          registry.getByProvider("copilot" as ProviderKind),
        );
        expect(copilotAdapter.provider).toBe("copilot");
        expect(await Effect.runPromise(copilotAdapter.listSessions())).toEqual([]);
        const composerCaps = await Effect.runPromise(copilotAdapter.getComposerCapabilities!());
        expect(composerCaps.provider).toBe("copilot");

        const instances = await Effect.runPromise(registry.listInstances!());
        expect(instances).toContain("copilot" as ProviderInstanceId);

        const codexAdapter = await Effect.runPromise(registry.getByProvider("codex"));
        expect(codexAdapter.provider).toBe("codex");
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    },
  );

  it("routes synthetic smoke events through AutomationDagLiveRuntimeBridge (typed outputs, automation_links cascade, and agent_waits wakeup) and tears down cleanly", async () => {
    const layer = makeFullTestLayer("remote", "qooqi-wave7-dag-smoke-");
    const scope = Effect.runSync(Scope.make());
    try {
      const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
      const engine = ServiceMap.get(services, OrchestrationEngineService);
      const snapshotQuery = ServiceMap.get(services, ProjectionSnapshotQuery);
      const automationService = ServiceMap.get(services, AutomationService);
      const dagService = ServiceMap.get(services, AutomationDagService);
      const dagBridge = ServiceMap.get(services, AutomationDagLiveRuntimeBridge);

      const projectId = ProjectId.makeUnsafe("proj-wave7-dag");
      const threadId = ThreadId.makeUnsafe("thread-wave7-dag");
      const nowIso = new Date().toISOString();

      await Effect.runPromise(
        engine.dispatch({
          type: "project.create",
          commandId: CommandId.makeUnsafe("cmd-dag-project-create"),
          projectId,
          title: "Wave 7 DAG Project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: { provider: "codex", model: "gpt-5.4" },
          createdAt: nowIso,
        }),
      );
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.makeUnsafe("cmd-dag-thread-create"),
          threadId,
          projectId,
          title: "Wave 7 DAG Thread",
          modelSelection: { provider: "codex", model: "gpt-5.4" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: nowIso,
        }),
      );

      const sourceAutomation = await Effect.runPromise(
        automationService.create({
          projectId,
          name: "Upstream Scanner",
          prompt: "Scan repository changes.",
          schedule: { type: "manual" },
          modelSelection: { provider: "codex", model: "gpt-5.4" },
          runtimeMode: "approval-required",
          mode: "heartbeat",
          targetThreadId: threadId,
        }),
      );
      const downstreamAutomation = await Effect.runPromise(
        automationService.create({
          projectId,
          name: "Downstream Responder",
          prompt: "Respond to upstream scanner findings.",
          schedule: { type: "manual" },
          modelSelection: { provider: "codex", model: "gpt-5.4" },
          runtimeMode: "approval-required",
          mode: "heartbeat",
          targetThreadId: threadId,
        }),
      );

      // 1. Typed output policy + secret redaction + zero-LLM rule evaluation.
      await Effect.runPromise(
        dagBridge.registerOutputPolicy({
          automationId: sourceAutomation.id,
          fields: [
            { name: "severity", type: "enum", enumValues: ["low", "high"], required: true },
            { name: "note", type: "string", required: true },
          ],
          rules: [
            {
              id: "high-severity-notify",
              field: "severity",
              op: "equals",
              value: "high",
              action: "notify",
            },
          ],
        }),
      );

      const syntheticSecret = makeSyntheticOpenAiSecret();
      const sourceRunId = AutomationRunId.makeUnsafe("run-wave7-source-1");
      const recorded = await Effect.runPromise(
        dagBridge.recordReportedTypedOutput({
          automationId: sourceAutomation.id,
          runId: sourceRunId,
          rawOutputFields: {
            severity: "high",
            note: `Detected anomaly near ${syntheticSecret}`,
          },
          callerDecision: "silent",
        }),
      );
      expect(recorded.dagDecision).toBe("notify");
      expect(recorded.reportDecision).toBe("notify");
      expect(recorded.redactedFields).toContain("note");
      expect(String(recorded.output.note)).not.toContain(syntheticSecret);

      // 2. Wire automation_links edge and verify downstream cascade dispatches AutomationService.runNow.
      await Effect.runPromise(
        dagService.addLink({
          sourceAutomationId: sourceAutomation.id,
          targetAutomationId: downstreamAutomation.id,
          triggerOn: "notify-only",
        }),
      );

      const settlement = await Effect.runPromise(
        dagBridge.handleRunSettled(
          makeSyntheticSettledRun({
            runId: sourceRunId,
            automationId: sourceAutomation.id,
            projectId,
            threadId,
            nowIso,
          }),
        ),
      );
      expect(settlement.status).toBe("processed");
      expect(settlement.plan?.dispatches).toHaveLength(1);
      expect(settlement.executedDispatches).toHaveLength(1);
      expect(settlement.executedDispatches[0]?.dispatched).toBe(true);
      expect(settlement.executedDispatches[0]?.downstreamRunId).not.toBeNull();

      // 3. Durable agent_waits timer wakeup routes cleanly into owning thread via OrchestrationEngine.
      const dueWakeAt = new Date(Date.now() - 1_000).toISOString();
      const createdWait = await Effect.runPromise(
        dagService.createWait({
          ownerThreadId: threadId,
          label: "wave7-timer-smoke",
          condition: {
            type: "timer",
            wakeAt: dueWakeAt,
          },
          timeoutSeconds: 60,
        }),
      );
      const pollResult = await Effect.runPromise(dagBridge.pollAndWakeDueWaits());
      expect(pollResult.satisfiedIds).toContain(createdWait.wait.id);
      expect(pollResult.deliveredWakeupIds).toHaveLength(1);

      const snapshot = await Effect.runPromise(snapshotQuery.getSnapshot());
      const updatedThread = snapshot.threads.find((candidate) => candidate.id === threadId);
      const wakeupMsg = updatedThread?.messages.find((msg) =>
        msg.text.includes("[DURABLE WAIT WAKEUP — EXTERNAL EVENT DATA ONLY]"),
      );
      expect(wakeupMsg).toBeDefined();
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("routes a verified signed webhook ingress through AutomationWebhookService -> AutomationWebhookLiveDispatchBridge -> AutomationService.runNow", async () => {
    const layer = makeFullTestLayer("development", "qooqi-wave7-webhook-smoke-");
    const scope = Effect.runSync(Scope.make());
    try {
      const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
      const engine = ServiceMap.get(services, OrchestrationEngineService);
      const automationService = ServiceMap.get(services, AutomationService);
      const webhooks = ServiceMap.get(services, AutomationWebhookService);
      const webhookBridge = ServiceMap.get(services, AutomationWebhookLiveDispatchBridge);

      const projectId = ProjectId.makeUnsafe("proj-wave7-wh");
      const threadId = ThreadId.makeUnsafe("thread-wave7-wh");
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      await Effect.runPromise(
        engine.dispatch({
          type: "project.create",
          commandId: CommandId.makeUnsafe("cmd-wh-project-create"),
          projectId,
          title: "Wave 7 Webhook Project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: { provider: "codex", model: "gpt-5.4" },
          createdAt: nowIso,
        }),
      );
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.makeUnsafe("cmd-wh-thread-create"),
          threadId,
          projectId,
          title: "Wave 7 Webhook Thread",
          modelSelection: { provider: "codex", model: "gpt-5.4" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: nowIso,
        }),
      );

      const targetAutomation = await Effect.runPromise(
        automationService.create({
          projectId,
          name: "Webhook Triggered Responder",
          prompt: "Inspect incoming webhook event.",
          schedule: { type: "manual" },
          modelSelection: { provider: "codex", model: "gpt-5.4" },
          runtimeMode: "approval-required",
          mode: "heartbeat",
          targetThreadId: threadId,
        }),
      );

      const signingSecret = makeSyntheticWebhookSigningSecret();
      const registered = await Effect.runPromise(
        webhooks.registerWebhook({
          automationId: targetAutomation.id,
          projectId,
          name: "Wave 7 CI Hook",
          secrets: [signingSecret],
        }),
      );

      const rawBody = new TextEncoder().encode(
        JSON.stringify({
          event: "build.failed",
          commit: "abc1234",
          secret: makeSyntheticOpenAiSecret(),
        }),
      );
      const deliveryId = "wave7-deliv-001";
      const timestampSeconds = Math.floor(nowMs / 1_000);
      const signed = signQooqiWebhook({
        secret: signingSecret,
        timestampSeconds,
        deliveryId,
        rawBody,
      });

      const ingress = await Effect.runPromise(
        webhooks.handleIngress({
          routeId: registered.routeId,
          rawBody,
          headers: signed.headers,
          nowMs,
        }),
      );
      expect(ingress.status).toBe("dispatched");
      expect(ingress.dispatched).toBe(true);

      const runsAfterDispatch = await Effect.runPromise(
        automationService.listRunsForDefinition({
          automationId: targetAutomation.id,
          limit: 10,
        }),
      );
      expect(runsAfterDispatch).toHaveLength(1);
      expect(runsAfterDispatch[0]?.permissionSnapshot.runtimeMode).toBe("approval-required");

      // Duplicate delivery via the bridge must be deduplicated without creating a second run.
      const duplicateIngress = await Effect.runPromise(
        webhookBridge.handleIngress({
          routeId: registered.routeId,
          rawBody,
          headers: signed.headers,
          nowMs,
        }),
      );
      expect(duplicateIngress.status).toBe("duplicate");
      expect(duplicateIngress.dispatched).toBe(false);

      const runsAfterReplay = await Effect.runPromise(
        automationService.listRunsForDefinition({
          automationId: targetAutomation.id,
          limit: 10,
        }),
      );
      expect(runsAfterReplay).toHaveLength(1);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("routes synthetic smoke events through ExternalChannelService -> LiveExternalChannelOrchestrationBridge and EmailDigestBridge with clean Scope teardown", async () => {
    const layer = makeFullTestLayer("canary", "qooqi-wave7-channels-smoke-");
    const scope = Effect.runSync(Scope.make());
    try {
      const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
      const engine = ServiceMap.get(services, OrchestrationEngineService);
      const snapshotQuery = ServiceMap.get(services, ProjectionSnapshotQuery);
      const externalChannels = ServiceMap.get(services, ExternalChannelService);
      const liveChannelBridge = ServiceMap.get(services, LiveExternalChannelOrchestrationBridge);
      const emailDigestBridge = ServiceMap.get(services, EmailDigestBridge);

      const projectId = ProjectId.makeUnsafe("proj-wave7-chan");
      const threadId = ThreadId.makeUnsafe("thread-wave7-chan");
      const nowIso = new Date().toISOString();

      await Effect.runPromise(
        engine.dispatch({
          type: "project.create",
          commandId: CommandId.makeUnsafe("cmd-chan-project-create"),
          projectId,
          title: "Wave 7 Channel Hub",
          workspaceRoot: process.cwd(),
          defaultModelSelection: { provider: "codex", model: "gpt-5.4" },
          createdAt: nowIso,
        }),
      );
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.makeUnsafe("cmd-chan-thread-create"),
          threadId,
          projectId,
          title: "Wave 7 Channel Thread",
          modelSelection: { provider: "codex", model: "gpt-5.4" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: nowIso,
        }),
      );

      // 1. Smoke event through ExternalChannelService -> wired LiveExternalChannelOrchestrationBridge -> OrchestrationEngine.
      const channelId = ExternalChannelId.makeUnsafe("tg-wave7-smoke");
      const ingestResult = await Effect.runPromise(
        externalChannels.dispatchInboundMessage({
          channelId,
          channelKind: "telegram",
          externalMessageId: "tg-msg-wave7-1",
          conversationId: "chat-wave7-1",
          senderId: "owner-42",
          senderDisplayName: "Owner",
          text: "Summarize the current Wave 7 status",
          receivedAt: nowIso,
          trustTier: "owner_verified",
          routeTarget: {
            kind: "hub",
            hubId: projectId,
            threadId,
          },
        }),
      );
      expect(ingestResult.accepted).toBe(true);
      await Effect.runPromise(externalChannels.flushPendingMessages());

      const channelAudit = await Effect.runPromise(liveChannelBridge.getAuditLog());
      expect(
        channelAudit.some(
          (entry) =>
            entry.eventType === "inbound_dispatched" &&
            entry.channelId === channelId &&
            entry.threadId === threadId,
        ),
      ).toBe(true);

      // Host approvals over external channels remain unconditionally refused.
      const approvalErr = await Effect.runPromise(
        liveChannelBridge
          .settleExternalHostApproval({
            channelId,
            channelKind: "telegram",
            trustTier: "owner_verified",
            approvalRequestId: "apr-wave7-refuse",
            decision: "approve",
          })
          .pipe(Effect.flip),
      );
      expect(approvalErr.code).toBe("HOST_APPROVAL_FORBIDDEN");

      // 2. Smoke event through EmailDigestBridge (outbound digest redaction + inbound RFC 5322 email-to-Hub trigger).
      const syntheticGhSecret = makeSyntheticGithubSecret();
      const digest = await Effect.runPromise(
        emailDigestBridge.renderDigest({
          recaps: [
            makeSyntheticRecap({
              projectId,
              threadId,
              secret: syntheticGhSecret,
            }),
          ],
          from: "qooqi@example.com",
          to: "owner@example.com",
        }),
      );
      expect(digest.redacted).toBe(true);
      expect(digest.headers["Auto-Submitted"]).toBe("auto-generated");
      expect(digest.textBody).not.toContain(syntheticGhSecret);
      expect(digest.htmlBody).not.toContain(syntheticGhSecret);

      const rawInboundEmail = [
        "From: Maintainer <maintainer@example.com>",
        "To: hub+wave7@example.com",
        "Subject: Triage Wave 7 alert",
        "Message-ID: <wave7-inbound-1@example.com>",
        "Date: Mon, 14 Dec 2026 22:05:00 +0000",
        "",
        "Please triage the regression report and draft a checklist.",
      ].join("\r\n");

      const emailIngest = await Effect.runPromise(
        emailDigestBridge.ingestInboundTrigger(rawInboundEmail, {
          defaultHubRouteTarget: {
            kind: "hub",
            hubId: projectId,
            threadId,
          },
        }),
      );
      expect(emailIngest.accepted).toBe(true);
      if (emailIngest.accepted) {
        expect(emailIngest.trigger.trustTier).toBe("external_untrusted");
        expect(emailIngest.trigger.capabilityCeiling).toBe("read-triage-only");
        expect(emailIngest.trigger.triageMode).toBe("triage-draft-only");
        expect(emailIngest.trigger.hostApprovalsAllowed).toBe(false);
      }

      const emailStatus = await Effect.runPromise(emailDigestBridge.getStatusSnapshot());
      expect(emailStatus.enabled).toBe(true);
      expect(emailStatus.triggersDispatched).toBe(1);

      const snapshot = await Effect.runPromise(snapshotQuery.getSnapshot());
      const hubThread = snapshot.threads.find((candidate) => candidate.id === threadId);
      expect(hubThread?.messages.length ?? 0).toBeGreaterThanOrEqual(2);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("exposes consistent Stable vs non-Stable wiring via makeServerApplicationLayers", async () => {
    const testServerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "qooqi-wave7-app-layers-",
    }).pipe(Layer.provide(NodeServices.layer));

    const { runtimeServicesLayer: stableRuntime, providerLayer: stableProvider } =
      makeServerApplicationLayers({ desktopFlavor: "production" });
    const stableScope = Effect.runSync(Scope.make());
    try {
      const stableServices = await Effect.runPromise(
        Layer.buildWithScope(
          stableRuntime.pipe(
            Layer.provideMerge(stableProvider),
            Layer.provideMerge(SqlitePersistenceMemory),
            Layer.provideMerge(testServerConfig),
            Layer.provideMerge(NodeServices.layer),
          ),
          stableScope,
        ),
      );
      const stableRegistry = ServiceMap.get(stableServices, ProviderAdapterRegistry);
      expect(await Effect.runPromise(stableRegistry.listProviders())).toEqual(CORE_PROVIDER_IDS);
      expect(ServiceMap.get(stableServices, AutomationDagLiveRuntimeBridge).enabled).toBe(false);
      expect(ServiceMap.get(stableServices, AutomationWebhookLiveDispatchBridge).enabled).toBe(
        false,
      );
      expect(ServiceMap.get(stableServices, LiveExternalChannelOrchestrationBridge).enabled).toBe(
        false,
      );
      expect(ServiceMap.get(stableServices, EmailDigestBridge).enabled).toBe(false);
    } finally {
      await Effect.runPromise(Scope.close(stableScope, Exit.void));
    }

    const { runtimeServicesLayer: remoteRuntime, providerLayer: remoteProvider } =
      makeServerApplicationLayers({ desktopFlavor: "remote" });
    const remoteScope = Effect.runSync(Scope.make());
    try {
      const remoteServices = await Effect.runPromise(
        Layer.buildWithScope(
          remoteRuntime.pipe(
            Layer.provideMerge(remoteProvider),
            Layer.provideMerge(SqlitePersistenceMemory),
            Layer.provideMerge(testServerConfig),
            Layer.provideMerge(NodeServices.layer),
          ),
          remoteScope,
        ),
      );
      const remoteRegistry = ServiceMap.get(remoteServices, ProviderAdapterRegistry);
      const remoteProviders = await Effect.runPromise(remoteRegistry.listProviders());
      expect(remoteProviders).toEqual([...CORE_PROVIDER_IDS, ...BUILTIN_ACP_FLAVOR_IDS]);
      expect(ServiceMap.get(remoteServices, AutomationDagLiveRuntimeBridge).enabled).toBe(true);
      expect(ServiceMap.get(remoteServices, AutomationWebhookLiveDispatchBridge).enabled).toBe(
        true,
      );
      expect(ServiceMap.get(remoteServices, LiveExternalChannelOrchestrationBridge).enabled).toBe(
        true,
      );
      expect(ServiceMap.get(remoteServices, EmailDigestBridge).enabled).toBe(true);
    } finally {
      await Effect.runPromise(Scope.close(remoteScope, Exit.void));
    }
  });

  it("cleans up all intervals and scoped bridge fibers without leaks when closing a non-Stable Scope", async () => {
    const activeIntervals = new Set<ReturnType<typeof setInterval>>();
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((
      ...args: Parameters<typeof setInterval>
    ) => {
      const handle = realSetInterval(...args);
      activeIntervals.add(handle);
      return handle;
    }) as typeof setInterval);
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((
      handle: Parameters<typeof clearInterval>[0],
    ) => {
      if (handle !== undefined) {
        activeIntervals.delete(handle as ReturnType<typeof setInterval>);
      }
      return realClearInterval(handle);
    }) as typeof clearInterval);

    const layer = makeFullTestLayer("remote", "qooqi-wave7-teardown-");
    const scope = Effect.runSync(Scope.make());
    let liveChannelBridge!: ServiceMap.Service.Shape<typeof LiveExternalChannelOrchestrationBridge>;
    try {
      const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
      liveChannelBridge = ServiceMap.get(services, LiveExternalChannelOrchestrationBridge);
      const emailBridge = ServiceMap.get(services, EmailDigestBridge);
      const webhookBridge = ServiceMap.get(services, AutomationWebhookLiveDispatchBridge);
      const dagBridge = ServiceMap.get(services, AutomationDagLiveRuntimeBridge);
      const registry = ServiceMap.get(services, ProviderAdapterRegistry);

      // Materialize all lazy bridge services and start channel bridge inside scope.
      await Effect.runPromise(liveChannelBridge.start());
      const channelStatus = await Effect.runPromise(liveChannelBridge.getStatusSnapshot());
      expect(channelStatus.started).toBe(true);
      expect((await Effect.runPromise(emailBridge.getStatusSnapshot())).enabled).toBe(true);
      expect(webhookBridge.enabled).toBe(true);
      expect(dagBridge.enabled).toBe(true);
      expect(await Effect.runPromise(registry.listProviders())).toContain("copilot");
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }

    // All intervals created during boot/bridges are cleared cleanly upon scope close.
    expect(activeIntervals.size).toBe(0);
    // Disposed lazy services refuse post-close invocations rather than reviving background work.
    await expect(Effect.runPromise(liveChannelBridge.getStatusSnapshot())).rejects.toThrow(
      /disposed/i,
    );
  });
});
