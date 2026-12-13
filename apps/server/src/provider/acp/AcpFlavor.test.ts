// FILE: AcpFlavor.test.ts
// Purpose: Verifies Effect Schema validation, command/slug security rules, defaults, and duplicate rejection for ACP flavors.

import { CUSTOM_ACP_PROVIDERS_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  AcpFlavorValidationError,
  createAcpFlavorRegistry,
  createAcpFlavorRegistrySync,
  decodeAcpFlavorDefinition,
  decodeAcpFlavorDefinitionSync,
  isAcpFlavorEnabledForDesktopFlavor,
  isSafeAcpArg,
  isSafeAcpCommand,
  isSafeAcpSlug,
} from "./AcpFlavor.ts";

describe("AcpFlavor validation & defaults", () => {
  it("applies secure defaults for minimal third-party ACP flavor definitions", () => {
    const decoded = decodeAcpFlavorDefinitionSync({
      id: "acmeAcp",
      displayName: "  Acme ACP  ",
      command: "acme-agent",
    });

    expect(decoded.id).toBe("acmeAcp");
    expect(decoded.displayName).toBe("Acme ACP");
    expect(decoded.command).toBe("acme-agent");
    expect(decoded.args).toEqual([]);
    expect(decoded.authStrategy).toBe("on-demand");
    expect(decoded.workspaceConfined).toBe(true);
    expect(decoded.versionProbeArgs).toEqual(["--version"]);
    expect(decoded.betaFeatureKey).toBe(CUSTOM_ACP_PROVIDERS_BETA_FEATURE);
    expect(decoded.capabilities).toEqual({
      fork: false,
      resume: true,
      modes: true,
      models: true,
      images: false,
      elicitation: true,
      commands: true,
    });
  });

  it("accepts full declarative definitions including Windows drive paths and timeouts", () => {
    const decoded = decodeAcpFlavorDefinitionSync({
      id: "custom_agent-1",
      displayName: "Custom Agent",
      command: "C:\\Program Files\\CustomAgent\\agent.exe",
      args: ["--acp", "--model=fast"],
      authStrategy: "always",
      preferredAuthMethodIds: ["api_key", "oauth"],
      startupTimeouts: {
        initializeMs: 15_000,
        authenticateMs: 25_000,
        sessionSetupMs: 15_000,
        totalMs: 45_000,
      },
      workspaceConfined: true,
      capabilities: {
        fork: true,
        resume: true,
        modes: true,
        models: true,
        images: true,
      },
      versionProbeArgs: ["version", "--json"],
      installHint: "Install via npm install -g custom-agent",
      betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
      env: {
        CUSTOM_API_ENDPOINT: "https://api.example.com",
      },
    });

    expect(decoded.authStrategy).toBe("always");
    expect(decoded.capabilities.fork).toBe(true);
    expect(decoded.capabilities.images).toBe(true);
    expect(decoded.startupTimeouts?.totalMs).toBe(45_000);
    expect(decoded.env).toEqual({ CUSTOM_API_ENDPOINT: "https://api.example.com" });
  });

  it.each([
    ["empty slug", ""],
    ["uppercase leading char", "Copilot"],
    ["leading digit", "1agent"],
    ["path traversal", "../escape"],
    ["slash in slug", "foo/bar"],
    ["backslash in slug", "foo\\bar"],
    ["dots in slug", "foo.bar"],
    ["spaces in slug", "foo bar"],
    ["shell metacharacter", "foo;rm"],
    ["control char", "foo\nbar"],
    ["reserved prototype name", "constructor"],
    ["reserved __proto__", "__proto__"],
    ["overlong slug", `a${"b".repeat(64)}`],
  ])("rejects unsafe flavor id: %s", (_label, badId) => {
    expect(isSafeAcpSlug(badId)).toBe(false);
    expect(() =>
      decodeAcpFlavorDefinitionSync({
        id: badId,
        displayName: "Bad",
        command: "good-cli",
      }),
    ).toThrow(AcpFlavorValidationError);
  });

  it.each([
    ["empty command", ""],
    ["whitespace-only command", "   "],
    ["leading/trailing whitespace", " copilot "],
    ["inline arguments in bare command", "copilot --acp"],
    ["semicolon chaining", "copilot;rm"],
    ["logical AND chaining", "copilot&&id"],
    ["pipe", "copilot|sh"],
    ["backtick substitution", "copilot`id`"],
    ["command substitution", "$(whoami)"],
    ["redirection", "copilot>/tmp/out"],
    ["control char newline", "copilot\nid"],
    ["NUL byte", "copilot\u0000"],
    ["relative traversal", "../evil"],
    ["nested traversal", "/usr/bin/../../evil"],
    ["UNC network path", "\\\\attacker\\share\\evil.exe"],
    ["POSIX backslash escape", "copilot\\--acp"],
    ["bare POSIX shell", "sh"],
    ["absolute bash shell", "/bin/bash"],
    ["Windows cmd.exe", "C:\\Windows\\System32\\cmd.exe"],
    ["PowerShell", "pwsh"],
  ])("rejects unsafe command: %s", (_label, badCommand) => {
    expect(isSafeAcpCommand(badCommand)).toBe(false);
    expect(() =>
      decodeAcpFlavorDefinitionSync({
        id: "validId",
        displayName: "Valid",
        command: badCommand,
      }),
    ).toThrow(AcpFlavorValidationError);
  });

  it.each([
    ["empty arg", ""],
    ["semicolon", ";rm -rf /"],
    ["pipe", "|cat"],
    ["ampersand", "&&whoami"],
    ["subshell", "$(id)"],
    ["backticks", "`id`"],
    ["redirection", ">/tmp/x"],
    ["control newline", "flag\ninjected"],
    ["NUL byte", "--flag\u0000extra"],
    ["quotes", "'quoted'"],
  ])("rejects unsafe arg in args and versionProbeArgs: %s", (_label, badArg) => {
    expect(isSafeAcpArg(badArg)).toBe(false);
    expect(() =>
      decodeAcpFlavorDefinitionSync({
        id: "validId",
        displayName: "Valid",
        command: "good-cli",
        args: ["--acp", badArg],
      }),
    ).toThrow(AcpFlavorValidationError);
    expect(() =>
      decodeAcpFlavorDefinitionSync({
        id: "validId",
        displayName: "Valid",
        command: "good-cli",
        versionProbeArgs: [badArg],
      }),
    ).toThrow(AcpFlavorValidationError);
  });

  it("rejects dangerous environment override keys and control chars in displayName/installHint", async () => {
    for (const dangerousKey of [
      "QOOQI_AUTH_TOKEN",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "BUN_OPTIONS",
      "ELECTRON_RUN_AS_NODE",
    ]) {
      const exit = await Effect.runPromiseExit(
        decodeAcpFlavorDefinition({
          id: "validId",
          displayName: "Valid",
          command: "good-cli",
          env: { [dangerousKey]: "1" },
        }),
      );
      expect(exit._tag).toBe("Failure");
    }

    expect(() =>
      decodeAcpFlavorDefinitionSync({
        id: "validId",
        displayName: "Bad\nName",
        command: "good-cli",
      }),
    ).toThrow(AcpFlavorValidationError);

    expect(() =>
      decodeAcpFlavorDefinitionSync({
        id: "validId",
        displayName: "Valid",
        command: "good-cli",
        installHint: "Run\u0007bell",
      }),
    ).toThrow(AcpFlavorValidationError);
  });
});

describe("AcpFlavorRegistry", () => {
  it("rejects exact and case-insensitive duplicate flavor ids", async () => {
    expect(() =>
      createAcpFlavorRegistrySync([
        { id: "copilot", displayName: "Copilot", command: "copilot", args: ["--acp"] },
        { id: "copilot", displayName: "Copilot 2", command: "copilot", args: ["--acp"] },
      ]),
    ).toThrow(/Duplicate ACP flavor id/);

    const caseExit = await Effect.runPromiseExit(
      createAcpFlavorRegistry([
        { id: "mistralVibe", displayName: "Mistral Vibe", command: "vibe-acp" },
        { id: "mistralvibe", displayName: "Mistral Vibe 2", command: "vibe-acp" },
      ]),
    );
    expect(caseExit._tag).toBe("Failure");
  });

  it("filters enabled flavors authoritatively by desktop flavor beta gate", async () => {
    const registry = await Effect.runPromise(
      createAcpFlavorRegistry([
        {
          id: "gatedAgent",
          displayName: "Gated Agent",
          command: "gated-acp",
          betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
        },
        {
          id: "promotedAgent",
          displayName: "Promoted Agent",
          command: "promoted-acp",
          betaFeatureKey: null,
        },
      ]),
    );

    expect(registry.list()).toHaveLength(2);
    expect(registry.listEnabled("production").map((item) => item.id)).toEqual(["promotedAgent"]);
    expect(registry.isEnabled("gatedAgent", "production")).toBe(false);
    expect(registry.isEnabled("promotedAgent", "production")).toBe(true);

    for (const desktopFlavor of ["remote", "canary", "cua", "development", "unknown"] as const) {
      expect(registry.listEnabled(desktopFlavor).map((item) => item.id)).toEqual([
        "gatedAgent",
        "promotedAgent",
      ]);
      expect(registry.isEnabled("gatedAgent", desktopFlavor)).toBe(true);
    }

    const gated = registry.get("gatedAgent")!;
    expect(isAcpFlavorEnabledForDesktopFlavor(gated, "production")).toBe(false);
    expect(isAcpFlavorEnabledForDesktopFlavor(gated, "remote")).toBe(true);
  });

  it("supports immutable extend() while rejecting colliding ids", async () => {
    const base = createAcpFlavorRegistrySync([
      { id: "alpha", displayName: "Alpha", command: "alpha-acp" },
    ]);
    const extended = await Effect.runPromise(
      base.extend([{ id: "beta", displayName: "Beta", command: "beta-acp" }]),
    );
    expect(base.has("beta")).toBe(false);
    expect(extended.has("alpha")).toBe(true);
    expect(extended.has("beta")).toBe(true);

    const collision = await Effect.runPromiseExit(
      extended.extend([{ id: "alpha", displayName: "Duplicate", command: "alpha-acp" }]),
    );
    expect(collision._tag).toBe("Failure");
  });
});
