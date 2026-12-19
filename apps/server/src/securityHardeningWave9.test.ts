// FILE: securityHardeningWave9.test.ts
// Purpose: Regression evidence for the Wave 9 outbound-HTTP, cache, and
//          file-surface hardening: request deadlines, body release on early
//          returns, byte-capped reads, cache byte budgets, and symlink escapes.
// Layer: Server unit/integration tests (shuffle-safe: every test owns its temp
//        dirs, servers, stubs, and unique module-cache keys).

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ExternalChannelId } from "@qooqi/contracts";
import { outboundHttp, type OutboundHttpResponse } from "@qooqi/shared/outboundHttp";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureAgentGatewayStdioProxyScript } from "./agentGateway/stdioProxyScript.ts";
import { ensureDebugAdapter } from "./editor/debugAdapterInstaller.ts";
import { DiscordGatewayDriver } from "./externalChannels/discordGatewayDriver.ts";
import { resolveExternalChannelsRootDir } from "./externalChannels/externalChannelPaths.ts";
import { OwnerPairingStore } from "./externalChannels/ownerPairing.ts";
import { SlackSocketModeDriver } from "./externalChannels/slackSocketDriver.ts";
import {
  EXTERNAL_CHANNEL_MAX_POLL_RESPONSE_BYTES,
  EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES,
  TelegramLongPollDriver,
} from "./externalChannels/telegramDriver.ts";
import { WhatsAppAgentLongPollDriver } from "./externalChannels/whatsappAgentDriver.ts";
import {
  discardResponseBody,
  readResponseBytesWithinLimit,
  readResponseJsonWithinLimit,
  ResponseBodyTooLargeError,
  withRequestDeadline,
} from "./httpResponseBounds.ts";
import {
  buildLocalServerProcesses,
  enrichLocalServerProcessesWithPageTitles,
  parseLsofTcpListenOutput,
  type LocalServerProcessInfo,
} from "./localServerMonitor.ts";
import { resolveLatestProviderVersion } from "./provider/providerMaintenance.ts";
import { clearRegisteredSecrets } from "./secrets/runtimeSecretRedaction.ts";
import { clearSiteFaviconCache, resolveFavicon } from "./siteFaviconCache.ts";
import { copyGeneratedImageToStudioWorkspace } from "./studioGeneratedImages.ts";
import { listStudioThreadOutputs } from "./studioOutputs.ts";

// Synthetic credentials assembled at runtime so no literal token shape is committed.
const TELEGRAM_TEST_TOKEN = ["123456789", "AAFakeWave9BotToken_0123456789abcdef"].join(":");
const SLACK_TEST_APP_TOKEN = [
  "xapp",
  "1",
  "A0123456789",
  "9999999999999",
  "abcdef0123456789abcdef0123456789",
].join("-");
const SLACK_TEST_BOT_TOKEN = ["xoxb", "111111111111", "222222222222", "FakeWave9BotToken1"].join(
  "-",
);
const DISCORD_TEST_BOT_TOKEN = [
  "MTIzNDU2Nzg5MDEyMzQ1Njc4",
  "AbCdEf",
  "FakeWave9DiscordBotTokenSecret0123456789",
].join(".");

const CHUNK_BYTES = 64 * 1024;
// A pull-based stream may produce one chunk ahead of the reader before it is cancelled.
const STREAM_PREFETCH_SLACK_BYTES = 2 * CHUNK_BYTES;

/**
 * A response whose body is observable: `cancelled` flips when the consumer
 * releases the stream, `pulledBytes` counts what was produced. `endless`
 * bodies never close on their own (a hostile or hung upstream).
 */
function trackedResponse(input: {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly endless?: boolean;
}) {
  const state = { cancelled: false, pulledBytes: 0 };
  const encoded = input.body === undefined ? undefined : new TextEncoder().encode(input.body);
  let sentFixedBody = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (input.endless) {
        state.pulledBytes += CHUNK_BYTES;
        controller.enqueue(new Uint8Array(CHUNK_BYTES).fill(0x20));
        return;
      }
      if (encoded && !sentFixedBody) {
        sentFixedBody = true;
        state.pulledBytes += encoded.byteLength;
        controller.enqueue(encoded);
        return;
      }
      controller.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const response = new Response(stream, {
    status: input.status ?? 200,
    headers: input.headers ?? { "content-type": "application/json" },
  });
  return { response, state };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs = 3_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function capabilitiesFor(name: string) {
  return {
    provider: "codex" as const,
    packageName: name,
    latestVersionSource: { kind: "npm" as const, name },
    update: null,
  };
}

/** Streams headers plus one chunk and never ends: only a client cancel closes it. */
function holdOpen(response: ServerResponse, status: number, closed: () => void) {
  response.once("close", closed);
  response.writeHead(status, { "content-type": "application/json" });
  response.write(" ");
}

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("httpResponseBounds", () => {
  it("aborts a hung exchange at the deadline even without a caller signal", async () => {
    const signal = withRequestDeadline(undefined, 20);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error).name).toBe("TimeoutError");
  });

  it("propagates a caller abort through the combined deadline signal", () => {
    const caller = new AbortController();
    const signal = withRequestDeadline(caller.signal, 60_000);
    expect(signal.aborted).toBe(false);
    caller.abort(new Error("stopped"));
    expect(signal.aborted).toBe(true);
  });

  it("cancels a streamed body once it exceeds the cap instead of buffering it", async () => {
    const { response, state } = trackedResponse({ endless: true });
    await expect(readResponseBytesWithinLimit(response, 256 * 1024)).rejects.toBeInstanceOf(
      ResponseBodyTooLargeError,
    );
    expect(state.cancelled).toBe(true);
    expect(state.pulledBytes).toBeLessThan(1024 * 1024);
  });

  it("refuses an oversized declared content-length without reading the body", async () => {
    const { response, state } = trackedResponse({
      headers: { "content-length": String(10 * 1024 * 1024) },
      endless: true,
    });
    await expect(readResponseBytesWithinLimit(response, 1024)).rejects.toBeInstanceOf(
      ResponseBodyTooLargeError,
    );
    expect(state.cancelled).toBe(true);
  });

  it("reads JSON within the cap and tolerates discarding consumed or bodiless responses", async () => {
    const { response } = trackedResponse({ body: JSON.stringify({ ok: true }) });
    await expect(readResponseJsonWithinLimit(response, 1024)).resolves.toEqual({ ok: true });
    await expect(discardResponseBody(response)).resolves.toBeUndefined();
    await expect(discardResponseBody(new Response(null, { status: 204 }))).resolves.toBeUndefined();
  });
});

describe("external channel drivers", () => {
  let tempHome: string;
  let rootDir: string;

  beforeEach(async () => {
    clearRegisteredSecrets();
    tempHome = await makeTempDir("qooqi-wave9-channels-");
    rootDir = resolveExternalChannelsRootDir(tempHome);
  });

  afterEach(async () => {
    clearRegisteredSecrets();
    vi.restoreAllMocks();
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it("Telegram long-poll carries a deadline signal and backs off on an oversized body", async () => {
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    const tracked = trackedResponse({ endless: true });
    const driver = new TelegramLongPollDriver({
      channelId: ExternalChannelId.makeUnsafe("tg-wave9"),
      botToken: TELEGRAM_TEST_TOKEN,
      rootDir,
      ownerPairing: new OwnerPairingStore({ rootDir }),
      fetchImpl: async (_input, init) => {
        seenSignals.push(init?.signal);
        return tracked.response;
      },
      onInboundMessage: async () => undefined,
    });

    const result = await driver.pollOnce();

    expect(result.ok).toBe(false);
    expect(result.backoffMs).toBeGreaterThan(0);
    expect(tracked.state.cancelled).toBe(true);
    expect(tracked.state.pulledBytes).toBeLessThanOrEqual(
      EXTERNAL_CHANNEL_MAX_POLL_RESPONSE_BYTES + STREAM_PREFETCH_SLACK_BYTES,
    );
    // No caller signal was supplied, yet the request is still bounded.
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
    expect(seenSignals[0]?.aborted).toBe(false);
  });

  it("Telegram sendMessage links the caller signal to the request deadline", async () => {
    const caller = new AbortController();
    let requestSignal: AbortSignal | null | undefined;
    const driver = new TelegramLongPollDriver({
      channelId: ExternalChannelId.makeUnsafe("tg-wave9-send"),
      botToken: TELEGRAM_TEST_TOKEN,
      rootDir,
      ownerPairing: new OwnerPairingStore({ rootDir }),
      fetchImpl: async (_input, init) => {
        requestSignal = init?.signal;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
          headers: { "content-type": "application/json" },
        });
      },
      onInboundMessage: async () => undefined,
    });

    await expect(
      driver.sendMessage({ chatId: "42", text: "hello" }, caller.signal),
    ).resolves.toMatchObject({ messageIds: ["7"] });
    expect(requestSignal).toBeInstanceOf(AbortSignal);
    expect(requestSignal).not.toBe(caller.signal);
    caller.abort();
    expect(requestSignal?.aborted).toBe(true);
  });

  it("WhatsApp Agent poll backs off on an oversized body and releases it", async () => {
    const tracked = trackedResponse({ endless: true });
    const driver = new WhatsAppAgentLongPollDriver({
      channelId: ExternalChannelId.makeUnsafe("wa-wave9"),
      rootDir,
      initialApiKeys: [{ apiKey: "wa_agent_wave9OversizedBodyKey_secret", keyId: "primary" }],
      fetchImpl: async (_input, init) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return tracked.response;
      },
      onInboundMessage: async () => undefined,
    });

    const result = await driver.pollOnce();

    expect(result.ok).toBe(false);
    expect(tracked.state.cancelled).toBe(true);
  });

  it("Slack releases rate-limited bodies it never reads", async () => {
    const openTracked = trackedResponse({ status: 429, endless: true });
    const driver = new SlackSocketModeDriver({
      channelId: ExternalChannelId.makeUnsafe("slack-wave9"),
      appToken: SLACK_TEST_APP_TOKEN,
      botToken: SLACK_TEST_BOT_TOKEN,
      rootDir,
      allowlist: {},
      maxRateLimitRetries: 0,
      fetchImpl: async () => openTracked.response,
      onInboundMessage: async () => undefined,
    });

    await expect(driver.openConnectionUrl()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(openTracked.state.cancelled).toBe(true);
  });

  it("Slack chat.postMessage releases a rate-limited body before failing", async () => {
    const tracked = trackedResponse({ status: 429, endless: true });
    const driver = new SlackSocketModeDriver({
      channelId: ExternalChannelId.makeUnsafe("slack-wave9-post"),
      appToken: SLACK_TEST_APP_TOKEN,
      botToken: SLACK_TEST_BOT_TOKEN,
      rootDir,
      allowlist: {},
      maxRateLimitRetries: 0,
      fetchImpl: async () => tracked.response,
      onInboundMessage: async () => undefined,
    });

    await expect(
      driver.sendMessage({ channel: "C0123456789", text: "hello" }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(tracked.state.cancelled).toBe(true);
  });

  it("Discord send refuses an oversized body as a transport error", async () => {
    const tracked = trackedResponse({ status: 500, endless: true });
    const driver = new DiscordGatewayDriver({
      channelId: ExternalChannelId.makeUnsafe("discord-wave9"),
      botToken: DISCORD_TEST_BOT_TOKEN,
      rootDir,
      allowlist: {},
      fetchImpl: async (_input, init) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return tracked.response;
      },
      onInboundMessage: async () => undefined,
    });

    await expect(
      driver.sendMessage({ channelId: "222000222", text: "hello" }),
    ).rejects.toMatchObject({ code: "TRANSPORT_ERROR" });
    expect(tracked.state.cancelled).toBe(true);
    expect(tracked.state.pulledBytes).toBeLessThanOrEqual(
      EXTERNAL_CHANNEL_MAX_RESPONSE_BYTES + STREAM_PREFETCH_SLACK_BYTES,
    );
  });
});

describe("local server page-title probes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function buildViteServer(port: number) {
    const processInfo = new Map<number, LocalServerProcessInfo>([
      [123, { ppid: 1, commandLine: "node ./node_modules/.bin/vite" }],
    ]);
    return buildLocalServerProcesses(
      parseLsofTcpListenOutput(["p123", "cnode", "PTCP", `n127.0.0.1:${port}`].join("\n")),
      processInfo,
    );
  }

  const earlyReturnCases: ReadonlyArray<
    readonly [label: string, port: number, status: number, headers: Record<string, string>]
  > = [
    // Unique port per case: page titles are cached per URL at module scope.
    ["a redirect it follows", 59_301, 302, { location: "/next" }],
    ["a non-2xx answer", 59_302, 503, { "content-type": "text/html" }],
    ["a non-HTML answer", 59_303, 200, { "content-type": "application/octet-stream" }],
  ];

  it.each(earlyReturnCases)("releases the body of %s", async (_case, port, status, headers) => {
    const early: Array<ReturnType<typeof trackedResponse>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = input.toString();
        if (url.endsWith("/next")) {
          return new Response("<title>Settled</title>", {
            headers: { "content-type": "text/html" },
          });
        }
        const tracked = trackedResponse({ status, headers, endless: true });
        early.push(tracked);
        return tracked.response;
      }),
    );

    await enrichLocalServerProcessesWithPageTitles(buildViteServer(port));

    expect(early.length).toBeGreaterThan(0);
    for (const tracked of early) expect(tracked.state.cancelled).toBe(true);
  });
});

describe("provider latest-version lookups", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("releases a failed registry response body", async () => {
    const tracked = trackedResponse({ status: 503, endless: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tracked.response),
    );
    const version = await Effect.runPromise(
      resolveLatestProviderVersion(capabilitiesFor(`wave9-failed-${crypto.randomUUID()}`)),
    );
    expect(version).toBeNull();
    expect(tracked.state.cancelled).toBe(true);
  });

  it("refuses an oversized registry manifest without buffering it", async () => {
    const tracked = trackedResponse({ endless: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tracked.response),
    );
    const version = await Effect.runPromise(
      resolveLatestProviderVersion(capabilitiesFor(`wave9-huge-${crypto.randomUUID()}`)),
    );
    expect(version).toBeNull();
    expect(tracked.state.cancelled).toBe(true);
    expect(tracked.state.pulledBytes).toBeLessThanOrEqual(
      2 * 1024 * 1024 + STREAM_PREFETCH_SLACK_BYTES,
    );
  });

  it("still resolves a well-formed manifest", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ version: "9.9.9" }), {
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    await expect(
      Effect.runPromise(
        resolveLatestProviderVersion(capabilitiesFor(`wave9-ok-${crypto.randomUUID()}`)),
      ),
    ).resolves.toBe("9.9.9");
  });
});

describe("debug adapter download", () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await makeTempDir("qooqi-wave9-dap-");
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it("releases the body of a failed download", async () => {
    const tracked = trackedResponse({ status: 404, endless: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tracked.response),
    );
    await expect(ensureDebugAdapter(stateDir)).rejects.toThrow(/download failed \(404\)/);
    expect(tracked.state.cancelled).toBe(true);
  });

  it("releases the body of a download that declares an oversized length", async () => {
    const tracked = trackedResponse({
      headers: { "content-length": String(64 * 1024 * 1024) },
      endless: true,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tracked.response),
    );
    await expect(ensureDebugAdapter(stateDir)).rejects.toThrow(/too large/);
    expect(tracked.state.cancelled).toBe(true);
  });
});

describe("site favicon cache", () => {
  beforeEach(() => {
    clearSiteFaviconCache();
  });

  afterEach(() => {
    clearSiteFaviconCache();
    vi.restoreAllMocks();
  });

  it("evicts the oldest entries once the aggregate byte budget is exceeded", async () => {
    const megabyte = new Uint8Array(1024 * 1024);
    const request = vi.spyOn(outboundHttp, "request").mockResolvedValue({
      status: 200,
      headers: new Headers({ "content-type": "image/png" }),
      body: megabyte,
      url: "https://www.google.com/s2/favicons",
    } satisfies OutboundHttpResponse);

    // 17 x 1 MiB crosses the 16 MiB budget long before the 500-entry cap.
    for (let index = 0; index < 17; index += 1) {
      await resolveFavicon(`wave9-${index}.example`);
    }
    request.mockClear();

    await resolveFavicon("wave9-16.example");
    expect(request).not.toHaveBeenCalled();
    await resolveFavicon("wave9-0.example");
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("studio file surfaces", () => {
  let base: string;

  beforeEach(async () => {
    // Real paths: macOS tmpdir is itself a symlink (/var -> /private/var).
    base = await fs.realpath(await makeTempDir("qooqi-wave9-studio-"));
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it("drops listed outputs whose real path escapes the workspace", async () => {
    const workspaceRoot = path.join(base, "workspace");
    const outside = path.join(base, "outside");
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(workspaceRoot, "inside.md"), "inside");
    await fs.writeFile(path.join(outside, "secret.md"), "secret");
    await fs.symlink(path.join(outside, "secret.md"), path.join(workspaceRoot, "leak.md"));
    await fs.symlink(outside, path.join(workspaceRoot, "linked"));

    const result = await Effect.runPromise(
      listStudioThreadOutputs({
        workspaceRoot,
        checkpoints: [
          { files: [{ path: "inside.md" }, { path: "leak.md" }, { path: "linked/secret.md" }] },
        ],
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    expect(result.entries.map((entry) => entry.relativePath)).toEqual(["inside.md"]);
  });

  const linkedComponentCases: ReadonlyArray<readonly [label: string, linked: string[]]> = [
    ["Outbox", ["Outbox"]],
    ["Outbox/Images", ["Outbox", "Images"]],
  ];

  it.each(linkedComponentCases)(
    "refuses to copy a generated image through a symlinked %s",
    async (_case, linked) => {
      const workspaceRoot = path.join(base, "workspace");
      const outside = path.join(base, "outside");
      const trustedRoot = path.join(base, "codex-images");
      await fs.mkdir(workspaceRoot, { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await fs.mkdir(trustedRoot, { recursive: true });
      const sourcePath = path.join(trustedRoot, "image.png");
      await fs.writeFile(sourcePath, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
      const parent = path.join(workspaceRoot, ...linked.slice(0, -1));
      await fs.mkdir(parent, { recursive: true });
      await fs.symlink(outside, path.join(parent, linked.at(-1)!));

      const copied = await Effect.runPromise(
        copyGeneratedImageToStudioWorkspace({
          sourcePath,
          workspaceRoot,
          createdAt: "2026-12-15T00:00:00.000Z",
          trustedSourceRoots: [trustedRoot],
        }),
      );

      expect(copied).toBeNull();
      expect(await fs.readdir(outside)).toEqual([]);
    },
  );

  it("still copies a generated image into a real Outbox/Images directory", async () => {
    const workspaceRoot = path.join(base, "workspace");
    const trustedRoot = path.join(base, "codex-images");
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.mkdir(trustedRoot, { recursive: true });
    const sourcePath = path.join(trustedRoot, "image.png");
    await fs.writeFile(sourcePath, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    const copied = await Effect.runPromise(
      copyGeneratedImageToStudioWorkspace({
        sourcePath,
        workspaceRoot,
        createdAt: "2026-12-15T00:00:00.000Z",
        trustedSourceRoots: [trustedRoot],
      }),
    );

    expect(copied?.relativePath).toBe("Outbox/Images/2026-12-15_generated-image.png");
  });
});

describe("agent gateway stdio proxy body release", () => {
  let stateDir: string;
  let server: Server | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;

  beforeEach(async () => {
    stateDir = await makeTempDir("qooqi-wave9-stdio-");
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
      child.kill("SIGTERM");
      await exited;
    }
    child = undefined;
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    server = undefined;
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  async function startGateway(
    handler: (url: string, response: ServerResponse) => void,
  ): Promise<string> {
    server = createServer((request, response) => {
      request.resume();
      request.once("end", () => handler(request.url ?? "", response));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing gateway address");
    return `http://127.0.0.1:${address.port}/mcp`;
  }

  async function spawnProxy(env: Record<string, string>) {
    const scriptPath = await Effect.runPromise(
      ensureAgentGatewayStdioProxyScript(stateDir).pipe(Effect.provide(NodeServices.layer)),
    );
    child = spawn(process.execPath, [scriptPath], {
      env: { PATH: process.env.PATH ?? "", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  it("cancels a refused bootstrap body instead of pinning the socket", async () => {
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const url = await startGateway((requestUrl, response) => {
      if (requestUrl === "/mcp/bootstrap") holdOpen(response, 503, resolveClosed);
      else response.writeHead(404).end();
    });

    await spawnProxy({
      QOOQI_AGENT_GATEWAY_URL: url,
      QOOQI_AGENT_GATEWAY_BOOTSTRAP_TOKEN: "wave9-bootstrap",
    });

    await withTimeout(closed);
    expect(child?.exitCode).toBeNull();
  });

  it("cancels an accepted notification body instead of pinning the socket", async () => {
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const url = await startGateway((_requestUrl, response) => {
      holdOpen(response, 202, resolveClosed);
    });

    await spawnProxy({
      QOOQI_AGENT_GATEWAY_URL: url,
      QOOQI_AGENT_GATEWAY_TOKEN: "wave9-bearer",
    });
    child!.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );

    await withTimeout(closed);
    expect(child?.exitCode).toBeNull();
  });
});
