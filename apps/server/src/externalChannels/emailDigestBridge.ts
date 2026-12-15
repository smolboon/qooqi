// FILE: emailDigestBridge.ts
// Purpose: Clean-room MIT backend for Qooqi email digests & inbound email-to-Hub triggers
//          (strictly triage/draft-only, NEVER a webmail client):
//          - Outbound `ChatRecapService` plain-text + safe HTML digest renderer with RFC 5322
//            header injection protection (`\r`/`\n` stripped/rejected), mandatory secret redaction,
//            and stable `Message-ID` / `Auto-Submitted: auto-generated` loop-safe headers.
//          - Inbound RFC 5322 trigger parser with full RFC 3834 loop guards (`Auto-Submitted != no`,
//            `Precedence: bulk|junk|list`, `X-Auto-Response-Suppress`, `List-Unsubscribe`, empty
//            `Return-Path: <>`), strict size/attachment/MIME-depth caps, untrusted-data delimiters,
//            host-approval spoof refusal, and mandatory `trustTier: "external_untrusted"` /
//            `read-triage-only` enforcement.
// Layer: Server external channels email bridge

import { createHash, randomUUID } from "node:crypto";

import {
  CommandId,
  EXTERNAL_CHANNEL_MAX_TEXT_LENGTH,
  ExternalChannelId,
  MessageId,
  type ChatRecap,
  type ExternalChannelKind,
  type ExternalChannelRouteTarget,
  type OrchestrationCommand,
  type ProjectId,
  type ThreadId,
} from "@qooqi/contracts";
import {
  EXTERNAL_CHANNELS_BETA_FEATURE,
  desktopFlavorFromBundleId,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";
import { Effect, Layer, ServiceMap } from "effect";

import type { ChatRecapServiceShape } from "../chatRecaps/Services/ChatRecapService.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectAgentServiceShape } from "../projectAgent/Services/ProjectAgentService.ts";
import {
  buildByoCapabilityRestrictions,
  type ByoCapabilityRestrictions,
} from "./byoChannelPolicy.ts";
import { formatChatRecapOutboundAlert } from "./chatRecapAlert.ts";
import { ExternalChannelError } from "./errors.ts";
import { redactOutboundError, redactOutboundText } from "./outboundRedaction.ts";
import {
  isSpoofedHostApprovalDirective,
  rejectExternalHostApproval,
  wrapUntrustedInboundContent,
  type HostApprovalRefusal,
} from "./trustBoundary.ts";

export const EMAIL_DIGEST_CHANNEL_KIND = "email-digest" as const;
export const EMAIL_DIGEST_DEFAULT_CHANNEL_ID = ExternalChannelId.makeUnsafe("email-digest");
export const EMAIL_DIGEST_DEFAULT_MESSAGE_ID_DOMAIN = "qooqi.local";
export const EMAIL_DIGEST_MESSAGE_ID_PREFIX = "qooqi-digest-";
export const EMAIL_DIGEST_MAX_RECIPIENTS = 20;
export const EMAIL_DIGEST_MAX_RECAPS = 200;
export const EMAIL_DIGEST_MAX_SUBJECT_LENGTH = 240;

export const EMAIL_INBOUND_DEFAULT_MAX_RAW_BYTES = 256 * 1024;
export const EMAIL_INBOUND_HARD_MAX_RAW_BYTES = 1024 * 1024;
export const EMAIL_INBOUND_DEFAULT_MAX_HEADER_BYTES = 32 * 1024;
export const EMAIL_INBOUND_DEFAULT_MAX_HEADERS = 128;
export const EMAIL_INBOUND_DEFAULT_MAX_BODY_CHARS = 16_000;
export const EMAIL_INBOUND_DEFAULT_MAX_ATTACHMENTS = 5;
export const EMAIL_INBOUND_DEFAULT_MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const EMAIL_INBOUND_DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const EMAIL_INBOUND_MAX_MIME_DEPTH = 4;
export const EMAIL_INBOUND_DEFAULT_DEDUP_MAX_ENTRIES = 5_000;
export const EMAIL_INBOUND_DEFAULT_DEDUP_TTL_MS = 24 * 60 * 60_000;
export const EMAIL_DIGEST_DEFAULT_MAX_AUDIT_EVENTS = 1_000;

function hasControlChars(value: string): boolean {
  for (let idx = 0; idx < value.length; idx += 1) {
    const code = value.charCodeAt(idx);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function stripControlCharsToSpace(value: string): string {
  let out = "";
  for (let idx = 0; idx < value.length; idx += 1) {
    const code = value.charCodeAt(idx);
    out += code <= 0x1f || code === 0x7f ? " " : value[idx]!;
  }
  return out;
}

const LOCAL_PART_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;
const DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
const PRECEDENCE_LOOP_TOKENS = new Set<string>([
  "bulk",
  "junk",
  "list",
  "auto_reply",
  "auto-reply",
  "autoreply",
]);
const RFC2047_WORD_PATTERN = /[=]\?([A-Za-z0-9._-]+)\?([BbQq])\?([^?\s]+)\?=/g;

function normalizeCrlf(body: string): string {
  return body.replace(/\r?\n/g, "\r\n");
}

export interface EmailDigestFeatureGateOptions {
  /** Explicit desktop flavor override (defaults to reading `QOOQI_DESKTOP_BUNDLE_ID`). */
  readonly flavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Explicit desktop bundle id override (used when `flavor` is omitted). */
  readonly bundleId?: string | undefined;
  /** Optional operator/test switch; can only disable, NEVER bypass Stable (`production`). */
  readonly enabled?: boolean | undefined;
}

/**
 * Resolves the active desktop flavor from `QOOQI_DESKTOP_BUNDLE_ID` or an explicit bundle id.
 */
export function resolveEmailDigestDesktopFlavor(
  bundleId: string | undefined = process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV],
): QooqiDesktopFlavor | "unknown" {
  return desktopFlavorFromBundleId(bundleId);
}

/**
 * Authoritative fail-closed feature gate for Qooqi's Email Digest & Inbound Hub Trigger backend.
 * ALWAYS returns `false` on Stable (`production`), performing zero I/O or timers — even when
 * `enabled: true` is passed.
 */
export function isEmailDigestBridgeEnabled(options?: EmailDigestFeatureGateOptions): boolean {
  const flavor =
    options?.flavor ??
    (options?.bundleId !== undefined
      ? desktopFlavorFromBundleId(options.bundleId)
      : resolveEmailDigestDesktopFlavor());

  if (options?.enabled === false) {
    return false;
  }
  return isBetaFeatureEnabled(EXTERNAL_CHANNELS_BETA_FEATURE, flavor);
}

/**
 * Throws `ExternalChannelError("FEATURE_DISABLED")` whenever the email digest bridge
 * is disabled (including all Stable builds).
 */
export function assertEmailDigestBridgeEnabled(options?: EmailDigestFeatureGateOptions): void {
  if (!isEmailDigestBridgeEnabled(options)) {
    throw new ExternalChannelError({
      code: "FEATURE_DISABLED",
      message: "Email digest and inbound email-to-Hub triggers are disabled on this Qooqi build.",
    });
  }
}

/**
 * Returns true if `value` contains CR (`\r`), LF (`\n`), or NUL (`\0`) header injection bytes.
 */
export function hasRfc5322HeaderInjection(value: string): boolean {
  for (let idx = 0; idx < value.length; idx += 1) {
    const code = value.charCodeAt(idx);
    if (code === 0x0d || code === 0x0a || code === 0x00) {
      return true;
    }
  }
  return false;
}

/**
 * Strips CR/LF/NUL and ASCII control characters from a single-line RFC 5322 header value,
 * collapses whitespace, and enforces a strict maximum character length.
 */
export function sanitizeRfc5322HeaderValue(
  value: string,
  maxLength = EMAIL_DIGEST_MAX_SUBJECT_LENGTH,
): string {
  const cleaned = stripControlCharsToSpace(value).replace(/\s+/gu, " ").trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd() + "…";
}

export interface ValidatedEmailAddress {
  readonly address: string;
  readonly displayName?: string;
  readonly formatted: string;
}

/**
 * Validates a domain label for use in RFC 5322 addresses and `Message-ID` headers.
 * Rejects CR/LF/NUL, whitespace, IP literals, and invalid DNS syntax.
 */
export function validateRfc5322Domain(rawDomain: string, label = "domain"): string {
  if (hasRfc5322HeaderInjection(rawDomain)) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: `RFC 5322 header injection rejected in ${label}.`,
    });
  }
  const normalized = rawDomain.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 253 || !DOMAIN_PATTERN.test(normalized)) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: `Invalid RFC 5322 ${label}: "${sanitizeRfc5322HeaderValue(rawDomain, 64)}".`,
    });
  }
  return normalized;
}

function validateBareEmailAddress(rawAddress: string, label: string): string {
  if (hasRfc5322HeaderInjection(rawAddress) || hasControlChars(rawAddress)) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: `RFC 5322 header injection rejected in ${label}.`,
    });
  }
  const trimmed = rawAddress.trim();
  if (trimmed.length === 0 || trimmed.length > 254 || /\s/.test(trimmed)) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: `Invalid email address in ${label}.`,
    });
  }
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@")) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: `Invalid email address in ${label}.`,
    });
  }
  const localPart = trimmed.slice(0, atIndex);
  const domainPart = trimmed.slice(atIndex + 1).toLowerCase();
  if (
    !LOCAL_PART_PATTERN.test(localPart) ||
    localPart.startsWith(".") ||
    localPart.endsWith(".") ||
    localPart.includes("..")
  ) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: `Invalid email local-part in ${label}.`,
    });
  }
  validateRfc5322Domain(domainPart, `${label} domain`);
  return `${localPart}@${domainPart}`;
}

/**
 * Strictly validates an RFC 5322 mailbox (`user@example.com` or `Display Name <user@example.com>`).
 * Rejects CR/LF/NUL header injection sequences immediately.
 */
export function validateRfc5322EmailAddress(
  rawMailbox: string,
  label = "email address",
): ValidatedEmailAddress {
  if (hasRfc5322HeaderInjection(rawMailbox) || hasControlChars(rawMailbox)) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: `RFC 5322 header injection rejected in ${label}.`,
    });
  }

  const trimmed = rawMailbox.trim();
  const ltIdx = trimmed.lastIndexOf("<");
  const gtIdx = trimmed.lastIndexOf(">");

  if (ltIdx >= 0 || gtIdx >= 0) {
    if (ltIdx < 0 || gtIdx !== trimmed.length - 1 || gtIdx <= ltIdx + 1) {
      throw new ExternalChannelError({
        code: "INVALID_CONFIG",
        message: `Malformed RFC 5322 mailbox in ${label}.`,
      });
    }
    const bare = trimmed.slice(ltIdx + 1, gtIdx).trim();
    const address = validateBareEmailAddress(bare, label);
    const rawDisplay = trimmed
      .slice(0, ltIdx)
      .trim()
      .replace(/^"+|"+$/g, "");
    const safeDisplay = sanitizeRfc5322HeaderValue(rawDisplay, 120)
      .replace(/[<>\\"]/g, "")
      .trim();
    if (safeDisplay.length === 0) {
      return { address, formatted: address };
    }
    const needsQuotes = /[,;:@()[\]]/.test(safeDisplay);
    const formatted = needsQuotes ? `"${safeDisplay}" <${address}>` : `${safeDisplay} <${address}>`;
    return { address, displayName: safeDisplay, formatted };
  }

  const address = validateBareEmailAddress(trimmed, label);
  return { address, formatted: address };
}

/**
 * Escapes all HTML-special characters so untrusted or dynamic text can NEVER inject
 * markup, scripts, event handlers, or attribute breakouts into rendered HTML digests.
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("/", "&#x2F;");
}

/**
 * Generates a deterministic RFC 5322 `Message-ID` for an outbound Qooqi digest so retries
 * share an identical identifier and downstream mail clients/servers can deduplicate safely.
 */
export function generateStableDigestMessageId(input: {
  readonly digestKey: string;
  readonly domain?: string;
}): string {
  const domain = validateRfc5322Domain(
    input.domain ?? EMAIL_DIGEST_DEFAULT_MESSAGE_ID_DOMAIN,
    "Message-ID domain",
  );
  const hash = createHash("sha256")
    .update("qooqi-email-digest-v1:")
    .update(input.digestKey)
    .digest("hex")
    .slice(0, 24);
  return `<${EMAIL_DIGEST_MESSAGE_ID_PREFIX}${hash}@${domain}>`;
}

export interface RenderChatRecapEmailDigestInput {
  readonly recaps: readonly ChatRecap[];
  readonly from: string;
  readonly to: string | readonly string[];
  readonly replyTo?: string;
  readonly subject?: string;
  /** When true, rejects CR/LF in `subject` instead of stripping it into a single line. */
  readonly rejectSubjectHeaderInjection?: boolean;
  /** Optional explicit stable digest key used to derive deterministic `Message-ID`. */
  readonly digestId?: string;
  readonly messageIdDomain?: string;
  readonly generatedAt?: Date | string | number;
  readonly threadTitles?: Readonly<Record<string, string>>;
  readonly projectLabels?: Readonly<Record<string, string>>;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly featureGate?: EmailDigestFeatureGateOptions | undefined;
}

export interface RenderedEmailDigest {
  readonly messageId: string;
  readonly from: string;
  readonly to: readonly string[];
  readonly replyTo?: string;
  readonly subject: string;
  readonly generatedAt: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly textBody: string;
  readonly htmlBody: string;
  readonly rawRfc5322: string;
  readonly recapIds: readonly string[];
  readonly needsYouCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly interruptedCount: number;
  readonly truncatedRecapCount: number;
  readonly redacted: boolean;
}

function resolveDate(input?: Date | string | number): Date {
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? new Date() : input;
  }
  if (typeof input === "number" && Number.isFinite(input)) {
    return new Date(input);
  }
  if (typeof input === "string") {
    const parsed = new Date(input);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date();
}

function formatDurationLabel(durationMs: number | null): string | null {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) return null;
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function outcomeBadgeStyle(
  outcome: ChatRecap["outcome"],
  needsYou: boolean,
): {
  readonly label: string;
  readonly bg: string;
  readonly fg: string;
} {
  if (needsYou) {
    return { label: "Needs You", bg: "#fff4e5", fg: "#9a3412" };
  }
  switch (outcome) {
    case "completed":
      return { label: "Completed", bg: "#ecfdf3", fg: "#166534" };
    case "failed":
      return { label: "Failed", bg: "#fef2f2", fg: "#991b1b" };
    case "interrupted":
      return { label: "Interrupted", bg: "#f3f4f6", fg: "#374151" };
  }
}

/**
 * Renders a batch of `ChatRecap` items into a loop-safe, secret-redacted RFC 5322 email
 * digest with both `text/plain` and strictly escaped `text/html` parts.
 * Strictly a one-way summary digest (NEVER a general webmail composer).
 */
export function renderChatRecapEmailDigest(
  input: RenderChatRecapEmailDigestInput,
): RenderedEmailDigest {
  assertEmailDigestBridgeEnabled(input.featureGate);

  const fromMailbox = validateRfc5322EmailAddress(input.from, "From");
  const rawRecipients = typeof input.to === "string" ? [input.to] : [...input.to];
  if (rawRecipients.length === 0) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: "At least one valid recipient email address is required for an email digest.",
    });
  }
  if (rawRecipients.length > EMAIL_DIGEST_MAX_RECIPIENTS) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: `Email digests support at most ${EMAIL_DIGEST_MAX_RECIPIENTS} recipients.`,
    });
  }
  const toMailboxes = rawRecipients.map((recipient, idx) =>
    validateRfc5322EmailAddress(recipient, `To[${idx}]`),
  );
  const replyToMailbox =
    input.replyTo !== undefined
      ? validateRfc5322EmailAddress(input.replyTo, "Reply-To")
      : undefined;

  if (
    input.subject !== undefined &&
    input.rejectSubjectHeaderInjection === true &&
    hasRfc5322HeaderInjection(input.subject)
  ) {
    throw new ExternalChannelError({
      code: "INVALID_CONFIG",
      message: "RFC 5322 header injection rejected in Subject.",
    });
  }

  const orderedAll = input.recaps.toSorted((left, right) => {
    if (left.needsYou !== right.needsYou) {
      return left.needsYou ? -1 : 1;
    }
    const timeCmp = right.createdAt.localeCompare(left.createdAt);
    if (timeCmp !== 0) return timeCmp;
    return left.id.localeCompare(right.id);
  });

  const included = orderedAll.slice(0, EMAIL_DIGEST_MAX_RECAPS);
  const truncatedRecapCount = Math.max(0, orderedAll.length - included.length);

  const needsYouCount = included.filter((item) => item.needsYou).length;
  const completedCount = included.filter((item) => item.outcome === "completed").length;
  const failedCount = included.filter((item) => item.outcome === "failed").length;
  const interruptedCount = included.filter((item) => item.outcome === "interrupted").length;

  const defaultSubject =
    included.length === 0
      ? "[Qooqi Digest] No new updates"
      : needsYouCount > 0
        ? `[Qooqi Digest] ${included.length} ${included.length === 1 ? "update" : "updates"} (${needsYouCount} needs you)`
        : `[Qooqi Digest] ${included.length} ${included.length === 1 ? "update" : "updates"}`;

  const scrubbedSubject = redactOutboundText(input.subject ?? defaultSubject, input.extraSecrets);
  const safeSubject = sanitizeRfc5322HeaderValue(
    scrubbedSubject.text.length > 0 ? scrubbedSubject.text : defaultSubject,
    EMAIL_DIGEST_MAX_SUBJECT_LENGTH,
  );

  const generatedDate = resolveDate(input.generatedAt);
  const generatedAt = generatedDate.toISOString();

  const stableKey =
    input.digestId?.trim() ||
    JSON.stringify({
      to: toMailboxes.map((m) => m.address).toSorted(),
      recapIds: included.map((r) => r.id).toSorted(),
    });
  const messageId = generateStableDigestMessageId({
    digestKey: stableKey,
    ...(input.messageIdDomain !== undefined ? { domain: input.messageIdDomain } : {}),
  });

  let anyRedacted = scrubbedSubject.redacted;

  // Build plain-text body reusing `formatChatRecapOutboundAlert` + mandatory secret redaction.
  const textSections: string[] = [
    safeSubject,
    `Generated: ${generatedAt}`,
    `Summary: ${included.length} total · ${needsYouCount} needs you · ${completedCount} completed · ${failedCount} failed · ${interruptedCount} interrupted`,
  ];

  if (needsYouCount > 0) {
    textSections.push(
      "ACTION REQUIRED: One or more threads need your input in Qooqi Desktop or iOS. Host tool, command execution, and computer-use approvals cannot be completed over email.",
    );
  }

  const htmlCards: string[] = [];

  if (included.length === 0) {
    textSections.push("No new Qooqi updates in this digest window.");
    htmlCards.push(
      '<p style="color:#4b5563;font-size:14px;margin:16px 0;">No new Qooqi updates in this digest window.</p>',
    );
  } else {
    for (const recap of included) {
      const rawThreadTitle = input.threadTitles?.[recap.threadId];
      const rawProjectLabel = input.projectLabels?.[recap.projectId];
      const formattedAlert = formatChatRecapOutboundAlert(recap, {
        ...(rawThreadTitle !== undefined ? { threadTitle: rawThreadTitle } : {}),
        ...(rawProjectLabel !== undefined ? { targetLabel: rawProjectLabel } : {}),
        ...(input.extraSecrets !== undefined ? { extraSecrets: input.extraSecrets } : {}),
      });
      if (formattedAlert.redacted) anyRedacted = true;
      textSections.push(formattedAlert.text);

      const scrubbedRecapText = redactOutboundText(recap.recap.trim(), input.extraSecrets);
      const scrubbedTitle =
        rawThreadTitle !== undefined
          ? redactOutboundText(rawThreadTitle.trim(), input.extraSecrets)
          : null;
      const scrubbedProject =
        rawProjectLabel !== undefined
          ? redactOutboundText(rawProjectLabel.trim(), input.extraSecrets)
          : null;
      if (scrubbedRecapText.redacted || scrubbedTitle?.redacted || scrubbedProject?.redacted) {
        anyRedacted = true;
      }

      const badge = outcomeBadgeStyle(recap.outcome, recap.needsYou);
      const metaBits: string[] = [];
      if (scrubbedProject && scrubbedProject.text.length > 0) {
        metaBits.push(scrubbedProject.text);
      }
      if (recap.filesChanged !== null) {
        metaBits.push(
          `${recap.filesChanged} ${recap.filesChanged === 1 ? "file" : "files"} changed`,
        );
      }
      const duration = formatDurationLabel(recap.durationMs);
      if (duration !== null) {
        metaBits.push(duration);
      }
      metaBits.push(recap.createdAt);

      const headingText =
        scrubbedTitle && scrubbedTitle.text.length > 0 ? scrubbedTitle.text : recap.threadId;

      htmlCards.push(
        [
          '<div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin:12px 0;background:#ffffff;">',
          `<div style="margin-bottom:6px;"><span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;background:${badge.bg};color:${badge.fg};">${escapeHtml(badge.label)}</span> <strong style="font-size:14px;color:#111827;">${escapeHtml(headingText)}</strong></div>`,
          `<p style="margin:6px 0;font-size:14px;line-height:1.45;color:#1f2937;">${escapeHtml(scrubbedRecapText.text)}</p>`,
          `<div style="font-size:12px;color:#6b7280;">${escapeHtml(metaBits.join(" · "))}</div>`,
          ...(recap.needsYou
            ? [
                '<div style="margin-top:8px;padding:6px 10px;border-radius:6px;background:#fff7ed;color:#9a3412;font-size:12px;">Action required in Qooqi Desktop or iOS (host approvals cannot be completed over email).</div>',
              ]
            : []),
          "</div>",
        ].join(""),
      );
    }
  }

  if (truncatedRecapCount > 0) {
    const notice = `Note: ${truncatedRecapCount} additional recap(s) omitted to respect the ${EMAIL_DIGEST_MAX_RECAPS}-item digest cap.`;
    textSections.push(notice);
    htmlCards.push(
      `<p style="font-size:12px;color:#6b7280;margin-top:12px;">${escapeHtml(notice)}</p>`,
    );
  }

  textSections.push(
    "---\nGenerated automatically by Qooqi (triage/digest summary only; host approvals require Qooqi Desktop or iOS).",
  );

  const finalTextScrubbed = redactOutboundText(textSections.join("\n\n"), input.extraSecrets);
  if (finalTextScrubbed.redacted) anyRedacted = true;

  const rawHtml = [
    "<!DOCTYPE html>",
    '<html lang="en">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(safeSubject)}</title></head>`,
    '<body style="margin:0;padding:16px;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;color:#111827;">',
    '<div style="max-width:640px;margin:0 auto;">',
    `<h1 style="font-size:18px;margin:0 0 6px 0;color:#111827;">${escapeHtml(safeSubject)}</h1>`,
    `<p style="font-size:12px;color:#6b7280;margin:0 0 12px 0;">${escapeHtml(`Generated ${generatedAt} · ${included.length} total · ${needsYouCount} needs you · ${completedCount} completed · ${failedCount} failed · ${interruptedCount} interrupted`)}</p>`,
    ...(needsYouCount > 0
      ? [
          '<div style="padding:10px 12px;border-radius:8px;background:#fff4e5;border:1px solid #fed7aa;color:#9a3412;font-size:13px;margin-bottom:14px;">Action required in Qooqi Desktop or iOS. Host tool, execution, and computer-use approvals cannot be completed over email.</div>',
        ]
      : []),
    ...htmlCards,
    '<p style="font-size:11px;color:#9ca3af;margin-top:18px;border-top:1px solid #e5e7eb;padding-top:10px;">Generated automatically by Qooqi (read-only digest notification; not a webmail client).</p>',
    "</div></body></html>",
  ].join("");

  const finalHtmlScrubbed = redactOutboundText(rawHtml, input.extraSecrets);
  if (finalHtmlScrubbed.redacted) anyRedacted = true;

  const boundaryHash = createHash("sha256")
    .update(messageId)
    .update(finalTextScrubbed.text)
    .digest("hex")
    .slice(0, 20);
  const boundary = `----=_QooqiDigest_${boundaryHash}`;

  const headers: Record<string, string> = {
    From: fromMailbox.formatted,
    To: toMailboxes.map((m) => m.formatted).join(", "),
    ...(replyToMailbox !== undefined ? { "Reply-To": replyToMailbox.formatted } : {}),
    Subject: safeSubject,
    Date: generatedDate.toUTCString(),
    "Message-ID": messageId,
    "Auto-Submitted": "auto-generated",
    Precedence: "bulk",
    "X-Auto-Response-Suppress": "All",
    "X-Qooqi-Digest": "1",
    "MIME-Version": "1.0",
    "Content-Type": `multipart/alternative; boundary="${boundary}"`,
  };

  // Final defense-in-depth invariant: no serialized header name or value may contain CR/LF/NUL.
  const headerLines: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_PATTERN.test(name) || hasRfc5322HeaderInjection(value)) {
      throw new ExternalChannelError({
        code: "INVALID_CONFIG",
        message: `Refused unsafe RFC 5322 header "${name}".`,
      });
    }
    headerLines.push(`${name}: ${value}`);
  }

  const rawRfc5322 = [
    ...headerLines,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: 8bit",
    "",
    normalizeCrlf(finalTextScrubbed.text),
    "",
    `--${boundary}`,
    'Content-Type: text/html; charset="utf-8"',
    "Content-Transfer-Encoding: 8bit",
    "",
    normalizeCrlf(finalHtmlScrubbed.text),
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");

  return {
    messageId,
    from: fromMailbox.address,
    to: toMailboxes.map((m) => m.address),
    ...(replyToMailbox !== undefined ? { replyTo: replyToMailbox.address } : {}),
    subject: safeSubject,
    generatedAt,
    headers,
    textBody: finalTextScrubbed.text,
    htmlBody: finalHtmlScrubbed.text,
    rawRfc5322,
    recapIds: included.map((r) => r.id),
    needsYouCount,
    completedCount,
    failedCount,
    interruptedCount,
    truncatedRecapCount,
    redacted: anyRedacted,
  };
}

// ── Inbound RFC 5322 Email-to-Hub Trigger Parser (Strictly Triage/Draft-Only) ──

export type InboundEmailDropReason =
  | "raw_size_cap_exceeded"
  | "header_cap_exceeded"
  | "malformed_rfc5322"
  | "loop_guard_auto_submitted"
  | "loop_guard_precedence"
  | "loop_guard_auto_response_suppress"
  | "loop_guard_list_unsubscribe"
  | "loop_guard_empty_return_path"
  | "loop_guard_self_origin"
  | "missing_or_invalid_from"
  | "sender_not_allowed"
  | "attachment_cap_exceeded"
  | "empty_message"
  | "host_approval_spoof"
  | "unmapped_route"
  | "duplicate_message";

export interface InboundEmailAttachmentMetadata {
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

export interface EmailHubRouteTarget {
  readonly kind: "hub";
  readonly hubId: ProjectId;
  readonly threadId?: ThreadId;
}

export interface ParseInboundEmailTriggerOptions {
  readonly channelId?: ExternalChannelId;
  /** Route map keyed by lowercase recipient address (`hub+ops@example.com`) -> Hub target. */
  readonly recipientHubRoutes?: Readonly<Record<string, EmailHubRouteTarget>>;
  /** Optional fallback Hub target when no explicit recipient route matches. */
  readonly defaultHubRouteTarget?: EmailHubRouteTarget;
  /** Optional explicit sender allowlist (lowercase addresses; wildcards ignored). */
  readonly allowedSenderAddresses?: readonly string[];
  /** Optional explicit sender domain allowlist (lowercase domains; wildcards ignored). */
  readonly allowedSenderDomains?: readonly string[];
  /** Configured self address; inbound mail from this address is dropped to prevent loops. */
  readonly selfAddress?: string;
  readonly maxRawBytes?: number;
  readonly maxHeaderBytes?: number;
  readonly maxHeaders?: number;
  readonly maxBodyChars?: number;
  readonly maxAttachments?: number;
  readonly maxAttachmentBytes?: number;
  readonly maxTotalAttachmentBytes?: number | undefined;
  readonly featureGate?: EmailDigestFeatureGateOptions | undefined;
}

export interface ParsedInboundEmailTrigger {
  readonly messageId: string;
  readonly from: string;
  readonly fromDisplayName?: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly date: string | null;
  readonly inReplyTo: string | null;
  readonly bodyText: string;
  readonly bodyTruncated: boolean;
  readonly attachments: readonly InboundEmailAttachmentMetadata[];
  readonly rawSizeBytes: number;
  readonly routeTarget: EmailHubRouteTarget;
  /** Unconditional hard security invariant: inbound email is ALWAYS `external_untrusted`. */
  readonly trustTier: "external_untrusted";
  /** Unconditional hard security invariant: inbound email is ALWAYS `read-triage-only`. */
  readonly capabilityCeiling: "read-triage-only";
  /** Explicitly marks strictly triage/draft-only handling (NEVER a webmail client). */
  readonly triageMode: "triage-draft-only";
  /** Unconditional hard security invariant: host approvals are NEVER allowed via email. */
  readonly hostApprovalsAllowed: false;
  readonly capabilities: ByoCapabilityRestrictions;
  readonly untrustedWrapped: true;
  /** Breakout-resistant `<qooqi_external_untrusted_data>` payload ready for Hub triage. */
  readonly routedText: string;
}

export type ParseInboundEmailTriggerResult =
  | {
      readonly accepted: true;
      readonly trigger: ParsedInboundEmailTrigger;
    }
  | {
      readonly accepted: false;
      readonly dropReason: InboundEmailDropReason;
      readonly detail: string;
      readonly messageId?: string;
      readonly from?: string;
      readonly approvalRefusal?: HostApprovalRefusal;
    };

function decodeRfc2047EncodedWords(raw: string): string {
  return raw.replace(
    RFC2047_WORD_PATTERN,
    (fullMatch, charsetRaw: string, encRaw: string, payload: string) => {
      const charset = charsetRaw.toLowerCase();
      if (
        charset !== "utf-8" &&
        charset !== "utf8" &&
        charset !== "us-ascii" &&
        charset !== "iso-8859-1"
      ) {
        return fullMatch;
      }
      try {
        if (encRaw.toUpperCase() === "B") {
          const bytes = Buffer.from(payload, "base64");
          return charset === "iso-8859-1" ? bytes.toString("latin1") : bytes.toString("utf8");
        }
        // Q-encoding: `_` -> space, `=XX` -> byte.
        const bytes: number[] = [];
        for (let idx = 0; idx < payload.length; idx += 1) {
          const ch = payload[idx]!;
          if (ch === "_") {
            bytes.push(0x20);
          } else if (ch === "=" && idx + 2 < payload.length) {
            const hex = payload.slice(idx + 1, idx + 3);
            const parsed = Number.parseInt(hex, 16);
            if (!Number.isNaN(parsed)) {
              bytes.push(parsed);
              idx += 2;
              continue;
            }
            bytes.push(ch.charCodeAt(0));
          } else {
            bytes.push(ch.charCodeAt(0));
          }
        }
        const buf = Buffer.from(bytes);
        return charset === "iso-8859-1" ? buf.toString("latin1") : buf.toString("utf8");
      } catch {
        return fullMatch;
      }
    },
  );
}

function parseRfc5322Headers(
  headerBlock: string,
  maxHeaders: number,
):
  | { readonly ok: true; readonly headers: Map<string, string[]> }
  | {
      readonly ok: false;
      readonly reason: "header_cap_exceeded" | "malformed_rfc5322";
      readonly detail: string;
    } {
  const rawLines = headerBlock.split(/\r?\n/);
  const unfolded: string[] = [];

  for (const line of rawLines) {
    if (line.length === 0) continue;
    if (line[0] === " " || line[0] === "\t") {
      if (unfolded.length === 0) {
        return { ok: false, reason: "malformed_rfc5322", detail: "Leading folded header line." };
      }
      unfolded[unfolded.length - 1] = `${unfolded[unfolded.length - 1]} ${line.trim()}`;
    } else {
      unfolded.push(line);
      if (unfolded.length > maxHeaders) {
        return {
          ok: false,
          reason: "header_cap_exceeded",
          detail: `Email exceeds maximum header count (${maxHeaders}).`,
        };
      }
    }
  }

  const headers = new Map<string, string[]>();
  for (const line of unfolded) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      return { ok: false, reason: "malformed_rfc5322", detail: "Malformed RFC 5322 header line." };
    }
    const name = line.slice(0, colonIdx).trim();
    if (!HEADER_NAME_PATTERN.test(name)) {
      return { ok: false, reason: "malformed_rfc5322", detail: "Invalid RFC 5322 header name." };
    }
    const key = name.toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    const existing = headers.get(key);
    if (existing) {
      existing.push(value);
    } else {
      headers.set(key, [value]);
    }
  }

  return { ok: true, headers };
}

function parseContentTypeHeader(raw?: string): {
  readonly mimeType: string;
  readonly params: ReadonlyMap<string, string>;
} {
  if (!raw || raw.trim().length === 0) {
    return { mimeType: "text/plain", params: new Map() };
  }
  const segments = raw.split(";");
  const mimeType = (segments[0] ?? "text/plain").trim().toLowerCase() || "text/plain";
  const params = new Map<string, string>();
  for (const segment of segments.slice(1)) {
    const eqIdx = segment.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = segment.slice(0, eqIdx).trim().toLowerCase();
    let val = segment.slice(eqIdx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    if (key.length > 0) {
      params.set(key, val);
    }
  }
  return { mimeType, params };
}

function decodeQuotedPrintable(raw: string): string {
  const softJoined = raw.replace(/[=]\r?\n/g, "");
  const bytes: number[] = [];
  for (let idx = 0; idx < softJoined.length; idx += 1) {
    const ch = softJoined[idx]!;
    if (ch === "=" && idx + 2 < softJoined.length) {
      const hex = softJoined.slice(idx + 1, idx + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        idx += 2;
        continue;
      }
    }
    const code = ch.charCodeAt(0);
    if (code <= 0xff) {
      bytes.push(code);
    } else {
      for (const byte of Buffer.from(ch, "utf8")) {
        bytes.push(byte);
      }
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeTransferEncodingToText(rawBody: string, encodingRaw?: string): string {
  const encoding = (encodingRaw ?? "7bit").trim().toLowerCase();
  if (encoding === "base64") {
    const compact = rawBody.replace(/\s+/g, "");
    return Buffer.from(compact, "base64").toString("utf8");
  }
  if (encoding === "quoted-printable") {
    return decodeQuotedPrintable(rawBody);
  }
  return rawBody;
}

function estimateEncodedPayloadBytes(rawBody: string, encodingRaw?: string): number {
  const encoding = (encodingRaw ?? "7bit").trim().toLowerCase();
  if (encoding === "base64") {
    const compact = rawBody.replace(/\s+/g, "");
    const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
  }
  return Buffer.byteLength(rawBody, "utf8");
}

/**
 * Strips HTML markup into safe plain text without executing or preserving scripts/styles/tags.
 */
function stripHtmlToPlainText(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitHeaderAndBody(
  raw: string,
): { readonly headerBlock: string; readonly body: string } | null {
  const crlfIdx = raw.indexOf("\r\n\r\n");
  const lfIdx = raw.indexOf("\n\n");
  if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx <= lfIdx)) {
    return { headerBlock: raw.slice(0, crlfIdx), body: raw.slice(crlfIdx + 4) };
  }
  if (lfIdx >= 0) {
    return { headerBlock: raw.slice(0, lfIdx), body: raw.slice(lfIdx + 2) };
  }
  return null;
}

interface MimeWalkState {
  plainParts: string[];
  htmlParts: string[];
  attachments: InboundEmailAttachmentMetadata[];
  totalAttachmentBytes: number;
  attachmentCapError: string | null;
}

function extractMimeParts(
  headers: ReadonlyMap<string, string[]>,
  body: string,
  depth: number,
  caps: {
    readonly maxAttachments: number;
    readonly maxAttachmentBytes: number;
    readonly maxTotalAttachmentBytes: number;
    readonly maxHeaders: number;
  },
  state: MimeWalkState,
): void {
  if (state.attachmentCapError !== null || depth > EMAIL_INBOUND_MAX_MIME_DEPTH) {
    return;
  }

  const ct = parseContentTypeHeader(headers.get("content-type")?.[0]);
  const disposition = parseContentTypeHeader(headers.get("content-disposition")?.[0]);
  const transferEncoding = headers.get("content-transfer-encoding")?.[0];

  if (ct.mimeType.startsWith("multipart/")) {
    const boundary = ct.params.get("boundary");
    if (!boundary || boundary.length === 0) {
      return;
    }
    const delimiter = `--${boundary}`;
    const closingDelimiter = `${delimiter}--`;
    const lines = body.split(/\r?\n/);
    const rawParts: string[] = [];
    let currentPartLines: string[] | null = null;

    for (const line of lines) {
      const trimmedLine = line.trimEnd();
      if (trimmedLine === closingDelimiter) {
        if (currentPartLines !== null) {
          rawParts.push(currentPartLines.join("\r\n"));
        }
        break;
      }
      if (trimmedLine === delimiter) {
        if (currentPartLines !== null) {
          rawParts.push(currentPartLines.join("\r\n"));
        }
        currentPartLines = [];
        continue;
      }
      if (currentPartLines !== null) {
        currentPartLines.push(line);
      }
    }

    for (const part of rawParts) {
      if (state.attachmentCapError !== null) return;
      const split = splitHeaderAndBody(part);
      if (!split) continue;
      const parsed = parseRfc5322Headers(split.headerBlock, caps.maxHeaders);
      if (!parsed.ok) continue;
      extractMimeParts(parsed.headers, split.body, depth + 1, caps, state);
    }
    return;
  }

  const filenameParam = disposition.params.get("filename") ?? ct.params.get("name");
  const isAttachment =
    disposition.mimeType === "attachment" ||
    filenameParam !== undefined ||
    (ct.mimeType !== "text/plain" && ct.mimeType !== "text/html");

  if (isAttachment) {
    const sizeBytes = estimateEncodedPayloadBytes(body, transferEncoding);
    if (state.attachments.length >= caps.maxAttachments) {
      state.attachmentCapError = `Email exceeds maximum attachment count (${caps.maxAttachments}).`;
      return;
    }
    if (sizeBytes > caps.maxAttachmentBytes) {
      state.attachmentCapError = `Attachment exceeds per-attachment size cap (${caps.maxAttachmentBytes} bytes).`;
      return;
    }
    if (state.totalAttachmentBytes + sizeBytes > caps.maxTotalAttachmentBytes) {
      state.attachmentCapError = `Attachments exceed total size cap (${caps.maxTotalAttachmentBytes} bytes).`;
      return;
    }
    const safeFilename = sanitizeRfc5322HeaderValue(
      decodeRfc2047EncodedWords(filenameParam ?? "unnamed-attachment"),
      128,
    ).replace(/[\\/]/g, "_");
    state.attachments.push({
      filename: safeFilename || "unnamed-attachment",
      contentType: ct.mimeType,
      sizeBytes,
    });
    state.totalAttachmentBytes += sizeBytes;
    return;
  }

  const decodedText = decodeTransferEncodingToText(body, transferEncoding);
  if (ct.mimeType === "text/plain") {
    state.plainParts.push(decodedText.trim());
  } else if (ct.mimeType === "text/html") {
    state.htmlParts.push(stripHtmlToPlainText(decodedText));
  }
}

function extractMailboxAddressesFromHeader(rawValues: readonly string[] | undefined): string[] {
  if (!rawValues) return [];
  const addresses: string[] = [];
  for (const raw of rawValues) {
    for (const piece of raw.split(",")) {
      const trimmed = piece.trim();
      if (trimmed.length === 0) continue;
      try {
        addresses.push(validateRfc5322EmailAddress(trimmed, "recipient").address.toLowerCase());
      } catch {
        // Ignore unparseable secondary entries.
      }
    }
  }
  return addresses;
}

function hasSpoofedApprovalLine(subject: string, bodyText: string): boolean {
  if (isSpoofedHostApprovalDirective(subject) || isSpoofedHostApprovalDirective(bodyText)) {
    return true;
  }
  for (const line of bodyText.split(/\r?\n/)) {
    if (isSpoofedHostApprovalDirective(line)) {
      return true;
    }
  }
  return false;
}

function checkInboundLoopGuards(
  headers: ReadonlyMap<string, string[]>,
  selfAddress?: string,
): { readonly dropReason: InboundEmailDropReason; readonly detail: string } | null {
  // 1. RFC 3834 Auto-Submitted != no
  const autoSubmittedValues = headers.get("auto-submitted") ?? [];
  for (const raw of autoSubmittedValues) {
    const normalized = raw.trim().toLowerCase();
    if (normalized.length > 0 && normalized !== "no") {
      return {
        dropReason: "loop_guard_auto_submitted",
        detail: `Dropped automated email (Auto-Submitted: ${sanitizeRfc5322HeaderValue(raw, 64)}).`,
      };
    }
  }

  // 2. Precedence: bulk | junk | list | auto_reply
  const precedenceValues = headers.get("precedence") ?? [];
  for (const raw of precedenceValues) {
    const tokens = raw
      .toLowerCase()
      .split(/[\s,;]+/)
      .filter((t) => t.length > 0);
    if (tokens.some((token) => PRECEDENCE_LOOP_TOKENS.has(token))) {
      return {
        dropReason: "loop_guard_precedence",
        detail: `Dropped bulk/list/auto email (Precedence: ${sanitizeRfc5322HeaderValue(raw, 64)}).`,
      };
    }
  }

  // 3. X-Auto-Response-Suppress
  const suppressValues = headers.get("x-auto-response-suppress") ?? [];
  if (suppressValues.some((raw) => raw.trim().length > 0)) {
    return {
      dropReason: "loop_guard_auto_response_suppress",
      detail: "Dropped email carrying X-Auto-Response-Suppress header.",
    };
  }

  // 4. List-Unsubscribe
  const listUnsubscribeValues = headers.get("list-unsubscribe") ?? [];
  if (listUnsubscribeValues.some((raw) => raw.trim().length > 0)) {
    return {
      dropReason: "loop_guard_list_unsubscribe",
      detail: "Dropped mailing-list email carrying List-Unsubscribe header.",
    };
  }

  // 5. Empty Return-Path: <> (null reverse-path bounce/DSN)
  const returnPathValues = headers.get("return-path") ?? [];
  for (const raw of returnPathValues) {
    const normalized = raw.trim();
    if (normalized === "" || normalized === "<>" || /^<\s*>$/.test(normalized)) {
      return {
        dropReason: "loop_guard_empty_return_path",
        detail: "Dropped bounce/DSN email with empty Return-Path: <>.",
      };
    }
  }

  // 6. Self-origin loop guard (Qooqi digest marker or matching selfAddress)
  if ((headers.get("x-qooqi-digest") ?? []).some((v) => v.trim().length > 0)) {
    return {
      dropReason: "loop_guard_self_origin",
      detail: "Dropped self-originating Qooqi email digest.",
    };
  }
  const msgIds = headers.get("message-id") ?? [];
  if (
    msgIds.some((id) => id.trim().toLowerCase().startsWith(`<${EMAIL_DIGEST_MESSAGE_ID_PREFIX}`))
  ) {
    return {
      dropReason: "loop_guard_self_origin",
      detail: "Dropped self-originating Qooqi digest Message-ID.",
    };
  }
  if (selfAddress !== undefined) {
    const normalizedSelf = selfAddress.trim().toLowerCase();
    const fromAddresses = extractMailboxAddressesFromHeader(headers.get("from"));
    if (normalizedSelf.length > 0 && fromAddresses.includes(normalizedSelf)) {
      return {
        dropReason: "loop_guard_self_origin",
        detail: "Dropped email originating from Qooqi's own digest address.",
      };
    }
  }

  return null;
}

/**
 * Parses a raw RFC 5322 inbound email into a strictly `external_untrusted`,
 * `read-triage-only` (triage/draft-only) Hub trigger envelope with loop guards,
 * strict size & attachment caps, approval-spoof refusal, and breakout-resistant
 * untrusted-data framing.
 */
export function parseInboundEmailTrigger(
  rawEmail: string,
  options: ParseInboundEmailTriggerOptions = {},
): ParseInboundEmailTriggerResult {
  assertEmailDigestBridgeEnabled(options.featureGate);

  const channelId = options.channelId ?? EMAIL_DIGEST_DEFAULT_CHANNEL_ID;
  const maxRawBytes = Math.min(
    EMAIL_INBOUND_HARD_MAX_RAW_BYTES,
    Math.max(1_024, options.maxRawBytes ?? EMAIL_INBOUND_DEFAULT_MAX_RAW_BYTES),
  );
  const maxHeaderBytes = Math.max(
    1_024,
    options.maxHeaderBytes ?? EMAIL_INBOUND_DEFAULT_MAX_HEADER_BYTES,
  );
  const maxHeaders = Math.max(8, options.maxHeaders ?? EMAIL_INBOUND_DEFAULT_MAX_HEADERS);
  const maxBodyChars = Math.min(
    EXTERNAL_CHANNEL_MAX_TEXT_LENGTH,
    Math.max(128, options.maxBodyChars ?? EMAIL_INBOUND_DEFAULT_MAX_BODY_CHARS),
  );
  const maxAttachments = Math.max(
    0,
    options.maxAttachments ?? EMAIL_INBOUND_DEFAULT_MAX_ATTACHMENTS,
  );
  const maxAttachmentBytes = Math.max(
    0,
    options.maxAttachmentBytes ?? EMAIL_INBOUND_DEFAULT_MAX_ATTACHMENT_BYTES,
  );
  const maxTotalAttachmentBytes = Math.max(
    maxAttachmentBytes,
    options.maxTotalAttachmentBytes ?? EMAIL_INBOUND_DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES,
  );

  const rawSizeBytes = Buffer.byteLength(rawEmail, "utf8");
  if (rawSizeBytes > maxRawBytes) {
    return {
      accepted: false,
      dropReason: "raw_size_cap_exceeded",
      detail: `Inbound email (${rawSizeBytes} bytes) exceeds cap of ${maxRawBytes} bytes.`,
    };
  }

  const split = splitHeaderAndBody(rawEmail);
  if (!split) {
    return {
      accepted: false,
      dropReason: "malformed_rfc5322",
      detail: "Inbound email is missing the RFC 5322 header/body separator.",
    };
  }

  const headerBytes = Buffer.byteLength(split.headerBlock, "utf8");
  if (headerBytes > maxHeaderBytes) {
    return {
      accepted: false,
      dropReason: "header_cap_exceeded",
      detail: `Inbound email header section (${headerBytes} bytes) exceeds cap of ${maxHeaderBytes} bytes.`,
    };
  }

  const parsedHeaders = parseRfc5322Headers(split.headerBlock, maxHeaders);
  if (!parsedHeaders.ok) {
    return {
      accepted: false,
      dropReason: parsedHeaders.reason,
      detail: parsedHeaders.detail,
    };
  }
  const headers = parsedHeaders.headers;

  const rawMessageId = headers.get("message-id")?.[0]?.trim();
  const messageId =
    rawMessageId && rawMessageId.length > 0
      ? sanitizeRfc5322HeaderValue(rawMessageId, 200)
      : `<sha256-${createHash("sha256").update(rawEmail).digest("hex").slice(0, 24)}@qooqi.inbound>`;

  // Enforce RFC 3834 & self-origin loop guards BEFORE any body parsing.
  const loopHit = checkInboundLoopGuards(headers, options.selfAddress);
  if (loopHit !== null) {
    return {
      accepted: false,
      dropReason: loopHit.dropReason,
      detail: loopHit.detail,
      messageId,
    };
  }

  // Parse and validate sender (`From`).
  const rawFrom = headers.get("from")?.[0];
  if (!rawFrom) {
    return {
      accepted: false,
      dropReason: "missing_or_invalid_from",
      detail: "Inbound email is missing a From header.",
      messageId,
    };
  }
  let fromMailbox: ValidatedEmailAddress;
  try {
    fromMailbox = validateRfc5322EmailAddress(decodeRfc2047EncodedWords(rawFrom), "From");
  } catch {
    return {
      accepted: false,
      dropReason: "missing_or_invalid_from",
      detail: "Inbound email has an invalid From address.",
      messageId,
    };
  }

  const senderAddress = fromMailbox.address.toLowerCase();
  const senderDomain = senderAddress.slice(senderAddress.indexOf("@") + 1);

  // Enforce optional fail-closed sender address / domain allowlists (wildcards ignored).
  const allowedAddresses = new Set<string>(
    (options.allowedSenderAddresses ?? [])
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0 && !item.includes("*")),
  );
  const allowedDomains = new Set<string>(
    (options.allowedSenderDomains ?? [])
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0 && !item.includes("*")),
  );
  const hasSenderAllowlist =
    options.allowedSenderAddresses !== undefined || options.allowedSenderDomains !== undefined;
  if (
    hasSenderAllowlist &&
    !allowedAddresses.has(senderAddress) &&
    !allowedDomains.has(senderDomain)
  ) {
    return {
      accepted: false,
      dropReason: "sender_not_allowed",
      detail: "Inbound email sender is not on the configured allowlist.",
      messageId,
      from: senderAddress,
    };
  }

  // Extract MIME parts with strict attachment count/size caps (metadata only, zero disk writes).
  const walkState: MimeWalkState = {
    plainParts: [],
    htmlParts: [],
    attachments: [],
    totalAttachmentBytes: 0,
    attachmentCapError: null,
  };
  extractMimeParts(
    headers,
    split.body,
    0,
    { maxAttachments, maxAttachmentBytes, maxTotalAttachmentBytes, maxHeaders },
    walkState,
  );
  if (walkState.attachmentCapError !== null) {
    return {
      accepted: false,
      dropReason: "attachment_cap_exceeded",
      detail: walkState.attachmentCapError,
      messageId,
      from: senderAddress,
    };
  }

  const rawSubject = headers.get("subject")?.[0] ?? "";
  const subject = sanitizeRfc5322HeaderValue(
    decodeRfc2047EncodedWords(rawSubject),
    EMAIL_DIGEST_MAX_SUBJECT_LENGTH,
  );

  const chosenBody =
    walkState.plainParts.filter((p) => p.length > 0).join("\n\n") ||
    walkState.htmlParts.filter((p) => p.length > 0).join("\n\n");
  const normalizedBody = chosenBody.replace(/\r\n/g, "\n").trim();

  if (subject.length === 0 && normalizedBody.length === 0) {
    return {
      accepted: false,
      dropReason: "empty_message",
      detail: "Inbound email has neither subject nor body text.",
      messageId,
      from: senderAddress,
    };
  }

  const bodyTruncated = normalizedBody.length > maxBodyChars;
  const boundedBody = bodyTruncated
    ? `${normalizedBody.slice(0, Math.max(0, maxBodyChars - 1)).trimEnd()}…`
    : normalizedBody;

  // Hard security boundary: reject spoofed host approval directives in subject or body.
  if (hasSpoofedApprovalLine(subject, boundedBody)) {
    const approvalRefusal = rejectExternalHostApproval({
      channelId,
      channelKind: EMAIL_DIGEST_CHANNEL_KIND as unknown as ExternalChannelKind,
      trustTier: "external_untrusted",
    });
    return {
      accepted: false,
      dropReason: "host_approval_spoof",
      detail: approvalRefusal.error.message,
      messageId,
      from: senderAddress,
      approvalRefusal,
    };
  }

  // Resolve strict Hub triage route target from recipient headers.
  const toAddresses = extractMailboxAddressesFromHeader(headers.get("to"));
  const candidateRecipients = [
    ...toAddresses,
    ...extractMailboxAddressesFromHeader(headers.get("delivered-to")),
    ...extractMailboxAddressesFromHeader(headers.get("x-original-to")),
  ];

  const routeMap = new Map<string, EmailHubRouteTarget>();
  for (const [key, target] of Object.entries(options.recipientHubRoutes ?? {})) {
    const cleanKey = key.trim().toLowerCase();
    if (cleanKey.length > 0) {
      routeMap.set(cleanKey, target);
    }
  }

  let routeTarget: EmailHubRouteTarget | undefined;
  for (const addr of candidateRecipients) {
    const matched = routeMap.get(addr);
    if (matched) {
      routeTarget = matched;
      break;
    }
  }
  routeTarget ??= options.defaultHubRouteTarget;

  if (!routeTarget) {
    return {
      accepted: false,
      dropReason: "unmapped_route",
      detail: "Inbound email recipient does not map to any configured Hub triage route.",
      messageId,
      from: senderAddress,
    };
  }

  const dateHeader = headers.get("date")?.[0]?.trim() ?? null;
  const inReplyTo = headers.get("in-reply-to")?.[0]?.trim() ?? null;

  const attachmentSummaryLines =
    walkState.attachments.length > 0
      ? [
          `Attachments (${walkState.attachments.length}, metadata only — not persisted or executed):`,
          ...walkState.attachments.map(
            (att) => `- ${att.filename} (${att.contentType}, ${att.sizeBytes} bytes)`,
          ),
        ]
      : [];

  const triagePayload = [
    "[QOOQI EMAIL-TO-HUB TRIAGE TRIGGER — READ/TRIAGE/DRAFT-ONLY]",
    `From: ${fromMailbox.formatted}`,
    ...(toAddresses.length > 0 ? [`To: ${toAddresses.join(", ")}`] : []),
    `Subject: ${subject || "(no subject)"}`,
    `Message-ID: ${messageId}`,
    ...(dateHeader !== null ? [`Date: ${sanitizeRfc5322HeaderValue(dateHeader, 128)}`] : []),
    ...(inReplyTo !== null ? [`In-Reply-To: ${sanitizeRfc5322HeaderValue(inReplyTo, 200)}`] : []),
    ...attachmentSummaryLines,
    "",
    boundedBody || "(empty body)",
    ...(bodyTruncated ? ["", "[Body truncated to configured safety cap.]"] : []),
  ].join("\n");

  // Always wrap in breakout-resistant `<qooqi_external_untrusted_data>` delimiters.
  const routedText = wrapUntrustedInboundContent(triagePayload, {
    channelId,
    channelKind: EMAIL_DIGEST_CHANNEL_KIND as unknown as ExternalChannelKind,
    senderId: senderAddress,
    conversationId: messageId,
  });

  const capabilities = buildByoCapabilityRestrictions("read-triage-only", "external_untrusted");

  return {
    accepted: true,
    trigger: {
      messageId,
      from: senderAddress,
      ...(fromMailbox.displayName !== undefined
        ? { fromDisplayName: fromMailbox.displayName }
        : {}),
      to: toAddresses,
      subject,
      date: dateHeader,
      inReplyTo,
      bodyText: boundedBody,
      bodyTruncated,
      attachments: walkState.attachments,
      rawSizeBytes,
      routeTarget,
      trustTier: "external_untrusted",
      capabilityCeiling: "read-triage-only",
      triageMode: "triage-draft-only",
      hostApprovalsAllowed: false,
      capabilities,
      untrustedWrapped: true,
      routedText,
    },
  };
}

// ── Effect Scoped EmailDigestBridge Service & Layer ──

export type EmailDigestTransport = (
  digest: RenderedEmailDigest,
) => Promise<{ readonly accepted: boolean; readonly providerMessageId?: string }>;

export interface EmailTriggerHubDispatchInput {
  readonly trigger: ParsedInboundEmailTrigger;
  readonly routeTarget: ExternalChannelRouteTarget;
  readonly resolvedThreadId?: ThreadId;
  readonly recommendedRuntimeMode: "approval-required";
  readonly recommendedInteractionMode: "plan";
  readonly enableComputerControl: false;
}

export type EmailTriggerHubDispatcher = (input: EmailTriggerHubDispatchInput) => Promise<void>;

export type EmailDigestBridgeAuditEventType =
  | "digest_rendered"
  | "digest_sent"
  | "digest_send_failed"
  | "inbound_trigger_dispatched"
  | "inbound_trigger_dropped"
  | "host_approval_refused";

export interface EmailDigestBridgeAuditEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly eventType: EmailDigestBridgeAuditEventType;
  readonly messageId?: string;
  readonly sender?: string;
  readonly trustTier?: "external_untrusted";
  readonly capabilityCeiling?: "read-triage-only";
  readonly reason?: string;
  readonly hubId?: ProjectId;
  readonly threadId?: ThreadId;
  readonly redacted?: boolean;
}

export interface EmailDigestBridgeStatusSnapshot {
  readonly enabled: boolean;
  readonly digestsSent: number;
  readonly triggersDispatched: number;
  readonly triggersDropped: number;
  readonly dedupCacheSize: number;
  readonly auditEventCount: number;
  readonly capturedAt: string;
}

export interface MakeEmailDigestBridgeOptions {
  readonly channelId?: ExternalChannelId | undefined;
  readonly featureGate?: EmailDigestFeatureGateOptions | undefined;
  readonly transport?: EmailDigestTransport | undefined;
  readonly chatRecapService?: ChatRecapServiceShape | undefined;
  readonly hubDispatcher?: EmailTriggerHubDispatcher | undefined;
  readonly orchestrationEngine?: OrchestrationEngineShape | undefined;
  readonly projectAgentService?: ProjectAgentServiceShape | undefined;
  readonly parseDefaults?:
    | Omit<ParseInboundEmailTriggerOptions, "featureGate" | "channelId">
    | undefined;
  readonly now?: (() => number) | undefined;
  readonly maxDedupEntries?: number | undefined;
  readonly dedupTtlMs?: number | undefined;
  readonly maxAuditEvents?: number | undefined;
  readonly onAuditEvent?: ((event: EmailDigestBridgeAuditEvent) => void) | undefined;
}

export interface EmailDigestBridgeShape {
  readonly enabled: boolean;

  readonly renderDigest: (
    input: Omit<RenderChatRecapEmailDigestInput, "featureGate">,
  ) => Effect.Effect<RenderedEmailDigest, ExternalChannelError>;

  readonly sendDigest: (
    input: Omit<RenderChatRecapEmailDigestInput, "featureGate">,
  ) => Effect.Effect<
    { readonly digest: RenderedEmailDigest; readonly providerMessageId?: string },
    ExternalChannelError
  >;

  readonly sendChatRecapServiceDigest: (
    input: Omit<RenderChatRecapEmailDigestInput, "featureGate" | "recaps"> & {
      readonly recaps?: readonly ChatRecap[];
      readonly limit?: number;
      readonly needsYouOnly?: boolean;
    },
  ) => Effect.Effect<
    { readonly digest: RenderedEmailDigest; readonly providerMessageId?: string } | null,
    ExternalChannelError
  >;

  readonly parseInboundTrigger: (
    rawEmail: string,
    overrides?: Omit<ParseInboundEmailTriggerOptions, "featureGate">,
  ) => Effect.Effect<ParseInboundEmailTriggerResult, ExternalChannelError>;

  readonly ingestInboundTrigger: (
    rawEmail: string,
    overrides?: Omit<ParseInboundEmailTriggerOptions, "featureGate">,
  ) => Effect.Effect<ParseInboundEmailTriggerResult, ExternalChannelError>;

  /** Unconditionally refuses settling host approvals over email and logs an explicit audit entry. */
  readonly settleExternalHostApproval: (input: {
    readonly approvalRequestId: string;
    readonly decision: "approve" | "deny";
    readonly sender?: string;
    readonly messageId?: string;
  }) => Effect.Effect<never, ExternalChannelError>;

  readonly getAuditLog: () => Effect.Effect<readonly EmailDigestBridgeAuditEvent[]>;
  readonly getStatusSnapshot: () => Effect.Effect<EmailDigestBridgeStatusSnapshot>;
}

export class EmailDigestBridge extends ServiceMap.Service<
  EmailDigestBridge,
  EmailDigestBridgeShape
>()("qooqi/externalChannels/EmailDigestBridge") {}

function toEmailBridgeError(cause: unknown): ExternalChannelError {
  if (cause instanceof ExternalChannelError) return cause;
  return new ExternalChannelError({
    code: "DISPATCH_ERROR",
    message: redactOutboundError(cause),
    cause,
  });
}

function emailDisabledFailure(): Effect.Effect<never, ExternalChannelError> {
  return Effect.fail(
    new ExternalChannelError({
      code: "FEATURE_DISABLED",
      message: "Email digest and inbound email-to-Hub triggers are disabled on this Qooqi build.",
    }),
  );
}

export const makeEmailDigestBridge = (options: MakeEmailDigestBridgeOptions = {}) =>
  Effect.gen(function* () {
    const enabled = isEmailDigestBridgeEnabled(options.featureGate);
    const channelId = options.channelId ?? EMAIL_DIGEST_DEFAULT_CHANNEL_ID;
    const now = options.now ?? (() => Date.now());
    const maxAuditEvents = Math.max(
      10,
      options.maxAuditEvents ?? EMAIL_DIGEST_DEFAULT_MAX_AUDIT_EVENTS,
    );
    const maxDedupEntries = Math.max(
      10,
      options.maxDedupEntries ?? EMAIL_INBOUND_DEFAULT_DEDUP_MAX_ENTRIES,
    );
    const dedupTtlMs = Math.max(1_000, options.dedupTtlMs ?? EMAIL_INBOUND_DEFAULT_DEDUP_TTL_MS);

    const auditLog: EmailDigestBridgeAuditEvent[] = [];
    const recordAudit = (
      event: Omit<EmailDigestBridgeAuditEvent, "id" | "timestamp">,
    ): EmailDigestBridgeAuditEvent => {
      const entry: EmailDigestBridgeAuditEvent = {
        id: `eaud_${randomUUID()}`,
        timestamp: new Date(now()).toISOString(),
        ...event,
      };
      auditLog.push(entry);
      if (auditLog.length > maxAuditEvents) {
        auditLog.splice(0, auditLog.length - maxAuditEvents);
      }
      options.onAuditEvent?.(entry);
      return entry;
    };

    // On Stable builds (`enabled === false`), construct zero caches, zero timers, and perform zero I/O.
    if (!enabled) {
      return {
        enabled: false,
        renderDigest: () => emailDisabledFailure(),
        sendDigest: () => emailDisabledFailure(),
        sendChatRecapServiceDigest: () => emailDisabledFailure(),
        parseInboundTrigger: () => emailDisabledFailure(),
        ingestInboundTrigger: () => emailDisabledFailure(),
        settleExternalHostApproval: (input) =>
          Effect.suspend(() => {
            const refusal = rejectExternalHostApproval({
              channelId,
              channelKind: EMAIL_DIGEST_CHANNEL_KIND as unknown as ExternalChannelKind,
              trustTier: "external_untrusted",
              approvalRequestId: input.approvalRequestId,
            });
            recordAudit({
              eventType: "host_approval_refused",
              ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
              ...(input.sender !== undefined ? { sender: input.sender } : {}),
              trustTier: "external_untrusted",
              capabilityCeiling: "read-triage-only",
              reason: refusal.reason,
            });
            return Effect.fail(refusal.error);
          }),
        getAuditLog: () => Effect.succeed([...auditLog]),
        getStatusSnapshot: () =>
          Effect.succeed({
            enabled: false,
            digestsSent: 0,
            triggersDispatched: 0,
            triggersDropped: 0,
            dedupCacheSize: 0,
            auditEventCount: auditLog.length,
            capturedAt: new Date(now()).toISOString(),
          }),
      } satisfies EmailDigestBridgeShape;
    }

    const dedupMap = new Map<string, number>();
    let digestsSent = 0;
    let triggersDispatched = 0;
    let triggersDropped = 0;

    const pruneAndCheckDedup = (messageId: string): boolean => {
      const nowMs = now();
      for (const [key, seenAt] of dedupMap) {
        if (nowMs - seenAt >= dedupTtlMs) {
          dedupMap.delete(key);
        }
      }
      const existing = dedupMap.get(messageId);
      if (existing !== undefined && nowMs - existing < dedupTtlMs) {
        dedupMap.delete(messageId);
        dedupMap.set(messageId, existing);
        return true;
      }
      dedupMap.set(messageId, nowMs);
      while (dedupMap.size > maxDedupEntries) {
        const oldest = dedupMap.keys().next().value;
        if (oldest === undefined) break;
        dedupMap.delete(oldest);
      }
      return false;
    };

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        dedupMap.clear();
      }),
    );

    const resolveHubThreadId = async (
      target: EmailHubRouteTarget,
    ): Promise<ThreadId | undefined> => {
      if (target.threadId !== undefined) return target.threadId;
      if (options.projectAgentService) {
        const overview = await Effect.runPromise(
          options.projectAgentService.getOverview({ projectId: target.hubId }, { kind: "user" }),
        ).catch(() => null);
        if (overview?.config?.coordinatorThreadId) {
          return overview.config.coordinatorThreadId;
        }
      }
      return undefined;
    };

    const sendDigestInternal = async (
      input: Omit<RenderChatRecapEmailDigestInput, "featureGate">,
    ): Promise<{ readonly digest: RenderedEmailDigest; readonly providerMessageId?: string }> => {
      if (!options.transport) {
        throw new ExternalChannelError({
          code: "INVALID_CONFIG",
          message: "No email digest transport is configured.",
        });
      }
      const digest = renderChatRecapEmailDigest({
        ...input,
        featureGate: options.featureGate,
      });
      try {
        const transportResult = await options.transport(digest);
        if (!transportResult.accepted) {
          throw new ExternalChannelError({
            code: "TRANSPORT_ERROR",
            message: "Email digest transport rejected delivery.",
          });
        }
        digestsSent += 1;
        recordAudit({
          eventType: "digest_sent",
          messageId: digest.messageId,
          redacted: digest.redacted,
        });
        return {
          digest,
          ...(transportResult.providerMessageId !== undefined
            ? { providerMessageId: transportResult.providerMessageId }
            : {}),
        };
      } catch (error) {
        recordAudit({
          eventType: "digest_send_failed",
          messageId: digest.messageId,
          reason: redactOutboundError(error, input.extraSecrets),
        });
        throw toEmailBridgeError(error);
      }
    };

    const mergeParseOptions = (
      overrides?: Omit<ParseInboundEmailTriggerOptions, "featureGate">,
    ): ParseInboundEmailTriggerOptions => ({
      ...options.parseDefaults,
      ...overrides,
      channelId: overrides?.channelId ?? channelId,
      featureGate: options.featureGate,
    });

    return {
      enabled: true,

      renderDigest: (input) =>
        Effect.try({
          try: () => {
            const digest = renderChatRecapEmailDigest({
              ...input,
              featureGate: options.featureGate,
            });
            recordAudit({
              eventType: "digest_rendered",
              messageId: digest.messageId,
              redacted: digest.redacted,
            });
            return digest;
          },
          catch: toEmailBridgeError,
        }),

      sendDigest: (input) =>
        Effect.tryPromise({
          try: () => sendDigestInternal(input),
          catch: toEmailBridgeError,
        }),

      sendChatRecapServiceDigest: (input) =>
        Effect.tryPromise({
          try: async () => {
            let recaps: readonly ChatRecap[];
            if (input.recaps !== undefined) {
              recaps = input.recaps;
            } else if (options.chatRecapService) {
              const listed = await Effect.runPromise(
                options.chatRecapService.list(
                  input.limit !== undefined ? { limit: input.limit } : {},
                ),
              );
              recaps = listed.recaps;
            } else {
              recaps = [];
            }

            const filtered =
              input.needsYouOnly === true ? recaps.filter((item) => item.needsYou) : recaps;
            if (filtered.length === 0) {
              return null;
            }

            return sendDigestInternal({
              ...input,
              recaps: filtered,
            });
          },
          catch: toEmailBridgeError,
        }),

      parseInboundTrigger: (rawEmail, overrides) =>
        Effect.try({
          try: () => parseInboundEmailTrigger(rawEmail, mergeParseOptions(overrides)),
          catch: toEmailBridgeError,
        }),

      ingestInboundTrigger: (rawEmail, overrides) =>
        Effect.tryPromise({
          try: async () => {
            const parsed = parseInboundEmailTrigger(rawEmail, mergeParseOptions(overrides));
            if (!parsed.accepted) {
              triggersDropped += 1;
              recordAudit({
                eventType:
                  parsed.dropReason === "host_approval_spoof"
                    ? "host_approval_refused"
                    : "inbound_trigger_dropped",
                ...(parsed.messageId !== undefined ? { messageId: parsed.messageId } : {}),
                ...(parsed.from !== undefined ? { sender: parsed.from } : {}),
                trustTier: "external_untrusted",
                capabilityCeiling: "read-triage-only",
                reason: parsed.dropReason,
              });
              return parsed;
            }

            const { trigger } = parsed;
            if (pruneAndCheckDedup(trigger.messageId)) {
              triggersDropped += 1;
              recordAudit({
                eventType: "inbound_trigger_dropped",
                messageId: trigger.messageId,
                sender: trigger.from,
                trustTier: "external_untrusted",
                capabilityCeiling: "read-triage-only",
                reason: "duplicate_message",
              });
              return {
                accepted: false,
                dropReason: "duplicate_message" as const,
                detail: `Duplicate inbound email trigger (${trigger.messageId}).`,
                messageId: trigger.messageId,
                from: trigger.from,
              };
            }

            const resolvedThreadId = await resolveHubThreadId(trigger.routeTarget);

            if (options.hubDispatcher) {
              await options.hubDispatcher({
                trigger,
                routeTarget: trigger.routeTarget,
                ...(resolvedThreadId !== undefined ? { resolvedThreadId } : {}),
                recommendedRuntimeMode: "approval-required",
                recommendedInteractionMode: "plan",
                enableComputerControl: false,
              });
            } else if (options.orchestrationEngine && resolvedThreadId !== undefined) {
              // Strictly triage/draft-only: `approval-required` + `plan` + `enableComputerControl: false`.
              const command: OrchestrationCommand = {
                type: "thread.turn.start",
                commandId: CommandId.makeUnsafe(
                  `emailtrigger:${channelId}:${createHash("sha256").update(trigger.messageId).digest("hex").slice(0, 16)}`,
                ),
                threadId: resolvedThreadId,
                message: {
                  messageId: MessageId.makeUnsafe(`emailmsg_${randomUUID()}`),
                  role: "user",
                  text: trigger.routedText,
                  attachments: [],
                },
                enableComputerControl: false,
                dispatchMode: "queue",
                dispatchOrigin: "agent",
                runtimeMode: "approval-required",
                interactionMode: "plan",
                createdAt: new Date(now()).toISOString(),
              };
              await Effect.runPromise(options.orchestrationEngine.dispatch(command));
            }

            triggersDispatched += 1;
            recordAudit({
              eventType: "inbound_trigger_dispatched",
              messageId: trigger.messageId,
              sender: trigger.from,
              trustTier: "external_untrusted",
              capabilityCeiling: "read-triage-only",
              hubId: trigger.routeTarget.hubId,
              ...(resolvedThreadId !== undefined ? { threadId: resolvedThreadId } : {}),
            });

            return parsed;
          },
          catch: toEmailBridgeError,
        }),

      settleExternalHostApproval: (input) =>
        Effect.suspend(() => {
          const refusal = rejectExternalHostApproval({
            channelId,
            channelKind: EMAIL_DIGEST_CHANNEL_KIND as unknown as ExternalChannelKind,
            trustTier: "external_untrusted",
            approvalRequestId: input.approvalRequestId,
          });
          recordAudit({
            eventType: "host_approval_refused",
            ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
            ...(input.sender !== undefined ? { sender: input.sender } : {}),
            trustTier: "external_untrusted",
            capabilityCeiling: "read-triage-only",
            reason: refusal.reason,
          });
          return Effect.fail(refusal.error);
        }),

      getAuditLog: () => Effect.succeed([...auditLog]),

      getStatusSnapshot: () =>
        Effect.succeed({
          enabled: true,
          digestsSent,
          triggersDispatched,
          triggersDropped,
          dedupCacheSize: dedupMap.size,
          auditEventCount: auditLog.length,
          capturedAt: new Date(now()).toISOString(),
        }),
    } satisfies EmailDigestBridgeShape;
  });

export const makeEmailDigestBridgeLayer = (
  options: MakeEmailDigestBridgeOptions = {},
): Layer.Layer<EmailDigestBridge> =>
  Layer.effect(EmailDigestBridge, makeEmailDigestBridge(options));
