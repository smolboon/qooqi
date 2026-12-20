import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import {
  EnvironmentId,
  type GitRunStackedActionInput,
  type RemoteResourceReference,
} from "@qooqi/contracts";
import { SSH_RUNTIME_MAX_BYTES } from "@qooqi/shared/sshRuntime";
import { Effect, Stream } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeGitActionRunner } from "./git/gitActionRunner.ts";
import { RemoteResourcePool, type ResourceChannel } from "./hostConnections/resourcePool.ts";
import { ensureLocalSshRuntime } from "./hostConnections/sshRuntime.ts";
import {
  CurrentManagedAttachmentPrincipal,
  LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
} from "./managedAttachmentPrincipal.ts";
import { createBoundedProcessOutput } from "./provider/antigravityCli.ts";
import { makeUsagePricingSource } from "./usagePricing.ts";
import { detectLineEnding } from "./workspace/Layers/WorkspaceFileSystem.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function referenceDetectLineEnding(contents: string): "lf" | "crlf" | "cr" | "mixed" {
  const crlfCount = contents.match(/\r\n/g)?.length ?? 0;
  const lfCount = contents.match(/(?<!\r)\n/g)?.length ?? 0;
  const crCount = contents.match(/\r(?!\n)/g)?.length ?? 0;
  const styles = Number(crlfCount > 0) + Number(lfCount > 0) + Number(crCount > 0);
  if (styles > 1) return "mixed";
  if (crlfCount > 0) return "crlf";
  if (crCount > 0) return "cr";
  return "lf";
}

describe("Wave 14 HTTP bounds, queues, and allocation hardening", () => {
  it("usagePricing cancels unread error bodies and aborts chunked streams exceeding 32 MiB", async () => {
    const stateDir = await makeTempDir("qooqi-wave14-pricing-");

    // 1) HTTP 500 error cancels unread response body instead of leaking undici socket.
    let errorBodyCancelled = false;
    const errorStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("internal server error"));
      },
      cancel() {
        errorBodyCancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(errorStream, { status: 503 })),
    );

    let nowMs = 1_000_000;
    const source = makeUsagePricingSource({ stateDir, now: () => nowMs });
    const failed = await source.load();
    expect(failed.status).toBe("unavailable");
    expect(errorBodyCancelled).toBe(true);

    // 2) Chunked 200 without Content-Length cancels immediately once > 32 MiB instead of reading forever.
    let oversizedCancelled = false;
    let chunksEmitted = 0;
    const chunk = new Uint8Array(4 * 1024 * 1024);
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        oversizedCancelled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(oversizedStream, { status: 200 })),
    );

    nowMs += 20 * 60 * 1000; // Advance past 15m retry backoff.
    const oversized = await source.load();
    expect(oversized.status).toBe("unavailable");
    expect(oversizedCancelled).toBe(true);
    // 32 MiB / 4 MiB = 8 chunks fit, 9th triggers cutoff (plus at most 1 ReadableStream HWM prefetch).
    expect(chunksEmitted).toBeLessThanOrEqual(10);
  });

  it("sshRuntime bounds .sha256 responses and rejects oversized archive Content-Length upfront", async () => {
    const cacheDir = await makeTempDir("qooqi-wave14-ssh-");
    let shaCancelled = false;
    const bigShaStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(32 * 1024));
      },
      cancel() {
        shaCancelled = true;
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(bigShaStream, { status: 200 })),
    );

    await expect(
      ensureLocalSshRuntime({
        stateDir: cacheDir,
        version: "9.9.9-wave14",
        platform: "linux",
        arch: "x64",
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow(/checksum is malformed/i);
    expect(shaCancelled).toBe(true);

    // Now return a valid sha256 followed by an archive declaring > SSH_RUNTIME_MAX_BYTES.
    let archiveCancelled = false;
    const archiveStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(16));
      },
      cancel() {
        archiveCancelled = true;
      },
    });
    let callCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(`${"a".repeat(64)}  qooqi-runtime.tar.gz\n`, { status: 200 });
        }
        return new Response(archiveStream, {
          status: 200,
          headers: { "content-length": String(SSH_RUNTIME_MAX_BYTES + 1) },
        });
      }),
    );

    await expect(
      ensureLocalSshRuntime({
        stateDir: cacheDir,
        version: "9.9.9-wave14-b",
        platform: "linux",
        arch: "x64",
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow(/larger than expected/i);
    expect(archiveCancelled).toBe(true);
  });

  it("detectLineEnding matches regex reference across all edge cases", () => {
    const cases = [
      "",
      "no newlines at all",
      "line1\nline2\nline3\n",
      "line1\r\nline2\r\n",
      "line1\rline2\r",
      "line1\r\nline2\n",
      "line1\nline2\r",
      "line1\r\nline2\r",
      "\r",
      "\n",
      "\r\n",
      "trailing cr\r",
      `${"a".repeat(128)}\r\n`.repeat(2000),
      `${"b".repeat(128)}\n`.repeat(2000),
      `${"c".repeat(128)}\r\n`.repeat(1000) + "mixed\n",
    ];
    for (const sample of cases) {
      expect(detectLineEnding(sample)).toBe(referenceDetectLineEnding(sample));
    }
  });

  it("createBoundedProcessOutput trims >512 chunks across compaction with exact byte and stream fidelity", () => {
    const output = createBoundedProcessOutput(64);
    for (let i = 0; i < 600; i += 1) {
      const tag = String(i).padStart(4, "0");
      output.append(i % 2 === 0 ? "stdout" : "stderr", `${tag}\n`);
    }
    expect(output.byteLength).toBeLessThanOrEqual(64);
    const snap = output.snapshot();
    expect(Buffer.byteLength(snap.stdout, "utf8") + Buffer.byteLength(snap.stderr, "utf8")).toBe(
      output.byteLength,
    );
    expect(snap.stdout).toContain("0598\n");
    expect(snap.stderr).toContain("0599\n");
    expect(snap.stdout).not.toContain("0000\n");
  });

  it("gitActionRunner evicts receipts past COMPLETED_ACTIONS_TO_KEEP across head compaction", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runner = yield* makeGitActionRunner((input, publish) =>
            publish({
              kind: "action_finished",
              actionId: input.actionId,
              cwd: input.cwd,
              action: input.action,
              result: {
                action: input.action,
                branch: { status: "skipped_not_requested" },
                commit: { status: "skipped_no_changes" },
                push: { status: "skipped_not_requested" },
                pr: { status: "skipped_not_requested" },
              },
            }),
          );

          const base = {
            cwd: "/tmp/repo",
            action: "commit",
            recoverable: true,
          } as const;

          const runAction = (actionId: string, resume = false) =>
            Stream.runCollect(
              runner({
                ...base,
                actionId,
                ...(resume ? { resume: true } : {}),
              } as GitRunStackedActionInput),
            ).pipe(
              Effect.provideService(
                CurrentManagedAttachmentPrincipal,
                LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
              ),
            );

          // Run 340 actions (> 256 + 64 compaction threshold).
          for (let i = 0; i < 340; i += 1) {
            const events = yield* runAction(`act-${i}`);
            expect(events.length).toBeGreaterThanOrEqual(1);
          }

          // Oldest action (act-0) must have been evicted; newest action (act-339) must remain resumable.
          const oldResume = yield* Effect.exit(runAction("act-0", true));
          expect(oldResume._tag).toBe("Failure");

          const recentEvents = yield* runAction("act-339", true);
          expect(recentEvents.length).toBeGreaterThanOrEqual(1);
        }),
      ),
    );
  });

  it("RemoteResourcePool cleans up response close listeners on authorization failure", async () => {
    let openCalls = 0;
    const channel: ResourceChannel = {
      environmentId: "env-wave14",
      expiresAtSeconds: Math.floor(Date.now() / 1000) + 300,
      open: async () => {
        openCalls += 1;
        return new PassThrough();
      },
      authorize: async () => {
        throw new Error("denied");
      },
    };
    const pool = new RemoteResourcePool({ channel });
    try {
      const req = Object.assign(new EventEmitter(), {
        method: "GET",
        headers: {},
      }) as unknown as http.IncomingMessage;
      const res = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy: vi.fn(),
      }) as unknown as http.ServerResponse;
      const ref: RemoteResourceReference = {
        environmentId: EnvironmentId.makeUnsafe("env-wave14"),
        resource: { kind: "attachment", attachmentId: "att-1" },
      };

      await expect(pool.forward(req, res, ref)).rejects.toThrow("denied");
      expect(res.listenerCount("close")).toBe(0);
      expect(openCalls).toBe(0);
    } finally {
      pool.close();
    }
  });
});
