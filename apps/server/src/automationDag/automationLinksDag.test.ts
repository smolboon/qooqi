import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AUTOMATION_DAG_MAX_CASCADE_DEPTH,
  AUTOMATION_DAG_MAX_FAN_OUT,
  AutomationCascadeId,
  AutomationId,
  AutomationLinkEdgeId,
  AutomationRunId,
  type AutomationCascadeLineage,
  type AutomationLinkEdge,
} from "@qooqi/contracts";

import { supportsPosixPermissions } from "../privatePathPermissions.ts";
import { clearRegisteredSecrets, registerSecretValue } from "../secrets/runtimeSecretRedaction.ts";
import {
  AUTOMATION_DAG_UNTRUSTED_UPSTREAM_NOTICE,
  AutomationLinksStore,
  planAutomationDagDispatches,
  verifyDagAcyclic,
} from "./automationLinksDag.ts";
import { AutomationDagError } from "./errors.ts";
import { AUTOMATION_DAG_REDACTED_PLACEHOLDER } from "./secretRedaction.ts";
import {
  AUTOMATION_DAG_DIR_MODE,
  AUTOMATION_DAG_FILE_MODE,
  AUTOMATION_DAG_LINKS_FILENAME,
  resolveAutomationDagRootDir,
} from "./storagePaths.ts";

const autoId = (value: string) => AutomationId.makeUnsafe(value);
const runId = (value: string) => AutomationRunId.makeUnsafe(value);
const edgeId = (value: string) => AutomationLinkEdgeId.makeUnsafe(value);

describe("automationLinksDag engine and store", () => {
  let tempHome: string;
  let rootDir: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-automation-dag-links-"));
    rootDir = resolveAutomationDagRootDir(tempHome);
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("rejects self-loops, 2-node cycles, and 5-node cycles BEFORE persisting to disk", async () => {
    const store = new AutomationLinksStore({ rootDir });

    // Self-loop A -> A must fail before links.json is even created.
    await expect(
      store.addEdge({
        sourceAutomationId: autoId("a"),
        targetAutomationId: autoId("a"),
        triggerOn: "notify-only",
      }),
    ).rejects.toMatchObject({ code: "CYCLE_DETECTED" });

    await expect(fs.access(path.join(rootDir, AUTOMATION_DAG_LINKS_FILENAME))).rejects.toThrow();

    // 2-node cycle: A -> B succeeds, B -> A rejected.
    await store.addEdge({
      id: edgeId("e-ab"),
      sourceAutomationId: autoId("a"),
      targetAutomationId: autoId("b"),
      triggerOn: "notify-only",
    });

    await expect(
      store.addEdge({
        id: edgeId("e-ba"),
        sourceAutomationId: autoId("b"),
        targetAutomationId: autoId("a"),
        triggerOn: "always",
      }),
    ).rejects.toMatchObject({ code: "CYCLE_DETECTED" });

    // 5-node cycle: A -> B -> C -> D -> E, then E -> A rejected (even if disabled!).
    await store.addEdge({
      id: edgeId("e-bc"),
      sourceAutomationId: autoId("b"),
      targetAutomationId: autoId("c"),
      triggerOn: "notify-only",
    });
    await store.addEdge({
      id: edgeId("e-cd"),
      sourceAutomationId: autoId("c"),
      targetAutomationId: autoId("d"),
      triggerOn: "notify-only",
    });
    await store.addEdge({
      id: edgeId("e-de"),
      sourceAutomationId: autoId("d"),
      targetAutomationId: autoId("e"),
      triggerOn: "notify-only",
    });

    let cycleErr: unknown;
    try {
      await store.addEdge({
        id: edgeId("e-ea"),
        sourceAutomationId: autoId("e"),
        targetAutomationId: autoId("a"),
        triggerOn: "notify-only",
        enabled: false,
      });
    } catch (error) {
      cycleErr = error;
    }
    expect(cycleErr).toBeInstanceOf(AutomationDagError);
    expect((cycleErr as AutomationDagError).code).toBe("CYCLE_DETECTED");
    expect((cycleErr as AutomationDagError).details?.cyclePath).toEqual([
      "e",
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);

    // Updating an existing edge to close a cycle is also rejected without altering disk state.
    await expect(
      store.updateEdge({
        id: edgeId("e-de"),
        targetAutomationId: autoId("a"),
      }),
    ).rejects.toMatchObject({ code: "CYCLE_DETECTED" });

    // Reload from disk and verify only the 4 valid edges were persisted.
    const reloadedStore = new AutomationLinksStore({ rootDir });
    const persisted = await reloadedStore.listEdges();
    expect(persisted.map((edge) => edge.id)).toEqual(["e-ab", "e-bc", "e-cd", "e-de"]);
    expect(verifyDagAcyclic(persisted).acyclic).toBe(true);
  });

  it("permits valid diamond DAGs and rejects tampered cyclic links.json on load", async () => {
    const store = new AutomationLinksStore({ rootDir });
    await store.addEdge({
      sourceAutomationId: autoId("root"),
      targetAutomationId: autoId("left"),
      triggerOn: "notify-only",
    });
    await store.addEdge({
      sourceAutomationId: autoId("root"),
      targetAutomationId: autoId("right"),
      triggerOn: "notify-only",
    });
    await store.addEdge({
      sourceAutomationId: autoId("left"),
      targetAutomationId: autoId("join"),
      triggerOn: "notify-only",
    });
    await store.addEdge({
      sourceAutomationId: autoId("right"),
      targetAutomationId: autoId("join"),
      triggerOn: "notify-only",
    });

    const edges = await store.listEdges();
    expect(edges).toHaveLength(4);
    expect(verifyDagAcyclic(edges).acyclic).toBe(true);

    // Tamper with links.json directly to inject a cycle and ensure reload refuses it via Kahn check.
    const linksPath = path.join(rootDir, AUTOMATION_DAG_LINKS_FILENAME);
    await fs.writeFile(
      linksPath,
      JSON.stringify({
        version: 1,
        updatedAt: "2026-12-14T00:00:00.000Z",
        edges: [
          {
            id: "x1",
            sourceAutomationId: "n1",
            targetAutomationId: "n2",
            triggerOn: "always",
            enabled: true,
          },
          {
            id: "x2",
            sourceAutomationId: "n2",
            targetAutomationId: "n1",
            triggerOn: "always",
            enabled: true,
          },
        ],
      }),
      "utf8",
    );

    const reader = new AutomationLinksStore({ rootDir });
    await expect(reader.listEdges()).rejects.toMatchObject({ code: "CYCLE_DETECTED" });
  });

  it("enforces the per-source fan-out cap (16) and frees capacity when edges are removed", async () => {
    const store = new AutomationLinksStore({ rootDir });
    const addedIds: AutomationLinkEdgeId[] = [];

    for (let index = 0; index < AUTOMATION_DAG_MAX_FAN_OUT; index += 1) {
      const edge = await store.addEdge({
        sourceAutomationId: autoId("hub"),
        targetAutomationId: autoId(`target-${String(index).padStart(2, "0")}`),
        triggerOn: "notify-only",
      });
      addedIds.push(edge.id);
    }

    await expect(
      store.addEdge({
        sourceAutomationId: autoId("hub"),
        targetAutomationId: autoId("target-overflow"),
        triggerOn: "notify-only",
      }),
    ).rejects.toMatchObject({ code: "FAN_OUT_LIMIT_EXCEEDED" });

    // Removing one edge frees a slot.
    expect(await store.removeEdge(addedIds[0]!)).toBe(true);
    const replacement = await store.addEdge({
      sourceAutomationId: autoId("hub"),
      targetAutomationId: autoId("target-replacement"),
      triggerOn: "notify-only",
    });
    expect(replacement.targetAutomationId).toBe("target-replacement");
  });

  it("enforces max cascade depth 8 across a 10-node chain and blocks revisited lineage nodes", () => {
    const edges: AutomationLinkEdge[] = [];
    for (let i = 0; i < 10; i += 1) {
      edges.push({
        id: edgeId(`hop-${i}`),
        sourceAutomationId: autoId(`node-${i}`),
        targetAutomationId: autoId(`node-${i + 1}`),
        triggerOn: "always",
        enabled: true,
      });
    }

    let lineage: AutomationCascadeLineage | null = null;
    for (let hop = 0; hop < AUTOMATION_DAG_MAX_CASCADE_DEPTH; hop += 1) {
      const plan = planAutomationDagDispatches(
        edges,
        {
          sourceAutomationId: autoId(`node-${hop}`),
          sourceRunId: runId(`run-${hop}`),
          status: "succeeded",
          decision: "notify",
          settledAt: "2026-12-14T12:00:00.000Z",
          lineage,
        },
        { createCascadeId: () => AutomationCascadeId.makeUnsafe("cascade-fixed") },
      );

      expect(plan.cascadeDepthExceeded).toBe(false);
      expect(plan.dispatches).toHaveLength(1);
      expect(plan.dispatches[0]!.targetAutomationId).toBe(`node-${hop + 1}`);
      expect(plan.dispatches[0]!.nextLineage.depth).toBe(hop + 1);
      expect(plan.dispatches[0]!.nextLineage.cascadeId).toBe("cascade-fixed");
      lineage = plan.dispatches[0]!.nextLineage;
    }

    // At depth 8, hop 9 (node-8 -> node-9) MUST be blocked!
    expect(lineage?.depth).toBe(8);
    const blockedPlan = planAutomationDagDispatches(edges, {
      sourceAutomationId: autoId("node-8"),
      sourceRunId: runId("run-8"),
      status: "succeeded",
      decision: "notify",
      settledAt: "2026-12-14T12:05:00.000Z",
      lineage,
    });
    expect(blockedPlan.cascadeDepthExceeded).toBe(true);
    expect(blockedPlan.dispatches).toEqual([]);
    expect(blockedPlan.skipped).toEqual([
      {
        edgeId: edgeId("hop-8"),
        targetAutomationId: autoId("node-9"),
        triggerOn: "always",
        reason: "max-cascade-depth-exceeded",
      },
    ]);

    // Lineage cycle guard blocks revisiting an already-visited automation even at depth < 8.
    const revisitPlan = planAutomationDagDispatches(edges, {
      sourceAutomationId: autoId("node-1"),
      sourceRunId: runId("run-revisit"),
      status: "succeeded",
      decision: "notify",
      settledAt: "2026-12-14T12:06:00.000Z",
      lineage: {
        cascadeId: AutomationCascadeId.makeUnsafe("cascade-revisit"),
        rootAutomationId: autoId("node-2"),
        rootRunId: runId("run-root"),
        depth: 1,
        visitedAutomationIds: [autoId("node-2"), autoId("node-1")],
      },
    });
    expect(revisitPlan.dispatches).toEqual([]);
    expect(revisitPlan.skipped[0]?.reason).toBe("lineage-cycle-detected");
  });

  it("short-circuits silent runs for notify-only while honoring always and on-error triggers", () => {
    const edges: readonly AutomationLinkEdge[] = [
      {
        id: edgeId("e-notify"),
        sourceAutomationId: autoId("src"),
        targetAutomationId: autoId("dst-notify"),
        triggerOn: "notify-only",
        enabled: true,
      },
      {
        id: edgeId("e-always"),
        sourceAutomationId: autoId("src"),
        targetAutomationId: autoId("dst-always"),
        triggerOn: "always",
        enabled: true,
      },
      {
        id: edgeId("e-error"),
        sourceAutomationId: autoId("src"),
        targetAutomationId: autoId("dst-error"),
        triggerOn: "on-error",
        enabled: true,
      },
      {
        id: edgeId("e-disabled"),
        sourceAutomationId: autoId("src"),
        targetAutomationId: autoId("dst-disabled"),
        triggerOn: "always",
        enabled: false,
      },
    ];

    // 1. Silent succeeded run -> notify-only short-circuits, always dispatches, on-error skipped.
    const silentPlan = planAutomationDagDispatches(edges, {
      sourceAutomationId: autoId("src"),
      sourceRunId: runId("run-silent"),
      status: "succeeded",
      decision: "silent",
      settledAt: "2026-12-14T10:00:00.000Z",
    });
    expect(silentPlan.dispatches.map((d) => d.targetAutomationId)).toEqual(["dst-always"]);
    expect(silentPlan.skipped).toEqual([
      {
        edgeId: edgeId("e-disabled"),
        targetAutomationId: autoId("dst-disabled"),
        triggerOn: "always",
        reason: "edge-disabled",
      },
      {
        edgeId: edgeId("e-error"),
        targetAutomationId: autoId("dst-error"),
        triggerOn: "on-error",
        reason: "trigger-condition-not-met",
      },
      {
        edgeId: edgeId("e-notify"),
        targetAutomationId: autoId("dst-notify"),
        triggerOn: "notify-only",
        reason: "silent-run-short-circuited",
      },
    ]);

    // 2. Notify succeeded run -> notify-only + always dispatch, on-error skipped.
    const notifyPlan = planAutomationDagDispatches(edges, {
      sourceAutomationId: autoId("src"),
      sourceRunId: runId("run-notify"),
      status: "succeeded",
      decision: "notify",
      settledAt: "2026-12-14T10:05:00.000Z",
    });
    expect(notifyPlan.dispatches.map((d) => d.targetAutomationId)).toEqual([
      "dst-always",
      "dst-notify",
    ]);

    // 3. Failed run -> always + on-error dispatch, notify-only skipped.
    const failedPlan = planAutomationDagDispatches(edges, {
      sourceAutomationId: autoId("src"),
      sourceRunId: runId("run-failed"),
      status: "failed",
      decision: "notify",
      error: "Database unreachable",
      settledAt: "2026-12-14T10:10:00.000Z",
    });
    expect(failedPlan.dispatches.map((d) => d.targetAutomationId)).toEqual([
      "dst-always",
      "dst-error",
    ]);

    // 4. Cancelled run -> nothing dispatches.
    const cancelledPlan = planAutomationDagDispatches(edges, {
      sourceAutomationId: autoId("src"),
      sourceRunId: runId("run-cancelled"),
      status: "cancelled",
      decision: "continue",
      settledAt: "2026-12-14T10:15:00.000Z",
    });
    expect(cancelledPlan.dispatches).toEqual([]);
  });

  it("maps outputs, redacts secrets, frames context as untrusted data, and enforces 0700/0600 permissions without touching state.sqlite", async () => {
    const dynamicSecret = "dag-cascade-secret-token-xyz123";
    registerSecretValue(dynamicSecret);

    const userdataDir = path.join(tempHome, "userdata");
    await fs.mkdir(userdataDir, { recursive: true });
    const mainDbPath = path.join(userdataDir, "state.sqlite");
    await fs.writeFile(mainDbPath, "DO-NOT-TOUCH-MAIN-DB", "utf8");

    const store = new AutomationLinksStore({ rootDir });
    await store.addEdge({
      id: edgeId("e-mapped"),
      sourceAutomationId: autoId("upstream"),
      targetAutomationId: autoId("downstream-b"),
      triggerOn: "notify-only",
      outputMapping: {
        status: "upstreamStatus",
        details: "upstreamDetails",
      },
    });
    await store.addEdge({
      id: edgeId("e-all"),
      sourceAutomationId: autoId("upstream"),
      targetAutomationId: autoId("downstream-a"),
      triggerOn: "notify-only",
    });

    const plan = await store.planDispatches({
      sourceAutomationId: autoId("upstream"),
      sourceRunId: runId("run-1"),
      status: "succeeded",
      decision: "notify",
      typedOutput: {
        status: "degraded",
        details: `Leak check sk-proj-1234567890abcdef and ${dynamicSecret}`,
        extraCount: 4,
      },
      summary: `Summary with ${dynamicSecret}`,
      settledAt: "2026-12-14T11:00:00.000Z",
    });

    // Deterministic ordering: downstream-a before downstream-b regardless of insertion order.
    expect(plan.dispatches.map((d) => d.targetAutomationId)).toEqual([
      "downstream-a",
      "downstream-b",
    ]);

    const mappedContext = plan.dispatches[1]!.context;
    expect(mappedContext.mappedOutputs).toEqual({
      upstreamStatus: "degraded",
      upstreamDetails: `Leak check ${AUTOMATION_DAG_REDACTED_PLACEHOLDER} and ${AUTOMATION_DAG_REDACTED_PLACEHOLDER}`,
    });
    expect(mappedContext.redactedFields).toEqual(["upstreamDetails"]);
    expect(mappedContext.summary).toBe(`Summary with ${AUTOMATION_DAG_REDACTED_PLACEHOLDER}`);
    expect(mappedContext.untrustedDataNotice).toBe(AUTOMATION_DAG_UNTRUSTED_UPSTREAM_NOTICE);
    expect(mappedContext.renderedContextBlock).toContain(AUTOMATION_DAG_UNTRUSTED_UPSTREAM_NOTICE);
    expect(mappedContext.renderedContextBlock).toContain(
      "--- BEGIN UNTRUSTED UPSTREAM AUTOMATION DATA ---",
    );
    expect(mappedContext.renderedContextBlock).not.toContain(dynamicSecret);
    expect(mappedContext.renderedContextBlock).not.toContain("sk-proj-");

    // Verify isolated 0700/0600 permissions and untouched state.sqlite.
    expect(await fs.readFile(mainDbPath, "utf8")).toBe("DO-NOT-TOUCH-MAIN-DB");
    if (supportsPosixPermissions()) {
      const dirStat = await fs.lstat(rootDir);
      const fileStat = await fs.lstat(path.join(rootDir, AUTOMATION_DAG_LINKS_FILENAME));
      expect(dirStat.mode & 0o777).toBe(AUTOMATION_DAG_DIR_MODE);
      expect(fileStat.mode & 0o777).toBe(AUTOMATION_DAG_FILE_MODE);
    }

    // Symlinked links.json must be rejected.
    const symlinkTarget = path.join(tempHome, "outside.json");
    await fs.writeFile(symlinkTarget, "{}", "utf8");
    const linksFile = path.join(rootDir, AUTOMATION_DAG_LINKS_FILENAME);
    await fs.rm(linksFile);
    await fs.symlink(symlinkTarget, linksFile);

    const symlinkReader = new AutomationLinksStore({ rootDir });
    await expect(symlinkReader.listEdges()).rejects.toMatchObject({
      code: "PATH_CONTAINMENT_VIOLATION",
    });
  });
});
