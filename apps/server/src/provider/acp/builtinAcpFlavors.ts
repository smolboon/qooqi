// FILE: builtinAcpFlavors.ts
// Purpose: Clean-room declarative ACP flavor presets for third-party ACP coding agents.
// Layer: Provider ACP flavor engine
// Exports: Built-in preset definitions, BUILTIN_ACP_FLAVORS, and BUILTIN_ACP_FLAVOR_REGISTRY.

import { CUSTOM_ACP_PROVIDERS_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";

import { SERVER_DESKTOP_FLAVOR } from "../../betaFeatureGate.ts";
import {
  createAcpFlavorRegistrySync,
  decodeAcpFlavorDefinitionSync,
  type AcpFlavorDefinition,
  type AcpFlavorRegistry,
} from "./AcpFlavor.ts";

export const COPILOT_ACP_FLAVOR: AcpFlavorDefinition = decodeAcpFlavorDefinitionSync({
  id: "copilot",
  displayName: "GitHub Copilot CLI",
  command: "copilot",
  args: ["--acp"],
  authStrategy: "on-demand",
  startupTimeouts: {
    initializeMs: 20_000,
    authenticateMs: 30_000,
    sessionSetupMs: 20_000,
    totalMs: 60_000,
  },
  workspaceConfined: true,
  capabilities: {
    fork: false,
    resume: true,
    modes: true,
    models: true,
    images: true,
    elicitation: true,
    commands: true,
  },
  versionProbeArgs: ["--version"],
  installHint:
    "Install GitHub Copilot CLI (https://docs.github.com/en/copilot/how-tos/copilot-cli) and sign in with `copilot`.",
  betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
});

export const KIMI_ACP_FLAVOR: AcpFlavorDefinition = decodeAcpFlavorDefinitionSync({
  id: "kimi",
  displayName: "Kimi Code",
  command: "kimi",
  args: ["acp"],
  authStrategy: "on-demand",
  startupTimeouts: {
    initializeMs: 20_000,
    authenticateMs: 30_000,
    sessionSetupMs: 20_000,
    totalMs: 60_000,
  },
  workspaceConfined: true,
  capabilities: {
    fork: false,
    resume: true,
    modes: true,
    models: true,
    images: true,
    elicitation: true,
    commands: true,
  },
  versionProbeArgs: ["--version"],
  installHint: "Install Kimi Code CLI (`uv tool install kimi-cli`) and authenticate with `kimi`.",
  betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
});

export const CLINE_ACP_FLAVOR: AcpFlavorDefinition = decodeAcpFlavorDefinitionSync({
  id: "cline",
  displayName: "Cline",
  command: "cline",
  args: ["acp"],
  authStrategy: "on-demand",
  startupTimeouts: {
    initializeMs: 20_000,
    authenticateMs: 30_000,
    sessionSetupMs: 20_000,
    totalMs: 60_000,
  },
  workspaceConfined: true,
  capabilities: {
    fork: false,
    resume: true,
    modes: true,
    models: true,
    images: true,
    elicitation: true,
    commands: true,
  },
  versionProbeArgs: ["--version"],
  installHint:
    "Install Cline CLI (`npm install -g cline`) and configure your provider credentials.",
  betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
});

export const MISTRAL_VIBE_ACP_FLAVOR: AcpFlavorDefinition = decodeAcpFlavorDefinitionSync({
  id: "mistralVibe",
  displayName: "Mistral Vibe",
  command: "vibe-acp",
  args: [],
  authStrategy: "on-demand",
  startupTimeouts: {
    initializeMs: 20_000,
    authenticateMs: 30_000,
    sessionSetupMs: 20_000,
    totalMs: 60_000,
  },
  workspaceConfined: true,
  capabilities: {
    fork: false,
    resume: true,
    modes: true,
    models: true,
    images: false,
    elicitation: true,
    commands: true,
  },
  versionProbeArgs: ["--version"],
  installHint: "Install Mistral Vibe (`uv tool install mistral-vibe`) and set `MISTRAL_API_KEY`.",
  betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
});

export const HERMES_ACP_FLAVOR: AcpFlavorDefinition = decodeAcpFlavorDefinitionSync({
  id: "hermes",
  displayName: "Hermes",
  command: "hermes",
  args: ["acp"],
  authStrategy: "on-demand",
  startupTimeouts: {
    initializeMs: 20_000,
    authenticateMs: 30_000,
    sessionSetupMs: 20_000,
    totalMs: 60_000,
  },
  workspaceConfined: true,
  capabilities: {
    fork: false,
    resume: true,
    modes: true,
    models: true,
    images: false,
    elicitation: true,
    commands: true,
  },
  versionProbeArgs: ["--version"],
  installHint: "Install Hermes CLI and verify `hermes acp` is available on PATH.",
  betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
});

export const BUILTIN_ACP_FLAVORS: readonly AcpFlavorDefinition[] = [
  COPILOT_ACP_FLAVOR,
  KIMI_ACP_FLAVOR,
  CLINE_ACP_FLAVOR,
  MISTRAL_VIBE_ACP_FLAVOR,
  HERMES_ACP_FLAVOR,
];

export type BuiltinAcpFlavorId = "copilot" | "kimi" | "cline" | "mistralVibe" | "hermes";

export const BUILTIN_ACP_FLAVOR_REGISTRY: AcpFlavorRegistry =
  createAcpFlavorRegistrySync(BUILTIN_ACP_FLAVORS);

export function getBuiltinAcpFlavor(id: string): AcpFlavorDefinition | undefined {
  return BUILTIN_ACP_FLAVOR_REGISTRY.get(id);
}

export function listEnabledBuiltinAcpFlavors(
  desktopFlavor: QooqiDesktopFlavor | "unknown" = SERVER_DESKTOP_FLAVOR,
): ReadonlyArray<AcpFlavorDefinition> {
  return BUILTIN_ACP_FLAVOR_REGISTRY.listEnabled(desktopFlavor);
}
