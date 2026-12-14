// FILE: wsAutomationExtensionsRpc.test.ts
// Purpose: Verifies owner-only auth, independent Stable beta-gate refusals for
//          `automationWebhooks` and `automationDag`, zero HMAC secret leakage,
//          and end-to-end webhook/DAG/wait RPC operations.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  AgentWaitId,
  AutomationId,
  AutomationLinkEdgeId,
  AutomationWebhookId,
  ProjectId,
  ThreadId,
  WS_METHODS,
} from "@qooqi/contracts";
import {
  AUTOMATION_DAG_BETA_FEATURE,
  AUTOMATION_WEBHOOKS_BETA_FEATURE,
} from "@qooqi/shared/betaFeatures";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeAutomationDagServiceLayer } from "./automationDag/Layers/AutomationDagService";
import {
  AutomationDagService,
  type AutomationDagServiceShape,
} from "./automationDag/Services/AutomationDagService";
import { makeAutomationWebhookServiceLayer } from "./automationWebhooks/Layers/AutomationWebhookService";
import {
  AutomationWebhookError,
  AutomationWebhookService,
  type AutomationWebhookServiceShape,
} from "./automationWebhooks/Services/AutomationWebhookService";
import { CurrentWsSessionRole, type WsSessionRole } from "./wsConnectionSessions";
import { makeAutomationExtensionsRpcHandlers } from "./wsAutomationExtensionsRpc";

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

function makeMockServices() {
  const listWebhooks = vi.fn(() => Effect.succeed([]));
  const registerWebhook = vi.fn(() =>
    Effect.fail(
      new AutomationWebhookError({
        code: "INVALID_CONFIG",
        httpStatus: 400,
        message: "Rejected secret whsec_raw_secret_value_1234567890",
      }),
    ),
  );
  const revokeWebhook = vi.fn(() =>
    Effect.fail(
      new AutomationWebhookError({
        code: "WEBHOOK_NOT_FOUND",
        httpStatus: 404,
        message: "Not found",
      }),
    ),
  );
  const listLinks = vi.fn(() => Effect.succeed([]));
  const addLink = vi.fn(() => Effect.succeed({} as never));
  const removeLink = vi.fn(() => Effect.succeed(false));
  const listWaits = vi.fn(() => Effect.succeed([]));
  const cancelWait = vi.fn(() => Effect.succeed({ wait: {} as never, cancelled: false }));

  const webhooks = {
    enabled: true,
    rootDir: "/tmp/wh",
    listWebhooks,
    registerWebhook,
    revokeWebhook,
  } as unknown as AutomationWebhookServiceShape;
  const dag = {
    enabled: true,
    rootDir: "/tmp/dag",
    listLinks,
    addLink,
    removeLink,
    listWaits,
    cancelWait,
  } as unknown as AutomationDagServiceShape;

  return {
    webhooks,
    dag,
    spies: [
      listWebhooks,
      registerWebhook,
      revokeWebhook,
      listLinks,
      addLink,
      removeLink,
      listWaits,
      cancelWait,
    ],
  };
}

describe("automationExtensions.* RPC handlers", () => {
  it("rejects paired client sessions on all 8 methods with zero service calls", async () => {
    const { webhooks, dag, spies } = makeMockServices();
    const handlers = makeAutomationExtensionsRpcHandlers({
      webhooks,
      dag,
      desktopFlavor: "remote",
    });

    const errors = await Promise.all([
      failureAs("client", handlers[WS_METHODS.automationExtensionsListWebhooks]({})),
      failureAs(
        "client",
        handlers[WS_METHODS.automationExtensionsRegisterWebhook]({
          automationId: AutomationId.makeUnsafe("auto-1"),
          projectId: ProjectId.makeUnsafe("proj-1"),
          name: "Deploy Hook",
          secrets: ["whsec_test_12345"],
        }),
      ),
      failureAs(
        "client",
        handlers[WS_METHODS.automationExtensionsRevokeWebhook]({
          webhookId: AutomationWebhookId.makeUnsafe("wh_1"),
        }),
      ),
      failureAs("client", handlers[WS_METHODS.automationExtensionsListDagLinks]({})),
      failureAs(
        "client",
        handlers[WS_METHODS.automationExtensionsAddDagLink]({
          sourceAutomationId: AutomationId.makeUnsafe("auto-1"),
          targetAutomationId: AutomationId.makeUnsafe("auto-2"),
          triggerOn: "notify-only",
        }),
      ),
      failureAs(
        "client",
        handlers[WS_METHODS.automationExtensionsRemoveDagLink]({
          edgeId: AutomationLinkEdgeId.makeUnsafe("edge-1"),
        }),
      ),
      failureAs("client", handlers[WS_METHODS.automationExtensionsListWaits]({})),
      failureAs(
        "client",
        handlers[WS_METHODS.automationExtensionsCancelWait]({
          waitId: AgentWaitId.makeUnsafe("wait-1"),
        }),
      ),
    ]);

    for (const error of errors) {
      expect(error.message).toBe("Owner authorization is required for this operation.");
    }
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("refuses all 8 methods on Stable (production) with FEATURE_DISABLED and zero I/O", async () => {
    const { webhooks, dag, spies } = makeMockServices();
    const handlers = makeAutomationExtensionsRpcHandlers({
      webhooks,
      dag,
      desktopFlavor: "production",
    });

    const errors = await Promise.all([
      failureAs("owner", handlers[WS_METHODS.automationExtensionsListWebhooks]({})),
      failureAs(
        "owner",
        handlers[WS_METHODS.automationExtensionsRegisterWebhook]({
          automationId: AutomationId.makeUnsafe("auto-1"),
          projectId: ProjectId.makeUnsafe("proj-1"),
          name: "Deploy Hook",
          secrets: ["whsec_test_12345"],
        }),
      ),
      failureAs(
        "owner",
        handlers[WS_METHODS.automationExtensionsRevokeWebhook]({
          webhookId: AutomationWebhookId.makeUnsafe("wh_1"),
        }),
      ),
      failureAs("owner", handlers[WS_METHODS.automationExtensionsListDagLinks]({})),
      failureAs(
        "owner",
        handlers[WS_METHODS.automationExtensionsAddDagLink]({
          sourceAutomationId: AutomationId.makeUnsafe("auto-1"),
          targetAutomationId: AutomationId.makeUnsafe("auto-2"),
          triggerOn: "notify-only",
        }),
      ),
      failureAs(
        "owner",
        handlers[WS_METHODS.automationExtensionsRemoveDagLink]({
          edgeId: AutomationLinkEdgeId.makeUnsafe("edge-1"),
        }),
      ),
      failureAs("owner", handlers[WS_METHODS.automationExtensionsListWaits]({})),
      failureAs(
        "owner",
        handlers[WS_METHODS.automationExtensionsCancelWait]({
          waitId: AgentWaitId.makeUnsafe("wait-1"),
        }),
      ),
    ]);

    for (const error of errors) {
      expect(error.code).toBe("FEATURE_DISABLED");
      expect(error.retryable).toBe(false);
    }
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("enforces webhook and DAG beta flags independently", async () => {
    const { webhooks, dag } = makeMockServices();
    const webhooksOnly = makeAutomationExtensionsRpcHandlers({
      webhooks,
      dag,
      isFeatureEnabled: (feature) => feature === AUTOMATION_WEBHOOKS_BETA_FEATURE,
    });
    expect(
      await as("owner", webhooksOnly[WS_METHODS.automationExtensionsListWebhooks]({})),
    ).toEqual({ webhooks: [] });
    const dagErr = await failureAs(
      "owner",
      webhooksOnly[WS_METHODS.automationExtensionsListDagLinks]({}),
    );
    expect(dagErr.code).toBe("FEATURE_DISABLED");

    const dagOnly = makeAutomationExtensionsRpcHandlers({
      webhooks,
      dag,
      isFeatureEnabled: (feature) => feature === AUTOMATION_DAG_BETA_FEATURE,
    });
    expect(await as("owner", dagOnly[WS_METHODS.automationExtensionsListDagLinks]({}))).toEqual({
      links: [],
    });
    const whErr = await failureAs(
      "owner",
      dagOnly[WS_METHODS.automationExtensionsListWebhooks]({}),
    );
    expect(whErr.code).toBe("FEATURE_DISABLED");
  });

  it("scrubs submitted HMAC signing secrets from registerWebhook failure messages", async () => {
    const { webhooks, dag } = makeMockServices();
    const handlers = makeAutomationExtensionsRpcHandlers({
      webhooks,
      dag,
      desktopFlavor: "remote",
    });

    const submittedSecret = "whsec_raw_secret_value_1234567890";
    const error = await failureAs(
      "owner",
      handlers[WS_METHODS.automationExtensionsRegisterWebhook]({
        automationId: AutomationId.makeUnsafe("auto-1"),
        projectId: ProjectId.makeUnsafe("proj-1"),
        name: "Deploy Hook",
        secrets: [submittedSecret],
      }),
    );
    expect(error.code).toBe("INVALID_CONFIG");
    expect(error.message).not.toContain(submittedSecret);
    expect(error.message).toContain("[redacted]");
  });

  it("executes webhook, DAG link, and wait lifecycles end-to-end without ever returning raw HMAC secrets", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-ws-auto-ext-"));
    tempDirs.push(tmpDir);
    const webhookLayer = makeAutomationWebhookServiceLayer({
      rootDir: path.join(tmpDir, "webhooks"),
      enabled: true,
    });
    const dagLayer = makeAutomationDagServiceLayer({
      rootDir: path.join(tmpDir, "dag"),
      enabled: true,
    });

    const hmacSecret = "super_sensitive_hmac_signing_key_99999";

    await Effect.runPromise(
      Effect.gen(function* () {
        const webhooks = yield* AutomationWebhookService;
        const dag = yield* AutomationDagService;
        const handlers = makeAutomationExtensionsRpcHandlers({
          webhooks,
          dag,
          desktopFlavor: "development",
        });

        const registered = yield* handlers[WS_METHODS.automationExtensionsRegisterWebhook]({
          automationId: AutomationId.makeUnsafe("auto-a"),
          projectId: ProjectId.makeUnsafe("proj-a"),
          name: "CI Trigger",
          secrets: [hmacSecret],
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));

        expect(registered.webhook.signingSecretRef).toMatch(/^whsec_ref_/);
        expect(JSON.stringify(registered)).not.toContain(hmacSecret);

        const listed = yield* handlers[WS_METHODS.automationExtensionsListWebhooks]({
          projectId: ProjectId.makeUnsafe("proj-a"),
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(listed.webhooks).toHaveLength(1);
        expect(JSON.stringify(listed)).not.toContain(hmacSecret);

        const revoked = yield* handlers[WS_METHODS.automationExtensionsRevokeWebhook]({
          webhookId: registered.webhook.id,
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(revoked.webhook.enabled).toBe(false);
        expect(revoked.webhook.revokedAt).not.toBeNull();
        expect(JSON.stringify(revoked)).not.toContain(hmacSecret);

        const added = yield* handlers[WS_METHODS.automationExtensionsAddDagLink]({
          sourceAutomationId: AutomationId.makeUnsafe("auto-a"),
          targetAutomationId: AutomationId.makeUnsafe("auto-b"),
          triggerOn: "always",
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(added.link.sourceAutomationId).toBe("auto-a");

        const cycleErr = yield* handlers[WS_METHODS.automationExtensionsAddDagLink]({
          sourceAutomationId: AutomationId.makeUnsafe("auto-b"),
          targetAutomationId: AutomationId.makeUnsafe("auto-a"),
          triggerOn: "always",
        }).pipe(Effect.flip, Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(cycleErr.code).toBe("CYCLE_DETECTED");

        const links = yield* handlers[WS_METHODS.automationExtensionsListDagLinks]({
          sourceAutomationId: AutomationId.makeUnsafe("auto-a"),
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(links.links).toHaveLength(1);

        const removed = yield* handlers[WS_METHODS.automationExtensionsRemoveDagLink]({
          edgeId: added.link.id,
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(removed).toEqual({ edgeId: added.link.id, removed: true });

        const createdWait = yield* dag.createWait({
          ownerThreadId: ThreadId.makeUnsafe("thread-1"),
          condition: {
            type: "timer",
            wakeAt: new Date(Date.now() + 60_000).toISOString(),
          },
          timeoutSeconds: 300,
        });
        const waits = yield* handlers[WS_METHODS.automationExtensionsListWaits]({
          status: "waiting",
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(waits.waits).toHaveLength(1);

        const cancelled = yield* handlers[WS_METHODS.automationExtensionsCancelWait]({
          waitId: createdWait.wait.id,
          reason: "Operator cancelled",
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(cancelled.cancelled).toBe(true);
        expect(cancelled.wait.status).toBe("cancelled");
      }).pipe(Effect.provide(webhookLayer), Effect.provide(dagLayer)),
    );
  });
});
