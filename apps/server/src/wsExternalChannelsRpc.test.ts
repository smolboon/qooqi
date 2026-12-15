// FILE: wsExternalChannelsRpc.test.ts
// Purpose: Verifies strict owner-only auth, authoritative Stable beta-gate refusal,
//          and zero secret/token serialization across all `externalChannels.*` RPCs.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  ExternalChannelId,
  ExternalChannelsMintPairingCodeResult,
  ExternalChannelsStatusResult,
  WS_METHODS,
} from "@qooqi/contracts";
import { isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ExternalChannelError } from "./externalChannels/errors";
import { makeExternalChannelServiceLayer } from "./externalChannels/Layers/ExternalChannelService";
import {
  ExternalChannelService,
  type ExternalChannelServiceShape,
} from "./externalChannels/Services/ExternalChannelService";
import { registerSecretValue, unregisterSecretValue } from "./secrets/runtimeSecretRedaction";
import { CurrentWsSessionRole, type WsSessionRole } from "./wsConnectionSessions";
import { makeExternalChannelsRpcHandlers } from "./wsExternalChannelsRpc";

const as = <A, E>(role: WsSessionRole, effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(effect.pipe(Effect.provideService(CurrentWsSessionRole, role)));

const failureAs = <A, E>(role: WsSessionRole, effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(effect.pipe(Effect.flip, Effect.provideService(CurrentWsSessionRole, role)));

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function makeMockService() {
  const getStatusSnapshot = vi.fn(() =>
    Effect.succeed({
      featureEnabled: true,
      channels: [
        {
          channelId: ExternalChannelId.makeUnsafe("tg_primary"),
          channelKind: "telegram" as const,
          enabled: true,
          state: "idle" as const,
          configured: true,
          pairedOwnerCount: 1,
          credentials: [
            {
              keyId: "key-1",
              label: "Primary Bot",
              fingerprint: "0123456789abcdef",
              createdAt: "2026-12-14T10:00:00.000Z",
              enabled: true,
              // Inject extraneous secret-like fields to prove projection strips them.
              botToken: "123456:FAKE_TELEGRAM_BOT_TOKEN_SHOULD_STRIP",
              apiKey: "wa_live_secret_should_strip",
            } as unknown as {
              readonly keyId: string;
              readonly label?: string;
              readonly fingerprint: string;
              readonly createdAt: string;
              readonly enabled: boolean;
            },
          ],
          lastPollAt: null,
          lastMessageAt: null,
          nextRetryAt: null,
          consecutiveFailures: 0,
          lastError: null,
          activePairingChallenges: 1,
          pendingDeliveries: 0,
          botToken: "123456:CHANNEL_TOKEN_SHOULD_STRIP",
        } as unknown as {
          readonly channelId: ExternalChannelId;
          readonly channelKind: "telegram";
          readonly enabled: boolean;
          readonly state: "idle";
          readonly configured: boolean;
          readonly pairedOwnerCount: number;
          readonly credentials: readonly {
            readonly keyId: string;
            readonly label?: string;
            readonly fingerprint: string;
            readonly createdAt: string;
            readonly enabled: boolean;
          }[];
          readonly lastPollAt: null;
          readonly lastMessageAt: null;
          readonly nextRetryAt: null;
          readonly consecutiveFailures: number;
          readonly lastError: null;
          readonly activePairingChallenges: number;
          readonly pendingDeliveries: number;
        },
      ],
      capturedAt: "2026-12-14T10:00:00.000Z",
    }),
  );
  const listPairedOwners = vi.fn(() =>
    Effect.succeed([
      {
        channelId: ExternalChannelId.makeUnsafe("tg_primary"),
        channelKind: "telegram" as const,
        senderId: "user-42",
        conversationId: "chat-42",
        pairedAt: "2026-12-14T09:00:00.000Z",
        rawSecret: "SHOULD_STRIP",
      } as unknown as {
        readonly channelId: ExternalChannelId;
        readonly channelKind: "telegram";
        readonly senderId: string;
        readonly conversationId: string;
        readonly pairedAt: string;
      },
    ]),
  );
  const listOwnerPairingChallenges = vi.fn(() =>
    Effect.succeed([
      {
        challengeId: "chg_1",
        channelId: ExternalChannelId.makeUnsafe("tg_primary"),
        channelKind: "telegram" as const,
        status: "pending" as const,
        createdAt: "2026-12-14T09:55:00.000Z",
        expiresAt: "2026-12-14T10:05:00.000Z",
        redeemedAt: null,
        redeemedBySenderId: null,
        redeemedConversationId: null,
        code: "ABC234",
        codeDigest: "deadbeef",
      } as unknown as {
        readonly challengeId: string;
        readonly channelId: ExternalChannelId;
        readonly channelKind: "telegram";
        readonly status: "pending";
        readonly createdAt: string;
        readonly expiresAt: string;
        readonly redeemedAt: null;
        readonly redeemedBySenderId: null;
        readonly redeemedConversationId: null;
      },
    ]),
  );
  const issueOwnerPairingChallenge = vi.fn(() =>
    Effect.succeed({
      challengeId: "chg_2",
      channelId: ExternalChannelId.makeUnsafe("tg_primary"),
      channelKind: "telegram" as const,
      status: "pending" as const,
      createdAt: "2026-12-14T10:00:00.000Z",
      expiresAt: "2026-12-14T10:10:00.000Z",
      redeemedAt: null,
      redeemedBySenderId: null,
      redeemedConversationId: null,
      code: "HJK789",
    }),
  );
  const unpairOwner = vi.fn(() => Effect.succeed(true));

  const service = {
    enabled: true,
    rootDir: "/tmp/external-channels",
    getStatusSnapshot,
    listPairedOwners,
    listOwnerPairingChallenges,
    issueOwnerPairingChallenge,
    unpairOwner,
  } as unknown as ExternalChannelServiceShape;

  return {
    service,
    getStatusSnapshot,
    listPairedOwners,
    listOwnerPairingChallenges,
    issueOwnerPairingChallenge,
    unpairOwner,
  };
}

describe("externalChannels.* RPC handlers", () => {
  it("rejects paired client sessions across all externalChannels methods with zero service calls", async () => {
    const mock = makeMockService();
    const handlers = makeExternalChannelsRpcHandlers({
      externalChannels: mock.service,
      desktopFlavor: "remote",
    });
    const channelId = ExternalChannelId.makeUnsafe("tg_primary");

    const errors = await Promise.all([
      failureAs("client", handlers[WS_METHODS.externalChannelsStatus]({})),
      failureAs(
        "client",
        handlers[WS_METHODS.externalChannelsMintPairingCode]({
          channelId,
          channelKind: "telegram",
        }),
      ),
      failureAs(
        "client",
        handlers[WS_METHODS.externalChannelsRevokePairing]({
          channelId,
          senderId: "user-42",
        }),
      ),
    ]);

    for (const error of errors) {
      expect(error.message).toBe("Owner authorization is required for this operation.");
    }
    expect(mock.getStatusSnapshot).not.toHaveBeenCalled();
    expect(mock.issueOwnerPairingChallenge).not.toHaveBeenCalled();
    expect(mock.unpairOwner).not.toHaveBeenCalled();
  });

  it("authoritatively refuses Stable (production) builds across all methods with zero I/O", async () => {
    const mock = makeMockService();
    const stableHandlers = makeExternalChannelsRpcHandlers({
      externalChannels: mock.service,
      desktopFlavor: "production",
    });
    const gateFnHandlers = makeExternalChannelsRpcHandlers({
      externalChannels: mock.service,
      isFeatureEnabled: (feature) => isBetaFeatureEnabled(feature, "production"),
    });
    const channelId = ExternalChannelId.makeUnsafe("tg_primary");

    for (const handlers of [stableHandlers, gateFnHandlers]) {
      const errors = await Promise.all([
        failureAs("owner", handlers[WS_METHODS.externalChannelsStatus]({})),
        failureAs(
          "owner",
          handlers[WS_METHODS.externalChannelsMintPairingCode]({
            channelId,
            channelKind: "telegram",
          }),
        ),
        failureAs(
          "owner",
          handlers[WS_METHODS.externalChannelsRevokePairing]({
            channelId,
            senderId: "user-42",
          }),
        ),
      ]);
      for (const error of errors) {
        expect(error.code).toBe("FEATURE_DISABLED");
        expect(error.retryable).toBe(false);
      }
    }

    expect(mock.getStatusSnapshot).not.toHaveBeenCalled();
    expect(mock.listPairedOwners).not.toHaveBeenCalled();
    expect(mock.listOwnerPairingChallenges).not.toHaveBeenCalled();
    expect(mock.issueOwnerPairingChallenge).not.toHaveBeenCalled();
    expect(mock.unpairOwner).not.toHaveBeenCalled();
  });

  it("strips any extraneous token/secret/code fields from status snapshots", async () => {
    const mock = makeMockService();
    const handlers = makeExternalChannelsRpcHandlers({
      externalChannels: mock.service,
      desktopFlavor: "remote",
    });

    const result = await as("owner", handlers[WS_METHODS.externalChannelsStatus]({}));
    const decoded = Schema.decodeUnknownSync(ExternalChannelsStatusResult)(result);
    const serialized = JSON.stringify(decoded);
    expect(serialized).not.toContain("FAKE_TELEGRAM_BOT_TOKEN");
    expect(serialized).not.toContain("CHANNEL_TOKEN_SHOULD_STRIP");
    expect(serialized).not.toContain("wa_live_secret");
    expect(serialized).not.toContain("SHOULD_STRIP");
    expect(serialized).not.toContain("ABC234");
    expect(serialized).not.toContain("deadbeef");
    expect(decoded.channels[0]?.credentials[0]?.fingerprint).toBe("0123456789abcdef");
  });

  it("redacts registered runtime secrets from domain errors", async () => {
    const secret = "tg_bot_super_secret_token_987654321";
    registerSecretValue(secret);
    try {
      const service = {
        enabled: true,
        rootDir: "/tmp/external-channels",
        unpairOwner: () =>
          Effect.fail(
            new ExternalChannelError({
              code: "TRANSPORT_ERROR",
              message: `Upstream rejected ${secret} during unpair`,
            }),
          ),
      } as unknown as ExternalChannelServiceShape;
      const handlers = makeExternalChannelsRpcHandlers({
        externalChannels: service,
        desktopFlavor: "canary",
      });
      const error = await failureAs(
        "owner",
        handlers[WS_METHODS.externalChannelsRevokePairing]({
          channelId: ExternalChannelId.makeUnsafe("tg_primary"),
          senderId: "user-42",
        }),
      );
      expect(error.code).toBe("TRANSPORT_ERROR");
      expect(error.message).not.toContain(secret);
      expect(error.message).toContain("[redacted]");
    } finally {
      unregisterSecretValue(secret);
    }
  });

  it("supports end-to-end mint, status, and revoke against a real ExternalChannelService without leaking tokens", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-ws-ext-channels-"));
    tempDirs.push(tmpDir);
    const layer = makeExternalChannelServiceLayer({ rootDir: tmpDir, enabled: true });
    const botToken = "999999:REAL_TEST_BOT_TOKEN_NEVER_EXPOSE";
    const channelId = ExternalChannelId.makeUnsafe("tg_live");

    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* ExternalChannelService;
        yield* service.registerTelegramChannel({
          channelId,
          botToken,
        });
        const handlers = makeExternalChannelsRpcHandlers({
          externalChannels: service,
          desktopFlavor: "development",
        });

        const minted = yield* handlers[WS_METHODS.externalChannelsMintPairingCode]({
          channelId,
          channelKind: "telegram",
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        const decodedMinted = Schema.decodeUnknownSync(ExternalChannelsMintPairingCodeResult)(
          minted,
        );
        expect(decodedMinted.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);

        // Redeem code via service so we can test revokePairing through RPC.
        const verify = yield* service.verifyOwnerPairingCode({
          channelId,
          channelKind: "telegram",
          senderId: "sender-77",
          conversationId: "chat-77",
          code: decodedMinted.code,
        });
        expect(verify.ok).toBe(true);

        const status = yield* handlers[WS_METHODS.externalChannelsStatus]({ channelId }).pipe(
          Effect.provideService(CurrentWsSessionRole, "owner"),
        );
        const statusJson = JSON.stringify(status);
        expect(statusJson).not.toContain(botToken);
        expect(statusJson).not.toContain(decodedMinted.code);
        expect(status.channels).toHaveLength(1);
        expect(status.pairedOwners).toHaveLength(1);

        const revoked = yield* handlers[WS_METHODS.externalChannelsRevokePairing]({
          channelId,
          senderId: "sender-77",
        }).pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
        expect(revoked).toEqual({
          channelId,
          senderId: "sender-77",
          revoked: true,
        });

        const statusAfter = yield* handlers[WS_METHODS.externalChannelsStatus]({ channelId }).pipe(
          Effect.provideService(CurrentWsSessionRole, "owner"),
        );
        expect(statusAfter.pairedOwners).toHaveLength(0);
      }).pipe(Effect.provide(layer)),
    );
  });
});
