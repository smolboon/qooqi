// FILE: emailDigestSchedule.ts
// Purpose: Opt-in scheduled chat recap email digest on top of `EmailDigestBridge`.
//          One unref'd interval (never pins Node shutdown), one digest in flight at a
//          time (interval ticks and manual triggers share the guard), every tick
//          failure reported and swallowed (never an unhandled rejection), and the
//          interval cleared on `stop()` or scope close. Starts no timer when the bridge
//          is disabled (all Stable builds).
// Layer: Server external channels email digest scheduling
// Exports: EMAIL_DIGEST_SCHEDULE_*, startEmailDigestSchedule, makeScopedEmailDigestSchedule

import { Effect, type Scope } from "effect";

import { MAX_SAFE_TIMEOUT_MS } from "./boundedStructures.ts";
import type { EmailDigestBridgeShape } from "./emailDigestBridge.ts";

/** Floor for the digest cadence so a misconfiguration cannot turn into a mail flood. */
export const EMAIL_DIGEST_SCHEDULE_MIN_INTERVAL_MS = 60_000;
export const EMAIL_DIGEST_SCHEDULE_DEFAULT_INTERVAL_MS = 24 * 60 * 60_000;
/** Ceiling matching Node's 32-bit timer max so oversized intervals cannot wrap to 1ms. */
export const EMAIL_DIGEST_SCHEDULE_MAX_INTERVAL_MS = MAX_SAFE_TIMEOUT_MS;

export type EmailDigestScheduleInput = Parameters<
  EmailDigestBridgeShape["sendChatRecapServiceDigest"]
>[0];

export interface EmailDigestScheduleContext {
  readonly reason: "interval" | "manual";
  readonly nowMs: number;
  /** When the last digest was accepted by the transport; lets callers send only newer recaps. */
  readonly lastSuccessAtMs: number | null;
}

export interface EmailDigestScheduleTimers {
  readonly setInterval: (callback: () => void, intervalMs: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
}

export interface EmailDigestScheduleOptions {
  readonly intervalMs?: number | undefined;
  /** Builds the next digest request; `null`/`undefined` skips this tick. */
  readonly buildInput: (
    context: EmailDigestScheduleContext,
  ) =>
    | EmailDigestScheduleInput
    | null
    | undefined
    | Promise<EmailDigestScheduleInput | null | undefined>;
  /** Receives tick failures (already swallowed). Must not throw; a throw is ignored. */
  readonly onTickError?: ((error: unknown) => void) | undefined;
  readonly now?: (() => number) | undefined;
  readonly timers?: EmailDigestScheduleTimers | undefined;
}

export type EmailDigestScheduleTickOutcome =
  | {
      readonly kind: "sent";
      readonly messageId: string;
      readonly recapCount: number;
    }
  | {
      readonly kind: "skipped";
      readonly reason: "disabled" | "stopped" | "in_flight" | "no_input" | "no_recaps";
    }
  | { readonly kind: "failed" };

export interface EmailDigestScheduleStatus {
  readonly active: boolean;
  readonly intervalMs: number;
  readonly ticks: number;
  readonly sent: number;
  readonly failures: number;
  readonly skippedOverlaps: number;
  readonly inFlight: boolean;
  readonly lastRunAt: string | null;
  readonly lastSuccessAt: string | null;
}

export interface EmailDigestScheduleHandle {
  readonly isActive: () => boolean;
  /** Sends a digest now unless one is already in flight. Never rejects. */
  readonly trigger: () => Promise<EmailDigestScheduleTickOutcome>;
  /** Clears the interval. Idempotent; an in-flight digest finishes but nothing new starts. */
  readonly stop: () => void;
  readonly getStatus: () => EmailDigestScheduleStatus;
}

const defaultTimers: EmailDigestScheduleTimers = {
  setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export function resolveEmailDigestScheduleIntervalMs(intervalMs: number | undefined): number {
  if (intervalMs === undefined || !Number.isFinite(intervalMs)) {
    return EMAIL_DIGEST_SCHEDULE_DEFAULT_INTERVAL_MS;
  }
  return Math.min(
    EMAIL_DIGEST_SCHEDULE_MAX_INTERVAL_MS,
    Math.max(EMAIL_DIGEST_SCHEDULE_MIN_INTERVAL_MS, Math.floor(intervalMs)),
  );
}

export function startEmailDigestSchedule(
  bridge: Pick<EmailDigestBridgeShape, "enabled" | "sendChatRecapServiceDigest">,
  options: EmailDigestScheduleOptions,
): EmailDigestScheduleHandle {
  const intervalMs = resolveEmailDigestScheduleIntervalMs(options.intervalMs);
  const now = options.now ?? (() => Date.now());
  const timers = options.timers ?? defaultTimers;
  const enabled = bridge.enabled === true;

  let stopped = !enabled;
  let inFlight = false;
  let ticks = 0;
  let sent = 0;
  let failures = 0;
  let skippedOverlaps = 0;
  let lastRunAtMs: number | null = null;
  let lastSuccessAtMs: number | null = null;

  const report = (error: unknown) => {
    try {
      options.onTickError?.(error);
    } catch {
      // A failing reporter must not turn a swallowed tick failure into a crash.
    }
  };

  const run = async (
    reason: EmailDigestScheduleContext["reason"],
  ): Promise<EmailDigestScheduleTickOutcome> => {
    if (!enabled) return { kind: "skipped", reason: "disabled" };
    if (stopped) return { kind: "skipped", reason: "stopped" };
    if (inFlight) {
      skippedOverlaps += 1;
      return { kind: "skipped", reason: "in_flight" };
    }
    inFlight = true;
    ticks += 1;
    lastRunAtMs = now();
    try {
      const input = await options.buildInput({
        reason,
        nowMs: lastRunAtMs,
        lastSuccessAtMs,
      });
      if (stopped) return { kind: "skipped", reason: "stopped" };
      if (input === null || input === undefined) return { kind: "skipped", reason: "no_input" };
      const result = await Effect.runPromise(bridge.sendChatRecapServiceDigest(input));
      if (result === null) return { kind: "skipped", reason: "no_recaps" };
      sent += 1;
      lastSuccessAtMs = now();
      return {
        kind: "sent",
        messageId: result.digest.messageId,
        recapCount: result.digest.recapIds.length,
      };
    } catch (error) {
      failures += 1;
      report(error);
      return { kind: "failed" };
    } finally {
      inFlight = false;
    }
  };

  // Disabled bridges (every Stable build) never allocate a timer.
  let timer: unknown = null;
  if (enabled) {
    timer = timers.setInterval(() => {
      void run("interval");
    }, intervalMs);
    (timer as { unref?: () => void } | null)?.unref?.();
  }

  const stop = () => {
    stopped = true;
    if (timer !== null) {
      const handle = timer;
      timer = null;
      timers.clearInterval(handle);
    }
  };

  return {
    isActive: () => timer !== null && !stopped,
    trigger: () => run("manual"),
    stop,
    getStatus: () => ({
      active: timer !== null && !stopped,
      intervalMs,
      ticks,
      sent,
      failures,
      skippedOverlaps,
      inFlight,
      lastRunAt: lastRunAtMs === null ? null : new Date(lastRunAtMs).toISOString(),
      lastSuccessAt: lastSuccessAtMs === null ? null : new Date(lastSuccessAtMs).toISOString(),
    }),
  };
}

/** Scoped variant: the interval is cleared when the owning scope closes. */
export const makeScopedEmailDigestSchedule = (
  bridge: Pick<EmailDigestBridgeShape, "enabled" | "sendChatRecapServiceDigest">,
  options: EmailDigestScheduleOptions,
): Effect.Effect<EmailDigestScheduleHandle, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => startEmailDigestSchedule(bridge, options)),
    (handle) => Effect.sync(() => handle.stop()),
  );
