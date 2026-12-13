import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { ProjectId, ThreadId } from "./baseSchemas";
import {
  ChannelTrustTier,
  ExternalChannelId,
  ExternalChannelKind,
  ExternalChannelRoutedContext,
  ExternalChannelRouteTarget,
  ExternalChannelStatusSnapshot,
  ExternalChannelsOverviewSnapshot,
  ExternalInboundMessage,
  ExternalOutboundMessage,
  OwnerPairingChallenge,
  OwnerPairingCode,
  OwnerPairingIssuedChallenge,
  WHATSAPP_AGENT_MAX_API_KEYS,
} from "./externalChannels";

function makeRedactedCred(index: number) {
  return {
    keyId: `key-${index}`,
    label: `Primary ${index}`,
    fingerprint: `0123456789abcd0${index}`,
    createdAt: "2026-12-13T23:00:00.000Z",
    enabled: true,
  };
}

describe("externalChannels contracts", () => {
  it("validates channel kinds and trust tiers strictly", () => {
    const isKind = Schema.is(ExternalChannelKind);
    expect(isKind("telegram")).toBe(true);
    expect(isKind("whatsapp-agent")).toBe(true);
    expect(isKind("whatsapp-unofficial")).toBe(false);
    expect(isKind("discord")).toBe(false);

    const isTier = Schema.is(ChannelTrustTier);
    expect(isTier("owner_verified")).toBe(true);
    expect(isTier("external_untrusted")).toBe(true);
    expect(isTier("admin")).toBe(false);
  });

  it("rejects path traversal and unsafe characters in ExternalChannelId", () => {
    const isId = Schema.is(ExternalChannelId);
    expect(isId("tg_main-1")).toBe(true);
    expect(isId("wa-owner")).toBe(true);
    expect(isId("../escape")).toBe(false);
    expect(isId("a/b")).toBe(false);
    expect(isId("-leading-dash")).toBe(false);
    expect(isId("")).toBe(false);
  });

  it("decodes qoomate, mate, and hub route targets", () => {
    const decode = Schema.decodeUnknownSync(ExternalChannelRouteTarget);
    const projectId = ProjectId.makeUnsafe("proj-1");
    const threadId = ThreadId.makeUnsafe("thread-1");

    expect(decode({ kind: "qoomate" })).toEqual({ kind: "qoomate" });
    expect(decode({ kind: "qoomate", threadId })).toEqual({ kind: "qoomate", threadId });
    expect(decode({ kind: "mate", mateId: projectId, topicId: 42 })).toEqual({
      kind: "mate",
      mateId: projectId,
      topicId: 42,
    });
    expect(decode({ kind: "hub", hubId: projectId, threadId, topicId: 7 })).toEqual({
      kind: "hub",
      hubId: projectId,
      threadId,
      topicId: 7,
    });

    expect(() => decode({ kind: "mate" })).toThrow();
    expect(() => decode({ kind: "hub", hubId: projectId, topicId: 0 })).toThrow();
  });

  it("enforces hostApprovalsAllowed === false on routed context metadata", () => {
    const decode = Schema.decodeUnknownSync(ExternalChannelRoutedContext);
    const valid = decode({
      channelId: "tg-main",
      channelKind: "telegram",
      trustTier: "owner_verified",
      senderId: "12345",
      conversationId: "12345",
      hostApprovalsAllowed: false,
      untrustedWrapped: false,
      sourceMessageIds: ["msg-1"],
    });
    expect(valid.hostApprovalsAllowed).toBe(false);

    expect(() =>
      decode({
        channelId: "tg-main",
        channelKind: "telegram",
        trustTier: "owner_verified",
        senderId: "12345",
        conversationId: "12345",
        hostApprovalsAllowed: true,
        untrustedWrapped: false,
        sourceMessageIds: ["msg-1"],
      }),
    ).toThrow();
  });

  it("decodes inbound and outbound channel messages", () => {
    const decodeInbound = Schema.decodeUnknownSync(ExternalInboundMessage);
    const decodeOutbound = Schema.decodeUnknownSync(ExternalOutboundMessage);

    const inbound = decodeInbound({
      channelId: "tg-owner",
      channelKind: "telegram",
      externalMessageId: "upd-101",
      conversationId: "chat-999",
      senderId: "user-999",
      topicId: 12,
      text: "Check CI status",
      receivedAt: "2026-12-13T23:00:00.000Z",
      trustTier: "owner_verified",
      routeTarget: { kind: "mate", mateId: "mate-ci", topicId: 12 },
      coalescedMessageIds: ["upd-101", "upd-102"],
    });
    expect(inbound.coalescedMessageIds).toEqual(["upd-101", "upd-102"]);

    const outbound = decodeOutbound({
      outboundId: "out-1",
      channelId: "tg-owner",
      channelKind: "telegram",
      conversationId: "chat-999",
      topicId: 12,
      replyToExternalMessageId: "upd-101",
      text: "CI passed.",
      createdAt: "2026-12-13T23:00:05.000Z",
      redacted: true,
    });
    expect(outbound.redacted).toBe(true);
  });

  it("enforces unambiguous 6-char pairing codes and separates issued code from challenge snapshots", () => {
    const isCode = Schema.is(OwnerPairingCode);
    expect(isCode("A2B3C4")).toBe(true);
    expect(isCode("K7M9NP")).toBe(true);
    expect(isCode("0AB3C4")).toBe(false);
    expect(isCode("OAB3C4")).toBe(false);
    expect(isCode("1AB3C4")).toBe(false);
    expect(isCode("IAB3C4")).toBe(false);
    expect(isCode("a2b3c4")).toBe(false);
    expect(isCode("A2B3C")).toBe(false);

    const base = {
      challengeId: "pair-1",
      channelId: "tg-main",
      channelKind: "telegram",
      status: "pending",
      createdAt: "2026-12-13T23:00:00.000Z",
      expiresAt: "2026-12-13T23:10:00.000Z",
      redeemedAt: null,
      redeemedBySenderId: null,
      redeemedConversationId: null,
    } as const;

    const challenge = Schema.decodeUnknownSync(OwnerPairingChallenge)({
      ...base,
      code: "K7M9NP",
    });
    expect("code" in challenge).toBe(false);

    const issued = Schema.decodeUnknownSync(OwnerPairingIssuedChallenge)({
      ...base,
      code: "K7M9NP",
    });
    expect(issued.code).toBe("K7M9NP");
  });

  it("caps credentials at 5 and never carries raw tokens/API keys in status snapshots", () => {
    const decodeStatus = Schema.decodeUnknownSync(ExternalChannelStatusSnapshot);
    const decodeOverview = Schema.decodeUnknownSync(ExternalChannelsOverviewSnapshot);

    const snapshot = decodeStatus({
      channelId: "wa-main",
      channelKind: "whatsapp-agent",
      enabled: true,
      state: "polling",
      configured: true,
      pairedOwnerCount: 1,
      credentials: [1, 2, 3, 4, 5].map(makeRedactedCred),
      lastPollAt: "2026-12-13T23:00:01.000Z",
      lastMessageAt: null,
      nextRetryAt: null,
      consecutiveFailures: 0,
      lastError: null,
      activePairingChallenges: 0,
      pendingDeliveries: 0,
      botToken: "123456789:SUPER_SECRET_BOT_TOKEN_SHOULD_BE_STRIPPED",
      apiKey: "wa_agent_secret_should_be_stripped",
    });

    expect(snapshot.credentials).toHaveLength(WHATSAPP_AGENT_MAX_API_KEYS);
    expect("botToken" in snapshot).toBe(false);
    expect("apiKey" in snapshot).toBe(false);

    expect(() =>
      decodeStatus({
        channelId: "wa-main",
        channelKind: "whatsapp-agent",
        enabled: true,
        state: "polling",
        configured: true,
        pairedOwnerCount: 1,
        credentials: [1, 2, 3, 4, 5, 6].map(makeRedactedCred),
        lastPollAt: null,
        lastMessageAt: null,
        nextRetryAt: null,
        consecutiveFailures: 0,
        lastError: null,
        activePairingChallenges: 0,
        pendingDeliveries: 0,
      }),
    ).toThrow();

    const overview = decodeOverview({
      featureEnabled: true,
      channels: [snapshot],
      capturedAt: "2026-12-13T23:00:02.000Z",
    });
    expect(overview.channels).toHaveLength(1);
  });
});
