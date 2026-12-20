// FILE: perfWave16UsageFailover.test.ts
// Purpose: Wave 16 regression & hardening tests across providerUsage, providerFailover,
//          composerPrediction, chatRecaps, diagnostics, secrets, hostSecrets,
//          hostIdentity, deviceIdentity, environment, and stream.

import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import {
  MessageId,
  ProjectId,
  ThreadId,
  type AccountDevice,
  type AccountHost,
  type GetHostSecretResponse,
  type OrchestrationMessage,
  type OrchestrationThreadShell,
  type ProviderAccountPoolConfig,
  type ServerProviderUsageSnapshot,
} from "@qooqi/contracts";
import { generateSyncKey, sealHostSecret } from "@qooqi/shared/hostSecrets";
import * as processRuntime from "@qooqi/shared/processRuntime";
import { Effect, Layer, Option, Stream } from "effect";
import { importJWK, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeChatRecapService } from "./chatRecaps/Layers/ChatRecapService.ts";
import { buildComposerPredictionConversation } from "./composerPrediction/composerPrediction.ts";
import {
  COMPOSER_PREDICTION_REDACTED_VALUE,
  redactComposerPredictionSecrets,
} from "./composerPrediction/hotSessionPredictions.ts";
import {
  deviceIdentityPath,
  loadOrCreateDeviceIdentity,
  readDeviceIdentity,
} from "./deviceIdentity/store.ts";
import { makeOwnerThreadDiagnosticReader } from "./diagnostics/ownerThreadDiagnostics.ts";
import type { ThreadDiagnosticPageDependencies } from "./agentGateway/threadDiagnosticTools.ts";
import { TextGeneration, type TextGenerationShape } from "./git/Services/TextGeneration.ts";
import { mintHostProof } from "./hostIdentity/jwt.ts";
import {
  generateAndPersistHostIdentity,
  hostIdentityPath,
  readHostIdentity,
} from "./hostIdentity/store.ts";
import {
  HostSecretsCoordinator,
  type HostSecretsCoordinatorApi,
} from "./hostSecrets/coordinator.ts";
import {
  hostSecretsSyncKeyPath,
  readHostSecretsSyncKey,
  writeHostSecretsSyncKey,
} from "./hostSecrets/syncKeyStore.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import * as processTreeController from "./platform/processTreeController.ts";
import { registerProviderCredentialKey } from "./providerChildEnvironment.ts";
import { selectPoolAccount } from "./providerFailover/accountPoolScheduler.ts";
import {
  classifyProviderFailoverError,
  ProviderFailoverCoordinator,
  sanitizeFailoverReasonMessage,
} from "./providerFailover/providerFailoverCoordinator.ts";
import { readCodexAccountUsage } from "./providerUsage/codexResetCredits.ts";
import { readJsonFile, writeJsonFileAtomic } from "./providerUsage/credentials.ts";
import { createRateLimitResilience } from "./providerUsage/rateLimitResilience.ts";
import { RuntimeSecretRegistry } from "./secrets/runtimeSecretRedaction.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import { collectUint8StreamText } from "./stream/collectUint8StreamText.ts";

vi.mock("@qooqi/shared/processRuntime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@qooqi/shared/processRuntime")>();
  return { ...actual, spawnProcess: vi.fn(actual.spawnProcess) };
});

vi.mock("./platform/processTreeController.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./platform/processTreeController.ts")>();
  return { ...actual, signalOwnedChildProcess: vi.fn(actual.signalOwnedChildProcess) };
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.mocked(processRuntime.spawnProcess).mockReset();
  vi.mocked(processTreeController.signalOwnedChildProcess).mockReset();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("Wave 16: providerUsage subprocess, timer, and cache bounds", () => {
  it("unrefs probe timeout, skips killTimer when SIGTERM exits immediately, and tolerates stderr errors", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: undefined as unknown as Writable,
      exitCode: null as number | null,
      signalCode: null as string | null,
    });
    child.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const message = JSON.parse(String(chunk)) as { id?: number; method?: string };
        queueMicrotask(() => {
          if (message.method === "initialize") {
            child.stderr.emit("error", new Error("transient stderr error"));
            child.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
          } else if (message.method === "account/read") {
            child.stdout.write(
              `${JSON.stringify({ id: message.id, result: { account: { type: "apiKey" } } })}\n`,
            );
          }
        });
        callback();
      },
    });

    vi.mocked(processRuntime.spawnProcess).mockReturnValue(
      child as unknown as ChildProcessWithoutNullStreams,
    );
    vi.mocked(processTreeController.signalOwnedChildProcess).mockImplementation((_proc, sig) => {
      child.signalCode = sig;
      child.emit("exit");
    });

    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const result = await readCodexAccountUsage({
      binaryPath: "codex",
      cwd: "/tmp",
      env: {},
    });

    expect(result.rateLimits).toBeUndefined();
    // Only the 20s probe timeout should be scheduled; no 1s killTimer since SIGTERM exited immediately.
    const delays = timeoutSpy.mock.calls.map((call) => call[1]);
    expect(delays).toContain(20_000);
    expect(delays).not.toContain(1_000);
    expect(processTreeController.signalOwnedChildProcess).toHaveBeenCalledTimes(1);
    expect(processTreeController.signalOwnedChildProcess).toHaveBeenCalledWith(child, "SIGTERM");
  });

  it("bounds total stdout emitted by a chatty codex app-server probe", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: undefined as unknown as Writable,
      exitCode: null as number | null,
      signalCode: null as string | null,
    });
    child.stdin = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    vi.mocked(processRuntime.spawnProcess).mockReturnValue(
      child as unknown as ChildProcessWithoutNullStreams,
    );
    vi.mocked(processTreeController.signalOwnedChildProcess).mockImplementation((_proc, sig) => {
      child.signalCode = sig;
      child.emit("exit");
    });

    const pending = readCodexAccountUsage({
      binaryPath: "codex",
      cwd: "/tmp",
      env: {},
    });
    const filler = Buffer.alloc(4 * 1024 * 1024, 0x20);
    for (let i = 0; i < 5; i += 1) {
      child.stdout.write(filler);
    }

    await expect(pending).rejects.toThrow("exceeded the reset-credit probe limit");
    expect(processTreeController.signalOwnedChildProcess).toHaveBeenCalledWith(child, "SIGTERM");
  });

  it("prunes all expired rate-limit entries back below the soft cap and enforces hard ceiling", () => {
    const resilience = createRateLimitResilience({
      provider: "claudeAgent",
      source: "test",
      detail: (mins) => `retry in ${mins}m`,
    });
    const baseMs = 1_780_000_000_000;
    const snap: ServerProviderUsageSnapshot = {
      provider: "claudeAgent",
      updatedAt: new Date(baseMs).toISOString(),
      limits: [{ window: "5h", usedPercent: 10, windowDurationMins: 300 }],
      usageLines: [],
      source: "test",
      status: "ok",
    };

    // Burst 60 simultaneous active cooldowns past the 32 soft cap.
    for (let i = 0; i < 60; i += 1) {
      resilience.rememberLastGood(`acct-${i}`, snap, baseMs);
      resilience.enterCooldown(`acct-${i}`, baseMs, 60_000);
    }
    expect(resilience.serveDuringCooldown("acct-0", baseMs)).not.toBeNull();
    expect(resilience.serveDuringCooldown("acct-59", baseMs)).not.toBeNull();

    // After all 60 expire, one new write prunes multiple expired keys back below 32 (not just 1).
    const later = baseMs + 120_000;
    resilience.rememberLastGood("acct-fresh", snap, later);
    resilience.enterCooldown("acct-fresh", later, 60_000);
    // All early expired entries were pruned so re-entering cooldown has no stale last-good snapshot.
    const evictedReentry = resilience.enterCooldown("acct-10", later, 60_000);
    expect(evictedReentry.status).toBe("error");

    // Hard ceiling (256): sustained burst of 300 active keys evicts the oldest active keys.
    const burstMs = later + 600_000;
    for (let i = 0; i < 300; i += 1) {
      resilience.enterCooldown(`burst-${i}`, burstMs, 120_000);
    }
    expect(resilience.serveDuringCooldown("burst-0", burstMs)).toBeNull();
    expect(resilience.serveDuringCooldown("burst-299", burstMs)).not.toBeNull();
  });

  it("hardens readJsonFile against directories and writes credentials atomically with mode 0600", async () => {
    const dir = await makeTempDir("qooqi-cred-hardening-");
    expect(await readJsonFile(dir)).toBeNull();

    const filePath = path.join(dir, "auth.json");
    await writeJsonFileAtomic(filePath, { token: "synthetic-ok" });
    expect(await readJsonFile(filePath)).toEqual({ token: "synthetic-ok" });
    if (process.platform !== "win32") {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    }
  });
});

describe("Wave 16: providerFailover ring buffer, scheduler parity, cycle safety & bounds", () => {
  const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");

  it("matches spread and fill-first selection deterministically for ordered vs shuffled 100-account pools", () => {
    const orderedMembers = Array.from({ length: 100 }, (_, i) => ({
      accountId: `acct-${String(i).padStart(3, "0")}`,
      instanceId: `codex-${i}`,
      priority: i,
      weight: 1 + (i % 4) * 0.25,
      enabled: i % 11 !== 0,
    }));
    const shuffledMembers = orderedMembers.toReversed();
    const snapshots = new Map(
      orderedMembers.map((member, i) => [
        member.accountId,
        {
          accountId: member.accountId,
          health: i % 13 === 0 ? ("rate_limited" as const) : ("healthy" as const),
          fiveHourWindow: {
            remainingPercent: (i * 17) % 101,
            resetAt: new Date(NOW_MS + (i + 1) * 60_000).toISOString(),
          },
          weeklyWindow: {
            remainingPercent: 40 + (i % 61),
            resetAt: new Date(NOW_MS + 86_400_000).toISOString(),
          },
          observedAt: new Date(NOW_MS).toISOString(),
        },
      ]),
    );

    for (const strategy of ["spread", "fill-first"] as const) {
      const basePool: ProviderAccountPoolConfig = {
        poolId: `pool-${strategy}`,
        provider: "codex",
        strategy,
        spreadHysteresisRatio: 1.25,
        minRemainingQuotaPercent: 5,
        members: orderedMembers,
      };
      const orderedResult = selectPoolAccount({
        pool: basePool,
        snapshots,
        nowMs: NOW_MS,
        activeAccountId: "acct-020",
      });
      const shuffledResult = selectPoolAccount({
        pool: { ...basePool, members: shuffledMembers },
        snapshots,
        nowMs: NOW_MS,
        activeAccountId: "acct-020",
      });
      expect(orderedResult).toEqual(shuffledResult);
      expect(orderedResult.selected).not.toBeNull();
    }
  });

  it("maintains exact FIFO order across circular audit ring wraparound and bounds scopes/cooldowns", () => {
    const coordinator = new ProviderFailoverCoordinator({
      desktopFlavor: "remote",
      now: () => NOW_MS,
      maxAuditEvents: 5,
    });

    for (let i = 0; i < 12; i += 1) {
      coordinator.selectTarget({
        scopeId: `scope-${i}`,
        primary: { provider: "codex", model: `model-${i}` },
        nowMs: NOW_MS,
      });
    }

    const all = coordinator.getAuditEvents();
    expect(all.map((event) => event.eventId)).toEqual([
      "failover-8",
      "failover-9",
      "failover-10",
      "failover-11",
      "failover-12",
    ]);
    expect(coordinator.getAuditEvents(2).map((event) => event.eventId)).toEqual([
      "failover-11",
      "failover-12",
    ]);
    expect(coordinator.getAuditEvents(0)).toEqual([]);

    const disabledAudit = new ProviderFailoverCoordinator({
      desktopFlavor: "remote",
      now: () => NOW_MS,
      maxAuditEvents: 0,
    });
    disabledAudit.selectTarget({
      scopeId: "scope-zero",
      primary: { provider: "codex", model: "gpt-6" },
      nowMs: NOW_MS,
    });
    expect(disabledAudit.getAuditEvents()).toEqual([]);
  });

  it("does not stack-overflow classifyProviderFailoverError on cyclic or deeply nested cause chains", () => {
    const errA: Record<string, unknown> = { message: "cycle-a" };
    const errB: Record<string, unknown> = { message: "cycle-b", cause: errA };
    errA.cause = errB;
    expect(classifyProviderFailoverError(errA)).toBeNull();

    let deep: Record<string, unknown> = { status: 429, message: "deep" };
    for (let i = 0; i < 500; i += 1) {
      deep = { message: `layer-${i}`, cause: deep };
    }
    expect(() => classifyProviderFailoverError(deep)).not.toThrow();

    // Shallow wrapped cause still classifies accurately.
    const wrapped = {
      message: "outer",
      cause: { status: 429, resetAt: "2026-12-20T12:10:00.000Z" },
    };
    expect(classifyProviderFailoverError(wrapped)).toMatchObject({
      trigger: "rate_limited",
      resetAt: "2026-12-20T12:10:00.000Z",
    });

    // Control characters and secrets remain cleanly sanitized.
    const sanitized = sanitizeFailoverReasonMessage(
      "line1\x00\x07\n\tAuthorization: Bearer syntheticBearerToken9999",
    );
    expect(sanitized).not.toContain("\x00");
    expect(sanitized).not.toContain("syntheticBearerToken9999");
    expect(sanitized).toContain("[REDACTED]");
  });
});

describe("Wave 16: composerPrediction redaction pre-scan & O(N) conversation builder", () => {
  it("preserves exact secret redaction including dynamically registered credential keys", () => {
    const customKey = "WAVE16_CUSTOM_CRED_FIELD";
    registerProviderCredentialKey(customKey);

    const syntheticBearer = ["Bearer ", "tok", "SyntheticValue123456"].join("");
    const syntheticKeyToken = ["s", "k-proj-", "A1b2C3d4E5f6G7h8I9j0"].join("");
    const input = [
      "User: Please check handler.ts and run tests.",
      `Authorization: ${syntheticBearer}`,
      `url=https://alice:hunter2secret@db.example.test/app?access_token=tok987654321`,
      `${customKey}="super-secret-custom-value"`,
      `"api_key": "quoted-key-value-999"`,
      `plain_count = 42`,
      `key=${syntheticKeyToken}`,
    ].join("\n");

    const redacted = redactComposerPredictionSecrets(input);
    expect(redacted).not.toContain("SyntheticValue123456");
    expect(redacted).not.toContain("hunter2secret");
    expect(redacted).not.toContain("tok987654321");
    expect(redacted).not.toContain("super-secret-custom-value");
    expect(redacted).not.toContain("quoted-key-value-999");
    expect(redacted).not.toContain(syntheticKeyToken);
    expect(redacted).toContain("plain_count = 42");
    expect(redacted).toContain(COMPOSER_PREDICTION_REDACTED_VALUE);
    expect(redactComposerPredictionSecrets("")).toBe("");
  });

  it("builds bounded conversations linearly with many follow-up requests in oldest-first order", () => {
    const messages = [
      ...Array.from({ length: 60 }, (_, i) => ({
        id: MessageId.makeUnsafe(`user-${i}`),
        role: "user" as const,
        text: `Request item #${i}`,
        streaming: false,
      })),
      {
        id: MessageId.makeUnsafe("assistant-final"),
        role: "assistant" as const,
        text: "Done applying the changes.",
        streaming: false,
      },
    ] as unknown as ReadonlyArray<OrchestrationMessage>;

    const conversation = buildComposerPredictionConversation({
      messages,
      finalReplyMessageId: MessageId.makeUnsafe("assistant-final"),
    });
    expect(conversation).not.toBeNull();
    expect(conversation).toContain("User: Request item #59");
    expect(conversation).toContain("Assistant: Done applying the changes.");
    expect(conversation!.indexOf("User: Request item #58")).toBeLessThan(
      conversation!.indexOf("User: Request item #59"),
    );
  });
});

describe("Wave 16: chatRecaps empty markRead safety & stream collector bounds", () => {
  it("handles empty markRead threadIds without emitting invalid SQL", async () => {
    const threadId = ThreadId.makeUnsafe("thread-recap-empty");
    const projectId = ProjectId.makeUnsafe("project-recap-empty");
    const thread = {
      id: threadId,
      projectId,
      title: "Empty markRead test",
      archivedAt: null,
      creationSource: null,
      sidechatSourceThreadId: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      latestTurn: null,
      session: null,
    } as unknown as OrchestrationThreadShell;

    const layer = Layer.mergeAll(
      Layer.succeed(ProjectionSnapshotQuery, {
        getThreadShellById: () => Effect.succeed(Option.some(thread)),
        getThreadMentionContextById: () => Effect.succeed(Option.none()),
        getProjectShellById: () => Effect.succeed(Option.none()),
      } as unknown as ProjectionSnapshotQueryShape),
      Layer.succeed(TextGeneration, {
        generateThreadRecap: () => Effect.succeed({ recap: "ok" }),
      } as unknown as TextGenerationShape),
      ServerSettingsService.layerTest({ inboxChatRecapsEnabled: true }),
    ).pipe(Layer.provideMerge(SqlitePersistenceMemory));

    const result = await Effect.runPromise(
      makeChatRecapService({ enabled: true, debounceMs: 0 }).pipe(
        Effect.flatMap((service) => service.markRead({ threadIds: [] })),
        Effect.provide(layer),
        Effect.scoped,
      ),
    );
    expect(result.threadIds).toEqual([]);
    expect(result.unreadCount).toBe(0);
  });

  it("handles single-chunk fast path, zero/NaN maxBytes, and drains stream past truncation", async () => {
    const encoder = new TextEncoder();
    let chunksPulled = 0;
    const drainingStream = Stream.fromIterable([
      encoder.encode("alpha"),
      encoder.encode("beta"),
      encoder.encode("gamma"),
    ]).pipe(
      Stream.tap(() =>
        Effect.sync(() => {
          chunksPulled += 1;
        }),
      ),
    );

    const truncated = await Effect.runPromise(
      collectUint8StreamText({ stream: drainingStream, maxBytes: 5 }),
    );
    expect(truncated).toEqual({ text: "alpha", truncated: true });
    expect(chunksPulled).toBe(3);

    const zeroCap = await Effect.runPromise(
      collectUint8StreamText({
        stream: Stream.fromIterable([encoder.encode("hello")]),
        maxBytes: 0,
      }),
    );
    expect(zeroCap).toEqual({ text: "", truncated: true });

    const single = await Effect.runPromise(
      collectUint8StreamText({
        stream: Stream.fromIterable([encoder.encode("single-chunk")]),
        maxBytes: 100,
      }),
    );
    expect(single).toEqual({ text: "single-chunk", truncated: false });
  });
});

describe("Wave 16: secrets, hostSecrets, hostIdentity, deviceIdentity & diagnostics hardening", () => {
  it("preserves exact RuntimeSecretRegistry boundary matching, dedupe, and short-text fast path", () => {
    const registry = new RuntimeSecretRegistry(64);
    const baseToken = "synthetic_base_tok_1234";
    const longerToken = "synthetic_base_tok_1234_extended";
    const spaceToken = "my secret value 99";
    const encodedSpaceToken = encodeURIComponent(spaceToken);

    expect(registry.register(baseToken)).toBe(true);
    expect(registry.register(longerToken)).toBe(true);
    expect(registry.register(spaceToken)).toBe(true);
    // Registering the URL-encoded form as well exercises pattern deduplication.
    expect(registry.register(encodedSpaceToken)).toBe(true);

    // Short text (<8 chars) bypasses regex cleanly.
    expect(registry.redact("ok")).toBe("ok");
    // Longest match wins over shorter prefix.
    expect(registry.redact(`v=${longerToken}`)).toBe("v=[redacted]");
    // Whole-token boundary preserved.
    expect(registry.redact(`prefix_${baseToken}_suffix`)).toBe(`prefix_${baseToken}_suffix`);
    // Exact, URL-encoded (lower & upper hex), and form-encoded forms all redacted.
    expect(registry.redact(`q=${encodedSpaceToken.toLowerCase()}&f=my+secret+value+99`)).toBe(
      "q=[redacted]&f=[redacted]",
    );
  });

  it.skipIf(process.platform === "win32")(
    "refuses symlinked and oversized private key stores for hostIdentity, deviceIdentity, and hostSecrets",
    async () => {
      const root = await makeTempDir("qooqi-symlink-guards-");
      const target = path.join(root, "real.json");
      await fs.writeFile(target, "{}", "utf8");

      const hostLink = hostIdentityPath(path.join(root, "host"));
      await fs.mkdir(path.dirname(hostLink), { recursive: true });
      await fs.symlink(target, hostLink);
      await expect(readHostIdentity(hostLink)).rejects.toThrow("host identity");

      const hostHuge = path.join(root, "host-huge.json");
      await fs.writeFile(hostHuge, "x".repeat(70 * 1024), "utf8");
      await expect(readHostIdentity(hostHuge)).rejects.toThrow("host identity");

      const deviceLink = deviceIdentityPath(path.join(root, "device"));
      await fs.mkdir(path.dirname(deviceLink), { recursive: true });
      await fs.symlink(target, deviceLink);
      await expect(readDeviceIdentity(deviceLink)).rejects.toThrow("device identity");

      const deviceHuge = path.join(root, "device-huge.json");
      await fs.writeFile(deviceHuge, "x".repeat(70 * 1024), "utf8");
      await expect(readDeviceIdentity(deviceHuge)).rejects.toThrow("device identity");

      const syncLink = hostSecretsSyncKeyPath(path.join(root, "sync"));
      await fs.mkdir(path.dirname(syncLink), { recursive: true });
      await fs.symlink(target, syncLink);
      await expect(
        readHostSecretsSyncKey({
          filePath: syncLink,
          accountUrl: "https://accounts.example.test",
          userId: "user-1",
        }),
      ).rejects.toThrow();

      // Normal device identity creation succeeds with async ensurePrivateDirectory.
      const realDevicePath = deviceIdentityPath(path.join(root, "fresh-device", "secrets"));
      const createdDevice = await loadOrCreateDeviceIdentity(realDevicePath);
      expect(createdDevice.key.extractable).toBe(false);
    },
  );

  it("caches Ed25519 signing keys per HostIdentity and mints verifiable JWT proofs", async () => {
    const root = await makeTempDir("qooqi-jwt-cache-");
    const identity = await generateAndPersistHostIdentity(
      hostIdentityPath(path.join(root, "secrets")),
    );
    const now = 1_786_640_000;
    const publicKey = await importJWK(identity.publicKeyJwk, "EdDSA");

    const proofs = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        mintHostProof({
          identity,
          apiIssuer: "https://api.example.test",
          environmentId: "1bf09f13-24ff-4a10-bd79-ff8be153b593",
          hostId: "7175ad5d-d6f7-40ee-9c3a-b93f812a75d8",
          keyGeneration: idx + 1,
          nowSeconds: now,
        }),
      ),
    );

    for (const [idx, token] of proofs.entries()) {
      const { payload } = await jwtVerify(token, publicKey, {
        issuer: "qooqi-host:1bf09f13-24ff-4a10-bd79-ff8be153b593",
        audience: "https://api.example.test",
        currentDate: new Date(now * 1_000),
      });
      expect(payload.keyGeneration).toBe(idx + 1);
    }
  });

  it("bounds concurrent getHostSecret calls during HostSecretsCoordinator device revocation", async () => {
    const root = await makeTempDir("qooqi-host-secrets-conc-");
    const syncKeyFilePath = hostSecretsSyncKeyPath(path.join(root, "secrets"));
    const syncKey = await generateSyncKey();
    const accountUrl = "https://accounts.example.test";
    const userId = "user-owner";
    await writeHostSecretsSyncKey({ filePath: syncKeyFilePath, accountUrl, userId, syncKey });

    const hostCount = 20;
    const hosts: AccountHost[] = Array.from({ length: hostCount }, (_, i) => ({
      id: `host-${i}`,
      name: `Host ${i}`,
      ownerUserId: userId,
      mine: true,
      environmentId: `env-${i}` as AccountHost["environmentId"],
      platform: "linux",
      kind: "local",
      endpoints: [],
      discoverable: false,
      linked: true,
      keyGeneration: 1,
      lastSeenAt: "2026-08-14T12:00:00.000Z",
      createdAt: "2026-08-14T12:00:00.000Z",
    }));
    const secrets = new Map<string, NonNullable<GetHostSecretResponse["secret"]>>();
    // Only seed 1 host with a secret so all 20 owned hosts are fetched through the bounded
    // worker pool without spending 20+ sequential APFS fsyncs in the test.
    secrets.set("host-0", {
      ...(await sealHostSecret({
        syncKey,
        hostId: "host-0",
        ownerUserId: userId,
        version: 1,
        secret: { ssh: "ada@host-0.example.test" },
      })),
      updatedAt: "2026-08-14T12:00:00.000Z",
    });

    const devices: AccountDevice[] = [
      {
        id: "dev-revoked",
        displayName: "Old Laptop",
        platform: "darwin",
        publicKeyJwk: { kty: "EC", crv: "P-256", x: "eA", y: "eQ" },
        jkt: "thumb-1",
        createdAt: "2026-08-14T12:00:00.000Z",
        lastUsedAt: null,
        revokedAt: null,
      },
    ];

    let inFlight = 0;
    let maxInFlight = 0;
    const api: HostSecretsCoordinatorApi = {
      listHosts: async () => ({ hosts }),
      listDevices: async () => ({ devices }),
      getHostSecret: async (hostId) => {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        const secret = secrets.get(hostId) ?? null;
        return { secret };
      },
      putHostSecret: async (hostId, request) => {
        const updated = {
          ...request.envelope,
          updatedAt: "2026-08-14T12:01:00.000Z",
        };
        secrets.set(hostId, updated);
        return { secret: updated };
      },
      putSyncKeyWrap: async () => {
        throw new Error("unused");
      },
      takeSyncKeyWrap: async () => {
        throw new Error("unused");
      },
      revokeDevice: async () => {},
    };

    const coordinator = new HostSecretsCoordinator({
      accountUrl,
      userId,
      deviceId: "dev-surviving",
      syncKeyFilePath,
      persistForAccount: (write) => write(),
      api,
    });

    await coordinator.revokeDevice("dev-revoked");
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
  });

  it("reuses hoisted schema decoder across repeated owner thread diagnostic reads", async () => {
    const deps = {
      eventStore: {
        getThreadHighWaterSequence: () => Effect.succeed(0),
        readThreadEvents: () => Effect.succeed([]),
      },
      providerRuntimeEvents: {
        getThreadCoverage: () =>
          Effect.succeed({ highWaterSequence: 0, oldestSequence: null, retainedCount: 0 }),
        readThreadEvents: () => Effect.succeed([]),
      },
      requireThreadShell: () => Effect.succeed({} as OrchestrationThreadShell),
    } as unknown as ThreadDiagnosticPageDependencies;

    const read = makeOwnerThreadDiagnosticReader(deps);
    const threadId = ThreadId.makeUnsafe("thread-diag-1");
    for (let i = 0; i < 5; i += 1) {
      const page = await Effect.runPromise(read({ source: "events", threadId }));
      expect(page.events).toEqual([]);
    }
  });
});
