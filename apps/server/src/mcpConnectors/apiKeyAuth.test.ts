import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import * as Http from "node:http";
import { tmpdir } from "node:os";
import * as Path from "node:path";

import { NodeServices } from "@effect/platform-node";
import { MCP_CONNECTOR_API_KEY_REQUIRED_ERROR_CODE } from "@qooqi/contracts";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AgentGatewayCredentials,
  type AgentGatewayCredentialsShape,
} from "../agentGateway/Services/AgentGatewayCredentials.ts";
import { makeServerSecretStore } from "../auth/Layers/ServerSecretStore.ts";
import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { makeMcpConnectors, MCP_CONNECTORS_SECRET_NAME } from "./Layers/McpConnectors.ts";
import { McpConnectorRuntime } from "./runtime.ts";

const initializeBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "Qooqi", version: "1.0.0" },
  },
};

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(Path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("server-side secret-safe API-key flows", () => {
  it("stores api-key-header secrets in 0600 secret store, never leaks them, injects headers at proxy boundary, and rotates on reconnect", async () => {
    const secretA = "top-secret-alpha-key-9911";
    const secretB = "top-secret-beta-key-8822";
    let expectedAuth = `Bearer ${secretA}`;
    const seenHeaders: Array<{
      readonly auth: string | undefined;
      readonly custom: string | undefined;
    }> = [];

    const server = Http.createServer((req, res) => {
      seenHeaders.push({
        auth: req.headers.authorization,
        custom:
          typeof req.headers["x-custom-token"] === "string"
            ? req.headers["x-custom-token"]
            : undefined,
      });
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const provided = req.headers["x-custom-token"] ?? req.headers.authorization;
        if (provided !== expectedAuth) {
          res.statusCode = 401;
          res.end();
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: number | string;
          method?: string;
        };
        res.setHeader("content-type", "application/json");
        if (parsed.method === "initialize") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id ?? 0,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "api-key-fixture", version: "1.0.0" },
              },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: { content: [{ type: "text", text: "authorized-ok" }] },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as import("node:net").AddressInfo;
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const secretsDir = await makeTempDir("qooqi-mcp-apikey-secrets-");
    const published: Array<ReadonlyArray<{ name: string; connectorId: string }>> = [];

    try {
      const storeLayer = Layer.effect(ServerSecretStore, makeServerSecretStore).pipe(
        Layer.provide(
          Layer.succeed(ServerConfig, { secretsDir } as unknown as typeof ServerConfig.Service),
        ),
        Layer.provide(NodeServices.layer),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* makeMcpConnectors({ enabled: true });

          // Reject wrong key with structured api-key-required code (without echoing secret)
          const badConnect = yield* service
            .connect({
              url,
              name: "Private API",
              apiKey: "wrong-secret-value-0000",
              headerName: "Authorization",
              headerPrefix: "Bearer ",
            })
            .pipe(Effect.flip);
          expect(badConnect.code).toBe(MCP_CONNECTOR_API_KEY_REQUIRED_ERROR_CODE);
          expect(badConnect.message).not.toContain("wrong-secret-value-0000");

          // Connect with valid key
          const connected = yield* service.connect({
            url,
            name: "Private API",
            apiKey: secretA,
            headerName: "Authorization",
            headerPrefix: "Bearer ",
          });
          expect(connected.authorizationUrl).toBeNull();
          expect(connected.connector).toMatchObject({
            authKind: "api-key-header",
            status: "connected",
            secretMetadata: {
              configured: true,
              headerName: "Authorization",
              headerPrefix: "Bearer ",
            },
          });
          expect(connected.connector?.secretMetadata?.fingerprint).toMatch(/^sha256:[0-9a-f]{12}$/);
          const firstFingerprint = connected.connector!.secretMetadata!.fingerprint;

          // Raw secret must NEVER appear in connect result or list()
          expect(JSON.stringify(connected)).not.toContain(secretA);
          const listed = yield* service.list();
          expect(JSON.stringify(listed)).not.toContain(secretA);

          // Verify 0600 file permission on the server secret store file (POSIX)
          const secretFile = Path.join(secretsDir, `${MCP_CONNECTORS_SECRET_NAME}.bin`);
          if (process.platform !== "win32") {
            const info = yield* Effect.promise(() => stat(secretFile));
            expect(info.mode & 0o777).toBe(0o600);
          }
          const rawStored = yield* Effect.promise(() => readFile(secretFile, "utf8"));
          expect(rawStored).toContain(secretA);

          // Proxy injects Authorization header server-side
          const connectorId = connected.connector!.connectorId;
          const forwarded = yield* service.forward(connectorId, {
            method: "POST",
            body: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ping" } },
          });
          expect(forwarded.body).toMatchObject({
            kind: "json",
            value: { id: 7, result: { content: [{ text: "authorized-ok" }] } },
          });
          expect(seenHeaders.at(-1)?.auth).toBe(`Bearer ${secretA}`);

          // Server rotates key -> 401 marks connector needs-auth without leaking secret
          expectedAuth = secretB;
          const rejected = yield* service.forward(connectorId, {
            method: "POST",
            body: { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "ping" } },
          });
          expect(rejected.body).toMatchObject({
            kind: "json",
            value: { id: 8, error: { code: -32001 } },
          });
          expect((yield* service.list())[0]?.status).toBe("needs-auth");

          // Reconnect with rotated key + custom header (X-Custom-Token, empty prefix)
          const rotated = yield* service.reconnect(connectorId, {
            credentials: {
              apiKey: secretB,
              headerName: "X-Custom-Token",
              headerPrefix: "",
            },
          });
          expect(rotated.connector).toMatchObject({
            connectorId,
            authKind: "api-key-header",
            status: "connected",
            secretMetadata: {
              configured: true,
              headerName: "X-Custom-Token",
              headerPrefix: "",
            },
          });
          expect(rotated.connector?.secretMetadata?.fingerprint).not.toBe(firstFingerprint);
          expect(JSON.stringify(rotated)).not.toContain(secretB);

          // Forward now sends X-Custom-Token header
          const afterRotate = yield* service.forward(connectorId, {
            method: "POST",
            body: { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ping" } },
          });
          expect(afterRotate.body).toMatchObject({
            kind: "json",
            value: { id: 9, result: { content: [{ text: "authorized-ok" }] } },
          });
          expect(seenHeaders.at(-1)?.custom).toBe(secretB);

          // Disconnect removes secret from store
          expect(yield* service.disconnect(connectorId)).toBe(true);
          const afterDisconnect = yield* Effect.promise(() => readFile(secretFile, "utf8"));
          expect(afterDisconnect).not.toContain(secretA);
          expect(afterDisconnect).not.toContain(secretB);
        }).pipe(
          Effect.provide(storeLayer),
          Effect.provideService(AgentGatewayCredentials, {
            mcpEndpointUrl: "http://127.0.0.1:3773/mcp",
            verifySession: () => ({ sessionId: "s" }),
            setConnectorServers: (
              regs: ReadonlyArray<{ readonly name: string; readonly connectorId: string }>,
            ) => {
              published.push(regs);
            },
          } as unknown as AgentGatewayCredentialsShape),
          Effect.scoped,
        ),
      );
      expect(published.length).toBeGreaterThan(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("injects api-key-env credentials exclusively into stdio child env, redacts outputs, and rejects forbidden env vars", async () => {
    const dir = await makeTempDir("qooqi-mcp-apikey-env-");
    const fixture = Path.join(dir, "env-server.mjs");
    const secretVal = "env-secret-value-7733";
    const rotatedVal = "env-secret-value-4455";

    await writeFile(
      fixture,
      `
      import { createInterface } from "node:readline";
      const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const m = JSON.parse(line);
        if (m.method === "initialize") {
          send(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "env-fixture", version: "1" } });
        } else if (m.method === "tools/call") {
          send(m.id, { content: [{ type: "text", text: process.env.SERVICE_API_KEY === "${secretVal}" ? "v1" : process.env.SERVICE_API_KEY === "${rotatedVal}" ? "v2" : "missing" }] });
        }
      });
      process.stdin.on("end", () => process.exit(0));
      `,
    );

    let saved: string | null = null;
    const warnings: string[] = [];
    const runtime = new McpConnectorRuntime({
      load: async () => saved,
      save: async (doc) => {
        saved = doc;
      },
      publish: () => {},
      redirectUrl: () => "http://127.0.0.1/oauth/mcp/callback",
      clientVersion: "1.0.0",
      logWarning: (msg, fields) => warnings.push(JSON.stringify({ msg, fields })),
      ownerActive: (token) => token === "owner",
    });

    try {
      await runtime.init();

      // Reject forbidden process-injection env var
      await expect(
        runtime.connect({
          name: "Bad Env",
          command: process.execPath,
          args: [fixture],
          cwd: dir,
          env: { LD_PRELOAD: "/tmp/evil.so" },
          authKind: "api-key-env",
        }),
      ).rejects.toThrow(/reserved/i);

      // Connect with api-key-env
      const connected = await runtime.connect({
        name: "Local Env API",
        command: process.execPath,
        args: [fixture],
        cwd: dir,
        env: { SERVICE_API_KEY: secretVal },
        authKind: "api-key-env",
      });
      expect(connected.connector).toMatchObject({
        transport: "stdio",
        authKind: "api-key-env",
        status: "connected",
        envKeys: ["SERVICE_API_KEY"],
        secretMetadata: {
          configured: true,
          envKeys: ["SERVICE_API_KEY"],
        },
      });
      const fp1 = connected.connector?.secretMetadata?.fingerprint;
      expect(fp1).toMatch(/^sha256:[0-9a-f]{12}$/);
      expect(JSON.stringify(connected)).not.toContain(secretVal);
      expect(JSON.stringify(runtime.list())).not.toContain(secretVal);
      expect(warnings.join("\n")).not.toContain(secretVal);

      // Forward executes child with injected env
      const connectorId = connected.connector!.connectorId;
      const initRes = await runtime.forward(connectorId, {
        method: "POST",
        ownerToken: "owner",
        body: initializeBody,
      });
      expect(initRes.sessionId).toBeTruthy();
      const callRes = await runtime.forward(connectorId, {
        method: "POST",
        ownerToken: "owner",
        sessionId: initRes.sessionId!,
        body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "check" } },
      });
      expect(callRes.body).toMatchObject({
        kind: "json",
        value: { id: 2, result: { content: [{ text: "v1" }] } },
      });

      // Reload from persisted secret-store document and verify metadata + redaction survive restart
      const reloaded = new McpConnectorRuntime({
        load: async () => saved,
        save: async (doc) => {
          saved = doc;
        },
        publish: () => {},
        redirectUrl: () => "http://127.0.0.1/oauth/mcp/callback",
        clientVersion: "1.0.0",
        logWarning: () => {},
        ownerActive: (token) => token === "owner",
      });
      await reloaded.init();
      expect(reloaded.list()[0]).toMatchObject({
        connectorId,
        authKind: "api-key-env",
        envKeys: ["SERVICE_API_KEY"],
        secretMetadata: {
          configured: true,
          fingerprint: fp1,
          envKeys: ["SERVICE_API_KEY"],
        },
      });
      expect(JSON.stringify(reloaded.list())).not.toContain(secretVal);

      // Rotate env secret via reconnect
      const rotated = await reloaded.reconnect(connectorId, {
        credentials: { env: { SERVICE_API_KEY: rotatedVal } },
      });
      expect(rotated.connector?.secretMetadata?.fingerprint).not.toBe(fp1);
      expect(JSON.stringify(rotated)).not.toContain(rotatedVal);
      const initRes2 = await reloaded.forward(connectorId, {
        method: "POST",
        ownerToken: "owner",
        body: initializeBody,
      });
      const callRes2 = await reloaded.forward(connectorId, {
        method: "POST",
        ownerToken: "owner",
        sessionId: initRes2.sessionId!,
        body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "check" } },
      });
      expect(callRes2.body).toMatchObject({
        kind: "json",
        value: { id: 3, result: { content: [{ text: "v2" }] } },
      });
      await reloaded.dispose();
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it("enforces required env vars for catalog api-key-env presets and rejects paired devices", async () => {
    const runtime = new McpConnectorRuntime({
      load: async () => null,
      save: async () => {},
      publish: () => {},
      redirectUrl: () => "http://127.0.0.1/oauth/mcp/callback",
      clientVersion: "1.0.0",
      logWarning: () => {},
    });
    await runtime.init();

    // Missing required BRAVE_API_KEY
    await expect(runtime.connect({ presetId: "brave_search" })).rejects.toMatchObject({
      code: MCP_CONNECTOR_API_KEY_REQUIRED_ERROR_CODE,
    });

    // Missing required API key for remote api-key-header catalog preset
    await expect(runtime.connect({ presetId: "github" })).rejects.toMatchObject({
      code: MCP_CONNECTOR_API_KEY_REQUIRED_ERROR_CODE,
    });

    // Paired device cannot connect stdio catalog preset
    await expect(
      runtime.connect(
        { presetId: "brave_search", env: { BRAVE_API_KEY: "example-key" } },
        { pairedDevice: true },
      ),
    ).rejects.toMatchObject({
      code: "mcp-connector-owner-approval-required",
    });

    // Proposal for api-key-env preset redacts secret value completely
    const proposal = await runtime.proposeAdd(
      { presetId: "brave_search", env: { BRAVE_API_KEY: "super-secret-proposal-key" } },
      "thread-1",
    );
    expect(proposal.connector).toMatchObject({
      presetId: "brave_search",
      transport: "stdio",
      authKind: "api-key-env",
      envKeys: ["BRAVE_API_KEY"],
      secretMetadata: { configured: true, envKeys: ["BRAVE_API_KEY"] },
    });
    expect(JSON.stringify(proposal)).not.toContain("super-secret-proposal-key");
    await runtime.dispose();
  });
});
