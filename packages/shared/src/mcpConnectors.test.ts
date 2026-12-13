import { describe, expect, it } from "vitest";

import {
  defaultMcpConnectorName,
  detectPotentialMcpCatalogSecret,
  findMcpConnectorCatalogEntry,
  isMcpConnectorMentionPath,
  MCP_CONNECTOR_CATALOG,
  mcpConnectorMentionPath,
  providerSupportsMcpConnectors,
  serverNameFromMcpConnectorMentionPath,
  MCP_CONNECTOR_PRESETS,
  mcpConnectorServerName,
  mcpConnectorSlug,
  normalizeMcpConnectorUrl,
  validateMcpConnectorCatalogDocument,
  validateMcpConnectorEnvVarName,
  validateMcpConnectorHeaderName,
  validateMcpConnectorHeaderValue,
} from "./mcpConnectors";

describe("MCP_CONNECTOR_PRESETS", () => {
  it("has unique ids and endpoints on public HTTPS URLs", () => {
    const ids = MCP_CONNECTOR_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    const urls = MCP_CONNECTOR_PRESETS.map((preset) => preset.url);
    expect(new Set(urls).size).toBe(urls.length);
    for (const preset of MCP_CONNECTOR_PRESETS) {
      expect(normalizeMcpConnectorUrl(preset.url)).toEqual({ ok: true, url: preset.url });
      expect(preset.docsUrl.startsWith("https://")).toBe(true);
      // The id doubles as the server-name slug, so it must already be one.
      expect(mcpConnectorSlug(preset.id)).toBe(preset.id);
    }
  });
});

describe("normalizeMcpConnectorUrl", () => {
  it("accepts HTTPS and drops the fragment", () => {
    expect(normalizeMcpConnectorUrl("  https://mcp.example.com/mcp#x ")).toEqual({
      ok: true,
      url: "https://mcp.example.com/mcp",
    });
  });

  it.each([
    ["", "Enter the server URL.", "required"],
    ["https://mcp.example.com/" + "x".repeat(2048), "The URL is too long.", "too-long"],
    ["mcp.example.com", "Enter a full URL, like https://mcp.example.com/mcp.", "invalid"],
    [
      "http://mcp.example.com/mcp",
      "Use https:// for public servers. HTTP is allowed only for loopback hosts (localhost, 127.0.0.0/8, or ::1).",
      "https-required",
    ],
    [
      "https://user:pass@mcp.example.com/mcp",
      "Remove the user name or password from the URL.",
      "credentials",
    ],
    ["https://localhost/mcp", "Use the server's public address.", "public-host"],
  ])("rejects %j", (raw, reason, reasonCode) => {
    expect(normalizeMcpConnectorUrl(raw)).toEqual({ ok: false, reason, reasonCode });
  });

  it.each([
    "http://localhost:29979/mcp",
    "http://127.0.0.1:29979/mcp",
    "http://127.42.0.7/mcp",
    "http://[::1]:29979/mcp",
  ])("accepts loopback HTTP %s", (url) => {
    expect(normalizeMcpConnectorUrl(url)).toEqual({ ok: true, url });
  });
  it.each([
    "http://localhost.example.com/mcp",
    "http://192.168.1.1/mcp",
    "http://[::ffff:127.0.0.1]/mcp",
    "file:///mcp",
  ])("rejects non-loopback HTTP or non-HTTP transport %s", (url) => {
    expect(normalizeMcpConnectorUrl(url).ok).toBe(false);
  });
});

describe("connector names", () => {
  it("derives a readable default name from the host", () => {
    expect(defaultMcpConnectorName("https://mcp.acme.dev/mcp")).toBe("acme.dev");
    expect(defaultMcpConnectorName("https://www.acme.dev/mcp")).toBe("acme.dev");
    expect(defaultMcpConnectorName("https://api.acme.dev/v1/mcp/key")).toBe("acme.dev");
  });

  it("slugs names into provider-safe server names", () => {
    expect(mcpConnectorSlug("Acme Docs!")).toBe("acme_docs");
    expect(mcpConnectorSlug("42 tools")).toBe("mcp_42_tools");
    expect(mcpConnectorSlug("")).toBe("mcp");
    expect(mcpConnectorServerName("acme_docs")).toBe("acme_docs_connector");
  });

  it("never yields a name that passes for Qooqi's own server", () => {
    expect(mcpConnectorSlug("Qooqi")).toBe("custom_qooqi");
    expect(mcpConnectorSlug("qooqi tools").startsWith("qooqi")).toBe(false);
  });
});

describe("connector mentions", () => {
  it("round-trips the server name through the mention path", () => {
    const path = mcpConnectorMentionPath("supabase_connector");
    expect(path).toBe("connector://supabase_connector");
    expect(isMcpConnectorMentionPath(path)).toBe(true);
    expect(serverNameFromMcpConnectorMentionPath(path)).toBe("supabase_connector");
  });

  it("rejects paths that are not a valid server name", () => {
    expect(serverNameFromMcpConnectorMentionPath("plugin://linear@x")).toBeNull();
    expect(serverNameFromMcpConnectorMentionPath('connector://x" injected')).toBeNull();
    expect(serverNameFromMcpConnectorMentionPath("connector://")).toBeNull();
  });

  it("offers connectors only to providers whose sessions receive them", () => {
    expect(providerSupportsMcpConnectors("claudeAgent")).toBe(true);
    expect(providerSupportsMcpConnectors("codex")).toBe(true);
    expect(providerSupportsMcpConnectors("antigravity")).toBe(true);
    for (const provider of ["pi", "devin"]) {
      expect(providerSupportsMcpConnectors(provider)).toBe(false);
    }
  });
});

describe("MCP_CONNECTOR_CATALOG and auth validation helpers", () => {
  it("bundles a valid catalog covering all legacy presets plus api-key connectors", () => {
    expect(MCP_CONNECTOR_CATALOG.schemaVersion).toBe(1);
    expect(MCP_CONNECTOR_CATALOG.connectors.length).toBeGreaterThanOrEqual(45);
    expect(
      validateMcpConnectorCatalogDocument(MCP_CONNECTOR_CATALOG, {
        minCount: 45,
        requireLegacyPresets: true,
      }),
    ).toEqual([]);
    expect(findMcpConnectorCatalogEntry("github")?.auth.kind).toBe("api-key-header");
    expect(findMcpConnectorCatalogEntry("brave_search")?.auth.kind).toBe("api-key-env");
    expect(findMcpConnectorCatalogEntry("supabase")?.auth.kind).toBe("oauth");
  });

  it("validates API-key header names and values safely", () => {
    expect(validateMcpConnectorHeaderName("Authorization")).toEqual({
      ok: true,
      value: "Authorization",
    });
    expect(validateMcpConnectorHeaderName("X-API-Key")).toEqual({
      ok: true,
      value: "X-API-Key",
    });
    expect(validateMcpConnectorHeaderName("Host").ok).toBe(false);
    expect(validateMcpConnectorHeaderName("Cookie").ok).toBe(false);
    expect(validateMcpConnectorHeaderName("X-Forwarded-For").ok).toBe(false);
    expect(validateMcpConnectorHeaderName("Mcp-Session-Id").ok).toBe(false);
    expect(validateMcpConnectorHeaderName("Bad\r\nHeader").ok).toBe(false);

    expect(validateMcpConnectorHeaderValue("Bearer ", "tok-123")).toEqual({
      ok: true,
      value: "Bearer tok-123",
    });
    expect(validateMcpConnectorHeaderValue("", "   ").ok).toBe(false);
    expect(validateMcpConnectorHeaderValue("Bearer\r\n", "tok").ok).toBe(false);
    expect(validateMcpConnectorHeaderValue("Bearer ", "tok\ninjected").ok).toBe(false);
  });

  it("validates env var names and rejects process-injection variables", () => {
    expect(validateMcpConnectorEnvVarName("BRAVE_API_KEY")).toEqual({
      ok: true,
      value: "BRAVE_API_KEY",
    });
    expect(validateMcpConnectorEnvVarName("LD_PRELOAD").ok).toBe(false);
    expect(validateMcpConnectorEnvVarName("NODE_OPTIONS").ok).toBe(false);
    expect(validateMcpConnectorEnvVarName("dyld_insert_libraries").ok).toBe(false);
    expect(validateMcpConnectorEnvVarName("PATH").ok).toBe(false);
    expect(validateMcpConnectorEnvVarName("1INVALID").ok).toBe(false);
  });

  it("detects high-confidence secret token patterns", () => {
    expect(detectPotentialMcpCatalogSecret("Paste your API key")).toBeNull();
    expect(detectPotentialMcpCatalogSecret(`ghp_${"0123456789abcdef0123456789abcdef0123"}`)).toBe(
      "github-token",
    );
    expect(detectPotentialMcpCatalogSecret("-----BEGIN RSA PRIVATE KEY-----")).toBe(
      "private-key-pem",
    );
  });
});
