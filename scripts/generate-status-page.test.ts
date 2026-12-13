import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  DEFAULT_STATUS_ENDPOINTS,
  escapeHtml,
  generateStatusReport,
  loadPreviousHistory,
  probeEndpoint,
  renderStatusPageHtml,
  validateProbeUrl,
  writeStatusPageArtifacts,
  type ProbeFetcher,
  type StatusEndpoint,
  type StatusReport,
} from "./generate-status-page.ts";

const scriptDir = resolve(fileURLToPath(import.meta.url), "..");
const repoRoot = resolve(scriptDir, "..");

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const FIXED_ISO = () => "2026-12-13T22:00:00.000Z";
const ALL_UP_FETCHER: ProbeFetcher = async () => ({ status: 200, ok: true });
const CLOUDFLARE_OUTAGE_FETCHER: ProbeFetcher = async (url) => {
  if (url.includes("api.github.com")) {
    return { status: 200, ok: true };
  }
  return { status: 522, ok: false };
};
const ALL_DOWN_FETCHER: ProbeFetcher = async () => {
  throw new Error("DNS resolution failed");
};
const HANGING_FETCHER: ProbeFetcher = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      reject(init.signal.reason ?? new Error("Aborted"));
    });
  });

describe("generate-status-page", () => {
  it("probes configurable endpoints deterministically and classifies operational, degraded, and outage states", async () => {
    let clock = 1000;
    const nowPerfMs = () => {
      clock += 45;
      return clock;
    };

    const operational = await generateStatusReport(DEFAULT_STATUS_ENDPOINTS, {
      fetchImpl: ALL_UP_FETCHER,
      nowPerfMs,
      nowIso: FIXED_ISO,
    });
    expect(operational.overallStatus).toBe("operational");
    expect(operational.summary).toEqual({ total: 3, up: 3, degraded: 0, down: 0 });
    expect(operational.history).toHaveLength(1);

    // Simulates a Cloudflare outage where qooqi.si fails while GitHub Releases stays operational.
    const partial = await generateStatusReport(DEFAULT_STATUS_ENDPOINTS, {
      fetchImpl: CLOUDFLARE_OUTAGE_FETCHER,
      nowPerfMs,
      nowIso: FIXED_ISO,
    });
    expect(partial.overallStatus).toBe("degraded");
    expect(partial.summary).toEqual({ total: 3, up: 1, degraded: 0, down: 2 });
    expect(partial.endpoints.find((e) => e.id === "github-releases")?.status).toBe("up");
    expect(partial.endpoints.find((e) => e.id === "website")?.error).toBe("Unexpected HTTP 522");

    const outage = await generateStatusReport(DEFAULT_STATUS_ENDPOINTS, {
      fetchImpl: ALL_DOWN_FETCHER,
      nowPerfMs,
      nowIso: FIXED_ISO,
    });
    expect(outage.overallStatus).toBe("major_outage");
    expect(outage.summary).toEqual({ total: 3, up: 0, degraded: 0, down: 3 });
  });

  it("enforces strict per-endpoint timeouts without hanging", async () => {
    const endpoint: StatusEndpoint = {
      id: "slow-endpoint",
      name: "Slow Service",
      url: "https://example.com/health",
    };
    const result = await probeEndpoint(endpoint, {
      fetchImpl: HANGING_FETCHER,
      timeoutMs: 25,
      nowIso: FIXED_ISO,
    });
    expect(result.status).toBe("down");
    expect(result.httpStatus).toBeNull();
    expect(result.error).toBe("Timeout after 25ms");
  });

  it("rejects non-HTTPS URLs, embedded credentials, and secret-like query params", () => {
    expect(() => validateProbeUrl("http://qooqi.si/")).toThrow(/only HTTPS endpoints/);
    expect(() => validateProbeUrl("javascript:alert(1)")).toThrow(/only HTTPS endpoints/);
    expect(() => validateProbeUrl("https://user:pass@qooqi.si/")).toThrow(
      /must not embed credentials/,
    );
    expect(() => validateProbeUrl("https://qooqi.si/health?api_key=supersecret")).toThrow(
      /secret-like query parameter/,
    );
    expect(validateProbeUrl("https://qooqi.si/api/v1/instance")).toBe(
      "https://qooqi.si/api/v1/instance",
    );
  });

  it("escapes all dynamic strings safely against XSS in generated HTML and sets strict CSP", () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;",
    );

    const maliciousReport: StatusReport = {
      schemaVersion: 1,
      title: `Qooqi <script>alert("title")</script>`,
      generatedAt: `2026-12-13T22:00:00Z"><img src=x onerror=alert(1)>`,
      overallStatus: "degraded",
      summary: { total: 2, up: 1, degraded: 0, down: 1 },
      endpoints: [
        {
          id: "xss-test",
          name: `<b>Evil</b> <svg onload=alert(1)>`,
          group: `Group" onmouseover="alert(1)`,
          url: "javascript:alert(1)",
          status: "down",
          httpStatus: null,
          latencyMs: 12,
          checkedAt: "2026-12-13T22:00:00Z",
          error: `Error: <script>fetch('https://evil.invalid')</script>`,
        },
        {
          id: "safe-ep",
          name: "Safe Endpoint",
          group: "Web",
          url: "https://qooqi.si/",
          status: "up",
          httpStatus: 200,
          latencyMs: 42,
          checkedAt: "2026-12-13T22:00:00Z",
          error: null,
        },
      ],
      history: [
        {
          generatedAt: `2026-12-13T22:00:00Z"><script>x()</script>`,
          overallStatus: "degraded",
          upCount: 1,
          totalCount: 2,
        },
      ],
    };

    const html = renderStatusPageHtml(maliciousReport);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<svg onload");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;svg onload=alert(1)&gt;");
    expect(html).toContain('href="https://qooqi.si/"');
    expect(html).toContain(
      `content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'"`,
    );
  });

  it("writes status.json and index.html and retains rolling history across runs", async () => {
    const dir = createTempDir("qooqi-status-page-");

    const first = await generateStatusReport(DEFAULT_STATUS_ENDPOINTS, {
      fetchImpl: ALL_UP_FETCHER,
      nowIso: () => "2026-12-13T21:45:00.000Z",
    });
    const writtenFirst = writeStatusPageArtifacts(dir, first);
    const loadedHistory = loadPreviousHistory(writtenFirst.jsonPath);
    expect(loadedHistory).toHaveLength(1);

    const second = await generateStatusReport(DEFAULT_STATUS_ENDPOINTS, {
      fetchImpl: ALL_UP_FETCHER,
      nowIso: FIXED_ISO,
      previousHistory: loadedHistory,
    });
    const writtenSecond = writeStatusPageArtifacts(dir, second);
    const savedJson = JSON.parse(readFileSync(writtenSecond.jsonPath, "utf8")) as StatusReport;
    const savedHtml = readFileSync(writtenSecond.htmlPath, "utf8");

    expect(savedJson.history).toHaveLength(2);
    expect(savedHtml).toContain("All Systems Operational");
    expect(savedHtml).toContain("Recent checks (2)");
  });

  it("keeps .github/workflows/status-page.yml scheduled every 15 minutes with read-only permissions", () => {
    const workflow = parseYaml(
      readFileSync(resolve(repoRoot, ".github/workflows/status-page.yml"), "utf8"),
    ) as {
      on: { schedule?: Array<{ cron: string }>; workflow_dispatch?: unknown };
      permissions: Record<string, string>;
    };
    expect(workflow.on.schedule).toEqual([{ cron: "*/15 * * * *" }]);
    expect(workflow.on.workflow_dispatch).toBeDefined();
    expect(workflow.permissions).toEqual({ contents: "read" });
  });
});
