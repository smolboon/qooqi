import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";

import type {
  HostAuthorizationSnapshot,
  LocalVoiceModelId,
  LocalVoiceModelManifest,
  VoiceDictationRequest,
} from "@qooqi/contracts";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRemoteAuthorization } from "./cloudflare/authorization.ts";
import { startCloudflareConnector } from "./cloudflare/connector.ts";
import { startCloudflareIngress } from "./cloudflare/ingress.ts";
import {
  fetchExternalMcpWithTimeout,
  readExternalMcpClientCredential,
  readExternalMcpResponseText,
  serveExternalMcpStdio,
  writeExternalMcpClientCredential,
} from "./externalMcp/bridge.ts";
import { buildExternalMcpOverviewProjects } from "./externalMcp/overview.ts";
import {
  computeExternalMcpRuntimeProof,
  EXTERNAL_MCP_RUNTIME_CHALLENGE_HEADER,
} from "./externalMcp/runtimeProof.ts";
import {
  buildVaultCliEnvironment,
  defaultVaultCliRunner,
} from "./externalPasswordVaults/cliProcessRunner.ts";
import { ExternalPasswordVaultError } from "./externalPasswordVaults/errors.ts";
import {
  matchAnyItemOrigin,
  matchAnyItemOriginParsed,
  parseStrictOrigin,
} from "./externalPasswordVaults/originMatcher.ts";
import type { RemoteTlsServer } from "./remoteTransport/tunnel.ts";
import { clearRegisteredSecrets } from "./secrets/runtimeSecretRedaction.ts";
import { makeSkillsInstallerServiceLayer } from "./skillsInstaller/Layers/SkillsInstallerService.ts";
import { SkillsInstallerService } from "./skillsInstaller/Services/SkillsInstallerService.ts";
import {
  validateSkillDirectory,
  validateSkillZipArchive,
} from "./skillsInstaller/skillArchiveValidator.ts";
import { buildTestZip } from "./skillsInstaller/skillsInstaller.testUtils.ts";
import { readSkillsLockfile, SKILLS_LOCKFILE_MAX_BYTES } from "./skillsInstaller/skillsLockfile.ts";
import { encodePcm16AsWav } from "./voiceDictation/audioValidation.ts";
import {
  CLOUD_VOICE_MAX_RESPONSE_BYTES,
  transcribeWithCloudProvider,
  VoiceDictationCredentialStore,
} from "./voiceDictation/cloudTranscriptionProviders.ts";
import {
  PINNED_LOCAL_VOICE_MODEL_CATALOG,
  VoiceModelManager,
} from "./voiceDictation/modelCatalog.ts";
import {
  SHERPA_WORKER_MAX_RPC_BUFFER_BYTES,
  SherpaOnnxWorkerHost,
} from "./voiceDictation/sherpaOnnxWorkerHost.ts";
import {
  readVoicePrivateJsonFile,
  VOICE_PRIVATE_JSON_MAX_BYTES,
} from "./voiceDictation/voiceModelsPaths.ts";

function makeWavRequest(overrides: Partial<VoiceDictationRequest> = {}): VoiceDictationRequest {
  const wav = encodePcm16AsWav(Buffer.alloc(160, 0x07), 16_000, 1);
  return {
    mimeType: "audio/wav",
    sampleRateHz: 16_000,
    channels: 1,
    durationMs: 1_000,
    audioBase64: wav.toString("base64"),
    allowFallback: true,
    ...overrides,
  };
}

function sha256Hex(bytes: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeTestModelCatalog(
  vadBytes: Buffer,
): Readonly<Record<LocalVoiceModelId, LocalVoiceModelManifest>> {
  const dummy = Buffer.from("dummy");
  return {
    "parakeet-tdt-0.6b-v3-int8": {
      ...PINNED_LOCAL_VOICE_MODEL_CATALOG["parakeet-tdt-0.6b-v3-int8"],
      totalMaxBytes: 1024,
      artifacts: [
        {
          fileName: "encoder.int8.onnx",
          url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/test/encoder.int8.onnx",
          sha256: sha256Hex(dummy),
          expectedBytes: dummy.byteLength,
          maxBytes: 512,
        },
      ],
    },
    "whisper-turbo-int8": {
      ...PINNED_LOCAL_VOICE_MODEL_CATALOG["whisper-turbo-int8"],
      totalMaxBytes: 1024,
      artifacts: [
        {
          fileName: "turbo-encoder.int8.onnx",
          url: "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-turbo/resolve/test/turbo-encoder.int8.onnx",
          sha256: sha256Hex(dummy),
          expectedBytes: dummy.byteLength,
          maxBytes: 512,
        },
      ],
    },
    "silero-vad-v5": {
      ...PINNED_LOCAL_VOICE_MODEL_CATALOG["silero-vad-v5"],
      totalMaxBytes: 1024,
      artifacts: [
        {
          fileName: "silero_vad_v5.onnx",
          url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad_v5.onnx",
          sha256: sha256Hex(vadBytes),
          expectedBytes: vadBytes.byteLength,
          maxBytes: 512,
        },
      ],
    },
  };
}

describe("Wave 16 hardening: voiceDictation, externalMcp, externalPasswordVaults, skillsInstaller, cloudflare", () => {
  const tempDirs: string[] = [];
  const hostsToDispose: SherpaOnnxWorkerHost[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    clearRegisteredSecrets();
    vi.unstubAllEnvs();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearRegisteredSecrets();
    while (hostsToDispose.length > 0) {
      await hostsToDispose.pop()?.dispose();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.chmod(dir, 0o700).catch(() => undefined);
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe("voiceDictation bounds, teardown, and containment", () => {
    it("caps streamed cloud responses, discards stalled bodies on mid-stream timeout, and handles bodiless responses without arrayBuffer", async () => {
      let oversizedCancelled = false;
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(256 * 1024));
        },
        cancel() {
          oversizedCancelled = true;
        },
      });

      await expect(
        transcribeWithCloudProvider({
          provider: "groq",
          request: makeWavRequest(),
          apiKey: "gsk_wave16_oversized_key_1234",
          fetchImpl: async () => new Response(oversizedStream, { status: 200 }),
        }),
      ).rejects.toMatchObject({
        code: "PROVIDER_HTTP_ERROR",
        provider: "groq",
      });
      expect(oversizedCancelled).toBe(true);
      expect(CLOUD_VOICE_MAX_RESPONSE_BYTES).toBe(1024 * 1024);

      // Mid-stream body stall after headers must time out cleanly as PROVIDER_TIMEOUT and cancel stream.
      let stalledCancelled = false;
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"text":"partial'));
        },
        cancel() {
          stalledCancelled = true;
        },
      });
      await expect(
        transcribeWithCloudProvider({
          provider: "elevenlabs",
          request: makeWavRequest(),
          apiKey: "xi_wave16_stalled_body_1234",
          timeoutMs: 40,
          fetchImpl: async () => new Response(stalledStream, { status: 200 }),
        }),
      ).rejects.toMatchObject({
        code: "PROVIDER_TIMEOUT",
        provider: "elevenlabs",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(stalledCancelled).toBe(true);

      // Bodiless response (body === null) must not call response.arrayBuffer().
      const bodilessResponse = new Response(null, { status: 200 });
      const arrayBufferSpy = vi.spyOn(bodilessResponse, "arrayBuffer");
      await expect(
        transcribeWithCloudProvider({
          provider: "groq",
          request: makeWavRequest(),
          apiKey: "gsk_wave16_bodiless_key_1234",
          fetchImpl: async () => bodilessResponse,
        }),
      ).rejects.toMatchObject({
        code: "PROVIDER_HTTP_ERROR",
      });
      expect(arrayBufferSpy).not.toHaveBeenCalled();
    });

    it("keeps VoiceDictationCredentialStore in-memory state consistent when persist fails", async () => {
      if (process.platform === "win32") return;
      const parent = await makeTempDir("qooqi-w16-voice-cred-");
      const target = await makeTempDir("qooqi-w16-voice-cred-target-");
      const symlinkRoot = path.join(parent, "voice-models");
      await fs.symlink(target, symlinkRoot);

      const store = new VoiceDictationCredentialStore({ rootDir: symlinkRoot });
      await expect(store.setApiKey("groq", "gsk_wave16_should_not_commit")).rejects.toMatchObject({
        code: "STORAGE_ERROR",
      });

      // Replace symlink with a real directory and confirm failed key was NOT cached in memory.
      await fs.rm(symlinkRoot);
      await fs.mkdir(symlinkRoot, { mode: 0o700 });
      expect(await store.getApiKey("groq")).toBeNull();
    });

    it("discards unread model download streams on pre-stream errors, aborts stalled streams cleanly, and rejects symlinked models dir", async () => {
      const rootDir = await makeTempDir("qooqi-w16-model-cat-");
      const vadBytes = Buffer.from("wave16-verified-vad-bytes");
      const catalog = makeTestModelCatalog(vadBytes);

      // 1. Mid-stream abort must cancel the stream and report ABORTED (not CHECKSUM_MISMATCH).
      let abortedCancelled = false;
      const abortController = new AbortController();
      const stalledManager = new VoiceModelManager({
        rootDir,
        catalog,
        resolveHostAddresses: async () => ["140.82.121.4"],
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(vadBytes.subarray(0, 6));
                setTimeout(() => abortController.abort(), 15);
              },
              cancel() {
                abortedCancelled = true;
              },
            }),
            { status: 200 },
          ),
      });
      await expect(
        stalledManager.downloadModel("silero-vad-v5", { signal: abortController.signal }),
      ).rejects.toMatchObject({ code: "ABORTED" });
      expect(abortedCancelled).toBe(true);
      expect(await fs.readdir(path.join(rootDir, "staging"))).toEqual([]);

      // 2. Compressed content-encoding rejection discards the unread stream body.
      let gzipCancelled = false;
      const gzipManager = new VoiceModelManager({
        rootDir,
        catalog,
        resolveHostAddresses: async () => ["140.82.121.4"],
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(vadBytes);
              },
              cancel() {
                gzipCancelled = true;
              },
            }),
            { status: 200, headers: { "content-encoding": "gzip" } },
          ),
      });
      await expect(gzipManager.downloadModel("silero-vad-v5")).rejects.toMatchObject({
        code: "PROVIDER_HTTP_ERROR",
      });
      expect(gzipCancelled).toBe(true);

      // 3. Symlinked models/ directory is refused by getInstalledModel, verifyInstalledModel, and removeModel.
      if (process.platform !== "win32") {
        const externalDir = await makeTempDir("qooqi-w16-model-external-");
        const victimDir = path.join(externalDir, "silero-vad-v5");
        await fs.mkdir(victimDir, { recursive: true });
        await fs.writeFile(path.join(victimDir, "silero_vad_v5.onnx"), vadBytes);

        const symlinkRoot = await makeTempDir("qooqi-w16-model-sym-");
        await fs.symlink(externalDir, path.join(symlinkRoot, "models"));
        await fs.writeFile(
          path.join(symlinkRoot, "registry.json"),
          JSON.stringify({
            version: 1,
            models: {
              "silero-vad-v5": {
                modelId: "silero-vad-v5",
                version: "v5",
                installedAt: "2026-12-20T00:00:00.000Z",
                totalBytes: vadBytes.byteLength,
                artifacts: [
                  {
                    fileName: "silero_vad_v5.onnx",
                    sha256: sha256Hex(vadBytes),
                    sizeBytes: vadBytes.byteLength,
                  },
                ],
              },
            },
          }),
          { mode: 0o600 },
        );

        const symManager = new VoiceModelManager({
          rootDir: symlinkRoot,
          catalog,
          resolveHostAddresses: async () => ["140.82.121.4"],
        });
        expect(await symManager.getInstalledModel("silero-vad-v5")).toBeNull();
        expect(await symManager.verifyInstalledModel("silero-vad-v5")).toBe(false);
        await expect(symManager.removeModel("silero-vad-v5")).rejects.toMatchObject({
          code: "STORAGE_ERROR",
        });
        // External victim directory must remain untouched!
        expect((await fs.stat(path.join(victimDir, "silero_vad_v5.onnx"))).isFile()).toBe(true);
      }

      // 4. Oversized voice private JSON files are refused before reading into memory.
      const bigJsonDir = await makeTempDir("qooqi-w16-big-json-");
      const bigFile = path.join(bigJsonDir, "registry.json");
      const fh = await fs.open(bigFile, "w");
      try {
        await fh.truncate(VOICE_PRIVATE_JSON_MAX_BYTES + 1);
      } finally {
        await fh.close();
      }
      await expect(readVoicePrivateJsonFile(bigJsonDir, "registry.json")).rejects.toMatchObject({
        code: "STORAGE_ERROR",
      });
    });

    it("rejects oversized sherpa worker RPC frames before full decode and removes abort listeners on timeout", async () => {
      const tempDir = await makeTempDir("qooqi-w16-sherpa-");
      const workerScript = path.join(tempDir, "worker.cjs");
      await fs.writeFile(
        workerScript,
        `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.params && req.params.prompt === "FLOOD_STDOUT") {
    process.stdout.write(Buffer.alloc(${SHERPA_WORKER_MAX_RPC_BUFFER_BYTES + 4096}, 0x61));
    return;
  }
  if (req.params && req.params.prompt === "STALL") {
    setInterval(() => {}, 60_000);
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true, text: "ok-after-recovery" }) + "\\n");
});
`,
        "utf8",
      );

      const host = new SherpaOnnxWorkerHost({
        workerLaunch: { command: process.execPath, args: [workerScript] },
        utteranceTimeoutMs: 120,
        idleUnloadMs: 60_000,
      });
      hostsToDispose.push(host);

      // 1. Oversized RPC frame triggers WORKER_PROTOCOL_ERROR and tears down worker.
      await expect(
        host.transcribe({
          request: makeWavRequest({ prompt: "FLOOD_STDOUT" }),
          modelId: "parakeet-tdt-0.6b-v3-int8",
          modelDir: tempDir,
        }),
      ).rejects.toMatchObject({ code: "WORKER_PROTOCOL_ERROR" });

      // 2. Timeout cleans up caller AbortSignal listener cleanly.
      const callerAbort = new AbortController();
      const removeSpy = vi.spyOn(callerAbort.signal, "removeEventListener");
      await expect(
        host.transcribe({
          request: makeWavRequest({ prompt: "STALL" }),
          modelId: "parakeet-tdt-0.6b-v3-int8",
          modelDir: tempDir,
          signal: callerAbort.signal,
        }),
      ).rejects.toMatchObject({ code: "WORKER_TIMEOUT" });
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

      // 3. Clean respawn succeeds after both failures.
      const recovered = await host.transcribe({
        request: makeWavRequest(),
        modelId: "parakeet-tdt-0.6b-v3-int8",
        modelDir: tempDir,
      });
      expect(recovered.text).toBe("ok-after-recovery");
    });
  });

  describe("externalMcp bridge bounds, cancellation, and overview throughput", () => {
    it("caps external MCP response bodies, discards late responses after timeout, and discards HTTP 202 bodies", async () => {
      // 1. Declared Content-Length overflow cancels body and rejects.
      let declaredCancelled = false;
      const declaredOversized = new Response(
        new ReadableStream({
          cancel() {
            declaredCancelled = true;
          },
        }),
        { headers: { "content-length": "4096" } },
      );
      await expect(
        readExternalMcpResponseText(declaredOversized, 1_000, { maxBytes: 128 }),
      ).rejects.toThrow(/exceeded the 128-byte limit/);
      expect(declaredCancelled).toBe(true);

      // 2. Streamed overflow cancels body and rejects.
      let streamedCancelled = false;
      const streamedOversized = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(40));
          },
          cancel() {
            streamedCancelled = true;
          },
        }),
      );
      await expect(
        readExternalMcpResponseText(streamedOversized, 1_000, { maxBytes: 64 }),
      ).rejects.toThrow(/exceeded the 64-byte limit/);
      expect(streamedCancelled).toBe(true);

      // 3. Late-arriving Response after fetchExternalMcpWithTimeout times out has its body discarded.
      let lateResolve!: (value: Response) => void;
      const latePromise = new Promise<Response>((resolve) => {
        lateResolve = resolve;
      });
      await expect(
        fetchExternalMcpWithTimeout(
          () => latePromise,
          new URL("http://127.0.0.1:3773/slow"),
          {},
          15,
        ),
      ).rejects.toThrow(/did not respond/);

      let lateCancelled = false;
      lateResolve(
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              lateCancelled = true;
            },
          }),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(lateCancelled).toBe(true);
    });

    it("cancels restart-recovery backoff promptly on notifications/cancelled and discards 202 response bodies", async () => {
      const baseDir = await makeTempDir("qooqi-w16-mcp-bridge-");
      const runtimeSecret = "wave16-bridge-runtime-secret-000001";
      const userdataDir = path.join(baseDir, "userdata");
      await fs.mkdir(userdataDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(userdataDir, "server-runtime.json"),
        JSON.stringify({
          version: 1,
          pid: process.pid,
          host: "127.0.0.1",
          port: 3773,
          origin: "http://127.0.0.1:3773",
          startedAt: new Date().toISOString(),
          externalMcpRuntimeSecret: runtimeSecret,
        }),
        { mode: 0o600 },
      );
      await writeExternalMcpClientCredential(baseDir, {
        integrationId: "w16-cancel-test",
        name: "Wave 16",
        credential: "syn_mcp_v1_wave16_cancel",
        expiresAt: "2027-01-01T00:00:00.000Z" as never,
      });

      const stdin = new PassThrough();
      let enteredBackoff = false;
      let acceptedBodyCancelled = false;
      const output: string[] = [];

      const serving = serveExternalMcpStdio({
        baseDir,
        stdin,
        stdout: new Writable({
          write: (chunk, _enc, done) => {
            output.push(String(chunk));
            done();
          },
        }),
        stderr: new Writable({ write: (_chunk, _enc, done) => done() }),
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/api/mcp/external/runtime-challenge")) {
            const nonce = new Headers(init?.headers).get(EXTERNAL_MCP_RUNTIME_CHALLENGE_HEADER)!;
            return Response.json({ proof: computeExternalMcpRuntimeProof(runtimeSecret, nonce) });
          }
          const body = JSON.parse(String(init?.body)) as { id?: string; method?: string };
          if (body.method === "notifications/initialized") {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array(8));
                },
                cancel() {
                  acceptedBodyCancelled = true;
                },
              }),
              { status: 202 },
            );
          }
          enteredBackoff = true;
          throw new TypeError("transient disconnect triggering backoff");
        },
      });

      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "retry-1", method: "ping" })}\n`);

      await vi.waitFor(() => expect(enteredBackoff).toBe(true), { timeout: 2_000 });
      const cancelStartedAt = performance.now();
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "retry-1" } })}\n`,
      );
      stdin.end();
      await serving;

      // Cancellation during the 250ms retry backoff must return immediately, not wait 250ms.
      expect(performance.now() - cancelStartedAt).toBeLessThan(150);
      expect(acceptedBodyCancelled).toBe(true);
      expect(output).toEqual([]);

      // Oversized credential file is rejected before reading.
      const oversizedDir = await makeTempDir("qooqi-w16-mcp-oversized-");
      const credDir = path.join(oversizedDir, "mcp", "credentials");
      await fs.mkdir(credDir, { recursive: true, mode: 0o700 });
      const credPath = path.join(credDir, "big.json");
      const fh = await fs.open(credPath, "w", 0o600);
      try {
        await fh.truncate(128 * 1024);
      } finally {
        await fh.close();
      }
      await expect(readExternalMcpClientCredential(oversizedDir, "big")).rejects.toThrow(
        /exceeds maximum allowed size/,
      );
    });

    it("sorts overview recent threads deterministically with fast lexicographic comparison", () => {
      const projects = [{ id: "p1", title: "Project 1", workspaceRoot: "/tmp/p1" }];
      const threads = Array.from({ length: 2_000 }, (_, i) => ({
        id: `t-${i}`,
        projectId: "p1",
        title: `Thread ${i}`,
        updatedAt: `2026-12-${String((i % 28) + 1).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
        archivedAt: null,
        latestTurn: i % 10 === 0 ? { state: "running" } : null,
      }));
      const allowedProjectIds = new Set(["p1"]);

      const startedAt = performance.now();
      const result = buildExternalMcpOverviewProjects({
        projects,
        threads,
        allowedProjectIds,
        includeThreadMetadata: true,
      });
      const elapsedMs = performance.now() - startedAt;

      expect(result).toHaveLength(1);
      expect(result[0]?.threads).toEqual({ total: 2_000, active: 200 });
      expect(result[0]?.recentThreads).toHaveLength(5);
      const timestamps = result[0]!.recentThreads!.map((t) => t.updatedAt);
      expect(timestamps).toEqual([...timestamps].toSorted((a, b) => (b < a ? -1 : b > a ? 1 : 0)));
      expect(elapsedMs).toBeLessThan(100);
    });
  });

  describe("externalPasswordVaults process teardown and pre-parsed origin matching", () => {
    it("aborts a running vault CLI child via AbortSignal and tears down its process tree", async () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 60);

      let caught: unknown;
      const startedAt = performance.now();
      try {
        await defaultVaultCliRunner({
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 30000)"],
          env: buildVaultCliEnvironment(process.env),
          timeoutMs: 10_000,
          signal: controller.signal,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ExternalPasswordVaultError);
      expect((caught as ExternalPasswordVaultError).code).toBe("CLI_TIMEOUT");
      expect(performance.now() - startedAt).toBeLessThan(3_000);
    });

    it("preserves exact match parity while avoiding redundant target origin reparsing", () => {
      const targetUrl = "https://auth.staging.acme.co.uk/login";
      const parsedTarget = parseStrictOrigin(targetUrl);
      expect(parsedTarget.ok).toBe(true);
      if (!parsedTarget.ok) return;

      const items = Array.from({ length: 400 }, (_, index) => [
        `https://app-${index}.example.org`,
        `https://portal-${index}.other.com`,
        index === 399 ? "https://dashboard.acme.co.uk" : `https://svc-${index}.github.io`,
      ]);

      for (const origins of items) {
        expect(matchAnyItemOriginParsed(origins, parsedTarget.origin)).toEqual(
          matchAnyItemOrigin(origins, targetUrl),
        );
      }

      const startParsed = performance.now();
      let matchedCount = 0;
      for (let round = 0; round < 20; round += 1) {
        for (const origins of items) {
          if (matchAnyItemOriginParsed(origins, parsedTarget.origin).matched) {
            matchedCount += 1;
          }
        }
      }
      const parsedMs = performance.now() - startParsed;
      expect(matchedCount).toBe(20);
      expect(parsedMs).toBeLessThan(1_000);
    });
  });

  describe("skillsInstaller symlink containment and archive/lockfile bounds", () => {
    it("rejects file-vs-directory collisions in ZIP archives and oversized archive envelopes", async () => {
      const collidingZip = buildTestZip([
        {
          name: "SKILL.md",
          data: "---\nname: collision-skill\ndescription: Test\n---\n",
        },
        { name: "docs", data: "file named docs" },
        { name: "docs/guide.md", data: "# Nested under file" },
      ]);
      await expect(validateSkillZipArchive(collidingZip)).rejects.toMatchObject({
        code: "UNSAFE_PATH",
      });

      const caseCollidingZip = buildTestZip([
        {
          name: "SKILL.md",
          data: "---\nname: case-collision\ndescription: Test\n---\n",
        },
        { name: "Docs/guide.md", data: "# Nested" },
        { name: "docs", data: "case-folded file collision" },
      ]);
      await expect(validateSkillZipArchive(caseCollidingZip)).rejects.toMatchObject({
        code: "UNSAFE_PATH",
      });

      // Oversized raw envelope (> 2 * maxTotalBytes + 1 MiB) is rejected up front.
      const hugeEnvelope = new Uint8Array(22 * 1024 * 1024);
      await expect(validateSkillZipArchive(hugeEnvelope)).rejects.toMatchObject({
        code: "ARCHIVE_TOO_LARGE",
      });
    });

    it("rejects oversized skills-lock.json and refuses symlinked skills root across install, verify, and uninstall", async () => {
      const homeDir = await makeTempDir("qooqi-w16-skills-lock-");
      const lockPath = path.join(homeDir, "skills-lock.json");
      const fh = await fs.open(lockPath, "w", 0o600);
      try {
        await fh.truncate(SKILLS_LOCKFILE_MAX_BYTES + 1);
      } finally {
        await fh.close();
      }
      await expect(readSkillsLockfile(lockPath)).rejects.toMatchObject({
        code: "LOCKFILE_CORRUPT",
      });

      // validateSkillDirectory enforces bounded reads on real files.
      const skillDir = await makeTempDir("qooqi-w16-skill-dir-");
      await fs.writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: bounded-dir\ndescription: Bounded\n---\n",
      );
      await fs.writeFile(path.join(skillDir, "data.txt"), Buffer.alloc(1024, 0x42));
      await expect(validateSkillDirectory(skillDir, { maxTotalBytes: 256 })).rejects.toMatchObject({
        code: "ARCHIVE_TOO_LARGE",
      });

      if (process.platform !== "win32") {
        const qooqiHome = await makeTempDir("qooqi-w16-skills-sym-home-");
        const externalTarget = await makeTempDir("qooqi-w16-skills-external-");
        const victimSkill = path.join(externalTarget, "victim");
        await fs.mkdir(victimSkill, { recursive: true });
        await fs.writeFile(path.join(victimSkill, "important.txt"), "do-not-delete");
        await fs.symlink(externalTarget, path.join(qooqiHome, "skills"));

        await fs.writeFile(
          path.join(qooqiHome, "skills-lock.json"),
          JSON.stringify({
            version: 1,
            skills: {
              victim: {
                skillId: "victim",
                source: "local",
                sha256: "a".repeat(64),
                enabled: true,
                installedAt: "2026-12-20T00:00:00.000Z",
                fileCount: 1,
                totalBytes: 13,
              },
            },
          }),
          { mode: 0o600 },
        );

        const layer = makeSkillsInstallerServiceLayer({ qooqiHome });
        const zip = buildTestZip([
          {
            name: "SKILL.md",
            data: "---\nname: fresh-skill\ndescription: Fresh\n---\n",
          },
        ]);

        const outcomes = await Effect.runPromise(
          Effect.gen(function* () {
            const installer = yield* SkillsInstallerService;
            const installRes = yield* installer
              .installSkillFromArchive({ archiveBytes: zip, source: "local" })
              .pipe(Effect.result);
            const verifyRes = yield* installer.verifyInstalledSkill("victim");
            const uninstallRes = yield* installer.uninstallSkill("victim").pipe(Effect.result);
            return { installRes, verifyRes, uninstallRes };
          }).pipe(Effect.provide(layer)),
        );

        expect(outcomes.installRes._tag).toBe("Failure");
        if (outcomes.installRes._tag === "Failure") {
          expect(outcomes.installRes.failure.code).toBe("SYMLINK_REJECTED");
        }
        expect(outcomes.verifyRes.valid).toBe(false);
        if (!outcomes.verifyRes.valid) {
          expect(outcomes.verifyRes.code).toBe("SYMLINK_REJECTED");
        }
        expect(outcomes.uninstallRes._tag).toBe("Failure");
        if (outcomes.uninstallRes._tag === "Failure") {
          expect(outcomes.uninstallRes.failure.code).toBe("SYMLINK_REJECTED");
        }
        // External victim directory must remain intact!
        expect(await fs.readFile(path.join(victimSkill, "important.txt"), "utf8")).toBe(
          "do-not-delete",
        );
      }
    });
  });

  describe("cloudflare demand-driven interval, immediate exit wake, and ingress close", () => {
    it("runs zero setInterval timers when aborted or idle-expired and clears expiry interval on lapse", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

      // 1. Pre-aborted signal creates zero intervals.
      const preAborted = new AbortController();
      preAborted.abort();
      const alreadyDone = startRemoteAuthorization({
        refresh: async () => {
          throw new Error("should not run");
        },
        apply: async () => {},
        unavailable: async () => {},
        signal: preAborted.signal,
      });
      await alreadyDone.done;
      expect(setIntervalSpy).not.toHaveBeenCalled();

      // 2. Active lease starts exactly one interval and clears it immediately when lease lapses.
      let clock = 10_000;
      const abort = new AbortController();
      const snapshot: HostAuthorizationSnapshot = {
        ownerUserId: "owner",
        orgId: "workspace",
        ownerInOrg: true,
        discoverable: false,
        revokedDeviceJkts: [],
        pendingRevocationDeviceJkts: [],
      };
      const poll = startRemoteAuthorization({
        refresh: async () => snapshot,
        apply: async () => {},
        unavailable: async () => {},
        signal: abort.signal,
        now: () => clock,
        active: () => false,
        idlePollIntervalMs: 3_600_000,
      });
      try {
        await vi.waitFor(() => expect(poll.available()).toBe(true));
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(clearIntervalSpy).toHaveBeenCalledTimes(0);

        // Expire the lease -> interval stops itself so an idle host does 0 wakeups/sec.
        clock += 61_000;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(poll.available()).toBe(false);
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      } finally {
        abort.abort();
        await poll.done;
      }
    });

    it("wakes immediately on connector child exit without stalling for the 2-second poll sleep", async () => {
      const home = await makeTempDir("qooqi-w16-cf-conn-");
      let readyCalls = 0;
      const startedAt = performance.now();
      const connector = startCloudflareConnector({
        executable: async () => process.execPath,
        home,
        configurationFile: path.join(home, "managed.yml"),
        token: async () => "fixture-token",
        ready: () => {
          readyCalls += 1;
        },
        signal: new AbortController().signal,
      });
      try {
        // With immediate childExit abort, the child failure exits its readiness loop quickly
        // instead of stalling 2000ms.
        await vi.waitFor(() => expect(readyCalls).toBeGreaterThanOrEqual(2), { timeout: 2_000 });
        expect(performance.now() - startedAt).toBeLessThan(1_200);
      } finally {
        await connector.stop();
      }
    });

    it("closes cloudflare ingress promptly even when an HTTP keep-alive connection is open", async () => {
      const ingress = await startCloudflareIngress(
        { accept: vi.fn() } as unknown as RemoteTlsServer,
        () => true,
      );
      ingress.setHostname("assigned.example.test");

      const agent = new http.Agent({ keepAlive: true });
      try {
        const status = await new Promise<number>((resolve, reject) => {
          http
            .get(
              {
                host: "127.0.0.1",
                port: ingress.port,
                path: "/health",
                headers: { host: "assigned.example.test" },
                agent,
              },
              (res) => {
                res.resume();
                res.once("end", () => resolve(res.statusCode!));
              },
            )
            .on("error", reject);
        });
        expect(status).toBe(200);

        const closeStart = performance.now();
        await ingress.close();
        expect(performance.now() - closeStart).toBeLessThan(1_000);
      } finally {
        agent.destroy();
      }
    });
  });
});
