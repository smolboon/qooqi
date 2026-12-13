import {
  APPROVAL_TEXT_MAX_CHARS,
  sanitizeApprovalText,
  sanitizeApprovalValue,
} from "../approvalTextSanitizer.ts";
import { summarizeComputerAuditArgs } from "../computer/computerAuditLog.ts";

/** Show an action's shape on a durable approval card without persisting input payloads. */
export function computerApprovalDisplayArgs(args: Record<string, unknown>): string {
  const summary = summarizeComputerAuditArgs(args);
  const filtered = Object.fromEntries(
    Object.entries(summary).filter(
      ([key]) =>
        ![
          "text",
          "value",
          "prompt_text",
          "headers",
          "authorization",
          "cookie",
          "password",
          "token",
          "secret",
        ].includes(key.toLowerCase()),
    ),
  );
  const sanitized = sanitizeApprovalValue(filtered, { maxChars: APPROVAL_TEXT_MAX_CHARS });
  const serialized = JSON.stringify(sanitized);
  return serialized.length <= APPROVAL_TEXT_MAX_CHARS
    ? serialized
    : sanitizeApprovalText(serialized, { maxChars: APPROVAL_TEXT_MAX_CHARS, singleLine: true });
}
