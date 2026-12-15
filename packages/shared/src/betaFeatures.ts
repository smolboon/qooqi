// FILE: betaFeatures.ts
// Purpose: The single list of features that ship in pre-release builds (Remote,
//          Canary, Cua, development) but not in Stable. The historical "Beta"
//          names are kept so existing gates and imports stay unchanged.
// Layer: Shared contracts (consumed by desktop main, server, and web UI)

import {
  QOOQI_CANARY_BUNDLE_ID,
  QOOQI_CUA_BUNDLE_ID,
  QOOQI_DEVELOPMENT_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";

/**
 * Features that ship only in non-Stable builds. Keep a feature out of Stable
 * by adding its key here; promote it by deleting the entry. A provider's key
 * is its ProviderKind. "groups" is Groups (below).
 */
export type BetaOnlyFeature = string;

/** Hubs (all builds): the coordinator, its threads, the Hub panel and Library. */
export const GROUPS_BETA_FEATURE = "groups";

/** Inbox (all builds): the Inbox page and its `stats.getRecap` RPC. */
export const INBOX_BETA_FEATURE = "inbox";

/**
 * Account-saved Inbox history (all builds): automatic private recap upload
 * to the account and the saved-recap RPCs.
 */
export const ACCOUNT_INBOX_BETA_FEATURE = "accountInbox";

/**
 * Audio trail (all builds): the chat message trail moves with the Mac's
 * audio output and/or the microphone, read by the AppSnap helper's `--audio-level` mode.
 */
export const AUDIO_TRAIL_BETA_FEATURE = "audio-trail";

/** Auto-fix CI (all builds): the PR menu checkbox, RPCs, and check watcher. */
export const PULL_REQUEST_AUTO_FIX_BETA_FEATURE = "pull-request-auto-fix";

/**
 * Inline visuals (all builds): the `qooqi_show_visual` agent tool,
 * component-spec and sandboxed HTML transcript rows, and the document read.
 */
export const INLINE_VISUALS_BETA_FEATURE = "inline-visuals";

/**
 * Connectors (all builds): remote MCP servers the user signs in to from
 * Settings, proxied to supported provider sessions through the agent gateway.
 */
export const MCP_CONNECTORS_BETA_FEATURE = "mcp-connectors";

/**
 * Native editor (all builds): the Code OSS engine behind file, diff and
 * preview editing, its TypeScript language service and JavaScript debugger.
 */
export const NATIVE_EDITOR_BETA_FEATURE = "native-editor";

/**
 * QooMate (Stable and Beta): mates built on Hubs, the main QooMate that routes work between them,
 * delegations, mate cards and the merge proof. Not Beta-only: the server's own gate
 * (apps/server/src/mates/matesGate.ts) requires Qooqi Pro on every host but the Beta, Canary
 * and Dev flavors. See docs/plans/mates.md.
 */
export const MATES_BETA_FEATURE = "mates";

/**
 * Canvas (Stable and Beta): the design canvas destination, its chat cards and side pane, the
 * `canvas.*` RPCs, the `qooqi_*canvas*` agent tools and the per-turn canvas context. Not a
 * flavor gate: the server unlocks it per signed-in account with Qooqi Pro (see
 * `apps/server/src/designCanvasAccess.ts`).
 */
export const DESIGN_CANVAS_BETA_FEATURE = "design-canvas";

export const SSH_HOSTS_BETA_FEATURE = "ssh-hosts";

/**
 * Inbox chat recaps (Stable and Beta, with a Beta label): the short AI recap the server writes
 * when a chat's turn ends, its `inbox_chat_recaps` table, the `inbox.recaps.*` RPCs and the Inbox
 * chat where they arrive as messages. Not Beta-only: like Mates, the server requires Qooqi Pro
 * on every host but Beta, Canary and Dev (apps/server/src/mates/matesGate.ts).
 */
export const CHAT_RECAPS_BETA_FEATURE = "chat-recaps";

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

/**
 * Whether a listed pre-release feature is on for this host. Only the Stable
 * (production) desktop build turns them off: Remote, Cua, Canary, development
 * and non-desktop hosts (flavor "unknown") keep them.
 */
export function isBetaFeatureEnabled(
  feature: BetaOnlyFeature,
  flavor: QooqiDesktopFlavor | "unknown",
): boolean {
  return !BETA_ONLY_FEATURES.includes(feature) || flavor !== "production";
}

/** Maps a desktop bundle id to its flavor; blank or unrecognized -> "unknown". */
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

/**
 * Maps the web app's own URL scheme to the hosting desktop's flavor. A Stable
 * build serves `qooqi:` pages; a development build serves the same scheme, so
 * the caller passes whether this is a dev build. Anything else (http, missing
 * window) is "unknown".
 */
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

/** Deferred features retain their data but have no active consumers. */
export const HOST_SECRETS_SYNC_ENABLED = false;
