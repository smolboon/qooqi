import { describe, expect, it } from "vitest";

import { APPROVAL_TEXT_MAX_CHARS } from "../approvalTextSanitizer.ts";
import { computerApprovalDisplayArgs } from "./computerApprovalDisplay.ts";

describe("computerApprovalDisplayArgs", () => {
  it("shows step types without persisting nested typed values or credentials", () => {
    const display = computerApprovalDisplayArgs({
      app: "Safari",
      steps: [
        { type: "type_text", text: "private typed text" },
        { type: "set_value", value: "private value" },
        { type: "click", x: 8, y: 12 },
      ],
      headers: { Authorization: "Bearer private-token" },
      prompt_text: "private prompt",
    });

    expect(JSON.parse(display)).toEqual({
      app: "Safari",
      steps: { count: 3, types: ["type_text", "set_value", "click"] },
    });
    expect(display).not.toMatch(/private|Bearer|Authorization/);
  });

  it("strips ANSI escapes, control chars, and bidi spoofing and bounds overlong display JSON", () => {
    const spoofed = computerApprovalDisplayArgs({
      app: "\u001b[31mSafari\u001b[0m\u202e\u200b",
      window: "\u001b]0;Fake\u0007Main\u0008Window",
    });
    expect(JSON.parse(spoofed)).toEqual({
      app: "Safari",
      window: "MainWindow",
    });

    const hugeArgs: Record<string, unknown> = {};
    for (let i = 0; i < 40; i += 1) {
      hugeArgs[`field_${i}`] = "x".repeat(100);
    }
    const bounded = computerApprovalDisplayArgs(hugeArgs);
    expect(bounded.length).toBeLessThanOrEqual(APPROVAL_TEXT_MAX_CHARS);
    expect(bounded).toContain("[truncated]");
  });
});
