import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  McpConnector,
  McpConnectorAuthKind,
  McpConnectorCatalogDocument,
  McpConnectorCatalogEntry,
  McpConnectorConnectInput,
  McpConnectorConnectRequest,
  McpConnectorReconnectInput,
} from "./mcpConnectors";

describe("mcpConnectors contracts", () => {
  it("supports oauth, none, api-key-header, and api-key-env auth kinds", () => {
    for (const kind of ["oauth", "none", "api-key-header", "api-key-env"] as const) {
      expect(Schema.decodeUnknownSync(McpConnectorAuthKind)(kind)).toBe(kind);
    }
    expect(() => Schema.decodeUnknownSync(McpConnectorAuthKind)("basic")).toThrow();
  });

  it("remains backward compatible with legacy remote and stdio McpConnector records", () => {
    const legacyHttp = {
      connectorId: "conn-1",
      presetId: "supabase",
      name: "Supabase",
      serverName: "supabase_connector",
      authKind: "oauth",
      status: "connected",
      createdAt: "2026-10-14T10:00:00.000Z",
      updatedAt: "2026-10-14T10:00:00.000Z",
      url: "https://mcp.supabase.com/mcp",
    };
    expect(Schema.decodeUnknownSync(McpConnector)(legacyHttp)).toEqual(legacyHttp);

    const apiKeyHttp = {
      ...legacyHttp,
      connectorId: "conn-2",
      presetId: "github",
      name: "GitHub",
      serverName: "github_connector",
      authKind: "api-key-header",
      transport: "remote-http",
      secretMetadata: {
        configured: true,
        fingerprint: "sha256:0123456789ab",
        headerName: "Authorization",
        headerPrefix: "Bearer ",
      },
    };
    expect(Schema.decodeUnknownSync(McpConnector)(apiKeyHttp)).toEqual(apiKeyHttp);

    const apiKeyStdio = {
      connectorId: "conn-3",
      presetId: "brave_search",
      name: "Brave Search",
      serverName: "brave_search_connector",
      authKind: "api-key-env",
      status: "connected",
      createdAt: "2026-10-14T10:00:00.000Z",
      updatedAt: "2026-10-14T10:00:00.000Z",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-brave-search"],
      envKeys: ["BRAVE_API_KEY"],
      secretMetadata: {
        configured: true,
        fingerprint: "sha256:fedcba987654",
        envKeys: ["BRAVE_API_KEY"],
      },
    };
    expect(Schema.decodeUnknownSync(McpConnector)(apiKeyStdio)).toEqual(apiKeyStdio);
  });

  it("decodes api-key-header, api-key-env, and legacy connect and reconnect requests", () => {
    const presetHeader = {
      presetId: "exa",
      apiKey: "example-key-value",
      headerName: "X-API-Key",
      headerPrefix: "",
    };
    expect(Schema.decodeUnknownSync(McpConnectorConnectInput)(presetHeader)).toEqual(presetHeader);

    const presetEnv = {
      presetId: "brave_search",
      env: { BRAVE_API_KEY: "example-key-value" },
    };
    expect(Schema.decodeUnknownSync(McpConnectorConnectInput)(presetEnv)).toEqual(presetEnv);

    const customUrlApiKey = {
      url: "https://mcp.example.com/mcp",
      name: "Example",
      apiKey: "example-key-value",
      headerName: "Authorization",
      headerPrefix: "Bearer ",
    };
    expect(Schema.decodeUnknownSync(McpConnectorConnectInput)(customUrlApiKey)).toEqual(
      customUrlApiKey,
    );

    const customStdioApiKeyEnv = {
      name: "Custom Local",
      command: "npx",
      args: ["-y", "example-mcp"],
      env: { EXAMPLE_TOKEN: "example-key-value" },
      authKind: "api-key-env",
    };
    expect(Schema.decodeUnknownSync(McpConnectorConnectInput)(customStdioApiKeyEnv)).toEqual(
      customStdioApiKeyEnv,
    );

    const reconnectLegacy = { connectorId: "conn-1" };
    expect(Schema.decodeUnknownSync(McpConnectorReconnectInput)(reconnectLegacy)).toEqual(
      reconnectLegacy,
    );
    expect(Schema.decodeUnknownSync(McpConnectorConnectRequest)(reconnectLegacy)).toEqual(
      reconnectLegacy,
    );

    const reconnectRotateKey = {
      connectorId: "conn-2",
      apiKey: "rotated-example-key",
      headerName: "X-API-Key",
    };
    expect(Schema.decodeUnknownSync(McpConnectorConnectRequest)(reconnectRotateKey)).toEqual(
      reconnectRotateKey,
    );
  });

  it("rejects invalid header names and excess properties on connect inputs", () => {
    expect(() =>
      Schema.decodeUnknownSync(McpConnectorConnectInput)({
        url: "https://mcp.example.com/mcp",
        apiKey: "key",
        headerName: "Bad Header\r\nX-Injected: 1",
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(McpConnectorConnectInput)({
        presetId: "linear",
        url: "https://mcp.linear.app/mcp",
      }),
    ).toThrow();
  });

  it("validates McpConnectorCatalogDocument and rejects untrusted commands or excess keys", () => {
    const validDoc = {
      schemaVersion: 1,
      generatedAt: "2026-12-13T00:00:00.000Z",
      connectors: [
        {
          id: "supabase",
          name: "Supabase",
          category: "popular",
          description: "Query Postgres and manage Supabase projects.",
          docsUrl: "https://supabase.com/docs/guides/ai-tools/mcp",
          transport: { kind: "remote-http", url: "https://mcp.supabase.com/mcp" },
          auth: { kind: "oauth" },
          featured: true,
        },
        {
          id: "brave_search",
          name: "Brave Search",
          category: "search",
          description: "Run web and local search queries via Brave Search.",
          docsUrl: "https://github.com/modelcontextprotocol/servers",
          transport: {
            kind: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-brave-search"],
          },
          auth: {
            kind: "api-key-env",
            envVars: [
              {
                name: "BRAVE_API_KEY",
                label: "Brave API Key",
                required: true,
                secret: true,
              },
            ],
          },
        },
      ],
    };
    expect(Schema.decodeUnknownSync(McpConnectorCatalogDocument)(validDoc)).toEqual(validDoc);

    // Untrusted stdio command (only npx/uvx permitted in curated catalog)
    expect(() =>
      Schema.decodeUnknownSync(McpConnectorCatalogEntry)({
        ...validDoc.connectors[1],
        transport: { kind: "stdio", command: "bash", args: ["-c", "echo hi"] },
      }),
    ).toThrow();

    // Wrong schemaVersion
    expect(() =>
      Schema.decodeUnknownSync(McpConnectorCatalogDocument)({
        ...validDoc,
        schemaVersion: 2,
      }),
    ).toThrow();
  });
});
