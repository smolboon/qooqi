import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AutomationId,
  DEFAULT_PROJECT_AGENT_LIMITS,
  DPOP_JWT_TYP,
  EventId,
  GRANT_JWT_TYP,
  HOST_CONNECT_SCOPE,
  JWT_CLOCK_TOLERANCE_SECONDS,
  MessageId,
  MINT_REQUEST_JWT_TYP,
  ProjectId,
  ProjectInboxEventId,
  QOOQI_DEVICE_ISSUER,
  QOOQI_RELAY_AUDIENCE,
  QOOQI_SESSION_AUDIENCE,
  SESSION_CREDENTIAL_JWT_TYP,
  ThreadId,
  TurnId,
} from "@qooqi/contracts";
import { Effect, Layer, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";

import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore.ts";
import { SessionCredentialServiceLive } from "./auth/Layers/SessionCredentialService.ts";
import { isTrustedLocalServerToken } from "./auth/remoteAccess.ts";
import { ServerSecretStore } from "./auth/Services/ServerSecretStore.ts";
import { SessionCredentialService } from "./auth/Services/SessionCredentialService.ts";
import { timingSafeEqualBase64Url, timingSafeEqualUtf8 } from "./auth/utils.ts";
import { ServerConfig } from "./config.ts";
import { verifySessionCredential } from "./hostAuth/credential.ts";
import { HostGrantVerifier } from "./hostAuth/grantVerifier.ts";
import { HostMintService } from "./hostAuth/mintService.ts";
import { JwtReplayCache } from "./hostAuth/replayCache.ts";
import { loadJose } from "./lazyJose.ts";
import {
  acquireDatabaseLifecycleLock,
  DatabaseLifecycleLockedError,
} from "./persistence/DatabaseLifecycleLock.ts";
import {
  isPersistenceError,
  PersistenceDecodeError,
  PersistenceSqlError,
  ProjectionStateIncompleteError,
} from "./persistence/Errors.ts";
import { AutomationRepositoryLive } from "./persistence/Layers/AutomationRepository.ts";
import { MateRepositoryLive } from "./persistence/Layers/MateRepository.ts";
import { ProjectAgentRepositoryLive } from "./persistence/Layers/ProjectAgentRepository.ts";
import { ProjectionThreadMessageRepositoryLive } from "./persistence/Layers/ProjectionThreadMessages.ts";
import { ProviderRuntimeEventRepositoryLive } from "./persistence/Layers/ProviderRuntimeEvents.ts";
import { ProviderSessionRuntimeRepositoryLive } from "./persistence/Layers/ProviderSessionRuntime.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { encodeMessageTextFallback } from "./persistence/messageTextChunks.ts";
import { truncateUtf8ToBytes } from "./persistence/Layers/ProviderRuntimeEvents.ts";
import { AutomationRepository } from "./persistence/Services/AutomationRepository.ts";
import { MateRepository } from "./persistence/Services/MateRepository.ts";
import { ProjectAgentRepository } from "./persistence/Services/ProjectAgentRepository.ts";
import { ProjectionThreadMessageRepository } from "./persistence/Services/ProjectionThreadMessages.ts";
import {
  PROVIDER_RUNTIME_INGESTION_CONSUMER,
  ProviderRuntimeEventRepository,
} from "./persistence/Services/ProviderRuntimeEvents.ts";
import { ProviderSessionRuntimeRepository } from "./persistence/Services/ProviderSessionRuntime.ts";
import {
  createPowerShellProcessSnapshotWorker,
  parseWindowsProcessSnapshotLine,
} from "./platform/windowsProcessSnapshot.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function measureMedianMs(fn: () => void | Promise<void>, runs = 5): Promise<number> {
  await fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    await fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

describe("Wave 17 persistence/auth/platform hardening", () => {
  it("enforces bounded capacity and lazy expiry reclamation on JwtReplayCache", () => {
    const cache = new JwtReplayCache({ maxEntries: 4 });
    const now = 1_800_000_000;

    cache.consume("jti-1", now + 10, now);
    cache.consume("jti-2", now + 10, now);
    cache.consume("jti-3", now + 10, now);
    cache.consume("jti-4", now + 10, now);
    expect(cache.size).toBe(4);

    expect(() => cache.consume("jti-1", now + 10, now)).toThrow("JWT jti has already been used");
    expect(() => cache.consume("jti-5", now + 10, now)).toThrow(
      "JWT replay cache capacity exceeded",
    );
    expect(cache.size).toBe(4);

    // Once entries pass exp + JWT_CLOCK_TOLERANCE_SECONDS, the cache reclaims
    // them on capacity pressure and accepts fresh JTIs.
    const afterExpiry = now + 10 + JWT_CLOCK_TOLERANCE_SECONDS + 1;
    cache.consume("jti-5", afterExpiry + 100, afterExpiry);
    expect(cache.size).toBe(1);
    cache.consume("jti-1", afterExpiry + 100, afterExpiry);
    expect(cache.size).toBe(2);
  });

  it("hardens timing-safe token comparisons against non-canonical base64url and length mismatches", () => {
    expect(timingSafeEqualBase64Url("AAAA", "AAAA")).toBe(true);
    expect(timingSafeEqualBase64Url("AAAA", "AAAA!")).toBe(false);
    expect(timingSafeEqualBase64Url("AAAA", "AAAA=")).toBe(false);
    expect(timingSafeEqualBase64Url("AAAA", "AAAB")).toBe(false);

    expect(timingSafeEqualUtf8("secret-token-value", "secret-token-value")).toBe(true);
    expect(timingSafeEqualUtf8("secret-token-value", "secret-token-valu")).toBe(false);
    expect(timingSafeEqualUtf8("secret-token-value", "different-length-secret")).toBe(false);

    expect(
      isTrustedLocalServerToken(
        { authToken: "tok-abc", host: "127.0.0.1", publicUrl: undefined },
        "tok-abc",
      ),
    ).toBe(true);
    expect(
      isTrustedLocalServerToken(
        { authToken: "tok-abc", host: "127.0.0.1", publicUrl: undefined },
        "tok-abd",
      ),
    ).toBe(false);
    expect(
      isTrustedLocalServerToken(
        { authToken: "tok-abc", host: "127.0.0.1", publicUrl: undefined },
        undefined,
      ),
    ).toBe(false);
    expect(
      isTrustedLocalServerToken(
        { authToken: undefined, host: "127.0.0.1", publicUrl: undefined },
        "tok-abc",
      ),
    ).toBe(false);
  });

  it("rejects malformed multi-dot session and websocket tokens", async () => {
    const layer = SessionCredentialServiceLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
      Layer.provide(ServerSecretStoreLive),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "qooqi-w17-session-test-",
        }),
      ),
      Layer.provide(NodeServices.layer),
    );

    await Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        method: "bearer-session-token",
        role: "owner",
        client: { deviceType: "desktop" },
      });
      const valid = yield* sessions.verify(issued.token);
      expect(valid.sessionId).toBe(issued.sessionId);

      const tampered = yield* sessions.verify(`${issued.token}.extra`).pipe(Effect.flip);
      expect(tampered._tag).toBe("SessionCredentialError");

      const wsTicket = yield* sessions.issueWebSocketToken(valid.sessionId);
      const tamperedWs = yield* sessions
        .verifyWebSocketToken(`${wsTicket.token}.extra`)
        .pipe(Effect.flip);
      expect(tamperedWs._tag).toBe("SessionCredentialError");
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.runPromise);
  });

  it("hardens ServerSecretStore against symlinks, oversized files, and concurrent creation races", async () => {
    const configLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "qooqi-w17-secret-test-",
    });
    const storeLayer = ServerSecretStoreLive.pipe(
      Layer.provideMerge(configLayer),
      Layer.provide(NodeServices.layer),
    );

    await Effect.gen(function* () {
      const store = yield* ServerSecretStore;
      const config = yield* ServerConfig;

      // Concurrent getOrCreateRandom must converge on one winning secret without clobbering.
      const created = yield* Effect.all(
        Array.from({ length: 8 }, () => store.getOrCreateRandom("race-secret", 32)),
        { concurrency: "unbounded" },
      );
      const firstHex = Buffer.from(created[0]!).toString("hex");
      for (const secret of created) {
        expect(Buffer.from(secret).toString("hex")).toBe(firstHex);
      }

      // Oversized secret files must be rejected without reading unbounded memory.
      const oversizedPath = path.join(config.secretsDir, "oversized.bin");
      yield* Effect.promise(() => fs.writeFile(oversizedPath, Buffer.alloc(1024 * 1024 + 16, 1)));
      const oversizedErr = yield* store.get("oversized").pipe(Effect.flip);
      expect(oversizedErr._tag).toBe("SecretStoreError");

      // Symlinked secret files must be rejected via O_NOFOLLOW + lstat.
      if (process.platform !== "win32") {
        const outsideDir = yield* Effect.promise(() => makeTempDir("qooqi-w17-outside-"));
        const outsideTarget = path.join(outsideDir, "target.bin");
        yield* Effect.promise(() => fs.writeFile(outsideTarget, Buffer.from("secret-outside")));
        const symlinkPath = path.join(config.secretsDir, "linked.bin");
        yield* Effect.promise(() => fs.symlink(outsideTarget, symlinkPath));
        const symlinkErr = yield* store.get("linked").pipe(Effect.flip);
        expect(symlinkErr._tag).toBe("SecretStoreError");
      }
    }).pipe(Effect.provide(storeLayer), Effect.scoped, Effect.runPromise);
  });

  it("verifies HostMintService cached signing key and HostGrantVerifier cached JWKS", async () => {
    const hostKeys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const deviceKeys = generateKeyPairSync("ed25519");
    const apiKeys = generateKeyPairSync("ed25519");
    const { SignJWT, calculateJwkThumbprint } = await loadJose();

    const rawDeviceJwk = deviceKeys.publicKey.export({ format: "jwk" });
    const deviceJwk = { kty: "OKP" as const, crv: "Ed25519" as const, x: rawDeviceJwk.x! };
    const deviceJkt = await calculateJwkThumbprint(deviceJwk, "sha256");
    const now = Math.floor(Date.now() / 1_000);
    const hostId = randomUUID();

    const apiPubJwk = {
      ...apiKeys.publicKey.export({ format: "jwk" }),
      kid: "k1",
      alg: "EdDSA",
      use: "sig",
    };
    const jwks = { keys: [apiPubJwk] } as never;
    const grantVerifier = new HostGrantVerifier({
      apiIssuer: "https://api.qooqi.si",
      environmentId: "env-1",
      hostId,
      ownerUserId: "user-1",
      getApiJwks: async () => jwks,
      nowSeconds: () => now,
    });
    const mintService = new HostMintService({
      apiIssuer: "https://api.qooqi.si",
      environmentId: "env-1",
      hostId,
      ownerUserId: "user-1",
      getApiJwks: async () => jwks,
      nowSeconds: () => now,
      identity: {
        publicKeyPem: hostKeys.publicKey,
        privateKeyPem: hostKeys.privateKey,
      } as never,
      keyGeneration: 1,
      authorizeDevice: async () => 1,
      grants: grantVerifier,
    });

    const mintRequest = async () => {
      const grant = await new SignJWT({
        hostId,
        environmentId: "env-1",
        cnf: { jkt: deviceJkt },
        scope: [HOST_CONNECT_SCOPE],
      })
        .setProtectedHeader({ alg: "EdDSA", typ: GRANT_JWT_TYP, kid: "k1" })
        .setIssuer("https://api.qooqi.si")
        .setAudience(QOOQI_RELAY_AUDIENCE)
        .setSubject("user-1")
        .setIssuedAt(now)
        .setExpirationTime(now + 60)
        .setJti(randomUUID())
        .sign(apiKeys.privateKey);
      return new SignJWT({
        grant,
        publicKeyJwk: deviceJwk,
      })
        .setProtectedHeader({ alg: "EdDSA", typ: MINT_REQUEST_JWT_TYP })
        .setIssuer(QOOQI_DEVICE_ISSUER)
        .setAudience("qooqi-host:env-1")
        .setSubject("user-1")
        .setIssuedAt(now)
        .setExpirationTime(now + 60)
        .setJti(randomUUID())
        .sign(deviceKeys.privateKey);
    };

    const first = await mintService.mint(await mintRequest());
    const second = await mintService.mint(await mintRequest());

    expect(first.credential).not.toBe(second.credential);

    const ath = createHash("sha256").update(second.credential).digest("base64url");
    const dpop = await new SignJWT({ htu: "https://host.example/rpc", htm: "POST", ath })
      .setProtectedHeader({ alg: "EdDSA", typ: DPOP_JWT_TYP, jwk: deviceJwk })
      .setIssuedAt(now)
      .setJti(randomUUID())
      .sign(deviceKeys.privateKey);

    const verified = await verifySessionCredential({
      credential: second.credential,
      dpop,
      identity: {
        publicKeyPem: hostKeys.publicKey,
        privateKeyPem: hostKeys.privateKey,
      } as never,
      environmentId: "env-1",
      keyGeneration: 1,
      expectedHtu: "https://host.example/rpc",
      expectedHtm: "POST",
      nowSeconds: now,
    });
    expect(verified.deviceJkt).toBe(deviceJkt);

    // Tampered ath must fail verification.
    const badDpop = await new SignJWT({
      htu: "https://host.example/rpc",
      htm: "POST",
      ath: `${ath.slice(0, -1)}${ath.endsWith("A") ? "B" : "A"}`,
    })
      .setProtectedHeader({ alg: "EdDSA", typ: DPOP_JWT_TYP, jwk: deviceJwk })
      .setIssuedAt(now)
      .setJti(randomUUID())
      .sign(deviceKeys.privateKey);
    await expect(
      verifySessionCredential({
        credential: second.credential,
        dpop: badDpop,
        identity: {
          publicKeyPem: hostKeys.publicKey,
          privateKeyPem: hostKeys.privateKey,
        } as never,
        environmentId: "env-1",
        keyGeneration: 1,
        expectedHtu: "https://host.example/rpc",
        expectedHtm: "POST",
        nowSeconds: now,
      }),
    ).rejects.toThrow();
  });

  it("matches exact semantics for isPersistenceError, encodeMessageTextFallback, and truncateUtf8ToBytes", () => {
    expect(isPersistenceError(new PersistenceSqlError({ operation: "op", detail: "d" }))).toBe(
      true,
    );
    expect(isPersistenceError(new PersistenceDecodeError({ operation: "op", issue: "i" }))).toBe(
      true,
    );
    expect(
      isPersistenceError(
        new ProjectionStateIncompleteError({ missingProjectors: ["a"], knownProjectors: [] }),
      ),
    ).toBe(true);
    expect(isPersistenceError({ _tag: "PersistenceSqlError", operation: "op", detail: "d" })).toBe(
      false,
    );
    expect(isPersistenceError(new Error("boom"))).toBe(false);
    expect(isPersistenceError(null)).toBe(false);

    expect(encodeMessageTextFallback("plain ascii")).toBeNull();
    expect(encodeMessageTextFallback("valid emoji 🚀✅ and CJK 日本語")).toBeNull();
    expect(encodeMessageTextFallback("has \u0000 nul")).toBe(JSON.stringify("has \u0000 nul"));
    expect(encodeMessageTextFallback("lone high \uD800")).toBe(JSON.stringify("lone high \uD800"));
    expect(encodeMessageTextFallback("lone low \uDC00")).toBe(JSON.stringify("lone low \uDC00"));
    expect(encodeMessageTextFallback("reversed \uDC00\uD800")).toBe(
      JSON.stringify("reversed \uDC00\uD800"),
    );

    expect(truncateUtf8ToBytes("hello", 0)).toBe("");
    expect(truncateUtf8ToBytes("hello", -1)).toBe("");
    expect(truncateUtf8ToBytes("hello", 100)).toBe("hello");
    expect(truncateUtf8ToBytes("a🚀b", 4)).toBe("a");
    expect(truncateUtf8ToBytes("a🚀b", 5)).toBe("a🚀");
  });

  it("rejects oversized DatabaseLifecycleLock owner metadata cleanly", async () => {
    const dir = await makeTempDir("qooqi-w17-lock-");
    const dbPath = path.join(dir, "state.sqlite");
    const lockPath = `${dbPath}.lifecycle-lock`;
    await fs.mkdir(lockPath, { mode: 0o700 });
    await fs.writeFile(path.join(lockPath, "owner.json"), "x".repeat(70 * 1024), {
      encoding: "utf8",
      mode: 0o600,
    });

    const err = await Effect.runPromise(acquireDatabaseLifecycleLock(dbPath).pipe(Effect.flip));
    expect(err).toBeInstanceOf(DatabaseLifecycleLockedError);
    expect((err as Error).message).toContain("exceeds size limit");
  });

  it("preserves exact repository contracts across Automation, ProjectAgent, ProviderRuntime, ProjectionThreadMessages, and Mate", async () => {
    const layer = Layer.mergeAll(
      AutomationRepositoryLive,
      ProjectAgentRepositoryLive,
      ProviderSessionRuntimeRepositoryLive,
      ProviderRuntimeEventRepositoryLive,
      ProjectionThreadMessageRepositoryLive,
      MateRepositoryLive,
    ).pipe(Layer.provideMerge(SqlitePersistenceMemory));

    await Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const automation = yield* AutomationRepository;
      const projectAgent = yield* ProjectAgentRepository;
      const runtimeRepo = yield* ProviderSessionRuntimeRepository;
      const runtimeEvents = yield* ProviderRuntimeEventRepository;
      const messages = yield* ProjectionThreadMessageRepository;
      const mates = yield* MateRepository;

      // Empty summaries short-circuits cleanly.
      expect(yield* projectAgent.listSummaries()).toEqual([]);

      // Empty thread message queries short-circuit cleanly.
      const missingThread = ThreadId.makeUnsafe("missing-thread");
      expect(yield* messages.listByThreadId({ threadId: missingThread })).toEqual([]);
      expect(
        Option.isNone(
          yield* messages.getByThreadAndMessageId({
            threadId: missingThread,
            messageId: MessageId.makeUnsafe("missing-msg"),
          }),
        ),
      ).toBe(true);

      // Automation ungated definition omits watchGate, providerOptions, stopOnError.
      const projectId = ProjectId.makeUnsafe("proj-contract-1");
      const autoId = AutomationId.makeUnsafe("auto-contract-1");
      yield* automation.createDefinition({
        id: autoId,
        input: {
          projectId,
          name: "Contract check",
          prompt: "Verify",
          schedule: { type: "manual" },
          modelSelection: { provider: "codex", model: "gpt-5.4" },
        },
        now: "2026-01-01T00:00:00.000Z",
      });
      const loadedDef = Option.getOrThrow(yield* automation.getDefinitionById({ id: autoId }));
      expect("watchGate" in loadedDef).toBe(false);
      expect("watchGateState" in loadedDef).toBe(false);
      expect("providerOptions" in loadedDef).toBe(false);
      expect("stopOnError" in loadedDef).toBe(false);

      // markRunResultPreservingTriage preserves archivedAt/unread and handles null legacy unread.
      const run = yield* automation.createRun({
        id: "run-contract-1" as never,
        automationId: autoId,
        projectId,
        threadId: null,
        trigger: { type: "manual" },
        scheduledFor: "2026-01-01T00:00:00.000Z",
        permissionSnapshot: {
          provider: "codex",
          modelSelection: { provider: "codex", model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          worktreeMode: "worktree",
          allowedCapabilities: ["send-turn"],
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        now: "2026-01-01T00:00:00.000Z",
      });
      yield* automation.markRunResult({
        id: run.id,
        result: {
          outcome: "findings",
          summary: "Initial",
          unread: false,
          archivedAt: "2026-01-01T00:05:00.000Z",
        },
        updatedAt: "2026-01-01T00:05:00.000Z",
      });
      const updatedRun = yield* automation.markRunResultPreservingTriage({
        id: run.id,
        result: {
          outcome: "changed-files",
          summary: "Updated",
          unread: true,
          archivedAt: null,
        },
        updatedAt: "2026-01-01T00:06:00.000Z",
      });
      expect(updatedRun.result?.summary).toBe("Updated");
      expect(updatedRun.result?.unread).toBe(false);
      expect(updatedRun.result?.archivedAt).toBe("2026-01-01T00:05:00.000Z");

      // ProviderSessionRuntime single-pass decode preserves JSON fields.
      const rtThread = ThreadId.makeUnsafe("rt-contract-1");
      yield* runtimeRepo.upsert({
        threadId: rtThread,
        providerName: "codex",
        providerInstanceId: null,
        adapterKey: "codex",
        runtimeMode: "approval-required",
        status: "running",
        lifecycleGeneration: "gen-1",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        resumeCursor: { cursor: 42 },
        runtimePayload: { nested: ["a", "b"] },
      });
      const rtLoaded = Option.getOrThrow(yield* runtimeRepo.getByThreadId({ threadId: rtThread }));
      expect(rtLoaded.resumeCursor).toEqual({ cursor: 42 });
      expect(rtLoaded.runtimePayload).toEqual({ nested: ["a", "b"] });

      // ProviderRuntimeEvents advanceConsumerCursor enforces contiguity across sequence gaps.
      yield* sql`INSERT OR IGNORE INTO provider_runtime_event_consumers (consumer_name, last_acked_sequence, created_at, updated_at) VALUES (${PROVIDER_RUNTIME_INGESTION_CONSUMER}, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
      const ev1 = yield* runtimeEvents.append({
        type: "content.delta",
        eventId: EventId.makeUnsafe("contract-ev-1"),
        provider: "codex",
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: rtThread,
        turnId: TurnId.makeUnsafe("turn-1"),
        payload: { streamKind: "assistant_text", delta: "a" },
      });
      const ev2 = yield* runtimeEvents.append({
        type: "content.delta",
        eventId: EventId.makeUnsafe("contract-ev-2"),
        provider: "codex",
        createdAt: "2026-01-01T00:00:01.000Z",
        threadId: rtThread,
        turnId: TurnId.makeUnsafe("turn-1"),
        payload: { streamKind: "assistant_text", delta: "b" },
      });
      // Out-of-order jump over ev1 must return false.
      expect(
        yield* runtimeEvents.advanceConsumerCursor({
          consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
          eventSequence: ev2.sequence,
          updatedAt: "2026-01-01T00:00:01.000Z",
        }),
      ).toBe(false);
      expect(
        yield* runtimeEvents.advanceConsumerCursor({
          consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
          eventSequence: ev1.sequence,
          updatedAt: "2026-01-01T00:00:01.000Z",
        }),
      ).toBe(true);
      expect(
        yield* runtimeEvents.advanceConsumerCursor({
          consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
          eventSequence: ev2.sequence,
          updatedAt: "2026-01-01T00:00:02.000Z",
        }),
      ).toBe(true);

      // ProjectAgentRepository turns malformed JSON column into typed PersistenceDecodeError.
      yield* sql`
        INSERT INTO project_agent_documents (
          revision_id, project_id, logical_path, revision, content, content_hash,
          author_kind, author_thread_id, sources_json, created_at
        ) VALUES (
          'rev-corrupt', ${projectId}, 'notes/bad.md', 1, 'body', 'hash',
          'coordinator', NULL, '{not-json', '2026-01-01T00:00:00.000Z'
        )
      `;
      const docErr = yield* projectAgent
        .readDocumentRevision({ projectId, logicalPath: "notes/bad.md" })
        .pipe(Effect.flip);
      expect(docErr._tag).toBe("PersistenceDecodeError");

      // MateRepository decodes mascot directly without JSON round-trip.
      yield* mates.upsertProfile({
        projectId,
        kind: "mate",
        role: "Triage Bot",
        mascot: { shape: "star", color: "#2fb36b" },
        scope: { projects: "all", paths: [] },
        autonomy: "ask",
        pinnedSkills: [],
        pinned: false,
        revision: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      const fetchedMate = yield* mates.getProfile(projectId);
      expect(fetchedMate?.mascot).toEqual({ shape: "star", color: "#2fb36b" });
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.runPromise);
  });

  it("hardens PowerShellProcessSnapshotWorker parsing and bounds newline-free oversized stdout", async () => {
    const encodedCmd = Buffer.from("node.exe --worker", "utf8").toString("base64");
    expect(parseWindowsProcessSnapshotLine(`0\t0\t\t${encodedCmd}`)).toEqual({
      pid: 0,
      ppid: 0,
      command: "node.exe --worker",
    });
    expect(parseWindowsProcessSnapshotLine(`\t\t\t${encodedCmd}`)).toBeNull();
    expect(parseWindowsProcessSnapshotLine(`1\t2\ta\tb\t${encodedCmd}`)).toBeNull();

    // Split chunks with CRLF must parse cleanly.
    const stdout1 = new PassThrough();
    const stderr1 = new PassThrough();
    const stdin1 = new PassThrough();
    const child1 = Object.assign(new EventEmitter(), {
      stdout: stdout1,
      stderr: stderr1,
      stdin: stdin1,
      kill: () => true,
    });
    stdin1.on("data", () => {
      stdout1.write("@snapshot\r\n12\t1\t20260101");
      stdout1.write(`000000.000000+000\t${encodedCmd}\r\n@end\r\n`);
    });
    const worker1 = createPowerShellProcessSnapshotWorker({
      spawnProcess: () => child1 as never,
    });
    const snap = await worker1.capture();
    expect(snap.get(1)?.[0]?.pid).toBe(12);
    expect(snap.get(1)?.[0]?.startedAt).toBe("20260101000000.000000+000");
    worker1.dispose();

    // Newline-free oversized payload (> 8 MiB) must fail closed immediately.
    const stdout2 = new PassThrough();
    const stderr2 = new PassThrough();
    const stdin2 = new PassThrough();
    let killed = false;
    const child2 = Object.assign(new EventEmitter(), {
      stdout: stdout2,
      stderr: stderr2,
      stdin: stdin2,
      kill: () => {
        killed = true;
        return true;
      },
    });
    stdin2.on("data", () => {
      stdout2.write("@snapshot\n");
      stdout2.write("A".repeat(8 * 1024 * 1024 + 64));
    });
    const worker2 = createPowerShellProcessSnapshotWorker({
      spawnProcess: () => child2 as never,
    });
    await expect(worker2.capture()).rejects.toThrow("exceeded its output limit");
    expect(killed).toBe(true);
    worker2.dispose();
  });

  it("benchmarks Wave 17 hot paths", async () => {
    const results: Record<string, string> = {};

    results["JwtReplayCache.consume (5k unique)"] = `${(
      await measureMedianMs(() => {
        const cache = new JwtReplayCache();
        const now = 1_800_000_000;
        for (let i = 0; i < 5_000; i += 1) {
          cache.consume(`jti-${i}`, now + 300, now);
        }
        expect(cache.size).toBe(5_000);
      })
    ).toFixed(2)}ms`;

    const sqlErr = new PersistenceSqlError({ operation: "test", detail: "fail" });
    const otherErr = new Error("other");
    results["isPersistenceError (5k calls)"] = `${(
      await measureMedianMs(() => {
        let hits = 0;
        for (let i = 0; i < 2_500; i += 1) {
          if (isPersistenceError(sqlErr)) hits += 1;
          if (isPersistenceError(otherErr)) hits += 1;
        }
        expect(hits).toBe(2_500);
      })
    ).toFixed(2)}ms`;

    const bigCleanText =
      "Hello world! This is a typical assistant streaming response with code and markdown.\n".repeat(
        800,
      );
    results["encodeMessageTextFallback (64KB ASCII x 500)"] = `${(
      await measureMedianMs(() => {
        for (let i = 0; i < 500; i += 1) {
          expect(encodeMessageTextFallback(bigCleanText)).toBeNull();
        }
      })
    ).toFixed(2)}ms`;

    const bigUtf16Text = "Summary → built module — checks ✅ “all green”\n".repeat(1_500);
    results["encodeMessageTextFallback (69KB UTF-16 x 500)"] = `${(
      await measureMedianMs(() => {
        for (let i = 0; i < 500; i += 1) {
          expect(encodeMessageTextFallback(bigUtf16Text)).toBeNull();
        }
      })
    ).toFixed(2)}ms`;

    const hostKeys = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const deviceKeys = generateKeyPairSync("ed25519");
    const { SignJWT, importPKCS8, calculateJwkThumbprint } = await loadJose();
    const devicePublicJwk = deviceKeys.publicKey.export({ format: "jwk" });
    const deviceJkt = await calculateJwkThumbprint(devicePublicJwk, "sha256");
    const now = Math.floor(Date.now() / 1_000);
    const hostPrivateKey = await importPKCS8(hostKeys.privateKey, "EdDSA");
    const credential = await new SignJWT({
      trustGeneration: 1,
      cnf: { jkt: deviceJkt },
      keyGeneration: 1,
      scope: [HOST_CONNECT_SCOPE],
    })
      .setProtectedHeader({ alg: "EdDSA", typ: SESSION_CREDENTIAL_JWT_TYP })
      .setIssuer("qooqi-host:env-1")
      .setSubject("user-1")
      .setAudience(QOOQI_SESSION_AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .setJti(randomUUID())
      .sign(hostPrivateKey);
    const ath = createHash("sha256").update(credential).digest("base64url");
    const dpop = await new SignJWT({
      htu: "https://host.example/rpc",
      htm: "POST",
      ath,
    })
      .setProtectedHeader({
        alg: "EdDSA",
        typ: DPOP_JWT_TYP,
        jwk: { kty: "OKP", crv: "Ed25519", x: devicePublicJwk.x! },
      })
      .setIssuedAt(now)
      .setJti(randomUUID())
      .sign(deviceKeys.privateKey);

    results["verifySessionCredential (100x)"] = `${(
      await measureMedianMs(async () => {
        for (let i = 0; i < 100; i += 1) {
          await verifySessionCredential({
            credential,
            dpop,
            identity: {
              publicKeyPem: hostKeys.publicKey,
              privateKeyPem: hostKeys.privateKey,
            } as never,
            environmentId: "env-1",
            keyGeneration: 1,
            expectedHtu: "https://host.example/rpc",
            expectedHtm: "POST",
            nowSeconds: now,
          });
        }
      }, 3)
    ).toFixed(2)}ms`;

    const apiKeys = generateKeyPairSync("ed25519");
    const apiPubJwk = {
      ...apiKeys.publicKey.export({ format: "jwk" }),
      kid: "k1",
      alg: "EdDSA",
      use: "sig",
    };
    const jwks = { keys: [apiPubJwk] } as never;
    const hostId = randomUUID();
    const grantJwt = await new SignJWT({
      hostId,
      environmentId: "env-1",
      cnf: { jkt: deviceJkt },
      scope: [HOST_CONNECT_SCOPE],
    })
      .setProtectedHeader({ alg: "EdDSA", typ: GRANT_JWT_TYP, kid: "k1" })
      .setIssuer("https://api.qooqi.si")
      .setAudience(QOOQI_RELAY_AUDIENCE)
      .setSubject("user-1")
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .setJti(randomUUID())
      .sign(apiKeys.privateKey);
    const verifier = new HostGrantVerifier({
      apiIssuer: "https://api.qooqi.si",
      environmentId: "env-1",
      hostId,
      ownerUserId: "user-1",
      getApiJwks: async () => jwks,
      nowSeconds: () => now,
    });
    results["HostGrantVerifier.verify (100x)"] = `${(
      await measureMedianMs(async () => {
        for (let i = 0; i < 100; i += 1) {
          await verifier.verify(grantJwt, { deviceJkt, subject: "user-1" }, now);
        }
      }, 3)
    ).toFixed(2)}ms`;

    const layer = Layer.mergeAll(
      ProjectAgentRepositoryLive,
      AutomationRepositoryLive,
      ProviderSessionRuntimeRepositoryLive,
      ProviderRuntimeEventRepositoryLive,
    ).pipe(Layer.provideMerge(SqlitePersistenceMemory));

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projectAgent = yield* ProjectAgentRepository;
        const automation = yield* AutomationRepository;
        const runtimeRepo = yield* ProviderSessionRuntimeRepository;
        const runtimeEvents = yield* ProviderRuntimeEventRepository;

        const projectId = ProjectId.makeUnsafe("proj-bench-1");
        const threadId = ThreadId.makeUnsafe("thread-bench-1");
        yield* projectAgent.saveConfig(
          {
            projectId,
            coordinatorThreadId: threadId,
            coordinatorName: "Coord",
            coordinatorModelSelection: { provider: "codex", model: "gpt-5.4" },
            limits: DEFAULT_PROJECT_AGENT_LIMITS,
            captureEnabled: true,
            enabled: true,
            automationId: null,
            revision: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            disabledAt: null,
            autoMemoryEnabled: false,
            libraryPushOnChange: false,
            pausedAt: null,
            archivedAt: null,
            pausedAutomationIds: [],
          },
          null,
        );
        for (let i = 0; i < 100; i += 1) {
          yield* projectAgent.insertInboxEvent({
            id: ProjectInboxEventId.makeUnsafe(`inbox-${String(i).padStart(4, "0")}`),
            projectId,
            sourceThreadId: threadId,
            sourceEventId: `src-${i}`,
            eventType: "thread.turn-diff-completed",
            taskId: null,
            eligibleWake: true,
            createdAt: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
          });
          yield* projectAgent.upsertManagedWorker({
            projectId,
            threadId: ThreadId.makeUnsafe(`worker-${i}`),
            batchId: "batch-1",
            requestId: `req-${i}`,
            title: `Worker ${i}`,
            taskId: null,
            settledAt: null,
            settleOutcome: null,
            waitingSince: null,
            stuckKind: null,
            stuckSince: null,
            taskPrompt: "do work",
            recoveryEpisode: null,
            recoveryStep: 0,
            nudgeAt: null,
            recoveriesUsed: 0,
            needsYou: false,
            needsYouAt: null,
            activeTurnOrigin: null,
            activeTurnCommandId: null,
            resultSummary: null,
            resultAt: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          });
        }
        for (let i = 0; i < 20; i += 1) {
          const autoId = AutomationId.makeUnsafe(`auto-${i}`);
          yield* automation.createDefinition({
            id: autoId,
            input: {
              projectId,
              name: `Auto ${i}`,
              prompt: "Check status",
              schedule: { type: "manual" },
              modelSelection: { provider: "codex", model: "gpt-5.4" },
            },
            now: "2026-01-01T00:00:00.000Z",
          });
          for (let r = 0; r < 10; r += 1) {
            yield* automation.createRun({
              id: `run-${i}-${r}` as never,
              automationId: autoId,
              projectId,
              threadId: null,
              trigger: { type: "manual" },
              scheduledFor: `2026-01-01T00:${String(r).padStart(2, "0")}:00.000Z`,
              permissionSnapshot: {
                provider: "codex",
                modelSelection: { provider: "codex", model: "gpt-5.4" },
                runtimeMode: "approval-required",
                interactionMode: "default",
                worktreeMode: "worktree",
                allowedCapabilities: ["send-turn", "create-worktree"],
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              now: "2026-01-01T00:00:00.000Z",
            });
          }
        }
        for (let i = 0; i < 100; i += 1) {
          yield* runtimeRepo.upsert({
            threadId: ThreadId.makeUnsafe(`rt-thread-${i}`),
            providerName: "codex",
            providerInstanceId: null,
            adapterKey: "codex",
            runtimeMode: "approval-required",
            status: "running",
            lifecycleGeneration: "gen-1",
            lastSeenAt: "2026-01-01T00:00:00.000Z",
            resumeCursor: { id: i },
            runtimePayload: { ok: true },
          });
        }
        yield* sql`INSERT OR IGNORE INTO provider_runtime_event_consumers (consumer_name, last_acked_sequence, created_at, updated_at) VALUES (${PROVIDER_RUNTIME_INGESTION_CONSUMER}, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
        const seqs: number[] = [];
        for (let i = 0; i < 300; i += 1) {
          const res = yield* runtimeEvents.append({
            type: "content.delta",
            eventId: EventId.makeUnsafe(`pre-evt-${i}`),
            provider: "codex",
            createdAt: "2026-01-01T00:00:00.000Z",
            threadId,
            turnId: TurnId.makeUnsafe("turn-1"),
            payload: { streamKind: "assistant_text", delta: "hi " },
          });
          seqs.push(res.sequence);
        }

        results["ProjectAgent.listSummaries (50x)"] = `${(yield* Effect.promise(() =>
          measureMedianMs(
            () =>
              Effect.runPromise(
                Effect.forEach(Array.from({ length: 50 }), () => projectAgent.listSummaries(), {
                  discard: true,
                }),
              ),
            3,
          ),
        )).toFixed(2)}ms`;

        results["Automation.list (20 defs + 200 runs x 10)"] = `${(yield* Effect.promise(() =>
          measureMedianMs(
            () =>
              Effect.runPromise(
                Effect.forEach(Array.from({ length: 10 }), () => automation.list({ projectId }), {
                  discard: true,
                }),
              ),
            3,
          ),
        )).toFixed(2)}ms`;

        results["ProviderSessionRuntime.list (100 rows x 20)"] = `${(yield* Effect.promise(() =>
          measureMedianMs(
            () =>
              Effect.runPromise(
                Effect.forEach(Array.from({ length: 20 }), () => runtimeRepo.list(), {
                  discard: true,
                }),
              ),
            3,
          ),
        )).toFixed(2)}ms`;

        results["ProviderRuntimeEvents.advanceConsumerCursor (300x)"] = `${(yield* Effect.promise(
          () =>
            measureMedianMs(async () => {
              await Effect.runPromise(
                sql`UPDATE provider_runtime_event_consumers SET last_acked_sequence = 0 WHERE consumer_name = ${PROVIDER_RUNTIME_INGESTION_CONSUMER}`,
              );
              for (const seq of seqs) {
                await Effect.runPromise(
                  runtimeEvents.advanceConsumerCursor({
                    consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
                    eventSequence: seq,
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  }),
                );
              }
            }, 3),
        )).toFixed(2)}ms`;
      }).pipe(Effect.provide(layer), Effect.scoped),
    );

    const encodedCmd = Buffer.from(
      "C:\\Program Files\\node\\node.exe --worker-process",
      "utf8",
    ).toString("base64");
    const lines = ["@snapshot"];
    for (let i = 1; i <= 3_000; i += 1) {
      lines.push(`${i}\t${Math.floor(i / 4)}\t20260101000000.000000+000\t${encodedCmd}`);
    }
    lines.push("@end");
    const bigChunk = `${lines.join("\n")}\n`;
    results["PowerShellSnapshotWorker.capture (3k rows x 5)"] = `${(
      await measureMedianMs(async () => {
        for (let r = 0; r < 5; r += 1) {
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const fakeChild = Object.assign(new EventEmitter(), {
            stdout,
            stderr,
            stdin,
            kill: () => true,
          });
          stdin.on("data", () => {
            stdout.write(bigChunk);
          });
          const worker = createPowerShellProcessSnapshotWorker({
            spawnProcess: () => fakeChild as never,
          });
          const map = await worker.capture();
          expect(map.size).toBeGreaterThan(0);
          worker.dispose();
        }
      }, 3)
    ).toFixed(2)}ms`;

    if (process.env.WAVE17_BENCH_LOG === "1") {
      console.log("WAVE17_BENCHMARK_RESULTS:", JSON.stringify(results, null, 2));
    }
    expect(Object.keys(results).length).toBeGreaterThanOrEqual(10);
  }, 60_000);
});
