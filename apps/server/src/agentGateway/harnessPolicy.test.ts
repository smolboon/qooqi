import { assert, describe, it } from "@effect/vitest";
import { AUTOMATION_AUTHORING_GUIDANCE } from "./automationAuthoringGuidance.ts";

import {
  renderQooqiHarnessPolicy,
  QOOQI_HARNESS_POLICY_MARKER,
  takeQooqiHarnessPolicyForProviderSession,
  takeQooqiHarnessPolicyTextPartForProviderSession,
  takeQooqiHarnessPolicyForSession,
} from "./harnessPolicy.ts";

describe("Qooqi harness policy", () => {
  it("defers duplicate automation authoring text while preserving tool routing and run rules", () => {
    const inline = renderQooqiHarnessPolicy({ gatewayControlAvailable: true });
    const deferred = renderQooqiHarnessPolicy({
      gatewayControlAvailable: true,
      automationAuthoring: "tool-descriptions",
    });
    assert.equal(deferred, inline.replace(`${AUTOMATION_AUTHORING_GUIDANCE}\n`, ""));
    assert.include(deferred, "qooqi_create_automation");
    assert.include(deferred, "qooqi_view_automation");
    assert.include(deferred, "qooqi_report_automation_result");
    assert.include(deferred, "fastInterval: true only when the user explicitly accepts");
  });

  it("never advertises gateway mutation to providers without scoped MCP", () => {
    const policy = renderQooqiHarnessPolicy({ gatewayControlAvailable: false });
    assert.include(policy, "Qooqi MCP control is unavailable");
    assert.notInclude(policy, "qooqi_write_artifact");
    assert.include(
      renderQooqiHarnessPolicy({ gatewayControlAvailable: true }),
      "qooqi_write_artifact",
    );
    assert.notInclude(policy, "Use qooqi_create_threads for each exact batch");
  });

  it("delivers a private host-context block once per provider session", () => {
    const state: { harnessPolicyDelivered?: boolean } = {};
    assert.include(
      takeQooqiHarnessPolicyForSession(state, { gatewayControlAvailable: true }) ?? "",
      "<qooqi_host_context>",
    );
    assert.isNull(takeQooqiHarnessPolicyForSession(state, { gatewayControlAvailable: true }));

    const partState: { harnessPolicyDelivered?: boolean } = {};
    const input = { provider: "cursor", scopedGatewayConnectionAvailable: true } as const;
    assert.include(
      takeQooqiHarnessPolicyTextPartForProviderSession(partState, input)?.text ?? "",
      QOOQI_HARNESS_POLICY_MARKER,
    );
    assert.isNull(takeQooqiHarnessPolicyTextPartForProviderSession(partState, input));
  });

  it("keeps OpenCode and Pi identity-only until scoped setup succeeds", () => {
    for (const provider of ["opencode", "pi"] as const) {
      const text =
        takeQooqiHarnessPolicyForProviderSession(
          {},
          { provider, scopedGatewayConnectionAvailable: false },
        ) ?? "";
      assert.include(text, QOOQI_HARNESS_POLICY_MARKER, provider);
      assert.include(text, "Qooqi MCP control is unavailable", provider);
      assert.notInclude(text, "Use qooqi_create_threads for each exact batch", provider);
    }
  });

  it("tells every session that Mermaid fences render as diagrams", () => {
    for (const gatewayControlAvailable of [true, false] as const) {
      const policy = renderQooqiHarnessPolicy({ gatewayControlAvailable });
      assert.include(policy, "Mermaid fences render as diagrams");
      assert.include(policy, "50,000 characters");
      assert.include(policy, "invalid or oversized diagrams fall back to their source");
    }
  });

  it("keeps the gateway policy below its prompt budget", () => {
    assert.isAtMost(renderQooqiHarnessPolicy({ gatewayControlAvailable: true }).length, 6_250);
    assert.isAtMost(
      renderQooqiHarnessPolicy({ gatewayControlAvailable: true, inlineVisuals: true }).length,
      6_380,
    );
  });

  it("points to qooqi_show_visual only when the session can call it", () => {
    const visualLine = "call qooqi_show_visual and place its block in your reply";
    const sites = renderQooqiHarnessPolicy({ gatewayControlAvailable: true, inlineVisuals: true });
    assert.include(sites, "website=local");
    assert.include(sites, "website=share");
    assert.notInclude(
      renderQooqiHarnessPolicy({ gatewayControlAvailable: true, inlineVisuals: false }),
      "qooqi_show_visual",
    );
    assert.include(
      renderQooqiHarnessPolicy({ gatewayControlAvailable: true, inlineVisuals: true }),
      visualLine,
    );
    assert.notInclude(renderQooqiHarnessPolicy({ gatewayControlAvailable: true }), visualLine);
    assert.notInclude(
      renderQooqiHarnessPolicy({ gatewayControlAvailable: false, inlineVisuals: true }),
      visualLine,
    );
  });

  it("withholds device guidance from sessions with no gateway control", () => {
    const policy = renderQooqiHarnessPolicy({ gatewayControlAvailable: false });

    assert.notInclude(policy, "device_list");
    assert.notInclude(policy, "device_describe_ui");
  });

  it("includes Computer tool guidance only when the session can use Computer", () => {
    for (const gatewayControlAvailable of [true, false] as const) {
      for (const enableComputerControl of [true, false, undefined] as const) {
        const policy = renderQooqiHarnessPolicy({
          gatewayControlAvailable,
          ...(enableComputerControl === undefined ? {} : { enableComputerControl }),
        });
        const scope = `${gatewayControlAvailable}/${enableComputerControl}`;
        if (gatewayControlAvailable && enableComputerControl === true) {
          assert.include(policy, "## Qooqi computer use", scope);
          assert.include(policy, "The computer_* tools are live on this session", scope);
        } else {
          assert.notInclude(policy, "## Qooqi computer use", scope);
          assert.notInclude(policy, "computer_", scope);
          assert.notInclude(policy, "turn Computer control on in Settings", scope);
        }
      }
    }
  });
});

it("adds Computer guidance only for an explicitly enabled scoped session across all providers", () => {
  const providers = [
    "codex",
    "claudeAgent",
    "cursor",
    "grok",
    "droid",
    "devin",
    "opencode",
    "pi",
    "antigravity",
  ] as const;
  for (const provider of providers) {
    const off = takeQooqiHarnessPolicyForProviderSession(
      {},
      { provider, scopedGatewayConnectionAvailable: true },
    );
    const explicitOff = takeQooqiHarnessPolicyForProviderSession(
      { enableComputerControl: false },
      { provider, scopedGatewayConnectionAvailable: true },
    );
    assert.strictEqual(off, explicitOff);
    assert.notInclude(off ?? "", "## Qooqi computer use");
    assert.notInclude(off ?? "", "computer_", provider);
    const state = { enableComputerControl: true };
    const on =
      takeQooqiHarnessPolicyForProviderSession(state, {
        provider,
        scopedGatewayConnectionAvailable: true,
      }) ?? "";
    assert.equal(on.split("## Qooqi computer use").length - 1, 1, provider);
    assert.include(on, "never replay it");
    assert.isNull(
      takeQooqiHarnessPolicyForProviderSession(state, {
        provider,
        scopedGatewayConnectionAvailable: true,
      }),
    );
    assert.notInclude(
      takeQooqiHarnessPolicyForProviderSession(
        { enableComputerControl: true },
        { provider, scopedGatewayConnectionAvailable: false },
      ) ?? "",
      "## Qooqi computer use",
    );
  }
});
