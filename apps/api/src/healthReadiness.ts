// FILE: healthReadiness.ts
// Purpose: Structured liveness (/health, /livez) and readiness (/readyz) HTTP
//          probes with bounded DB ping timeouts, rate-limit store mode,
//          advisory lock readiness, Cache-Control: no-store, HTTP 200/503,
//          and zero credential/secret/DSN/stack leakage.
// Layer: API HTTP routes & observability

import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import type { AdvisoryLockCoordinator } from "./advisoryLock";
import {
  DEFAULT_READINESS_DB_PING_TIMEOUT_MS,
  type AdvisoryLockMode,
  type RateLimitStoreMode,
} from "./config";
import type { PgQueryable, RateLimitFailurePolicy, RateLimitWindowMode } from "./rateLimitStore";

const MIN_PROBE_TIMEOUT_MS = 50;
const MAX_PROBE_TIMEOUT_MS = 30_000;
const READINESS_LOCK_NAMESPACE = "api:readiness";

export type ReadinessFailureReason = "timeout" | "unavailable" | "database_unavailable";

export type ReadinessComponentStatus = "ok" | "degraded" | "unavailable";

export type LivenessResponse = {
  readonly status: "ok";
  readonly service: "qooqi-api";
  readonly timestamp: string;
};

export type ReadinessResponse = {
  readonly status: "ready" | "not_ready";
  readonly service: "qooqi-api";
  readonly timestamp: string;
  readonly checks: {
    readonly database: {
      readonly status: "ok" | "unavailable";
      readonly ready: boolean;
      readonly latencyMs: number;
      readonly reason?: "timeout" | "unavailable";
    };
    readonly rateLimit: {
      readonly mode: RateLimitStoreMode;
      readonly windowMode: RateLimitWindowMode;
      readonly failurePolicy: RateLimitFailurePolicy;
      readonly status: ReadinessComponentStatus;
      readonly ready: boolean;
      readonly reason?: ReadinessFailureReason;
    };
    readonly advisoryLock: {
      readonly mode: AdvisoryLockMode;
      readonly status: "ok" | "unavailable";
      readonly ready: boolean;
      readonly latencyMs?: number;
      readonly reason?: ReadinessFailureReason;
    };
  };
};

export type ReadinessDbPinger = PgQueryable | ((signal: AbortSignal) => Promise<void>);

export type HealthReadinessOptions = {
  /** Database queryable (e.g. `pg.Pool`) or custom ping callback (`SELECT 1`). */
  readonly db: ReadinessDbPinger;
  /** Active rate-limit store mode ("memory" | "postgres"). */
  readonly rateLimitStoreMode: RateLimitStoreMode;
  /** Active rate-limit window mode ("sliding" | "fixed"). Defaults to "sliding". */
  readonly rateLimitWindowMode?: RateLimitWindowMode;
  /** Active rate-limit failure policy ("fail-closed" | "fail-open"). Defaults to "fail-closed". */
  readonly rateLimitFailurePolicy?: RateLimitFailurePolicy;
  /** Optional probe validating the distributed rate-limit store when in postgres mode. */
  readonly checkRateLimitStore?: (signal: AbortSignal) => Promise<boolean>;
  /** Active advisory lock coordinator mode ("memory" | "postgres"). */
  readonly advisoryLockMode: AdvisoryLockMode;
  /** Advisory lock coordinator probed during readiness checks. */
  readonly advisoryLock?: AdvisoryLockCoordinator;
  /** Bounded timeout in milliseconds for readiness probes (clamped to [50, 30_000]). */
  readonly dbPingTimeoutMs?: number;
  /** Injectable clock for deterministic timestamps and elapsed latency tests. */
  readonly now?: () => number;
};

type BoundedOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: "timeout" | "unavailable" };

function clampProbeTimeoutMs(value: number | undefined): number {
  const raw = value ?? DEFAULT_READINESS_DB_PING_TIMEOUT_MS;
  if (!Number.isFinite(raw)) return DEFAULT_READINESS_DB_PING_TIMEOUT_MS;
  return Math.max(MIN_PROBE_TIMEOUT_MS, Math.min(MAX_PROBE_TIMEOUT_MS, Math.floor(raw)));
}

/**
 * Runs an async probe under a strict timeout without leaking timers, raw errors,
 * or unhandled late rejections.
 */
async function runBoundedProbe<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<BoundedOutcome<T>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  const timeoutPromise = new Promise<{ readonly ok: false; readonly reason: "timeout" }>(
    (resolve) => {
      timer = setTimeout(() => {
        if (!settled) {
          controller.abort();
          resolve({ ok: false, reason: "timeout" });
        }
      }, timeoutMs);
      timer.unref?.();
    },
  );

  // Convert rejections into a sanitized outcome so late rejections after timeout
  // never escape as unhandled rejections and never leak error text or DSNs.
  const workPromise = Promise.resolve()
    .then(() => fn(controller.signal))
    .then(
      (value): BoundedOutcome<T> => ({ ok: true, value }),
      (): BoundedOutcome<T> => ({ ok: false, reason: "unavailable" }),
    );

  try {
    const outcome = await Promise.race([workPromise, timeoutPromise]);
    settled = true;
    return outcome;
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function pingDatabase(db: ReadinessDbPinger, signal: AbortSignal): Promise<void> {
  if (typeof db === "function") {
    await db(signal);
    return;
  }
  await db.query({ text: "SELECT 1 AS ok" });
}

function setProbeSecurityHeaders(c: Context): void {
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
}

/** Builds a lightweight, dependency-free liveness payload. */
export function buildLivenessResponse(now: () => number = Date.now): LivenessResponse {
  return {
    status: "ok",
    service: "qooqi-api",
    timestamp: new Date(now()).toISOString(),
  };
}

/**
 * Evaluates structured readiness with a shared bounded timeout across database
 * connectivity, rate-limit store readiness, and advisory lock readiness.
 * Never includes credentials, DSNs, raw SQL errors, or stack traces.
 */
export async function evaluateReadiness(options: HealthReadinessOptions): Promise<{
  readonly httpStatus: 200 | 503;
  readonly body: ReadinessResponse;
}> {
  const now = options.now ?? Date.now;
  const timeoutMs = clampProbeTimeoutMs(options.dbPingTimeoutMs);
  const windowMode: RateLimitWindowMode = options.rateLimitWindowMode ?? "sliding";
  const failurePolicy: RateLimitFailurePolicy = options.rateLimitFailurePolicy ?? "fail-closed";
  const startedAt = now();

  const dbOutcome = await runBoundedProbe(timeoutMs, (signal) => pingDatabase(options.db, signal));
  const dbLatencyMs = Math.max(0, Math.round(now() - startedAt));

  if (!dbOutcome.ok) {
    const rateLimitCheck: ReadinessResponse["checks"]["rateLimit"] =
      options.rateLimitStoreMode === "memory"
        ? {
            mode: "memory",
            windowMode,
            failurePolicy,
            status: "ok",
            ready: true,
          }
        : failurePolicy === "fail-open"
          ? {
              mode: "postgres",
              windowMode,
              failurePolicy,
              status: "degraded",
              ready: true,
              reason: "database_unavailable",
            }
          : {
              mode: "postgres",
              windowMode,
              failurePolicy,
              status: "unavailable",
              ready: false,
              reason: "database_unavailable",
            };

    const advisoryLockCheck: ReadinessResponse["checks"]["advisoryLock"] =
      options.advisoryLockMode === "memory"
        ? { mode: "memory", status: "ok", ready: true }
        : {
            mode: "postgres",
            status: "unavailable",
            ready: false,
            reason: "database_unavailable",
          };

    return {
      httpStatus: 503,
      body: {
        status: "not_ready",
        service: "qooqi-api",
        timestamp: new Date(now()).toISOString(),
        checks: {
          database: {
            status: "unavailable",
            ready: false,
            latencyMs: dbLatencyMs,
            reason: dbOutcome.reason,
          },
          rateLimit: rateLimitCheck,
          advisoryLock: advisoryLockCheck,
        },
      },
    };
  }

  const remainingMs = Math.max(1, timeoutMs - dbLatencyMs);

  const probeRateLimit = async (): Promise<ReadinessResponse["checks"]["rateLimit"]> => {
    if (options.rateLimitStoreMode !== "postgres" || !options.checkRateLimitStore) {
      return {
        mode: options.rateLimitStoreMode,
        windowMode,
        failurePolicy,
        status: "ok",
        ready: true,
      };
    }

    const checkStore = options.checkRateLimitStore;
    const outcome = await runBoundedProbe(remainingMs, (signal) => checkStore(signal));
    if (outcome.ok && outcome.value) {
      return {
        mode: "postgres",
        windowMode,
        failurePolicy,
        status: "ok",
        ready: true,
      };
    }
    const reason: "timeout" | "unavailable" = outcome.ok ? "unavailable" : outcome.reason;
    if (failurePolicy === "fail-open") {
      return {
        mode: "postgres",
        windowMode,
        failurePolicy,
        status: "degraded",
        ready: true,
        reason,
      };
    }
    return {
      mode: "postgres",
      windowMode,
      failurePolicy,
      status: "unavailable",
      ready: false,
      reason,
    };
  };

  const probeAdvisoryLock = async (): Promise<ReadinessResponse["checks"]["advisoryLock"]> => {
    if (!options.advisoryLock) {
      return {
        mode: options.advisoryLockMode,
        status: "ok",
        ready: true,
      };
    }

    const lockCoordinator = options.advisoryLock;
    const probeKey = `probe:${randomUUID()}`;
    const lockStart = now();
    const outcome = await runBoundedProbe(remainingMs, async () => {
      const result = await lockCoordinator.withLock(READINESS_LOCK_NAMESPACE, probeKey, () => true);
      return result.acquired;
    });
    const lockLatencyMs = Math.max(0, Math.round(now() - lockStart));

    if (outcome.ok && outcome.value) {
      return {
        mode: options.advisoryLockMode,
        status: "ok",
        ready: true,
        latencyMs: lockLatencyMs,
      };
    }
    return {
      mode: options.advisoryLockMode,
      status: "unavailable",
      ready: false,
      latencyMs: lockLatencyMs,
      reason: outcome.ok ? "unavailable" : outcome.reason,
    };
  };

  const [rateLimitCheck, advisoryLockCheck] = await Promise.all([
    probeRateLimit(),
    probeAdvisoryLock(),
  ]);

  const isReady = rateLimitCheck.ready && advisoryLockCheck.ready;

  return {
    httpStatus: isReady ? 200 : 503,
    body: {
      status: isReady ? "ready" : "not_ready",
      service: "qooqi-api",
      timestamp: new Date(now()).toISOString(),
      checks: {
        database: {
          status: "ok",
          ready: true,
          latencyMs: dbLatencyMs,
        },
        rateLimit: rateLimitCheck,
        advisoryLock: advisoryLockCheck,
      },
    },
  };
}

/** Registers non-breaking `/health`, `/livez`, and `/readyz` routes on a Hono app. */
export function registerHealthReadinessRoutes(app: Hono, options: HealthReadinessOptions): void {
  const livenessHandler = (c: Context) => {
    setProbeSecurityHeaders(c);
    return c.json(buildLivenessResponse(options.now), 200);
  };

  app.get("/health", livenessHandler);
  app.get("/livez", livenessHandler);
  app.get("/readyz", async (c) => {
    setProbeSecurityHeaders(c);
    const { httpStatus, body } = await evaluateReadiness(options);
    return c.json(body, httpStatus);
  });
}

/** Builds a standalone Hono router exposing `/health`, `/livez`, and `/readyz`. */
export function createHealthReadinessRoutes(options: HealthReadinessOptions): Hono {
  const routes = new Hono();
  registerHealthReadinessRoutes(routes, options);
  return routes;
}
