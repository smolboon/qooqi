import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as Http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isBackendStartupReadyResponse } from "./backendStartupReadiness";
import { startDesktopBackendShutdownRequest } from "./backendShutdown";
import { BetaDiagnostics } from "./betaDiagnostics";
import {
  discardResponseBody,
  readBoundedResponseJson,
  ResponseBodyTooLargeError,
} from "./httpResponseBounds";
import { ProductAnalytics } from "./productAnalytics";
import { ReliabilityReporter } from "./reliabilityReporter";
import {
  installResumableUpdateDownloader,
  type ResumableDownloaderTarget,
} from "./resumableUpdateDownload";
import {
  buildDeterministicZip,
  exportSanitizedBackup,
  parseZipArchive,
  SanitizedBackupLimitError,
} from "./sanitizedBackupExport";

const tempDirs: string[] = [];
const reporters: ReliabilityReporter[] = [];
const analyticsList: ProductAnalytics[] = [];
const diagnosticsList: BetaDiagnostics[] = [];
const servers: Http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTrackedStreamResponse(input: {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly chunks: readonly Uint8Array[];
}): {
  readonly response: Response;
  readonly isCancelled: () => boolean;
  readonly pulledChunks: () => number;
} {
  let cancelled = false;
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= input.chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(input.chunks[pulled]!);
      pulled += 1;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status: input.status ?? 200,
      ...(input.headers ? { headers: input.headers } : {}),
    }),
    isCancelled: () => cancelled,
    pulledChunks: () => pulled,
  };
}

beforeEach(() => {
  vi.stubEnv("QOOQI_ENABLE_HOSTED_SERVICES", "1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const reporter of reporters.splice(0)) reporter.dispose();
  for (const analytics of analyticsList.splice(0)) analytics.dispose();
  for (const diag of diagnosticsList.splice(0)) await diag.dispose(0);
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Wave 17 HTTP response bounds & socket release", () => {
  it("rejects declared oversized Content-Length immediately and cancels the stream", async () => {
    const tracked = makeTrackedStreamResponse({
      headers: { "content-length": "1048576" },
      chunks: [new TextEncoder().encode('{"ok":true}')],
    });
    await expect(readBoundedResponseJson(tracked.response, 1024)).rejects.toBeInstanceOf(
      ResponseBodyTooLargeError,
    );
    expect(tracked.isCancelled()).toBe(true);
    expect(tracked.pulledChunks()).toBe(0);
  });

  it("cancels streamed body mid-flight when actual bytes exceed maxBytes without Content-Length", async () => {
    const chunk = new Uint8Array(600).fill(0x61); // 'a'
    const tracked = makeTrackedStreamResponse({
      chunks: [chunk, chunk, chunk, chunk],
    });
    await expect(readBoundedResponseJson(tracked.response, 1024)).rejects.toBeInstanceOf(
      ResponseBodyTooLargeError,
    );
    expect(tracked.isCancelled()).toBe(true);
    expect(tracked.pulledChunks()).toBeLessThanOrEqual(2);
  });

  it("reads valid multi-chunk UTF-8 JSON within byte budget", async () => {
    const encoder = new TextEncoder();
    const tracked = makeTrackedStreamResponse({
      chunks: [encoder.encode('{"stored":'), encoder.encode('true,"label":"ok"}')],
    });
    await expect(readBoundedResponseJson(tracked.response, 1024)).resolves.toEqual({
      stored: true,
      label: "ok",
    });
    expect(tracked.isCancelled()).toBe(false);
  });

  it("discardResponseBody cancels unread streams and swallows cancel errors", async () => {
    const tracked = makeTrackedStreamResponse({
      chunks: [new TextEncoder().encode("unused")],
    });
    await discardResponseBody(tracked.response);
    expect(tracked.isCancelled()).toBe(true);

    const throwingResponse = {
      body: {
        cancel: async () => {
          throw new Error("already closed");
        },
      },
    } as unknown as Response;
    await expect(discardResponseBody(throwingResponse)).resolves.toBeUndefined();
  });

  it("backendStartupReadiness cancels non-OK and oversized health responses", async () => {
    const errorTracked = makeTrackedStreamResponse({
      status: 503,
      chunks: [new TextEncoder().encode("unavailable")],
    });
    await expect(isBackendStartupReadyResponse(errorTracked.response)).resolves.toBe(false);
    expect(errorTracked.isCancelled()).toBe(true);

    const bigChunk = new Uint8Array(40 * 1024).fill(0x20);
    const oversizedTracked = makeTrackedStreamResponse({
      status: 200,
      chunks: [bigChunk, bigChunk],
    });
    await expect(isBackendStartupReadyResponse(oversizedTracked.response)).resolves.toBe(false);
    expect(oversizedTracked.isCancelled()).toBe(true);
  });
});

describe("Wave 17 telemetry & diagnostics hardening", () => {
  it("ReliabilityReporter cancels unread error responses and rejects oversized receipts", async () => {
    const homeDir = makeTempDir("qooqi-w17-rel-");
    const nonOk = makeTrackedStreamResponse({
      status: 503,
      chunks: [new TextEncoder().encode("service down")],
    });
    const oversized = makeTrackedStreamResponse({
      status: 200,
      headers: { "content-length": String(128 * 1024) },
      chunks: [new TextEncoder().encode('{"stored":true}')],
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(nonOk.response)
      .mockResolvedValueOnce(oversized.response);
    const reporter = new ReliabilityReporter({
      homeDir,
      channel: "stable",
      appVersion: "1.5.1",
      platform: "darwin",
      fetcher,
    });
    reporters.push(reporter);
    reporter.setEnabled(true);
    reporter.track({ code: "backend.spawn_failed" });

    await reporter.flush();
    expect(nonOk.isCancelled()).toBe(true);

    // Trigger second flush with a fresh instance restoring the persisted spool.
    reporter.dispose();
    const second = new ReliabilityReporter({
      homeDir,
      channel: "stable",
      appVersion: "1.5.1",
      platform: "darwin",
      fetcher: vi.fn<typeof fetch>().mockResolvedValueOnce(oversized.response),
    });
    reporters.push(second);
    second.setEnabled(true, { restorePending: true });
    await second.flush();
    expect(oversized.isCancelled()).toBe(true);
    const spool = JSON.parse(
      readFileSync(join(homeDir, "product-analytics", "reliability.json"), "utf8"),
    ) as unknown[];
    expect(spool).toHaveLength(1);
  });

  it("ProductAnalytics cancels unread 200 and non-OK response bodies", async () => {
    const homeDir = makeTempDir("qooqi-w17-pa-");
    const nonOk = makeTrackedStreamResponse({
      status: 502,
      chunks: [new TextEncoder().encode("bad gateway")],
    });
    const okPlain = makeTrackedStreamResponse({
      status: 200,
      chunks: [new TextEncoder().encode("ok")],
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(nonOk.response)
      .mockResolvedValueOnce(okPlain.response);
    const analytics = new ProductAnalytics({
      homeDir,
      channel: "stable",
      appVersion: "1.5.1",
      platform: "darwin",
      fetcher,
    });
    analyticsList.push(analytics);
    analytics.initialize();
    analytics.setEnabled(true);
    analytics.track({ event: "performance.startup", outcome: "succeeded", durationMs: 120 });

    await analytics.flush();
    expect(nonOk.isCancelled()).toBe(true);

    // Fresh instance flushes the persisted event with 200 OK (no cohort header).
    analytics.dispose();
    const second = new ProductAnalytics({
      homeDir,
      channel: "stable",
      appVersion: "1.5.1",
      platform: "darwin",
      fetcher: vi.fn<typeof fetch>().mockResolvedValueOnce(okPlain.response),
    });
    analyticsList.push(second);
    second.initialize();
    await second.flush();
    expect(okPlain.isCancelled()).toBe(true);
  });

  it("BetaDiagnostics cancels unread upload response bodies and clears dispose timer promptly", async () => {
    vi.useFakeTimers();
    const homeDir = makeTempDir("qooqi-w17-diag-");
    const uploadResponse = makeTrackedStreamResponse({
      status: 200,
      chunks: [new TextEncoder().encode("accepted")],
    });
    let resolveFetch!: (response: Response) => void;
    const fetchPromise = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => fetchPromise),
    );

    const diag = new BetaDiagnostics({
      homeDir,
      appVersion: "1.5.1-remote.1",
      platform: "darwin",
      arch: "arm64",
    });
    diagnosticsList.push(diag);
    diag.track("app.start", { kind: "lifecycle" });

    const inFlight = diag.flush(5_000);
    const disposePromise = diag.dispose(3_000);
    resolveFetch(uploadResponse.response);
    await inFlight;
    await disposePromise;

    expect(uploadResponse.isCancelled()).toBe(true);
    // Dispose's 3s deadline timer was cleared once the in-flight flush settled.
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Wave 17 backup ZIP bomb defense & symlink safety", () => {
  it("rejects deflate ZIP bombs during parseZipArchive before allocating full expansion", async () => {
    // Build a valid ZIP with one entry, then patch its compressed data with a
    // highly compressible deflate stream that inflates past maxUncompressedBytes.
    const bombRaw = Buffer.alloc(256 * 1024, 0x41);
    const bombDeflated = deflateRawSync(bombRaw);
    const valid = await buildDeterministicZip([
      { name: "settings.json", data: Buffer.from('{"ok":true}\n', "utf8") },
    ]);
    // Verify normal archive parses under tight limit, then fails when limit < size.
    await expect(
      parseZipArchive(valid.zipBytes, { maxUncompressedBytes: 1024, maxFileCount: 10 }),
    ).resolves.toHaveLength(1);
    await expect(
      parseZipArchive(valid.zipBytes, { maxUncompressedBytes: 4, maxFileCount: 10 }),
    ).rejects.toBeInstanceOf(SanitizedBackupLimitError);

    // Construct a minimal crafted ZIP claiming uncompressedSize=16 while the
    // deflate stream actually expands to 256 KiB.
    const nameBytes = Buffer.from("bomb.json", "utf8");
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(bombDeflated.byteLength, 18);
    localHeader.writeUInt32LE(16, 22);
    localHeader.writeUInt16LE(nameBytes.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralOffset = localHeader.byteLength + nameBytes.byteLength + bombDeflated.byteLength;
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(bombDeflated.byteLength, 20);
    centralHeader.writeUInt32LE(16, 24);
    centralHeader.writeUInt16LE(nameBytes.byteLength, 28);
    centralHeader.writeUInt32LE(0, 42);

    const centralSize = centralHeader.byteLength + nameBytes.byteLength;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(centralOffset, 16);

    const craftedZip = Buffer.concat([
      localHeader,
      nameBytes,
      bombDeflated,
      centralHeader,
      nameBytes,
      eocd,
    ]);
    await expect(
      parseZipArchive(craftedZip, { maxUncompressedBytes: 1024, maxFileCount: 10 }),
    ).rejects.toBeInstanceOf(SanitizedBackupLimitError);
  });

  it("refuses writing backup ZIP to a symbolic link outputPath", async () => {
    const root = makeTempDir("qooqi-w17-backup-");
    const outTarget = join(root, "target.zip");
    const outLink = join(root, "link.zip");
    writeFileSync(outTarget, "keep");
    const home = makeTempDir("qooqi-w17-backup-home-");
    writeFileSync(join(home, "settings.json"), '{"theme":"dark"}\n');
    symlinkSync(outTarget, outLink);

    await expect(exportSanitizedBackup(home, { outputPath: outLink })).rejects.toThrow(
      /symbolic link/i,
    );
    expect(readFileSync(outTarget, "utf8")).toBe("keep");
  });
});

describe("Wave 17 resumable update download & backend shutdown hardening", () => {
  it("aborts retry backoff immediately on cancellation and tolerates post-detach response errors", async () => {
    const dir = makeTempDir("qooqi-w17-upd-");
    const destination = join(dir, "update.zip");
    let capturedResponse: (EventEmitter & { pause: () => void; resume: () => void }) | null = null;

    const target: ResumableDownloaderTarget = {
      httpExecutor: {
        download: async () => destination,
        createRequest: (_options, callback) => {
          const req = new EventEmitter() as EventEmitter & {
            end: () => void;
            abort: () => void;
          };
          req.abort = () => {
            req.emit("abort");
            // Simulate a late response error after abort/detach: must not throw uncaught!
            capturedResponse?.emit("error", new Error("aborted after detach"));
          };
          req.end = () => {
            queueMicrotask(() => {
              const res = new EventEmitter() as EventEmitter & {
                statusCode: number;
                headers: Record<string, string>;
                pause: () => void;
                resume: () => void;
              };
              res.statusCode = 200;
              res.headers = { "content-length": "100" };
              res.pause = () => undefined;
              res.resume = () => undefined;
              capturedResponse = res;
              callback(res);
              res.emit("data", Buffer.from("partial"));
              // Drop connection prematurely to trigger a long retry backoff.
              res.emit("aborted");
            });
          };
          return req as never;
        },
      },
    };

    installResumableUpdateDownloader(
      target,
      { retryBaseDelayMs: 60_000, retryMaxDelayMs: 60_000, idleTimeoutMs: 5_000 },
      {},
    );

    let cancelHandler: (() => void) | undefined;
    let cancelled = false;
    const cancellationToken = {
      get cancelled() {
        return cancelled;
      },
      createPromise<T>(
        callback: (
          resolve: (value: T) => void,
          reject: (error: Error) => void,
          onCancel: (handler: () => void) => void,
        ) => void,
      ): Promise<T> {
        return new Promise<T>((resolve, reject) => {
          callback(resolve, reject, (handler) => {
            cancelHandler = handler;
          });
        });
      },
    };

    const startedAt = performance.now();
    const downloadPromise = target.httpExecutor!.download(
      new URL("https://example.invalid/update.zip"),
      destination,
      { cancellationToken },
    );

    // Wait briefly for the first attempt to drop into the 60s retry backoff, then cancel.
    await new Promise((resolve) => setTimeout(resolve, 40));
    cancelled = true;
    cancelHandler?.();
    await downloadPromise;

    // Must unwind immediately instead of sitting in the 60s retry timer.
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it("startDesktopBackendShutdownRequest handles cancellation cleanly without unhandled errors", async () => {
    const server = Http.createServer((_req, res) => {
      res.writeHead(202);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");

    const pending = startDesktopBackendShutdownRequest({
      backendHttpUrl: `http://127.0.0.1:${address.port}`,
      shutdownToken: "test-shutdown-token",
    });
    const outcome = await pending.outcome;
    expect(outcome).toEqual({ type: "response", statusCode: 202 });
    pending.cancel();
  });
});
