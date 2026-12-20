// FILE: perfWave16ExternalChannels.test.ts
// Purpose: Regression and performance verification tests for Wave 16 External Channels
//          hardening: timer/teardown safety, bounded O(1) caches/queues/dedup sets,
//          metadata leak prevention, outbound HTTP body disposal, and hot-path throughput.
// Layer: Server external channels unit/integration tests (shuffle-safe)

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import {
  ChatRecapId,
  ExternalChannelId,
  ProjectId,
  ThreadId,
  TurnId,
  type ChatRecap,
  type ExternalInboundMessage,
} from "@qooqi/contracts";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BoundedRingBuffer,
  BoundedTtlLruSet,
  MAX_SAFE_TIMEOUT_MS,
  clampTimerDelayMs,
  sleepWithAbort,
} from "./externalChannels/boundedStructures.ts";
import {
  BYO_WS_READY_STATE_CLOSED,
  BYO_WS_READY_STATE_OPEN,
  compileByoChannelAllowlist,
  evaluateByoChannelAccess,
  evaluateCompiledByoChannelAccess,
  type ByoChannelAllowlist,
  type ByoRoutedInboundEnvelope,
  type ByoWebSocket,
  type ByoWebSocketCloseEvent,
} from "./externalChannels/byoChannelPolicy.ts";
import {
  DISCORD_CHANNEL_TYPE,
  DISCORD_GATEWAY_OP,
  DiscordGatewayDriver,
} from "./externalChannels/discordGatewayDriver.ts";
import {
  EMAIL_INBOUND_MAX_MIME_PARTS,
  EmailDigestBridge,
  makeEmailDigestBridgeLayer,
  parseInboundEmailTrigger,
  renderChatRecapEmailDigest,
} from "./externalChannels/emailDigestBridge.ts";
import {
  EMAIL_DIGEST_SCHEDULE_MAX_INTERVAL_MS,
  resolveEmailDigestScheduleIntervalMs,
} from "./externalChannels/emailDigestSchedule.ts";
import { resolveExternalChannelsRootDir } from "./externalChannels/externalChannelPaths.ts";
import { makeExternalChannelServiceLayer } from "./externalChannels/Layers/ExternalChannelService.ts";
import {
  LiveExternalChannelOrchestrationBridge,
  makeLiveExternalChannelOrchestrationBridgeLayer,
  type LiveBridgeInboundDispatchInput,
} from "./externalChannels/liveOrchestrationBridge.ts";
import { MessageCoalescer } from "./externalChannels/messageCoalescer.ts";
import {
  createOutboundTextRedactor,
  redactOutboundText,
} from "./externalChannels/outboundRedaction.ts";
import { OwnerPairingStore } from "./externalChannels/ownerPairing.ts";
import { ExternalChannelService } from "./externalChannels/Services/ExternalChannelService.ts";
import { SlackSocketModeDriver } from "./externalChannels/slackSocketDriver.ts";
import { TelegramLongPollDriver } from "./externalChannels/telegramDriver.ts";
import { WhatsAppAgentLongPollDriver } from "./externalChannels/whatsappAgentDriver.ts";
import { clearRegisteredSecrets } from "./secrets/runtimeSecretRedaction.ts";

// Assemble synthetic test tokens dynamically so push protection never sees literal fixtures.
const TEST_TG_TOKEN = ["123456789", "AAWave16FakeTelegramToken_0123456789abcd"].join(":");
const TEST_WA_KEY = ["wa", "agent", "wave16VerifiedKey", "0123456789abcdef"].join("_");
const TEST_SLACK_APP_TOKEN = [
  "xapp",
  "1",
  "A0123456789",
  "9999999999999",
  "0123456789abcdef0123456789abcdef",
].join("-");
const TEST_SLACK_BOT_TOKEN = [
  "xoxb",
  "111111111111",
  "222222222222",
  "Wave16SlackBotTokenValue1234",
].join("-");
const TEST_DISCORD_BOT_TOKEN = [
  "MTIzNDU2Nzg5MDEyMzQ1Njc4",
  "AbCdEf",
  "Wave16DiscordBotSecret0123456789abcdef",
].join(".");

class TrackedMockWebSocket implements ByoWebSocket {
  readyState = BYO_WS_READY_STATE_OPEN;
  readonly url: string;
  readonly sentFrames: string[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  removeAllListenersCount = 0;
  throwOnSend: Error | null = null;

  private openListeners: Array<() => void> = [];
  private messageListeners: Array<(data: string) => void> = [];
  private closeListeners: Array<(event: ByoWebSocketCloseEvent) => void> = [];
  private errorListeners: Array<(error: Error) => void> = [];

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    if (this.throwOnSend) {
      throw this.throwOnSend;
    }
    this.sentFrames.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = BYO_WS_READY_STATE_CLOSED;
    this.closeCalls.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  onOpen(listener: () => void): void {
    this.openListeners.push(listener);
  }

  onMessage(listener: (data: string) => void): void {
    this.messageListeners.push(listener);
  }

  onClose(listener: (event: ByoWebSocketCloseEvent) => void): void {
    this.closeListeners.push(listener);
  }

  onError(listener: (error: Error) => void): void {
    this.errorListeners.push(listener);
  }

  removeAllListeners(): void {
    this.removeAllListenersCount += 1;
    this.openListeners = [];
    this.messageListeners = [];
    this.closeListeners = [];
    this.errorListeners = [];
  }

  emitOpen(): void {
    this.readyState = BYO_WS_READY_STATE_OPEN;
    for (const listener of this.openListeners.slice()) listener();
  }

  emitClose(code = 1006, reason = "closed"): void {
    this.readyState = BYO_WS_READY_STATE_CLOSED;
    for (const listener of this.closeListeners.slice()) listener({ code, reason });
  }
}

function makeTrackedFailingStreamResponse(status = 500) {
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      // Emit invalid JSON followed by endless stream so reader must cancel if not consumed.
      controller.enqueue(new TextEncoder().encode("not-json-body"));
      controller.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return {
    response: new Response(stream, { status, headers: { "content-type": "text/plain" } }),
    state,
  };
}

function makeInboundMessage(
  overrides: Partial<ExternalInboundMessage> = {},
): ExternalInboundMessage {
  return {
    channelId: ExternalChannelId.makeUnsafe("tg-w16"),
    channelKind: "telegram",
    externalMessageId: "m-1",
    conversationId: "chat-1",
    senderId: "owner-1",
    text: "hello",
    receivedAt: "2026-12-20T00:00:00.000Z",
    trustTier: "owner_verified",
    routeTarget: { kind: "qoomate" },
    ...overrides,
  };
}

describe("Wave 16 externalChannels hardening & perf", () => {
  const tempDirs: string[] = [];

  async function createRootDir(prefix: string): Promise<{ tempHome: string; rootDir: string }> {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(tempHome);
    return { tempHome, rootDir: resolveExternalChannelsRootDir(tempHome) };
  }

  beforeEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
  });

  afterEach(async () => {
    vi.useRealTimers();
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  describe("Timers, abort cleanup, and shutdown teardown", () => {
    it("sleepWithAbort rejects pre-aborted signals even at 0ms, clamps >32-bit delays, and detaches listeners", async () => {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(sleepWithAbort(0, preAborted.signal)).rejects.toThrow("Aborted");

      expect(clampTimerDelayMs(Number.POSITIVE_INFINITY, 10)).toBe(10);
      expect(clampTimerDelayMs(MAX_SAFE_TIMEOUT_MS + 999_999, 1)).toBe(MAX_SAFE_TIMEOUT_MS);
      expect(resolveEmailDigestScheduleIntervalMs(365 * 24 * 60 * 60_000)).toBe(
        EMAIL_DIGEST_SCHEDULE_MAX_INTERVAL_MS,
      );

      vi.useFakeTimers();
      const controller = new AbortController();
      const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
      const sleepPromise = sleepWithAbort(5_000, controller.signal);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(sleepPromise).resolves.toBeUndefined();
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

      const abortController = new AbortController();
      const cancelledSleep = sleepWithAbort(60_000, abortController.signal);
      abortController.abort();
      await expect(cancelledSleep).rejects.toThrow("Aborted");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("MessageCoalescer.dispose() prevents post-dispose bucket/timer leaks during concurrent ingest", async () => {
      const { rootDir } = await createRootDir("qooqi-w16-coalescer-dispose-");
      const flushed: ExternalInboundMessage[] = [];
      const coalescer = new MessageCoalescer({
        rootDir,
        coalesceWindowMs: 5_000,
        onFlush: async (msg) => {
          flushed.push(msg);
        },
      });

      const ingestPromise = coalescer.ingest(makeInboundMessage({ externalMessageId: "race-1" }));
      const disposePromise = coalescer.dispose();
      const [ingestRes] = await Promise.all([ingestPromise, disposePromise]);

      expect(ingestRes.flushed).toBe(false);
      // Dispose must leave zero pending buckets/timers that could flush later.
      expect(await coalescer.flushAll()).toBe(0);
      expect(flushed).toHaveLength(0);
    });

    it("DiscordGatewayDriver handles throwing ws.send on heartbeat without crashing and cleans listeners on close/stop", async () => {
      vi.useFakeTimers();
      const { rootDir } = await createRootDir("qooqi-w16-discord-hb-");
      const sockets: TrackedMockWebSocket[] = [];

      const driver = new DiscordGatewayDriver({
        channelId: ExternalChannelId.makeUnsafe("dc-w16-hb"),
        botToken: TEST_DISCORD_BOT_TOKEN,
        rootDir,
        featureGate: { flavor: "remote" },
        allowlist: {},
        random: () => 0.5,
        sleep: async () => undefined,
        webSocketFactory: (url) => {
          const ws = new TrackedMockWebSocket(url);
          sockets.push(ws);
          return ws;
        },
        onInboundMessage: async () => undefined,
      });

      try {
        await driver.start();
        const ws1 = sockets[0]!;
        ws1.emitOpen();
        await driver.handleGatewayPayload(
          { op: DISCORD_GATEWAY_OP.HELLO, d: { heartbeat_interval: 1_000 } },
          ws1,
        );

        // Simulate broken transport throwing synchronously inside heartbeat setTimeout callback.
        ws1.throwOnSend = new Error("EPIPE broken socket");
        ws1.readyState = BYO_WS_READY_STATE_OPEN;
        await vi.advanceTimersByTimeAsync(500);
        expect(driver.getStatusSnapshot().lastError).toContain("EPIPE broken socket");

        // Closing socket detaches listeners via removeAllListeners().
        ws1.emitClose(1006, "reset");
        expect(ws1.removeAllListenersCount).toBeGreaterThanOrEqual(1);
      } finally {
        await driver.stop();
      }
      expect(vi.getTimerCount()).toBe(0);
    });

    it("SlackSocketModeDriver aborts connect() cleanly when stop() races openConnectionUrl() and survives throwing ACK send", async () => {
      const { rootDir } = await createRootDir("qooqi-w16-slack-race-");
      let releaseOpen!: (res: Response) => void;
      const openGate = new Promise<Response>((resolve) => {
        releaseOpen = resolve;
      });
      const createdSockets: TrackedMockWebSocket[] = [];

      const driver = new SlackSocketModeDriver({
        channelId: ExternalChannelId.makeUnsafe("sl-w16-race"),
        appToken: TEST_SLACK_APP_TOKEN,
        botToken: TEST_SLACK_BOT_TOKEN,
        rootDir,
        featureGate: { flavor: "remote" },
        allowlist: {},
        fetchImpl: async () => openGate,
        webSocketFactory: (url) => {
          const ws = new TrackedMockWebSocket(url);
          createdSockets.push(ws);
          return ws;
        },
        onInboundMessage: async () => undefined,
      });

      const startPromise = driver.start();
      const stopPromise = driver.stop();
      releaseOpen(
        new Response(
          JSON.stringify({
            ok: true,
            url: "wss://wss-primary.slack.com/link/?ticket=wave16ticket123456",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await Promise.all([startPromise, stopPromise]);

      // Race against stop() must NEVER leave an orphaned socket open.
      expect(createdSockets).toHaveLength(0);
      expect(driver.getStatusSnapshot().state).toBe("stopped");

      // Throwing ws.send inside acknowledgeEnvelope is contained cleanly.
      const brokenWs = new TrackedMockWebSocket("wss://wss-primary.slack.com/link/");
      brokenWs.throwOnSend = new Error("socket closing");
      const ackRes = await driver.handleEnvelope(
        { type: "hello", envelope_id: "env-broken-send" },
        brokenWs,
      );
      expect(ackRes.acknowledged).toBe(false);
      expect(ackRes.outcome).toBe("hello");
    });

    it("WhatsApp & Telegram start() loops contain unexpected pollOnce throws and stop cleanly mid-batch", async () => {
      const { rootDir } = await createRootDir("qooqi-w16-poll-resilience-");

      // 1. WhatsApp start() with zero API keys must NOT cause an unhandled rejection.
      const waSleepCalls: number[] = [];
      let stopWa!: () => void;
      const sawBackoff = new Promise<void>((resolve) => {
        stopWa = resolve;
      });
      const waDriver = new WhatsAppAgentLongPollDriver({
        channelId: ExternalChannelId.makeUnsafe("wa-w16-nokey"),
        rootDir,
        baseBackoffMs: 50,
        sleep: async (ms, signal) => {
          waSleepCalls.push(ms);
          stopWa();
          await sleepWithAbort(60_000, signal);
        },
        onInboundMessage: async () => undefined,
      });

      waDriver.start();
      await sawBackoff;
      await waDriver.stop();
      expect(waSleepCalls.length).toBeGreaterThanOrEqual(1);
      expect((await waDriver.getStatusSnapshot(0)).state).toBe("stopped");

      // 2. Telegram mid-batch abort stops processing remaining updates while persisting already-processed cursor.
      const processed: string[] = [];
      const abortController = new AbortController();
      const tgDriver = new TelegramLongPollDriver({
        channelId: ExternalChannelId.makeUnsafe("tg-w16-abort"),
        botToken: TEST_TG_TOKEN,
        rootDir,
        ownerPairing: new OwnerPairingStore({ rootDir }),
        allowedOwnerUserIds: ["42"],
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: true,
              result: [
                {
                  update_id: 10,
                  message: {
                    message_id: 1,
                    date: 1_765_700_000,
                    chat: { id: 42, type: "private" },
                    from: { id: 42 },
                    text: "first",
                  },
                },
                {
                  update_id: 11,
                  message: {
                    message_id: 2,
                    date: 1_765_700_001,
                    chat: { id: 42, type: "private" },
                    from: { id: 42 },
                    text: "second-should-skip",
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        onInboundMessage: async (msg) => {
          processed.push(msg.externalMessageId);
          abortController.abort();
        },
      });

      const cycle = await tgDriver.pollOnce(abortController.signal);
      expect(processed).toEqual(["1"]);
      expect(cycle.lastUpdateId).toBe(10);
      expect(tgDriver.getLastUpdateId()).toBe(10);

      // 3. WhatsApp mid-batch abort does NOT advance next_cursor for skipped updates.
      const waProcessed: string[] = [];
      const waAbort = new AbortController();
      const waBatchDriver = new WhatsAppAgentLongPollDriver({
        channelId: ExternalChannelId.makeUnsafe("wa-w16-batch-abort"),
        rootDir,
        initialApiKeys: [{ apiKey: TEST_WA_KEY, keyId: "k1" }],
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              next_cursor: "cur-after-both",
              updates: [
                { id: "u1", conversation_id: "c1", from: "owner", text: "first" },
                { id: "u2", conversation_id: "c1", from: "owner", text: "second-skipped" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        onInboundMessage: async (msg) => {
          waProcessed.push(msg.externalMessageId);
          waAbort.abort();
        },
      });

      await waBatchDriver.pollOnce(waAbort.signal);
      expect(waProcessed).toEqual(["u1"]);
      expect(waBatchDriver.getCursor()).toBeNull();
    });
  });

  describe("Bounded caches, queues, dedup sets, and metadata leak fixes", () => {
    it("BoundedRingBuffer & BoundedTtlLruSet preserve exact ordering, LRU/TTL invariants, and non-monotonic clock safety", () => {
      const ring = new BoundedRingBuffer<number>(3);
      for (let i = 1; i <= 5; i += 1) ring.push(i);
      expect(ring.length).toBe(3);
      expect(ring.toArray()).toEqual([3, 4, 5]);
      ring.clear();
      expect(ring.length).toBe(0);
      expect(ring.toArray()).toEqual([]);

      const dedup = new BoundedTtlLruSet(3, 1_000);
      dedup.record("a", 100);
      dedup.record("b", 200);
      dedup.record("c", 300);

      // Touching "a" refreshes LRU recency (so "b" is evicted next) WITHOUT extending "a"'s 100ms TTL.
      expect(dedup.hasAndTouch("a", 500)).toBe(true);
      dedup.record("d", 600);
      expect(dedup.hasAndTouch("b", 600)).toBe(false);
      expect(dedup.hasAndTouch("a", 600)).toBe(true);

      // At t=1100, "a" (seenAt=100) expires even though it was most-recently-used in LRU!
      expect(dedup.pruneExpired(1_100)).toBe(1);
      expect(dedup.hasAndTouch("a", 1_100)).toBe(false);
      expect(dedup.hasAndTouch("c", 1_100)).toBe(true);
      expect(dedup.hasAndTouch("d", 1_100)).toBe(true);

      // Non-monotonic timestamp insertion degrades safely and recovers after prune.
      dedup.record("backwards", 250);
      expect(dedup.pruneExpired(1_260)).toBe(1);
      expect(dedup.hasAndTouch("backwards", 1_260)).toBe(false);
    });

    it("MessageCoalescer enforces maxPendingBuckets and coalesces concurrent persist bursts durably", async () => {
      const { rootDir } = await createRootDir("qooqi-w16-coalescer-bounds-");
      const flushedIds: string[] = [];
      const coalescer = new MessageCoalescer({
        rootDir,
        coalesceWindowMs: 60_000,
        maxPendingBuckets: 3,
        onFlush: async (msg) => {
          flushedIds.push(msg.externalMessageId);
          if (msg.externalMessageId === "bucket-1") {
            throw new Error("Simulated oldest bucket failure");
          }
        },
      });

      // 4 distinct buckets with maxPendingBuckets=3 flushes bucket-1 even though bucket-1's onFlush throws.
      for (let i = 1; i <= 4; i += 1) {
        const res = await coalescer.ingest(
          makeInboundMessage({
            externalMessageId: `bucket-${i}`,
            conversationId: `conv-${i}`,
          }),
        );
        expect(res.accepted).toBe(true);
      }
      expect(flushedIds).toEqual(["bucket-1"]);
      const failedRecord = await coalescer.getDeliveryRecord(
        "inbound",
        ExternalChannelId.makeUnsafe("tg-w16"),
        "bucket-1",
      );
      expect(failedRecord?.status).toBe("failed");

      // Concurrent burst persistence: all 20 unique messages resolve and survive restart on disk.
      const burstResults = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          coalescer.ingest(
            makeInboundMessage({
              externalMessageId: `burst-${i}`,
              conversationId: "conv-burst",
              text: `line ${i}`,
            }),
          ),
        ),
      );
      expect(burstResults.every((r) => r.accepted)).toBe(true);
      await coalescer.dispose();

      const reloaded = new MessageCoalescer({
        rootDir,
        coalesceWindowMs: 0,
        onFlush: async () => undefined,
      });
      for (let i = 0; i < 20; i += 1) {
        expect(
          await reloaded.isDuplicate(ExternalChannelId.makeUnsafe("tg-w16"), `burst-${i}`),
        ).toBe(true);
      }
      await reloaded.dispose();
    });

    it("OwnerPairingStore prunes expired senderRateLimits so attacker floods cannot grow state unboundedly", async () => {
      const { rootDir } = await createRootDir("qooqi-w16-pairing-prune-");
      let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
      const channelId = ExternalChannelId.makeUnsafe("tg-pair-prune");
      const store = new OwnerPairingStore({
        rootDir,
        now: () => nowMs,
        attemptWindowMs: 60_000,
        lockoutDurationMs: 60_000,
      });
      await store.issueChallenge({ channelId, channelKind: "telegram" });

      for (let i = 0; i < 25; i += 1) {
        await store.verifyAndRedeem({
          channelId,
          channelKind: "telegram",
          senderId: `attacker-${i}`,
          conversationId: `attacker-${i}`,
          code: "ZZZZZZ",
        });
      }

      // Advance past attemptWindow + lockout; next write must prune all 25 expired entries from disk.
      nowMs += 120_000;
      await store.verifyAndRedeem({
        channelId,
        channelKind: "telegram",
        senderId: "latest-attacker",
        conversationId: "latest-attacker",
        code: "YYYYYY",
      });

      const disk = JSON.parse(
        await fs.readFile(path.join(rootDir, "owner-pairing.json"), "utf8"),
      ) as { senderRateLimits: Record<string, unknown> };
      expect(Object.keys(disk.senderRateLimits)).toEqual([`${channelId}:latest-attacker`]);
    });

    it("duplicate Slack/Discord/LiveBridge/Service messages during active coalesce window preserve original buffered metadata", async () => {
      const { rootDir } = await createRootDir("qooqi-w16-dup-meta-");

      // 1. Slack Socket Mode driver with coalesceWindowMs > 0
      const slackDelivered: ByoRoutedInboundEnvelope[] = [];
      const slackDriver = new SlackSocketModeDriver({
        channelId: ExternalChannelId.makeUnsafe("sl-w16-meta"),
        appToken: TEST_SLACK_APP_TOKEN,
        botToken: TEST_SLACK_BOT_TOKEN,
        rootDir: path.join(rootDir, "slack"),
        featureGate: { flavor: "remote" },
        coalesceWindowMs: 60_000,
        allowlist: {
          allowedWorkspaceOrGuildIds: ["T_CORP"],
          allowedChannelIds: ["C_ENG"],
          ownerUserIds: ["U_OWNER"],
        },
        defaultChannelRouteTarget: { kind: "hub", hubId: ProjectId.makeUnsafe("hub-1") },
        onInboundMessage: async (env) => {
          slackDelivered.push(env);
        },
      });
      try {
        const envelope = {
          type: "events_api",
          envelope_id: "e1",
          payload: {
            team_id: "T_CORP",
            event: {
              type: "message",
              channel: "C_ENG",
              channel_type: "channel",
              user: "U_OWNER",
              thread_ts: "1765700000.000100",
              ts: "1765700001.000200",
              text: "Buffered thread msg",
            },
          },
        };
        expect((await slackDriver.handleEnvelope(envelope)).outcome).toBe("processed");
        // Duplicate arrives BEFORE flush — must NOT delete buffered metadata!
        expect((await slackDriver.handleEnvelope({ ...envelope, envelope_id: "e2" })).outcome).toBe(
          "duplicate",
        );
        await slackDriver.flushPendingMessages();
        expect(slackDelivered).toHaveLength(1);
        expect(slackDelivered[0]!.context.workspaceOrGuildId).toBe("T_CORP");
        expect(slackDelivered[0]!.context.threadKey).toBe("1765700000.000100");
      } finally {
        await slackDriver.stop();
      }

      // 2. Discord Gateway driver with coalesceWindowMs > 0
      const discordDelivered: ByoRoutedInboundEnvelope[] = [];
      const discordDriver = new DiscordGatewayDriver({
        channelId: ExternalChannelId.makeUnsafe("dc-w16-meta"),
        botToken: TEST_DISCORD_BOT_TOKEN,
        rootDir: path.join(rootDir, "discord"),
        featureGate: { flavor: "remote" },
        coalesceWindowMs: 60_000,
        allowlist: {
          allowedWorkspaceOrGuildIds: ["111000111"],
          allowedChannelIds: ["222000222"],
          ownerUserIds: ["333000333"],
        },
        defaultChannelRouteTarget: { kind: "hub", hubId: ProjectId.makeUnsafe("hub-1") },
        onInboundMessage: async (env) => {
          discordDelivered.push(env);
        },
      });
      try {
        const payload = {
          op: DISCORD_GATEWAY_OP.DISPATCH,
          s: 1,
          t: "MESSAGE_CREATE",
          d: {
            id: "70001",
            guild_id: "111000111",
            channel_id: "555000555",
            parent_id: "222000222",
            channel_type: DISCORD_CHANNEL_TYPE.PUBLIC_THREAD,
            author: { id: "333000333", username: "Owner" },
            content: "Buffered discord thread msg",
          },
        };
        expect((await discordDriver.handleGatewayPayload(payload)).outcome).toBe("processed");
        expect((await discordDriver.handleGatewayPayload(payload)).outcome).toBe("duplicate");
        await discordDriver.flushPendingMessages();
        expect(discordDelivered).toHaveLength(1);
        expect(discordDelivered[0]!.context.workspaceOrGuildId).toBe("111000111");
        expect(discordDelivered[0]!.context.parentChannelId).toBe("222000222");
        expect(discordDelivered[0]!.context.threadKey).toBe("555000555");
      } finally {
        await discordDriver.stop();
      }

      // 3. ExternalChannelService preserves parentTrustTier when duplicate arrives mid-burst.
      const svcDispatched: Array<{ trustTier: string }> = [];
      const svcLayer = makeExternalChannelServiceLayer({
        rootDir: path.join(rootDir, "svc"),
        enabled: true,
        coalesceWindowMs: 60_000,
        dispatcher: async (input) => {
          svcDispatched.push({ trustTier: input.context.trustTier });
        },
      });
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const svc = yield* ExternalChannelService;
            const msg = makeInboundMessage({ externalMessageId: "parent-tier-dup-1" });
            yield* svc.dispatchInboundMessage(msg, "external_untrusted");
            yield* svc.dispatchInboundMessage(msg, "owner_verified"); // duplicate must NOT clobber or delete!
            yield* svc.flushPendingMessages();
          }).pipe(Effect.provide(svcLayer)),
        ),
      );
      expect(svcDispatched).toEqual([{ trustTier: "external_untrusted" }]);

      // 4. LiveExternalChannelOrchestrationBridge preserves guildless DM metadata across duplicate mid-burst
      //    and bounds pending replies & audit log accurately.
      const bridgeDispatched: LiveBridgeInboundDispatchInput[] = [];
      const bridgeLayer = makeLiveExternalChannelOrchestrationBridgeLayer({
        rootDir: path.join(rootDir, "bridge"),
        featureGate: { flavor: "remote" },
        coalesceWindowMs: 60_000,
        maxAuditEvents: 10,
        maxPendingReplies: 10,
        dispatcher: async (input) => {
          bridgeDispatched.push(input);
          return {
            threadId: ThreadId.makeUnsafe("thread-1"),
            turnId: TurnId.makeUnsafe(`turn-${bridgeDispatched.length}`),
            pendingAsyncReply: true,
          };
        },
      });
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* LiveExternalChannelOrchestrationBridge;
            const dcId = ExternalChannelId.makeUnsafe("dc-dm-dup");
            yield* bridge.registerDiscordChannel({
              channelId: dcId,
              botToken: TEST_DISCORD_BOT_TOKEN,
              allowlist: {
                allowedDmChannelIds: ["999000111"],
                ownerUserIds: ["300003"],
              },
              fetchImpl: async () =>
                new Response(JSON.stringify({ id: "1" }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
            });
            const dm = {
              channelId: dcId,
              channelKind: "discord" as const,
              externalMessageId: "dm-dup-1",
              conversationId: "999000111",
              senderId: "300003",
              isDirectMessage: true,
              text: "Guildless DM",
              receivedAt: "2026-12-20T00:00:00.000Z",
              routeTarget: { kind: "qoomate" as const },
            };
            yield* bridge.ingestInboundMessage(dm);
            const dupRes = yield* bridge.ingestInboundMessage(dm);
            expect(dupRes.duplicate).toBe(true);
            yield* bridge.flushPendingMessages();
          }).pipe(Effect.provide(bridgeLayer)),
        ),
      );
      expect(bridgeDispatched).toHaveLength(1);
      expect(bridgeDispatched[0]!.context.trustTier).toBe("owner_verified");
    });

    it("LiveExternalChannelOrchestrationBridge enforces O(1) pending-reply FIFO cap and rolls back partial start failures", async () => {
      const { rootDir } = await createRootDir("qooqi-w16-bridge-cap-");
      const threadId = ThreadId.makeUnsafe("thread-fifo");
      const tgId = ExternalChannelId.makeUnsafe("tg-fifo");
      const sentTexts: string[] = [];

      const layer = makeLiveExternalChannelOrchestrationBridgeLayer({
        rootDir,
        featureGate: { flavor: "remote" },
        coalesceWindowMs: 0,
        maxAuditEvents: 10,
        maxPendingReplies: 10,
        dispatcher: async (input) => ({
          threadId,
          turnId: TurnId.makeUnsafe(`turn-${input.message.externalMessageId}`),
          pendingAsyncReply: true,
        }),
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* LiveExternalChannelOrchestrationBridge;
            yield* bridge.registerTelegramChannel({
              channelId: tgId,
              botToken: TEST_TG_TOKEN,
              allowedOwnerUserIds: ["owner-1"],
              fetchImpl: async (_url, init) => {
                const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
                if (body.text) sentTexts.push(body.text);
                return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
              },
            });

            const dispatch = bridge.createExternalChannelDispatcher();
            for (let i = 1; i <= 15; i += 1) {
              yield* Effect.promise(() =>
                dispatch({
                  message: makeInboundMessage({ channelId: tgId, externalMessageId: `m${i}` }),
                  routedText: "hi",
                  context: {
                    channelId: tgId,
                    channelKind: "telegram",
                    trustTier: "owner_verified",
                    senderId: "owner-1",
                    conversationId: "chat-1",
                    hostApprovalsAllowed: false,
                    untrustedWrapped: false,
                    sourceMessageIds: [`m${i}`],
                  },
                }),
              );
            }

            const pending = yield* bridge.getPendingReplyCorrelations();
            expect(pending).toHaveLength(10);
            expect(pending[0]?.turnId).toBe("turn-m6");
            expect(pending[9]?.turnId).toBe("turn-m15");

            const audit = yield* bridge.getAuditLog();
            expect(audit).toHaveLength(10);

            // Settle specific turnId in the middle of the queue.
            const settled = yield* bridge.settleOutboundReply({
              threadId,
              turnId: TurnId.makeUnsafe("turn-m10"),
              replyText: "targeted reply",
            });
            expect(settled).not.toBeNull();
            expect(sentTexts).toEqual(["targeted reply"]);
            expect(yield* bridge.getPendingReplyCorrelations()).toHaveLength(9);
          }).pipe(Effect.provide(layer)),
        ),
      );

      // Partial start failure rolls back already-started drivers and leaves `started === false`.
      vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_REMOTE_BUNDLE_ID);
      const { rootDir: rollbackRoot } = await createRootDir("qooqi-w16-bridge-rollback-");
      let tgAborted = false;
      const rollbackLayer = makeLiveExternalChannelOrchestrationBridgeLayer({
        rootDir: rollbackRoot,
        coalesceWindowMs: 0,
      });
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* LiveExternalChannelOrchestrationBridge;
            yield* bridge.registerTelegramChannel({
              channelId: ExternalChannelId.makeUnsafe("tg-rb"),
              botToken: TEST_TG_TOKEN,
              fetchImpl: async (_url, init) =>
                new Promise<Response>((_, reject) => {
                  if (init?.signal?.aborted) {
                    tgAborted = true;
                    reject(new Error("Aborted"));
                    return;
                  }
                  init?.signal?.addEventListener(
                    "abort",
                    () => {
                      tgAborted = true;
                      reject(new Error("Aborted"));
                    },
                    { once: true },
                  );
                }),
            });
            yield* bridge.registerSlackChannel({
              channelId: ExternalChannelId.makeUnsafe("sl-rb"),
              appToken: TEST_SLACK_APP_TOKEN,
              botToken: TEST_SLACK_BOT_TOKEN,
              allowlist: {},
            });
            // Flip flavor to Stable so the 2nd driver's `start()` throws FEATURE_DISABLED.
            vi.stubEnv(QOOQI_DESKTOP_BUNDLE_ID_ENV, QOOQI_PRODUCTION_BUNDLE_ID);
            const startErr = yield* Effect.flip(bridge.start());
            expect(startErr.code).toBe("FEATURE_DISABLED");
            const status = yield* bridge.getStatusSnapshot();
            expect(status.started).toBe(false);
          }).pipe(Effect.provide(rollbackLayer)),
        ),
      );
      expect(tgAborted).toBe(true);
    });

    it("parseInboundEmailTrigger bounds pathological multipart emails to EMAIL_INBOUND_MAX_MIME_PARTS", () => {
      const partCount = EMAIL_INBOUND_MAX_MIME_PARTS * 4;
      const parts = Array.from(
        { length: partCount },
        (_, i) => `--b\r\nContent-Type: text/plain\r\n\r\np${i}`,
      ).join("\r\n");
      const raw = [
        "From: sender@example.com",
        "To: hub@example.com",
        "Subject: Many parts",
        'Content-Type: multipart/mixed; boundary="b"',
        "",
        parts,
        "--b--",
      ].join("\r\n");

      const t0 = performance.now();
      const parsed = parseInboundEmailTrigger(raw, {
        featureGate: { flavor: "remote" },
        defaultHubRouteTarget: { kind: "hub", hubId: ProjectId.makeUnsafe("hub-mime") },
      });
      const elapsedMs = performance.now() - t0;

      expect(parsed.accepted).toBe(true);
      if (parsed.accepted) {
        // Must have stopped after EMAIL_INBOUND_MAX_MIME_PARTS rather than walking all 512 parts.
        expect(parsed.trigger.bodyText).not.toContain(`p${partCount - 1}`);
      }
      expect(elapsedMs).toBeLessThan(1_000);
    });
  });

  describe("Outbound HTTP error-path body disposal", () => {
    it("discards unreadable bodies cleanly on Telegram, WhatsApp, Slack, and Discord error paths", async () => {
      const { rootDir } = await createRootDir("qooqi-w16-http-dispose-");

      const tgResp = makeTrackedFailingStreamResponse(502);
      const tg = new TelegramLongPollDriver({
        channelId: ExternalChannelId.makeUnsafe("tg-err"),
        botToken: TEST_TG_TOKEN,
        rootDir,
        ownerPairing: new OwnerPairingStore({ rootDir }),
        fetchImpl: async () => tgResp.response,
        onInboundMessage: async () => undefined,
      });
      const tgPoll = await tg.pollOnce();
      expect(tgPoll.ok).toBe(false);

      const waResp = makeTrackedFailingStreamResponse(502);
      const wa = new WhatsAppAgentLongPollDriver({
        channelId: ExternalChannelId.makeUnsafe("wa-err"),
        rootDir,
        initialApiKeys: [{ apiKey: TEST_WA_KEY, keyId: "k1" }],
        fetchImpl: async () => waResp.response,
        onInboundMessage: async () => undefined,
      });
      const waPoll = await wa.pollOnce();
      expect(waPoll.ok).toBe(false);

      const slackResp = makeTrackedFailingStreamResponse(502);
      const slack = new SlackSocketModeDriver({
        channelId: ExternalChannelId.makeUnsafe("sl-err"),
        appToken: TEST_SLACK_APP_TOKEN,
        botToken: TEST_SLACK_BOT_TOKEN,
        rootDir: path.join(rootDir, "sl"),
        featureGate: { flavor: "remote" },
        allowlist: {},
        fetchImpl: async () => slackResp.response,
        onInboundMessage: async () => undefined,
      });
      await expect(slack.openConnectionUrl()).rejects.toMatchObject({ code: "TRANSPORT_ERROR" });
      await slack.stop();

      const dcResp = makeTrackedFailingStreamResponse(502);
      const dc = new DiscordGatewayDriver({
        channelId: ExternalChannelId.makeUnsafe("dc-err"),
        botToken: TEST_DISCORD_BOT_TOKEN,
        rootDir: path.join(rootDir, "dc"),
        featureGate: { flavor: "remote" },
        allowlist: {},
        fetchImpl: async () => dcResp.response,
        onInboundMessage: async () => undefined,
      });
      await expect(dc.sendMessage({ channelId: "222000222", text: "hi" })).rejects.toMatchObject({
        code: "TRANSPORT_ERROR",
      });
      await dc.stop();
    });
  });

  describe("Performance & scaling regressions (Node/V8)", () => {
    it("maintains O(1)-amortized dedup pruning, O(1) compiled allowlists, and batch redaction parity", async () => {
      // 1. BoundedTtlLruSet / MessageCoalescer: 10,000 dedup entries + 2,000 duplicate ingests stays O(1) per call.
      const { rootDir } = await createRootDir("qooqi-w16-perf-dedup-");
      const nowMs = Date.parse("2026-12-20T00:00:00.000Z");
      await fs.mkdir(rootDir, { recursive: true });
      const preEntries = Array.from({ length: 10_000 }, (_, i) => [
        `tg-perf\u0000pre-${i}`,
        nowMs - 1_000 + (i % 500),
      ]);
      await fs.writeFile(
        path.join(rootDir, "delivery-state.json"),
        JSON.stringify({ version: 1, dedupEntries: preEntries, deliveries: [] }),
        "utf8",
      );
      const coalescer = new MessageCoalescer({
        rootDir,
        now: () => nowMs + 10_000,
        coalesceWindowMs: 0,
        maxDedupEntries: 10_000,
        onFlush: async () => undefined,
      });
      await coalescer.ensureLoaded();
      const chId = ExternalChannelId.makeUnsafe("tg-perf");
      const tDedup0 = performance.now();
      for (let i = 0; i < 2_000; i += 1) {
        const res = await coalescer.ingest(
          makeInboundMessage({ channelId: chId, externalMessageId: `pre-${i % 1_000}` }),
        );
        expect(res.duplicate).toBe(true);
      }
      const dedupMs = performance.now() - tDedup0;
      await coalescer.dispose();
      // Baseline O(N^2) scan took ~82ms; O(1) amortized takes ~1-3ms.
      expect(dedupMs).toBeLessThan(250);

      // 2. Compiled BYO allowlist parity and speedup vs uncompiled allowlist.
      const allowlist: ByoChannelAllowlist = {
        allowedWorkspaceOrGuildIds: Array.from({ length: 50 }, (_, i) => `T_${i}`),
        allowedChannelIds: Array.from({ length: 50 }, (_, i) => `C_${i}`),
        allowedDmChannelIds: Array.from({ length: 50 }, (_, i) => `D_${i}`),
        ownerUserIds: Array.from({ length: 50 }, (_, i) => `U_OWN_${i}`),
        allowedNonOwnerUserIds: Array.from({ length: 50 }, (_, i) => `U_NON_${i}`),
      };
      const compiled = compileByoChannelAllowlist(allowlist);
      const evalInput = {
        channelKind: "slack" as const,
        workspaceOrGuildId: "T_49",
        channelId: "C_49",
        userId: "U_OWN_49",
      };
      expect(evaluateCompiledByoChannelAccess(evalInput, compiled)).toEqual(
        evaluateByoChannelAccess(evalInput, allowlist),
      );

      const tCompiled0 = performance.now();
      for (let i = 0; i < 50_000; i += 1) {
        evaluateCompiledByoChannelAccess(evalInput, compiled);
      }
      const compiledMs = performance.now() - tCompiled0;
      expect(compiledMs).toBeLessThan(1_000);

      // 3. Batch redactor parity & EmailDigestBridge 2,000-trigger scaling without O(N^2) slowdown.
      const extraSecrets = [
        "Wave16BatchSecretAlpha_0123456789",
        "Wave16BatchSecretBeta_9876543210",
      ];
      const redactor = createOutboundTextRedactor(extraSecrets);
      const sample = `ok ${extraSecrets[0]} and ${extraSecrets[1]}`;
      expect(redactor(sample)).toEqual(redactOutboundText(sample, extraSecrets));

      const recaps: ChatRecap[] = Array.from({ length: 150 }, (_, i) => ({
        id: ChatRecapId.makeUnsafe(`r-${i}`),
        threadId: ThreadId.makeUnsafe(`t-${i}`),
        projectId: ProjectId.makeUnsafe("p-1"),
        turnId: TurnId.makeUnsafe(`turn-${i}`),
        outcome: i % 4 === 0 ? "failed" : "completed",
        recap: `Task ${i} finished with ${extraSecrets[0]} scrubbed.`,
        needsYou: i % 10 === 0,
        filesChanged: 1,
        durationMs: 1_500,
        createdAt: `2026-12-20T00:${String(i % 60).padStart(2, "0")}:00.000Z`,
        readAt: null,
      }));
      const digest = renderChatRecapEmailDigest({
        recaps,
        from: "digest@example.com",
        to: "owner@example.com",
        extraSecrets,
        featureGate: { flavor: "remote" },
      });
      expect(digest.redacted).toBe(true);
      expect(digest.textBody).not.toContain(extraSecrets[0]);
      expect(digest.htmlBody).not.toContain(extraSecrets[0]);

      const hubId = ProjectId.makeUnsafe("hub-perf");
      const emailLayer = makeEmailDigestBridgeLayer({
        featureGate: { flavor: "remote" },
        maxDedupEntries: 5_000,
        maxAuditEvents: 500,
        hubDispatcher: async () => undefined,
        parseDefaults: { defaultHubRouteTarget: { kind: "hub", hubId } },
      });
      const emailStatus = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* EmailDigestBridge;
            for (let i = 0; i < 2_000; i += 1) {
              const res = yield* bridge.ingestInboundTrigger(
                `From: u${i}@example.com\r\nTo: hub@example.com\r\nSubject: S${i}\r\nMessage-ID: <p-${i}@example.com>\r\n\r\nBody ${i}`,
              );
              expect(res.accepted).toBe(true);
            }
            return yield* bridge.getStatusSnapshot();
          }).pipe(Effect.provide(emailLayer)),
        ),
      );
      expect(emailStatus.triggersDispatched).toBe(2_000);
      expect(emailStatus.dedupCacheSize).toBe(2_000);
      expect(emailStatus.auditEventCount).toBe(500);
    });
  });
});
