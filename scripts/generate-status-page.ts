// FILE: generate-status-page.ts
// Purpose: Zero-dependency public endpoint prober and static HTML + status.json
//          generator designed to run on GitHub Actions ($0) and remain readable
//          during Cloudflare outages.
// Layer: Release & reliability operations CLI + library (zero runtime dependencies).
// Usage: node scripts/generate-status-page.ts --out-dir <dir> [--config <endpoints.json>] [--previous <status.json>] [--timeout-ms <ms>]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const SECRET_QUERY_KEY_PATTERN =
  /(?:^|[_-])(token|key|secret|password|passwd|auth|signature|sig|credential|jwt|apikey)(?:$|[_-])/i;
const MAX_ERROR_LENGTH = 200;
const MAX_HISTORY_ENTRIES = 96;

export type EndpointStatus = "up" | "degraded" | "down";
export type OverallStatus = "operational" | "degraded" | "major_outage";

export interface StatusEndpoint {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly group?: string;
  readonly method?: "GET" | "HEAD";
  readonly expectedStatus?: readonly number[];
  readonly degradedLatencyMs?: number;
}

export interface EndpointProbeResult {
  readonly id: string;
  readonly name: string;
  readonly group: string;
  readonly url: string;
  readonly status: EndpointStatus;
  readonly httpStatus: number | null;
  readonly latencyMs: number;
  readonly checkedAt: string;
  readonly error: string | null;
}

export interface StatusHistoryEntry {
  readonly generatedAt: string;
  readonly overallStatus: OverallStatus;
  readonly upCount: number;
  readonly totalCount: number;
}

export interface StatusReport {
  readonly schemaVersion: 1;
  readonly title: string;
  readonly generatedAt: string;
  readonly overallStatus: OverallStatus;
  readonly summary: {
    readonly total: number;
    readonly up: number;
    readonly degraded: number;
    readonly down: number;
  };
  readonly endpoints: readonly EndpointProbeResult[];
  readonly history: readonly StatusHistoryEntry[];
}

export interface ProbeResponseLike {
  readonly status: number;
  readonly ok?: boolean;
  readonly body?: { readonly cancel?: () => Promise<unknown> } | null;
}

export type ProbeFetcher = (
  url: string,
  init: {
    readonly method: "GET" | "HEAD";
    readonly headers: Readonly<Record<string, string>>;
    readonly redirect: "manual" | "follow";
    readonly signal: AbortSignal;
  },
) => Promise<ProbeResponseLike>;

export interface ProbeOptions {
  readonly fetchImpl?: ProbeFetcher;
  readonly timeoutMs?: number;
  readonly nowIso?: () => string;
  readonly nowPerfMs?: () => number;
  readonly allowInsecureHttp?: boolean;
  readonly title?: string;
  readonly previousHistory?: readonly StatusHistoryEntry[];
}

export const DEFAULT_STATUS_TITLE = "Qooqi Service Status";
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_DEGRADED_LATENCY_MS = 5_000;

export const DEFAULT_STATUS_ENDPOINTS: readonly StatusEndpoint[] = [
  {
    id: "website",
    name: "Qooqi Website",
    url: "https://qooqi.si/",
    group: "Web",
    method: "GET",
    expectedStatus: [200],
  },
  {
    id: "account-api",
    name: "Qooqi Account API",
    url: "https://qooqi.si/api/v1/instance",
    group: "API",
    method: "GET",
    expectedStatus: [200],
  },
  {
    id: "github-releases",
    name: "GitHub Releases Feed",
    url: "https://api.github.com/repos/smolboon/qooqi/releases/latest",
    group: "Distribution (Cloudflare-independent)",
    method: "GET",
    expectedStatus: [200],
  },
];

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function stripControlCharacters(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x20 && code !== 0x7f) {
      out += value[index];
    }
  }
  return out;
}

function sanitizeErrorMessage(raw: unknown): string {
  const text = raw instanceof Error ? `${raw.name}: ${raw.message}` : String(raw);
  const singleLine = stripControlCharacters(text.replace(/[\r\n\t]+/g, " ")).trim();
  return singleLine.length > MAX_ERROR_LENGTH
    ? `${singleLine.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : singleLine || "Probe failed";
}

export function validateProbeUrl(rawUrl: string, allowInsecureHttp = false): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid status endpoint URL: '${rawUrl}'.`);
  }

  const allowedProtocols = allowInsecureHttp ? new Set(["https:", "http:"]) : new Set(["https:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new Error(
      `Disallowed URL protocol '${parsed.protocol}' for status endpoint '${rawUrl}': only HTTPS endpoints are allowed.`,
    );
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error(
      `Status endpoint URL must not embed credentials: '${parsed.origin}${parsed.pathname}'.`,
    );
  }

  for (const key of parsed.searchParams.keys()) {
    if (SECRET_QUERY_KEY_PATTERN.test(key)) {
      throw new Error(`Status endpoint URL must not contain secret-like query parameter '${key}'.`);
    }
  }

  return parsed.toString();
}

export function validateStatusEndpoint(raw: unknown, allowInsecureHttp = false): StatusEndpoint {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Status endpoint configuration must be an object.");
  }
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(candidate.id)) {
    throw new Error(`Invalid status endpoint id: '${String(candidate.id)}'.`);
  }
  if (typeof candidate.name !== "string" || candidate.name.trim().length === 0) {
    throw new Error(`Invalid status endpoint name for '${candidate.id}'.`);
  }
  if (typeof candidate.url !== "string" || candidate.url.trim().length === 0) {
    throw new Error(`Invalid status endpoint url for '${candidate.id}'.`);
  }
  const normalizedUrl = validateProbeUrl(candidate.url.trim(), allowInsecureHttp);

  const method = candidate.method === undefined ? "GET" : candidate.method;
  if (method !== "GET" && method !== "HEAD") {
    throw new Error(`Invalid HTTP method '${String(method)}' for endpoint '${candidate.id}'.`);
  }

  let expectedStatus: readonly number[] | undefined;
  if (candidate.expectedStatus !== undefined) {
    if (
      !Array.isArray(candidate.expectedStatus) ||
      candidate.expectedStatus.length === 0 ||
      candidate.expectedStatus.some(
        (code) => typeof code !== "number" || !Number.isInteger(code) || code < 100 || code > 599,
      )
    ) {
      throw new Error(`Invalid expectedStatus for endpoint '${candidate.id}'.`);
    }
    expectedStatus = [...candidate.expectedStatus];
  }

  let degradedLatencyMs: number | undefined;
  if (candidate.degradedLatencyMs !== undefined) {
    if (
      typeof candidate.degradedLatencyMs !== "number" ||
      !Number.isFinite(candidate.degradedLatencyMs) ||
      candidate.degradedLatencyMs <= 0
    ) {
      throw new Error(`Invalid degradedLatencyMs for endpoint '${candidate.id}'.`);
    }
    degradedLatencyMs = candidate.degradedLatencyMs;
  }

  const group =
    typeof candidate.group === "string" && candidate.group.trim().length > 0
      ? candidate.group.trim()
      : "Core";

  return {
    id: candidate.id,
    name: candidate.name.trim(),
    url: normalizedUrl,
    group,
    method,
    ...(expectedStatus ? { expectedStatus } : {}),
    ...(degradedLatencyMs !== undefined ? { degradedLatencyMs } : {}),
  };
}

export async function probeEndpoint(
  endpointInput: StatusEndpoint,
  options?: ProbeOptions,
): Promise<EndpointProbeResult> {
  const endpoint = validateStatusEndpoint(endpointInput, options?.allowInsecureHttp === true);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs: ${String(timeoutMs)}.`);
  }

  const fetchImpl: ProbeFetcher = options?.fetchImpl ?? ((url, init) => fetch(url, init));
  const nowPerfMs = options?.nowPerfMs ?? (() => performance.now());
  const nowIso = options?.nowIso ?? (() => new Date().toISOString());
  const degradedLatencyMs = endpoint.degradedLatencyMs ?? DEFAULT_DEGRADED_LATENCY_MS;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  const startedAt = nowPerfMs();
  let httpStatus: number | null = null;
  let status: EndpointStatus = "down";
  let errorMessage: string | null = null;

  try {
    const response = await fetchImpl(endpoint.url, {
      method: endpoint.method ?? "GET",
      headers: {
        Accept: "application/json, text/html;q=0.9, */*;q=0.8",
        "User-Agent": "qooqi-status-probe/1.0",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    httpStatus = response.status;
    const latencyMs = Math.max(0, Math.round(nowPerfMs() - startedAt));
    await response.body?.cancel?.().catch(() => undefined);
    const statusOk = endpoint.expectedStatus
      ? endpoint.expectedStatus.includes(response.status)
      : response.status >= 200 && response.status < 300;

    if (statusOk) {
      status = latencyMs > degradedLatencyMs ? "degraded" : "up";
      if (status === "degraded") {
        errorMessage = `High latency (${latencyMs}ms > ${degradedLatencyMs}ms threshold)`;
      }
    } else {
      status = "down";
      errorMessage = `Unexpected HTTP ${response.status}`;
    }

    return {
      id: endpoint.id,
      name: endpoint.name,
      group: endpoint.group ?? "Core",
      url: endpoint.url,
      status,
      httpStatus,
      latencyMs,
      checkedAt: nowIso(),
      error: errorMessage,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Math.round(nowPerfMs() - startedAt));
    errorMessage = timedOut ? `Timeout after ${timeoutMs}ms` : sanitizeErrorMessage(error);
    return {
      id: endpoint.id,
      name: endpoint.name,
      group: endpoint.group ?? "Core",
      url: endpoint.url,
      status: "down",
      httpStatus,
      latencyMs,
      checkedAt: nowIso(),
      error: errorMessage,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function computeOverallStatus(results: readonly EndpointProbeResult[]): OverallStatus {
  if (results.length === 0) return "degraded";
  const upCount = results.filter((item) => item.status === "up").length;
  const downCount = results.filter((item) => item.status === "down").length;
  if (upCount === results.length) return "operational";
  if (downCount === results.length) return "major_outage";
  return "degraded";
}

export function loadPreviousHistory(statusJsonPath: string): readonly StatusHistoryEntry[] {
  if (!existsSync(statusJsonPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(statusJsonPath, "utf8")) as {
      history?: unknown;
    };
    if (!Array.isArray(parsed.history)) return [];
    const valid: StatusHistoryEntry[] = [];
    for (const entry of parsed.history) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as Record<string, unknown>).generatedAt === "string" &&
        ["operational", "degraded", "major_outage"].includes(
          String((entry as Record<string, unknown>).overallStatus),
        ) &&
        typeof (entry as Record<string, unknown>).upCount === "number" &&
        typeof (entry as Record<string, unknown>).totalCount === "number"
      ) {
        const typed = entry as StatusHistoryEntry;
        valid.push({
          generatedAt: typed.generatedAt,
          overallStatus: typed.overallStatus,
          upCount: typed.upCount,
          totalCount: typed.totalCount,
        });
      }
    }
    return valid.slice(-MAX_HISTORY_ENTRIES);
  } catch {
    return [];
  }
}

export async function generateStatusReport(
  endpoints: readonly StatusEndpoint[] = DEFAULT_STATUS_ENDPOINTS,
  options?: ProbeOptions,
): Promise<StatusReport> {
  if (endpoints.length === 0) {
    throw new Error("At least one status endpoint must be configured.");
  }
  const seenIds = new Set<string>();
  const validated = endpoints.map((endpoint) => {
    const valid = validateStatusEndpoint(endpoint, options?.allowInsecureHttp === true);
    if (seenIds.has(valid.id)) {
      throw new Error(`Duplicate status endpoint id: '${valid.id}'.`);
    }
    seenIds.add(valid.id);
    return valid;
  });

  const results = await Promise.all(validated.map((endpoint) => probeEndpoint(endpoint, options)));
  const generatedAt = (options?.nowIso ?? (() => new Date().toISOString()))();
  const overallStatus = computeOverallStatus(results);
  const up = results.filter((item) => item.status === "up").length;
  const degraded = results.filter((item) => item.status === "degraded").length;
  const down = results.filter((item) => item.status === "down").length;

  const history = [
    ...(options?.previousHistory ?? []),
    {
      generatedAt,
      overallStatus,
      upCount: up,
      totalCount: results.length,
    },
  ].slice(-MAX_HISTORY_ENTRIES);

  return {
    schemaVersion: 1,
    title: options?.title?.trim() || DEFAULT_STATUS_TITLE,
    generatedAt,
    overallStatus,
    summary: {
      total: results.length,
      up,
      degraded,
      down,
    },
    endpoints: results,
    history,
  };
}

function overallStatusLabel(status: OverallStatus): string {
  switch (status) {
    case "operational":
      return "All Systems Operational";
    case "degraded":
      return "Partial Service Disruption";
    case "major_outage":
      return "Major Outage";
  }
}

function endpointStatusLabel(status: EndpointStatus): string {
  switch (status) {
    case "up":
      return "Operational";
    case "degraded":
      return "Degraded";
    case "down":
      return "Outage";
  }
}

function safeDisplayHref(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Renders a self-contained, zero-CDN static HTML page with strict escaping and
 * CSP headers so every dynamic string is safe against XSS and the page stays
 * readable during third-party / Cloudflare outages.
 */
export function renderStatusPageHtml(report: StatusReport): string {
  const safeTitle = escapeHtml(report.title);
  const safeGeneratedAt = escapeHtml(report.generatedAt);
  const safeOverallClass = escapeHtml(report.overallStatus);
  const safeOverallLabel = escapeHtml(overallStatusLabel(report.overallStatus));

  const endpointRows = report.endpoints
    .map((endpoint) => {
      const safeName = escapeHtml(endpoint.name);
      const safeGroup = escapeHtml(endpoint.group);
      const safeUrlText = escapeHtml(endpoint.url);
      const safeHref = safeDisplayHref(endpoint.url);
      const urlCell = safeHref
        ? `<a href="${escapeHtml(safeHref)}" rel="noopener noreferrer">${safeUrlText}</a>`
        : `<span>${safeUrlText}</span>`;
      const safeStatusClass = escapeHtml(endpoint.status);
      const safeStatusText = escapeHtml(endpointStatusLabel(endpoint.status));
      const httpText = endpoint.httpStatus === null ? "—" : `HTTP ${endpoint.httpStatus}`;
      const detailText = endpoint.error ? escapeHtml(endpoint.error) : escapeHtml(httpText);
      return `          <tr>
            <td>
              <div class="endpoint-name">${safeName}</div>
              <div class="endpoint-meta">${safeGroup} · ${urlCell}</div>
            </td>
            <td><span class="badge badge-${safeStatusClass}">${safeStatusText}</span></td>
            <td class="num">${endpoint.latencyMs} ms</td>
            <td class="detail">${detailText}</td>
          </tr>`;
    })
    .join("\n");

  const historyBars = report.history
    .map((entry) => {
      const safeClass = escapeHtml(entry.overallStatus);
      const tip = escapeHtml(
        `${entry.generatedAt}: ${overallStatusLabel(entry.overallStatus)} (${entry.upCount}/${entry.totalCount} up)`,
      );
      return `        <span class="tick tick-${safeClass}" title="${tip}" aria-label="${tip}"></span>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'" />
    <title>${safeTitle}</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f8fafc;
        --card: #ffffff;
        --text: #0f172a;
        --muted: #475569;
        --border: #e2e8f0;
        --ok: #15803d;
        --ok-bg: #dcfce7;
        --warn: #a16207;
        --warn-bg: #fef9c3;
        --err: #b91c1c;
        --err-bg: #fee2e2;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0b1120;
          --card: #111827;
          --text: #f8fafc;
          --muted: #94a3b8;
          --border: #1f2937;
          --ok: #4ade80;
          --ok-bg: #052e16;
          --warn: #facc15;
          --warn-bg: #422006;
          --err: #f87171;
          --err-bg: #450a0a;
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: var(--bg);
        color: var(--text);
        line-height: 1.5;
      }
      main {
        max-width: 860px;
        margin: 0 auto;
        padding: 32px 20px 48px;
      }
      header {
        display: flex;
        flex-wrap: wrap;
        justify-content: space-between;
        align-items: baseline;
        gap: 12px;
        margin-bottom: 20px;
      }
      h1 { margin: 0; font-size: 1.5rem; }
      .timestamp { color: var(--muted); font-size: 0.9rem; }
      .banner {
        padding: 16px 20px;
        border-radius: 10px;
        font-weight: 600;
        margin-bottom: 24px;
        border: 1px solid var(--border);
      }
      .banner-operational { background: var(--ok-bg); color: var(--ok); }
      .banner-degraded { background: var(--warn-bg); color: var(--warn); }
      .banner-major_outage { background: var(--err-bg); color: var(--err); }
      .card {
        background: var(--card);
        border: 1px solid var(--border);
        border-radius: 10px;
        overflow: hidden;
        margin-bottom: 24px;
      }
      table { width: 100%; border-collapse: collapse; }
      th, td {
        text-align: left;
        padding: 12px 16px;
        border-bottom: 1px solid var(--border);
        vertical-align: top;
      }
      tr:last-child td { border-bottom: none; }
      th { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
      .endpoint-name { font-weight: 600; }
      .endpoint-meta { font-size: 0.85rem; color: var(--muted); word-break: break-all; }
      .endpoint-meta a { color: inherit; }
      .num { font-variant-numeric: tabular-nums; white-space: nowrap; }
      .detail { font-size: 0.85rem; color: var(--muted); }
      .badge {
        display: inline-block;
        padding: 2px 10px;
        border-radius: 999px;
        font-size: 0.8rem;
        font-weight: 600;
        white-space: nowrap;
      }
      .badge-up { background: var(--ok-bg); color: var(--ok); }
      .badge-degraded { background: var(--warn-bg); color: var(--warn); }
      .badge-down { background: var(--err-bg); color: var(--err); }
      .history-section { padding: 16px; }
      .history-title { font-size: 0.9rem; font-weight: 600; margin: 0 0 10px; }
      .ticks { display: flex; gap: 3px; flex-wrap: nowrap; overflow-x: auto; padding-bottom: 4px; }
      .tick { width: 8px; height: 24px; border-radius: 2px; flex: 0 0 auto; }
      .tick-operational { background: var(--ok); }
      .tick-degraded { background: var(--warn); }
      .tick-major_outage { background: var(--err); }
      footer { font-size: 0.85rem; color: var(--muted); }
      footer a { color: inherit; }
    </style>
  </head>
  <body>
    <main>
      <header>
        <h1>${safeTitle}</h1>
        <div class="timestamp">Last checked: <time datetime="${safeGeneratedAt}">${safeGeneratedAt}</time></div>
      </header>
      <section class="banner banner-${safeOverallClass}" role="status" aria-live="polite">
        ${safeOverallLabel} — ${report.summary.up}/${report.summary.total} endpoints operational
      </section>
      <section class="card">
        <table>
          <thead>
            <tr>
              <th>Endpoint</th>
              <th>Status</th>
              <th>Latency</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
${endpointRows}
          </tbody>
        </table>
      </section>
      <section class="card history-section">
        <p class="history-title">Recent checks (${report.history.length})</p>
        <div class="ticks">
${historyBars}
        </div>
      </section>
      <footer>
        Machine-readable feed: <a href="status.json">status.json</a> · Generated independently via GitHub Actions.
      </footer>
    </main>
  </body>
</html>
`;
}

export function writeStatusPageArtifacts(
  outputDirectory: string,
  report: StatusReport,
): { readonly jsonPath: string; readonly htmlPath: string } {
  const dir = resolve(outputDirectory);
  mkdirSync(dir, { recursive: true });
  const jsonPath = join(dir, "status.json");
  const htmlPath = join(dir, "index.html");
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(htmlPath, renderStatusPageHtml(report), "utf8");
  return { jsonPath, htmlPath };
}

interface ParsedCliArgs {
  readonly outDir: string;
  readonly configPath?: string;
  readonly previousPath?: string;
  readonly timeoutMs: number;
  readonly title: string;
  readonly failOnOutage: boolean;
  readonly help: boolean;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let outDir = "status-page-dist";
  let configPath: string | undefined;
  let previousPath: string | undefined;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let title = DEFAULT_STATUS_TITLE;
  let failOnOutage = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--fail-on-outage") {
      failOnOutage = true;
      continue;
    }
    if (arg === "--out-dir") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --out-dir.");
      outDir = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--out-dir=")) {
      outDir = arg.slice("--out-dir=".length);
      continue;
    }
    if (arg === "--config") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --config.");
      configPath = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
      continue;
    }
    if (arg === "--previous") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --previous.");
      previousPath = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--previous=")) {
      previousPath = arg.slice("--previous=".length);
      continue;
    }
    if (arg === "--timeout-ms") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --timeout-ms.");
      timeoutMs = Number(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = Number(arg.slice("--timeout-ms=".length));
      continue;
    }
    if (arg === "--title") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --title.");
      title = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--title=")) {
      title = arg.slice("--title=".length);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return {
    outDir,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(previousPath !== undefined ? { previousPath } : {}),
    timeoutMs,
    title,
    failOnOutage,
    help,
  };
}

function loadEndpointsFromConfig(configPath: string): readonly StatusEndpoint[] {
  const parsed = JSON.parse(readFileSync(resolve(configPath), "utf8")) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" &&
        parsed !== null &&
        Array.isArray((parsed as { endpoints?: unknown }).endpoints)
      ? (parsed as { endpoints: unknown[] }).endpoints
      : null;
  if (!list) {
    throw new Error(
      "Status config JSON must be an array of endpoints or an object with 'endpoints'.",
    );
  }
  return list.map((item) => validateStatusEndpoint(item));
}

async function main(argv: readonly string[]): Promise<void> {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    console.log(
      [
        "Usage: node scripts/generate-status-page.ts [options]",
        "",
        "Options:",
        "  --out-dir <dir>         Output directory for index.html and status.json (default: status-page-dist)",
        "  --config <path>         Optional JSON file listing custom endpoints",
        "  --previous <path>       Optional previous status.json to retain rolling check history",
        "  --timeout-ms <ms>       Per-endpoint timeout in milliseconds (default: 10000)",
        "  --title <text>          Page title (default: Qooqi Service Status)",
        "  --fail-on-outage        Exit non-zero if overall status is not operational",
      ].join("\n"),
    );
    return;
  }

  const endpoints = parsed.configPath
    ? loadEndpointsFromConfig(parsed.configPath)
    : DEFAULT_STATUS_ENDPOINTS;
  const previousHistory = parsed.previousPath
    ? loadPreviousHistory(resolve(parsed.previousPath))
    : [];

  const report = await generateStatusReport(endpoints, {
    timeoutMs: parsed.timeoutMs,
    title: parsed.title,
    previousHistory,
  });
  const written = writeStatusPageArtifacts(parsed.outDir, report);
  console.log(
    `Generated status page (${report.overallStatus}: ${report.summary.up}/${report.summary.total} up) -> ${written.htmlPath}, ${written.jsonPath}`,
  );
  if (parsed.failOnOutage && report.overallStatus !== "operational") {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
