import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ExternalChannelId } from "@qooqi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { supportsPosixPermissions } from "../privatePathPermissions.ts";
import { resolveExternalChannelsRootDir } from "./externalChannelPaths.ts";
import {
  OWNER_PAIRING_ALPHABET,
  OwnerPairingStore,
  extractPairingCodeAttempt,
  generateOwnerPairingCode,
} from "./ownerPairing.ts";

describe("OwnerPairingStore", () => {
  let tempHome: string;
  let rootDir: string;

  beforeEach(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-pairing-test-"));
    rootDir = resolveExternalChannelsRootDir(tempHome);
  });

  afterEach(async () => {
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("generates unambiguous 6-char CSPRNG codes and never stores plaintext codes on disk (0700/0600)", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 64; i += 1) {
      const code = generateOwnerPairingCode();
      expect(code).toHaveLength(6);
      for (const ch of code) {
        expect(OWNER_PAIRING_ALPHABET.includes(ch)).toBe(true);
      }
      seen.add(code);
    }
    expect(seen.size).toBeGreaterThan(60);

    const store = new OwnerPairingStore({ rootDir });
    const channelId = ExternalChannelId.makeUnsafe("tg-main");
    const issued = await store.issueChallenge({ channelId, channelKind: "telegram" });

    expect(issued.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(issued.status).toBe("pending");

    const diskPath = path.join(rootDir, "owner-pairing.json");
    const rawDisk = await fs.readFile(diskPath, "utf8");
    expect(rawDisk).not.toContain(issued.code);

    if (supportsPosixPermissions()) {
      const dirStat = await fs.stat(rootDir);
      const fileStat = await fs.stat(diskPath);
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    const listed = await store.listChallenges(channelId);
    expect(listed).toHaveLength(1);
    expect("code" in listed[0]!).toBe(false);
  });

  it("verifies in constant time, enforces single-use consumption even under concurrency, and persists owners", async () => {
    const channelId = ExternalChannelId.makeUnsafe("tg-main");
    const store = new OwnerPairingStore({ rootDir });
    const issued = await store.issueChallenge({ channelId, channelKind: "telegram" });

    // Concurrent redemption race: at most one attempt may succeed.
    const [r1, r2, r3] = await Promise.all([
      store.verifyAndRedeem({
        channelId,
        channelKind: "telegram",
        senderId: "owner-1",
        conversationId: "owner-1",
        code: issued.code.toLowerCase(),
      }),
      store.verifyAndRedeem({
        channelId,
        channelKind: "telegram",
        senderId: "attacker-2",
        conversationId: "attacker-2",
        code: issued.code,
      }),
      store.verifyAndRedeem({
        channelId,
        channelKind: "telegram",
        senderId: "attacker-3",
        conversationId: "attacker-3",
        code: issued.code,
      }),
    ]);

    const successes = [r1, r2, r3].filter((res) => res.ok);
    const replays = [r1, r2, r3].filter((res) => !res.ok && res.code === "PAIRING_ALREADY_USED");
    expect(successes).toHaveLength(1);
    expect(replays).toHaveLength(2);

    // Reloading from disk preserves paired owner and prevents re-use.
    const restarted = new OwnerPairingStore({ rootDir });
    const winner = successes[0]!;
    if (!winner.ok) throw new Error("Expected one successful pairing");
    expect(await restarted.isOwnerPaired(channelId, winner.owner.senderId)).toBe(true);

    const secondTry = await restarted.verifyAndRedeem({
      channelId,
      channelKind: "telegram",
      senderId: "someone-else",
      conversationId: "someone-else",
      code: issued.code,
    });
    expect(secondTry.ok).toBe(false);
    if (!secondTry.ok) {
      expect(secondTry.code).toBe("PAIRING_ALREADY_USED");
    }
  });

  it("rejects expired pairing codes strictly once TTL elapses", async () => {
    let nowMs = Date.parse("2026-12-13T23:00:00.000Z");
    const channelId = ExternalChannelId.makeUnsafe("tg-expire");
    const store = new OwnerPairingStore({ rootDir, now: () => nowMs });

    const issued = await store.issueChallenge({
      channelId,
      channelKind: "telegram",
      ttlMs: 60_000,
    });

    nowMs += 60_001;
    const result = await store.verifyAndRedeem({
      channelId,
      channelKind: "telegram",
      senderId: "owner-1",
      conversationId: "owner-1",
      code: issued.code,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("PAIRING_EXPIRED");
    }
    expect(await store.isOwnerPaired(channelId, "owner-1")).toBe(false);
  });

  it("enforces per-sender brute-force rate limit & lockout across restarts (rejecting even valid code while locked out)", async () => {
    let nowMs = Date.parse("2026-12-13T23:00:00.000Z");
    const channelId = ExternalChannelId.makeUnsafe("tg-brute");
    const store = new OwnerPairingStore({
      rootDir,
      now: () => nowMs,
      maxFailedAttempts: 3,
      lockoutDurationMs: 120_000,
    });

    const issued = await store.issueChallenge({ channelId, channelKind: "telegram" });

    // Attempts 1 and 2 fail as invalid; attempt 3 trips lockout.
    const a1 = await store.verifyAndRedeem({
      channelId,
      channelKind: "telegram",
      senderId: "brute-attacker",
      conversationId: "brute-attacker",
      code: "AAAAAA",
    });
    const a2 = await store.verifyAndRedeem({
      channelId,
      channelKind: "telegram",
      senderId: "brute-attacker",
      conversationId: "brute-attacker",
      code: "BBBBBB",
    });
    const a3 = await store.verifyAndRedeem({
      channelId,
      channelKind: "telegram",
      senderId: "brute-attacker",
      conversationId: "brute-attacker",
      code: "CCCCCC",
    });

    expect(a1.ok).toBe(false);
    expect(a2.ok).toBe(false);
    expect(a3.ok).toBe(false);
    if (!a3.ok) {
      expect(a3.code).toBe("PAIRING_LOCKED_OUT");
      expect(a3.retryAfterMs).toBe(120_000);
    }

    // Even after a restart, submitting the real valid code while locked out MUST fail!
    const restarted = new OwnerPairingStore({
      rootDir,
      now: () => nowMs,
      maxFailedAttempts: 3,
      lockoutDurationMs: 120_000,
    });
    const blockedValid = await restarted.verifyAndRedeem({
      channelId,
      channelKind: "telegram",
      senderId: "brute-attacker",
      conversationId: "brute-attacker",
      code: issued.code,
    });
    expect(blockedValid.ok).toBe(false);
    if (!blockedValid.ok) {
      expect(blockedValid.code).toBe("PAIRING_LOCKED_OUT");
    }

    // Lockout is strictly per-sender: the legitimate owner is unaffected.
    const legit = await restarted.verifyAndRedeem({
      channelId,
      channelKind: "telegram",
      senderId: "real-owner",
      conversationId: "real-owner",
      code: issued.code,
    });
    expect(legit.ok).toBe(true);
  });

  it("parses /pair commands and gated bare codes cleanly", () => {
    expect(extractPairingCodeAttempt("/pair K7M9NP", false)).toBe("K7M9NP");
    expect(extractPairingCodeAttempt("/pair@qooqibot wrong", false)).toBe("wrong");
    expect(extractPairingCodeAttempt("K7M9NP", false)).toBeNull();
    expect(extractPairingCodeAttempt("k7m9np", true)).toBe("K7M9NP");
    expect(extractPairingCodeAttempt("hello world", true)).toBeNull();
  });
});
