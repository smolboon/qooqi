import { ServerRuntimeStatus } from "@qooqi/contracts";
import { Schema } from "effect";

export const DEFAULT_SERVER_STATUS_URL = "http://127.0.0.1:3773";
const DEFAULT_SERVER_STATUS_TIMEOUT_MS = 3_000;

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface QooqiServerHealthSnapshot {
  readonly eventLoop?: ServerRuntimeStatus;
  readonly status: string;
  readonly startupReady: boolean;
  readonly pushBusReady?: boolean;
  readonly keybindingsReady?: boolean;
  readonly terminalSubscriptionsReady?: boolean;
  readonly orchestrationSubscriptionsReady?: boolean;
  readonly projection?: {
    readonly state?: string;
    readonly inFlight?: boolean;
    readonly retryAttempts?: number;
    readonly hasFailure?: boolean;
    readonly highWaterSequence?: number;
    readonly lagByProjector?: unknown;
    readonly missingProjectors?: unknown;
  };
}

export type QooqiServerStatusResult =
  | {
      readonly reachable: true;
      readonly ready: boolean;
      readonly url: string;
      readonly health: QooqiServerHealthSnapshot;
    }
  | {
      readonly reachable: false;
      readonly ready: false;
      readonly url: string;
      readonly error: string;
    };

export interface FetchQooqiServerStatusOptions {
  readonly url?: string;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
}

/**
 * Transport failures can embed URLs with credentials, bearer tokens or local paths. The bridge is
 * loaded lazily so the cold `status` path only pays for it when something actually failed.
 */
async function redactStatusError(cause: unknown, fallback: string): Promise<string> {
  const raw = cause instanceof Error && cause.message.length > 0 ? cause.message : fallback;
  try {
    const { redactServerErrorText } = await import("./serverUserErrorBridge");
    return redactServerErrorText(raw).split(/\r?\n/u)[0]?.trim() || fallback;
  } catch {
    return fallback;
  }
}

function displayUrlFromRawUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : "[invalid URL]";
  } catch {
    return "[invalid URL]";
  }
}

function healthUrlFromBaseUrl(rawUrl: string): {
  readonly displayUrl: string;
  readonly url: string;
} {
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Server URL must use http:// or https://.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error("Server URL must not contain credentials.");
  }
  const displayUrl = url.origin;
  url.pathname = "/health";
  url.search = "";
  url.hash = "";
  return { displayUrl, url: url.toString() };
}

function decodeHealthSnapshot(value: unknown): QooqiServerHealthSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const snapshot = value as Record<string, unknown>;
  if (typeof snapshot.status !== "string" || typeof snapshot.startupReady !== "boolean") {
    return null;
  }
  const { eventLoop, ...rest } = snapshot;
  return {
    ...rest,
    ...(Schema.is(ServerRuntimeStatus)(eventLoop) ? { eventLoop } : {}),
  } as unknown as QooqiServerHealthSnapshot;
}

export async function fetchQooqiServerStatus(
  options: FetchQooqiServerStatusOptions = {},
): Promise<QooqiServerStatusResult> {
  const rawUrl = options.url ?? DEFAULT_SERVER_STATUS_URL;
  let healthUrl: { readonly displayUrl: string; readonly url: string };
  try {
    healthUrl = healthUrlFromBaseUrl(rawUrl);
  } catch (cause) {
    return {
      reachable: false,
      ready: false,
      url: displayUrlFromRawUrl(rawUrl),
      error: await redactStatusError(cause, "Invalid server URL."),
    };
  }

  const request: FetchLike = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SERVER_STATUS_TIMEOUT_MS;
  try {
    const response = await request(healthUrl.url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      return {
        reachable: false,
        ready: false,
        url: healthUrl.displayUrl,
        error: `Health request returned HTTP ${String(response.status)}.`,
      };
    }

    const health = decodeHealthSnapshot(await response.json());
    if (!health) {
      return {
        reachable: false,
        ready: false,
        url: healthUrl.displayUrl,
        error: "Health response did not match the Qooqi health shape.",
      };
    }

    return {
      reachable: true,
      ready:
        health.status === "ok" && health.startupReady && health.projection?.state === "healthy",
      url: healthUrl.displayUrl,
      health,
    };
  } catch (cause) {
    return {
      reachable: false,
      ready: false,
      url: healthUrl.displayUrl,
      error: await redactStatusError(cause, "Health request failed."),
    };
  }
}

/** Operational budgets checked against the unauthenticated `/health` snapshot. */
export const SERVER_STATUS_BUDGETS = {
  eventLoopP99WarnMs: 100,
  eventLoopMaxStallWarnMs: 1_000,
  eventLoopUtilizationWarn: 0.85,
  projectionLagWarnEvents: 100,
  projectionRetryWarnAttempts: 3,
} as const;

export interface QooqiServerStatusFinding {
  readonly level: "warn" | "fail";
  readonly code: string;
  readonly message: string;
  /** Operator-facing next step. Never contains secrets, paths or user content. */
  readonly action: string;
}

const MAX_REPORTED_PROJECTORS = 3;

function safeIdentifier(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,64}$/u.test(value) ? value : null;
}

function projectionLagFinding(lagByProjector: unknown): QooqiServerStatusFinding | null {
  if (!lagByProjector || typeof lagByProjector !== "object" || Array.isArray(lagByProjector)) {
    return null;
  }
  const lagging = Object.entries(lagByProjector as Record<string, unknown>)
    .flatMap(([name, lag]) => {
      const id = safeIdentifier(name);
      return id !== null && typeof lag === "number" && Number.isFinite(lag) ? [{ id, lag }] : [];
    })
    .filter((entry) => entry.lag > SERVER_STATUS_BUDGETS.projectionLagWarnEvents)
    .toSorted((left, right) => right.lag - left.lag);
  if (lagging.length === 0) return null;
  const worst = lagging
    .slice(0, MAX_REPORTED_PROJECTORS)
    .map((entry) => `${entry.id} (${Math.round(entry.lag)})`)
    .join(", ");
  return {
    level: "warn",
    code: "PROJECTION_LAG",
    message: `${lagging.length} projector(s) are more than ${SERVER_STATUS_BUDGETS.projectionLagWarnEvents} events behind: ${worst}.`,
    action: "Wait for catch-up; if the lag keeps growing, restart the server and check its logs.",
  };
}

function eventLoopFindings(loop: ServerRuntimeStatus): QooqiServerStatusFinding[] {
  if (!loop.available) return [];
  const findings: QooqiServerStatusFinding[] = [];
  if (loop.delayP99Ms > SERVER_STATUS_BUDGETS.eventLoopP99WarnMs) {
    findings.push({
      level: "warn",
      code: "EVENT_LOOP_LATENCY",
      message: `Event-loop p99 delay is ${Math.round(loop.delayP99Ms)}ms (budget ${SERVER_STATUS_BUDGETS.eventLoopP99WarnMs}ms).`,
      action: "Look for CPU-heavy work on the server thread; capture a diagnostics bundle.",
    });
  }
  if (loop.maxStallMs >= SERVER_STATUS_BUDGETS.eventLoopMaxStallWarnMs) {
    findings.push({
      level: "warn",
      code: "EVENT_LOOP_STALL",
      message: `Longest event-loop stall was ${Math.round(loop.maxStallMs)}ms across ${loop.stallWindowCount} stall window(s).`,
      action: "Stalls above 1s freeze every client; check for synchronous disk or process work.",
    });
  }
  if (loop.utilization >= SERVER_STATUS_BUDGETS.eventLoopUtilizationWarn) {
    findings.push({
      level: "warn",
      code: "EVENT_LOOP_SATURATED",
      message: `Event-loop utilization is ${(loop.utilization * 100).toFixed(1)}%.`,
      action:
        "The server thread is saturated; reduce concurrent sessions or restart if it persists.",
    });
  }
  return findings;
}

const SUBSYSTEM_READINESS_FLAGS = [
  ["pushBusReady", "push bus"],
  ["keybindingsReady", "keybindings"],
  ["terminalSubscriptionsReady", "terminal subscriptions"],
  ["orchestrationSubscriptionsReady", "orchestration subscriptions"],
] as const;

/**
 * Derives actionable findings from a status probe. Pure and secret-free: only shape-level health
 * fields, bounded identifiers and numbers reach the output.
 */
export function evaluateQooqiServerStatus(
  result: QooqiServerStatusResult,
): readonly QooqiServerStatusFinding[] {
  if (!result.reachable) {
    return [
      {
        level: "fail",
        code: "SERVER_UNREACHABLE",
        message: "The Qooqi server did not answer the health probe.",
        action:
          "Start the server, or pass the URL of the running instance; check that the port is not used by another Qooqi flavor.",
      },
    ];
  }
  const { health } = result;
  const findings: QooqiServerStatusFinding[] = [];
  if (health.status !== "ok") {
    findings.push({
      level: "fail",
      code: "HEALTH_STATUS_NOT_OK",
      message: "The server reported a non-ok health status.",
      action: "Check the server logs for the failing subsystem, then restart.",
    });
  }
  if (!health.startupReady) {
    findings.push({
      level: "warn",
      code: "STARTUP_IN_PROGRESS",
      message: "Startup has not finished.",
      action: "Retry in a few seconds; if it never completes, check the server logs.",
    });
  } else {
    for (const [flag, label] of SUBSYSTEM_READINESS_FLAGS) {
      if (health[flag] === false) {
        findings.push({
          level: "warn",
          code: "SUBSYSTEM_NOT_READY",
          message: `The ${label} subsystem is not ready.`,
          action:
            "Retry shortly; a persistent state points at a startup failure in the server logs.",
        });
      }
    }
  }
  const projection = health.projection;
  if (projection?.state !== undefined && projection.state !== "healthy") {
    findings.push({
      level: "warn",
      code: "PROJECTION_NOT_HEALTHY",
      message: `Projection state is ${safeIdentifier(projection.state) ?? "unknown"}.`,
      action: "The read model is catching up or degraded; reads may be stale until it is healthy.",
    });
  } else if (projection === undefined && health.startupReady) {
    findings.push({
      level: "warn",
      code: "PROJECTION_UNREPORTED",
      message: "The health response did not include projection state.",
      action: "The server may be older than this CLI; update both to the same version.",
    });
  }
  if (projection?.hasFailure === true) {
    findings.push({
      level: "fail",
      code: "PROJECTION_FAILURE",
      message: "The projection pipeline recorded a failure.",
      action: "Details stay server-side by design; read the server log line for the failure.",
    });
  }
  if (
    typeof projection?.retryAttempts === "number" &&
    projection.retryAttempts >= SERVER_STATUS_BUDGETS.projectionRetryWarnAttempts
  ) {
    findings.push({
      level: "warn",
      code: "PROJECTION_RETRYING",
      message: `Projection has retried ${projection.retryAttempts} time(s).`,
      action: "Repeated retries mean the same event keeps failing; check the server logs.",
    });
  }
  if (Array.isArray(projection?.missingProjectors) && projection.missingProjectors.length > 0) {
    const names = projection.missingProjectors
      .flatMap((entry) => {
        const id = safeIdentifier(entry);
        return id === null ? [] : [id];
      })
      .slice(0, MAX_REPORTED_PROJECTORS);
    findings.push({
      level: "fail",
      code: "PROJECTION_PROJECTORS_MISSING",
      message: `${projection.missingProjectors.length} projector cursor(s) are missing${names.length > 0 ? `: ${names.join(", ")}` : ""}.`,
      action: "Snapshot fences are underivable; restart the server so the projector can rebuild.",
    });
  }
  const lag = projectionLagFinding(projection?.lagByProjector);
  if (lag) findings.push(lag);
  if (health.eventLoop) findings.push(...eventLoopFindings(health.eventLoop));
  return findings;
}

function formatFindings(findings: readonly QooqiServerStatusFinding[]): string[] {
  if (findings.length === 0) return [];
  return [
    "Checks:",
    ...findings.map(
      (finding) =>
        `  [${finding.level}] ${finding.code}: ${finding.message}\n         Next: ${finding.action}`,
    ),
  ];
}

export function formatQooqiServerStatus(result: QooqiServerStatusResult): string {
  if (!result.reachable) {
    return [
      `Qooqi server: unreachable\nURL: ${result.url}\nError: ${result.error}`,
      ...formatFindings(evaluateQooqiServerStatus(result)),
    ].join("\n");
  }

  const projectionState = result.health.projection?.state;
  const status = result.ready ? "ready" : result.health.startupReady ? "not ready" : "starting";
  const loop = result.health.eventLoop;
  return [
    `Qooqi server: ${status}`,
    `URL: ${result.url}`,
    ...(projectionState ? [`Projection: ${projectionState}`] : []),
    ...(loop
      ? loop.available
        ? [
            `Event loop: p50 ${Math.round(loop.delayP50Ms)}ms / p99 ${Math.round(loop.delayP99Ms)}ms / max ${Math.round(loop.delayMaxMs)}ms; ELU ${(loop.utilization * 100).toFixed(1)}%; stall windows ${loop.stallWindowCount}`,
            ...(loop.discardedIdleGapCount
              ? [
                  `Ambiguous idle gaps: ${loop.discardedIdleGapCount} (${Math.round(loop.discardedIdleGapMs ?? 0)}ms total; suspend or scheduling pressure)`,
                ]
              : []),
            ...(loop.lastStall
              ? [
                  `Last stall: ${Math.round(loop.lastStall.durationMs)}ms (${Math.round(loop.lastStall.ageMs)}ms ago)`,
                ]
              : []),
          ]
        : ["Event loop: monitoring unavailable"]
      : []),
    ...formatFindings(evaluateQooqiServerStatus(result)),
  ].join("\n");
}
