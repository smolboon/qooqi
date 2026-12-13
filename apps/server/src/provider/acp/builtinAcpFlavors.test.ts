// FILE: builtinAcpFlavors.test.ts
// Purpose: Verifies built-in declarative ACP presets, command wiring, workspace confinement, and Stable beta gating.

import { CUSTOM_ACP_PROVIDERS_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { describe, expect, it } from "vitest";

import {
  BUILTIN_ACP_FLAVORS,
  BUILTIN_ACP_FLAVOR_REGISTRY,
  CLINE_ACP_FLAVOR,
  COPILOT_ACP_FLAVOR,
  HERMES_ACP_FLAVOR,
  KIMI_ACP_FLAVOR,
  MISTRAL_VIBE_ACP_FLAVOR,
  getBuiltinAcpFlavor,
  listEnabledBuiltinAcpFlavors,
} from "./builtinAcpFlavors.ts";

describe("builtinAcpFlavors", () => {
  it("defines the five built-in third-party ACP presets with expected commands and args", () => {
    expect(BUILTIN_ACP_FLAVORS.map((flavor) => flavor.id)).toEqual([
      "copilot",
      "kimi",
      "cline",
      "mistralVibe",
      "hermes",
    ]);

    expect({ command: COPILOT_ACP_FLAVOR.command, args: COPILOT_ACP_FLAVOR.args }).toEqual({
      command: "copilot",
      args: ["--acp"],
    });
    expect({ command: KIMI_ACP_FLAVOR.command, args: KIMI_ACP_FLAVOR.args }).toEqual({
      command: "kimi",
      args: ["acp"],
    });
    expect({ command: CLINE_ACP_FLAVOR.command, args: CLINE_ACP_FLAVOR.args }).toEqual({
      command: "cline",
      args: ["acp"],
    });
    expect({
      command: MISTRAL_VIBE_ACP_FLAVOR.command,
      args: MISTRAL_VIBE_ACP_FLAVOR.args,
    }).toEqual({
      command: "vibe-acp",
      args: [],
    });
    expect({ command: HERMES_ACP_FLAVOR.command, args: HERMES_ACP_FLAVOR.args }).toEqual({
      command: "hermes",
      args: ["acp"],
    });
  });

  it("enforces workspaceConfined: true and customAcpProviders beta gating on every preset", () => {
    for (const flavor of BUILTIN_ACP_FLAVORS) {
      expect(flavor.workspaceConfined).toBe(true);
      expect(flavor.betaFeatureKey).toBe(CUSTOM_ACP_PROVIDERS_BETA_FEATURE);
      expect(flavor.versionProbeArgs).toEqual(["--version"]);
      expect(flavor.installHint?.length).toBeGreaterThan(0);
      expect(getBuiltinAcpFlavor(flavor.id)).toEqual(flavor);
    }
  });

  it("hides all built-in third-party presets on Stable and enables them on pre-release flavors", () => {
    expect(listEnabledBuiltinAcpFlavors("production")).toEqual([]);
    for (const flavor of BUILTIN_ACP_FLAVORS) {
      expect(BUILTIN_ACP_FLAVOR_REGISTRY.isEnabled(flavor.id, "production")).toBe(false);
    }

    for (const desktopFlavor of ["remote", "canary", "cua", "development", "unknown"] as const) {
      expect(listEnabledBuiltinAcpFlavors(desktopFlavor).map((item) => item.id)).toEqual([
        "copilot",
        "kimi",
        "cline",
        "mistralVibe",
        "hermes",
      ]);
    }
  });
});
