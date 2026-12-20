// FILE: modelCatalog.ts
// Purpose: SHA-256-pinned offline voice model catalog and streaming verified
//          downloader with HTTPS host pinning, private-IP redirect rejection,
//          size caps, 0600 staging, atomic promote, and unlink-on-mismatch.
// Layer: Server voice dictation model registry

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import * as Dns from "node:dns/promises";
import { constants as fsConstants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import * as Net from "node:net";
import path from "node:path";

import {
  LocalVoiceModelManifest,
  type LocalVoiceModelArtifact,
  type LocalVoiceModelId,
} from "@qooqi/contracts";
import { isPublicIpAddress } from "@qooqi/shared/outboundHttpPolicy";
import { Schema } from "effect";

import { discardResponseBody } from "../httpResponseBounds.ts";
import {
  PRIVATE_FILE_MODE,
  supportsPosixPermissions,
  syncDirectoryEntry,
} from "../privatePathPermissions.ts";
import { VoiceDictationError } from "./errors.ts";
import { redactVoiceErrorMessage } from "./redaction.ts";
import {
  ensureVoiceModelsSubdir,
  readVoicePrivateJsonFile,
  resolveContainedModelArtifactPath,
  resolveExistingContainedVoiceSubdir,
  validateSafeVoiceSegment,
  writeVoicePrivateJsonFile,
} from "./voiceModelsPaths.ts";

export const VOICE_MODEL_REGISTRY_FILE = "registry.json";
export const VOICE_MODEL_DEFAULT_MAX_REDIRECTS = 5;
export const VOICE_MODEL_DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/**
 * Curated HTTPS download hosts allowed for pinned local voice model artifacts
 * and their CDN redirect targets.
 */
export const PINNED_MODEL_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  "huggingface.co",
  "cdn-lfs.huggingface.co",
  "cdn-lfs-us-1.huggingface.co",
  "cdn-lfs-eu-1.huggingface.co",
  "cas-bridge.xethub.hf.co",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

const PARAKEET_HF_BASE =
  "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/47ae16ffe8296c615b38407145d645adf5f9e8c0";
const WHISPER_TURBO_HF_BASE =
  "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-turbo/resolve/2ca6ff69fc878651b770880507669577ac41c2ff";

/**
 * Curated, SHA-256-pinned offline speech recognition & VAD model catalog for
 * Qooqi's isolated `sherpa-onnx` child worker.
 */
export const PINNED_LOCAL_VOICE_MODEL_CATALOG: Readonly<
  Record<LocalVoiceModelId, LocalVoiceModelManifest>
> = {
  "parakeet-tdt-0.6b-v3-int8": {
    modelId: "parakeet-tdt-0.6b-v3-int8",
    displayName: "NVIDIA Parakeet TDT 0.6B v3 (int8)",
    role: "asr",
    license: "CC-BY-4.0",
    version: "v3-int8-47ae16ff",
    supportedLanguages: [
      "bg",
      "cs",
      "da",
      "de",
      "el",
      "en",
      "es",
      "et",
      "fi",
      "fr",
      "hr",
      "hu",
      "it",
      "lt",
      "lv",
      "mt",
      "nl",
      "pl",
      "pt",
      "ro",
      "ru",
      "sk",
      "sl",
      "sv",
      "uk",
    ],
    sampleRateHz: 16_000,
    totalMaxBytes: 700 * 1024 * 1024,
    artifacts: [
      {
        fileName: "encoder.int8.onnx",
        url: `${PARAKEET_HF_BASE}/encoder.int8.onnx`,
        sha256: "269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8",
        expectedBytes: 653_312_901,
        maxBytes: 660 * 1024 * 1024,
      },
      {
        fileName: "decoder.int8.onnx",
        url: `${PARAKEET_HF_BASE}/decoder.int8.onnx`,
        sha256: "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5",
        expectedBytes: 11_845_274,
        maxBytes: 16 * 1024 * 1024,
      },
      {
        fileName: "joiner.int8.onnx",
        url: `${PARAKEET_HF_BASE}/joiner.int8.onnx`,
        sha256: "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98",
        expectedBytes: 6_355_277,
        maxBytes: 10 * 1024 * 1024,
      },
      {
        fileName: "tokens.txt",
        url: `${PARAKEET_HF_BASE}/tokens.txt`,
        sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
        expectedBytes: 93_939,
        maxBytes: 1 * 1024 * 1024,
      },
    ],
  },
  "whisper-turbo-int8": {
    modelId: "whisper-turbo-int8",
    displayName: "Whisper Large v3 Turbo (int8)",
    role: "asr",
    license: "MIT",
    version: "v3-turbo-int8-2ca6ff69",
    supportedLanguages: ["multilingual"],
    sampleRateHz: 16_000,
    totalMaxBytes: 1_100 * 1024 * 1024,
    artifacts: [
      {
        fileName: "turbo-encoder.int8.onnx",
        url: `${WHISPER_TURBO_HF_BASE}/turbo-encoder.int8.onnx`,
        sha256: "b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b",
        expectedBytes: 674_716_297,
        maxBytes: 685 * 1024 * 1024,
      },
      {
        fileName: "turbo-decoder.int8.onnx",
        url: `${WHISPER_TURBO_HF_BASE}/turbo-decoder.int8.onnx`,
        sha256: "20accd02388482eb3a46bd615631adfdc85e1eb2c7db9ea3f02a40ffe6b81547",
        expectedBytes: 361_080_764,
        maxBytes: 375 * 1024 * 1024,
      },
      {
        fileName: "turbo-tokens.txt",
        url: `${WHISPER_TURBO_HF_BASE}/turbo-tokens.txt`,
        sha256: "b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126",
        expectedBytes: 816_730,
        maxBytes: 2 * 1024 * 1024,
      },
    ],
  },
  "silero-vad-v5": {
    modelId: "silero-vad-v5",
    displayName: "Silero VAD v5",
    role: "vad",
    license: "MIT",
    version: "v5",
    supportedLanguages: ["multilingual"],
    sampleRateHz: 16_000,
    totalMaxBytes: 4 * 1024 * 1024,
    artifacts: [
      {
        fileName: "silero_vad_v5.onnx",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad_v5.onnx",
        sha256: "6b99cbfd39246b6706f98ec13c7c50c6b299181f2474fa05cbc8046acc274396",
        expectedBytes: 2_313_101,
        maxBytes: 4 * 1024 * 1024,
      },
    ],
  },
};

export type VoiceModelFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
export type ResolveHostAddresses = (hostname: string) => Promise<readonly string[]>;

export interface InstalledVoiceModelArtifactMetadata {
  readonly fileName: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly filePath: string;
}

export interface InstalledVoiceModelMetadata {
  readonly modelId: LocalVoiceModelId;
  readonly version: string;
  readonly modelDir: string;
  readonly installedAt: string;
  readonly totalBytes: number;
  readonly artifacts: readonly InstalledVoiceModelArtifactMetadata[];
}

interface PersistedVoiceModelRegistryEntry {
  readonly modelId: LocalVoiceModelId;
  readonly version: string;
  readonly installedAt: string;
  readonly totalBytes: number;
  readonly artifacts: ReadonlyArray<{
    readonly fileName: string;
    readonly sha256: string;
    readonly sizeBytes: number;
  }>;
}

interface PersistedVoiceModelRegistry {
  readonly version: 1;
  readonly models: Partial<Record<LocalVoiceModelId, PersistedVoiceModelRegistryEntry>>;
}

export interface VoiceModelDownloadProgress {
  readonly modelId: LocalVoiceModelId;
  readonly artifactFileName: string;
  readonly downloadedBytes: number;
  readonly totalBytes: number | null;
}

export interface VoiceModelManagerOptions {
  readonly rootDir: string;
  readonly catalog?: Readonly<Record<LocalVoiceModelId, LocalVoiceModelManifest>>;
  readonly allowedHosts?: ReadonlySet<string>;
  readonly fetchImpl?: VoiceModelFetch;
  readonly resolveHostAddresses?: ResolveHostAddresses;
  readonly maxRedirects?: number;
  readonly downloadTimeoutMs?: number;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function constantTimeHexEquals(leftHex: string, rightHex: string): boolean {
  if (leftHex.length !== rightHex.length) return false;
  const left = Buffer.from(leftHex, "utf8");
  const right = Buffer.from(rightHex, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Validates that a model download URL uses HTTPS without credentials or custom
 * ports, contains no path traversal, is not a literal IP address, and targets a
 * host in `allowedHosts`.
 */
export function validatePinnedModelDownloadUrl(
  rawUrl: string | URL,
  allowedHosts: ReadonlySet<string> = PINNED_MODEL_DOWNLOAD_HOSTS,
): URL {
  const rawString = rawUrl instanceof URL ? rawUrl.toString() : rawUrl;
  const rawBeforeQuery = rawString.split(/[?#]/, 1)[0] ?? "";
  let decodedPathPart: string;
  try {
    decodedPathPart = decodeURIComponent(rawBeforeQuery);
  } catch (cause) {
    throw new VoiceDictationError({
      code: "HOST_PIN_VIOLATION",
      message: "Voice model download URL contains malformed percent-encoding.",
      cause,
    });
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedPathPart) || decodedPathPart.includes("\\")) {
    throw new VoiceDictationError({
      code: "HOST_PIN_VIOLATION",
      message: "Voice model download URL contains disallowed path traversal.",
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawString);
  } catch (cause) {
    throw new VoiceDictationError({
      code: "HOST_PIN_VIOLATION",
      message: "Voice model download URL is invalid.",
      cause,
    });
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new VoiceDictationError({
      code: "HOST_PIN_VIOLATION",
      message: `Voice model downloader requires HTTPS without credentials or custom ports (got "${parsed.protocol}//${parsed.host}").`,
    });
  }

  const hostname = parsed.hostname.toLowerCase();
  const bareHost =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (Net.isIP(bareHost) !== 0) {
    throw new VoiceDictationError({
      code: isPublicIpAddress(bareHost) ? "HOST_PIN_VIOLATION" : "PRIVATE_ADDRESS_BLOCKED",
      message: "Voice model downloader refuses direct IP literal destinations.",
    });
  }

  if (!allowedHosts.has(hostname)) {
    throw new VoiceDictationError({
      code: "HOST_PIN_VIOLATION",
      message: `Voice model download host "${hostname}" is not in the pinned allowlist.`,
    });
  }

  return parsed;
}

async function defaultResolveHostAddresses(hostname: string): Promise<readonly string[]> {
  const results = await Dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => entry.address);
}

/**
 * Resolves DNS for a pinned download URL and rejects empty results or any
 * loopback, link-local, RFC1918, CGNAT, ULA, or reserved IP address.
 */
export async function assertPinnedModelHostResolvesPublic(
  url: URL,
  resolveHostAddresses: ResolveHostAddresses = defaultResolveHostAddresses,
): Promise<void> {
  let addresses: readonly string[];
  try {
    addresses = await resolveHostAddresses(url.hostname.toLowerCase());
  } catch (error) {
    if (error instanceof VoiceDictationError) throw error;
    throw new VoiceDictationError({
      code: "NETWORK_ERROR",
      message: `DNS resolution failed for pinned model host "${url.hostname}".`,
      retryable: true,
    });
  }

  if (addresses.length === 0) {
    throw new VoiceDictationError({
      code: "NETWORK_ERROR",
      message: `DNS resolution returned no addresses for "${url.hostname}".`,
      retryable: true,
    });
  }

  for (const address of addresses) {
    if (!isPublicIpAddress(address)) {
      throw new VoiceDictationError({
        code: "PRIVATE_ADDRESS_BLOCKED",
        message: `Refusing model download from "${url.hostname}": resolved to a private or reserved IP address.`,
      });
    }
  }
}

function assertSameRegularFile(
  descriptorStat: Stats,
  pathStat: Stats,
  filePath: string,
  platform: NodeJS.Platform,
): void {
  if (!descriptorStat.isFile() || !pathStat.isFile() || pathStat.isSymbolicLink()) {
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Staged model file is not a regular file: ${path.basename(filePath)}.`,
    });
  }
  if (
    supportsPosixPermissions(platform) &&
    (descriptorStat.dev !== pathStat.dev || descriptorStat.ino !== pathStat.ino)
  ) {
    throw new VoiceDictationError({
      code: "STORAGE_ERROR",
      message: `Staged model file identity changed before promotion: ${path.basename(filePath)}.`,
    });
  }
}

async function writeAllToHandle(handle: fs.FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: "Short write while staging voice model artifact.",
      });
    }
    offset += bytesWritten;
  }
}

async function computeFileSha256(
  filePath: string,
  maxBytes: number,
  platform: NodeJS.Platform,
): Promise<{ readonly sha256: string; readonly sizeBytes: number } | null> {
  const flags = supportsPosixPermissions(platform)
    ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    : fsConstants.O_RDONLY;

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, flags);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    if (stat.size > maxBytes) {
      return null;
    }
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      hash.update(chunk.subarray(0, bytesRead));
    }
    return { sha256: hash.digest("hex"), sizeBytes: total };
  } finally {
    await handle.close();
  }
}

async function openVerifiedDownloadStream(input: {
  readonly initialUrl: string;
  readonly allowedHosts: ReadonlySet<string>;
  readonly fetchImpl: VoiceModelFetch;
  readonly resolveHostAddresses: ResolveHostAddresses;
  readonly maxRedirects: number;
  readonly signal: AbortSignal;
}): Promise<Response> {
  let currentUrl = validatePinnedModelDownloadUrl(input.initialUrl, input.allowedHosts);

  for (let hop = 0; ; hop += 1) {
    await assertPinnedModelHostResolvesPublic(currentUrl, input.resolveHostAddresses);

    let response: Response;
    try {
      response = await input.fetchImpl(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: input.signal,
        headers: {
          "Accept-Encoding": "identity",
        },
      });
    } catch (error) {
      if (input.signal.aborted) {
        const reason = input.signal.reason;
        if (reason instanceof VoiceDictationError) throw reason;
        throw new VoiceDictationError({
          code: "ABORTED",
          message: "Voice model download was cancelled.",
        });
      }
      throw new VoiceDictationError({
        code: "NETWORK_ERROR",
        message: redactVoiceErrorMessage(error),
        retryable: true,
      });
    }

    if (isRedirectStatus(response.status)) {
      await discardResponseBody(response);
      if (hop >= input.maxRedirects) {
        throw new VoiceDictationError({
          code: "REDIRECT_BLOCKED",
          message: `Voice model download exceeded the ${input.maxRedirects}-redirect limit.`,
        });
      }
      const location = response.headers.get("location")?.trim();
      if (!location) {
        throw new VoiceDictationError({
          code: "REDIRECT_BLOCKED",
          message: "Voice model download redirect omitted the Location header.",
        });
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch (cause) {
        throw new VoiceDictationError({
          code: "REDIRECT_BLOCKED",
          message: "Voice model download redirect target is not a valid URL.",
          cause,
        });
      }
      currentUrl = validatePinnedModelDownloadUrl(nextUrl, input.allowedHosts);
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      await discardResponseBody(response);
      throw new VoiceDictationError({
        code: "PROVIDER_HTTP_ERROR",
        statusCode: response.status,
        message: `Voice model download failed with HTTP ${response.status}.`,
        retryable: response.status >= 500 || response.status === 429,
      });
    }

    return response;
  }
}

/**
 * Manages Qooqi's curated SHA-256-pinned offline voice models under
 * `<qooqiHome>/userdata/voice-models/` (`0700` dirs, `0600` files & metadata).
 */
export class VoiceModelManager {
  private readonly rootDir: string;
  private readonly catalog: Readonly<Record<LocalVoiceModelId, LocalVoiceModelManifest>>;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly fetchImpl: VoiceModelFetch;
  private readonly resolveHostAddresses: ResolveHostAddresses;
  private readonly maxRedirects: number;
  private readonly downloadTimeoutMs: number;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly inFlightDownloads = new Map<
    LocalVoiceModelId,
    Promise<InstalledVoiceModelMetadata>
  >();
  private registryMutex: Promise<void> = Promise.resolve();

  constructor(options: VoiceModelManagerOptions) {
    this.rootDir = path.resolve(options.rootDir);
    const rawCatalog = options.catalog ?? PINNED_LOCAL_VOICE_MODEL_CATALOG;
    const validatedCatalog: Partial<Record<LocalVoiceModelId, LocalVoiceModelManifest>> = {};
    for (const [id, manifest] of Object.entries(rawCatalog)) {
      validatedCatalog[id as LocalVoiceModelId] =
        Schema.decodeUnknownSync(LocalVoiceModelManifest)(manifest);
    }
    this.catalog = validatedCatalog as Readonly<Record<LocalVoiceModelId, LocalVoiceModelManifest>>;
    this.allowedHosts = options.allowedHosts ?? PINNED_MODEL_DOWNLOAD_HOSTS;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.resolveHostAddresses = options.resolveHostAddresses ?? defaultResolveHostAddresses;
    this.maxRedirects = options.maxRedirects ?? VOICE_MODEL_DEFAULT_MAX_REDIRECTS;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? VOICE_MODEL_DEFAULT_DOWNLOAD_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
  }

  private runRegistryExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.registryMutex.then(operation, operation);
    this.registryMutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  listCatalog(): readonly LocalVoiceModelManifest[] {
    return Object.values(this.catalog);
  }

  getManifest(modelId: LocalVoiceModelId): LocalVoiceModelManifest {
    const manifest = this.catalog[modelId];
    if (!manifest) {
      throw new VoiceDictationError({
        code: "MODEL_NOT_FOUND",
        message: `Unknown local voice model "${modelId}".`,
      });
    }
    return manifest;
  }

  private async readRegistry(): Promise<PersistedVoiceModelRegistry> {
    const disk = await readVoicePrivateJsonFile<PersistedVoiceModelRegistry>(
      this.rootDir,
      VOICE_MODEL_REGISTRY_FILE,
      this.platform,
    );
    if (!disk || disk.version !== 1 || typeof disk.models !== "object" || disk.models === null) {
      return { version: 1, models: {} };
    }
    return disk;
  }

  async listInstalledModels(): Promise<readonly LocalVoiceModelId[]> {
    const registry = await this.readRegistry();
    const installed: LocalVoiceModelId[] = [];
    for (const modelId of Object.keys(this.catalog) as LocalVoiceModelId[]) {
      if (registry.models[modelId]) {
        installed.push(modelId);
      }
    }
    return installed;
  }

  async getInstalledModel(modelId: LocalVoiceModelId): Promise<InstalledVoiceModelMetadata | null> {
    const manifest = this.getManifest(modelId);
    const registry = await this.readRegistry();
    const entry = registry.models[modelId];
    if (!entry) return null;

    let modelDir: string | null;
    try {
      modelDir = await resolveExistingContainedVoiceSubdir(this.rootDir, ["models", modelId]);
    } catch {
      return null;
    }
    if (!modelDir) return null;

    const artifacts: InstalledVoiceModelArtifactMetadata[] = [];
    for (const artifact of manifest.artifacts) {
      try {
        validateSafeVoiceSegment(artifact.fileName, "model artifact");
      } catch {
        return null;
      }
      const recorded = entry.artifacts.find((item) => item.fileName === artifact.fileName);
      if (!recorded || !constantTimeHexEquals(recorded.sha256, artifact.sha256)) {
        return null;
      }
      const filePath = path.resolve(modelDir, artifact.fileName);
      if (path.dirname(filePath) !== modelDir) {
        return null;
      }
      try {
        const stat = await fs.lstat(filePath);
        if (stat.isSymbolicLink() || !stat.isFile()) return null;
      } catch {
        return null;
      }
      artifacts.push({
        fileName: artifact.fileName,
        sha256: recorded.sha256,
        sizeBytes: recorded.sizeBytes,
        filePath,
      });
    }

    return {
      modelId,
      version: entry.version,
      modelDir,
      installedAt: entry.installedAt,
      totalBytes: entry.totalBytes,
      artifacts,
    };
  }

  /**
   * Streams every installed artifact on disk and confirms exact SHA-256 parity
   * with the pinned catalog manifest.
   */
  async verifyInstalledModel(modelId: LocalVoiceModelId): Promise<boolean> {
    const manifest = this.getManifest(modelId);
    const installed = await this.getInstalledModel(modelId);
    if (!installed) return false;

    let totalBytes = 0;
    for (const artifact of manifest.artifacts) {
      const filePath = path.resolve(installed.modelDir, artifact.fileName);
      const computed = await computeFileSha256(filePath, artifact.maxBytes, this.platform).catch(
        () => null,
      );
      if (!computed) return false;
      if (!constantTimeHexEquals(computed.sha256, artifact.sha256)) {
        return false;
      }
      if (artifact.expectedBytes !== undefined && computed.sizeBytes !== artifact.expectedBytes) {
        return false;
      }
      totalBytes += computed.sizeBytes;
      if (totalBytes > manifest.totalMaxBytes) {
        return false;
      }
    }
    return true;
  }

  /**
   * Downloads all pinned artifacts for `modelId` into `0600` staging files,
   * verifies streaming SHA-256 and size bounds, and atomically promotes them
   * into `<rootDir>/models/<modelId>/`. Any hash mismatch or failure immediately
   * unlinks staging files so zero corrupted files remain on disk.
   */
  async downloadModel(
    modelId: LocalVoiceModelId,
    options: {
      readonly signal?: AbortSignal;
      readonly onProgress?: (progress: VoiceModelDownloadProgress) => void;
    } = {},
  ): Promise<InstalledVoiceModelMetadata> {
    this.getManifest(modelId);

    const existingFlight = this.inFlightDownloads.get(modelId);
    if (existingFlight) {
      return existingFlight;
    }

    const downloadPromise = this.downloadModelInternal(modelId, options).finally(() => {
      this.inFlightDownloads.delete(modelId);
    });
    this.inFlightDownloads.set(modelId, downloadPromise);
    return downloadPromise;
  }

  private async downloadModelInternal(
    modelId: LocalVoiceModelId,
    options: {
      readonly signal?: AbortSignal;
      readonly onProgress?: (progress: VoiceModelDownloadProgress) => void;
    },
  ): Promise<InstalledVoiceModelMetadata> {
    const manifest = this.getManifest(modelId);
    const stagingDir = await ensureVoiceModelsSubdir(this.rootDir, ["staging"], this.platform);

    const controller = new AbortController();
    const onCallerAbort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) {
      onCallerAbort();
    } else {
      options.signal?.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timeout = setTimeout(() => {
      controller.abort(
        new VoiceDictationError({
          code: "PROVIDER_TIMEOUT",
          message: `Voice model download exceeded the ${this.downloadTimeoutMs}ms timeout.`,
          retryable: true,
        }),
      );
    }, this.downloadTimeoutMs);
    timeout.unref?.();

    const stagedArtifacts: Array<{
      readonly artifact: LocalVoiceModelArtifact;
      readonly stagingPath: string;
      readonly sizeBytes: number;
      readonly sha256: string;
    }> = [];

    try {
      let remainingModelBytes = manifest.totalMaxBytes;
      for (const artifact of manifest.artifacts) {
        const artifactLimit = Math.min(artifact.maxBytes, remainingModelBytes);
        const staged = await this.downloadAndVerifyArtifact({
          modelId,
          artifact,
          stagingDir,
          maxBytes: artifactLimit,
          signal: controller.signal,
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        });
        stagedArtifacts.push(staged);
        remainingModelBytes -= staged.sizeBytes;
      }

      // All artifacts passed streaming SHA-256 verification. Promote atomically.
      const promotedArtifacts: InstalledVoiceModelArtifactMetadata[] = [];
      let modelDir = "";
      let totalBytes = 0;

      for (const staged of stagedArtifacts) {
        const target = await resolveContainedModelArtifactPath(
          this.rootDir,
          modelId,
          staged.artifact.fileName,
          this.platform,
        );
        modelDir = target.modelDir;
        await fs.rename(staged.stagingPath, target.filePath);
        await syncDirectoryEntry(target.modelDir);
        totalBytes += staged.sizeBytes;
        promotedArtifacts.push({
          fileName: staged.artifact.fileName,
          sha256: staged.sha256,
          sizeBytes: staged.sizeBytes,
          filePath: target.filePath,
        });
      }

      const installedAt = new Date(this.now()).toISOString();
      await this.runRegistryExclusive(async () => {
        const registry = await this.readRegistry();
        const nextRegistry: PersistedVoiceModelRegistry = {
          version: 1,
          models: {
            ...registry.models,
            [modelId]: {
              modelId,
              version: manifest.version,
              installedAt,
              totalBytes,
              artifacts: promotedArtifacts.map(({ fileName, sha256, sizeBytes }) => ({
                fileName,
                sha256,
                sizeBytes,
              })),
            },
          },
        };
        await writeVoicePrivateJsonFile(
          this.rootDir,
          VOICE_MODEL_REGISTRY_FILE,
          nextRegistry,
          this.platform,
        );
      });

      return {
        modelId,
        version: manifest.version,
        modelDir,
        installedAt,
        totalBytes,
        artifacts: promotedArtifacts,
      };
    } catch (error) {
      // Unlink any staged artifacts so zero corrupted or partial files remain.
      await Promise.all(
        stagedArtifacts.map((staged) =>
          fs.rm(staged.stagingPath, { force: true }).catch(() => undefined),
        ),
      );
      if (error instanceof VoiceDictationError) throw error;
      throw new VoiceDictationError({
        code: "STORAGE_ERROR",
        message: redactVoiceErrorMessage(error),
      });
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  private async downloadAndVerifyArtifact(input: {
    readonly modelId: LocalVoiceModelId;
    readonly artifact: LocalVoiceModelArtifact;
    readonly stagingDir: string;
    readonly maxBytes: number;
    readonly signal: AbortSignal;
    readonly onProgress?: (progress: VoiceModelDownloadProgress) => void;
  }): Promise<{
    readonly artifact: LocalVoiceModelArtifact;
    readonly stagingPath: string;
    readonly sizeBytes: number;
    readonly sha256: string;
  }> {
    validateSafeVoiceSegment(input.modelId, "model id");
    validateSafeVoiceSegment(input.artifact.fileName, "model artifact");

    const response = await openVerifiedDownloadStream({
      initialUrl: input.artifact.url,
      allowedHosts: this.allowedHosts,
      fetchImpl: this.fetchImpl,
      resolveHostAddresses: this.resolveHostAddresses,
      maxRedirects: this.maxRedirects,
      signal: input.signal,
    });

    const stagingPath = path.join(
      input.stagingDir,
      `${input.modelId}.${input.artifact.fileName}.${process.pid}.${randomUUID()}.tmp`,
    );
    let handle: fs.FileHandle | null = null;
    let keepStagedFile = false;
    let handleClosed = false;
    const closeHandle = async () => {
      if (handleClosed || handle === null) return;
      handleClosed = true;
      await handle.close();
    };

    try {
      const contentEncoding = response.headers.get("content-encoding")?.trim().toLowerCase();
      if (contentEncoding && contentEncoding !== "identity") {
        throw new VoiceDictationError({
          code: "PROVIDER_HTTP_ERROR",
          message: `Refusing compressed model download response (${contentEncoding}) to preserve exact size bounds.`,
        });
      }

      const declaredHeader = response.headers.get("content-length");
      const declaredLength =
        declaredHeader !== null && /^\d+$/.test(declaredHeader.trim())
          ? Number.parseInt(declaredHeader.trim(), 10)
          : null;
      if (declaredLength !== null && declaredLength > input.maxBytes) {
        throw new VoiceDictationError({
          code: "MODEL_TOO_LARGE",
          message: `Model artifact "${input.artifact.fileName}" declared size (${declaredLength} bytes) exceeds cap (${input.maxBytes} bytes).`,
        });
      }

      const noFollowFlag = supportsPosixPermissions(this.platform) ? fsConstants.O_NOFOLLOW : 0;
      handle = await fs.open(
        stagingPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag,
        PRIVATE_FILE_MODE,
      );

      if (supportsPosixPermissions(this.platform)) {
        await handle.chmod(PRIVATE_FILE_MODE);
      }

      const hash = createHash("sha256");
      let totalBytes = 0;

      const throwIfAborted = () => {
        if (!input.signal.aborted) return;
        const reason = input.signal.reason;
        if (reason instanceof VoiceDictationError) throw reason;
        throw new VoiceDictationError({
          code: "ABORTED",
          message: "Voice model download was cancelled.",
        });
      };

      const writeChunk = async (chunk: Uint8Array) => {
        throwIfAborted();
        totalBytes += chunk.byteLength;
        if (totalBytes > input.maxBytes) {
          throw new VoiceDictationError({
            code: "MODEL_TOO_LARGE",
            message: `Model artifact "${input.artifact.fileName}" exceeded the ${input.maxBytes}-byte download limit.`,
          });
        }
        hash.update(chunk);
        await writeAllToHandle(handle!, chunk);
        input.onProgress?.({
          modelId: input.modelId,
          artifactFileName: input.artifact.fileName,
          downloadedBytes: totalBytes,
          totalBytes: declaredLength,
        });
      };

      if (response.body) {
        const reader = response.body.getReader();
        const onAbort = () => {
          void reader.cancel().catch(() => undefined);
        };
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener("abort", onAbort, { once: true });
        }
        try {
          while (true) {
            throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              await writeChunk(value);
            }
          }
          throwIfAborted();
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          throwIfAborted();
          throw error;
        } finally {
          input.signal.removeEventListener("abort", onAbort);
          reader.releaseLock();
        }
      } else {
        throwIfAborted();
      }

      await handle.sync();
      const descriptorStat = await handle.stat();
      await closeHandle();

      const pathStat = await fs.lstat(stagingPath);
      assertSameRegularFile(descriptorStat, pathStat, stagingPath, this.platform);

      const actualSha256 = hash.digest("hex");
      if (!constantTimeHexEquals(actualSha256, input.artifact.sha256)) {
        throw new VoiceDictationError({
          code: "CHECKSUM_MISMATCH",
          message: `SHA-256 checksum mismatch for model artifact "${input.artifact.fileName}".`,
        });
      }

      if (
        input.artifact.expectedBytes !== undefined &&
        totalBytes !== input.artifact.expectedBytes
      ) {
        throw new VoiceDictationError({
          code: "CHECKSUM_MISMATCH",
          message: `Byte size mismatch for model artifact "${input.artifact.fileName}" (got ${totalBytes}, expected ${input.artifact.expectedBytes}).`,
        });
      }

      keepStagedFile = true;
      return {
        artifact: input.artifact,
        stagingPath,
        sizeBytes: totalBytes,
        sha256: actualSha256,
      };
    } finally {
      await discardResponseBody(response);
      await closeHandle().catch(() => undefined);
      if (!keepStagedFile && handle !== null) {
        await fs.rm(stagingPath, { force: true }).catch(() => undefined);
      }
    }
  }

  async removeModel(modelId: LocalVoiceModelId): Promise<boolean> {
    this.getManifest(modelId);
    validateSafeVoiceSegment(modelId, "model id");
    return this.runRegistryExclusive(async () => {
      const registry = await this.readRegistry();
      const existedInRegistry = Boolean(registry.models[modelId]);
      const modelsParentDir = await resolveExistingContainedVoiceSubdir(this.rootDir, ["models"]);
      let existedOnDisk = false;
      let modelDir: string | null = null;
      if (modelsParentDir !== null) {
        const candidateDir = path.resolve(modelsParentDir, modelId);
        if (path.dirname(candidateDir) !== modelsParentDir) {
          throw new VoiceDictationError({
            code: "STORAGE_ERROR",
            message: `Model directory "${modelId}" escaped containment root.`,
          });
        }
        try {
          const stat = await fs.lstat(candidateDir);
          if (stat.isSymbolicLink()) {
            throw new VoiceDictationError({
              code: "STORAGE_ERROR",
              message: `Refusing to remove symlinked model directory "${modelId}".`,
            });
          }
          existedOnDisk = true;
          modelDir = candidateDir;
        } catch (error) {
          if (error instanceof VoiceDictationError) throw error;
          existedOnDisk = false;
        }
      }

      if (existedOnDisk && modelDir !== null) {
        await fs.rm(modelDir, { recursive: true, force: true });
      }
      if (existedInRegistry) {
        const nextModels = { ...registry.models };
        delete nextModels[modelId];
        await writeVoicePrivateJsonFile(
          this.rootDir,
          VOICE_MODEL_REGISTRY_FILE,
          { version: 1, models: nextModels } satisfies PersistedVoiceModelRegistry,
          this.platform,
        );
      }
      return existedInRegistry || existedOnDisk;
    });
  }
}
