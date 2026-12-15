import { EventId, MessageId, TurnId } from "@qooqi/contracts";
import { describe, expect, it } from "vitest";
import {
  appendBrowserAnnotationsToPrompt,
  extractTrailingBrowserAnnotations,
} from "./browserAnnotationPrompt.ts";
import { normalizeWorkspaceEntrySearchQuery } from "./searchQuery.ts";
import {
  derivePendingThreadRequestIds,
  deriveThreadSummaryMetadata,
  deriveThreadSummaryState,
} from "./threadSummary.ts";
import { importedUserMessageText, stripEmbeddedAssistantSelections } from "./threadTranscript.ts";
import { stripTrailingToolExitCode, summarizeToolRawOutput } from "./toolOutputSummary.ts";

// Reference (pre-optimization) implementations used exclusively to verify
// 100% output parity across normal, boundary, and Unicode edge cases.
function referenceStripTrailingToolExitCode(value: string): {
  output: string | null;
  exitCode?: number;
} {
  const markerIndex = value.lastIndexOf("<");
  const match =
    markerIndex < 0 ? null : /^<exited with exit code (\d+)>\s*$/i.exec(value.slice(markerIndex));
  if (!match) {
    return { output: value.trim().length > 0 ? value : null };
  }
  const output = value.slice(0, markerIndex).trimEnd();
  const exitCode = Number.parseInt(match[1]!, 10);
  return {
    output: output.trim().length > 0 ? output : null,
    ...(Number.isInteger(exitCode) ? { exitCode } : {}),
  };
}

function referenceFirstTextLine(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const firstLine = value.trim().split(/\r?\n/, 1)[0]?.trim();
  return firstLine || undefined;
}

function referenceNormalizeWorkspaceEntrySearchQuery(input: string): string {
  return input
    .trim()
    .replace(/^[@./]+/, "")
    .toLowerCase();
}

describe("Wave 6 shared hot-path optimization parity", () => {
  describe("toolOutputSummary", () => {
    it("matches reference stripTrailingToolExitCode across all boundary and Unicode inputs", () => {
      const cases = [
        "",
        "   ",
        "\t\r\n  ",
        "\u00A0\uFEFF",
        "plain output\n",
        "const m = new Map<string, number>();\nconst x = 1;\n",
        "<div>html</div>\n",
        "ok\n<exited with exit code 0>\n",
        "ok   \n<EXITED WITH EXIT CODE 137>   \r\n",
        "<exited with exit code 42>",
        "   <exited with exit code 0>   ",
        "\u00A0<exited with exit code 7>\u00A0",
        "line1\n<exited with exit code 1> trailing",
        "line1\n<exited with exit code >",
        "line1\n<exited with exit code -1>",
        "line1\n<exited with exit code 12a>",
        `line1\n<exited with exit code ${"9".repeat(400)}>`,
        "first <exited with exit code 1>\nsecond\n<exited with exit code 0>\n",
        "a".repeat(20_000) + "\n<exited with exit code 2>\n",
        "const a = x < y;\n" + "line\n".repeat(2_000),
      ];

      for (const input of cases) {
        expect(stripTrailingToolExitCode(input), JSON.stringify(input.slice(0, 60))).toEqual(
          referenceStripTrailingToolExitCode(input),
        );
      }
    });

    it("matches reference summarizeToolRawOutput stdout/error first-line extraction", () => {
      const cases: unknown[] = [
        "",
        "   \n\t  ",
        "\u00A0\u2028",
        "single line",
        "  \n  first line   \r\nsecond line\n",
        "foo\rbar\nbaz",
        "foo\r   ",
        "foo\r\n   ",
        "hello\r\r\nworld",
        "\u00A0hello\nworld",
        "hello\u00A0\nworld",
        "hello\u2028world",
        "\u000Bvertical\nnext",
        "  leading  \n" + "tail\n".repeat(1_000) + "   \n",
      ];

      for (const stdout of cases) {
        expect(summarizeToolRawOutput({ stdout }), JSON.stringify(stdout)).toEqual(
          referenceFirstTextLine(stdout),
        );
        expect(
          summarizeToolRawOutput({ isError: true, error: stdout }),
          `error:${JSON.stringify(stdout)}`,
        ).toEqual(referenceFirstTextLine(stdout));
      }
    });
  });

  describe("threadSummary", () => {
    it("preserves exact pending request replay with out-of-order, unsequenced, and mixed activities", () => {
      const filler = Array.from({ length: 120 }, (_, i) => ({
        id: EventId.makeUnsafe(`tool-${i}`),
        kind: i % 2 === 0 ? "tool.started" : "tool.completed",
        createdAt: `2026-10-15T12:00:${String(i % 60).padStart(2, "0")}.000Z`,
        sequence: undefined,
        payload: { itemType: "command_execution", step: i },
      }));

      // Out-of-order: resolution appears earlier in array with higher createdAt
      const activities = [
        ...filler.slice(0, 40),
        {
          id: EventId.makeUnsafe("act-resolve-1"),
          kind: "approval.resolved",
          createdAt: "2026-10-15T12:05:00.000Z",
          sequence: undefined,
          payload: { requestId: "req-1" },
        },
        ...filler.slice(40, 80),
        {
          id: EventId.makeUnsafe("act-open-1"),
          kind: "approval.requested",
          createdAt: "2026-10-15T12:01:00.000Z",
          sequence: undefined,
          payload: { requestId: "req-1", requestKind: "command" },
        },
        {
          id: EventId.makeUnsafe("act-open-2"),
          kind: "approval.requested",
          createdAt: "2026-10-15T12:02:00.000Z",
          sequence: undefined,
          payload: { requestId: "req-2", requestType: "dynamic_tool_call" },
        },
        {
          id: EventId.makeUnsafe("act-ui-open"),
          kind: "user-input.requested",
          createdAt: "2026-10-15T12:03:00.000Z",
          sequence: undefined,
          payload: {
            requestId: "ui-1",
            questions: [
              {
                id: "q1",
                header: "Choice",
                question: "Pick one",
                options: [{ label: "A", description: "Option A" }],
              },
            ],
          },
        },
        ...filler.slice(80),
      ];

      const pending = derivePendingThreadRequestIds({ activities });
      expect(pending).toEqual({
        approvalRequestIds: ["req-2"],
        userInputRequestIds: ["ui-1"],
      });

      // Authoritative empty pendingInteractions overrides activity replay
      expect(derivePendingThreadRequestIds({ activities, pendingInteractions: [] })).toEqual({
        approvalRequestIds: [],
        userInputRequestIds: [],
      });

      // Zero relevant activities returns empty arrays
      expect(derivePendingThreadRequestIds({ activities: filler })).toEqual({
        approvalRequestIds: [],
        userInputRequestIds: [],
      });
    });

    it("resolves latest proposed plan with exact tie-breaking parity to stable sort", () => {
      const plans = [
        {
          id: "plan-a",
          turnId: TurnId.makeUnsafe("turn-1"),
          updatedAt: "2026-10-15T12:00:00.000Z",
          implementedAt: "2026-10-15T12:01:00.000Z",
        },
        // Duplicate timestamp + id: later entry in input array must win (stable sort .at(-1))
        {
          id: "plan-a",
          turnId: TurnId.makeUnsafe("turn-1"),
          updatedAt: "2026-10-15T12:00:00.000Z",
          implementedAt: null,
        },
        {
          id: "plan-b",
          turnId: TurnId.makeUnsafe("turn-2"),
          updatedAt: "2026-10-15T12:05:00.000Z",
          implementedAt: "2026-10-15T12:06:00.000Z",
        },
      ];

      // Matching turn-1 wins over newer turn-2, and duplicate tie picks later (implementedAt: null)
      const stateForTurn1 = deriveThreadSummaryState({
        messages: [],
        activities: [],
        proposedPlans: plans,
        latestTurn: { turnId: TurnId.makeUnsafe("turn-1") },
      });
      expect(stateForTurn1.hasActionableProposedPlan).toBe(true);

      // Unmatched turn-99 falls back to overall latest (plan-b, implemented)
      const metaForTurn99 = deriveThreadSummaryMetadata({
        messages: [],
        activities: [],
        proposedPlans: plans,
        latestTurn: { turnId: TurnId.makeUnsafe("turn-99") },
      });
      expect(metaForTurn99.hasActionableProposedPlan).toBe(false);

      // Empty plans
      const emptyState = deriveThreadSummaryState({
        messages: [],
        activities: [],
        proposedPlans: [],
        latestTurn: { turnId: TurnId.makeUnsafe("turn-1") },
      });
      expect(emptyState.hasActionableProposedPlan).toBe(false);
    });
  });

  describe("threadTranscript & browserAnnotationPrompt", () => {
    it("strips embedded assistant selections and trailing browser annotations with exact parity", () => {
      const messageId = MessageId.makeUnsafe("msg-parity-1");

      // Fast-path no-op on ordinary prompts (including trailing whitespace and Unicode whitespace)
      const plain = "Fix the parser\n\nconst a = 1;\n   ";
      expect(stripEmbeddedAssistantSelections(plain)).toBe(plain);
      expect(extractTrailingBrowserAnnotations(plain, messageId)).toEqual({
        promptText: plain,
        annotations: [],
      });
      expect(importedUserMessageText(plain, messageId)).toBe(plain);

      // Embedded assistant selection stripped when followed by optional trailing context blocks
      const withSelection =
        "Review this\n\n<assistant_selection>\nquoted text\n</assistant_selection>\n<pasted_text>\nbody\n</pasted_text>";
      expect(stripEmbeddedAssistantSelections(withSelection)).toBe(
        "Review this\n<pasted_text>\nbody\n</pasted_text>",
      );

      // Trailing browser annotations round-trip including trailing ASCII & Unicode whitespace
      const annotated = appendBrowserAnnotationsToPrompt(
        "Update this heading",
        [
          {
            id: "ann-1",
            ordinal: 1,
            tabId: "tab-1",
            source: { url: "https://example.com/page", pageTitle: "Example" },
            selector: "h1.hero",
            tagName: "h1",
            role: "heading",
            name: "Title",
            text: "Hello",
            fingerprint: "fp-1",
            comment: "Make it larger",
            capturedAt: "2026-10-15T12:00:00.000Z",
          },
        ],
        messageId,
      );
      const extracted = extractTrailingBrowserAnnotations(`${annotated}\n \u00A0`, messageId);
      expect(extracted.promptText).toBe("Update this heading");
      expect(extracted.annotations).toHaveLength(1);
      expect(importedUserMessageText(`${annotated}   \n`, messageId)).toBe("Update this heading");

      // Mismatched messageId keeps prompt untouched
      expect(
        extractTrailingBrowserAnnotations(annotated, MessageId.makeUnsafe("msg-other")),
      ).toEqual({
        promptText: annotated,
        annotations: [],
      });
    });
  });

  describe("searchQuery", () => {
    it("matches reference normalizeWorkspaceEntrySearchQuery across ASCII, prefix, and Unicode inputs", () => {
      const cases = [
        "",
        "   ",
        "@@@...///",
        "@@@   ",
        "@@@ foo ",
        "  ./apps/server/src/Main.ts  ",
        "@packages/shared/src/threadSummary.ts",
        "///foo/bar/Baz",
        "ProjectionSnapshotQuery",
        "   ...@@@/Config.json   ",
        "\t\n.@/TestFile.TS\r\n",
        "\u00A0@@/MixedCase\u00A0",
        "@@@\u00A0",
        "   \u00A0@@foo",
        "Über/File.ts",
        "foo@bar.ts",
      ];

      for (const input of cases) {
        expect(normalizeWorkspaceEntrySearchQuery(input), JSON.stringify(input)).toBe(
          referenceNormalizeWorkspaceEntrySearchQuery(input),
        );
      }
    });
  });
});
