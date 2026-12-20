// FILE: ownerPairing.ts
// Purpose: Constant-time owner pairing with 6-character CSPRNG codes (crypto.randomInt),
//          strict expiry, single-use consumption, per-sender brute-force lockout, and
//          atomic 0600 persistence under `<qooqiHome>/userdata/external-channels/`.
// Layer: Server external channels security

import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";

import {
  OWNER_PAIRING_CODE_LENGTH,
  OWNER_PAIRING_DEFAULT_TTL_MS,
  type ExternalChannelId,
  type ExternalChannelKind,
  type ExternalChannelPairedOwner,
  type OwnerPairingChallenge,
  type OwnerPairingCode,
  type OwnerPairingIssuedChallenge,
} from "@qooqi/contracts";

import { ExternalChannelError } from "./errors.ts";
import { readPrivateJsonFile, writePrivateJsonFile } from "./externalChannelPaths.ts";

/** Unambiguous 32-character alphabet (omits 0, O, 1, I) -> 30 bits of CSPRNG entropy per code. */
export const OWNER_PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const OWNER_PAIRING_MIN_TTL_MS = 30_000;
export const OWNER_PAIRING_MAX_TTL_MS = 30 * 60_000;
export const OWNER_PAIRING_DEFAULT_MAX_FAILED_ATTEMPTS = 5;
export const OWNER_PAIRING_DEFAULT_ATTEMPT_WINDOW_MS = 15 * 60_000;
export const OWNER_PAIRING_DEFAULT_LOCKOUT_MS = 15 * 60_000;

const OWNER_PAIRING_STATE_FILE = "owner-pairing.json";
const MAX_STORED_CHALLENGES = 200;
const MAX_STORED_SENDER_RATE_LIMITS = 5_000;
const DUMMY_PAIRING_SALT_HEX = "00000000000000000000000000000000";
const DUMMY_PAIRING_DIGEST_HEX = digestPairingCode(DUMMY_PAIRING_SALT_HEX, "AAAAAA").toString(
  "hex",
);
const PAIR_COMMAND_PATTERN = /^\s*\/pair(?:@[A-Za-z0-9_]+)?\s+([^\s]+)\s*$/i;
const BARE_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{6}$/;

interface StoredPairingChallenge {
  readonly challengeId: string;
  readonly channelId: ExternalChannelId;
  readonly channelKind: ExternalChannelKind;
  readonly codeSalt: string;
  readonly codeDigest: string;
  status: "pending" | "redeemed" | "expired" | "revoked";
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  redeemedAt: string | null;
  redeemedBySenderId: string | null;
  redeemedConversationId: string | null;
}

interface SenderRateLimitState {
  failedAttemptTimestamps: number[];
  lockedUntilMs: number;
}

interface PersistedPairingState {
  readonly version: 1;
  challenges: StoredPairingChallenge[];
  pairedOwners: ExternalChannelPairedOwner[];
  senderRateLimits: Record<string, SenderRateLimitState>;
}

export interface OwnerPairingStoreOptions {
  readonly rootDir: string;
  readonly now?: () => number;
  readonly defaultTtlMs?: number;
  readonly maxFailedAttempts?: number;
  readonly attemptWindowMs?: number;
  readonly lockoutDurationMs?: number;
}

export type OwnerPairingVerifyResult =
  | {
      readonly ok: true;
      readonly challenge: OwnerPairingChallenge;
      readonly owner: ExternalChannelPairedOwner;
    }
  | {
      readonly ok: false;
      readonly code:
        | "PAIRING_INVALID"
        | "PAIRING_EXPIRED"
        | "PAIRING_LOCKED_OUT"
        | "PAIRING_ALREADY_USED";
      readonly message: string;
      readonly retryAfterMs?: number;
    };

/**
 * Generates a 6-character CSPRNG owner pairing code using `crypto.randomInt`
 * over the unambiguous 32-character alphabet (zero modulo bias).
 */
export function generateOwnerPairingCode(): OwnerPairingCode {
  let code = "";
  for (let index = 0; index < OWNER_PAIRING_CODE_LENGTH; index += 1) {
    code += OWNER_PAIRING_ALPHABET[randomInt(0, OWNER_PAIRING_ALPHABET.length)]!;
  }
  return code as OwnerPairingCode;
}

/**
 * Parses an inbound pairing attempt from external chat text.
 * - `/pair <token>` always returns the submitted token (even if malformed) so brute-force
 *   rate limiting tracks invalid attempts.
 * - A bare 6-character code is returned only when `allowBareCode` is true (active challenge exists).
 */
export function extractPairingCodeAttempt(text: string, allowBareCode: boolean): string | null {
  const commandMatch = PAIR_COMMAND_PATTERN.exec(text);
  if (commandMatch?.[1]) {
    return commandMatch[1].trim();
  }
  if (!allowBareCode) return null;
  const normalized = text.trim().toUpperCase();
  return BARE_CODE_PATTERN.test(normalized) ? normalized : null;
}

function digestPairingCode(saltHex: string, normalizedCode: string): Buffer {
  return createHmac("sha256", Buffer.from(saltHex, "hex")).update(normalizedCode, "utf8").digest();
}

function constantTimeDigestMatches(
  saltHex: string,
  expectedDigestHex: string,
  candidateNormalized: string,
): boolean {
  const actual = digestPairingCode(saltHex, candidateNormalized);
  const expected = Buffer.from(expectedDigestHex, "hex");
  if (expected.length !== actual.length) {
    // Compare against a fixed-length dummy buffer so timing stays constant.
    timingSafeEqual(actual, Buffer.alloc(actual.length));
    return false;
  }
  return timingSafeEqual(expected, actual);
}

function toPublicChallenge(
  challenge: StoredPairingChallenge,
  nowMs: number,
): OwnerPairingChallenge {
  const effectiveStatus =
    challenge.status === "pending" && challenge.expiresAtMs <= nowMs ? "expired" : challenge.status;
  return {
    challengeId: challenge.challengeId,
    channelId: challenge.channelId,
    channelKind: challenge.channelKind,
    status: effectiveStatus,
    createdAt: challenge.createdAt,
    expiresAt: challenge.expiresAt,
    redeemedAt: challenge.redeemedAt,
    redeemedBySenderId: challenge.redeemedBySenderId,
    redeemedConversationId: challenge.redeemedConversationId,
  };
}

function senderLimitKey(channelId: ExternalChannelId, senderId: string): string {
  return `${channelId}:${senderId}`;
}

export class OwnerPairingStore {
  private readonly rootDir: string;
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly maxFailedAttempts: number;
  private readonly attemptWindowMs: number;
  private readonly lockoutDurationMs: number;

  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private state: PersistedPairingState = {
    version: 1,
    challenges: [],
    pairedOwners: [],
    senderRateLimits: {},
  };
  private mutex: Promise<void> = Promise.resolve();

  constructor(options: OwnerPairingStoreOptions) {
    this.rootDir = options.rootDir;
    this.now = options.now ?? (() => Date.now());
    this.defaultTtlMs = options.defaultTtlMs ?? OWNER_PAIRING_DEFAULT_TTL_MS;
    this.maxFailedAttempts = options.maxFailedAttempts ?? OWNER_PAIRING_DEFAULT_MAX_FAILED_ATTEMPTS;
    this.attemptWindowMs = options.attemptWindowMs ?? OWNER_PAIRING_DEFAULT_ATTEMPT_WINDOW_MS;
    this.lockoutDurationMs = options.lockoutDurationMs ?? OWNER_PAIRING_DEFAULT_LOCKOUT_MS;
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutex.then(operation, operation);
    this.mutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise !== null) {
      return this.loadPromise;
    }
    const load = (async () => {
      const disk = await readPrivateJsonFile<PersistedPairingState>(
        this.rootDir,
        OWNER_PAIRING_STATE_FILE,
      );
      if (disk && disk.version === 1) {
        this.state = {
          version: 1,
          challenges: Array.isArray(disk.challenges) ? [...disk.challenges] : [],
          pairedOwners: Array.isArray(disk.pairedOwners) ? [...disk.pairedOwners] : [],
          senderRateLimits:
            disk.senderRateLimits && typeof disk.senderRateLimits === "object"
              ? { ...disk.senderRateLimits }
              : {},
        };
      }
      this.loaded = true;
    })();
    this.loadPromise = load;
    try {
      await load;
    } catch (error) {
      this.loadPromise = null;
      throw error;
    }
  }

  private pruneSenderRateLimits(nowMs: number): void {
    const limits = this.state.senderRateLimits;
    const activeEntries: Array<{ readonly key: string; readonly lastActivityMs: number }> = [];
    for (const [key, entry] of Object.entries(limits)) {
      const recent = Array.isArray(entry?.failedAttemptTimestamps)
        ? entry.failedAttemptTimestamps.filter((ts) => nowMs - ts < this.attemptWindowMs)
        : [];
      const lockedUntilMs =
        typeof entry?.lockedUntilMs === "number" && entry.lockedUntilMs > nowMs
          ? entry.lockedUntilMs
          : 0;
      if (lockedUntilMs === 0 && recent.length === 0) {
        delete limits[key];
        continue;
      }
      entry.failedAttemptTimestamps = recent;
      entry.lockedUntilMs = lockedUntilMs;
      const latestFailure = recent.length > 0 ? recent[recent.length - 1]! : 0;
      activeEntries.push({ key, lastActivityMs: Math.max(lockedUntilMs, latestFailure) });
    }
    if (activeEntries.length > MAX_STORED_SENDER_RATE_LIMITS) {
      activeEntries.sort((a, b) => a.lastActivityMs - b.lastActivityMs);
      const excess = activeEntries.length - MAX_STORED_SENDER_RATE_LIMITS;
      for (let i = 0; i < excess; i += 1) {
        delete limits[activeEntries[i]!.key];
      }
    }
  }

  private async persist(nowMs = this.now()): Promise<void> {
    if (this.state.challenges.length > MAX_STORED_CHALLENGES) {
      this.state.challenges = this.state.challenges.slice(-MAX_STORED_CHALLENGES);
    }
    this.pruneSenderRateLimits(nowMs);
    await writePrivateJsonFile(this.rootDir, OWNER_PAIRING_STATE_FILE, this.state);
  }

  /**
   * Issues a new single-use 6-character pairing challenge for `channelId`.
   * Only the salted HMAC-SHA256 digest is persisted on disk (`0600`); the plaintext
   * code is returned once in the result.
   */
  async issueChallenge(input: {
    readonly channelId: ExternalChannelId;
    readonly channelKind: ExternalChannelKind;
    readonly ttlMs?: number;
  }): Promise<OwnerPairingIssuedChallenge> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const ttlMs = input.ttlMs ?? this.defaultTtlMs;
      if (
        !Number.isFinite(ttlMs) ||
        ttlMs < OWNER_PAIRING_MIN_TTL_MS ||
        ttlMs > OWNER_PAIRING_MAX_TTL_MS
      ) {
        throw new ExternalChannelError({
          code: "INVALID_CONFIG",
          message: `Pairing TTL must be between ${OWNER_PAIRING_MIN_TTL_MS}ms and ${OWNER_PAIRING_MAX_TTL_MS}ms.`,
        });
      }

      const nowMs = this.now();
      for (const existing of this.state.challenges) {
        if (existing.status === "pending" && existing.expiresAtMs <= nowMs) {
          existing.status = "expired";
        }
      }

      const code = generateOwnerPairingCode();
      const codeSalt = randomBytes(16).toString("hex");
      const codeDigest = digestPairingCode(codeSalt, code).toString("hex");
      const challengeId = `pair_${randomUUID()}`;
      const createdAt = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + ttlMs;
      const expiresAt = new Date(expiresAtMs).toISOString();

      const stored: StoredPairingChallenge = {
        challengeId,
        channelId: input.channelId,
        channelKind: input.channelKind,
        codeSalt,
        codeDigest,
        status: "pending",
        createdAt,
        expiresAt,
        expiresAtMs,
        redeemedAt: null,
        redeemedBySenderId: null,
        redeemedConversationId: null,
      };
      this.state.challenges.push(stored);
      await this.persist();

      return {
        ...toPublicChallenge(stored, nowMs),
        code,
      };
    });
  }

  /**
   * Verifies a submitted pairing code in constant time, enforces per-sender
   * brute-force lockout, checks strict expiry, and consumes the challenge once.
   */
  async verifyAndRedeem(input: {
    readonly channelId: ExternalChannelId;
    readonly channelKind: ExternalChannelKind;
    readonly senderId: string;
    readonly conversationId: string;
    readonly code: string;
    readonly label?: string;
  }): Promise<OwnerPairingVerifyResult> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const nowMs = this.now();
      const limitKey = senderLimitKey(input.channelId, input.senderId);
      const currentLimit = this.state.senderRateLimits[limitKey] ?? {
        failedAttemptTimestamps: [],
        lockedUntilMs: 0,
      };

      // Reject immediately when sender is locked out — even if the submitted code would match.
      if (currentLimit.lockedUntilMs > nowMs) {
        return {
          ok: false,
          code: "PAIRING_LOCKED_OUT",
          retryAfterMs: currentLimit.lockedUntilMs - nowMs,
          message: "Sender is temporarily locked out after too many failed pairing attempts.",
        };
      }

      const normalizedCode = input.code.trim().toUpperCase();

      // Always scan every challenge for this channel without short-circuiting.
      let matchedPending: StoredPairingChallenge | null = null;
      let matchedRedeemed: StoredPairingChallenge | null = null;
      let matchedExpired: StoredPairingChallenge | null = null;

      const channelChallenges = this.state.challenges.filter(
        (challenge) =>
          challenge.channelId === input.channelId && challenge.channelKind === input.channelKind,
      );

      if (channelChallenges.length === 0) {
        // Perform a dummy constant-time compare so empty-channel timing aligns.
        constantTimeDigestMatches(DUMMY_PAIRING_SALT_HEX, DUMMY_PAIRING_DIGEST_HEX, normalizedCode);
      }

      for (const challenge of channelChallenges) {
        if (challenge.status === "pending" && challenge.expiresAtMs <= nowMs) {
          challenge.status = "expired";
        }
        const matched = constantTimeDigestMatches(
          challenge.codeSalt,
          challenge.codeDigest,
          normalizedCode,
        );
        if (!matched) continue;

        if (challenge.status === "pending" && challenge.expiresAtMs > nowMs) {
          matchedPending = challenge;
        } else if (challenge.status === "redeemed") {
          matchedRedeemed = challenge;
        } else if (challenge.status === "expired") {
          matchedExpired = challenge;
        }
      }

      if (matchedPending !== null) {
        const redeemedAt = new Date(nowMs).toISOString();
        matchedPending.status = "redeemed";
        matchedPending.redeemedAt = redeemedAt;
        matchedPending.redeemedBySenderId = input.senderId;
        matchedPending.redeemedConversationId = input.conversationId;

        const existingIndex = this.state.pairedOwners.findIndex(
          (owner) =>
            owner.channelId === input.channelId &&
            owner.senderId === input.senderId &&
            owner.conversationId === input.conversationId,
        );
        const owner: ExternalChannelPairedOwner = {
          channelId: input.channelId,
          channelKind: input.channelKind,
          senderId: input.senderId,
          conversationId: input.conversationId,
          pairedAt: redeemedAt,
          challengeId: matchedPending.challengeId,
          ...(input.label !== undefined ? { label: input.label } : {}),
        };
        if (existingIndex >= 0) {
          this.state.pairedOwners[existingIndex] = owner;
        } else {
          this.state.pairedOwners.push(owner);
        }

        delete this.state.senderRateLimits[limitKey];
        await this.persist();
        return {
          ok: true,
          challenge: toPublicChallenge(matchedPending, nowMs),
          owner,
        };
      }

      // Record failed attempt and enforce per-sender lockout.
      const recentFailures = currentLimit.failedAttemptTimestamps.filter(
        (ts) => nowMs - ts < this.attemptWindowMs,
      );
      recentFailures.push(nowMs);
      const lockedOut = recentFailures.length >= this.maxFailedAttempts;
      this.state.senderRateLimits[limitKey] = {
        failedAttemptTimestamps: recentFailures,
        lockedUntilMs: lockedOut ? nowMs + this.lockoutDurationMs : 0,
      };
      await this.persist();

      if (lockedOut) {
        return {
          ok: false,
          code: "PAIRING_LOCKED_OUT",
          retryAfterMs: this.lockoutDurationMs,
          message: "Too many failed pairing attempts; sender has been locked out.",
        };
      }
      if (matchedRedeemed !== null) {
        return {
          ok: false,
          code: "PAIRING_ALREADY_USED",
          message: "Pairing code has already been redeemed.",
        };
      }
      if (matchedExpired !== null) {
        return {
          ok: false,
          code: "PAIRING_EXPIRED",
          message: "Pairing code has expired.",
        };
      }
      return {
        ok: false,
        code: "PAIRING_INVALID",
        message: "Invalid pairing code.",
      };
    });
  }

  async revokeChallenge(challengeId: string): Promise<boolean> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const target = this.state.challenges.find((item) => item.challengeId === challengeId);
      if (!target || target.status !== "pending") return false;
      target.status = "revoked";
      await this.persist();
      return true;
    });
  }

  async registerVerifiedOwner(input: {
    readonly channelId: ExternalChannelId;
    readonly channelKind: ExternalChannelKind;
    readonly senderId: string;
    readonly conversationId: string;
    readonly label?: string;
  }): Promise<ExternalChannelPairedOwner> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const pairedAt = new Date(this.now()).toISOString();
      const owner: ExternalChannelPairedOwner = {
        channelId: input.channelId,
        channelKind: input.channelKind,
        senderId: input.senderId,
        conversationId: input.conversationId,
        pairedAt,
        ...(input.label !== undefined ? { label: input.label } : {}),
      };
      const existingIndex = this.state.pairedOwners.findIndex(
        (item) =>
          item.channelId === input.channelId &&
          item.senderId === input.senderId &&
          item.conversationId === input.conversationId,
      );
      if (existingIndex >= 0) {
        this.state.pairedOwners[existingIndex] = owner;
      } else {
        this.state.pairedOwners.push(owner);
      }
      await this.persist();
      return owner;
    });
  }

  async unpairOwner(channelId: ExternalChannelId, senderId: string): Promise<boolean> {
    return this.runExclusive(async () => {
      await this.ensureLoaded();
      const before = this.state.pairedOwners.length;
      this.state.pairedOwners = this.state.pairedOwners.filter(
        (owner) => !(owner.channelId === channelId && owner.senderId === senderId),
      );
      if (this.state.pairedOwners.length === before) return false;
      await this.persist();
      return true;
    });
  }

  async isOwnerPaired(channelId: ExternalChannelId, senderId: string): Promise<boolean> {
    await this.ensureLoaded();
    return this.state.pairedOwners.some(
      (owner) => owner.channelId === channelId && owner.senderId === senderId,
    );
  }

  async isPairedOwnerConversation(
    channelId: ExternalChannelId,
    senderId: string,
    conversationId: string,
  ): Promise<boolean> {
    await this.ensureLoaded();
    return this.state.pairedOwners.some(
      (owner) =>
        owner.channelId === channelId &&
        owner.senderId === senderId &&
        owner.conversationId === conversationId,
    );
  }

  async hasActivePendingChallenge(channelId: ExternalChannelId): Promise<boolean> {
    await this.ensureLoaded();
    const nowMs = this.now();
    return this.state.challenges.some(
      (challenge) =>
        challenge.channelId === channelId &&
        challenge.status === "pending" &&
        challenge.expiresAtMs > nowMs,
    );
  }

  async countActiveChallenges(channelId: ExternalChannelId): Promise<number> {
    await this.ensureLoaded();
    const nowMs = this.now();
    return this.state.challenges.filter(
      (challenge) =>
        challenge.channelId === channelId &&
        challenge.status === "pending" &&
        challenge.expiresAtMs > nowMs,
    ).length;
  }

  async listChallenges(channelId?: ExternalChannelId): Promise<OwnerPairingChallenge[]> {
    await this.ensureLoaded();
    const nowMs = this.now();
    return this.state.challenges
      .filter((challenge) => channelId === undefined || challenge.channelId === channelId)
      .map((challenge) => toPublicChallenge(challenge, nowMs));
  }

  async listPairedOwners(channelId?: ExternalChannelId): Promise<ExternalChannelPairedOwner[]> {
    await this.ensureLoaded();
    const owners: ExternalChannelPairedOwner[] = [];
    for (const owner of this.state.pairedOwners) {
      if (channelId === undefined || owner.channelId === channelId) {
        owners.push({ ...owner });
      }
    }
    return owners;
  }
}
