import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  AutomationId,
  AutomationRunId,
  AutomationWebhookId,
  CommandId,
  ProjectId,
  ThreadId,
  WebhookDeliveryId,
  WebhookReceiptId,
  type OrchestrationProject,
  type PullRequestAutoFixState,
} from "@qooqi/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Clock,
  Duration,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Scope,
  ServiceMap,
  Stream,
} from "effect";
import * as TestClock from "effect/testing/TestClock";
import type { HttpServerRequest } from "effect/unstable/http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentTablesProcessManager } from "./agentTables/agentTablesProcessManager.ts";
import { MAX_RPC_MESSAGE_BYTES } from "./agentTables/agentTablesProtocol.ts";
import { redactAgentTableText, redactAndBoundQueryResult } from "./agentTables/secretRedaction.ts";
import { validateAndClassifySql } from "./agentTables/sqlGuard.ts";
import { readRawWebhookBody } from "./automationWebhooks/httpRoute.ts";
import {
  AutomationWebhookLiveDispatchBridge,
  makeAutomationWebhookLiveDispatchBridgeLayer,
} from "./automationWebhooks/liveDispatchBridge.ts";
import {
  buildUntrustedWebhookPromptFrame,
  redactWebhookJsonValue,
} from "./automationWebhooks/webhookSanitization.ts";
import {
  QOOQI_WEBHOOK_DELIVERY_ID_HEADER,
  QOOQI_WEBHOOK_SIGNATURE_HEADER,
  QOOQI_WEBHOOK_TIMESTAMP_HEADER,
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_SIGNATURE_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
  signQooqiWebhook,
  verifyWebhookSignature,
} from "./automationWebhooks/webhookSignature.ts";
import {
  WebhookReceiptStore,
  spillWebhookPayloadToDisk,
} from "./automationWebhooks/webhookSpilloverAndReceipts.ts";
import { ServerConfig } from "./config.ts";
import { GitHubCliError } from "./git/Errors.ts";
import { decodeRepositoryInboxJson } from "./git/Layers/GitHubCli.ts";
import { GitCore, type GitCoreShape } from "./git/Services/GitCore.ts";
import {
  GitHubCli,
  type GitHubCliShape,
  type GitHubPullRequestDetailData,
} from "./git/Services/GitHubCli.ts";
import {
  createGitHubCliWithFakeGh,
  fakeInboxGraphQlJson,
  fakeInboxPullRequestNode,
} from "./git/testing/fakeGitHubCli.ts";
import { buildGitHubInboxItem } from "./githubInbox/githubInbox.logic.ts";
import { makeGitHubInboxSnapshotStore } from "./githubInbox/githubInboxSnapshotStore.ts";
import { OrchestrationEngineLive } from "./orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "./persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "./persistence/Layers/OrchestrationEventStore.ts";
import { PullRequestAutoFixRepositoryLive } from "./persistence/Layers/PullRequestAutoFixRepository.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import type { ProjectPullRequestPinsShape } from "./persistence/Services/ProjectPullRequestPins.ts";
import { PullRequestAutoFixRepository } from "./persistence/Services/PullRequestAutoFixRepository.ts";
import { ProviderService, type ProviderServiceShape } from "./provider/Services/ProviderService.ts";
import { PullRequestAutoFixServiceLive } from "./pullRequestAutoFix/Layers/PullRequestAutoFixService.ts";
import { shouldReadCheckoutForAutoFix } from "./pullRequestAutoFix/pullRequestAutoFixDecision.ts";
import { PullRequestAutoFixService } from "./pullRequestAutoFix/Services/PullRequestAutoFixService.ts";
import {
  cleanupUnconfiguredPullRequestPins,
  indexProjectRepositoryInventories,
} from "./pullRequests/projectRepositoryInventory.ts";
import { makePullRequestOperations } from "./pullRequests/pullRequestOperations.ts";
import { clearRegisteredSecrets, registerSecretValue } from "./secrets/runtimeSecretRedaction.ts";
import { ServerSettingsService } from "./serverSettings.ts";

const FIXED_NOW_MS = 1_765_000_000_000;
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1_000);
const ISO_NOW = "2026-10-03T10:00:00.000Z";

function syntheticToken(prefixParts: readonly string[], body: string): string {
  return [...prefixParts, body].join("");
}

function makeProject(id: string, title: string, workspaceRoot: string): OrchestrationProject {
  return {
    id: ProjectId.makeUnsafe(id),
    kind: "project",
    title,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    isPinned: false,
    createdAt: ISO_NOW,
    updatedAt: ISO_NOW,
    deletedAt: null,
  };
}

describe("Wave 16 hardening: agentTables, automationWebhooks, githubInbox, pullRequests, pullRequestAutoFix", () => {
  const tempDirs: string[] = [];
  const asyncCleanups: Array<() => Promise<void>> = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearRegisteredSecrets();
    while (asyncCleanups.length > 0) {
      await asyncCleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  describe("agentTables hardening", () => {
    it("bounds stdout RPC frames, bounds stderr snippets, preserves split multi-byte UTF-8, and cleans up dead scope slots", async () => {
      const rootDir = await makeTempDir("qooqi-w16-agent-tables-");
      const fakeWorkerPath = path.join(rootDir, "fakeWorker.mjs");

      // Fake NDJSON worker exercising:
      // 1) split multi-byte UTF-8 JSON line across chunks
      // 2) > 4 KiB stderr blast + unexpected exit
      // 3) > MAX_RPC_MESSAGE_BYTES stdout DoS frame without newline
      await fs.writeFile(
        fakeWorkerPath,
        `
        import readline from "node:readline";
        const args = process.argv.slice(2);
        const scopeIdx = args.indexOf("--scope-id");
        const scopeId = scopeIdx >= 0 ? args[scopeIdx + 1] : "unknown";
        process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid, scopeId }) + "\\n");

        const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        rl.on("line", (line) => {
          const req = JSON.parse(line);
          if (req.sql === "SELECT 'utf8_split'") {
            const payload = JSON.stringify({
              type: "response",
              id: req.id,
              ok: true,
              result: {
                columns: ["msg"],
                rows: [{ msg: "hello 🚀🔥 world" }],
                rowCount: 1,
                changes: 0,
                lastInsertRowid: null,
                truncated: false,
                bytes: 28,
              },
            }) + "\\n";
            const buf = Buffer.from(payload, "utf8");
            const emojiByte = buf.indexOf(0xf0);
            process.stdout.write(buf.subarray(0, emojiByte + 2));
            setTimeout(() => {
              process.stdout.write(buf.subarray(emojiByte + 2));
            }, 5);
            return;
          }
          if (req.sql === "SELECT 'stderr_crash'") {
            process.stderr.write("E".repeat(64 * 1024) + "\\n");
            process.exit(42);
            return;
          }
          if (req.sql === "SELECT 'oversized_frame'") {
            process.stdout.write("A".repeat(${MAX_RPC_MESSAGE_BYTES + 4096}));
            return;
          }
          process.stdout.write(JSON.stringify({
            type: "response",
            id: req.id,
            ok: true,
            result: {
              columns: ["ok"],
              rows: [{ ok: 1 }],
              rowCount: 1,
              changes: 0,
              lastInsertRowid: null,
              truncated: false,
              bytes: 10,
            },
          }) + "\\n");
        });
        `,
        "utf8",
      );

      const manager = new AgentTablesProcessManager({
        rootDir: path.join(rootDir, "dbs"),
        workerScriptPath: fakeWorkerPath,
        defaultTimeoutMs: 5_000,
      });
      asyncCleanups.push(() => manager.dispose());

      // 1) Multi-chunk split UTF-8 emoji decodes intact
      const utf8Result = await manager.query({
        scopeId: "utf8_scope",
        ownerId: "owner_a",
        sql: "SELECT 'utf8_split'",
      });
      expect(utf8Result.rows).toEqual([{ msg: "hello 🚀🔥 world" }]);

      // 2) Oversized stderr + crash rejects promptly with bounded stderr snippet and prunes dead slot
      let crashError: unknown;
      try {
        await manager.query({
          scopeId: "crash_scope",
          ownerId: "owner_a",
          sql: "SELECT 'stderr_crash'",
        });
      } catch (error) {
        crashError = error;
      }
      expect(crashError).toMatchObject({ code: "WORKER_UNAVAILABLE" });
      expect((crashError as Error).message.length).toBeLessThan(5_000);
      expect(manager.getWorkerPid("crash_scope")).toBeNull();

      // 3) Oversized stdout frame (> 1 MiB) rejects with PROTOCOL_ERROR and recovers cleanly on next query
      await expect(
        manager.query({
          scopeId: "oversized_scope",
          ownerId: "owner_a",
          sql: "SELECT 'oversized_frame'",
        }),
      ).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });

      const recovered = await manager.query({
        scopeId: "oversized_scope",
        ownerId: "owner_a",
        sql: "SELECT 1",
      });
      expect(recovered.rows).toEqual([{ ok: 1 }]);
    });

    it("lazily bounds redacted rows in redactAndBoundQueryResult and handles large SQL string literals quickly", () => {
      registerSecretValue("registered-runtime-token-999");
      const fakeSecret = syntheticToken(["sk", "-", "live_"], "abcdef1234567890");
      expect(redactAgentTableText(`clean text without secrets`)).toBe("clean text without secrets");
      expect(redactAgentTableText(`leaked ${fakeSecret} and registered-runtime-token-999`)).toBe(
        "leaked [redacted] and [redacted]",
      );

      const rows = Array.from({ length: 200 }, (_, index) => ({
        id: index,
        body: `row-${index}-${"x".repeat(400)}`,
      }));
      const bounded = redactAndBoundQueryResult(
        {
          columns: ["id", "body"],
          rows,
          rowCount: rows.length,
          changes: 0,
          lastInsertRowid: null,
          truncated: false,
          bytes: 90_000,
        },
        1_024,
        0,
      );
      expect(bounded.truncated).toBe(true);
      expect(bounded.truncationReason).toBe("max_bytes");
      expect(bounded.bytes).toBeLessThanOrEqual(1_024);
      expect(bounded.rowCount).toBeLessThan(5);

      const escapedSql = `SELECT '${"hello''world ".repeat(2_000)}', 0xdeadBEEF`;
      const start = performance.now();
      const validated = validateAndClassifySql(escapedSql);
      const elapsedMs = performance.now() - start;
      expect(validated.ok).toBe(true);
      expect(elapsedMs).toBeLessThan(100);
    });
  });

  describe("automationWebhooks hardening", () => {
    it("rejects oversized signature headers and oversized v1 base64 tokens in O(1) before splitting or decoding", () => {
      const rawBody = new TextEncoder().encode('{"ok":true}');
      const hugeSigHeader = "sha256=deadbeef ".repeat(10_000);
      const startNative = performance.now();
      const nativeRes = verifyWebhookSignature({
        rawBody,
        headers: {
          [QOOQI_WEBHOOK_SIGNATURE_HEADER]: hugeSigHeader,
          [QOOQI_WEBHOOK_TIMESTAMP_HEADER]: String(FIXED_NOW_SEC),
          [QOOQI_WEBHOOK_DELIVERY_ID_HEADER]: "deliv_dos_1",
        },
        scheme: "qooqi-hmac-sha256",
        secrets: ["secret-1"],
        nowMs: FIXED_NOW_MS,
      });
      expect(nativeRes).toMatchObject({ ok: false, code: "MALFORMED_HEADER" });
      expect(performance.now() - startNative).toBeLessThan(50);

      const svixSecret = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
      const hugeV1Token = `v1,${"A".repeat(2_000)}`;
      const svixRes = verifyWebhookSignature({
        rawBody,
        headers: {
          [STANDARD_WEBHOOK_ID_HEADER]: "msg_dos_1",
          [STANDARD_WEBHOOK_TIMESTAMP_HEADER]: String(FIXED_NOW_SEC),
          [STANDARD_WEBHOOK_SIGNATURE_HEADER]: hugeV1Token,
        },
        scheme: "standard-webhooks",
        secrets: [svixSecret],
        nowMs: FIXED_NOW_MS,
      });
      expect(svixRes).toMatchObject({ ok: false, code: "MALFORMED_HEADER" });

      // Single-pass extraction still detects conflicting mixed-case duplicate timestamps
      const signed = signQooqiWebhook({
        rawBody,
        secret: "secret-1",
        timestampSeconds: FIXED_NOW_SEC,
        deliveryId: "deliv_dup_ts",
      });
      const dupTs = verifyWebhookSignature({
        rawBody,
        headers: {
          ...signed.headers,
          "X-Qooqi-Timestamp": String(FIXED_NOW_SEC - 1),
        },
        scheme: "qooqi-hmac-sha256",
        secrets: ["secret-1"],
        nowMs: FIXED_NOW_MS,
      });
      expect(dupTs).toMatchObject({ ok: false, code: "MALFORMED_HEADER" });
    });

    it("rejects smuggled multi-value Content-Length headers exceeding cap without pulling the body stream", async () => {
      let streamPulled = false;
      const makeReq = (contentLength: string | string[]) =>
        ({
          method: "POST",
          headers: { "content-length": contentLength },
          stream: Stream.fromAsyncIterable(
            (async function* () {
              streamPulled = true;
              yield new Uint8Array([1, 2, 3]);
            })(),
            (cause) => cause,
          ),
        }) as unknown as HttpServerRequest.HttpServerRequest;

      const arraySmuggled = await Effect.runPromise(
        readRawWebhookBody(makeReq(["10", "5000000"]), 1024),
      );
      expect(arraySmuggled).toEqual({ kind: "too-large" });
      expect(streamPulled).toBe(false);

      const commaSmuggled = await Effect.runPromise(
        readRawWebhookBody(makeReq("10, 5000000"), 1024),
      );
      expect(commaSmuggled).toEqual({ kind: "too-large" });
      expect(streamPulled).toBe(false);
    });

    it("deletes spillover files on capacity eviction, hits stat-validated cache, and stays coherent across store instances", async () => {
      const rootDir = await makeTempDir("qooqi-w16-webhook-store-");
      const storeA = new WebhookReceiptStore({ rootDir, maxActiveReceipts: 3 });
      const storeB = new WebhookReceiptStore({ rootDir, maxActiveReceipts: 3 });
      const webhookId = AutomationWebhookId.makeUnsafe("wh_cap_test");

      const spillPaths: string[] = [];
      for (let i = 1; i <= 4; i += 1) {
        const receiptId = WebhookReceiptId.makeUnsafe(`whrcpt_cap_${i}`);
        const spillPath = await spillWebhookPayloadToDisk({
          rootDir,
          receiptId,
          rawBody: new TextEncoder().encode(`{"idx":${i}}`),
        });
        spillPaths.push(spillPath);
        const ts = storeA.computeReceiptTimestamps(FIXED_NOW_MS + i * 1_000);
        const rec = await storeA.recordReceipt(
          {
            receiptId,
            webhookId,
            deliveryId: WebhookDeliveryId.makeUnsafe(`deliv_cap_${i}`),
            signatureScheme: "qooqi-hmac-sha256",
            outcome: "dispatched",
            payloadBytes: 12,
            spilledOver: true,
            spilloverPath: spillPath,
            payloadSha256: createHash("sha256").update(String(i)).digest("hex"),
            receivedAt: ts.receivedAt,
            expiresAt: ts.expiresAt,
          },
          FIXED_NOW_MS + i * 1_000,
        );
        expect(rec.inserted).toBe(true);
      }

      // Oldest receipt (#1) was evicted AND its spillover file was deleted; #2..#4 remain
      await expect(fs.stat(spillPaths[0]!)).rejects.toThrow();
      for (let i = 1; i < 4; i += 1) {
        await expect(fs.stat(spillPaths[i]!)).resolves.toBeDefined();
      }

      // Stat-validated cache avoids JSON.parse on repeated lookup with unchanged file
      const parseSpy = vi.spyOn(JSON, "parse");
      const hit = await storeA.findActiveReceipt(
        webhookId,
        WebhookDeliveryId.makeUnsafe("deliv_cap_4"),
        FIXED_NOW_MS + 5_000,
      );
      expect(hit?.receiptId).toBe("whrcpt_cap_4");
      expect(parseSpy).not.toHaveBeenCalled();
      parseSpy.mockRestore();

      // External write from storeB invalidates storeA's stat fingerprint automatically
      const ts5 = storeB.computeReceiptTimestamps(FIXED_NOW_MS + 6_000);
      await storeB.recordReceipt(
        {
          receiptId: WebhookReceiptId.makeUnsafe("whrcpt_cap_5"),
          webhookId,
          deliveryId: WebhookDeliveryId.makeUnsafe("deliv_cap_5"),
          signatureScheme: "qooqi-hmac-sha256",
          outcome: "dispatched",
          payloadBytes: 12,
          spilledOver: false,
          spilloverPath: null,
          payloadSha256: createHash("sha256").update("5").digest("hex"),
          receivedAt: ts5.receivedAt,
          expiresAt: ts5.expiresAt,
        },
        FIXED_NOW_MS + 6_000,
      );
      const seenByA = await storeA.findActiveReceipt(
        webhookId,
        WebhookDeliveryId.makeUnsafe("deliv_cap_5"),
        FIXED_NOW_MS + 6_000,
      );
      expect(seenByA?.receiptId).toBe("whrcpt_cap_5");
    });

    it("reuses one local secret registry across deep JSON payloads and skips redundant stringify on already-spilled valid frames", async () => {
      const signingSecret = `whsec_${Buffer.from("perf-signing-secret-material-32b!").toString("base64")}`;
      const syntheticGhToken = syntheticToken(["ghp", "_"], "0123456789abcdefghij123456");
      const payload = {
        items: Array.from({ length: 1_000 }, (_, i) => ({
          id: i,
          text:
            i === 42
              ? `leaked ${signingSecret} and ${syntheticGhToken}`
              : `normal-webhook-field-${i}`,
          apiKey: i === 7 ? "should-be-redacted-by-key" : undefined,
        })),
      };

      const start = performance.now();
      const redacted = redactWebhookJsonValue(payload, [signingSecret]) as {
        items: Array<{ id: number; text: string; apiKey?: string }>;
      };
      const elapsedMs = performance.now() - start;

      expect(redacted.items[42]!.text).not.toContain(signingSecret);
      expect(redacted.items[42]!.text).not.toContain(syntheticGhToken);
      expect(redacted.items[7]!.apiKey).toBe("[redacted]");
      expect(elapsedMs).toBeLessThan(500);

      // liveDispatchBridge fast path on already-spilled + validly framed delivery
      const tempHome = await makeTempDir("qooqi-w16-bridge-");
      const rootDir = path.join(tempHome, "userdata", "automation-webhooks");
      const spillPath = await spillWebhookPayloadToDisk({
        rootDir,
        receiptId: WebhookReceiptId.makeUnsafe("whrcpt_spilled_fast"),
        rawBody: new TextEncoder().encode(`{"blob":"${"x".repeat(65_000)}"}`),
      });
      const framed = buildUntrustedWebhookPromptFrame({
        webhookId: AutomationWebhookId.makeUnsafe("wh_fast"),
        deliveryId: WebhookDeliveryId.makeUnsafe("deliv_fast"),
        receiptId: WebhookReceiptId.makeUnsafe("whrcpt_spilled_fast"),
        signatureScheme: "qooqi-hmac-sha256",
        payloadBytes: 65_014,
        spilledOver: true,
        spilloverPath: spillPath,
        inlinePayloadText: '{"blob":"xxx..."}',
      });

      const bridgeLayer = makeAutomationWebhookLiveDispatchBridgeLayer({
        rootDir,
        desktopFlavor: "canary",
        nowMs: () => FIXED_NOW_MS,
        resolveAutomationDefinition: () => Effect.succeed(null),
        executeAutomation: () => Effect.succeed({ runId: AutomationRunId.makeUnsafe("run-fast") }),
      });

      const stringifySpy = vi.spyOn(JSON, "stringify");
      const outcome = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* AutomationWebhookLiveDispatchBridge;
            return yield* bridge.dispatchDelivery({
              webhookId: AutomationWebhookId.makeUnsafe("wh_fast"),
              automationId: AutomationId.makeUnsafe("auto-fast"),
              projectId: ProjectId.makeUnsafe("proj-fast"),
              routeId: "whr_fast" as never,
              deliveryId: WebhookDeliveryId.makeUnsafe("deliv_fast"),
              receiptId: WebhookReceiptId.makeUnsafe("whrcpt_spilled_fast"),
              signatureScheme: "qooqi-hmac-sha256",
              receivedAt: ISO_NOW,
              runtimeMode: "approval-required",
              useWorktree: true,
              worktreeMode: "worktree",
              payloadBytes: 65_014,
              spilledOver: true,
              spilloverPath: spillPath,
              framedPrompt: framed.framedPrompt,
              boundaryNonce: framed.boundaryNonce,
              redactedPayload: { huge: "y".repeat(70_000) },
            });
          }).pipe(Effect.provide(bridgeLayer)),
        ),
      );
      expect(outcome.status).toBe("dispatched");
      expect(outcome.spilledOver).toBe(true);
      expect(stringifySpy).not.toHaveBeenCalled();
    });
  });

  describe("githubInbox & pullRequests hardening", () => {
    it("refreshes LRU recency on fresh snapshot hits and bounds failure/generation metadata under churn", async () => {
      let currentTime = FIXED_NOW_MS;
      const base = createGitHubCliWithFakeGh().service;
      const fullReads = new Map<string, number>();

      let failAttempts = 0;
      const github: GitHubCliShape = {
        ...base,
        probeRepositoryInboxChanges: () => Effect.succeed({ changed: true as const, etag: "e1" }),
        listRepositoryInbox: ({ repository }) =>
          Effect.suspend(() => {
            if (repository.startsWith("fail/")) {
              failAttempts += 1;
              return Effect.fail(
                new GitHubCliError({
                  operation: "listRepositoryInbox",
                  detail: "transient failure",
                  reason: "other",
                }),
              );
            }
            fullReads.set(repository, (fullReads.get(repository) ?? 0) + 1);
            return decodeRepositoryInboxJson(
              fakeInboxGraphQlJson({ pullRequests: [fakeInboxPullRequestNode(1)] }),
            );
          }),
        listRepositoryInboxInvolvement: () =>
          Effect.succeed({ items: [], involvedNumbers: [], rateLimit: null }),
      };

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const store = yield* makeGitHubInboxSnapshotStore({
              github,
              withGitHubRead: (effect) => effect,
              now: () => currentTime,
            });

            // Load hot repo first, then 512 cold repos, refreshing hot repo before overflow.
            yield* store.load({
              cwd: "/tmp/hot",
              repository: "acme/hot",
              state: "open",
              sort: "updated",
              forceRefresh: false,
            });
            for (let i = 0; i < 511; i += 1) {
              yield* store.load({
                cwd: `/tmp/cold-${i}`,
                repository: `acme/cold-${i}`,
                state: "open",
                sort: "updated",
                forceRefresh: false,
              });
            }
            // Touch hot repo -> moves it to MRU tail so the 513th repo evicts cold-0 instead!
            const hotHit = yield* store.load({
              cwd: "/tmp/hot",
              repository: "acme/hot",
              state: "open",
              sort: "updated",
              forceRefresh: false,
            });
            expect(hotHit._tag).toBe("fresh");

            yield* store.load({
              cwd: "/tmp/cold-511",
              repository: "acme/cold-511",
              state: "open",
              sort: "updated",
              forceRefresh: false,
            });

            // Hot repo must STILL be cached (1 total full read), while cold-0 was evicted (needs 2nd read)
            yield* store.load({
              cwd: "/tmp/hot",
              repository: "acme/hot",
              state: "open",
              sort: "updated",
              forceRefresh: false,
            });
            expect(fullReads.get("acme/hot")).toBe(1);

            yield* store.load({
              cwd: "/tmp/cold-0",
              repository: "acme/cold-0",
              state: "open",
              sort: "updated",
              forceRefresh: false,
            });
            expect(fullReads.get("acme/cold-0")).toBe(2);

            // Stress-test invalidation and failure churn across > 512 distinct repositories
            for (let i = 0; i < 650; i += 1) {
              yield* store.invalidateRepository(`ghost/repo-${i}`);
            }
            for (let i = 0; i < 550; i += 1) {
              const res = yield* store.load({
                cwd: `/tmp/fail-${i}`,
                repository: `fail/repo-${i}`,
                state: "open",
                sort: "updated",
                forceRefresh: false,
              });
              expect(res._tag).toBe("stale");
            }
            // Because failure tracking is bounded to 512 entries, the oldest failure (fail/repo-0)
            // was evicted while the newest failure (fail/repo-549) is still backed off.
            const beforeRetry = failAttempts;
            yield* store.load({
              cwd: "/tmp/fail-549",
              repository: "fail/repo-549",
              state: "open",
              sort: "updated",
              forceRefresh: false,
            });
            expect(failAttempts).toBe(beforeRetry);

            yield* store.load({
              cwd: "/tmp/fail-0",
              repository: "fail/repo-0",
              state: "open",
              sort: "updated",
              forceRefresh: false,
            });
            expect(failAttempts).toBe(beforeRetry + 1);

            // Advance clock past backoff and verify recovery works cleanly
            currentTime += 60_000;
            const retryAfterBackoff = yield* store.load({
              cwd: "/tmp/fail-549",
              repository: "fail/repo-549",
              state: "open",
              sort: "updated",
              forceRefresh: false,
            });
            expect(retryAfterBackoff._tag).toBe("stale");
            expect(failAttempts).toBe(beforeRetry + 2);
          }),
        ),
      );
    });

    it("validates project repository once per detail miss and builds single-project inbox items + deduplicated inventories cleanly", async () => {
      const project = makeProject("proj-once", "Once", "/tmp/once");
      const validateProjectRepository = vi.fn((_p: OrchestrationProject, repo: string) =>
        Effect.succeed(repo),
      );
      const base = createGitHubCliWithFakeGh().service;
      const detail: GitHubPullRequestDetailData = {
        number: 9,
        title: "Single validation",
        body: "",
        url: "https://github.com/acme/repo/pull/9",
        author: null,
        state: "open",
        isDraft: false,
        mergeable: null,
        mergeability: "unknown",
        mergeStateStatus: null,
        reviewDecision: null,
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        headBranch: "feat",
        baseBranch: "main",
        createdAt: ISO_NOW,
        updatedAt: ISO_NOW,
        mergedAt: null,
        closedAt: null,
        maintainerCanModify: true,
        reviewers: [],
        labels: [],
        checks: [],
        comments: [],
        commits: [],
      };
      const pins: ProjectPullRequestPinsShape = {
        listByProjectIds: () => Effect.succeed([]),
        setPinned: vi.fn(() => Effect.void),
      };
      const ops = makePullRequestOperations({
        github: {
          ...base,
          getPullRequestDetail: () => Effect.succeed(detail),
          getPullRequestReviewComments: () => Effect.succeed({ comments: [], truncated: false }),
          getPullRequestStack: () => Effect.succeed(null),
        },
        pins,
        findProject: () => Effect.succeed(project),
        validateRepository: (repo) => Effect.succeed(repo),
        validateProjectRepository,
        loadMergeCapabilities: () =>
          Effect.succeed({ merge: true, squash: true, rebase: true, deleteBranchOnMerge: false }),
        withGitHubRead: (effect) => effect,
        cacheDetail: (_input, load) => load,
        finalizeMutationCaches: () => Effect.void,
      });

      const loaded = await Effect.runPromise(
        ops.detail({ projectId: project.id, repository: "acme/repo", number: 9 }),
      );
      expect(loaded.number).toBe(9);
      expect(validateProjectRepository).toHaveBeenCalledTimes(1);

      // Single-project buildGitHubInboxItem fast path preserves exact structure
      const prRow = buildGitHubInboxItem(
        {
          repository: "acme/repo",
          projects: [project],
          viewer: "Alice",
          involvedNumbers: new Set<number>(),
          reviewRequestedNumbers: new Set<number>(),
          pinnedKeys: new Set<string>(),
        },
        {
          kind: "pullRequest",
          item: {
            number: 9,
            title: "PR 9",
            url: "https://github.com/acme/repo/pull/9",
            author: { login: "alice", name: "Alice", avatarUrl: null, url: null },
            headBranch: "feat",
            baseBranch: "main",
            state: "open",
            isDraft: false,
            additions: 1,
            deletions: 0,
            createdAt: ISO_NOW,
            updatedAt: ISO_NOW,
            reviewDecision: null,
            reviewRequestLogins: [],
            mergeability: "mergeable",
            stack: null,
            labels: [],
            commentCount: 0,
            assignees: [],
          },
        },
      );
      expect(prRow.kind).toBe("pullRequest");
      expect(prRow.projectId).toBe(project.id);
      expect(prRow.viewerInvolvement).toEqual({ authored: true, assigned: false, involved: true });
      expect(prRow.isPinned).toBe(false);

      // O(1) project deduplication & zero-pin fast path
      const projects = Array.from({ length: 200 }, (_, i) =>
        makeProject(`p-${i}`, `P${i}`, `/tmp/p-${i}`),
      );
      const resolved = projects.map((p) => ({
        project: p,
        error: null,
        inventory: {
          repositories: [
            { nameWithOwner: "acme/shared", url: "https://github.com/acme/shared" },
            { nameWithOwner: "acme/shared", url: "https://github.com/acme/shared" },
          ],
          authoritative: true,
        },
      }));
      const indexed = indexProjectRepositoryInventories(resolved);
      expect(indexed.uniqueRepositories.get("acme/shared")?.projects).toHaveLength(200);

      const cleanupErrors = await Effect.runPromise(
        cleanupUnconfiguredPullRequestPins({
          pins,
          pinnedRows: [],
          projectById: new Map(projects.map((p) => [p.id, p])),
          repositoryKeysByProject: indexed.repositoryKeysByProject,
          resolved,
        }),
      );
      expect(cleanupErrors).toEqual([]);
      expect(pins.setPinned).not.toHaveBeenCalled();
    });
  });

  describe("pullRequestAutoFix hardening", () => {
    it("skips git checkout subprocesses on non-fix polls, bounds git output, and resists NaN updatedAt corruption at startup", async () => {
      const home = await makeTempDir("qooqi-w16-autofix-");
      const threadId = ThreadId.makeUnsafe("w16-autofix-thread");
      const projectId = ProjectId.makeUnsafe("w16-autofix-project");
      const prUrl = "https://github.com/acme/widgets/pull/17";
      const sha = "a".repeat(40);

      // Pure helper verifies checkout is only requested on settled failing open PRs ready to fix
      expect(
        shouldReadCheckoutForAutoFix({
          state: {
            threadId,
            pullRequestUrl: prUrl,
            status: "watching",
            pauseReason: null,
            attempts: 0,
            lastHandledHeadSha: null,
            updatedAt: ISO_NOW,
          },
          thread: {
            archivedAt: null,
            session: null,
            latestTurn: null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            interactionMode: "default",
          },
          pullRequest: {
            state: "open",
            url: prUrl,
            headBranch: "feat/x",
            headSha: sha,
            checks: [{ name: "CI", status: "success", url: null }],
          },
        }),
      ).toBe(false);

      let checksStatus: "success" | "failure" = "success";
      const statusDetailsSpy = vi.fn(() =>
        Effect.succeed({ branch: "feat/x", hasWorkingTreeChanges: false }),
      );
      const executeSpy = vi.fn((input: { readonly maxOutputBytes?: number }) => {
        expect(input.maxOutputBytes).toBe(16_384);
        return Effect.succeed({ code: 0, stdout: sha, stderr: "" });
      });

      const gitHub = {
        withRead: (effect: Effect.Effect<unknown, unknown>) => effect,
        getPullRequestWithChecks: () =>
          Effect.succeed({
            summary: {
              number: 17,
              url: prUrl,
              state: "open" as const,
              headRefName: "feat/x",
              baseRefName: "main",
              title: "PR 17",
              body: "",
              isDraft: false,
            },
            headSha: sha,
            checks: [{ name: "CI", status: checksStatus, url: null }],
          }),
      } as unknown as GitHubCliShape;

      const git = {
        statusDetails: statusDetailsSpy,
        execute: executeSpy,
      } as unknown as GitCoreShape;

      const provider = {
        hasLiveRuntimeTasks: () => Effect.succeed(false),
      } as unknown as ProviderServiceShape;

      const engineLayer = OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(OrchestrationEventStoreLive),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      );
      const baseLayer = Layer.mergeAll(
        engineLayer,
        OrchestrationProjectionSnapshotQueryLive,
        OrchestrationCommandReceiptRepositoryLive,
        PullRequestAutoFixRepositoryLive,
        Layer.succeed(GitHubCli, gitHub),
        Layer.succeed(GitCore, git),
        Layer.succeed(ProviderService, provider),
      ).pipe(
        Layer.provideMerge(SqlitePersistenceMemory),
        Layer.provideMerge(ServerConfig.layerTest(home, home)),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(TestClock.layer()),
      );

      const runtime = ManagedRuntime.make(baseLayer);
      let scope: Scope.Closeable | undefined;
      asyncCleanups.push(async () => {
        if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
        await runtime.dispose();
      });

      await runtime.runPromise(TestClock.setTime(FIXED_NOW_MS).pipe(Effect.scoped));
      const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
      const repository = await runtime.runPromise(Effect.service(PullRequestAutoFixRepository));
      await runtime.runPromise(
        engine.dispatch({
          type: "project.create",
          commandId: CommandId.makeUnsafe("w16-proj"),
          projectId,
          title: "Project",
          workspaceRoot: home,
          defaultModelSelection: { provider: "codex", model: "gpt-5-codex" },
          createdAt: ISO_NOW,
        }),
      );
      await runtime.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.makeUnsafe("w16-thread"),
          threadId,
          projectId,
          title: "Chat",
          modelSelection: { provider: "codex", model: "gpt-5-codex" },
          interactionMode: "default",
          runtimeMode: "approval-required",
          branch: "feat/x",
          worktreePath: null,
          createdAt: ISO_NOW,
        }),
      );

      // Seed a corrupted non-ISO `updatedAt` row to verify startup does not poison `lastRevision` with NaN!
      const corruptRow: PullRequestAutoFixState = {
        threadId,
        pullRequestUrl: prUrl,
        status: "watching",
        pauseReason: null,
        attempts: 0,
        lastHandledHeadSha: null,
        updatedAt: "not-a-valid-timestamp",
      };
      await runtime.runPromise(repository.upsert(corruptRow));

      const services = await runtime.services();
      let completedPolls = 0;
      const clock = ServiceMap.get(services, Clock.Clock);
      const observedClock = {
        ...clock,
        sleep: (duration: Duration.Duration) => {
          if (Duration.toMillis(duration) === 60_000) completedPolls += 1;
          return clock.sleep(duration);
        },
      };
      const watcherServices = ServiceMap.add(services, Clock.Clock, observedClock);
      scope = await Effect.runPromise(Scope.make("sequential"));
      const built = await Effect.runPromise(
        Layer.buildWithScope(
          PullRequestAutoFixServiceLive.pipe(Layer.provide(Layer.succeedServices(watcherServices))),
          scope,
        ),
      );
      const autoFix = ServiceMap.get(built, PullRequestAutoFixService);

      // Poll 1: PR is green -> MUST NOT spawn git status / git rev-parse
      await expect.poll(() => completedPolls).toBeGreaterThanOrEqual(1);
      expect(statusDetailsSpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();

      // Poll 2: PR fails -> reads checkout with bounded output AND creates valid ISO updatedAt (no NaN!)
      checksStatus = "failure";
      const nextPoll = completedPolls + 1;
      await runtime.runPromise(TestClock.adjust("60 seconds").pipe(Effect.scoped));
      await expect.poll(() => completedPolls).toBeGreaterThanOrEqual(nextPoll);
      expect(statusDetailsSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy).toHaveBeenCalledTimes(1);

      const states = await runtime.runPromise(autoFix.get({ threadId }));
      expect(states.states[0]?.status).toBe("fixing");
      expect(Number.isFinite(Date.parse(states.states[0]!.updatedAt))).toBe(true);
    });
  });
});
