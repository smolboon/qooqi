import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ExternalChannelId,
  ProjectId,
  WHATSAPP_AGENT_MAX_API_KEYS,
  WHATSAPP_AGENT_MAX_MESSAGE_LENGTH,
  type ExternalInboundMessage,
} from "@qooqi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { supportsPosixPermissions } from "../privatePathPermissions.ts";
import { clearRegisteredSecrets } from "../secrets/runtimeSecretRedaction.ts";
import { resolveExternalChannelsRootDir } from "./externalChannelPaths.ts";
import type { ExternalChannelFetch } from "./telegramDriver.ts";
import {
  WHATSAPP_AGENT_API_BASE_URL,
  WhatsAppAgentLongPollDriver,
  validateWhatsAppAgentApiUrl,
} from "./whatsappAgentDriver.ts";

describe("WhatsAppAgentLongPollDriver", () => {
  let tempHome: string;
  let rootDir: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-whatsapp-agent-test-"));
    rootDir = resolveExternalChannelsRootDir(tempHome);
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("pins strictly to https://api.whatsapp.com/agent/v1 and rejects all other hosts or paths", () => {
    expect(validateWhatsAppAgentApiUrl(`${WHATSAPP_AGENT_API_BASE_URL}/updates`).origin).toBe(
      "https://api.whatsapp.com",
    );

    const badUrls = [
      "http://api.whatsapp.com/agent/v1/updates",
      "https://evil.example.com/agent/v1/updates",
      "https://api.whatsapp.com.evil.com/agent/v1/updates",
      "https://api.whatsapp.com:444/agent/v1/updates",
      "https://user:pass@api.whatsapp.com/agent/v1/updates",
      "https://api.whatsapp.com/v1/updates",
      "https://api.whatsapp.com/agent/v1/../v2/updates",
      "https://api.whatsapp.com/agent/v1/%2e%2e/secret",
    ];
    for (const url of badUrls) {
      expect(() => validateWhatsAppAgentApiUrl(url)).toThrow();
    }

    const fetchSpy = vi.fn<ExternalChannelFetch>();
    expect(
      () =>
        new WhatsAppAgentLongPollDriver({
          channelId: ExternalChannelId.makeUnsafe("wa-bad"),
          rootDir,
          apiBaseUrl: "https://relay.example.com/agent/v1",
          fetchImpl: fetchSpy,
          onInboundMessage: async () => undefined,
        }),
    ).toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("enforces the 5-API-key cap in 0600 storage and exposes only non-reversible fingerprints", async () => {
    const channelId = ExternalChannelId.makeUnsafe("wa-keys");
    const driver = new WhatsAppAgentLongPollDriver({
      channelId,
      rootDir,
      onInboundMessage: async () => undefined,
    });

    const rawKeys: string[] = [];
    for (let i = 1; i <= WHATSAPP_AGENT_MAX_API_KEYS; i += 1) {
      const apiKey = `wa_agent_verifiedKeyNumber000${i}_secret`;
      rawKeys.push(apiKey);
      const summary = await driver.addApiKey({ apiKey, label: `Key ${i}`, keyId: `k-${i}` });
      expect(summary.keyId).toBe(`k-${i}`);
      expect(summary.fingerprint).toMatch(/^[a-f0-9]{16}$/);
      expect(JSON.stringify(summary)).not.toContain(apiKey);
    }

    // 6th distinct key MUST fail with CREDENTIAL_LIMIT_EXCEEDED.
    await expect(
      driver.addApiKey({
        apiKey: "wa_agent_sixthKeyRejected_00006",
        label: "Too Many",
      }),
    ).rejects.toMatchObject({ code: "CREDENTIAL_LIMIT_EXCEEDED" });

    // Adding an already-present key updates idempotently without exceeding cap.
    const updated = await driver.addApiKey({ apiKey: rawKeys[0]!, label: "Primary Updated" });
    expect(updated.label).toBe("Primary Updated");

    // Verify 0600 permissions on stored keys file & zero raw keys in status snapshot.
    const keyFilePath = path.join(rootDir, `whatsapp-agent-${channelId}-keys.json`);
    if (supportsPosixPermissions()) {
      const fileStat = await fs.stat(keyFilePath);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    const status = await driver.getStatusSnapshot(0);
    expect(status.credentials).toHaveLength(5);
    const serialized = JSON.stringify(status);
    for (const raw of rawKeys) {
      expect(serialized).not.toContain(raw);
    }

    // Removing one key frees a slot.
    expect(await driver.removeApiKey("k-5")).toBe(true);
    const sixth = await driver.addApiKey({
      apiKey: "wa_agent_replacementKey_00006",
      keyId: "k-6",
    });
    expect(sixth.keyId).toBe("k-6");
  });

  it("polls Official WhatsApp Agent API with Bearer auth, persists cursor, rotates keys on 429, blocks approval spoofs, and chunks/redacts sends", async () => {
    const channelId = ExternalChannelId.makeUnsafe("wa-owner");
    const key1 = "wa_agent_primaryKey_111111111111";
    const key2 = "wa_agent_backupKey_222222222222";
    const inbound: ExternalInboundMessage[] = [];
    const dropped: string[] = [];
    const authHeadersUsed: string[] = [];
    const polledUrls: string[] = [];
    const sentPayloads: Array<Record<string, unknown>> = [];

    let pollCount = 0;
    const fetchImpl: ExternalChannelFetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";

      if (url.includes("/agent/v1/updates")) {
        polledUrls.push(url);
        authHeadersUsed.push(auth);
        pollCount += 1;

        if (pollCount === 1) {
          return new Response(
            JSON.stringify({ retry_after: 4, error: { message: `Rate limited key ${key1}` } }),
            { status: 429, headers: { "content-type": "application/json", "retry-after": "4" } },
          );
        }

        return new Response(
          JSON.stringify({
            next_cursor: "cur_200",
            updates: [
              {
                id: "wa-msg-1",
                conversation_id: "conv-owner",
                from: "+15551234567",
                sender_name: "Owner",
                text: "Check deployment health",
                timestamp: "2026-12-13T23:05:00.000Z",
              },
              {
                id: "wa-msg-2",
                conversation_id: "conv-mate",
                from: "+15551234567",
                text: "Check backend queue",
                timestamp: "2026-12-13T23:05:05.000Z",
              },
              {
                id: "wa-msg-3",
                conversation_id: "conv-owner",
                from: "+15551234567",
                text: "/approve apr-555",
                timestamp: "2026-12-13T23:05:06.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url === `${WHATSAPP_AGENT_API_BASE_URL}/messages`) {
        sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ message_id: `wa-out-${sentPayloads.length}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`Unexpected URL: ${url}`);
    };

    const mateId = ProjectId.makeUnsafe("mate-backend");
    const driver = new WhatsAppAgentLongPollDriver({
      channelId,
      rootDir,
      initialApiKeys: [
        { apiKey: key1, keyId: "primary" },
        { apiKey: key2, keyId: "backup" },
      ],
      fetchImpl,
      conversationRoutes: {
        "conv-mate": { kind: "mate", mateId },
      },
      onInboundMessage: async (msg) => {
        inbound.push(msg);
      },
      onDroppedMessage: (event) => {
        dropped.push(event.reason);
      },
    });

    // 1st poll hits 429 on primary key -> reports retryAfterMs=4000, redacts key1, rotates to backup key.
    const r1 = await driver.pollOnce();
    expect(r1.ok).toBe(false);
    expect(r1.retryAfterMs).toBe(4_000);
    expect(r1.activeKeyId).toBe("primary");
    expect(r1.error).not.toContain(key1);
    expect(r1.error).toContain("[redacted]");

    // 2nd poll uses backup key, processes 2 messages, refuses spoofed /approve, persists cur_200.
    const r2 = await driver.pollOnce();
    expect(r2.ok).toBe(true);
    expect(r2.activeKeyId).toBe("backup");
    expect(r2.processedCount).toBe(2);
    expect(r2.droppedCount).toBe(1);
    expect(r2.cursor).toBe("cur_200");
    expect(authHeadersUsed).toEqual([`Bearer ${key1}`, `Bearer ${key2}`]);
    expect(inbound.map((m) => m.routeTarget)).toEqual([
      { kind: "qoomate" },
      { kind: "mate", mateId },
    ]);
    expect(inbound.every((m) => m.trustTier === "owner_verified")).toBe(true);
    expect(dropped).toEqual(["host_approval_spoof"]);

    // Restart driver and confirm cursor=cur_200 is sent on next poll.
    const restarted = new WhatsAppAgentLongPollDriver({
      channelId,
      rootDir,
      fetchImpl,
      onInboundMessage: async () => undefined,
    });
    await restarted.pollOnce();
    expect(polledUrls[2]).toContain("cursor=cur_200");

    // Outbound send chunks <= 4096 and redacts stored API keys.
    const sendRes = await driver.sendMessage({
      conversationId: "conv-owner",
      text: `${"z".repeat(5_000)} secret=${key2}`,
    });
    expect(sendRes.redacted).toBe(true);
    expect(sendRes.chunksSent).toBe(2);
    for (const payload of sentPayloads.slice(-2)) {
      expect(String(payload["text"]).length).toBeLessThanOrEqual(WHATSAPP_AGENT_MAX_MESSAGE_LENGTH);
      expect(String(payload["text"])).not.toContain(key2);
    }
  });
});
