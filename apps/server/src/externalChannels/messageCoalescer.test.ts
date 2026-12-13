import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ExternalChannelId, ProjectId, type ExternalInboundMessage } from "@qooqi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveExternalChannelsRootDir } from "./externalChannelPaths.ts";
import { MessageCoalescer } from "./messageCoalescer.ts";

function makeMessage(overrides: Partial<ExternalInboundMessage> = {}): ExternalInboundMessage {
  return {
    channelId: ExternalChannelId.makeUnsafe("tg-main"),
    channelKind: "telegram",
    externalMessageId: "msg-1",
    conversationId: "chat-1",
    senderId: "owner-1",
    text: "Hello",
    receivedAt: "2026-12-13T23:00:00.000Z",
    trustTier: "owner_verified",
    routeTarget: { kind: "qoomate" },
    ...overrides,
  };
}

describe("MessageCoalescer", () => {
  let tempHome: string;
  let rootDir: string;

  beforeEach(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-coalescer-test-"));
    rootDir = resolveExternalChannelsRootDir(tempHome);
  });

  afterEach(async () => {
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("deduplicates by (channelId, externalMessageId) across restarts and honors LRU + TTL bounds", async () => {
    let nowMs = Date.parse("2026-12-13T23:00:00.000Z");
    const flushed: ExternalInboundMessage[] = [];
    const coalescer = new MessageCoalescer({
      rootDir,
      now: () => nowMs,
      coalesceWindowMs: 0,
      maxDedupEntries: 3,
      dedupTtlMs: 60_000,
      onFlush: async (msg) => {
        flushed.push(msg);
      },
    });

    const first = await coalescer.ingest(makeMessage({ externalMessageId: "m-1", text: "One" }));
    const dup = await coalescer.ingest(makeMessage({ externalMessageId: "m-1", text: "One dup" }));
    // Same message ID on a different channelId must NOT collide.
    const otherChannel = await coalescer.ingest(
      makeMessage({
        channelId: ExternalChannelId.makeUnsafe("wa-main"),
        channelKind: "whatsapp-agent",
        externalMessageId: "m-1",
        text: "Other channel",
      }),
    );

    expect(first).toMatchObject({ accepted: true, duplicate: false, flushed: true });
    expect(dup).toMatchObject({ accepted: false, duplicate: true, flushed: false });
    expect(otherChannel).toMatchObject({ accepted: true, duplicate: false, flushed: true });
    expect(flushed).toHaveLength(2);
    await coalescer.dispose();

    // Restart from disk: m-1 is still deduplicated and delivery settlement survived!
    const restarted = new MessageCoalescer({
      rootDir,
      now: () => nowMs,
      coalesceWindowMs: 0,
      maxDedupEntries: 3,
      dedupTtlMs: 60_000,
      onFlush: async (msg) => {
        flushed.push(msg);
      },
    });

    const afterRestartDup = await restarted.ingest(makeMessage({ externalMessageId: "m-1" }));
    expect(afterRestartDup.duplicate).toBe(true);

    const record = await restarted.getDeliveryRecord(
      "inbound",
      ExternalChannelId.makeUnsafe("tg-main"),
      "m-1",
    );
    expect(record?.status).toBe("delivered");

    // TTL expiry allows re-ingestion after dedupTtlMs.
    nowMs += 60_001;
    const afterTtl = await restarted.ingest(makeMessage({ externalMessageId: "m-1", text: "New" }));
    expect(afterTtl.accepted).toBe(true);
    expect(afterTtl.duplicate).toBe(false);

    // LRU cap of 3 evicts oldest entry when 4 distinct keys arrive.
    await restarted.ingest(makeMessage({ externalMessageId: "lru-2" }));
    await restarted.ingest(makeMessage({ externalMessageId: "lru-3" }));
    await restarted.ingest(makeMessage({ externalMessageId: "lru-4" }));
    expect(await restarted.isDuplicate(ExternalChannelId.makeUnsafe("tg-main"), "m-1")).toBe(false);
    expect(await restarted.isDuplicate(ExternalChannelId.makeUnsafe("tg-main"), "lru-4")).toBe(
      true,
    );

    await restarted.dispose();
  });

  it("coalesces rapid bursts per thread without mixing senders/topics and downgrades trustTier conservatively", async () => {
    const flushed: ExternalInboundMessage[] = [];
    const coalescer = new MessageCoalescer({
      rootDir,
      coalesceWindowMs: 5_000,
      maxBurstMessages: 3,
      onFlush: async (msg) => {
        flushed.push(msg);
      },
    });

    // Rapid burst of 2 messages on thread A + 1 message on thread B (different topic).
    await coalescer.ingest(makeMessage({ externalMessageId: "b-1", text: "Line 1" }));
    await coalescer.ingest(makeMessage({ externalMessageId: "b-2", text: "Line 2" }));
    // Duplicate inside active burst window is ignored.
    const dupDuringBurst = await coalescer.ingest(
      makeMessage({ externalMessageId: "b-2", text: "Line 2 dup" }),
    );
    expect(dupDuringBurst.duplicate).toBe(true);

    await coalescer.ingest(
      makeMessage({
        externalMessageId: "t-1",
        topicId: 77,
        routeTarget: { kind: "mate", mateId: ProjectId.makeUnsafe("mate-1"), topicId: 77 },
        text: "Topic message",
      }),
    );

    // 3rd message on thread A hits maxBurstMessages=3 and flushes immediately; includes untrusted item.
    const hitCap = await coalescer.ingest(
      makeMessage({
        externalMessageId: "b-3",
        text: "Line 3",
        trustTier: "external_untrusted",
      }),
    );
    expect(hitCap.flushed).toBe(true);
    expect(flushed).toHaveLength(1);
    expect(flushed[0]!.text).toBe("Line 1\nLine 2\nLine 3");
    expect(flushed[0]!.coalescedMessageIds).toEqual(["b-1", "b-2", "b-3"]);
    expect(flushed[0]!.trustTier).toBe("external_untrusted");

    // Flush remaining topic bucket.
    const flushedCount = await coalescer.flushAll();
    expect(flushedCount).toBe(1);
    expect(flushed).toHaveLength(2);
    expect(flushed[1]!.text).toBe("Topic message");
    expect(flushed[1]!.topicId).toBe(77);

    // Track outbound delivery settlement durably with redacted failure reason.
    await coalescer.recordOutboundPending({
      outboundId: "out-99",
      channelId: ExternalChannelId.makeUnsafe("tg-main"),
      conversationId: "chat-1",
    });
    expect(await coalescer.countPendingDeliveries()).toBe(1);

    await coalescer.recordOutboundSettled({
      outboundId: "out-99",
      channelId: ExternalChannelId.makeUnsafe("tg-main"),
      conversationId: "chat-1",
      status: "failed",
      error: new Error("Failed with sk-proj-supersecret1234567890"),
    });
    expect(await coalescer.countPendingDeliveries()).toBe(0);
    const outRecord = await coalescer.getDeliveryRecord(
      "outbound",
      ExternalChannelId.makeUnsafe("tg-main"),
      "out-99",
    );
    expect(outRecord?.status).toBe("failed");
    expect(outRecord?.lastError).not.toContain("sk-proj-supersecret1234567890");
    expect(outRecord?.lastError).toContain("[redacted]");

    await coalescer.dispose();
  });
});
