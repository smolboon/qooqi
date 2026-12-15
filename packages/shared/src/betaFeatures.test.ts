import { describe, expect, it } from "vitest";

import {
  AGENT_TABLES_BETA_FEATURE,
  AUTOMATION_DAG_BETA_FEATURE,
  AUTOMATION_WEBHOOKS_BETA_FEATURE,
  BETA_ONLY_FEATURES,
  BYO_SLACK_DISCORD_CHANNELS_BETA_FEATURE,
  CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
  EXTERNAL_CHANNELS_BETA_FEATURE,
  EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE,
  OFFLINE_VOICE_DICTATION_BETA_FEATURE,
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE,
  SKILL_PROPOSAL_CAPTURE_BETA_FEATURE,
  desktopFlavorFromBundleId,
  desktopFlavorFromProtocol,
  isBetaFeatureEnabled,
} from "./betaFeatures";
import {
  QOOQI_CANARY_BUNDLE_ID,
  QOOQI_CUA_BUNDLE_ID,
  QOOQI_DEVELOPMENT_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "./desktopIdentity";

describe("isBetaFeatureEnabled", () => {
  it("leaves unlisted features enabled everywhere", () => {
    // The list is the whole gate: a feature not present is enabled everywhere,
    // which is also the steady state once a feature is promoted to Stable.
    for (const flavor of [
      "development",
      "canary",
      "cua",
      "remote",
      "unknown",
      "production",
    ] as const) {
      expect(isBetaFeatureEnabled("codex", flavor)).toBe(true);
    }
  });

  it("gates pre-release features off on Stable and on for non-Stable flavors", () => {
    const gatedFeatures = [
      CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
      AGENT_TABLES_BETA_FEATURE,
      EXTERNAL_CHANNELS_BETA_FEATURE,
      AUTOMATION_WEBHOOKS_BETA_FEATURE,
      PROVIDER_ACCOUNT_POOLS_BETA_FEATURE,
      AUTOMATION_DAG_BETA_FEATURE,
      OFFLINE_VOICE_DICTATION_BETA_FEATURE,
      EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE,
      BYO_SLACK_DISCORD_CHANNELS_BETA_FEATURE,
      SKILL_PROPOSAL_CAPTURE_BETA_FEATURE,
    ] as const;

    expect(EXTERNAL_CHANNELS_BETA_FEATURE).toBe("externalChannels");
    expect(AUTOMATION_WEBHOOKS_BETA_FEATURE).toBe("automationWebhooks");
    expect(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE).toBe("providerAccountPools");
    expect(AUTOMATION_DAG_BETA_FEATURE).toBe("automationDag");
    expect(OFFLINE_VOICE_DICTATION_BETA_FEATURE).toBe("offlineVoiceDictation");
    expect(EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE).toBe("externalPasswordVaults");
    expect(BYO_SLACK_DISCORD_CHANNELS_BETA_FEATURE).toBe("byoSlackDiscordChannels");
    expect(SKILL_PROPOSAL_CAPTURE_BETA_FEATURE).toBe("skillProposalCapture");

    for (const feature of gatedFeatures) {
      expect(BETA_ONLY_FEATURES).toContain(feature);
      expect(isBetaFeatureEnabled(feature, "production")).toBe(false);
      for (const flavor of ["development", "canary", "cua", "remote", "unknown"] as const) {
        expect(isBetaFeatureEnabled(feature, flavor)).toBe(true);
      }
    }
  });
});

describe("desktopFlavorFromBundleId", () => {
  it("maps each known bundle id", () => {
    expect(desktopFlavorFromBundleId(QOOQI_PRODUCTION_BUNDLE_ID)).toBe("production");
    expect(desktopFlavorFromBundleId(QOOQI_DEVELOPMENT_BUNDLE_ID)).toBe("development");
    expect(desktopFlavorFromBundleId(QOOQI_CANARY_BUNDLE_ID)).toBe("canary");
    expect(desktopFlavorFromBundleId(QOOQI_CUA_BUNDLE_ID)).toBe("cua");
    expect(desktopFlavorFromBundleId(QOOQI_REMOTE_BUNDLE_ID)).toBe("remote");
  });

  it("trims surrounding whitespace", () => {
    expect(desktopFlavorFromBundleId(` ${QOOQI_REMOTE_BUNDLE_ID} `)).toBe("remote");
  });

  it("no longer recognizes the retired Beta bundle id", () => {
    expect(desktopFlavorFromBundleId("si.qooqi.app.beta")).toBe("unknown");
  });

  it("returns unknown for blank or unrecognized ids", () => {
    expect(desktopFlavorFromBundleId(undefined)).toBe("unknown");
    expect(desktopFlavorFromBundleId("")).toBe("unknown");
    expect(desktopFlavorFromBundleId("   ")).toBe("unknown");
    expect(desktopFlavorFromBundleId("com.example.other")).toBe("unknown");
  });
});

describe("desktopFlavorFromProtocol", () => {
  it("maps each desktop scheme", () => {
    expect(desktopFlavorFromProtocol("qooqi-remote:", false)).toBe("remote");
    expect(desktopFlavorFromProtocol("qooqi-canary:", false)).toBe("canary");
    expect(desktopFlavorFromProtocol("qooqi-cua:", false)).toBe("cua");
    expect(desktopFlavorFromProtocol("qooqi:", false)).toBe("production");
  });

  it("treats the qooqi scheme in a dev build as development", () => {
    expect(desktopFlavorFromProtocol("qooqi:", true)).toBe("development");
  });

  it("returns unknown for non-desktop protocols and missing values", () => {
    expect(desktopFlavorFromProtocol("http:", false)).toBe("unknown");
    expect(desktopFlavorFromProtocol("https:", true)).toBe("unknown");
    expect(desktopFlavorFromProtocol(undefined, false)).toBe("unknown");
  });
});
