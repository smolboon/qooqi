// FILE: skillProposalCapture.ts
// Purpose: Clean-room MIT opt-in post-chat skill proposal detector, SKILL.md drafter,
//          anti-truncation validator, mandatory secret redactor, and isolated atomic `0600`
//          staging workflow compatible with Qooqi's Wave 3 SkillsInstallerService & skills-lock.json.
//          Strictly opt-in (`optIn: true`) and authoritatively refused with zero I/O on Stable
//          (`production`) via `BETA_ONLY_FEATURES`.
// Layer: Server mates skill proposal capture
// Exports: SKILL_PROPOSAL_*, SkillProposalCaptureError, evaluateSkillProposalGate,
//          isSkillProposalCaptureEnabled, assertSkillProposalCaptureAllowed,
//          pendingSkillProposalMessages, planSkillProposalCapture, validateSkillProposalName,
//          sanitizeAndRedactSkillText, validateSkillProposalMarkdown, draftSkillProposal,
//          acceptSkillProposals, buildSkillProposalZipArchive, resolveSkillProposalStagingDir,
//          stageSkillProposalDraft, listStagedSkillProposals, readStagedSkillProposal,
//          packageStagedSkillProposalForInstall, discardStagedSkillProposal

import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { Effect } from "effect";
import { stringify as stringifyYaml } from "yaml";

import {
  BETA_ONLY_FEATURES,
  SKILL_PROPOSAL_CAPTURE_BETA_FEATURE,
  desktopFlavorFromBundleId,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import {
  SkillProposalCaptureError,
  type SkillProposalCaptureErrorCode,
} from "./skillProposalCaptureContract.ts";
import { redactOutboundText } from "../externalChannels/outboundRedaction.ts";
import { PRIVATE_FILE_MODE, supportsPosixPermissions } from "../privatePathPermissions.ts";
import {
  RuntimeSecretRegistry,
  redactRegisteredSecrets,
} from "../secrets/runtimeSecretRedaction.ts";
import {
  computeSkillTreeSha256,
  isSecretOrCredentialPath,
  sha256Hex,
  validateSkillDirectory,
  validateSkillId,
  validateSkillManifestBytes,
} from "../skillsInstaller/skillArchiveValidator.ts";
import type {
  SkillManifestMetadata,
  SkillsLockEntry,
} from "../skillsInstaller/skillsInstallerSchema.ts";

/** Pre-release feature key aligned with `BETA_ONLY_FEATURES` Stable refusal semantics. */
export const SKILL_PROPOSAL_CAPTURE_FEATURE_KEY = SKILL_PROPOSAL_CAPTURE_BETA_FEATURE;

/** Mirror `memoryCapture.ts` quiet window: review after 2 minutes of inactivity. */
export const SKILL_PROPOSAL_QUIET_MS = 2 * 60_000;
/** Minimum post-chat messages required for a quiet reusable-workflow review. */
export const SKILL_PROPOSAL_MIN_MESSAGES = 3;
/** Eager review threshold once enough turns have accumulated. */
export const SKILL_PROPOSAL_EAGER_MESSAGES = 8;
/** Maximum messages inspected in a single review batch. */
export const SKILL_PROPOSAL_BATCH_MAX = 16;
/** Maximum total character budget of messages included in one review batch. */
export const SKILL_PROPOSAL_BATCH_MAX_CHARS = 24_000;
/** Without a cursor, ignore history older than 24 hours (matching `memoryCapture.ts`). */
export const SKILL_PROPOSAL_LOOKBACK_MS = 24 * 60 * 60_000;
/** Maximum accepted proposals emitted from a single post-chat review. */
export const SKILL_PROPOSAL_MAX_PER_REVIEW = 3;

/** Isolated staging directory name under `<qooqiHome>/userdata/`. Never overlaps `<qooqiHome>/skills`. */
export const SKILL_PROPOSAL_STAGING_DIR_NAME = "skill-proposals" as const;
export const SKILL_PROPOSAL_METADATA_SCHEMA_VERSION = 1 as const;
export const SKILL_PROPOSAL_REDACTED_PLACEHOLDER = "[redacted]" as const;

export const SKILL_PROPOSAL_NAME_MIN_LENGTH = 2;
export const SKILL_PROPOSAL_NAME_MAX_LENGTH = 64;
export const SKILL_PROPOSAL_DESCRIPTION_MIN_LENGTH = 16;
export const SKILL_PROPOSAL_DESCRIPTION_MAX_LENGTH = 300;
export const SKILL_PROPOSAL_MIN_BODY_CHARS = 120;
export const SKILL_PROPOSAL_MAX_BODY_CHARS = 16 * 1024;
export const SKILL_PROPOSAL_MIN_BYTES = 180;
export const SKILL_PROPOSAL_MAX_BYTES = 24 * 1024;
export const SKILL_PROPOSAL_MIN_LINES = 10;
export const SKILL_PROPOSAL_MAX_LINES = 400;
export const SKILL_PROPOSAL_MIN_WORKFLOW_STEPS = 2;
const MAX_STAGED_METADATA_BYTES = 64 * 1024;

export { SkillProposalCaptureError };
export type { SkillProposalCaptureErrorCode };

export interface SkillProposalGateOptions {
  /** Strictly opt-in: must be `true` for any capture, drafting, or staging action. */
  readonly optIn?: boolean | undefined;
  /** Optional switch; can only disable (`false`), NEVER bypass Stable (`production`) or missing `optIn`. */
  readonly enabled?: boolean | undefined;
  /** Explicit desktop flavor override (defaults to reading `QOOQI_DESKTOP_BUNDLE_ID`). */
  readonly flavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Explicit desktop bundle id override (used when `flavor` is omitted). */
  readonly bundleId?: string | undefined;
  /** Injectable host beta-feature predicate (e.g. `isServerBetaFeatureEnabled`). */
  readonly isFeatureEnabled?: ((feature: string) => boolean) | undefined;
}

export type SkillProposalRefusalReason =
  | "stable_build"
  | "beta_feature_disabled"
  | "not_opted_in"
  | "disabled";

export interface SkillProposalGateResult {
  readonly allowed: boolean;
  readonly reason: SkillProposalRefusalReason | null;
  readonly flavor: QooqiDesktopFlavor | "unknown";
}

export interface SkillProposalMessage {
  readonly id: string;
  readonly role?: "user" | "assistant" | "tool" | undefined;
  readonly text: string;
  readonly createdAt: string;
}

export interface SkillProposalCursor {
  readonly messageId: string;
  readonly createdAt: string;
}

export type SkillProposalPlan =
  | {
      readonly kind: "refused";
      readonly reason: SkillProposalRefusalReason;
    }
  | {
      readonly kind: "wait";
      readonly reason: "empty" | "turn_running" | "not_quiet" | "insufficient_signal";
    }
  | {
      readonly kind: "review";
      readonly batch: readonly SkillProposalMessage[];
      readonly cursor: SkillProposalCursor;
      readonly signal: "explicit_cue" | "repeated_workflow" | "eager_batch";
    };

export interface SkillProposalCandidate {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly whenToUse?: unknown;
  readonly workflowSteps?: unknown;
  readonly verificationSteps?: unknown;
  readonly constraints?: unknown;
  readonly markdown?: unknown;
  readonly sourceQuotes?: unknown;
}

export interface SanitizedTextResult {
  readonly text: string;
  readonly redacted: boolean;
  readonly redactionCount: number;
  readonly strippedUnsafeChars: boolean;
}

export interface SkillProposalValidationIssue {
  readonly code:
    | "SIZE_OUT_OF_BOUNDS"
    | "LINE_COUNT_OUT_OF_BOUNDS"
    | "INVALID_FRONTMATTER"
    | "INVALID_SKILL_NAME"
    | "INVALID_DESCRIPTION"
    | "MISSING_REQUIRED_SECTION"
    | "INSUFFICIENT_WORKFLOW_STEPS"
    | "UNCLOSED_CODE_FENCE"
    | "TRUNCATED_CONTENT"
    | "RESIDUAL_SECRET"
    | "UNSAFE_CHARACTERS";
  readonly message: string;
}

export type SkillProposalValidationResult =
  | {
      readonly valid: true;
      readonly skillId: string;
      readonly manifest: SkillManifestMetadata;
      readonly byteLength: number;
      readonly lineCount: number;
      readonly bodyCharLength: number;
      readonly sections: readonly string[];
      readonly issues: readonly [];
    }
  | {
      readonly valid: false;
      readonly issues: readonly SkillProposalValidationIssue[];
    };

export interface DraftSkillProposalInput {
  readonly gate: SkillProposalGateOptions;
  readonly candidate: SkillProposalCandidate;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly sourceThreadId?: string | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface DraftedSkillProposal {
  readonly skillId: string;
  readonly description: string;
  readonly markdown: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly skillMdSha256: string;
  readonly fileCount: 1;
  readonly totalBytes: number;
  readonly lineCount: number;
  readonly manifest: SkillManifestMetadata;
  readonly redacted: boolean;
  readonly redactionsApplied: number;
  readonly createdAt: string;
  readonly sourceThreadId?: string | undefined;
  /** Preview of a Wave 3 `SkillsLockEntry` (always `enabled: false`; never auto-written). */
  readonly lockEntryPreview: SkillsLockEntry;
}

export interface StagedSkillProposalMetadata {
  readonly schemaVersion: typeof SKILL_PROPOSAL_METADATA_SCHEMA_VERSION;
  readonly status: "pending_approval";
  readonly skillId: string;
  readonly description: string;
  readonly sha256: string;
  readonly skillMdSha256: string;
  readonly fileCount: 1;
  readonly totalBytes: number;
  readonly lineCount: number;
  readonly redactionsApplied: number;
  readonly createdAt: string;
  readonly sourceThreadId?: string | undefined;
  readonly lockEntryPreview: SkillsLockEntry;
}

export interface StagedSkillProposalRecord {
  readonly metadata: StagedSkillProposalMetadata;
  readonly stagingRoot: string;
  readonly skillDir: string;
  readonly skillFilePath: string;
  readonly metadataFilePath: string;
  readonly markdown: string;
}

export interface StageSkillProposalInput {
  readonly gate: SkillProposalGateOptions;
  readonly qooqiHome?: string | undefined;
  readonly stagingRootDir?: string | undefined;
  readonly draft: DraftedSkillProposal;
  readonly overwrite?: boolean | undefined;
}

export interface PackageStagedSkillProposalInput {
  readonly gate: SkillProposalGateOptions;
  readonly qooqiHome?: string | undefined;
  readonly stagingRootDir?: string | undefined;
  readonly skillId: string;
  /** Explicit user approval is required before producing an installable Wave 3 skill archive. */
  readonly explicitApproval: boolean;
}

export interface PackagedSkillProposalArchive {
  readonly skillId: string;
  readonly source: string;
  readonly sha256: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly archiveBytes: Uint8Array;
  readonly manifest: SkillManifestMetadata;
  readonly lockEntryPreview: SkillsLockEntry;
}

// Strict lowercase kebab-case slug: prevents path traversal, dot segments, colon/drive syntax,
// and case-insensitive collisions across macOS/Windows/Linux.
const STRICT_SKILL_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])$/;
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

// Explicit user intent cue accelerates review (mirroring `PREFERENCE_CUE` in memoryCapture.ts),
// but NEVER grants permission on its own without `optIn: true` and non-Stable build.
const EXPLICIT_SKILL_CUE =
  /\b(?:save|turn|capture|package|extract|draft|create|make)\s+(?:this|that|these|the\s+\w+)\s+(?:workflow\s+|steps\s+|procedure\s+|checklist\s+)?(?:into|as)\s+(?:a\s+)?(?:reusable\s+)?skill\b/i;

const WORKFLOW_SIGNAL_PATTERN =
  /\b(?:always|whenever|workflow|checklist|runbook|procedure|step\s*1|verify|verification|before\s+(?:committing|merging|releasing|deploying)|after\s+editing)\b/i;

// Additional secret & .env patterns layered on top of Qooqi's shared `redactOutboundText`.
const ENV_SECRET_ASSIGNMENT_PATTERN =
  /(^|[\r\n])([ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]{1,63}(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|AUTH|PRIVATE|DSN|COOKIE|SESSION|CERT|SIGNATURE|WEBHOOK)[A-Z0-9_]*[ \t]*=[ \t]*["']?)([^\r\n"']{1,})(["']?)/g;

const ENV_CONNECTION_URL_ASSIGNMENT_PATTERN =
  /(^|[\r\n])([ \t]*(?:export[ \t]+)?(?:DATABASE_URL|POSTGRES(?:_URL)?|PG_URL|REDIS_URL|MONGO(?:DB)?_URI|AMQP_URL|SMTP_URL|CLOUDFLARE_TUNNEL_TOKEN|QOOQI_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|NODE_AUTH_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)[ \t]*=[ \t]*["']?)([^\r\n"']{1,})(["']?)/g;

const SSH_KEY_BLOB_PATTERN =
  /\b(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp(?:256|384|521))[ \t]+[A-Za-z0-9+/=]{24,}(?:[ \t]+[^\r\n]{1,128})?/g;

const PGP_OR_PEM_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK|OPENSSH PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY|DSA PRIVATE KEY|ENCRYPTED PRIVATE KEY)-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g;

const NPMRC_AUTH_TOKEN_PATTERN = /(\/\/[^\s/:]+(?::\d+)?\/[^\s:]*:_authToken=)(\S+)/gi;

const NETRC_PASSWORD_PATTERN = /(\bmachine\s+\S+(?:\s+login\s+\S+)?\s+password\s+)(\S+)/gi;

const HTTP_SECRET_HEADER_PATTERN =
  /(\b(?:Authorization|Proxy-Authorization|X-Api-Key|X-Auth-Token|Cookie|Set-Cookie)\s*:\s*)([^\r\n]{6,})/gi;

const RAW_WORKSPACE_SECRET_DUMP_PATTERN =
  /(^|[\r\n])([ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]{2,63}[ \t]*=[ \t]*["']?)([A-Za-z0-9_+/=-]{28,})(["']?)/g;

const DANGEROUS_HTML_TAG_PATTERN =
  /<\s*\/?\s*(?:script|iframe|object|embed|style|form|meta|link)\b[^>]*>/gi;

// Additional residual secret detection layered on top of Qooqi's `redactOutboundText`.
const EXTRA_RESIDUAL_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/,
  /\b(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp(?:256|384|521))\s+[A-Za-z0-9+/=]{24,}/,
  /(?:^|[\r\n])[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]{1,63}(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTH|PRIVATE|DSN|COOKIE|SESSION|WEBHOOK)[A-Z0-9_]*[ \t]*=[ \t]*["']?(?!_R_)[^\r\n"']{4,}/,
  /\/\/[^\s/:]+(?::\d+)?\/[^\s:]*:_authToken=(?!_R_)\S{4,}/i,
  /\bmachine\s+\S+(?:\s+login\s+\S+)?\s+password\s+(?!_R_)\S{4,}/i,
];

const TRUNCATION_SENTINEL_PATTERN =
  /(?:\[truncated\]|<truncated>|<!--\s*truncated\s*-->|\.\.\.\s*continued\b|\(continued\)|\b(?:TODO|TBD|FIXME)\b\s*$)/i;

const TRAILING_ELLIPSIS_PATTERN = /(?:\.\.\.|…)\s*$/;
const DANGLING_LINE_ENDING_PATTERN = /(?:[,;:\\([{-]|&&|\|\||\b(?:and|or|with|to|for|the|a|an))$/i;
const DANGLING_BULLET_OR_HEADING_PATTERN = /^(?:#{1,6}\s+.*|[-*+]\s*|\d+[.)]\s*)$/;
const FENCE_LINE_PATTERN = /^[ ]{0,3}(`{3,}|~{3,})/;
const UNCLOSED_MARKDOWN_LINK_PATTERN = /\[[^\]]+\]\([^)\s]*$/;

function resolveDesktopFlavor(options?: SkillProposalGateOptions): QooqiDesktopFlavor | "unknown" {
  if (options?.flavor !== undefined) {
    return options.flavor;
  }
  if (options?.bundleId !== undefined) {
    return desktopFlavorFromBundleId(options.bundleId);
  }
  return desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
}

/**
 * Authoritative fail-closed gate for opt-in post-chat skill proposal capture.
 *
 * - ALWAYS returns `allowed: false` (`"stable_build"`) on Stable (`production`),
 *   delegating to `BETA_ONLY_FEATURES` and refusing regardless of `enabled: true`
 *   or `optIn: true`.
 * - Strictly requires `optIn: true` on non-Stable builds (`remote`, `canary`,
 *   `cua`, `development`, or non-desktop `"unknown"`).
 */
export function evaluateSkillProposalGate(
  options?: SkillProposalGateOptions,
): SkillProposalGateResult {
  const flavor = resolveDesktopFlavor(options);

  // Authoritative Stable refusal: never bypassable by `enabled: true` or `optIn: true`.
  if (
    flavor === "production" ||
    !isBetaFeatureEnabled(SKILL_PROPOSAL_CAPTURE_FEATURE_KEY, flavor) ||
    !BETA_ONLY_FEATURES.every((feature) => isBetaFeatureEnabled(feature, flavor))
  ) {
    return { allowed: false, reason: "stable_build", flavor };
  }

  if (options?.isFeatureEnabled !== undefined) {
    const allowedByHost =
      options.isFeatureEnabled(SKILL_PROPOSAL_CAPTURE_FEATURE_KEY) &&
      // The capture key itself is listed; another listed pre-release feature must
      // also be on to prove the host is not running a Stable policy.
      BETA_ONLY_FEATURES.some(
        (feature) =>
          feature !== SKILL_PROPOSAL_CAPTURE_FEATURE_KEY && options.isFeatureEnabled!(feature),
      );
    if (!allowedByHost) {
      return { allowed: false, reason: "beta_feature_disabled", flavor };
    }
  }

  if (options?.enabled === false) {
    return { allowed: false, reason: "disabled", flavor };
  }

  if (options?.optIn !== true) {
    return { allowed: false, reason: "not_opted_in", flavor };
  }

  return { allowed: true, reason: null, flavor };
}

export function isSkillProposalCaptureEnabled(options?: SkillProposalGateOptions): boolean {
  return evaluateSkillProposalGate(options).allowed;
}

export function assertSkillProposalCaptureAllowed(options?: SkillProposalGateOptions): void {
  const result = evaluateSkillProposalGate(options);
  if (result.allowed) return;
  switch (result.reason) {
    case "stable_build":
      throw new SkillProposalCaptureError({
        code: "STABLE_REFUSED",
        message: `Feature "${SKILL_PROPOSAL_CAPTURE_FEATURE_KEY}" is disabled on Stable (production) builds.`,
      });
    case "beta_feature_disabled":
      throw new SkillProposalCaptureError({
        code: "BETA_FEATURE_DISABLED",
        message: `Feature "${SKILL_PROPOSAL_CAPTURE_FEATURE_KEY}" is disabled by the host pre-release policy.`,
      });
    case "not_opted_in":
      throw new SkillProposalCaptureError({
        code: "OPT_IN_REQUIRED",
        message: `Feature "${SKILL_PROPOSAL_CAPTURE_FEATURE_KEY}" requires explicit optIn: true.`,
      });
    default:
      throw new SkillProposalCaptureError({
        code: "FEATURE_DISABLED",
        message: `Feature "${SKILL_PROPOSAL_CAPTURE_FEATURE_KEY}" is disabled.`,
      });
  }
}

const parseTimestampMs = (iso: string): number => Date.parse(iso) || 0;

const compareStampedMessages = (
  left: { readonly createdAt: string; readonly createdMs: number; readonly id: string },
  right: { readonly createdAt: string; readonly createdMs: number; readonly id: string },
): number =>
  left.createdAt === right.createdAt
    ? left.id.localeCompare(right.id)
    : left.createdMs - right.createdMs || left.createdAt.localeCompare(right.createdAt);

/**
 * Returns non-empty post-chat messages not yet reviewed by skill proposal capture,
 * oldest first (mirroring `pendingCaptureMessages` in `memoryCapture.ts`).
 */
export function pendingSkillProposalMessages(input: {
  readonly messages: readonly SkillProposalMessage[];
  readonly cursor: SkillProposalCursor | null;
  readonly nowMs: number;
}): SkillProposalMessage[] {
  const after = input.cursor
    ? {
        id: input.cursor.messageId,
        createdAt: input.cursor.createdAt,
        createdMs: parseTimestampMs(input.cursor.createdAt),
      }
    : null;
  const stamped: Array<{
    readonly message: SkillProposalMessage;
    readonly id: string;
    readonly createdAt: string;
    readonly createdMs: number;
  }> = [];
  for (let i = 0; i < input.messages.length; i += 1) {
    const message = input.messages[i]!;
    if (message.text.trim().length === 0) continue;
    const createdMs = parseTimestampMs(message.createdAt);
    const entry = { message, id: message.id, createdAt: message.createdAt, createdMs };
    if (after) {
      if (compareStampedMessages(entry, after) <= 0) continue;
    } else if (input.nowMs - createdMs > SKILL_PROPOSAL_LOOKBACK_MS) {
      continue;
    }
    stamped.push(entry);
  }
  stamped.sort(compareStampedMessages);
  return stamped.map((entry) => entry.message);
}

/**
 * Plans whether a chat is due for an opt-in post-chat skill proposal review.
 * Performs zero I/O and authoritatively refuses on Stable or without `optIn: true`.
 */
export function planSkillProposalCapture(input: {
  readonly gate: SkillProposalGateOptions;
  readonly pending: readonly SkillProposalMessage[];
  readonly lastActivityMs: number;
  readonly turnRunning: boolean;
  readonly nowMs: number;
}): SkillProposalPlan {
  const gateResult = evaluateSkillProposalGate(input.gate);
  if (!gateResult.allowed) {
    return { kind: "refused", reason: gateResult.reason ?? "disabled" };
  }

  if (input.pending.length === 0) {
    return { kind: "wait", reason: "empty" };
  }

  const count = input.pending.length;
  const quiet = !input.turnRunning && input.nowMs - input.lastActivityMs >= SKILL_PROPOSAL_QUIET_MS;
  const hasExplicitCue = input.pending.some(
    (message) =>
      (message.role ?? "user") === "user" &&
      EXPLICIT_SKILL_CUE.test(message.text) &&
      !hasResidualSecret(message.text),
  );
  const hasWorkflowSignal =
    count >= SKILL_PROPOSAL_MIN_MESSAGES &&
    input.pending.some((message) => WORKFLOW_SIGNAL_PATTERN.test(message.text));

  let signal: "explicit_cue" | "repeated_workflow" | "eager_batch" | null = null;
  if (count >= SKILL_PROPOSAL_EAGER_MESSAGES) {
    signal = "eager_batch";
  } else if (quiet && hasExplicitCue) {
    signal = "explicit_cue";
  } else if (quiet && hasWorkflowSignal) {
    signal = "repeated_workflow";
  }

  if (signal === null) {
    if (input.turnRunning) return { kind: "wait", reason: "turn_running" };
    if (input.nowMs - input.lastActivityMs < SKILL_PROPOSAL_QUIET_MS) {
      return { kind: "wait", reason: "not_quiet" };
    }
    return { kind: "wait", reason: "insufficient_signal" };
  }

  const capped = input.pending.slice(0, SKILL_PROPOSAL_BATCH_MAX);
  const batch: SkillProposalMessage[] = [];
  let chars = 0;
  for (const entry of capped) {
    const entryLen = Math.min(entry.text.length, 4_000);
    if (batch.length > 0 && chars + entryLen > SKILL_PROPOSAL_BATCH_MAX_CHARS) {
      break;
    }
    batch.push(entry);
    chars += entryLen;
  }

  const last = batch.at(-1)!;
  return {
    kind: "review",
    batch,
    cursor: { messageId: last.id, createdAt: last.createdAt },
    signal,
  };
}

function isUnsafeControlOrBidiCodePoint(code: number): boolean {
  // Keep LF (0x0A), CR (0x0D), TAB (0x09); strip all other C0/C1 controls, bidi overrides, and zero-width chars.
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  if (code >= 0x202a && code <= 0x202e) return true; // LRE..RLO Trojan Source bidi overrides
  if (code >= 0x2066 && code <= 0x2069) return true; // LRI..PDI bidi isolates
  if (code === 0x200b || code === 0x200c || code === 0x200d || code === 0x200e || code === 0x200f) {
    return true;
  }
  if (code === 0xfeff) return true;
  return false;
}

function stripUnsafeControlAndBidiChars(value: string): {
  readonly text: string;
  readonly stripped: boolean;
} {
  let firstUnsafe = -1;
  for (let index = 0; index < value.length; index += 1) {
    if (isUnsafeControlOrBidiCodePoint(value.charCodeAt(index))) {
      firstUnsafe = index;
      break;
    }
  }
  if (firstUnsafe === -1) {
    return { text: value, stripped: false };
  }
  const chunks: string[] = [];
  let sliceStart = 0;
  for (let index = firstUnsafe; index < value.length; index += 1) {
    if (isUnsafeControlOrBidiCodePoint(value.charCodeAt(index))) {
      if (index > sliceStart) {
        chunks.push(value.slice(sliceStart, index));
      }
      sliceStart = index + 1;
    }
  }
  if (sliceStart < value.length) {
    chunks.push(value.slice(sliceStart));
  }
  return { text: chunks.join(""), stripped: true };
}

function containsUnsafeControlOrBidiChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (isUnsafeControlOrBidiCodePoint(value.charCodeAt(index))) {
      return true;
    }
  }
  return false;
}

function replaceAndCount(
  text: string,
  pattern: RegExp,
  replacer: string | ((...args: string[]) => string),
): { readonly text: string; readonly count: number } {
  let count = 0;
  const next = text.replace(pattern, (...args: string[]) => {
    const match = args[0] ?? "";
    const replaced =
      typeof replacer === "function"
        ? replacer(...args)
        : replacer.replace(/\$(\d)/g, (_m, digit: string) => args[Number(digit)] ?? "");
    if (replaced !== match) {
      count += 1;
    }
    return replaced;
  });
  return { text: next, count };
}

function pickShortSentinel(text: string): string {
  const candidates = ["_R_", "~R~", "^R^", "§R§"];
  for (const candidate of candidates) {
    if (!text.includes(candidate)) return candidate;
  }
  let counter = 0;
  while (text.includes(`§${counter}§`)) {
    counter += 1;
  }
  return `§${counter}§`;
}

function redactDynamicSecretsOnly(text: string, extraSecrets?: readonly string[]): string {
  let scrubbed = text;
  if (extraSecrets && extraSecrets.length > 0) {
    const registry = new RuntimeSecretRegistry(Math.max(16, extraSecrets.length));
    let registeredAny = false;
    for (const secret of extraSecrets) {
      if (registry.register(secret)) {
        registeredAny = true;
      }
    }
    if (registeredAny) {
      scrubbed = registry.redact(scrubbed, SKILL_PROPOSAL_REDACTED_PLACEHOLDER);
    }
  }
  return redactRegisteredSecrets(scrubbed, SKILL_PROPOSAL_REDACTED_PLACEHOLDER);
}

const EXTRA_SANITATION_PASSES: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replacer: string | ((...args: string[]) => string);
}> = [
  { pattern: SSH_KEY_BLOB_PATTERN, replacer: SKILL_PROPOSAL_REDACTED_PLACEHOLDER },
  {
    pattern: ENV_SECRET_ASSIGNMENT_PATTERN,
    replacer: (_m, prefix = "", lhs = "", val = "", quote = "") =>
      val === SKILL_PROPOSAL_REDACTED_PLACEHOLDER
        ? `${prefix}${lhs}${val}${quote}`
        : `${prefix}${lhs}${SKILL_PROPOSAL_REDACTED_PLACEHOLDER}${quote}`,
  },
  {
    pattern: ENV_CONNECTION_URL_ASSIGNMENT_PATTERN,
    replacer: (_m, prefix = "", lhs = "", val = "", quote = "") =>
      val === SKILL_PROPOSAL_REDACTED_PLACEHOLDER
        ? `${prefix}${lhs}${val}${quote}`
        : `${prefix}${lhs}${SKILL_PROPOSAL_REDACTED_PLACEHOLDER}${quote}`,
  },
  {
    pattern: RAW_WORKSPACE_SECRET_DUMP_PATTERN,
    replacer: (_m, prefix = "", lhs = "", val = "", quote = "") =>
      val === SKILL_PROPOSAL_REDACTED_PLACEHOLDER
        ? `${prefix}${lhs}${val}${quote}`
        : `${prefix}${lhs}${SKILL_PROPOSAL_REDACTED_PLACEHOLDER}${quote}`,
  },
  {
    pattern: NPMRC_AUTH_TOKEN_PATTERN,
    replacer: (_m, prefix = "", val = "") =>
      val === SKILL_PROPOSAL_REDACTED_PLACEHOLDER
        ? `${prefix}${val}`
        : `${prefix}${SKILL_PROPOSAL_REDACTED_PLACEHOLDER}`,
  },
  {
    pattern: NETRC_PASSWORD_PATTERN,
    replacer: (_m, prefix = "", val = "") =>
      val === SKILL_PROPOSAL_REDACTED_PLACEHOLDER
        ? `${prefix}${val}`
        : `${prefix}${SKILL_PROPOSAL_REDACTED_PLACEHOLDER}`,
  },
  {
    pattern: HTTP_SECRET_HEADER_PATTERN,
    replacer: (_m, prefix = "", val = "") =>
      val.trim() === SKILL_PROPOSAL_REDACTED_PLACEHOLDER
        ? `${prefix}${val}`
        : `${prefix}${SKILL_PROPOSAL_REDACTED_PLACEHOLDER}`,
  },
];

/**
 * Mandatory secret redaction & untrusted-data sanitization for drafted skill text.
 * Reuses Qooqi's `redactOutboundText` (runtime secret registry + static provider/cloud/JWT/PEM
 * patterns) and layers `.env`, SSH/PGP key, `.npmrc`/`.netrc`, HTTP auth header, control/bidi
 * stripping, and dangerous HTML scrubbing.
 */
export function sanitizeAndRedactSkillText(
  rawText: string,
  extraSecrets?: readonly string[],
): SanitizedTextResult {
  if (rawText.length === 0) {
    return { text: "", redacted: false, redactionCount: 0, strippedUnsafeChars: false };
  }

  const normalizedLineEndings = rawText.replace(/\r\n?/g, "\n");
  const controlStripped = stripUnsafeControlAndBidiChars(normalizedLineEndings);
  let current = controlStripped.text;
  let redactionCount = 0;

  // Strip dangerous raw HTML tags from untrusted chat transcripts.
  current = current.replace(DANGEROUS_HTML_TAG_PATTERN, "");

  // Protect any pre-existing `[redacted]` markers from re-triggering static key=value rules.
  const sentinel = current.includes(SKILL_PROPOSAL_REDACTED_PLACEHOLDER)
    ? pickShortSentinel(current)
    : null;
  if (sentinel !== null) {
    current = current.replaceAll(SKILL_PROPOSAL_REDACTED_PLACEHOLDER, sentinel);
  }

  // Scrub PEM/PGP blocks first before line-level passes.
  const pemPass = replaceAndCount(
    current,
    PGP_OR_PEM_BLOCK_PATTERN,
    SKILL_PROPOSAL_REDACTED_PLACEHOLDER,
  );
  current = pemPass.text;
  redactionCount += pemPass.count;

  // Delegate to Qooqi's shared outbound secret redactor (runtime registry + extraSecrets + static tokens).
  const outboundPass = redactOutboundText(current, extraSecrets);
  if (outboundPass.redacted) {
    current = outboundPass.text;
    redactionCount += 1;
  }

  // Restore any protected pre-existing `[redacted]` markers before line-level env passes.
  if (sentinel !== null) {
    current = current.replaceAll(sentinel, SKILL_PROPOSAL_REDACTED_PLACEHOLDER);
  }

  // Scrub SSH keys, .env secret assignments, connection URLs, .npmrc/.netrc, HTTP secret headers,
  // and high-entropy raw workspace env dumps.
  for (let i = 0; i < EXTRA_SANITATION_PASSES.length; i += 1) {
    const pass = EXTRA_SANITATION_PASSES[i]!;
    const result = replaceAndCount(current, pass.pattern, pass.replacer);
    current = result.text;
    redactionCount += result.count;
  }

  // Final dynamic-only pass catches runtime/extra secrets exposed by prior scrubbing
  // without re-matching `[redacted]` placeholders.
  const finalDynamic = redactDynamicSecretsOnly(current, extraSecrets);
  if (finalDynamic !== current) {
    current = finalDynamic;
    redactionCount += 1;
  }

  return {
    text: current,
    redacted: redactionCount > 0,
    redactionCount,
    strippedUnsafeChars: controlStripped.stripped,
  };
}

function hasResidualSecret(text: string): boolean {
  const probe = text.replaceAll(SKILL_PROPOSAL_REDACTED_PLACEHOLDER, "_R_");
  if (redactOutboundText(probe).redacted) {
    return true;
  }
  return EXTRA_RESIDUAL_SECRET_PATTERNS.some((pattern) => pattern.test(probe));
}

/**
 * Validates a proposed skill identifier against path traversal, dot segments,
 * Windows reserved names, credential filenames, and Wave 3's `validateSkillId`.
 */
export function validateSkillProposalName(rawName: unknown): string {
  if (typeof rawName !== "string") {
    throw new SkillProposalCaptureError({
      code: "INVALID_SKILL_NAME",
      message: "Skill proposal name must be a non-empty string.",
    });
  }
  const trimmed = rawName.trim();
  if (
    trimmed.length < SKILL_PROPOSAL_NAME_MIN_LENGTH ||
    trimmed.length > SKILL_PROPOSAL_NAME_MAX_LENGTH
  ) {
    throw new SkillProposalCaptureError({
      code: "INVALID_SKILL_NAME",
      message: `Skill proposal name must be ${SKILL_PROPOSAL_NAME_MIN_LENGTH}-${SKILL_PROPOSAL_NAME_MAX_LENGTH} characters.`,
    });
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes(":") ||
    trimmed.includes("~") ||
    containsUnsafeControlOrBidiChars(trimmed)
  ) {
    throw new SkillProposalCaptureError({
      code: "INVALID_SKILL_NAME",
      message: `Path traversal or unsafe characters rejected in skill name: ${JSON.stringify(rawName)}`,
    });
  }
  if (!STRICT_SKILL_SLUG_PATTERN.test(trimmed)) {
    throw new SkillProposalCaptureError({
      code: "INVALID_SKILL_NAME",
      message: `Skill proposal name must be lowercase kebab-case ([a-z0-9-]): ${JSON.stringify(rawName)}`,
    });
  }
  if (WINDOWS_RESERVED_NAME_PATTERN.test(trimmed) || isSecretOrCredentialPath(trimmed)) {
    throw new SkillProposalCaptureError({
      code: "INVALID_SKILL_NAME",
      message: `Reserved or credential-like skill name rejected: ${JSON.stringify(rawName)}`,
    });
  }
  if (hasResidualSecret(trimmed) || trimmed.includes(SKILL_PROPOSAL_REDACTED_PLACEHOLDER)) {
    throw new SkillProposalCaptureError({
      code: "SECRET_REJECTED",
      message: "Skill proposal name must not contain credentials or secrets.",
    });
  }
  // Cross-check compatibility with Wave 3 SkillsInstallerService.
  try {
    return validateSkillId(trimmed);
  } catch (cause) {
    throw new SkillProposalCaptureError({
      code: "INVALID_SKILL_NAME",
      message: `Skill name failed Wave 3 skill ID validation: ${JSON.stringify(rawName)}`,
      cause,
    });
  }
}

function normalizeSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeListField(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  if (typeof value === "string") {
    return value
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim())
      .filter((line) => line.length > 0);
  }
  return [];
}

function ensureSentenceEnding(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length === 0) return trimmed;
  const last = trimmed[trimmed.length - 1] ?? "";
  if (
    last === "." ||
    last === "!" ||
    last === "?" ||
    last === "`" ||
    last === ")" ||
    last === "]"
  ) {
    return trimmed;
  }
  return `${trimmed}.`;
}

function titleCaseSlug(slug: string): string {
  return slug
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function parseFrontmatterSplit(markdown: string): {
  readonly frontmatterBlock: string;
  readonly body: string;
} | null {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (!match || !match[1]) {
    return null;
  }
  return {
    frontmatterBlock: match[1],
    body: match[2] ?? "",
  };
}

interface ParsedMarkdownSection {
  readonly heading: string;
  readonly normalizedHeading: string;
  readonly lines: readonly string[];
}

function parseBodySections(body: string): {
  readonly sections: readonly ParsedMarkdownSection[];
  readonly unclosedFence: boolean;
} {
  const lines = body.split("\n");
  const sections: Array<{
    readonly heading: string;
    readonly normalizedHeading: string;
    readonly lines: string[];
  }> = [];
  let current: {
    readonly heading: string;
    readonly normalizedHeading: string;
    readonly lines: string[];
  } | null = null;
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;

  for (const line of lines) {
    const trimmedFence = line.replace(/^[ ]{0,3}/, "").trimEnd();
    if (openFenceChar !== null) {
      let isClose = trimmedFence.length >= openFenceLen;
      if (isClose) {
        for (let i = 0; i < trimmedFence.length; i += 1) {
          if (trimmedFence[i] !== openFenceChar) {
            isClose = false;
            break;
          }
        }
      }
      if (isClose) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      if (current) current.lines.push(line);
      continue;
    }

    const fenceMatch = FENCE_LINE_PATTERN.exec(line);
    if (fenceMatch?.[1]) {
      openFenceChar = fenceMatch[1][0] as "`" | "~";
      openFenceLen = fenceMatch[1].length;
      if (current) current.lines.push(line);
      continue;
    }

    const headingMatch = /^##[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (headingMatch?.[1]) {
      const heading = headingMatch[1].trim();
      current = {
        heading,
        normalizedHeading: heading.toLowerCase().replace(/\s+/g, " "),
        lines: [],
      };
      sections.push(current);
      continue;
    }

    if (current) {
      current.lines.push(line);
    }
  }

  return {
    sections,
    unclosedFence: openFenceChar !== null,
  };
}

function hasOddInlineBackticks(line: string): boolean {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "`" && line[i - 1] !== "\\") {
      count += 1;
    }
  }
  return count % 2 === 1;
}

function sectionNonEmptyLines(section: ParsedMarkdownSection | undefined): string[] {
  return (section?.lines ?? []).map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * Validates a `SKILL.md` proposal draft for Wave 3 manifest compatibility,
 * anti-truncation guarantees, required sections, byte/line bounds, and zero residual secrets.
 */
export function validateSkillProposalMarkdown(markdown: string): SkillProposalValidationResult {
  const issues: SkillProposalValidationIssue[] = [];

  if (typeof markdown !== "string" || markdown.length === 0) {
    return {
      valid: false,
      issues: [{ code: "SIZE_OUT_OF_BOUNDS", message: "SKILL.md content is empty." }],
    };
  }

  if (containsUnsafeControlOrBidiChars(markdown)) {
    issues.push({
      code: "UNSAFE_CHARACTERS",
      message: "SKILL.md contains disallowed control, NUL, or bidirectional override characters.",
    });
  }

  const normalized = markdown.replace(/\r\n/g, "\n");
  const bytes = Buffer.from(normalized, "utf8");
  const lines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");

  if (bytes.length < SKILL_PROPOSAL_MIN_BYTES || bytes.length > SKILL_PROPOSAL_MAX_BYTES) {
    issues.push({
      code: "SIZE_OUT_OF_BOUNDS",
      message: `SKILL.md byte length (${bytes.length}) must be within ${SKILL_PROPOSAL_MIN_BYTES}..${SKILL_PROPOSAL_MAX_BYTES} bytes.`,
    });
  }

  if (lines.length < SKILL_PROPOSAL_MIN_LINES || lines.length > SKILL_PROPOSAL_MAX_LINES) {
    issues.push({
      code: "LINE_COUNT_OUT_OF_BOUNDS",
      message: `SKILL.md line count (${lines.length}) must be within ${SKILL_PROPOSAL_MIN_LINES}..${SKILL_PROPOSAL_MAX_LINES} lines.`,
    });
  }

  const split = parseFrontmatterSplit(normalized);
  if (!split) {
    issues.push({
      code: "INVALID_FRONTMATTER",
      message: "SKILL.md is missing complete YAML frontmatter delimited by ---.",
    });
  }

  let manifest: SkillManifestMetadata | null = null;
  let validatedSkillId: string | null = null;
  try {
    manifest = validateSkillManifestBytes(bytes);
  } catch (cause) {
    issues.push({
      code: "INVALID_FRONTMATTER",
      message:
        cause instanceof Error ? cause.message : "SKILL.md failed Wave 3 manifest validation.",
    });
  }

  if (manifest) {
    try {
      validatedSkillId = validateSkillProposalName(manifest.name);
    } catch (cause) {
      issues.push({
        code: "INVALID_SKILL_NAME",
        message: cause instanceof Error ? cause.message : "Invalid skill name in frontmatter.",
      });
    }

    const desc = manifest.description;
    if (
      desc.length < SKILL_PROPOSAL_DESCRIPTION_MIN_LENGTH ||
      desc.length > SKILL_PROPOSAL_DESCRIPTION_MAX_LENGTH ||
      desc.includes("\n")
    ) {
      issues.push({
        code: "INVALID_DESCRIPTION",
        message: `Frontmatter description must be a single line of ${SKILL_PROPOSAL_DESCRIPTION_MIN_LENGTH}..${SKILL_PROPOSAL_DESCRIPTION_MAX_LENGTH} characters.`,
      });
    }
    if (
      desc.includes(SKILL_PROPOSAL_REDACTED_PLACEHOLDER) ||
      TRAILING_ELLIPSIS_PATTERN.test(desc) ||
      TRUNCATION_SENTINEL_PATTERN.test(desc)
    ) {
      issues.push({
        code: "INVALID_DESCRIPTION",
        message:
          "Frontmatter description appears truncated or contains redacted credential material.",
      });
    }
  }

  const body = split?.body.trim() ?? "";
  if (body.length < SKILL_PROPOSAL_MIN_BODY_CHARS || body.length > SKILL_PROPOSAL_MAX_BODY_CHARS) {
    issues.push({
      code: "SIZE_OUT_OF_BOUNDS",
      message: `SKILL.md body length (${body.length} chars) must be within ${SKILL_PROPOSAL_MIN_BODY_CHARS}..${SKILL_PROPOSAL_MAX_BODY_CHARS} chars.`,
    });
  }

  const parsedBody = parseBodySections(body);
  if (parsedBody.unclosedFence) {
    issues.push({
      code: "UNCLOSED_CODE_FENCE",
      message: "SKILL.md contains an unclosed fenced code block (likely truncated).",
    });
  }

  const findSection = (aliases: readonly string[]): ParsedMarkdownSection | undefined =>
    parsedBody.sections.find((section) =>
      aliases.some((alias) => section.normalizedHeading === alias),
    );

  const whenSection = findSection(["when to use", "purpose", "triggers"]);
  const workflowSection = findSection(["workflow", "steps", "procedure"]);
  const verifySection = findSection(["verification", "checks", "safeguards"]);

  if (!whenSection || sectionNonEmptyLines(whenSection).length === 0) {
    issues.push({
      code: "MISSING_REQUIRED_SECTION",
      message: "SKILL.md must include a non-empty '## When to use' section.",
    });
  }

  const workflowLines = sectionNonEmptyLines(workflowSection);
  if (!workflowSection || workflowLines.length === 0) {
    issues.push({
      code: "MISSING_REQUIRED_SECTION",
      message: "SKILL.md must include a non-empty '## Workflow' section.",
    });
  } else {
    const stepLines = workflowLines.filter((line) => /^(?:\d+[.)]|[-*+])\s+\S+/.test(line));
    if (stepLines.length < SKILL_PROPOSAL_MIN_WORKFLOW_STEPS) {
      issues.push({
        code: "INSUFFICIENT_WORKFLOW_STEPS",
        message: `SKILL.md '## Workflow' must define at least ${SKILL_PROPOSAL_MIN_WORKFLOW_STEPS} concrete steps.`,
      });
    }
  }

  if (!verifySection || sectionNonEmptyLines(verifySection).length === 0) {
    issues.push({
      code: "MISSING_REQUIRED_SECTION",
      message: "SKILL.md must include a non-empty '## Verification' section.",
    });
  }

  // Anti-truncation end-of-document & per-section checks.
  const bodyLines = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const lastNonEmptyLine = bodyLines.at(-1) ?? "";
  if (lastNonEmptyLine.length > 0) {
    const isFenceCloseLine = FENCE_LINE_PATTERN.test(lastNonEmptyLine);
    if (
      TRAILING_ELLIPSIS_PATTERN.test(lastNonEmptyLine) ||
      TRUNCATION_SENTINEL_PATTERN.test(lastNonEmptyLine) ||
      DANGLING_BULLET_OR_HEADING_PATTERN.test(lastNonEmptyLine) ||
      UNCLOSED_MARKDOWN_LINK_PATTERN.test(lastNonEmptyLine) ||
      (!isFenceCloseLine &&
        (DANGLING_LINE_ENDING_PATTERN.test(lastNonEmptyLine) ||
          hasOddInlineBackticks(lastNonEmptyLine)))
    ) {
      issues.push({
        code: "TRUNCATED_CONTENT",
        message: `SKILL.md ends abruptly or appears truncated at final line: ${JSON.stringify(lastNonEmptyLine.slice(0, 80))}`,
      });
    }
  }

  for (const section of parsedBody.sections) {
    const sectionNonEmpty = sectionNonEmptyLines(section);
    const tail = sectionNonEmpty.at(-1);
    if (
      tail &&
      (TRAILING_ELLIPSIS_PATTERN.test(tail) ||
        TRUNCATION_SENTINEL_PATTERN.test(tail) ||
        UNCLOSED_MARKDOWN_LINK_PATTERN.test(tail))
    ) {
      issues.push({
        code: "TRUNCATED_CONTENT",
        message: `Section '## ${section.heading}' appears truncated.`,
      });
    }
  }

  if (hasResidualSecret(normalized)) {
    issues.push({
      code: "RESIDUAL_SECRET",
      message: "SKILL.md still contains unredacted secret or credential material.",
    });
  }

  if (issues.length > 0 || !manifest || !validatedSkillId) {
    return { valid: false, issues };
  }

  return {
    valid: true,
    skillId: validatedSkillId,
    manifest,
    byteLength: bytes.length,
    lineCount: lines.length,
    bodyCharLength: body.length,
    sections: parsedBody.sections.map((section) => section.heading),
    issues: [],
  };
}

function buildLockEntryPreview(input: {
  readonly skillId: string;
  readonly sha256: string;
  readonly totalBytes: number;
  readonly createdAt: string;
}): SkillsLockEntry {
  return {
    skillId: input.skillId,
    source: `qooqi-skill-proposal:${input.skillId}`,
    sha256: input.sha256,
    enabled: false,
    installedAt: input.createdAt,
    fileCount: 1,
    totalBytes: input.totalBytes,
  };
}

function draftFromStructuredCandidate(
  candidate: SkillProposalCandidate,
  extraSecrets?: readonly string[],
): { readonly markdown: string; readonly redactionsApplied: number } {
  const rawName = typeof candidate.name === "string" ? candidate.name : "";
  const sanitizedName = sanitizeAndRedactSkillText(rawName, extraSecrets);
  if (sanitizedName.redacted) {
    throw new SkillProposalCaptureError({
      code: "SECRET_REJECTED",
      message: "Skill proposal name contained secret material and was rejected.",
    });
  }
  const skillId = validateSkillProposalName(sanitizedName.text);

  const rawDescription = typeof candidate.description === "string" ? candidate.description : "";
  const sanitizedDesc = sanitizeAndRedactSkillText(rawDescription, extraSecrets);
  if (sanitizedDesc.redacted) {
    throw new SkillProposalCaptureError({
      code: "SECRET_REJECTED",
      message: "Skill proposal description contained secret material and was rejected.",
    });
  }
  const description = normalizeSingleLine(sanitizedDesc.text)
    .replace(/^---+|---+$/g, "")
    .trim();

  let redactionsApplied = 0;

  const sanitizeLines = (items: readonly string[]): string[] => {
    const cleaned: string[] = [];
    for (const item of items) {
      const sanitized = sanitizeAndRedactSkillText(item, extraSecrets);
      redactionsApplied += sanitized.redactionCount;
      const singleLine = normalizeSingleLine(sanitized.text);
      if (singleLine.length > 0) {
        cleaned.push(ensureSentenceEnding(singleLine));
      }
    }
    return cleaned;
  };

  const whenItems = sanitizeLines(normalizeListField(candidate.whenToUse));
  const workflowItems = sanitizeLines(normalizeListField(candidate.workflowSteps));
  const verificationItems = sanitizeLines(normalizeListField(candidate.verificationSteps));
  const constraintItems = sanitizeLines(normalizeListField(candidate.constraints));

  // Reject if a candidate is overwhelmingly redacted secret dumps rather than a reusable workflow.
  const allSteps = [...whenItems, ...workflowItems, ...verificationItems, ...constraintItems];
  const heavilyRedactedCount = allSteps.filter(
    (line) =>
      line === `${SKILL_PROPOSAL_REDACTED_PLACEHOLDER}.` ||
      line === SKILL_PROPOSAL_REDACTED_PLACEHOLDER,
  ).length;
  if (allSteps.length > 0 && heavilyRedactedCount * 2 >= allSteps.length) {
    throw new SkillProposalCaptureError({
      code: "SECRET_REJECTED",
      message: "Skill proposal consisted primarily of secret material and was rejected.",
    });
  }

  const frontmatterYaml = stringifyYaml({
    name: skillId,
    description,
    metadata: {
      origin: "qooqi-skill-proposal",
      status: "draft",
    },
  }).trimEnd();

  const parts: string[] = [
    "---",
    frontmatterYaml,
    "---",
    "",
    `# ${titleCaseSlug(skillId)}`,
    "",
    "## When to use",
    "",
    ...whenItems.map((item) => `- ${item}`),
    "",
    "## Workflow",
    "",
    ...workflowItems.map((item, index) => `${index + 1}. ${item}`),
    "",
    "## Verification",
    "",
    ...verificationItems.map((item) => `- ${item}`),
  ];

  if (constraintItems.length > 0) {
    parts.push("", "## Constraints", "", ...constraintItems.map((item) => `- ${item}`));
  }

  return {
    markdown: `${parts.join("\n")}\n`,
    redactionsApplied,
  };
}

/**
 * Drafts, redacts, and validates a clean Wave 3-compatible `SKILL.md` proposal.
 * Strictly refuses on Stable (`production`) or without `optIn: true`.
 */
export function draftSkillProposal(input: DraftSkillProposalInput): DraftedSkillProposal {
  assertSkillProposalCaptureAllowed(input.gate);

  let markdown: string;
  let redactionsApplied = 0;

  if (typeof input.candidate.markdown === "string") {
    const sanitized = sanitizeAndRedactSkillText(input.candidate.markdown, input.extraSecrets);
    markdown = sanitized.text.endsWith("\n") ? sanitized.text : `${sanitized.text}\n`;
    redactionsApplied = sanitized.redactionCount;
  } else {
    const built = draftFromStructuredCandidate(input.candidate, input.extraSecrets);
    markdown = built.markdown;
    redactionsApplied = built.redactionsApplied;
  }

  const validation = validateSkillProposalMarkdown(markdown);
  if (!validation.valid) {
    const hasSecretIssue = validation.issues.some((issue) => issue.code === "RESIDUAL_SECRET");
    const hasNameIssue = validation.issues.some((issue) => issue.code === "INVALID_SKILL_NAME");
    const hasTruncationIssue = validation.issues.some(
      (issue) =>
        issue.code === "UNCLOSED_CODE_FENCE" ||
        issue.code === "TRUNCATED_CONTENT" ||
        issue.code === "SIZE_OUT_OF_BOUNDS" ||
        issue.code === "LINE_COUNT_OUT_OF_BOUNDS",
    );
    const code: SkillProposalCaptureErrorCode = hasSecretIssue
      ? "SECRET_REJECTED"
      : hasNameIssue
        ? "INVALID_SKILL_NAME"
        : hasTruncationIssue
          ? "TRUNCATED_DRAFT"
          : "INVALID_DRAFT";
    throw new SkillProposalCaptureError({
      code,
      message: validation.issues.map((issue) => issue.message).join(" "),
      details: validation.issues.map((issue) => `${issue.code}: ${issue.message}`),
    });
  }

  const bytes = Buffer.from(markdown, "utf8");
  const skillMdSha256 = sha256Hex(bytes);
  const treeSha256 = computeSkillTreeSha256([{ path: "SKILL.md", sha256: skillMdSha256 }]);
  const createdAt = (input.now ?? (() => new Date()))().toISOString();

  return {
    skillId: validation.skillId,
    description: validation.manifest.description,
    markdown,
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    sha256: treeSha256,
    skillMdSha256,
    fileCount: 1,
    totalBytes: bytes.length,
    lineCount: validation.lineCount,
    manifest: validation.manifest,
    redacted: redactionsApplied > 0,
    redactionsApplied,
    createdAt,
    sourceThreadId: input.sourceThreadId,
    lockEntryPreview: buildLockEntryPreview({
      skillId: validation.skillId,
      sha256: treeSha256,
      totalBytes: bytes.length,
      createdAt,
    }),
  };
}

/**
 * Filters and drafts up to `SKILL_PROPOSAL_MAX_PER_REVIEW` valid, deduplicated,
 * non-existing skill proposals from a model review pass (mirroring `acceptCapturedNotes`).
 */
export function acceptSkillProposals(input: {
  readonly gate: SkillProposalGateOptions;
  readonly candidates: readonly SkillProposalCandidate[];
  readonly existingSkillIds?: ReadonlySet<string> | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly sourceThreadId?: string | undefined;
  readonly now?: (() => Date) | undefined;
}): DraftedSkillProposal[] {
  assertSkillProposalCaptureAllowed(input.gate);

  const existing = new Set<string>(
    [...(input.existingSkillIds ?? [])].map((id) => id.trim().toLowerCase()),
  );
  const seenIds = new Set<string>();
  const accepted: DraftedSkillProposal[] = [];

  for (const candidate of input.candidates) {
    if (accepted.length >= SKILL_PROPOSAL_MAX_PER_REVIEW) break;
    try {
      const draft = draftSkillProposal({
        gate: input.gate,
        candidate,
        extraSecrets: input.extraSecrets,
        sourceThreadId: input.sourceThreadId,
        now: input.now,
      });
      const key = draft.skillId.toLowerCase();
      if (existing.has(key) || seenIds.has(key)) {
        continue;
      }
      seenIds.add(key);
      accepted.push(draft);
    } catch {
      // Invalid, truncated, traversal, or secret-only candidates are dropped cleanly.
      continue;
    }
  }

  return accepted;
}

/**
 * Builds a deterministic, Wave 3 `SkillsInstallerService`-compatible ZIP archive
 * containing `<skillId>/SKILL.md` in pure TypeScript + `node:zlib` (zero external binaries).
 */
export function buildSkillProposalZipArchive(input: {
  readonly skillId: string;
  readonly markdown: string;
}): Uint8Array {
  const skillId = validateSkillProposalName(input.skillId);
  const validation = validateSkillProposalMarkdown(input.markdown);
  if (!validation.valid) {
    throw new SkillProposalCaptureError({
      code: "INVALID_DRAFT",
      message: validation.issues.map((issue) => issue.message).join(" "),
    });
  }

  const entryName = `${skillId}/SKILL.md`;
  const nameBytes = Buffer.from(entryName, "utf8");
  const rawData = Buffer.from(input.markdown, "utf8");
  const compressed = zlib.deflateRawSync(rawData);
  const useDeflate = compressed.length < rawData.length;
  const method = useDeflate ? 8 : 0;
  const payload = useDeflate ? compressed : rawData;
  const crc32 = zlib.crc32(rawData) >>> 0;
  const flags = 0x0800; // UTF-8 filename flag
  const externalAttrs = (0o100644 << 16) >>> 0; // Regular POSIX file

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(flags, 6);
  localHeader.writeUInt16LE(method, 8);
  localHeader.writeUInt32LE(crc32, 14);
  localHeader.writeUInt32LE(payload.length >>> 0, 18);
  localHeader.writeUInt32LE(rawData.length >>> 0, 22);
  localHeader.writeUInt16LE(nameBytes.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const cdOffset = localHeader.length + nameBytes.length + payload.length;
  const cdHeader = Buffer.alloc(46);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix creator
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(flags, 8);
  cdHeader.writeUInt16LE(method, 10);
  cdHeader.writeUInt32LE(crc32, 16);
  cdHeader.writeUInt32LE(payload.length >>> 0, 20);
  cdHeader.writeUInt32LE(rawData.length >>> 0, 24);
  cdHeader.writeUInt16LE(nameBytes.length, 28);
  cdHeader.writeUInt32LE(externalAttrs, 38);
  cdHeader.writeUInt32LE(0, 42);

  const cdSize = cdHeader.length + nameBytes.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize >>> 0, 12);
  eocd.writeUInt32LE(cdOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  const archive = Buffer.concat([localHeader, nameBytes, payload, cdHeader, nameBytes, eocd]);
  return new Uint8Array(archive.buffer, archive.byteOffset, archive.byteLength);
}

/**
 * Resolves the isolated staging directory `<qooqiHome>/userdata/skill-proposals`,
 * strictly separate from `<qooqiHome>/skills` and `<qooqiHome>/skills-lock.json`.
 */
export function resolveSkillProposalStagingDir(qooqiHome: string): string {
  return path.join(path.resolve(qooqiHome), "userdata", SKILL_PROPOSAL_STAGING_DIR_NAME);
}

function resolveStagingRoot(input: {
  readonly qooqiHome?: string | undefined;
  readonly stagingRootDir?: string | undefined;
}): string {
  if (input.stagingRootDir !== undefined) {
    return path.resolve(input.stagingRootDir);
  }
  if (input.qooqiHome !== undefined) {
    return resolveSkillProposalStagingDir(input.qooqiHome);
  }
  throw new SkillProposalCaptureError({
    code: "UNSAFE_PATH",
    message: "Either stagingRootDir or qooqiHome must be specified.",
  });
}

function assertContainedPath(rootDir: string, targetPath: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new SkillProposalCaptureError({
      code: "UNSAFE_PATH",
      message: `Target path escapes skill proposal staging root: ${resolvedTarget}`,
    });
  }
}

async function lstatOrNull(targetPath: string): Promise<import("node:fs").Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw cause;
  }
}

async function assertNotSymlinkIfExists(
  targetPath: string,
): Promise<import("node:fs").Stats | null> {
  const stat = await lstatOrNull(targetPath);
  if (stat?.isSymbolicLink()) {
    throw new SkillProposalCaptureError({
      code: "SYMLINK_REJECTED",
      message: `Refusing to access symlinked skill proposal path: ${targetPath}`,
    });
  }
  return stat;
}

function metadataPathForSkill(stagingRoot: string, skillId: string): string {
  return path.join(stagingRoot, `${skillId}.proposal.json`);
}

function parseMetadataJson(raw: string, expectedSkillId: string): StagedSkillProposalMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new SkillProposalCaptureError({
      code: "TAMPER_DETECTED",
      message: `Corrupt proposal metadata JSON for "${expectedSkillId}".`,
      cause,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SkillProposalCaptureError({
      code: "TAMPER_DETECTED",
      message: `Proposal metadata for "${expectedSkillId}" must be a JSON object.`,
    });
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.schemaVersion !== SKILL_PROPOSAL_METADATA_SCHEMA_VERSION ||
    record.status !== "pending_approval" ||
    record.skillId !== expectedSkillId ||
    typeof record.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(record.sha256) ||
    typeof record.skillMdSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(record.skillMdSha256) ||
    typeof record.description !== "string" ||
    typeof record.createdAt !== "string" ||
    typeof record.totalBytes !== "number" ||
    typeof record.lineCount !== "number" ||
    typeof record.redactionsApplied !== "number" ||
    record.fileCount !== 1 ||
    typeof record.lockEntryPreview !== "object" ||
    record.lockEntryPreview === null
  ) {
    throw new SkillProposalCaptureError({
      code: "TAMPER_DETECTED",
      message: `Invalid proposal metadata schema for "${expectedSkillId}".`,
    });
  }
  return record as unknown as StagedSkillProposalMetadata;
}

/**
 * Stages a drafted `SKILL.md` proposal into an isolated staging directory via
 * atomic `0600` writes (`writeFileStringAtomically`). Never modifies installed
 * skills (`<qooqiHome>/skills`) or `skills-lock.json`, and performs ZERO I/O
 * when refused (Stable or missing `optIn: true`).
 */
export async function stageSkillProposalDraft(
  input: StageSkillProposalInput,
): Promise<StagedSkillProposalRecord> {
  // Authoritative gate check BEFORE any filesystem I/O.
  assertSkillProposalCaptureAllowed(input.gate);

  const skillId = validateSkillProposalName(input.draft.skillId);
  const validation = validateSkillProposalMarkdown(input.draft.markdown);
  if (!validation.valid) {
    throw new SkillProposalCaptureError({
      code: "INVALID_DRAFT",
      message: validation.issues.map((issue) => issue.message).join(" "),
    });
  }

  const stagingRoot = resolveStagingRoot(input);
  const skillDir = path.join(stagingRoot, skillId);
  const skillFilePath = path.join(skillDir, "SKILL.md");
  const metadataFilePath = metadataPathForSkill(stagingRoot, skillId);

  assertContainedPath(stagingRoot, skillDir);
  assertContainedPath(stagingRoot, skillFilePath);
  assertContainedPath(stagingRoot, metadataFilePath);

  await assertNotSymlinkIfExists(stagingRoot);
  const existingSkillDir = await assertNotSymlinkIfExists(skillDir);
  const existingSkillFile = await assertNotSymlinkIfExists(skillFilePath);
  const existingMetadata = await assertNotSymlinkIfExists(metadataFilePath);

  if ((existingSkillDir || existingSkillFile || existingMetadata) && !input.overwrite) {
    throw new SkillProposalCaptureError({
      code: "ALREADY_STAGED",
      message: `Skill proposal "${skillId}" is already staged. Pass overwrite: true to replace it.`,
    });
  }

  const metadata: StagedSkillProposalMetadata = {
    schemaVersion: SKILL_PROPOSAL_METADATA_SCHEMA_VERSION,
    status: "pending_approval",
    skillId,
    description: input.draft.description,
    sha256: input.draft.sha256,
    skillMdSha256: input.draft.skillMdSha256,
    fileCount: 1,
    totalBytes: input.draft.totalBytes,
    lineCount: input.draft.lineCount,
    redactionsApplied: input.draft.redactionsApplied,
    createdAt: input.draft.createdAt,
    ...(input.draft.sourceThreadId !== undefined
      ? { sourceThreadId: input.draft.sourceThreadId }
      : {}),
    lockEntryPreview: input.draft.lockEntryPreview,
  };

  try {
    await Effect.runPromise(
      writeFileStringAtomically({
        filePath: skillFilePath,
        contents: input.draft.markdown,
        mode: PRIVATE_FILE_MODE,
      }),
    );
    await Effect.runPromise(
      writeFileStringAtomically({
        filePath: metadataFilePath,
        contents: `${JSON.stringify(metadata, null, 2)}\n`,
        mode: PRIVATE_FILE_MODE,
      }),
    );
  } catch (cause) {
    throw new SkillProposalCaptureError({
      code: "IO_ERROR",
      message: `Failed to stage skill proposal "${skillId}" atomically: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    });
  }

  // Verify the staged skill directory matches Wave 3's directory validator & deterministic SHA-256.
  const verifiedTree = await validateSkillDirectory(skillDir).catch((cause) => {
    throw new SkillProposalCaptureError({
      code: "TAMPER_DETECTED",
      message: `Staged skill proposal "${skillId}" failed Wave 3 directory validation.`,
      cause,
    });
  });
  if (verifiedTree.sha256 !== input.draft.sha256) {
    throw new SkillProposalCaptureError({
      code: "TAMPER_DETECTED",
      message: `Staged skill proposal "${skillId}" checksum mismatch after atomic write.`,
    });
  }

  return {
    metadata,
    stagingRoot,
    skillDir,
    skillFilePath,
    metadataFilePath,
    markdown: input.draft.markdown,
  };
}

async function readBoundedPrivateFileUtf8(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<string> {
  const flags = supportsPosixPermissions()
    ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    : fsConstants.O_RDONLY;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, flags);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new SkillProposalCaptureError({
        code: "SYMLINK_REJECTED",
        message: `Refusing to follow symlinked skill proposal path: ${filePath}`,
        cause,
      });
    }
    throw cause;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new SkillProposalCaptureError({
        code: "TAMPER_DETECTED",
        message: `Staged skill proposal ${label} is not a regular file.`,
      });
    }
    if (stat.size > maxBytes) {
      throw new SkillProposalCaptureError({
        code: "TAMPER_DETECTED",
        message: `Staged skill proposal ${label} exceeds the ${maxBytes} byte limit.`,
      });
    }
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

/**
 * Reads one staged skill proposal from the isolated staging directory, verifying
 * symlink safety, metadata schema, and on-disk Wave 3 tree SHA-256 integrity.
 */
export async function readStagedSkillProposal(input: {
  readonly gate: SkillProposalGateOptions;
  readonly qooqiHome?: string | undefined;
  readonly stagingRootDir?: string | undefined;
  readonly skillId: string;
}): Promise<StagedSkillProposalRecord> {
  assertSkillProposalCaptureAllowed(input.gate);

  const skillId = validateSkillProposalName(input.skillId);
  const stagingRoot = resolveStagingRoot(input);
  const skillDir = path.join(stagingRoot, skillId);
  const skillFilePath = path.join(skillDir, "SKILL.md");
  const metadataFilePath = metadataPathForSkill(stagingRoot, skillId);

  assertContainedPath(stagingRoot, skillDir);
  assertContainedPath(stagingRoot, skillFilePath);
  assertContainedPath(stagingRoot, metadataFilePath);

  await assertNotSymlinkIfExists(stagingRoot);
  await assertNotSymlinkIfExists(skillDir);
  const metaStat = await assertNotSymlinkIfExists(metadataFilePath);
  const skillFileStat = await assertNotSymlinkIfExists(skillFilePath);
  if (!metaStat || !skillFileStat) {
    throw new SkillProposalCaptureError({
      code: "PROPOSAL_NOT_FOUND",
      message: `Staged skill proposal "${skillId}" was not found.`,
    });
  }

  const rawMeta = await readBoundedPrivateFileUtf8(
    metadataFilePath,
    MAX_STAGED_METADATA_BYTES,
    `metadata for "${skillId}"`,
  );
  const metadata = parseMetadataJson(rawMeta, skillId);
  const verifiedTree = await validateSkillDirectory(skillDir).catch((cause) => {
    throw new SkillProposalCaptureError({
      code: "TAMPER_DETECTED",
      message: `Staged skill proposal "${skillId}" failed directory validation.`,
      cause,
    });
  });
  if (verifiedTree.sha256 !== metadata.sha256) {
    throw new SkillProposalCaptureError({
      code: "TAMPER_DETECTED",
      message: `Staged skill proposal "${skillId}" was modified on disk (expected ${metadata.sha256}, actual ${verifiedTree.sha256}).`,
    });
  }

  const markdown = await readBoundedPrivateFileUtf8(
    skillFilePath,
    SKILL_PROPOSAL_MAX_BYTES,
    `SKILL.md for "${skillId}"`,
  );
  return {
    metadata,
    stagingRoot,
    skillDir,
    skillFilePath,
    metadataFilePath,
    markdown,
  };
}

/**
 * Lists all staged skill proposals awaiting explicit user approval.
 * Performs ZERO I/O on Stable (`production`) or when `optIn !== true`.
 */
export async function listStagedSkillProposals(input: {
  readonly gate: SkillProposalGateOptions;
  readonly qooqiHome?: string | undefined;
  readonly stagingRootDir?: string | undefined;
}): Promise<readonly StagedSkillProposalMetadata[]> {
  assertSkillProposalCaptureAllowed(input.gate);

  const stagingRoot = resolveStagingRoot(input);
  const rootStat = await assertNotSymlinkIfExists(stagingRoot);
  if (!rootStat) {
    return [];
  }
  if (!rootStat.isDirectory()) {
    throw new SkillProposalCaptureError({
      code: "UNSAFE_PATH",
      message: `Skill proposal staging root is not a directory: ${stagingRoot}`,
    });
  }

  const entries = (await fs.readdir(stagingRoot)).toSorted((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  const results: StagedSkillProposalMetadata[] = [];

  for (const entry of entries) {
    if (!entry.endsWith(".proposal.json")) continue;
    const rawSkillId = entry.slice(0, -".proposal.json".length);
    let skillId: string;
    try {
      skillId = validateSkillProposalName(rawSkillId);
    } catch {
      continue;
    }
    const metaPath = path.join(stagingRoot, entry);
    const metaStat = await assertNotSymlinkIfExists(metaPath);
    if (!metaStat?.isFile()) continue;
    const raw = await readBoundedPrivateFileUtf8(
      metaPath,
      MAX_STAGED_METADATA_BYTES,
      `metadata for "${skillId}"`,
    );
    results.push(parseMetadataJson(raw, skillId));
  }

  return results;
}

/**
 * Packages a verified staged proposal into a Wave 3 `SkillsInstallerService`-compatible
 * ZIP archive ONLY when `explicitApproval: true` is supplied. Never writes to
 * `<qooqiHome>/skills` or `skills-lock.json` directly.
 */
export async function packageStagedSkillProposalForInstall(
  input: PackageStagedSkillProposalInput,
): Promise<PackagedSkillProposalArchive> {
  assertSkillProposalCaptureAllowed(input.gate);
  if (input.explicitApproval !== true) {
    throw new SkillProposalCaptureError({
      code: "APPROVAL_REQUIRED",
      message:
        "Explicit user approval (explicitApproval: true) is required before packaging a staged skill proposal for installation.",
    });
  }

  const staged = await readStagedSkillProposal(input);
  const validation = validateSkillProposalMarkdown(staged.markdown);
  if (!validation.valid) {
    throw new SkillProposalCaptureError({
      code: "INVALID_DRAFT",
      message: validation.issues.map((issue) => issue.message).join(" "),
    });
  }

  const archiveBytes = buildSkillProposalZipArchive({
    skillId: staged.metadata.skillId,
    markdown: staged.markdown,
  });

  return {
    skillId: staged.metadata.skillId,
    source: staged.metadata.lockEntryPreview.source,
    sha256: staged.metadata.sha256,
    fileCount: staged.metadata.fileCount,
    totalBytes: staged.metadata.totalBytes,
    archiveBytes,
    manifest: validation.manifest,
    lockEntryPreview: staged.metadata.lockEntryPreview,
  };
}

/**
 * Discards a staged skill proposal from the isolated staging directory.
 * Never touches installed skills or `skills-lock.json`.
 */
export async function discardStagedSkillProposal(input: {
  readonly gate: SkillProposalGateOptions;
  readonly qooqiHome?: string | undefined;
  readonly stagingRootDir?: string | undefined;
  readonly skillId: string;
}): Promise<{ readonly skillId: string; readonly removed: boolean }> {
  assertSkillProposalCaptureAllowed(input.gate);

  const skillId = validateSkillProposalName(input.skillId);
  const stagingRoot = resolveStagingRoot(input);
  const skillDir = path.join(stagingRoot, skillId);
  const metadataFilePath = metadataPathForSkill(stagingRoot, skillId);

  assertContainedPath(stagingRoot, skillDir);
  assertContainedPath(stagingRoot, metadataFilePath);

  await assertNotSymlinkIfExists(stagingRoot);
  const dirStat = await assertNotSymlinkIfExists(skillDir);
  const metaStat = await assertNotSymlinkIfExists(metadataFilePath);
  if (!dirStat && !metaStat) {
    return { skillId, removed: false };
  }

  if (metaStat) {
    await fs.rm(metadataFilePath, { force: true });
  }
  if (dirStat) {
    await fs.rm(skillDir, { recursive: true, force: true });
  }

  return { skillId, removed: true };
}
