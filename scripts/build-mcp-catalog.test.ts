import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpConnectorCatalogDocument } from "@qooqi/contracts";
import { MCP_CONNECTOR_PRESETS } from "@qooqi/shared/mcpConnectors";
import { Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildMcpCatalogFiles,
  CATALOG_GENERATED_PATH,
  CATALOG_SOURCE_PATH,
  compileMcpCatalog,
  SHARED_BUNDLED_CATALOG_PATH,
} from "./build-mcp-catalog.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "qooqi-mcp-catalog-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const makeCatalogDocument = (connectors: ReadonlyArray<unknown>) => ({
  schemaVersion: 1,
  generatedAt: "2026-12-13T00:00:00.000Z",
  connectors,
});

describe("build-mcp-catalog", () => {
  it("verifies the checked-in catalog and generated artifacts with zero drift", () => {
    const result = buildMcpCatalogFiles({ check: true });
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error(result.errors.join("\n"));
    expect(result.count).toBeGreaterThanOrEqual(45);
    expect(result.count).toBeLessThanOrEqual(55);

    const generated = readFileSync(CATALOG_GENERATED_PATH, "utf8");
    const bundled = readFileSync(SHARED_BUNDLED_CATALOG_PATH, "utf8");
    expect(generated).toBe(bundled);

    // Cross-verify against the authoritative @qooqi/contracts Effect Schema.
    const decoded = Schema.decodeUnknownSync(McpConnectorCatalogDocument)(JSON.parse(generated));
    expect(decoded.schemaVersion).toBe(1);
    expect(decoded.connectors).toHaveLength(result.count);

    // Every legacy preset must be preserved in the curated catalog.
    const ids = new Set(decoded.connectors.map((entry) => entry.id));
    for (const preset of MCP_CONNECTOR_PRESETS) {
      expect(ids.has(preset.id)).toBe(true);
    }
  });

  it("writes deterministic output and detects drift in --check mode", () => {
    const dir = makeTempDir();
    const outA = join(dir, "catalog.generated.json");
    const outB = join(dir, "mcpConnectors.catalog.json");

    const built = buildMcpCatalogFiles({
      sourcePath: CATALOG_SOURCE_PATH,
      outputPaths: [outA, outB],
    });
    expect(built.ok).toBe(true);
    expect(readFileSync(outA, "utf8")).toBe(readFileSync(outB, "utf8"));

    const checked = buildMcpCatalogFiles({
      check: true,
      sourcePath: CATALOG_SOURCE_PATH,
      outputPaths: [outA, outB],
    });
    expect(checked.ok).toBe(true);

    writeFileSync(outB, '{"drifted":true}\n', "utf8");
    const drifted = buildMcpCatalogFiles({
      check: true,
      sourcePath: CATALOG_SOURCE_PATH,
      outputPaths: [outA, outB],
    });
    expect(drifted.ok).toBe(false);
    if (!drifted.ok) {
      expect(drifted.errors.some((message) => message.includes("out of date"))).toBe(true);
    }
  });

  const baseEntry = {
    id: "example_api",
    name: "Example API",
    category: "developer",
    description: "Connect to Example API tools.",
    docsUrl: "https://example.com/docs/mcp",
    transport: { kind: "remote-http", url: "https://mcp.example.com/mcp" },
    auth: {
      kind: "api-key-header",
      headerName: "Authorization",
      headerPrefix: "Bearer ",
    },
  } as const;

  it("rejects duplicate ids and unsorted ids", () => {
    const dup = compileMcpCatalog(makeCatalogDocument([baseEntry, baseEntry]), {
      minCount: 1,
      requireLegacyPresets: false,
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errors.join("\n")).toContain("Duplicate connector id");

    const unsorted = compileMcpCatalog(
      makeCatalogDocument([
        {
          ...baseEntry,
          id: "zeta_api",
          transport: { kind: "remote-http", url: "https://zeta.example.com/mcp" },
        },
        {
          ...baseEntry,
          id: "alpha_api",
          transport: { kind: "remote-http", url: "https://alpha.example.com/mcp" },
        },
      ]),
      { minCount: 1, requireLegacyPresets: false },
    );
    expect(unsorted.ok).toBe(false);
    if (!unsorted.ok) expect(unsorted.errors.join("\n")).toContain("sorted");
  });

  it("rejects non-HTTPS URLs, forbidden headers, forbidden env vars, and secret leaks", () => {
    const insecureHttp = compileMcpCatalog(
      makeCatalogDocument([
        {
          ...baseEntry,
          transport: { kind: "remote-http", url: "http://127.0.0.1:8080/mcp" },
        },
      ]),
      { minCount: 1, requireLegacyPresets: false },
    );
    expect(insecureHttp.ok).toBe(false);

    const forbiddenHeader = compileMcpCatalog(
      makeCatalogDocument([
        {
          ...baseEntry,
          auth: { kind: "api-key-header", headerName: "Host", headerPrefix: "" },
        },
      ]),
      { minCount: 1, requireLegacyPresets: false },
    );
    expect(forbiddenHeader.ok).toBe(false);
    if (!forbiddenHeader.ok) expect(forbiddenHeader.errors.join("\n")).toContain("reserved");

    const forbiddenEnv = compileMcpCatalog(
      makeCatalogDocument([
        {
          ...baseEntry,
          id: "local_bad",
          transport: { kind: "stdio", command: "npx", args: ["-y", "example-mcp"] },
          auth: {
            kind: "api-key-env",
            envVars: [
              {
                name: "LD_PRELOAD",
                label: "Injected Library",
                required: true,
                secret: true,
              },
            ],
          },
        },
      ]),
      { minCount: 1, requireLegacyPresets: false },
    );
    expect(forbiddenEnv.ok).toBe(false);
    if (!forbiddenEnv.ok) expect(forbiddenEnv.errors.join("\n")).toContain("reserved");

    const leakedSecret = compileMcpCatalog(
      makeCatalogDocument([
        {
          ...baseEntry,
          description: `Example token ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4"}`,
        },
      ]),
      { minCount: 1, requireLegacyPresets: false },
    );
    expect(leakedSecret.ok).toBe(false);
    if (!leakedSecret.ok) expect(leakedSecret.errors.join("\n")).toContain("secret");
  });

  it("rejects mismatched auth and transport combinations", () => {
    const mismatch = compileMcpCatalog(
      makeCatalogDocument([
        {
          ...baseEntry,
          transport: { kind: "stdio", command: "npx", args: ["-y", "example-mcp"] },
          auth: { kind: "api-key-header", headerName: "X-API-Key" },
        },
      ]),
      { minCount: 1, requireLegacyPresets: false },
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.errors.join("\n")).toContain("stdio connector cannot use");
  });
});
