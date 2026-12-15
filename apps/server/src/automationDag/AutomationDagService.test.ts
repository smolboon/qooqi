import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTOMATION_DAG_BETA_FEATURE_KEY,
  AutomationId,
  AutomationLinkEdgeId,
  AutomationRunId,
  ProjectId,
  ThreadId,
} from "@qooqi/contracts";
import {
  QOOQI_CANARY_BUNDLE_ID,
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_DEVELOPMENT_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";

import { AutomationWatchGates } from "../automation/Services/AutomationWatchGates.ts";
import { ServerConfig } from "../config.ts";
import { clearRegisteredSecrets } from "../secrets/runtimeSecretRedaction.ts";
import { isAutomationDagBetaEnabled } from "./betaGate.ts";
import { AutomationDagError } from "./errors.ts";
import {
  AutomationDagServiceLive,
  makeAutomationDagServiceLayer,
} from "./Layers/AutomationDagService.ts";
import { AutomationDagService } from "./Services/AutomationDagService.ts";
import {
  AUTOMATION_DAG_LINKS_FILENAME,
  AUTOMATION_DAG_WAITS_FILENAME,
  resolveAutomationDagRootDir,
} from "./storagePaths.ts";

describe("AutomationDagService Effect layer and Stable beta gate", () => {
  let tempHome: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-automation-dag-svc-"));
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("exports AUTOMATION_DAG_BETA_FEATURE_KEY and disables on Stable while enabling on pre-release flavors", () => {
    expect(AUTOMATION_DAG_BETA_FEATURE_KEY).toBe("automationDag");

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    expect(isAutomationDagBetaEnabled()).toBe(false);

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    expect(isAutomationDagBetaEnabled()).toBe(true);

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_CANARY_BUNDLE_ID);
    expect(isAutomationDagBetaEnabled()).toBe(true);

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_DEVELOPMENT_BUNDLE_ID);
    expect(isAutomationDagBetaEnabled()).toBe(true);

    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, "");
    expect(isAutomationDagBetaEnabled()).toBe(true);
  });

  it("authoritatively refuses every operation on Stable and keeps pre-existing persisted state completely inert", async () => {
    // First seed durable state under a pre-release flavor (Remote).
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    const remoteLayer = makeAutomationDagServiceLayer({ qooqiHome: tempHome });

    const seeded = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* AutomationDagService;
          expect(service.enabled).toBe(true);
          const link = yield* service.addLink({
            sourceAutomationId: AutomationId.makeUnsafe("auto-a"),
            targetAutomationId: AutomationId.makeUnsafe("auto-b"),
            triggerOn: "notify-only",
          });
          const createdWait = yield* service.createWait({
            ownerThreadId: ThreadId.makeUnsafe("thread-1"),
            condition: { type: "timer", wakeAt: "2026-01-01T00:00:00.000Z" },
            timeoutSeconds: 3600,
          });
          return { link, wait: createdWait.wait };
        }).pipe(Effect.provide(remoteLayer)),
      ),
    );

    const rootDir = resolveAutomationDagRootDir(tempHome);
    const waitsBefore = await fs.readFile(
      path.join(rootDir, AUTOMATION_DAG_WAITS_FILENAME),
      "utf8",
    );
    const linksBefore = await fs.readFile(
      path.join(rootDir, AUTOMATION_DAG_LINKS_FILENAME),
      "utf8",
    );

    // Now switch to Stable (`production`): every operation MUST fail with FEATURE_DISABLED,
    // and even with recoverOnStartup + backgroundPollIntervalMs, persisted waits MUST stay inert!
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
    const wakeups: unknown[] = [];
    let probeCalls = 0;

    const stableLayer = makeAutomationDagServiceLayer({
      qooqiHome: tempHome,
      recoverOnStartup: true,
      backgroundPollIntervalMs: 10,
      probes: {
        checkThreadSettled: async () => {
          probeCalls += 1;
          return { settled: true, status: "completed" };
        },
      },
      onWakeup: (event) => {
        wakeups.push(event);
      },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* AutomationDagService;
          expect(service.enabled).toBe(false);

          const checks: Array<Effect.Effect<unknown, AutomationDagError>> = [
            service.validateTypedOutput({ fields: [], rawOutput: {} }),
            service.evaluateOutputRules({ rules: [], currentOutput: {} }),
            service.validateAndEvaluateOutput({ fields: [], rules: [], rawOutput: {} }),
            service.addLink({
              sourceAutomationId: AutomationId.makeUnsafe("x"),
              targetAutomationId: AutomationId.makeUnsafe("y"),
              triggerOn: "always",
            }),
            service.updateLink({ id: seeded.link.id, enabled: false }),
            service.removeLink(seeded.link.id),
            service.getLink(seeded.link.id),
            service.listLinks(),
            service.planCascade({
              sourceAutomationId: AutomationId.makeUnsafe("auto-a"),
              sourceRunId: AutomationRunId.makeUnsafe("run-1"),
              status: "succeeded",
              decision: "notify",
              settledAt: "2026-12-14T10:00:00.000Z",
            }),
            service.createWait({
              ownerThreadId: ThreadId.makeUnsafe("t1"),
              condition: { type: "timer", wakeAt: "2026-12-14T10:00:00.000Z" },
            }),
            service.getWait(seeded.wait.id),
            service.listWaits(),
            service.cancelWait(seeded.wait.id),
            service.pollDueWaits(),
            service.recoverFromDisk(),
          ];

          for (const op of checks) {
            const error = yield* Effect.flip(op);
            expect(error).toBeInstanceOf(AutomationDagError);
            expect(error.code).toBe("FEATURE_DISABLED");
          }

          // Allow a couple ticks to prove no background timer runs on Stable.
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 40)));
        }).pipe(Effect.provide(stableLayer)),
      ),
    );

    expect(wakeups).toEqual([]);
    expect(probeCalls).toBe(0);
    expect(await fs.readFile(path.join(rootDir, AUTOMATION_DAG_WAITS_FILENAME), "utf8")).toBe(
      waitsBefore,
    );
    expect(await fs.readFile(path.join(rootDir, AUTOMATION_DAG_LINKS_FILENAME), "utf8")).toBe(
      linksBefore,
    );
  });

  it("wires AutomationDagServiceLive to ServerConfig and AutomationWatchGates for end-to-end typed outputs, DAG chaining, and waits", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    let gateChecks = 0;

    const fakeWatchGatesLayer = Layer.succeed(AutomationWatchGates, {
      evaluate: () =>
        Effect.sync(() => {
          gateChecks += 1;
          return {
            ok: true as const,
            value: { pr: "open", checks: gateChecks >= 2 ? "passing" : "pending", merge: "clean" },
          };
        }),
    });

    const configLayer = ServerConfig.layerTest(
      path.join(tempHome, "workspace"),
      path.join(tempHome, "home"),
    ).pipe(Layer.provide(NodeServices.layer));
    const liveLayer = AutomationDagServiceLive.pipe(
      Layer.provide(Layer.mergeAll(configLayer, fakeWatchGatesLayer)),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* AutomationDagService;
          expect(service.enabled).toBe(true);
          expect(service.rootDir).toBe(path.join(tempHome, "home", "userdata", "automation-dag"));

          // 1. Typed output validation + zero-LLM rule evaluation.
          const evaluated = yield* service.validateAndEvaluateOutput({
            fields: [
              { name: "status", type: "enum", required: true, enumValues: ["ok", "alert"] },
              { name: "severity", type: "number", required: true },
            ],
            rules: [{ field: "severity", op: "gte", value: 8, action: "notify" }],
            rawOutput: { status: "alert", severity: 9 },
          });
          expect(evaluated.ok).toBe(true);
          if (!evaluated.ok) return;
          expect(evaluated.evaluation.decision).toBe("notify");

          // 2. Add link and plan cascade.
          yield* service.addLink({
            id: AutomationLinkEdgeId.makeUnsafe("link-alert-triage"),
            sourceAutomationId: AutomationId.makeUnsafe("monitor"),
            targetAutomationId: AutomationId.makeUnsafe("triage"),
            triggerOn: "notify-only",
            outputMapping: { status: "alertStatus", severity: "alertSeverity" },
          });

          const plan = yield* service.planCascade({
            sourceAutomationId: AutomationId.makeUnsafe("monitor"),
            sourceRunId: AutomationRunId.makeUnsafe("run-mon-1"),
            status: "succeeded",
            decision: evaluated.evaluation.decision,
            typedOutput: evaluated.output,
            settledAt: "2026-12-14T12:00:00.000Z",
          });
          expect(plan.dispatches).toHaveLength(1);
          expect(plan.dispatches[0]!.targetAutomationId).toBe("triage");
          expect(plan.dispatches[0]!.context.mappedOutputs).toEqual({
            alertStatus: "alert",
            alertSeverity: 9,
          });

          // 3. Create watch-gate wait backed by injected AutomationWatchGates service.
          const created = yield* service.createWait({
            ownerAutomationId: AutomationId.makeUnsafe("triage"),
            condition: {
              type: "watch-gate",
              projectId: ProjectId.makeUnsafe("proj-1"),
              gate: { type: "pr-checks", repository: "acme/qooqi", number: 99 },
              mode: "match",
              expectedFields: { checks: "passing" },
            },
            pollIntervalSeconds: 5,
            timeoutSeconds: 3600,
          });
          const firstPoll = yield* service.pollDueWaits();
          expect(firstPoll.polledIds).toEqual([created.wait.id]);
          expect(firstPoll.satisfiedIds).toEqual([]);
          expect(gateChecks).toBe(1);
        }).pipe(Effect.provide(liveLayer)),
      ),
    );
  });

  it("stops background polling timer cleanly when Effect scope closes", async () => {
    vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
    let checks = 0;

    const layer = makeAutomationDagServiceLayer({
      qooqiHome: tempHome,
      backgroundPollIntervalMs: 15,
      probes: {
        checkThreadSettled: async () => {
          checks += 1;
          return { settled: false, status: "running" };
        },
      },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* AutomationDagService;
          yield* service.createWait({
            ownerThreadId: ThreadId.makeUnsafe("thread-bg"),
            condition: {
              type: "thread-settled",
              threadId: ThreadId.makeUnsafe("child-bg"),
            },
            pollIntervalSeconds: 5,
            timeoutSeconds: 600,
          });
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 45)));
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(checks).toBeGreaterThanOrEqual(1);
    const checksAfterClose = checks;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(checks).toBe(checksAfterClose);
  });
});
