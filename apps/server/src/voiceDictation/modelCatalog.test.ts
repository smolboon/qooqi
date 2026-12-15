import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { LocalVoiceModelId, LocalVoiceModelManifest } from "@qooqi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PINNED_LOCAL_VOICE_MODEL_CATALOG,
  PINNED_MODEL_DOWNLOAD_HOSTS,
  VoiceModelManager,
  assertPinnedModelHostResolvesPublic,
  validatePinnedModelDownloadUrl,
  type VoiceModelFetch,
} from "./modelCatalog.ts";

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeChunkedResponse(
  chunks: readonly Uint8Array[],
  headers: Record<string, string> = {},
  status = 200,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, { status, headers });
}

function makeTestCatalog(payloads: {
  readonly vadBytes: Buffer;
  readonly parakeetEncoder?: Buffer;
  readonly parakeetTokens?: Buffer;
  readonly whisperEncoder?: Buffer;
}): Readonly<Record<LocalVoiceModelId, LocalVoiceModelManifest>> {
  const parakeetEncoder = payloads.parakeetEncoder ?? Buffer.from("parakeet-encoder-payload");
  const parakeetTokens = payloads.parakeetTokens ?? Buffer.from("tokens-payload");
  const whisperEncoder = payloads.whisperEncoder ?? Buffer.from("whisper-encoder-payload");

  return {
    "parakeet-tdt-0.6b-v3-int8": {
      ...PINNED_LOCAL_VOICE_MODEL_CATALOG["parakeet-tdt-0.6b-v3-int8"],
      totalMaxBytes: 1024,
      artifacts: [
        {
          fileName: "encoder.int8.onnx",
          url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/test/encoder.int8.onnx",
          sha256: sha256Hex(parakeetEncoder),
          expectedBytes: parakeetEncoder.byteLength,
          maxBytes: 512,
        },
        {
          fileName: "tokens.txt",
          url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/test/tokens.txt",
          sha256: sha256Hex(parakeetTokens),
          expectedBytes: parakeetTokens.byteLength,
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
          sha256: sha256Hex(whisperEncoder),
          expectedBytes: whisperEncoder.byteLength,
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
          sha256: sha256Hex(payloads.vadBytes),
          expectedBytes: payloads.vadBytes.byteLength,
          maxBytes: 256,
        },
      ],
    },
  };
}

describe("modelCatalog", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "qooqi-voice-catalog-test-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("exposes curated SHA-256-pinned manifests for parakeet, whisper-turbo, and silero-vad-v5", () => {
    const manager = new VoiceModelManager({ rootDir: tempDir });
    const catalog = manager.listCatalog();
    expect(catalog.map((entry) => entry.modelId)).toEqual([
      "parakeet-tdt-0.6b-v3-int8",
      "whisper-turbo-int8",
      "silero-vad-v5",
    ]);

    for (const manifest of catalog) {
      expect(manifest.artifacts.length).toBeGreaterThan(0);
      for (const artifact of manifest.artifacts) {
        expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
        const url = validatePinnedModelDownloadUrl(artifact.url);
        expect(PINNED_MODEL_DOWNLOAD_HOSTS.has(url.hostname.toLowerCase())).toBe(true);
      }
    }
    expect(PINNED_LOCAL_VOICE_MODEL_CATALOG["silero-vad-v5"].license).toBe("MIT");
  });

  it("rejects non-HTTPS URLs, unpinned hosts, credentials, traversal, and private IPs", async () => {
    expect(() => validatePinnedModelDownloadUrl("http://huggingface.co/model/file.onnx")).toThrow(
      /HTTPS/,
    );
    expect(() =>
      validatePinnedModelDownloadUrl("https://evil.example.com/model/file.onnx"),
    ).toThrow(/allowlist/);
    expect(() =>
      validatePinnedModelDownloadUrl("https://user:pass@huggingface.co/model/file.onnx"),
    ).toThrow(/HTTPS/);
    expect(() =>
      validatePinnedModelDownloadUrl("https://huggingface.co:8443/model/file.onnx"),
    ).toThrow(/HTTPS/);
    expect(() =>
      validatePinnedModelDownloadUrl("https://huggingface.co/a/../secret/file.onnx"),
    ).toThrow(/traversal/);
    expect(() => validatePinnedModelDownloadUrl("https://127.0.0.1/file.onnx")).toThrow(
      /IP literal/,
    );

    const pinnedUrl = new URL("https://huggingface.co/test/file.onnx");
    await expect(
      assertPinnedModelHostResolvesPublic(pinnedUrl, async () => ["127.0.0.1"]),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS_BLOCKED" });
    await expect(
      assertPinnedModelHostResolvesPublic(pinnedUrl, async () => ["10.0.0.5"]),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS_BLOCKED" });
    await expect(
      assertPinnedModelHostResolvesPublic(pinnedUrl, async () => ["169.254.169.254"]),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS_BLOCKED" });
    await expect(
      assertPinnedModelHostResolvesPublic(pinnedUrl, async () => ["::1"]),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS_BLOCKED" });
    await expect(
      assertPinnedModelHostResolvesPublic(pinnedUrl, async () => ["::ffff:127.0.0.1"]),
    ).rejects.toMatchObject({ code: "PRIVATE_ADDRESS_BLOCKED" });
    await expect(
      assertPinnedModelHostResolvesPublic(pinnedUrl, async () => ["93.184.216.34"]),
    ).resolves.toBeUndefined();
  });

  it("streams, verifies SHA-256 across a pinned CDN redirect, and promotes atomically with 0700/0600 modes", async () => {
    const vadBytes = Buffer.from("verified-silero-vad-v5-onnx-bytes-0123456789");
    const catalog = makeTestCatalog({ vadBytes });
    const cdnUrl = "https://objects.githubusercontent.com/github-production-release-asset/vad.onnx";

    const fetchImpl = vi.fn<VoiceModelFetch>(async (input, init) => {
      expect(init?.redirect).toBe("manual");
      if (String(input).startsWith("https://github.com/")) {
        return new Response(null, {
          status: 302,
          headers: { location: cdnUrl },
        });
      }
      expect(String(input)).toBe(cdnUrl);
      return makeChunkedResponse([vadBytes.subarray(0, 12), vadBytes.subarray(12)], {
        "content-length": String(vadBytes.byteLength),
      });
    });

    const manager = new VoiceModelManager({
      rootDir: tempDir,
      catalog,
      fetchImpl,
      resolveHostAddresses: async () => ["140.82.121.4"],
      now: () => Date.UTC(2026, 11, 14, 5, 0, 0),
    });

    const installed = await manager.downloadModel("silero-vad-v5");
    expect(installed.modelId).toBe("silero-vad-v5");
    expect(installed.totalBytes).toBe(vadBytes.byteLength);
    expect(installed.artifacts).toHaveLength(1);
    expect(installed.artifacts[0]?.sha256).toBe(sha256Hex(vadBytes));

    // Verify exact file contents and POSIX 0700/0600 permissions.
    const saved = await fs.readFile(installed.artifacts[0]!.filePath);
    expect(saved.equals(vadBytes)).toBe(true);
    if (process.platform !== "win32") {
      const rootStat = await fs.stat(tempDir);
      const modelDirStat = await fs.stat(installed.modelDir);
      const fileStat = await fs.stat(installed.artifacts[0]!.filePath);
      const registryStat = await fs.stat(path.join(tempDir, "registry.json"));
      expect(rootStat.mode & 0o777).toBe(0o700);
      expect(modelDirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
      expect(registryStat.mode & 0o777).toBe(0o600);
    }

    // Staging directory should be empty after atomic promotion.
    const stagingFiles = await fs.readdir(path.join(tempDir, "staging"));
    expect(stagingFiles).toEqual([]);

    // Re-verification on disk passes, and detects tampering if corrupted later.
    expect(await manager.verifyInstalledModel("silero-vad-v5")).toBe(true);
    await fs.writeFile(installed.artifacts[0]!.filePath, Buffer.from("corrupted-bytes"));
    expect(await manager.verifyInstalledModel("silero-vad-v5")).toBe(false);
  });

  it("rejects SHA-256 mismatch and unlinks staging files leaving zero corrupted models on disk", async () => {
    const expectedBytes = Buffer.from("expected-authentic-silero-vad-bytes");
    const tamperedBytes = Buffer.from("tampered-malicious-silero-vad-bytes");
    expect(tamperedBytes.byteLength).toBe(expectedBytes.byteLength);

    const catalog = makeTestCatalog({ vadBytes: expectedBytes });
    const fetchImpl = vi.fn<VoiceModelFetch>(async () =>
      makeChunkedResponse([tamperedBytes], {
        "content-length": String(tamperedBytes.byteLength),
      }),
    );

    const manager = new VoiceModelManager({
      rootDir: tempDir,
      catalog,
      fetchImpl,
      resolveHostAddresses: async () => ["140.82.121.4"],
    });

    await expect(manager.downloadModel("silero-vad-v5")).rejects.toMatchObject({
      code: "CHECKSUM_MISMATCH",
    });

    // Zero staging files left behind, zero promoted model directory, zero registry entry.
    const stagingFiles = await fs.readdir(path.join(tempDir, "staging"));
    expect(stagingFiles).toEqual([]);
    await expect(fs.stat(path.join(tempDir, "models", "silero-vad-v5"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await manager.listInstalledModels()).toEqual([]);
  });

  it("unlinks previously staged artifacts when a later artifact in a multi-file model fails checksum", async () => {
    const encoderBytes = Buffer.from("valid-encoder-bytes");
    const expectedTokens = Buffer.from("valid-tokens-bytes");
    const badTokens = Buffer.from("wrong-tokens-bytes");
    const catalog = makeTestCatalog({
      vadBytes: Buffer.from("vad"),
      parakeetEncoder: encoderBytes,
      parakeetTokens: expectedTokens,
    });

    const fetchImpl = vi.fn<VoiceModelFetch>(async (input) => {
      if (String(input).endsWith("encoder.int8.onnx")) {
        return makeChunkedResponse([encoderBytes]);
      }
      return makeChunkedResponse([badTokens]);
    });

    const manager = new VoiceModelManager({
      rootDir: tempDir,
      catalog,
      fetchImpl,
      resolveHostAddresses: async () => ["13.35.1.1"],
    });

    await expect(manager.downloadModel("parakeet-tdt-0.6b-v3-int8")).rejects.toMatchObject({
      code: "CHECKSUM_MISMATCH",
    });

    const stagingFiles = await fs.readdir(path.join(tempDir, "staging"));
    expect(stagingFiles).toEqual([]);
    expect(await manager.listInstalledModels()).toEqual([]);
  });

  it("rejects redirects to non-HTTPS URLs, unpinned hosts, and private IPs", async () => {
    const catalog = makeTestCatalog({ vadBytes: Buffer.from("vad-bytes") });

    // 1. Redirect to HTTP
    const httpRedirectManager = new VoiceModelManager({
      rootDir: tempDir,
      catalog,
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://objects.githubusercontent.com/vad.onnx" },
        }),
      resolveHostAddresses: async () => ["140.82.121.4"],
    });
    await expect(httpRedirectManager.downloadModel("silero-vad-v5")).rejects.toMatchObject({
      code: "HOST_PIN_VIOLATION",
    });

    // 2. Redirect to unpinned host
    const unpinnedRedirectManager = new VoiceModelManager({
      rootDir: tempDir,
      catalog,
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://attacker.example/vad.onnx" },
        }),
      resolveHostAddresses: async () => ["140.82.121.4"],
    });
    await expect(unpinnedRedirectManager.downloadModel("silero-vad-v5")).rejects.toMatchObject({
      code: "HOST_PIN_VIOLATION",
    });

    // 3. Redirect to pinned host whose DNS resolves to private IP (SSRF rebinding)
    const privateRedirectManager = new VoiceModelManager({
      rootDir: tempDir,
      catalog,
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/vad.onnx" },
        }),
      resolveHostAddresses: async (hostname) =>
        hostname === "github.com" ? ["140.82.121.4"] : ["192.168.1.10"],
    });
    await expect(privateRedirectManager.downloadModel("silero-vad-v5")).rejects.toMatchObject({
      code: "PRIVATE_ADDRESS_BLOCKED",
    });
  });

  it("rejects oversized streams both by Content-Length and mid-stream without leaving staging files", async () => {
    const catalog = makeTestCatalog({ vadBytes: Buffer.from("small-vad") });

    // Declared Content-Length exceeds 256-byte cap
    const declaredTooLarge = new VoiceModelManager({
      rootDir: tempDir,
      catalog,
      fetchImpl: async () =>
        makeChunkedResponse([Buffer.from("x")], {
          "content-length": "999999",
        }),
      resolveHostAddresses: async () => ["140.82.121.4"],
    });
    await expect(declaredTooLarge.downloadModel("silero-vad-v5")).rejects.toMatchObject({
      code: "MODEL_TOO_LARGE",
    });

    // Undisclosed Content-Length overflows cap mid-stream
    const streamedTooLarge = new VoiceModelManager({
      rootDir: tempDir,
      catalog,
      fetchImpl: async () =>
        makeChunkedResponse([Buffer.alloc(150, 0x41), Buffer.alloc(150, 0x42)]),
      resolveHostAddresses: async () => ["140.82.121.4"],
    });
    await expect(streamedTooLarge.downloadModel("silero-vad-v5")).rejects.toMatchObject({
      code: "MODEL_TOO_LARGE",
    });

    const stagingFiles = await fs.readdir(path.join(tempDir, "staging"));
    expect(stagingFiles).toEqual([]);
  });
});
