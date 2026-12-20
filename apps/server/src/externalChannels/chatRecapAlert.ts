// FILE: chatRecapAlert.ts
// Purpose: Formats Qooqi `ChatRecap` events into concise, secret-redacted outbound alerts
//          for external channels (Telegram / Official WhatsApp Agent Platform).
// Layer: Server external channels formatting

import type { ChatRecap } from "@qooqi/contracts";

import { type OutboundRedactionResult, redactOutboundText } from "./outboundRedaction.ts";

export interface FormatChatRecapAlertOptions {
  readonly threadTitle?: string;
  readonly targetLabel?: string;
  readonly extraSecrets?: readonly string[];
  /** Optional pre-compiled batch redactor created via `createOutboundTextRedactor`. */
  readonly redactor?: (text: string) => OutboundRedactionResult;
}

export interface FormattedChatRecapAlert {
  readonly text: string;
  readonly redacted: boolean;
}

function formatOutcomeLabel(outcome: ChatRecap["outcome"]): string {
  switch (outcome) {
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "interrupted":
      return "Interrupted";
  }
}

function formatDuration(durationMs: number | null): string | null {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/**
 * Formats a `ChatRecap` into a concise external channel notification and applies
 * mandatory secret redaction before it can leave the host.
 */
export function formatChatRecapOutboundAlert(
  recap: ChatRecap,
  options: FormatChatRecapAlertOptions = {},
): FormattedChatRecapAlert {
  const headerParts = [`[Qooqi ${formatOutcomeLabel(recap.outcome)}]`];
  if (options.targetLabel && options.targetLabel.trim().length > 0) {
    headerParts.push(options.targetLabel.trim());
  }
  if (options.threadTitle && options.threadTitle.trim().length > 0) {
    headerParts.push(`— ${options.threadTitle.trim()}`);
  }

  const metaParts: string[] = [];
  if (recap.filesChanged !== null) {
    metaParts.push(`${recap.filesChanged} ${recap.filesChanged === 1 ? "file" : "files"} changed`);
  }
  const formattedDuration = formatDuration(recap.durationMs);
  if (formattedDuration !== null) {
    metaParts.push(formattedDuration);
  }

  const lines: string[] = [headerParts.join(" "), recap.recap.trim()];
  if (metaParts.length > 0) {
    lines.push(`Summary: ${metaParts.join(" · ")}`);
  }
  if (recap.needsYou) {
    lines.push(
      "Action required in Qooqi Desktop or iOS (host approvals cannot be completed over external chat).",
    );
  }

  const raw = lines.join("\n");
  return options.redactor ? options.redactor(raw) : redactOutboundText(raw, options.extraSecrets);
}
