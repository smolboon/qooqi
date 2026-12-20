// FILE: src/api.ts
// Purpose: Thin fetch layer for the dashboard API plus the shared filter model.

import type { ProductAnalyticsConnectionFailure } from "@qooqi/contracts/productAnalytics";

export interface Filters {
  days: number;
  version: string;
  platform: string;
  /** Desktop lane: "" (all), "beta" or "remote". */
  flavor: string;
  kind: string;
  q: string;
}

export const EMPTY_FILTERS: Filters = {
  days: 7,
  version: "",
  platform: "",
  flavor: "",
  kind: "",
  q: "",
};

/** A copy of `filters` with only the listed fields kept — a view sends just
    the params its own filter bar exposes. `days` always goes along. */
export function pickFilters(f: Filters, fields: readonly (keyof Filters)[]): Filters {
  const out: Filters = { ...EMPTY_FILTERS, days: f.days };
  for (const key of fields) {
    if (key !== "days") out[key] = f[key];
  }
  return out;
}

export function filtersQuery(f: Filters): string {
  const p = new URLSearchParams({ days: String(f.days) });
  if (f.version) p.set("version", f.version);
  if (f.platform) p.set("platform", f.platform);
  if (f.flavor) p.set("flavor", f.flavor);
  if (f.kind) p.set("kind", f.kind);
  if (f.q) p.set("q", f.q);
  return `?${p}`;
}

/** Login error copy: network failure, rate limit, or wrong password. */
export function loginErrorMessage(res: Response | null): string {
  if (res === null) return "Couldn't reach the server. Try again.";
  if (res.status === 429) return "Too many attempts. Wait a minute and try again.";
  return "Wrong password.";
}

/** Hard per-request deadline for dashboard API calls. */
export const ANALYTICS_REQUEST_TIMEOUT_MS = 30_000;
/** Hard byte ceiling on JSON payloads read by the dashboard client. */
export const ANALYTICS_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

const utf8Decoder = new TextDecoder();

function createDeadline(timeoutMs: number): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
} {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

async function discardResponseBody(res: Response): Promise<void> {
  if (res.bodyUsed || !res.body) return;
  await res.body.cancel().catch(() => undefined);
}

async function readJsonWithinLimit<T>(res: Response, maxBytes: number): Promise<T> {
  const declaredHeader = res.headers?.get("content-length");
  if (declaredHeader !== null && declaredHeader !== undefined) {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await discardResponseBody(res);
      throw new Error(`Response body exceeded ${maxBytes}-byte limit`);
    }
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    return res.json() as Promise<T>;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let doneReading = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        doneReading = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        doneReading = true;
        throw new Error(`Response body exceeded ${maxBytes}-byte limit`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (!doneReading) {
      await reader.cancel().catch(() => undefined);
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
  let merged: Uint8Array;
  if (chunks.length === 0) {
    merged = new Uint8Array(0);
  } else if (chunks.length === 1) {
    merged = chunks[0]!;
  } else {
    merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  return JSON.parse(utf8Decoder.decode(merged)) as T;
}

async function get<T>(path: string, timeoutMs = ANALYTICS_REQUEST_TIMEOUT_MS): Promise<T> {
  const { signal, cleanup } = createDeadline(timeoutMs);
  try {
    const res = await fetch(path, { credentials: "same-origin", signal });
    if (res.status === 401) {
      await discardResponseBody(res);
      throw new AuthError();
    }
    if (!res.ok) {
      await discardResponseBody(res);
      throw new Error(`${path} -> ${res.status}`);
    }
    return await readJsonWithinLimit<T>(res, ANALYTICS_MAX_RESPONSE_BYTES);
  } finally {
    cleanup();
  }
}

async function post<T>(
  path: string,
  body: unknown,
  timeoutMs = ANALYTICS_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const { signal, cleanup } = createDeadline(timeoutMs);
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      signal,
    });
    if (res.status === 401) {
      await discardResponseBody(res);
      throw new AuthError();
    }
    if (!res.ok) {
      await discardResponseBody(res);
      throw new Error(`${path} -> ${res.status}`);
    }
    return await readJsonWithinLimit<T>(res, ANALYTICS_MAX_RESPONSE_BYTES);
  } finally {
    cleanup();
  }
}

export class AuthError extends Error {}

export type IssueKind = "error" | "crash" | "update";
export type IssueStatus = "open" | "resolved" | "ignored" | "regressed";

export interface Issue {
  key: string;
  kind: IssueKind;
  title: string;
  events: number;
  users: number;
  firstSeen: string;
  lastSeen: string;
  versions: string[];
  firstVersion: string;
  status: IssueStatus;
  isNew: boolean;
  trend: number[];
}

export interface ReleaseRow {
  version: string;
  firstSeen: string;
  installs: number;
  crashFreePct: number | null;
  errors: number;
  crashes: number;
  updateFailures: number;
  newIssues: number;
}

export type ReleaseHealth = "healthy" | "watch" | "unhealthy" | null;

export interface OverviewData {
  activeInstalls24h: number;
  activeInstalls: number;
  crashFreePct: number | null;
  newIssues: number;
  updateFailures: number;
  timeseries: { day: string; errors: number; crashes: number; updateFailures: number }[];
  topIssues: Issue[];
  previous: {
    activeInstalls: number | null;
    crashFreePct: number | null;
    /** Null when a version filter is set — no meaningful previous window. */
    newIssues: number | null;
    updateFailures: number | null;
  };
  lastEventAt: string | null;
  latestRelease: (ReleaseRow & { health: ReleaseHealth }) | null;
}

export interface ActivityEvent {
  id: number;
  ts: string;
  event: string;
  kind: string;
  issueKey: string | null;
  title: string;
  appVersion: string;
  platform: string;
  outcome: string;
}

export interface IssueDetail {
  issue: Issue;
  detail: {
    message: string | null;
    stack: string | null;
    logTail: string | null;
    processType: string;
    reason: string;
    errorContext: string;
  } | null;
  timeseries: number[];
  byVersion: { version: string; events: number; users: number }[];
  byPlatform: { platform: string; events: number; users: number }[];
  occurrences: {
    id: number;
    ts: string;
    appVersion: string;
    platform: string;
    arch: string;
    source: string;
    installId: string;
    dumps: { id: number; r2Key: string; size: number }[];
  }[];
}

export interface UsageTurnBreakdown {
  provider: string;
  model: string;
  effort: string;
  interactionMode: string;
  runtimeMode: string;
  origin: string;
  installs?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  inputSamples?: number;
  outputSamples?: number;
  cachedInputSamples?: number;
  turns: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  meanDurationMs: number | null;
  meanInputTokens: number | null;
  meanOutputTokens: number | null;
  cachedInputTokens: number | null;
}

export interface UsageData {
  /** Finished turns by model, effort and mode; absent from older deployments. */
  turnBreakdown?: UsageTurnBreakdown[];
  activeInstalls: number;
  installsByDay: { day: string; n: number }[];
  turns: number;
  turnsFailedPct: number;
  newInstalls: { imported: number; importFailed: number; fresh: number };
  left: { trash: number; keep: number };
  providers: {
    provider: string;
    installs: number;
    sharePct: number;
    threads: number;
    turns: number;
    failedPct: number;
  }[];
  osVersions: { platform: string; osVersion: string; installs: number }[];
  locales: { locale: string; installs: number }[];
}

export interface ProductFilters {
  from: string;
  to: string;
  channel: "" | "stable" | "beta" | "remote";
  surface: "" | "desktop" | "ios" | "ipados";
}

export interface ProductData {
  /** Completed UTC-day host windows; separate from renderer observations and legacy samples. */
  hostExecutions?: {
    modelTrends?: import("../hostUsage").ModelTrends;
    rows: UsageTurnBreakdown[];
    coverage: {
      reportWindows: number;
      partialWindows: number;
      eligibleTurns: number;
      includedTurns: number;
      missingCompletionTimes: number;
      tokenTruncatedTurns: number;
      cappedMeasurements: number;
    };
  };
  from: string;
  to: string;
  channel: string | null;
  surface: string | null;
  cohorts?: {
    from: string;
    to: string;
    newReportingInstallations: number;
    week1: { entries: number; returned: number; ratePct: number | null };
    month1: { entries: number; returned: number; ratePct: number | null };
    rows: {
      day: string;
      entries: number;
      week1Returns: number;
      month1Returns: number;
      week1Mature: boolean;
      month1Mature: boolean;
    }[];
  };
  events: number;
  activeInstallations: number;
  installerDownloads?: {
    status: "available" | "awaiting_snapshot" | "unsupported_store";
    observedAt: string | null;
    total: number | null;
    history: { from: string | null; to: string; total: number; downloads: number | null }[];
  };
  /** Installation-only rolling windows; engaged means a request attempt, including failures. */
  activeUsers?: {
    day: number;
    week: number;
    month: number;
    engagedDay: number;
    engagedWeek: number;
    engagedMonth: number;
  };
  platforms?: {
    surface: string;
    platform: string;
    installations: number;
    events: number;
    failedRequests: number;
    failedConnections: number;
  }[];
  commands?: { command: string; events: number; installations: number }[];
  failureReasons?: {
    event: string;
    reason: string;
    surface: string;
    pairingMode?: string | null;
    failureStage?: ProductAnalyticsConnectionFailure | null;
    httpStatus?: number | null;
    events: number;
    installations: number;
  }[];
  turnFailures?: {
    provider: string | null;
    failure: string;
    httpStatus: number | null;
    outcome: string;
    channel: string;
    turns: number;
    installations: number;
    lastSeen: string;
  }[];
  daily: { day: string; events: number; installations: number; turns: number }[];
  features: { feature: string; events: number; installations: number }[];
  outcomes: { event: string; outcome: string; events: number }[];
  latency: { event: string; meanDurationMs: number; samples: number }[];
  observedDesktopTurns: {
    total: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    daily: { day: string; provider: string; turns: number }[];
    previous: { from: string; to: string; providers: { provider: string; turns: number }[] } | null;
    providers: {
      provider: string;
      turns: number;
      succeeded: number;
      failed: number;
      cancelled: number;
      inputTokens: number | null;
      inputSamples: number;
      outputTokens: number | null;
      outputSamples: number;
      cachedInputTokens: number | null;
      cachedInputSamples: number;
    }[];
  };
  observedDesktopCompletions: {
    inputTokens: { total: number | null; samples: number };
    outputTokens: { total: number | null; samples: number };
    cachedInputTokens: { total: number | null; samples: number };
  };
  eventTypes: { event: string; events: number; installations: number }[];
}

export function productFiltersQuery(f: ProductFilters): string {
  const params = new URLSearchParams({ from: f.from, to: f.to });
  if (f.channel) params.set("channel", f.channel);
  if (f.surface) params.set("surface", f.surface);
  return `?${params}`;
}

export const api = {
  session: () => get<{ authenticated: boolean }>("/api/session"),
  login: async (password: string) => {
    const { signal, cleanup } = createDeadline(ANALYTICS_REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
        credentials: "same-origin",
        signal,
      });
      await discardResponseBody(res);
      return res;
    } finally {
      cleanup();
    }
  },
  logout: async () => {
    const { signal, cleanup } = createDeadline(ANALYTICS_REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch("/api/logout", {
        method: "POST",
        credentials: "same-origin",
        signal,
      });
      await discardResponseBody(res);
      return res;
    } finally {
      cleanup();
    }
  },
  filterOptions: () =>
    get<{ versions: string[]; platforms: string[]; flavors?: string[] }>("/api/filters"),
  overview: (f: Filters) => get<OverviewData>(`/api/overview${filtersQuery(f)}`),
  issues: (f: Filters, status: string, sort: string) =>
    get<{ issues: Issue[] }>(
      `/api/issues${filtersQuery(f)}&status=${encodeURIComponent(status)}&sort=${encodeURIComponent(sort)}`,
    ),
  issue: (key: string, f: Filters) =>
    get<IssueDetail>(`/api/issues/${encodeURIComponent(key)}${filtersQuery(f)}`),
  setIssueStatus: (key: string, status: "open" | "resolved" | "ignored") =>
    post<{ status: string }>(`/api/issues/${encodeURIComponent(key)}/status`, { status }),
  releases: (f: Filters) => get<{ releases: ReleaseRow[] }>(`/api/releases${filtersQuery(f)}`),
  usage: (f: Filters) => get<UsageData>(`/api/usage${filtersQuery(f)}`),
  product: (f: ProductFilters) => get<ProductData>(`/api/product${productFiltersQuery(f)}`),
  activity: (f: Filters) => get<{ activity: ActivityEvent[] }>(`/api/activity${filtersQuery(f)}`),
  status: () => get<{ lastEventAt: string | null }>("/api/status"),
  dumpUrl: (key: string) => `/api/dumps/${encodeURIComponent(key)}`,
};
