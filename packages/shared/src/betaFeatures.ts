import {
  QOOQI_CANARY_BUNDLE_ID,
  QOOQI_CUA_BUNDLE_ID,
  QOOQI_DEVELOPMENT_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";

export type BetaOnlyFeature = string;

export const GROUPS_BETA_FEATURE = "groups";

export const INBOX_BETA_FEATURE = "inbox";

export const ACCOUNT_INBOX_BETA_FEATURE = "accountInbox";

export const AUDIO_TRAIL_BETA_FEATURE = "audio-trail";

export const PULL_REQUEST_AUTO_FIX_BETA_FEATURE = "pull-request-auto-fix";

export const INLINE_VISUALS_BETA_FEATURE = "inline-visuals";

export const MCP_CONNECTORS_BETA_FEATURE = "mcp-connectors";

export const NATIVE_EDITOR_BETA_FEATURE = "native-editor";

/** Not Beta-only: the server's own gate requires Qooqi Pro on every host but the Beta, Canary and Dev flavors. */
export const MATES_BETA_FEATURE = "mates";

/**
 * Notch island (all builds, macOS): agent status at the MacBook notch (or a
 * top-center pill on other displays), drawn by the AppSnap helper's
 * `--island` mode. Desktop main is the gate; the island itself needs Qooqi Pro.
 */
export const NOTCH_ISLAND_BETA_FEATURE = "notch-island";

/**
 * Canvas (Stable and Beta): the design canvas destination, its chat cards and side pane, the
 * `canvas.*` RPCs, the `qooqi_*canvas*` agent tools and the per-turn canvas context. Not a
 * flavor gate: the server unlocks it per signed-in account with Qooqi Pro (see
 * `apps/server/src/designCanvasAccess.ts`).
 */
export const DESIGN_CANVAS_BETA_FEATURE = "design-canvas";

export const SSH_HOSTS_BETA_FEATURE = "ssh-hosts";

/** Not Beta-only: the server requires Qooqi Pro on every host but the Beta, Canary and Dev flavors. */
export const CHAT_RECAPS_BETA_FEATURE = "chat-recaps";

/**
 * Quick chat (Stable and pre-release, macOS): the floating prompt window the
 * `quickChat.toggle` global shortcut opens from any app, and the mini chat window it
 * turns into. Not listed below and tied to no plan. The desktop main process is the
 * gate: it is the only place a global shortcut can be registered or either window
 * created (see `@qooqi/shared/quickChat`).
 */
export const QUICK_CHAT_BETA_FEATURE = "quick-chat";

/**
 * Qooqi Infinity (all builds, with a Beta label): chat threads as panes on a zoomable canvas,
 * grouped into desktops. Client-only in version 1 (no RPCs and no server state), so its web
 * gate (INFINITY_ON) is the whole gate if it is ever listed below: the rail entry, the
 * `/infinity` route and the "Open in Infinity" menu row go, and the persisted layout is left
 * untouched (never read, never rewritten).
 */
export const INFINITY_BETA_FEATURE = "infinity";

/** Not Beta-only: swarms ship in every flavor with a Beta label. */
export const SWARMS_BETA_FEATURE = "swarms";

/**
 * Custom & declarative ACP providers (pre-release only): built-in third-party
 * ACP flavors (Copilot, Kimi, Cline, Mistral Vibe, Hermes), custom user-defined
 * ACP commands, and ACP Registry catalog discovery. Disabled on Stable builds.
 */
export const CUSTOM_ACP_PROVIDERS_BETA_FEATURE = "customAcpProviders";

/**
 * Agent Tables (pre-release only): structured SQLite tables owned by agents
 * outside state.sqlite. Disabled on Stable builds.
 */
export const AGENT_TABLES_BETA_FEATURE = "agentTables";

/**
 * External Channels (pre-release only): zero-relay Telegram BotFather and
 * Official WhatsApp Agent Platform long-poll routing into QooMate, Mates,
 * and Hubs. Disabled on Stable builds.
 */
export const EXTERNAL_CHANNELS_BETA_FEATURE = "externalChannels";

/**
 * Automation Webhooks (pre-release only): signed inbound webhook triggers
 * for automations. Disabled on Stable builds.
 */
export const AUTOMATION_WEBHOOKS_BETA_FEATURE = "automationWebhooks";

/**
 * Provider Account Pools (pre-release only): multi-account pooling and
 * ordered backup model failover. Disabled on Stable builds.
 */
export const PROVIDER_ACCOUNT_POOLS_BETA_FEATURE = "providerAccountPools";

/**
 * Automation DAG (pre-release only): durable agent waits, typed automation
 * outputs, and chained automation links. Disabled on Stable builds.
 */
export const AUTOMATION_DAG_BETA_FEATURE = "automationDag";

/**
 * Offline Voice Dictation (pre-release only): isolated local `sherpa-onnx`
 * speech-to-text child worker and multi-cloud transcription fallback (OpenAI,
 * Groq, ElevenLabs). Disabled on Stable builds.
 */
export const OFFLINE_VOICE_DICTATION_BETA_FEATURE = "offlineVoiceDictation";

/**
 * External Password Vaults (pre-release only): strictly scoped read-only
 * integrations with external password managers ("Shared with Qooqi" vault)
 * and blind autofill. Disabled on Stable builds.
 */
export const EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE = "externalPasswordVaults";

/**
 * BYO Slack & Discord Channels (pre-release only): self-hosted Slack Socket
 * Mode and Discord Gateway channels with strict allowlists and outbound
 * redaction. Disabled on Stable builds.
 */
export const BYO_SLACK_DISCORD_CHANNELS_BETA_FEATURE = "byoSlackDiscordChannels";

/**
 * Skill proposal capture (pre-release only): opt-in post-chat SKILL.md drafting
 * and isolated staging for owner approval. Also requires an explicit runtime
 * opt-in; disabled on Stable builds.
 */
export const SKILL_PROPOSAL_CAPTURE_BETA_FEATURE = "skillProposalCapture";

export const BETA_ONLY_FEATURES: readonly BetaOnlyFeature[] = [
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
];

export function isBetaFeatureEnabled(
  feature: BetaOnlyFeature,
  flavor: QooqiDesktopFlavor | "unknown",
): boolean {
  return !BETA_ONLY_FEATURES.includes(feature) || flavor !== "production";
}

export function desktopFlavorFromBundleId(
  bundleId: string | undefined,
): QooqiDesktopFlavor | "unknown" {
  switch (bundleId?.trim()) {
    case QOOQI_PRODUCTION_BUNDLE_ID:
      return "production";
    case QOOQI_DEVELOPMENT_BUNDLE_ID:
      return "development";
    case QOOQI_CANARY_BUNDLE_ID:
      return "canary";
    case QOOQI_CUA_BUNDLE_ID:
      return "cua";
    case QOOQI_REMOTE_BUNDLE_ID:
      return "remote";
    default:
      return "unknown";
  }
}

export function desktopFlavorFromProtocol(
  protocol: string | undefined,
  isDevBuild: boolean,
): QooqiDesktopFlavor | "unknown" {
  switch (protocol) {
    case "qooqi-remote:":
      return "remote";
    case "qooqi-canary:":
      return "canary";
    case "qooqi-cua:":
      return "cua";
    case "qooqi:":
      return isDevBuild ? "development" : "production";
    default:
      return "unknown";
  }
}

export const HOST_SECRETS_SYNC_ENABLED = false;
