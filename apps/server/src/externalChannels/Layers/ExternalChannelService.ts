// FILE: ExternalChannelService.ts
// Purpose: Scoped Effect Layer implementing Qooqi's zero-relay External Channels router,
//          authoritatively gated by `isServerBetaFeatureEnabled("externalChannels")`.
// Layer: Server external channels service implementation

import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  EXTERNAL_CHANNELS_DIR_NAME,
  type ChannelTrustTier,
  type ExternalChannelId,
  type ExternalChannelStatusSnapshot,
  type ExternalInboundMessage,
  type ExternalOutboundMessage,
} from "@qooqi/contracts";
import { EXTERNAL_CHANNELS_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import { Effect, Layer } from "effect";

import { isServerBetaFeatureEnabled } from "../../betaFeatureGate.ts";
import { ServerConfig } from "../../config.ts";
import { setBoundedMapEntry } from "../boundedStructures.ts";
import { formatChatRecapOutboundAlert } from "../chatRecapAlert.ts";
import { ExternalChannelError } from "../errors.ts";
import { resolveExternalChannelsRootDir } from "../externalChannelPaths.ts";
import { MessageCoalescer } from "../messageCoalescer.ts";
import { redactOutboundText } from "../outboundRedaction.ts";
import { OwnerPairingStore } from "../ownerPairing.ts";
import { TelegramLongPollDriver } from "../telegramDriver.ts";
import { prepareRoutedInboundEnvelope, rejectExternalHostApproval } from "../trustBoundary.ts";
import { WhatsAppAgentLongPollDriver } from "../whatsappAgentDriver.ts";
import {
  ExternalChannelService,
  type ExternalChannelDispatcher,
  type ExternalChannelServiceShape,
  type SendExternalOutboundInput,
} from "../Services/ExternalChannelService.ts";

export interface MakeExternalChannelServiceOptions {
  /** Override Qooqi home directory (resolves `<qooqiHome>/userdata/external-channels`). */
  readonly qooqiHome?: string | undefined;
  /** Override exact external-channels root directory. Takes precedence over `qooqiHome`. */
  readonly rootDir?: string | undefined;
  /** Explicit feature gate override; defaults to `isServerBetaFeatureEnabled("externalChannels")`. */
  readonly enabled?: boolean | undefined;
  /** Injectable QooMate/Mate/Hub dispatch handler for verified routed inbound messages. */
  readonly dispatcher?: ExternalChannelDispatcher | undefined;
  /** Injectable wall-clock timestamp provider (ms) for deterministic testing. */
  readonly now?: (() => number) | undefined;
  /** Coalesce window for rapid bursts per conversation thread (default 750ms; 0 = immediate). */
  readonly coalesceWindowMs?: number | undefined;
  /** Maximum rapid-burst messages coalesced into a single turn. */
  readonly maxBurstMessages?: number | undefined;
  /** Maximum characters coalesced before immediate flush. */
  readonly maxBurstChars?: number | undefined;
  /** Maximum entries retained in the deduplication LRU cache. */
  readonly maxDedupEntries?: number | undefined;
  /** TTL for deduplication entries in milliseconds. */
  readonly dedupTtlMs?: number | undefined;
  /** Maximum failed pairing attempts per sender before lockout. */
  readonly pairingMaxFailedAttempts?: number | undefined;
  /** Pairing lockout duration in milliseconds. */
  readonly pairingLockoutDurationMs?: number | undefined;
}

const MAX_PENDING_PARENT_TIERS = 10_000;

type RegisteredDriver =
  | { readonly kind: "telegram"; readonly driver: TelegramLongPollDriver }
  | { readonly kind: "whatsapp-agent"; readonly driver: WhatsAppAgentLongPollDriver };

function toExternalChannelError(cause: unknown): ExternalChannelError {
  if (cause instanceof ExternalChannelError) return cause;
  return new ExternalChannelError({
    code: "DISPATCH_ERROR",
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

function disabledFailure(): Effect.Effect<never, ExternalChannelError> {
  return Effect.fail(
    new ExternalChannelError({
      code: "FEATURE_DISABLED",
      message: "External channels are not enabled on this server build.",
    }),
  );
}

const buildScopedExternalChannelService = (
  rootDir: string,
  options: MakeExternalChannelServiceOptions,
) =>
  Effect.gen(function* () {
    const enabled = options.enabled ?? isServerBetaFeatureEnabled(EXTERNAL_CHANNELS_BETA_FEATURE);
    const now = options.now ?? (() => Date.now());
    const dispatcher: ExternalChannelDispatcher = options.dispatcher ?? (async () => undefined);

    // On Stable builds (`enabled === false`), construct zero stores, zero drivers,
    // zero timers, and perform zero disk/network I/O.
    if (!enabled) {
      return {
        enabled: false,
        rootDir,
        registerTelegramChannel: () => disabledFailure(),
        registerWhatsAppAgentChannel: () => disabledFailure(),
        addWhatsAppApiKey: () => disabledFailure(),
        removeWhatsAppApiKey: () => disabledFailure(),
        issueOwnerPairingChallenge: () => disabledFailure(),
        verifyOwnerPairingCode: () => disabledFailure(),
        listOwnerPairingChallenges: () => disabledFailure(),
        listPairedOwners: () => disabledFailure(),
        unpairOwner: () => disabledFailure(),
        startChannel: () => disabledFailure(),
        stopChannel: () => Effect.void,
        pollChannelOnce: () => disabledFailure(),
        flushPendingMessages: () => Effect.succeed(0),
        dispatchInboundMessage: () => disabledFailure(),
        sendOutboundMessage: () => disabledFailure(),
        sendChatRecapAlert: () => disabledFailure(),
        settleExternalHostApproval: (input) => Effect.fail(rejectExternalHostApproval(input).error),
        listDeliveryRecords: () => disabledFailure(),
        getStatusSnapshot: () =>
          Effect.succeed({
            featureEnabled: false,
            channels: [],
            capturedAt: new Date(now()).toISOString(),
          }),
      } satisfies ExternalChannelServiceShape;
    }

    const drivers = new Map<ExternalChannelId, RegisteredDriver>();
    const pendingParentTiers = new Map<string, ChannelTrustTier>();

    const ownerPairing = new OwnerPairingStore({
      rootDir,
      now,
      ...(options.pairingMaxFailedAttempts !== undefined
        ? { maxFailedAttempts: options.pairingMaxFailedAttempts }
        : {}),
      ...(options.pairingLockoutDurationMs !== undefined
        ? { lockoutDurationMs: options.pairingLockoutDurationMs }
        : {}),
    });

    const sendOutboundInternal = async (
      input: SendExternalOutboundInput & { readonly preRedacted?: boolean },
    ): Promise<ExternalOutboundMessage> => {
      const entry = drivers.get(input.channelId);
      if (!entry) {
        throw new ExternalChannelError({
          code: "CHANNEL_NOT_FOUND",
          message: `External channel "${input.channelId}" is not registered.`,
        });
      }

      const outboundId = input.outboundId?.trim() || `out_${randomUUID()}`;
      const scrubbed = redactOutboundText(input.text);
      const wasRedacted = Boolean(input.preRedacted) || scrubbed.redacted;
      const createdAt = new Date(now()).toISOString();

      await coalescer.recordOutboundPending({
        outboundId,
        channelId: input.channelId,
        conversationId: input.conversationId,
      });

      try {
        if (entry.kind === "telegram") {
          const result = await entry.driver.sendMessage({
            chatId: input.conversationId,
            text: scrubbed.text,
            ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
            ...(input.replyToExternalMessageId !== undefined
              ? { replyToMessageId: input.replyToExternalMessageId }
              : {}),
          });
          await coalescer.recordOutboundSettled({
            outboundId,
            channelId: input.channelId,
            conversationId: input.conversationId,
            status: "sent",
            ...(result.messageIds[0] !== undefined
              ? { externalMessageId: result.messageIds[0] }
              : {}),
          });
          return {
            outboundId,
            channelId: input.channelId,
            channelKind: "telegram",
            conversationId: input.conversationId,
            ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
            ...(input.replyToExternalMessageId !== undefined
              ? { replyToExternalMessageId: input.replyToExternalMessageId }
              : {}),
            text: scrubbed.text,
            createdAt,
            redacted: wasRedacted || result.redacted,
            ...(input.sourceRouteTarget !== undefined
              ? { sourceRouteTarget: input.sourceRouteTarget }
              : {}),
            ...(input.recapId !== undefined ? { recapId: input.recapId } : {}),
          };
        }

        const result = await entry.driver.sendMessage({
          conversationId: input.conversationId,
          text: scrubbed.text,
          ...(input.replyToExternalMessageId !== undefined
            ? { replyToMessageId: input.replyToExternalMessageId }
            : {}),
        });
        await coalescer.recordOutboundSettled({
          outboundId,
          channelId: input.channelId,
          conversationId: input.conversationId,
          status: "sent",
          ...(result.messageIds[0] !== undefined
            ? { externalMessageId: result.messageIds[0] }
            : {}),
        });
        return {
          outboundId,
          channelId: input.channelId,
          channelKind: "whatsapp-agent",
          conversationId: input.conversationId,
          ...(input.replyToExternalMessageId !== undefined
            ? { replyToExternalMessageId: input.replyToExternalMessageId }
            : {}),
          text: scrubbed.text,
          createdAt,
          redacted: wasRedacted || result.redacted,
          ...(input.sourceRouteTarget !== undefined
            ? { sourceRouteTarget: input.sourceRouteTarget }
            : {}),
          ...(input.recapId !== undefined ? { recapId: input.recapId } : {}),
        };
      } catch (error) {
        await coalescer.recordOutboundSettled({
          outboundId,
          channelId: input.channelId,
          conversationId: input.conversationId,
          status: "failed",
          error,
        });
        throw toExternalChannelError(error);
      }
    };

    const coalescer = new MessageCoalescer({
      rootDir,
      now,
      ...(options.coalesceWindowMs !== undefined
        ? { coalesceWindowMs: options.coalesceWindowMs }
        : {}),
      ...(options.maxBurstMessages !== undefined
        ? { maxBurstMessages: options.maxBurstMessages }
        : {}),
      ...(options.maxBurstChars !== undefined ? { maxBurstChars: options.maxBurstChars } : {}),
      ...(options.maxDedupEntries !== undefined
        ? { maxDedupEntries: options.maxDedupEntries }
        : {}),
      ...(options.dedupTtlMs !== undefined ? { dedupTtlMs: options.dedupTtlMs } : {}),
      onFlush: async (mergedMessage: ExternalInboundMessage) => {
        const messageIds = mergedMessage.coalescedMessageIds ?? [mergedMessage.externalMessageId];
        let combinedParentTier: ChannelTrustTier | undefined;
        for (const msgId of messageIds) {
          const parentTierKey = `${mergedMessage.channelId}:${msgId}`;
          const tier = pendingParentTiers.get(parentTierKey);
          pendingParentTiers.delete(parentTierKey);
          if (tier !== undefined) {
            combinedParentTier =
              combinedParentTier === undefined
                ? tier
                : combinedParentTier === "owner_verified" && tier === "owner_verified"
                  ? "owner_verified"
                  : "external_untrusted";
          }
        }

        const { routedText, context } = prepareRoutedInboundEnvelope(
          mergedMessage,
          combinedParentTier,
        );
        const dispatchOutput = await dispatcher({
          message: mergedMessage,
          routedText,
          context,
        });

        const replyText = dispatchOutput?.replyText?.trim();
        if (replyText && replyText.length > 0 && drivers.has(mergedMessage.channelId)) {
          await sendOutboundInternal({
            channelId: mergedMessage.channelId,
            conversationId: mergedMessage.conversationId,
            ...(mergedMessage.topicId !== undefined ? { topicId: mergedMessage.topicId } : {}),
            replyToExternalMessageId: mergedMessage.externalMessageId,
            text: replyText,
            sourceRouteTarget: mergedMessage.routeTarget,
          });
        }
      },
    });

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await Promise.all([...drivers.values()].map((entry) => entry.driver.stop()));
        await coalescer.dispose();
        drivers.clear();
        pendingParentTiers.clear();
      }),
    );

    const getDriverOrFail = (channelId: ExternalChannelId): RegisteredDriver => {
      const entry = drivers.get(channelId);
      if (!entry) {
        throw new ExternalChannelError({
          code: "CHANNEL_NOT_FOUND",
          message: `External channel "${channelId}" is not registered.`,
        });
      }
      return entry;
    };

    return {
      enabled: true,
      rootDir,

      registerTelegramChannel: (input) =>
        Effect.tryPromise({
          try: async () => {
            const existing = drivers.get(input.channelId);
            if (existing) {
              await existing.driver.stop();
            }
            const driver = new TelegramLongPollDriver({
              channelId: input.channelId,
              botToken: input.botToken,
              rootDir,
              ownerPairing,
              now,
              ...(input.apiOrigin !== undefined ? { apiOrigin: input.apiOrigin } : {}),
              ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
              ...(input.sleep !== undefined ? { sleep: input.sleep } : {}),
              ...(input.pollTimeoutSeconds !== undefined
                ? { pollTimeoutSeconds: input.pollTimeoutSeconds }
                : {}),
              ...(input.baseBackoffMs !== undefined ? { baseBackoffMs: input.baseBackoffMs } : {}),
              ...(input.maxBackoffMs !== undefined ? { maxBackoffMs: input.maxBackoffMs } : {}),
              ...(input.allowedOwnerUserIds !== undefined
                ? { allowedOwnerUserIds: input.allowedOwnerUserIds }
                : {}),
              ...(input.allowedOwnerChatIds !== undefined
                ? { allowedOwnerChatIds: input.allowedOwnerChatIds }
                : {}),
              ...(input.allowedGroupChatIds !== undefined
                ? { allowedGroupChatIds: input.allowedGroupChatIds }
                : {}),
              ...(input.topicRoutes !== undefined ? { topicRoutes: input.topicRoutes } : {}),
              ...(input.defaultForumRouteTarget !== undefined
                ? { defaultForumRouteTarget: input.defaultForumRouteTarget }
                : {}),
              ...(input.onDroppedMessage !== undefined
                ? { onDroppedMessage: input.onDroppedMessage }
                : {}),
              ...(input.onPairingAttempt !== undefined
                ? { onPairingAttempt: input.onPairingAttempt }
                : {}),
              onInboundMessage: async (message) => {
                await coalescer.ingest(message);
              },
            });
            drivers.set(input.channelId, { kind: "telegram", driver });
          },
          catch: toExternalChannelError,
        }),

      registerWhatsAppAgentChannel: (input) =>
        Effect.tryPromise({
          try: async () => {
            const existing = drivers.get(input.channelId);
            if (existing) {
              await existing.driver.stop();
            }
            const driver = new WhatsAppAgentLongPollDriver({
              channelId: input.channelId,
              rootDir,
              now,
              ...(input.apiBaseUrl !== undefined ? { apiBaseUrl: input.apiBaseUrl } : {}),
              ...(input.initialApiKeys !== undefined
                ? { initialApiKeys: input.initialApiKeys }
                : {}),
              ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
              ...(input.sleep !== undefined ? { sleep: input.sleep } : {}),
              ...(input.pollTimeoutSeconds !== undefined
                ? { pollTimeoutSeconds: input.pollTimeoutSeconds }
                : {}),
              ...(input.baseBackoffMs !== undefined ? { baseBackoffMs: input.baseBackoffMs } : {}),
              ...(input.maxBackoffMs !== undefined ? { maxBackoffMs: input.maxBackoffMs } : {}),
              ...(input.allowedOwnerSenderIds !== undefined
                ? { allowedOwnerSenderIds: input.allowedOwnerSenderIds }
                : {}),
              ...(input.conversationRoutes !== undefined
                ? { conversationRoutes: input.conversationRoutes }
                : {}),
              ...(input.onDroppedMessage !== undefined
                ? { onDroppedMessage: input.onDroppedMessage }
                : {}),
              onInboundMessage: async (message) => {
                await coalescer.ingest(message);
              },
            });
            await driver.ensureInitialized();
            drivers.set(input.channelId, { kind: "whatsapp-agent", driver });
          },
          catch: toExternalChannelError,
        }),

      addWhatsAppApiKey: (input) =>
        Effect.tryPromise({
          try: async () => {
            const entry = getDriverOrFail(input.channelId);
            if (entry.kind !== "whatsapp-agent") {
              throw new ExternalChannelError({
                code: "INVALID_CONFIG",
                message: `Channel "${input.channelId}" is not a whatsapp-agent channel.`,
              });
            }
            return entry.driver.addApiKey({
              apiKey: input.apiKey,
              ...(input.label !== undefined ? { label: input.label } : {}),
              ...(input.keyId !== undefined ? { keyId: input.keyId } : {}),
            });
          },
          catch: toExternalChannelError,
        }),

      removeWhatsAppApiKey: (input) =>
        Effect.tryPromise({
          try: async () => {
            const entry = getDriverOrFail(input.channelId);
            if (entry.kind !== "whatsapp-agent") {
              throw new ExternalChannelError({
                code: "INVALID_CONFIG",
                message: `Channel "${input.channelId}" is not a whatsapp-agent channel.`,
              });
            }
            return entry.driver.removeApiKey(input.keyId);
          },
          catch: toExternalChannelError,
        }),

      issueOwnerPairingChallenge: (input) =>
        Effect.tryPromise({
          try: () => ownerPairing.issueChallenge(input),
          catch: toExternalChannelError,
        }),

      verifyOwnerPairingCode: (input) =>
        Effect.tryPromise({
          try: () => ownerPairing.verifyAndRedeem(input),
          catch: toExternalChannelError,
        }),

      listOwnerPairingChallenges: (channelId) =>
        Effect.tryPromise({
          try: () => ownerPairing.listChallenges(channelId),
          catch: toExternalChannelError,
        }),

      listPairedOwners: (channelId) =>
        Effect.tryPromise({
          try: () => ownerPairing.listPairedOwners(channelId),
          catch: toExternalChannelError,
        }),

      unpairOwner: (channelId, senderId) =>
        Effect.tryPromise({
          try: () => ownerPairing.unpairOwner(channelId, senderId),
          catch: toExternalChannelError,
        }),

      startChannel: (channelId) =>
        Effect.try({
          try: () => {
            const entry = getDriverOrFail(channelId);
            entry.driver.start();
          },
          catch: toExternalChannelError,
        }),

      stopChannel: (channelId) =>
        Effect.tryPromise({
          try: async () => {
            const entry = getDriverOrFail(channelId);
            await entry.driver.stop();
          },
          catch: toExternalChannelError,
        }),

      pollChannelOnce: (channelId) =>
        Effect.tryPromise({
          try: async () => {
            const entry = getDriverOrFail(channelId);
            if (entry.kind === "telegram") {
              const result = await entry.driver.pollOnce();
              return { channelId, channelKind: "telegram" as const, result };
            }
            const result = await entry.driver.pollOnce();
            return { channelId, channelKind: "whatsapp-agent" as const, result };
          },
          catch: toExternalChannelError,
        }),

      flushPendingMessages: () =>
        Effect.tryPromise({
          try: () => coalescer.flushAll(),
          catch: toExternalChannelError,
        }),

      dispatchInboundMessage: (message, parentTrustTier) =>
        Effect.tryPromise({
          try: async () => {
            const key = `${message.channelId}:${message.externalMessageId}`;
            const previousTier =
              parentTrustTier !== undefined ? pendingParentTiers.get(key) : undefined;
            if (parentTrustTier !== undefined) {
              setBoundedMapEntry(
                pendingParentTiers,
                key,
                parentTrustTier,
                MAX_PENDING_PARENT_TIERS,
              );
            }
            try {
              const result = await coalescer.ingest(message);
              if (!result.accepted && parentTrustTier !== undefined) {
                if (previousTier !== undefined) {
                  pendingParentTiers.set(key, previousTier);
                } else {
                  pendingParentTiers.delete(key);
                }
              }
              return result;
            } catch (error) {
              if (parentTrustTier !== undefined) {
                if (previousTier !== undefined) {
                  pendingParentTiers.set(key, previousTier);
                } else {
                  pendingParentTiers.delete(key);
                }
              }
              throw error;
            }
          },
          catch: toExternalChannelError,
        }),

      sendOutboundMessage: (input) =>
        Effect.tryPromise({
          try: () => sendOutboundInternal(input),
          catch: toExternalChannelError,
        }),

      sendChatRecapAlert: (input) =>
        Effect.tryPromise({
          try: async () => {
            const formatted = formatChatRecapOutboundAlert(input.recap, {
              ...(input.threadTitle !== undefined ? { threadTitle: input.threadTitle } : {}),
              ...(input.targetLabel !== undefined ? { targetLabel: input.targetLabel } : {}),
            });
            return sendOutboundInternal({
              channelId: input.channelId,
              conversationId: input.conversationId,
              ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
              text: formatted.text,
              recapId: input.recap.id,
              preRedacted: formatted.redacted,
            });
          },
          catch: toExternalChannelError,
        }),

      settleExternalHostApproval: (input) => Effect.fail(rejectExternalHostApproval(input).error),

      listDeliveryRecords: (channelId) =>
        Effect.tryPromise({
          try: () => coalescer.listDeliveryRecords(channelId),
          catch: toExternalChannelError,
        }),

      getStatusSnapshot: () =>
        Effect.tryPromise({
          try: async () => {
            const channels: ExternalChannelStatusSnapshot[] = [];
            for (const entry of drivers.values()) {
              const pending = await coalescer.countPendingDeliveries(entry.driver.channelId);
              channels.push(await entry.driver.getStatusSnapshot(pending));
            }
            return {
              featureEnabled: true,
              channels,
              capturedAt: new Date(now()).toISOString(),
            };
          },
          catch: toExternalChannelError,
        }),
    } satisfies ExternalChannelServiceShape;
  });

export const makeExternalChannelService = (options: MakeExternalChannelServiceOptions = {}) =>
  Effect.gen(function* () {
    const rootDir =
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : options.qooqiHome !== undefined
          ? resolveExternalChannelsRootDir(options.qooqiHome)
          : path.join((yield* ServerConfig).stateDir, EXTERNAL_CHANNELS_DIR_NAME);
    return yield* buildScopedExternalChannelService(rootDir, options);
  });

/**
 * Standalone scoped Effect layer when `rootDir` or `qooqiHome` is supplied explicitly
 * (does not require `ServerConfig`).
 */
export const makeExternalChannelServiceLayer = (
  options: MakeExternalChannelServiceOptions &
    ({ readonly rootDir: string } | { readonly qooqiHome: string }),
): Layer.Layer<ExternalChannelService> =>
  Layer.effect(
    ExternalChannelService,
    buildScopedExternalChannelService(
      options.rootDir !== undefined
        ? path.resolve(options.rootDir)
        : resolveExternalChannelsRootDir(options.qooqiHome!),
      options,
    ),
  );

/** Live layer wired to `ServerConfig` (`<stateDir>/external-channels`). */
export const ExternalChannelServiceLive = Layer.effect(
  ExternalChannelService,
  makeExternalChannelService(),
);
