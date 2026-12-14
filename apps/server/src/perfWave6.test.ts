import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { joinMessageTextChunks } from "./persistence/messageTextChunks.ts";
import {
  orchestrationMessageFromProjectionRow,
  projectionThreadMessageFromRow,
  ProjectionThreadMessageDbRowSchema,
  type ProjectionThreadMessageDbRow,
} from "./persistence/projectionThreadMessageRow.ts";
import {
  decodeOptionRowWithSchemaFallback,
  decodeRowsWithSchemaFallback,
  FAST_DECODE_FALLBACK,
  tryDecodeProjectionCheckpointRowFast,
  tryDecodeProjectionLatestTurnRowFast,
  tryDecodeProjectionThreadActivityRowFast,
  tryDecodeProjectionThreadMessageRowFast,
  tryDecodeProjectionThreadSessionRowFast,
  tryDecodeProjectionThreadShellRowFast,
} from "./orchestration/Layers/projectionRowDecoders.ts";
import {
  appendCappedBufferedText,
  joinedBufferedReasoningSummaryParts,
} from "./orchestration/Layers/ProviderRuntimeIngestion.ts";
import { readableReasoningDetail } from "./orchestration/providerRuntimeActivityProjection.ts";

const BUFFERED_TEXT_TRUNCATION_MARKER = "... [truncated]";

// Reference (pre-optimization) implementations for strict output parity checks.
function referenceAppendCappedBufferedText(existing: string, delta: string, limit: number): string {
  const normalizedLimit = Math.max(0, Math.floor(limit));
  if (normalizedLimit === 0) {
    return "";
  }
  const next = `${existing}${delta}`;
  if (next.length <= normalizedLimit) {
    return next;
  }
  if (normalizedLimit <= BUFFERED_TEXT_TRUNCATION_MARKER.length) {
    return BUFFERED_TEXT_TRUNCATION_MARKER.slice(0, normalizedLimit);
  }
  return `${next.slice(
    0,
    normalizedLimit - BUFFERED_TEXT_TRUNCATION_MARKER.length,
  )}${BUFFERED_TEXT_TRUNCATION_MARKER}`;
}

function referenceJoinedBufferedReasoningSummaryParts(
  parts: ReadonlyMap<number, string> | undefined,
): string | undefined {
  if (!parts) return undefined;
  return readableReasoningDetail(
    Array.from(parts.entries())
      .toSorted(([left], [right]) => left - right)
      .map(([, text]) => text.trim())
      .filter((text) => text.length > 0)
      .join("\n\n"),
  );
}

describe("Wave 6 server hot-path optimization parity", () => {
  describe("projectionRowDecoders & message row mappers", () => {
    it("decodes message rows with 100% parity to ProjectionThreadMessageDbRowSchema", () => {
      const rawRows = [
        // Standard full SQLite row (all optional columns present)
        {
          messageId: "msg-1",
          threadId: "thread-1",
          turnId: "turn-1",
          role: "assistant",
          text: "Hello world",
          textChunks: "[]",
          encodedText: null,
          attachments: "[]",
          skills: null,
          mentions: null,
          asyncUserInput: null,
          dispatchMode: null,
          dispatchOrigin: null,
          startsNewTurn: null,
          isStreaming: 0,
          source: "native",
          sequence: 1,
          createdAt: "2026-10-15T12:00:00.000Z",
          updatedAt: "2026-10-15T12:00:01.000Z",
        },
        // Streaming row with chunks + user dispatch fields + leading/trailing whitespace on IDs
        {
          messageId: "  msg-2  ",
          threadId: "thread-1",
          turnId: null,
          role: "user",
          text: "",
          textChunks: '["part 1"," part 2"]',
          encodedText: '"prefix:"',
          attachments: null,
          skills: "[]",
          mentions: "[]",
          asyncUserInput: undefined,
          dispatchMode: "queue",
          dispatchOrigin: "user",
          startsNewTurn: 1,
          isStreaming: 1,
          source: "native",
          sequence: 2,
          createdAt: "2026-10-15T12:00:02.000Z",
          updatedAt: "2026-10-15T12:00:03.000Z",
        },
        // Non-ASCII boundary IDs (must fall back to full trim semantics)
        {
          messageId: "\u00A0msg-3\u00A0",
          threadId: "thread-é",
          turnId: null,
          role: "system",
          text: "System notice",
          attachments: null,
          skills: null,
          mentions: null,
          dispatchMode: null,
          dispatchOrigin: null,
          startsNewTurn: 0,
          isStreaming: 0,
          source: "native",
          sequence: null,
          createdAt: "2026-10-15T12:00:04.000Z",
          updatedAt: "2026-10-15T12:00:04.000Z",
        },
        // Non-empty attachments falls back cleanly to Schema decoder inside batch
        {
          messageId: "msg-4",
          threadId: "thread-1",
          turnId: "turn-2",
          role: "user",
          text: "See image",
          attachments: JSON.stringify([
            {
              type: "image",
              id: "att-1",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 128,
            },
          ]),
          skills: null,
          mentions: null,
          dispatchMode: null,
          dispatchOrigin: null,
          startsNewTurn: null,
          isStreaming: 0,
          source: "native",
          sequence: 4,
          createdAt: "2026-10-15T12:00:05.000Z",
          updatedAt: "2026-10-15T12:00:05.000Z",
        },
      ];

      // First 3 hit fast path, 4th triggers fallback
      expect(tryDecodeProjectionThreadMessageRowFast(rawRows[0])).not.toBe(FAST_DECODE_FALLBACK);
      expect(tryDecodeProjectionThreadMessageRowFast(rawRows[1])).not.toBe(FAST_DECODE_FALLBACK);
      expect(tryDecodeProjectionThreadMessageRowFast(rawRows[2])).not.toBe(FAST_DECODE_FALLBACK);
      expect(tryDecodeProjectionThreadMessageRowFast(rawRows[3])).toBe(FAST_DECODE_FALLBACK);

      const fastDecoded = Effect.runSync(
        decodeRowsWithSchemaFallback<ProjectionThreadMessageDbRow>(
          rawRows,
          tryDecodeProjectionThreadMessageRowFast,
          ProjectionThreadMessageDbRowSchema,
        ),
      );
      const schemaDecoded = rawRows.map((row) =>
        Schema.decodeUnknownSync(ProjectionThreadMessageDbRowSchema)(row),
      );

      expect(fastDecoded).toEqual(schemaDecoded);

      // Verify projection mappers + joinMessageTextChunks parity
      for (let i = 0; i < fastDecoded.length; i += 1) {
        const fastMsg = orchestrationMessageFromProjectionRow(fastDecoded[i]!);
        const schemaMsg = orchestrationMessageFromProjectionRow(schemaDecoded[i]!);
        expect(fastMsg).toEqual(schemaMsg);

        const fastRec = projectionThreadMessageFromRow(fastDecoded[i]!);
        const schemaRec = projectionThreadMessageFromRow(schemaDecoded[i]!);
        expect(fastRec).toEqual(schemaRec);
      }

      // Single-chunk & empty-chunk text joins
      expect(joinMessageTextChunks({ text: "base", textChunks: [] })).toBe("base");
      expect(joinMessageTextChunks({ text: "", textChunks: ["only"] })).toBe("only");
      expect(joinMessageTextChunks({ text: "pre:", textChunks: ["only"] })).toBe("pre:only");
      expect(joinMessageTextChunks({ text: "", encodedText: "enc:", textChunks: ["a", "b"] })).toBe(
        "enc:ab",
      );
    });

    it("fast-decodes empty '{}' activity payloads as fresh distinct objects", () => {
      const raw = {
        activityId: "act-1",
        threadId: "thread-1",
        turnId: "turn-1",
        tone: "tool",
        kind: "tool.started",
        summary: "Started",
        payload: "{}",
        sequence: 10,
        sequenceSource: "orchestration",
        createdAt: "2026-10-15T12:00:00.000Z",
      };
      const first = tryDecodeProjectionThreadActivityRowFast(raw) as Record<string, unknown>;
      const second = tryDecodeProjectionThreadActivityRowFast(raw) as Record<string, unknown>;
      expect(first).not.toBe(FAST_DECODE_FALLBACK);
      expect(first.payload).toEqual({});
      expect(first.payload).not.toBe(second.payload);
      expect(first.sequenceSource).toBe("orchestration");

      const withoutSeqSource = tryDecodeProjectionThreadActivityRowFast({
        ...raw,
        sequenceSource: undefined,
      }) as Record<string, unknown>;
      expect("sequenceSource" in withoutSeqSource).toBe(false);
    });

    it("preserves exact optional property omission across shell, session, latest-turn, and checkpoint fast decoders", () => {
      const shellNoPrs = tryDecodeProjectionThreadShellRowFast({
        threadId: "thread-1",
        projectId: "proj-1",
        title: "Title",
        modelSelection: '{"provider":"codex","model":"gpt-5-codex"}',
        runtimeMode: "full-access",
        interactionMode: "default",
        envMode: "local",
        branch: null,
        worktreePath: null,
        workingDirectory: null,
        associatedWorktreePath: null,
        associatedWorktreeBranch: null,
        associatedWorktreeRef: null,
        createBranchFlowCompleted: 0,
        isPinned: 0,
        isProjectImport: 0,
        parentThreadId: null,
        creationSource: null,
        sourceThreadId: null,
        sourceTurnId: null,
        gatewayOperationId: null,
        gatewayOperationIndex: null,
        subagentAgentId: null,
        subagentNickname: null,
        subagentRole: null,
        forkSourceThreadId: null,
        forkSourceMessageId: null,
        sidechatSourceThreadId: null,
        sidechatContext: null,
        sidechatLastActivityAt: null,
        sidechatExpiredAt: null,
        lastKnownPr: null,
        latestTurnId: null,
        handoff: null,
        claudeCacheReview: null,
        goal: null,
        goalStartedAt: null,
        goalPausedAt: null,
        latestUserMessageAt: null,
        latestHumanMessageAt: null,
        pendingApprovalCount: 0,
        pendingUserInputCount: 0,
        hasActionableProposedPlan: 0,
        createdAt: "2026-10-15T12:00:00.000Z",
        updatedAt: "2026-10-15T12:00:00.000Z",
        archivedAt: null,
        settledAt: null,
        usageLimitRecoverySource: null,
        usageLimitRecovery: null,
        usageLimitRecoveryCancelledAt: null,
        usageLimitRecoveryCancelledTurnId: null,
        usageLimitRecoveryLastResetAt: null,
        snoozedUntil: null,
        snoozeReminderAt: null,
        deletedAt: null,
      }) as Record<string, unknown>;
      expect(shellNoPrs).not.toBe(FAST_DECODE_FALLBACK);
      expect("pullRequests" in shellNoPrs).toBe(false);

      const session = tryDecodeProjectionThreadSessionRowFast({
        threadId: "thread-1",
        status: "running",
        providerName: "codex",
        providerInstanceId: null,
        runtimeMode: "full-access",
        activeTurnId: "turn-1",
        lastError: null,
        lastActivityAt: null,
        lastProgressAt: null,
        updatedAt: "2026-10-15T12:00:00.000Z",
      }) as Record<string, unknown>;
      expect(session).not.toBe(FAST_DECODE_FALLBACK);
      expect("supportsNativeTurnSteering" in session).toBe(false);

      const latestTurn = tryDecodeProjectionLatestTurnRowFast({
        threadId: "thread-1",
        turnId: "turn-1",
        state: "running",
        requestedAt: "2026-10-15T12:00:00.000Z",
        startedAt: null,
        completedAt: null,
        assistantMessageId: null,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
      }) as Record<string, unknown>;
      expect(latestTurn).not.toBe(FAST_DECODE_FALLBACK);
      expect("pendingMessageId" in latestTurn).toBe(false);
      expect("historyUpdatedAt" in latestTurn).toBe(false);

      const checkpoint = tryDecodeProjectionCheckpointRowFast({
        threadId: "thread-1",
        turnId: "turn-1",
        checkpointTurnCount: 1,
        checkpointRef: "refs/qooqi/cp-1",
        status: "ready",
        files: "[]",
        assistantMessageId: null,
        completedAt: "2026-10-15T12:00:00.000Z",
      }) as Record<string, unknown>;
      expect(checkpoint).not.toBe(FAST_DECODE_FALLBACK);
      expect("startedAt" in checkpoint).toBe(false);

      // Option helper handles empty rows
      const noneOpt = Effect.runSync(
        decodeOptionRowWithSchemaFallback(
          [],
          tryDecodeProjectionThreadMessageRowFast,
          ProjectionThreadMessageDbRowSchema,
        ),
      );
      expect(noneOpt._tag).toBe("None");
    });
  });

  describe("ProviderRuntimeIngestion delta buffering", () => {
    it("matches reference appendCappedBufferedText across streaming, overflow, and edge limits", () => {
      const limits = [-5, 0, 1, 5, 15, 16, 20, 32, 100, Number.NaN, Number.POSITIVE_INFINITY];
      const pairs: ReadonlyArray<readonly [string, string]> = [
        ["", ""],
        ["", "hello world"],
        ["hello", ""],
        ["short", " delta"],
        ["0123456789abcdef", "more text pushing over"],
        ["01234... [truncated]", "extra delta after cap"],
        ["exactly20chars......", "overflow"],
        ["a".repeat(50), "b".repeat(50)],
      ];

      for (const limit of limits) {
        for (const [existing, delta] of pairs) {
          expect(
            appendCappedBufferedText(existing, delta, limit),
            `limit=${limit} existing=${existing.length} delta=${delta.length}`,
          ).toBe(referenceAppendCappedBufferedText(existing, delta, limit));
        }
      }

      // Multi-delta streaming accumulation parity
      let actual = "";
      let expected = "";
      const chunk = "token chunk 0123456789\n";
      for (let i = 0; i < 100; i += 1) {
        actual = appendCappedBufferedText(actual, chunk, 128);
        expected = referenceAppendCappedBufferedText(expected, chunk, 128);
        expect(actual).toBe(expected);
      }
    });

    it("matches reference joinedBufferedReasoningSummaryParts for empty, single, and multi-part maps", () => {
      const maps: ReadonlyArray<ReadonlyMap<number, string> | undefined> = [
        undefined,
        new Map(),
        new Map([[0, "   "]]),
        new Map([[0, "  Thinking about step 1  "]]),
        new Map([
          [2, " Third part "],
          [0, " First part "],
          [1, "   "],
          [3, "Fourth part"],
        ]),
      ];

      for (const map of maps) {
        expect(joinedBufferedReasoningSummaryParts(map)).toBe(
          referenceJoinedBufferedReasoningSummaryParts(map),
        );
      }
    });
  });
});
