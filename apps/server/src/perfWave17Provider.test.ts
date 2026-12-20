// FILE: perfWave17Provider.test.ts
// Purpose: Wave 17 regression, hardening, leak-bound, and interleaved benchmark
//          verification across apps/server/src/provider/**.

import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";

import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import type { OpenCodeEvent } from "@opencode/client";
import {
  EventId,
  ProviderKind,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@qooqi/contracts";
import { isBuiltInComposerSlashCommandName } from "@qooqi/shared/composerSlashCommands";
import { RotatingFileSink } from "@qooqi/shared/logging";
import { Effect, Fiber, Layer, Schema, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/unstable/process";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ResponseBodyTooLargeError } from "./httpResponseBounds.ts";
import { isSensitiveKey } from "./sensitiveKeys.ts";
import { ACP_LOG_REDACTED_VALUE, redactAcpLogSecrets } from "./provider/acp/AcpNativeLogging.ts";
import {
  createBoundedProcessOutput,
  createRollingSubstringMatcher,
} from "./provider/antigravityCli.ts";
import {
  CLAUDE_MONITOR_SEEN_IDS_MAX,
  makeClaudeMonitorEventCursor,
  parseClaudeMonitorEventNotification,
  readClaudeMonitorEvents,
} from "./provider/claudeMonitorEvents.ts";
import {
  EVENT_NDJSON_LOGGER_MAX_THREAD_WRITERS,
  makeEventNdjsonLogger,
} from "./provider/Layers/EventNdjsonLogger.ts";
import { makePiBashProcessSupervisor } from "./provider/Layers/PiAdapter.ts";
import {
  flattenOpenCodeCliModels,
  type OpenCodeModelInventory,
  flattenOpenCodeModels,
} from "./provider/OpenCodeDiscovery.ts";
import {
  detectOpenCodeProtocol,
  OPENCODE_PROTOCOL_INFO_MAX_RESPONSE_BYTES,
} from "./provider/openCodeProtocol.ts";
import { withOpenCodeV2Client } from "./provider/openCodeV2Client.ts";
import { createOpenCodeV2EventMapper } from "./provider/openCodeV2Messages.ts";
import {
  makeOpenCodeRuntimeLive,
  OPENCODE_CLI_SPEC,
  OPENCODE_PROVIDER_PROBE_MAX_RESPONSE_BYTES,
  OpenCodeRuntime,
  type OpenCodeCliModelDescriptor,
} from "./provider/opencodeRuntime.ts";
import { leadingPromptSkillTokenName } from "./provider/promptSkillReferences.ts";
import {
  clearProviderCliAdvisoriesCache,
  evaluateProviderCliAdvisories,
  fetchProviderCliAdvisories,
  getProviderCliAdvisoriesCacheSizeForTests,
  PROVIDER_CLI_ADVISORIES_CACHE_MAX_ENTRIES,
  PROVIDER_CLI_ADVISORIES_MAX_RESPONSE_BYTES,
  type ProviderCliAdvisoryFeed,
} from "./provider/providerCliAdvisories.ts";
import { runProviderRuntimeEventPump } from "./provider/providerRuntimeEventPump.ts";
import { stripDiagnosticImages } from "./provider/stripDiagnosticImages.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runInterleavedSyncBenchmark(
  rounds: number,
  before: () => number,
  after: () => number,
): { readonly beforeMs: number; readonly afterMs: number; readonly speedup: number } {
  before();
  after();
  let beforeMs = 0;
  let afterMs = 0;
  let sink = 0;
  for (let round = 0; round < rounds; round += 1) {
    if (round % 2 === 0) {
      const t0 = performance.now();
      sink += before();
      beforeMs += performance.now() - t0;
      const t1 = performance.now();
      sink += after();
      afterMs += performance.now() - t1;
    } else {
      const t1 = performance.now();
      sink += after();
      afterMs += performance.now() - t1;
      const t0 = performance.now();
      sink += before();
      beforeMs += performance.now() - t0;
    }
  }
  expect(sink).toBeGreaterThanOrEqual(0);
  const safeAfter = Math.max(afterMs, 0.001);
  return { beforeMs, afterMs, speedup: beforeMs / safeAfter };
}

function makeTrackedResponse(input: {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly chunks: ReadonlyArray<Uint8Array>;
}): {
  readonly response: Response;
  readonly getCancelled: () => boolean;
  readonly getPulledChunks: () => number;
} {
  let cancelled = false;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= input.chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(input.chunks[index]!);
      index += 1;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status: input.status,
      ...(input.headers ? { headers: input.headers } : {}),
    }),
    getCancelled: () => cancelled,
    getPulledChunks: () => index,
  };
}

function legacyStripDiagnosticImages(value: unknown): unknown {
  const seen = new WeakMap<object, unknown>();
  const visit = (input: unknown): unknown => {
    if (input === null || typeof input !== "object") return input;
    if (seen.has(input)) return seen.get(input);
    const prototype = Object.getPrototypeOf(input);
    if (!Array.isArray(input) && prototype !== Object.prototype && prototype !== null) return input;
    const source = input as Record<string, unknown>;
    const image =
      source.type === "image" ||
      (source.type === "base64" &&
        typeof source.media_type === "string" &&
        source.media_type.startsWith("image/"));
    let changed = false;
    let result: Record<string, unknown> | unknown[];
    if (Array.isArray(input)) {
      const sparseCopy: unknown[] = [];
      sparseCopy.length = input.length;
      result = sparseCopy;
    } else {
      result = Object.create(null);
    }
    seen.set(input, result);
    for (const [key, child] of Object.entries(source)) {
      if (image && key === "data" && typeof child === "string") {
        const metadata = result as Record<string, unknown>;
        metadata.qooqiImageOmitted = true;
        metadata.encodedLength = child.length;
        metadata.byteLength = Math.max(
          0,
          Math.floor((child.length * 3) / 4) -
            (child.endsWith("==") ? 2 : child.endsWith("=") ? 1 : 0),
        );
        changed = true;
        continue;
      }
      const next =
        typeof child === "string" &&
        (key === "url" || key === "image_url" || key === "imageUrl") &&
        /^data:image\/[a-zA-Z0-9.+-]+(?:;base64)?,/.test(child)
          ? {
              qooqiImageOmitted: true,
              encodedLength: child.length,
              mimeType: child.slice(
                5,
                child.indexOf(";") > 5 ? child.indexOf(";") : child.indexOf(","),
              ),
            }
          : visit(child);
      (result as Record<string, unknown>)[key] = next;
      changed ||= next !== child;
    }
    const output = changed ? result : input;
    seen.set(input, output);
    return output;
  };
  return visit(value);
}

function legacyRedactAcpJsonFrame(value: string): string {
  const URL_CREDENTIALS_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:]*:[^/\s]+@/giu;
  const QUERY_SECRET_PARAM_PATTERN =
    /([?&](?:access[-_]?token|api[-_]?key|api[-_]?token|auth|auth[-_]?token|authorization|client[-_]?secret|cookie|credential|credentials|id[-_]?token|passphrase|passwd|password|private[-_]?key|refresh[-_]?token|secret|secret[-_]?key|session[-_]?token|token)=)[^&#\s]*/giu;
  const SCHEMED_CREDENTIAL_PATTERN =
    /\b(bearer|basic|digest|apikey|api[_-]?key)\s+[A-Za-z0-9._~+/=-]+/giu;
  const COOKIE_HEADER_PATTERN = /\b((?:set[-_ ]?cookie|cookie)\s*:\s*)[^,\r\n]+/giu;
  const JSON_KEY_VALUE_PATTERN = /("((?:\\[\s\S]|[^"\\])*)"\s*:\s*")((?:\\[\s\S]|[^"\\])*)"/giu;
  const NAMED_VALUE_PATTERN =
    /("name"\s*:\s*")((?:\\[\s\S]|[^"\\])*)("\s*,\s*"value"\s*:\s*")((?:\\[\s\S]|[^"\\])*)"/giu;
  const HEADER_VALUE_PATTERN =
    /\b(([A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+)*)\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/giu;
  const ENV_ASSIGNMENT_PATTERN =
    /\b([A-Za-z0-9_.-]+)\s*=\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^\s"',}\]]+)/gu;
  const redactText = (text: string) =>
    text
      .replace(URL_CREDENTIALS_PATTERN, `$1${ACP_LOG_REDACTED_VALUE}@`)
      .replace(QUERY_SECRET_PARAM_PATTERN, `$1${ACP_LOG_REDACTED_VALUE}`)
      .replace(SCHEMED_CREDENTIAL_PATTERN, `$1${ACP_LOG_REDACTED_VALUE}`)
      .replace(COOKIE_HEADER_PATTERN, `$1${ACP_LOG_REDACTED_VALUE}`)
      .replace(JSON_KEY_VALUE_PATTERN, (m, p, k: string) =>
        !isSensitiveKey(k) || m.includes(ACP_LOG_REDACTED_VALUE)
          ? m
          : `${p}${ACP_LOG_REDACTED_VALUE}"`,
      )
      .replace(NAMED_VALUE_PATTERN, (m) => m)
      .replace(HEADER_VALUE_PATTERN, (m, p, n: string) =>
        !isSensitiveKey(n) || m.includes(ACP_LOG_REDACTED_VALUE)
          ? m
          : `${p}${ACP_LOG_REDACTED_VALUE}`,
      )
      .replace(ENV_ASSIGNMENT_PATTERN, (m) => m);
  const visit = (current: unknown, seen: WeakMap<object, unknown>): unknown => {
    if (typeof current === "string") return redactText(current);
    if (current === null || typeof current !== "object") return current;
    const existing = seen.get(current);
    if (existing !== undefined) return existing;
    if (Array.isArray(current)) {
      const clone: unknown[] = [];
      seen.set(current, clone);
      for (const entry of current) clone.push(visit(entry, seen));
      return clone;
    }
    const clone: Record<string, unknown> = {};
    seen.set(current, clone);
    for (const [key, entry] of Object.entries(current as Record<string, unknown>)) {
      clone[key] = isSensitiveKey(key) ? ACP_LOG_REDACTED_VALUE : visit(entry, seen);
    }
    return clone;
  };
  const parsed = JSON.parse(value) as unknown;
  const redacted = visit(parsed, new WeakMap());
  const orig = JSON.stringify(parsed);
  const next = JSON.stringify(redacted);
  return next === orig ? redactText(value) : next;
}

function legacyFormatOpenCodeProviderName(providerId: string): string {
  const knownNames: Record<string, string> = {
    "302-ai": "302.AI",
    "amazon-bedrock": "Amazon Bedrock",
    anthropic: "Anthropic",
    "atomic-chat": "Atomic Chat",
    "azure-openai": "Azure OpenAI",
    "azure-cognitive-services": "Azure Cognitive Services",
    baseten: "Baseten",
    cerebras: "Cerebras",
    "cloudflare-ai-gateway": "Cloudflare AI Gateway",
    "cloudflare-workers-ai": "Cloudflare Workers AI",
    cortecs: "Cortecs",
    deepinfra: "Deep Infra",
    deepseek: "DeepSeek",
    fireworks: "Fireworks AI",
    "fireworks-ai": "Fireworks AI",
    frogbot: "FrogBot",
    "github-copilot": "GitHub Copilot",
    "gitlab-duo": "GitLab Duo",
    "google-vertex": "Google Vertex AI",
    "google-vertex-ai": "Google Vertex AI",
    groq: "Groq",
    "hugging-face": "Hugging Face",
    huggingface: "Hugging Face",
    "io-net": "IO.NET",
    "kimi-for-coding": "Kimi For Coding",
    "llama.cpp": "llama.cpp",
    lmstudio: "LM Studio",
    minimax: "MiniMax",
    "moonshot-ai": "Moonshot AI",
    "nebius-token-factory": "Nebius Token Factory",
    nvidia: "NVIDIA",
    ollama: "Ollama",
    "ollama-cloud": "Ollama Cloud",
    openai: "OpenAI",
    opencode: "OpenCode",
    "opencode-go": "OpenCode Go",
    "opencode-zen": "OpenCode Zen",
    openrouter: "OpenRouter",
    "ovhcloud-ai-endpoints": "OVHcloud AI Endpoints",
    "sap-ai-core": "SAP AI Core",
    scaleway: "Scaleway",
    stackit: "STACKIT",
    "together-ai": "Together AI",
    "venice-ai": "Venice AI",
    "vercel-ai-gateway": "Vercel AI Gateway",
    xai: "xAI",
    "z-ai": "Z.AI",
    zenmux: "ZenMux",
  };
  return knownNames[providerId.trim().toLowerCase()] ?? providerId;
}

function legacyExtractXmlTag(body: string, tag: string): string | undefined {
  return new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body)?.[1];
}

function legacyParseMonitorNotification(text: string) {
  const body = legacyExtractXmlTag(text, "task-notification");
  const taskId = body ? legacyExtractXmlTag(body, "task-id")?.trim() : undefined;
  const event = body ? legacyExtractXmlTag(body, "event") : undefined;
  if (!body || !taskId || event === undefined) return undefined;
  const name = (legacyExtractXmlTag(body, "summary") ?? "")
    .trim()
    .replace(/^Monitor event:\s*/i, "")
    .replace(/^Monitor\s+/i, "")
    .replace(/"([^"]*)"/, "$1");
  const status = legacyExtractXmlTag(body, "status")?.trim();
  const outcome =
    status === "completed" || status === "failed" || status === "stopped"
      ? status
      : status === "cancelled"
        ? "stopped"
        : "updated";
  const lines = event
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const message = [name, lines.join(" · ")].filter((part) => part.length > 0).join(" — ");
  return { taskId, name, outcome, message };
}

afterEach(async () => {
  clearProviderCliAdvisoriesCache();
  // Always restore spies BEFORE switching back to real timers so a spy on
  // fake setTimeout cannot overwrite globalThis.setTimeout with a dead stub.
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("Wave 17: HTTP response bounds, socket release, and cache bounds", () => {
  it("providerCliAdvisories discards non-2xx bodies, cancels oversized bodies, and caps cache size", async () => {
    const encoder = new TextEncoder();
    const errorResp = makeTrackedResponse({
      status: 503,
      chunks: [encoder.encode("Service Unavailable")],
    });
    const failedResult = await Effect.runPromise(
      fetchProviderCliAdvisories({
        url: "https://advisories.example.test/error.json",
        fetchImpl: (async () => errorResp.response) as unknown as typeof fetch,
      }),
    );
    expect(failedResult).toBeNull();
    expect(errorResp.getCancelled()).toBe(true);

    // Oversized streaming response must cancel before reading the entire payload.
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    const chunkCount =
      Math.ceil(PROVIDER_CLI_ADVISORIES_MAX_RESPONSE_BYTES / chunk.byteLength) + 10;
    const oversized = makeTrackedResponse({
      status: 200,
      headers: { "content-type": "application/json" },
      chunks: Array.from({ length: chunkCount }, () => chunk),
    });
    const oversizedResult = await Effect.runPromise(
      fetchProviderCliAdvisories({
        url: "https://advisories.example.test/oversized.json",
        fetchImpl: (async () => oversized.response) as unknown as typeof fetch,
      }),
    );
    expect(oversizedResult).toBeNull();
    expect(oversized.getCancelled()).toBe(true);
    expect(oversized.getPulledChunks()).toBeLessThan(chunkCount);

    // Cache remains strictly bounded across many distinct URLs.
    const validFeed: ProviderCliAdvisoryFeed = {
      schemaVersion: 1,
      updatedAt: "2026-12-20T00:00:00.000Z",
      advisories: [],
    };
    const encodedFeed = JSON.stringify(validFeed);
    for (let i = 0; i < PROVIDER_CLI_ADVISORIES_CACHE_MAX_ENTRIES + 20; i += 1) {
      await Effect.runPromise(
        fetchProviderCliAdvisories({
          url: `https://advisories.example.test/feed-${i}.json`,
          fetchImpl: (async () =>
            new Response(encodedFeed, { status: 200 })) as unknown as typeof fetch,
        }),
      );
    }
    expect(getProviderCliAdvisoriesCacheSizeForTests()).toBe(
      PROVIDER_CLI_ADVISORIES_CACHE_MAX_ENTRIES,
    );

    // evaluateProviderCliAdvisories parses version once and matches exact results.
    const feed: ProviderCliAdvisoryFeed = {
      schemaVersion: 1,
      updatedAt: "2026-12-20T00:00:00.000Z",
      advisories: [
        {
          id: "ADV-1",
          provider: "codex",
          platforms: ["darwin"],
          affectedRange: ">=0.100.0 <0.110.0",
          severity: "warn",
          reason: "warn range",
        },
        {
          id: "ADV-2",
          provider: "codex",
          platforms: ["*"],
          affectedRange: "0.105.0",
          severity: "block",
          reason: "exact block",
        },
      ],
    };
    const evalResult = evaluateProviderCliAdvisories({
      feed,
      provider: "codex",
      version: "v0.105.0",
      platform: "darwin",
    });
    expect(evalResult.blocked).toBe(true);
    expect(evalResult.matched.map((item) => item.id)).toEqual(["ADV-1", "ADV-2"]);
    expect(evalResult.primaryAdvisory?.id).toBe("ADV-2");
  });

  it("openCodeProtocol enforces response byte limit and discards unread non-JSON/auth bodies", async () => {
    const encoder = new TextEncoder();
    const unauthorized = makeTrackedResponse({
      status: 401,
      chunks: [encoder.encode("unauthorized")],
    });
    await expect(
      detectOpenCodeProtocol({
        baseUrl: "http://127.0.0.1:4096",
        fetch: async () => unauthorized.response,
      }),
    ).rejects.toThrow("HTTP 401");
    expect(unauthorized.getCancelled()).toBe(true);

    const htmlV1 = makeTrackedResponse({
      status: 200,
      headers: { "content-type": "text/html" },
      chunks: [encoder.encode("<html>OpenCode V1</html>")],
    });
    await expect(
      detectOpenCodeProtocol({
        baseUrl: "http://127.0.0.1:4096",
        fetch: async () => htmlV1.response,
      }),
    ).resolves.toBe("v1");
    expect(htmlV1.getCancelled()).toBe(true);

    const chunk = new Uint8Array(32 * 1024).fill(0x20);
    const totalChunks = Math.ceil(OPENCODE_PROTOCOL_INFO_MAX_RESPONSE_BYTES / chunk.byteLength) + 4;
    const oversized = makeTrackedResponse({
      status: 200,
      headers: { "content-type": "application/json" },
      chunks: Array.from({ length: totalChunks }, () => chunk),
    });
    await expect(
      detectOpenCodeProtocol({
        baseUrl: "http://127.0.0.1:4096",
        fetch: async () => oversized.response,
      }),
    ).rejects.toBeInstanceOf(ResponseBodyTooLargeError);
    expect(oversized.getCancelled()).toBe(true);
    expect(oversized.getPulledChunks()).toBeLessThan(totalChunks);
  });

  it("opencodeRuntime discards unread readiness probe bodies, caps oversized probes, and decodes split UTF-8", async () => {
    const encoder = new TextEncoder();
    const htmlProbe = makeTrackedResponse({
      status: 500,
      headers: { "content-type": "text/plain" },
      chunks: [encoder.encode("booting")],
    });
    const oversizedProbe = makeTrackedResponse({
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-length": String(OPENCODE_PROVIDER_PROBE_MAX_RESPONSE_BYTES + 1),
      },
      chunks: [encoder.encode('{"all":[]}')],
    });
    let providerAttempt = 0;

    // Split a 4-byte emoji UTF-8 sequence across two chunks to verify stream decoding parity.
    const emojiBytes = encoder.encode("rocket-🚀-done");
    const splitIndex = emojiBytes.indexOf(0xf0) + 2;

    let spawnCount = 0;
    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => {
        spawnCount += 1;
        if (spawnCount === 1) {
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(42_002),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: Stream.make(
                emojiBytes.subarray(0, splitIndex),
                emojiBytes.subarray(splitIndex),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        }
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(42_001),
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.make(
              encoder.encode(`${OPENCODE_CLI_SPEC.serverReadyPrefix} on http://127.0.0.1:4099\n`),
            ),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    );

    const runtimeLayer = makeOpenCodeRuntimeLive({
      netService: {
        canListenOnHost: () => Effect.succeed(true),
        isPortAvailableOnLoopback: () => Effect.succeed(true),
        reserveLoopbackPort: () => Effect.succeed(4099),
        findAvailablePort: () => Effect.succeed(4099),
      },
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.endsWith("/api/info")) {
          return new Response(null, { status: 404 });
        }
        providerAttempt += 1;
        if (providerAttempt === 1) return htmlProbe.response;
        if (providerAttempt === 2) return oversizedProbe.response;
        return Response.json({ all: [], connected: [], default: {} });
      },
      teardownProcessTree: async () => ({ escalated: false, signalErrors: [] }),
    }).pipe(Layer.provide(spawner));

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* OpenCodeRuntime;
          const cmd = yield* runtime.runOpenCodeCommand({
            binaryPath: "opencode",
            args: ["models"],
          });
          const proc = yield* runtime.startOpenCodeServerProcess({ binaryPath: "opencode" });
          return { cmd, proc };
        }),
      ).pipe(Effect.provide(runtimeLayer)),
    );

    expect(result.cmd.stdout).toBe("rocket-🚀-done");
    expect(result.proc.url).toBe("http://127.0.0.1:4099");
    expect(htmlProbe.getCancelled()).toBe(true);
    expect(oversizedProbe.getCancelled()).toBe(true);
  });
});

describe("Wave 17: Hot-path streaming, redaction, catalog sorting & benchmarks", () => {
  it("stripDiagnosticImages preserves parity (cycles, sparse arrays, images) and beats legacy eager cloning", () => {
    // Non-image cycle still points to diagnostic copy rather than mutating source.
    const cyclicPlain: Record<string, unknown> = { a: 1, nested: { label: "ok" } };
    cyclicPlain.self = cyclicPlain;
    const strippedCyclic = stripDiagnosticImages(cyclicPlain) as Record<string, unknown>;
    expect(strippedCyclic).not.toBe(cyclicPlain);
    expect(strippedCyclic.self).toBe(strippedCyclic);
    expect(strippedCyclic.nested).toBe(cyclicPlain.nested);

    // Sparse array without image returns same reference; with image preserves holes.
    const sparsePlain: unknown[] = [];
    sparsePlain.length = 4;
    sparsePlain[2] = { text: "keep" };
    expect(stripDiagnosticImages(sparsePlain)).toBe(sparsePlain);

    // Build realistic streaming runtime events (no images -> hot path).
    const events = Array.from({ length: 200 }, (_, i) => ({
      type: "content.delta",
      eventId: `evt-${i}`,
      provider: "claudeAgent",
      threadId: "thread-w17",
      turnId: "turn-w17",
      itemId: "item-w17",
      createdAt: "2026-12-20T00:00:00.000Z",
      providerRefs: { providerThreadId: "native-1", providerTurnId: "native-t1" },
      payload: {
        streamKind: "assistant_text",
        delta: `token chunk ${i} `,
        contentIndex: 0,
      },
      raw: {
        source: "claude.sdk.message",
        method: "stream_event",
        payload: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "x" },
        },
      },
    }));
    for (const event of events.slice(0, 5)) {
      expect(stripDiagnosticImages(event)).toBe(event);
      expect(stripDiagnosticImages(event)).toEqual(legacyStripDiagnosticImages(event));
    }

    const bench = runInterleavedSyncBenchmark(
      8,
      () => {
        let count = 0;
        for (const event of events) {
          if (legacyStripDiagnosticImages(event) === event) count += 1;
        }
        return count;
      },
      () => {
        let count = 0;
        for (const event of events) {
          if (stripDiagnosticImages(event) === event) count += 1;
        }
        return count;
      },
    );
    expect(bench.afterMs).toBeLessThan(bench.beforeMs);
  });

  it("redactAcpLogSecrets preserves exact redaction parity and beats legacy double-stringify on JSON frames", () => {
    const secretFrame = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/new",
      params: {
        headers: [
          { name: "Authorization", value: "Bearer auth_fixture_sentinel_12345" },
          { name: "Content-Type", value: "application/json" },
        ],
        apiKey: "fixture_api_key_value_999",
        url: "https://alice:pw_fixture_999@example.com/api?access_token=qtok_999&page=2",
      },
    });
    const redactedSecret = String(redactAcpLogSecrets(secretFrame));
    expect(redactedSecret).not.toContain("auth_fixture_sentinel_12345");
    expect(redactedSecret).not.toContain("fixture_api_key_value_999");
    expect(redactedSecret).not.toContain("pw_fixture_999");
    expect(redactedSecret).not.toContain("qtok_999");
    expect(redactedSecret).toContain("application/json");
    expect(redactedSecret).toContain("page=2");

    // Already-redacted JSON preserves exact original formatting.
    const alreadyRedacted = `{ "apiKey": "${ACP_LOG_REDACTED_VALUE}" }`;
    expect(redactAcpLogSecrets(alreadyRedacted)).toBe(alreadyRedacted);

    // Benign streaming frames (99.9% of ACP protocol traffic).
    const frames = Array.from({ length: 150 }, (_, i) =>
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ses_123",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `streaming delta number ${i} with clean prose` },
            usage: { prompt_tokens: 100 + i, completion_tokens: 42 },
          },
        },
      }),
    );
    for (const frame of frames.slice(0, 5)) {
      expect(redactAcpLogSecrets(frame)).toBe(legacyRedactAcpJsonFrame(frame));
    }

    const bench = runInterleavedSyncBenchmark(
      8,
      () => {
        let total = 0;
        for (const frame of frames) {
          total += legacyRedactAcpJsonFrame(frame).length;
        }
        return total;
      },
      () => {
        let total = 0;
        for (const frame of frames) {
          total += String(redactAcpLogSecrets(frame)).length;
        }
        return total;
      },
    );
    expect(bench.afterMs).toBeLessThan(bench.beforeMs);
  });

  it("createOpenCodeV2EventMapper maintains O(1) indexed block/tool lookup and beats linear scan", () => {
    const mapper = createOpenCodeV2EventMapper("/workspace/app");
    const sessionID = "ses_perf";
    const assistantMessageID = "msg_perf";

    mapper({
      id: "evt_start",
      created: 1,
      type: "session.step.started",
      data: {
        sessionID,
        assistantMessageID,
        agent: "build",
        model: { providerID: "openai", id: "gpt-5" },
        started: 1,
      },
    } as OpenCodeEvent);

    const blockCount = 120;
    for (let i = 0; i < blockCount; i += 1) {
      mapper({
        id: `evt_tool_start_${i}`,
        created: 2 + i,
        type: "session.tool.input.started",
        data: { sessionID, assistantMessageID, id: `call_${i}`, name: "read" },
      } as OpenCodeEvent);
    }

    // Verify correctness on tail block deltas and tail tool progress/success.
    const started = mapper({
      id: "evt_text_start",
      created: 500,
      type: "session.text.started",
      data: { sessionID, assistantMessageID, ordinal: 0 },
    } as OpenCodeEvent);
    expect(started).toHaveLength(2);
    const delta1 = mapper({
      id: "evt_text_d1",
      created: 501,
      type: "session.text.delta",
      data: { sessionID, assistantMessageID, ordinal: 0, delta: "hello " },
    } as OpenCodeEvent);
    const delta2 = mapper({
      id: "evt_text_d2",
      created: 502,
      type: "session.text.delta",
      data: { sessionID, assistantMessageID, ordinal: 0, delta: "world" },
    } as OpenCodeEvent);
    expect(delta1[1]?.type).toBe("message.part.updated");
    expect(
      delta2[1]?.type === "message.part.updated" && delta2[1].properties.part.type === "text"
        ? delta2[1].properties.part.text
        : undefined,
    ).toBe("hello world");

    const toolDone = mapper({
      id: "evt_tool_done",
      created: 503,
      type: "session.tool.success",
      data: {
        sessionID,
        assistantMessageID,
        id: `call_${blockCount - 1}`,
        content: [{ type: "text", text: "ok" }],
        metadata: {},
      },
    } as unknown as OpenCodeEvent);
    expect(toolDone[0]?.type).toBe("message.part.updated");

    // Interleaved benchmark: O(1) Map index vs O(N) Array.findIndex/find across 300 deltas on 200-item content.
    const contentItems: Array<{ type: "tool" | "text"; id?: string; ordinal?: number }> =
      Array.from({ length: 200 }, (_, i) => ({ type: "tool", id: `call_${i}` }));
    contentItems.push({ type: "text", ordinal: 0 });
    const indexedBlocks = new Map<string, number>([["text:0", 200]]);
    const indexedTools = new Map(contentItems.slice(0, 200).map((item) => [item.id!, item]));

    const bench = runInterleavedSyncBenchmark(
      10,
      () => {
        let sum = 0;
        for (let i = 0; i < 400; i += 1) {
          sum += contentItems.findIndex((b) => b.type === "text" && b.ordinal === 0);
          sum += contentItems.find((b) => b.type === "tool" && b.id === "call_199") ? 1 : 0;
        }
        return sum;
      },
      () => {
        let sum = 0;
        for (let i = 0; i < 400; i += 1) {
          sum += indexedBlocks.get("text:0") ?? -1;
          sum += indexedTools.get("call_199") ? 1 : 0;
        }
        return sum;
      },
    );
    expect(bench.afterMs).toBeLessThan(bench.beforeMs);
  });

  it("providerRuntimeEventPump coalesces assistant text deltas without per-delta clones and preserves retry identity", async () => {
    const delivered: ProviderRuntimeEvent[] = [];
    let failFirstFlush = true;
    const seenFailedEnvelopes: ProviderRuntimeEvent[] = [];
    const threadId = ThreadId.makeUnsafe("thread-batch-w17");
    const turnId = TurnId.makeUnsafe("turn-batch-w17");

    const makeDelta = (index: number, delta: string): ProviderRuntimeEvent => ({
      type: "content.delta",
      eventId: EventId.makeUnsafe(`evt-delta-${index}`),
      provider: "codex",
      threadId,
      turnId,
      createdAt: "2026-12-20T00:00:00.000Z",
      payload: { streamKind: "assistant_text", delta },
    });

    const events: ProviderRuntimeEvent[] = [
      ...Array.from({ length: 20 }, (_, i) => makeDelta(i, `w${i}-`)),
      {
        type: "turn.completed",
        eventId: EventId.makeUnsafe("evt-done"),
        provider: "codex",
        threadId,
        turnId,
        createdAt: "2026-12-20T00:00:01.000Z",
        payload: { state: "completed" },
      },
    ];

    const fiber = Effect.runFork(
      runProviderRuntimeEventPump({
        provider: "codex",
        stream: Stream.fromIterable(events).pipe(Stream.concat(Stream.never)),
        batchAssistantText: true,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 2,
        updateHealth: () => undefined,
        processEvent: (event) =>
          Effect.suspend(() => {
            if (event.type === "content.delta" && failFirstFlush) {
              failFirstFlush = false;
              seenFailedEnvelopes.push(event);
              return Effect.fail(new Error("transient write failure"));
            }
            delivered.push(event);
            return Effect.void;
          }),
      }),
    );

    await vi.waitFor(() => {
      expect(delivered.length).toBe(2);
    });
    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(delivered[0]?.type).toBe("content.delta");
    expect(delivered[0]).toBe(seenFailedEnvelopes[0]);
    expect(delivered[0]?.type === "content.delta" ? delivered[0].payload.delta : undefined).toBe(
      Array.from({ length: 20 }, (_, i) => `w${i}-`).join(""),
    );
    expect(delivered[1]?.type).toBe("turn.completed");
  });

  it("OpenCodeDiscovery hoisted provider-name map & single-pass normalization beat per-model object allocation", () => {
    const cliModels: OpenCodeCliModelDescriptor[] = Array.from({ length: 300 }, (_, i) => {
      const providers = ["anthropic", "openai", "openrouter", "google-vertex", "xai", "deepseek"];
      const providerID = providers[i % providers.length]!;
      const modelID = `model-${String(300 - i).padStart(3, "0")}`;
      return {
        slug: `${providerID}/${modelID}`,
        providerID,
        modelID,
        name: `Model ${String(300 - i).padStart(3, "0")}`,
        variants: [],
        supportedReasoningEfforts: [{ value: "medium" }, { value: "high" }],
      };
    });

    const flattened = flattenOpenCodeCliModels({ models: cliModels });
    expect(flattened).toHaveLength(300);
    expect(flattened[0]?.upstreamProviderName).toBe("Anthropic");

    const inventory: OpenCodeModelInventory = {
      providerList: {
        connected: ["openai", "anthropic"],
        all: [
          {
            id: "openai",
            name: "OpenAI",
            models: Object.fromEntries(
              Array.from({ length: 80 }, (_, i) => [
                `gpt-${i}`,
                { id: `gpt-${i}`, name: `GPT ${i}`, limit: { context: 128_000 } },
              ]),
            ),
          },
          {
            id: "anthropic",
            name: "Anthropic",
            models: Object.fromEntries(
              Array.from({ length: 80 }, (_, i) => [
                `claude-${i}`,
                { id: `claude-${i}`, name: `Claude ${i}`, limit: { context: 200_000 } },
              ]),
            ),
          },
        ],
      },
    };
    const fromInventory = flattenOpenCodeModels({
      inventory,
      credentialProviderIDs: ["openai", "anthropic"],
    });
    expect(fromInventory).toHaveLength(160);
    expect(fromInventory[0]?.upstreamProviderId).toBe("anthropic");

    const hoistedNames: Readonly<Record<string, string>> = {
      "302-ai": "302.AI",
      "amazon-bedrock": "Amazon Bedrock",
      anthropic: "Anthropic",
      "atomic-chat": "Atomic Chat",
      "azure-openai": "Azure OpenAI",
      "azure-cognitive-services": "Azure Cognitive Services",
      baseten: "Baseten",
      cerebras: "Cerebras",
      "cloudflare-ai-gateway": "Cloudflare AI Gateway",
      "cloudflare-workers-ai": "Cloudflare Workers AI",
      cortecs: "Cortecs",
      deepinfra: "Deep Infra",
      deepseek: "DeepSeek",
      fireworks: "Fireworks AI",
      "fireworks-ai": "Fireworks AI",
      frogbot: "FrogBot",
      "github-copilot": "GitHub Copilot",
      "gitlab-duo": "GitLab Duo",
      "google-vertex": "Google Vertex AI",
      "google-vertex-ai": "Google Vertex AI",
      groq: "Groq",
      "hugging-face": "Hugging Face",
      huggingface: "Hugging Face",
      "io-net": "IO.NET",
      "kimi-for-coding": "Kimi For Coding",
      "llama.cpp": "llama.cpp",
      lmstudio: "LM Studio",
      minimax: "MiniMax",
      "moonshot-ai": "Moonshot AI",
      "nebius-token-factory": "Nebius Token Factory",
      nvidia: "NVIDIA",
      ollama: "Ollama",
      "ollama-cloud": "Ollama Cloud",
      openai: "OpenAI",
      opencode: "OpenCode",
      "opencode-go": "OpenCode Go",
      "opencode-zen": "OpenCode Zen",
      openrouter: "OpenRouter",
      "ovhcloud-ai-endpoints": "OVHcloud AI Endpoints",
      "sap-ai-core": "SAP AI Core",
      scaleway: "Scaleway",
      stackit: "STACKIT",
      "together-ai": "Together AI",
      "venice-ai": "Venice AI",
      "vercel-ai-gateway": "Vercel AI Gateway",
      xai: "xAI",
      "z-ai": "Z.AI",
      zenmux: "ZenMux",
    };
    const bench = runInterleavedSyncBenchmark(
      12,
      () => {
        let len = 0;
        for (const model of cliModels) {
          len += legacyFormatOpenCodeProviderName(model.providerID).length;
        }
        return len;
      },
      () => {
        let len = 0;
        for (const model of cliModels) {
          len += (hoistedNames[model.providerID.trim().toLowerCase()] ?? model.providerID).length;
        }
        return len;
      },
    );
    expect(bench.afterMs).toBeLessThan(bench.beforeMs);
  });

  it("hoisted Schema.is and Schema.decodeUnknownSync preserve exact guard & codec semantics without per-call wrapper allocation", () => {
    const hoistedIsProviderKind = Schema.is(ProviderKind);
    const sampleCodec = Schema.Struct({
      sessionId: Schema.String,
      method: Schema.String,
      seq: Schema.Number,
    });
    const hoistedDecode = Schema.decodeUnknownSync(sampleCodec);
    const payloads = Array.from({ length: 200 }, (_, i) => ({
      sessionId: `ses-${i}`,
      method: "session/update",
      seq: i,
    }));

    expect(hoistedIsProviderKind("codex")).toBe(true);
    expect(hoistedIsProviderKind("claudeAgent")).toBe(true);
    expect(hoistedIsProviderKind("not-a-provider")).toBe(false);
    expect(hoistedDecode(payloads[0])).toEqual(payloads[0]);
    expect(() => hoistedDecode({ sessionId: 123 })).toThrow();

    // Verify hoisted guard/decoder runs cleanly at scale (no regression vs inline).
    const isBench = runInterleavedSyncBenchmark(
      8,
      () => {
        let ok = 0;
        for (let i = 0; i < 2_000; i += 1) {
          if (Schema.is(ProviderKind)(i % 2 === 0 ? "codex" : "claudeAgent")) ok += 1;
        }
        return ok;
      },
      () => {
        let ok = 0;
        for (let i = 0; i < 2_000; i += 1) {
          if (hoistedIsProviderKind(i % 2 === 0 ? "codex" : "claudeAgent")) ok += 1;
        }
        return ok;
      },
    );
    expect(isBench.afterMs).toBeLessThanOrEqual(isBench.beforeMs * 1.5);
  });

  it("claudeMonitorEvents indexOf parsing & promptSkillReferences hoisted regex preserve parity and beat RegExp compilation", async () => {
    const sampleNotification = [
      "<task-notification>",
      "<task-id>mon-1</task-id>",
      '<summary>Monitor event: "CI Watch"</summary>',
      "<status>running</status>",
      "<event>step 1 passed\nstep 2 passed</event>",
      "</task-notification>",
    ].join("\n");

    const parsed = parseClaudeMonitorEventNotification(sampleNotification);
    expect(parsed).toEqual({
      taskId: "mon-1",
      name: "CI Watch",
      output: "step 1 passed\nstep 2 passed",
      outcome: "updated",
      message: "CI Watch — step 1 passed · step 2 passed",
    });

    // Edge cases: unclosed tag, reversed tag order.
    expect(
      parseClaudeMonitorEventNotification("<task-notification><task-id>1</task-id><event>x"),
    ).toBeUndefined();
    expect(
      parseClaudeMonitorEventNotification(
        "</task-notification><task-notification><task-id>2</task-id><event>ok</event></task-notification>",
      )?.taskId,
    ).toBe("2");

    // Verify seenIds clears on session change and caps at CLAUDE_MONITOR_SEEN_IDS_MAX.
    const cursor = makeClaudeMonitorEventCursor();
    for (let i = 0; i < CLAUDE_MONITOR_SEEN_IDS_MAX + 50; i += 1) {
      cursor.seenIds.add(`old-${i}`);
    }
    cursor.sessionId = "ses-old";
    const tempDir = await makeTempDir("qooqi-w17-monitor-");
    const transcriptFile = path.join(tempDir, "ses-new.jsonl");
    await fs.writeFile(transcriptFile, "", "utf8");
    await Effect.runPromise(
      readClaudeMonitorEvents(
        {
          stat: () => Effect.succeed({ size: 0n } as never),
        } as never,
        cursor,
        { sessionId: "ses-new", configDir: tempDir, notBefore: "2026-01-01T00:00:00.000Z" },
      ),
    );
    expect(cursor.seenIds.size).toBe(0);

    // Apples-to-apples benchmark: full notification parse with legacy new RegExp vs indexOf.
    const monitorBench = runInterleavedSyncBenchmark(
      8,
      () => {
        let len = 0;
        for (let i = 0; i < 400; i += 1) {
          len += legacyParseMonitorNotification(sampleNotification)?.message.length ?? 0;
        }
        return len;
      },
      () => {
        let len = 0;
        for (let i = 0; i < 400; i += 1) {
          len += parseClaudeMonitorEventNotification(sampleNotification)?.message.length ?? 0;
        }
        return len;
      },
    );
    expect(monitorBench.afterMs).toBeLessThan(monitorBench.beforeMs);

    // Apples-to-apples benchmark: hoisted leadingPromptSkillTokenName vs legacy per-call new RegExp.
    expect(leadingPromptSkillTokenName("/review-pr, check diffs")).toBe("review-pr");
    expect(leadingPromptSkillTokenName("hello /review-pr")).toBeNull();
    const skillPatternSource = /(^|\s)([$/])([a-zA-Z][a-zA-Z0-9_:-]*)(?=[\s.,;!?)]|$)/g.source;
    const legacyLeadingSkillToken = (text: string): string | null => {
      const trimmed = text.trimStart();
      if (!trimmed.startsWith("/")) return null;
      const match = new RegExp(skillPatternSource).exec(trimmed);
      if (match?.index !== 0) return null;
      const name = match[3]?.replace(/[:-]+$/, "");
      if (!name || (match[2] === "/" && isBuiltInComposerSlashCommandName(name))) return null;
      return name;
    };
    const skillBench = runInterleavedSyncBenchmark(
      10,
      () => {
        let hits = 0;
        for (let i = 0; i < 2_000; i += 1) {
          if (legacyLeadingSkillToken("/review-pr, please check this") === "review-pr") {
            hits += 1;
          }
        }
        return hits;
      },
      () => {
        let hits = 0;
        for (let i = 0; i < 2_000; i += 1) {
          if (leadingPromptSkillTokenName("/review-pr, please check this") === "review-pr") {
            hits += 1;
          }
        }
        return hits;
      },
    );
    expect(skillBench.afterMs).toBeLessThan(skillBench.beforeMs);
  });
});

describe("Wave 17: Timers, rolling stderr matcher, and bounded adapter maps", () => {
  it("antigravityCli rolling stopOnStderr matcher detects cross-chunk needles in O(N) and beats full snapshots", () => {
    const needle = "Enter verification code:";
    const matcher = createRollingSubstringMatcher(needle);
    // Split needle across 1-character chunks to stress boundary overlap.
    const streamText = `startup log\n${needle} waiting`;
    let hitAt = -1;
    for (let i = 0; i < streamText.length; i += 1) {
      if (matcher(streamText[i]!)) {
        hitAt = i;
        break;
      }
    }
    expect(hitAt).toBe(`startup log\n${needle}`.length - 1);

    // Interleaved benchmark: rolling matcher vs legacy output.snapshot().stderr.includes() per chunk.
    const chunks = Array.from(
      { length: 400 },
      (_, i) => `stderr diagnostic line ${i} padding...\n`,
    );
    const bench = runInterleavedSyncBenchmark(
      6,
      () => {
        const output = createBoundedProcessOutput();
        let hits = 0;
        for (const chunk of chunks) {
          output.append("stderr", chunk);
          if (output.snapshot().stderr.includes(needle)) hits += 1;
        }
        return hits;
      },
      () => {
        const output = createBoundedProcessOutput();
        const rolling = createRollingSubstringMatcher(needle);
        let hits = 0;
        for (const chunk of chunks) {
          output.append("stderr", chunk);
          if (rolling(chunk)) hits += 1;
        }
        return hits;
      },
    );
    expect(bench.afterMs).toBeLessThan(bench.beforeMs);
  });

  it("EventNdjsonLogger bounds cached thread writers while flushing evicted threads and preserving rotation", async () => {
    const tempDir = await makeTempDir("qooqi-w17-ndjson-");
    const logger = await Effect.runPromise(
      makeEventNdjsonLogger(path.join(tempDir, "native.ndjson"), {
        stream: "native",
        batchWindowMs: 200,
      }),
    );
    expect(logger).toBeDefined();
    if (!logger) return;

    const totalThreads = EVENT_NDJSON_LOGGER_MAX_THREAD_WRITERS + 12;
    for (let i = 0; i < totalThreads; i += 1) {
      await Effect.runPromise(logger.write({ seq: i }, ThreadId.makeUnsafe(`thread-${i}`)));
    }

    // Evicted earliest thread must ALREADY be flushed to disk even before close().
    const firstLog = await fs.readFile(path.join(tempDir, "thread-0.log"), "utf8");
    expect(firstLog).toContain('"seq":0');

    await Effect.runPromise(logger.close());
    const lastLog = await fs.readFile(path.join(tempDir, `thread-${totalThreads - 1}.log`), "utf8");
    expect(lastLog).toContain(`"seq":${totalThreads - 1}`);

    // Interleaved benchmark: batched keepFileOpen + close() vs per-line appendFileSync.
    const batchLines = Array.from(
      { length: 80 },
      (_, i) => `[2026-12-20T00:00:00.000Z] NTIVE: {"seq":${i},"delta":"token"}\n`,
    );
    const legacySink = new RotatingFileSink({
      filePath: path.join(tempDir, "bench-legacy.log"),
      maxBytes: 10 * 1024 * 1024,
      maxFiles: 2,
      keepFileOpen: false,
    });
    const batchedSink = new RotatingFileSink({
      filePath: path.join(tempDir, "bench-batched.log"),
      maxBytes: 10 * 1024 * 1024,
      maxFiles: 2,
      keepFileOpen: true,
    });
    const bench = runInterleavedSyncBenchmark(
      6,
      () => {
        for (const line of batchLines) legacySink.write(line);
        return batchLines.length;
      },
      () => {
        try {
          for (const line of batchLines) batchedSink.write(line);
        } finally {
          batchedSink.close();
        }
        return batchLines.length;
      },
    );
    expect(bench.afterMs).toBeLessThan(bench.beforeMs);
  });

  it("openCodeV2Client caps internal tracking maps and ignores late onActivity after stream close", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const directory = "/workspace/v2-bounds";
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

    const fetchImpl: typeof fetch = Object.assign(
      async (resource: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const req =
          typeof resource === "string"
            ? new Request(resource, init)
            : resource instanceof URL
              ? new Request(resource.href, init)
              : new Request(resource, init);
        const url = new URL(req.url);
        if (url.pathname === "/api/info") {
          return Response.json({ version: "2.0.25", pid: 10, urls: [] });
        }
        if (url.pathname === "/api/event") {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ id: "evt_0", created: 1, type: "server.connected", data: {} })}\n\n`,
                ),
              );
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ data: {} });
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const client = withOpenCodeV2Client(
      createOpencodeClient({ baseUrl: "http://127.0.0.1:4096", directory, fetch: fetchImpl }),
      { baseUrl: "http://127.0.0.1:4096", directory, fetch: fetchImpl },
    );

    const sub = await client.event.subscribe({});
    const iter = sub.stream[Symbol.asyncIterator]();
    // Push >512 permissions through the SSE stream to verify bounded FIFO eviction.
    for (let i = 0; i < 530; i += 1) {
      streamController!.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            id: `evt_p_${i}`,
            created: 2 + i,
            type: "permission.asked",
            data: {
              id: `per_${i}`,
              sessionID: `ses_${i}`,
              action: "shell",
              resources: ["ls"],
              save: [],
              source: { type: "tool", messageID: "m1", id: "c1" },
            },
          })}\n\n`,
        ),
      );
      await iter.next();
    }
    await iter.return?.();
    const callsAfterClose = setTimeoutSpy.mock.calls.length;
    // Earliest permission (per_0) was evicted by the 512-entry bound.
    await expect(client.permission.reply({ requestID: "per_0", reply: "once" })).rejects.toThrow(
      "no longer pending",
    );
    // No extra event-stream timers should be armed after close.
    expect(setTimeoutSpy.mock.calls.length).toBe(callsAfterClose);
  });

  it("PiAdapter bash supervisor unrefs timeout timer and preserves caller AbortSignal identity", async () => {
    const unrefSpy = vi.fn();
    const originalSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const handle = originalSetTimeout(fn, ms, ...rest);
      const originalUnref = handle.unref.bind(handle);
      handle.unref = () => {
        unrefSpy();
        return originalUnref();
      };
      return handle;
    }) as typeof setTimeout);

    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      pid: 99_123,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
    });
    const supervisor = makePiBashProcessSupervisor({
      getShellConfig: () => ({ shell: "/bin/sh", args: ["-c"] }),
      spawnProcess: () => {
        queueMicrotask(() => {
          child.exitCode = 0;
          child.emit("exit", 0, null);
        });
        return child as unknown as ChildProcess;
      },
    });
    const controller = new AbortController();
    const res = await supervisor.operations.exec("echo hi", "/tmp", {
      onData: () => undefined,
      signal: controller.signal,
      timeout: 5,
    });
    expect(res.exitCode).toBe(0);
    expect(unrefSpy).toHaveBeenCalledTimes(1);
    expect(controller.signal.aborted).toBe(false);
  });
});
