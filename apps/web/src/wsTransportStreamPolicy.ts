import {
  ALTO_ACCESS_ERROR_CODES,
  ORCHESTRATION_STREAM_OVERFLOW_CODE,
  TASKS_UNAVAILABLE_ERROR_CODE,
  WS_CHANNELS,
  type ProjectFileChangeEvent,
  type ProjectWatchFileInput,
  type WsPushChannel,
  type WsPushMessage,
} from "@qooqi/contracts";
import { Cause } from "effect";

import {
  getUnaryRpcCapacityRetryDelayMs,
  MAX_UNARY_RPC_CAPACITY_RETRY_ATTEMPTS,
} from "./lib/expensiveReadRetry";

export type PushListener<C extends WsPushChannel> = (message: WsPushMessage<C>) => void;

export type ProjectFileChangeSubscription = {
  readonly input: ProjectWatchFileInput;
  readonly listeners: Set<(event: ProjectFileChangeEvent) => void>;
};

export function projectFileChangeStreamKey(input: ProjectWatchFileInput): string {
  return `projects.file-change:${input.cwd.length}:${input.cwd}${input.relativePath}`;
}

export const STARTUP_PREFETCH_MAX_HELD_ITEMS = 500;
export const STARTUP_THREAD_PREFETCH_EXPIRY_MS = 10_000;
// Hold the shell snapshot briefly for the thread snapshot right behind it so both hydrate in one React render.
export const STARTUP_PREFETCH_COALESCE_WAIT_MS = 60;

const INITIAL_RECONNECT_RETRY_MS = 100;
const MAX_RECONNECT_RETRY_MS = 5_000;
export const MAX_STREAM_OVERFLOW_RETRIES = 8;

export function getReconnectRetryDelayMs(attempt: number, maxMs = MAX_RECONNECT_RETRY_MS): number {
  const exponent = Math.max(0, Math.min(Math.trunc(attempt), 16));
  return Math.min(INITIAL_RECONNECT_RETRY_MS * 2 ** exponent, maxMs);
}

const STREAM_ADMISSION_ERROR_CODES = new Set([
  "STREAM_DUPLICATE_SUBSCRIPTION",
  "STREAM_CAPACITY_EXCEEDED",
  "THREAD_STREAM_CAPACITY_EXCEEDED",
  "THREAD_SNAPSHOT_NOT_FOUND",
  "WS_NEGOTIATION_REQUIRED",
  "WS_PROTOCOL_INCOMPATIBLE",
  "WS_CAPABILITIES_INCOMPATIBLE",
  // A file watcher failure is scoped to an optional panel; reconnecting every RPC stream cannot repair it.
  "PROJECT_FILE_WATCH_FAILED",
  // Snapshot-fence failures belong to one stream's read model; tearing down the socket interrupts unrelated requests and fixes nothing.
  "ORCHESTRATION_RESNAPSHOT_REQUIRED",
  "ORCHESTRATION_SNAPSHOT_STALLED",
  ORCHESTRATION_STREAM_OVERFLOW_CODE,
  "ORCHESTRATION_PROJECTION_STATE_INCOMPLETE",
  // A server refusing Tasks or QooMate does so for good; reconnecting the socket would only be refused again.
  TASKS_UNAVAILABLE_ERROR_CODE,
  "FEATURE_UNAVAILABLE",
  ...Object.values(ALTO_ACCESS_ERROR_CODES),
]);

const RESNAPSHOT_REQUIRED_ERROR_CODE = "ORCHESTRATION_RESNAPSHOT_REQUIRED";

// Snapshot faults clear only on server-side recovery; the stream must not die (the shell stream has no fallback) nor hammer the server.
const SNAPSHOT_FAULT_ERROR_CODES = new Set([
  "ORCHESTRATION_SNAPSHOT_STALLED",
  "ORCHESTRATION_PROJECTION_STATE_INCOMPLETE",
  RESNAPSHOT_REQUIRED_ERROR_CODE,
]);
export const SNAPSHOT_FAULT_RETRY_MS = 30_000;

export function getSnapshotFaultRetryDelayMs(cause: Cause.Cause<unknown>): number | null {
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const error = reason.error;
    if (!error || typeof error !== "object") continue;
    const code = "code" in error ? error.code : undefined;
    if (typeof code === "string" && SNAPSHOT_FAULT_ERROR_CODES.has(code)) {
      return SNAPSHOT_FAULT_RETRY_MS;
    }
  }
  return null;
}

export function shouldReconnectAfterStreamFailure(cause: Cause.Cause<unknown>): boolean {
  return !cause.reasons.some((reason) => {
    if (!Cause.isFailReason(reason)) return false;
    const error = reason.error;
    if (!error || typeof error !== "object") return false;
    const code = "code" in error ? error.code : undefined;
    return typeof code === "string" && STREAM_ADMISSION_ERROR_CODES.has(code);
  });
}

const RETRYABLE_STREAM_CAPACITY_ERROR_CODES = new Set([
  "STREAM_CAPACITY_EXCEEDED",
  "THREAD_STREAM_CAPACITY_EXCEEDED",
]);
const DEFAULT_STREAM_CAPACITY_RETRY_MS = 1_000;
export const MAX_STREAM_CAPACITY_RETRY_MS = 10_000;
const INITIAL_UNEXPECTED_STREAM_COMPLETION_RETRY_MS = 100;
const MAX_UNEXPECTED_STREAM_COMPLETION_RETRY_MS = 5_000;
export const STABLE_STREAM_LIFETIME_MS = 10_000;
const PROJECT_FILE_WATCH_FAILED_ERROR_CODE = "PROJECT_FILE_WATCH_FAILED";
const INITIAL_PROJECT_FILE_WATCH_RETRY_MS = 500;
const MAX_PROJECT_FILE_WATCH_RETRY_MS = 8_000;
export const MAX_PROJECT_FILE_WATCH_RETRY_ATTEMPTS = 5;

export function getProjectFileWatchRetryDelayMs(
  cause: Cause.Cause<unknown>,
  previousAttempts: number,
): number | null {
  if (previousAttempts >= MAX_PROJECT_FILE_WATCH_RETRY_ATTEMPTS) return null;
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const error = reason.error;
    if (!error || typeof error !== "object") continue;
    const code = "code" in error ? error.code : undefined;
    if (code !== PROJECT_FILE_WATCH_FAILED_ERROR_CODE) continue;
    return Math.min(
      INITIAL_PROJECT_FILE_WATCH_RETRY_MS * 2 ** previousAttempts,
      MAX_PROJECT_FILE_WATCH_RETRY_MS,
    );
  }
  return null;
}

/** The delay heals a dropped subscription without letting an immediately-completing stream spin the renderer's event loop. */
export function getUnexpectedStreamCompletionRetryDelayMs(attempt: number): number {
  const exponent = Math.max(0, Math.min(Math.trunc(attempt) - 1, 16));
  return Math.min(
    INITIAL_UNEXPECTED_STREAM_COMPLETION_RETRY_MS * 2 ** exponent,
    MAX_UNEXPECTED_STREAM_COMPLETION_RETRY_MS,
  );
}

export { getUnaryRpcCapacityRetryDelayMs, MAX_UNARY_RPC_CAPACITY_RETRY_ATTEMPTS };

/** Capacity rejections are retryable admission failures; retry in place rather than dropping the stream or reconnecting the socket. */
export function getStreamCapacityRetryDelayMs(cause: Cause.Cause<unknown>): number | null {
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const error = reason.error;
    if (!error || typeof error !== "object") continue;
    const code = "code" in error ? error.code : undefined;
    if (typeof code !== "string" || !RETRYABLE_STREAM_CAPACITY_ERROR_CODES.has(code)) continue;
    if ("retryable" in error && error.retryable === false) continue;
    const retryAfterMs = "retryAfterMs" in error ? error.retryAfterMs : undefined;
    return typeof retryAfterMs === "number" && retryAfterMs > 0
      ? retryAfterMs
      : DEFAULT_STREAM_CAPACITY_RETRY_MS;
  }
  return null;
}

const RETRYABLE_STREAM_DUPLICATE_ERROR_CODES = new Set([
  "STREAM_DUPLICATE_SUBSCRIPTION",
  "THREAD_STREAM_DUPLICATE_SUBSCRIPTION",
]);
const DEFAULT_STREAM_DUPLICATE_RETRY_MS = 250;
export const MAX_STREAM_DUPLICATE_RETRY_ATTEMPTS = 5;
const THREAD_SNAPSHOT_BOOTSTRAP_ERROR_CODE = "THREAD_SNAPSHOT_NOT_FOUND";
const DEFAULT_THREAD_SNAPSHOT_BOOTSTRAP_RETRY_MS = 100;
const MAX_THREAD_SNAPSHOT_BOOTSTRAP_RETRY_MS = 2_000;
export const MAX_THREAD_SNAPSHOT_BOOTSTRAP_RETRY_ATTEMPTS = 12;

/** A cancel then fast resubscribe races the server-side lease release, so retry in place to let the stale lease drain. */
export function getStreamDuplicateRetryDelayMs(
  cause: Cause.Cause<unknown>,
  previousAttempts: number,
): number | null {
  if (previousAttempts >= MAX_STREAM_DUPLICATE_RETRY_ATTEMPTS) return null;
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const error = reason.error;
    if (!error || typeof error !== "object") continue;
    const code = "code" in error ? error.code : undefined;
    if (typeof code !== "string" || !RETRYABLE_STREAM_DUPLICATE_ERROR_CODES.has(code)) continue;
    const retryAfterMs = "retryAfterMs" in error ? error.retryAfterMs : undefined;
    return typeof retryAfterMs === "number" && retryAfterMs > 0
      ? retryAfterMs
      : DEFAULT_STREAM_DUPLICATE_RETRY_MS;
  }
  return null;
}

/** A visible draft subscribes before thread.create is projected and hits THREAD_SNAPSHOT_NOT_FOUND; retry that race in place. */
export function getThreadSnapshotBootstrapRetryDelayMs(
  cause: Cause.Cause<unknown>,
  previousAttempts: number,
): number | null {
  if (previousAttempts >= MAX_THREAD_SNAPSHOT_BOOTSTRAP_RETRY_ATTEMPTS) return null;
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const error = reason.error;
    if (!error || typeof error !== "object") continue;
    const code = "code" in error ? error.code : undefined;
    if (code !== THREAD_SNAPSHOT_BOOTSTRAP_ERROR_CODE) continue;
    const retryAfterMs = "retryAfterMs" in error ? error.retryAfterMs : undefined;
    return typeof retryAfterMs === "number" && retryAfterMs > 0
      ? retryAfterMs
      : Math.min(
          MAX_THREAD_SNAPSHOT_BOOTSTRAP_RETRY_MS,
          DEFAULT_THREAD_SNAPSHOT_BOOTSTRAP_RETRY_MS * 2 ** previousAttempts,
        );
  }
  return null;
}

const DEFAULT_RESNAPSHOT_RETRY_MS = 250;
export const MAX_RESNAPSHOT_RETRY_ATTEMPTS = 2;

/** Few attempts on purpose: the server escalates a non-advancing fence to non-retryable STALLED on the repeat demand. */
export function getResnapshotRetryDelayMs(
  cause: Cause.Cause<unknown>,
  previousAttempts: number,
): number | null {
  if (previousAttempts >= MAX_RESNAPSHOT_RETRY_ATTEMPTS) return null;
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const error = reason.error;
    if (!error || typeof error !== "object") continue;
    const code = "code" in error ? error.code : undefined;
    if (code !== RESNAPSHOT_REQUIRED_ERROR_CODE) continue;
    if ("retryable" in error && error.retryable === false) continue;
    return DEFAULT_RESNAPSHOT_RETRY_MS;
  }
  return null;
}

export type StreamAdmissionRetry =
  | { readonly kind: "capacity"; readonly attempt: number; readonly delayMs: number }
  | { readonly kind: "duplicate"; readonly attempt: number; readonly delayMs: number }
  | { readonly kind: "thread-bootstrap"; readonly attempt: number; readonly delayMs: number }
  | { readonly kind: "resnapshot"; readonly attempt: number; readonly delayMs: number };

export function resolveStreamAdmissionRetry(
  cause: Cause.Cause<unknown>,
  capacityAttempts: number,
  duplicateAttempts: number,
  threadBootstrapAttempts = 0,
  resnapshotAttempts = 0,
): StreamAdmissionRetry | null {
  const capacityDelayMs = getStreamCapacityRetryDelayMs(cause);
  if (capacityDelayMs !== null) {
    return {
      kind: "capacity",
      attempt: capacityAttempts + 1,
      delayMs: capacityDelayMs,
    };
  }
  const duplicateDelayMs = getStreamDuplicateRetryDelayMs(cause, duplicateAttempts);
  if (duplicateDelayMs !== null) {
    return {
      kind: "duplicate",
      attempt: duplicateAttempts + 1,
      delayMs: duplicateDelayMs,
    };
  }
  const threadBootstrapDelayMs = getThreadSnapshotBootstrapRetryDelayMs(
    cause,
    threadBootstrapAttempts,
  );
  if (threadBootstrapDelayMs !== null) {
    return {
      kind: "thread-bootstrap",
      attempt: threadBootstrapAttempts + 1,
      delayMs: threadBootstrapDelayMs,
    };
  }
  const resnapshotDelayMs = getResnapshotRetryDelayMs(cause, resnapshotAttempts);
  if (resnapshotDelayMs === null) return null;
  return {
    kind: "resnapshot",
    attempt: resnapshotAttempts + 1,
    delayMs: resnapshotDelayMs,
  };
}

export function getStreamFailureCode(cause: Cause.Cause<unknown>): string | null {
  for (const reason of cause.reasons) {
    if (!Cause.isFailReason(reason)) continue;
    const error = reason.error;
    if (!error || typeof error !== "object") continue;
    const code = "code" in error ? error.code : undefined;
    if (typeof code === "string") return code;
  }
  return null;
}

const THREAD_STREAM_KEY_PREFIX = "orchestration.thread:";

export function threadIdFromStreamKey(key: string): string | null {
  return key.startsWith(THREAD_STREAM_KEY_PREFIX)
    ? key.slice(THREAD_STREAM_KEY_PREFIX.length)
    : null;
}

export function threadStreamInputsEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const leftEntries = Object.entries(left);
  if (leftEntries.length !== Object.keys(right).length) return false;
  return leftEntries.every(([key, value]) => (right as Record<string, unknown>)[key] === value);
}

export type WsShellStreamFailure = Omit<WsThreadStreamFailure, "threadId">;

export interface WsThreadStreamFailure {
  readonly threadId: string;
  readonly code: string | null;
  readonly error: Error;
}

export function isServerLifecyclePushChannel(channel: string): boolean {
  return channel === WS_CHANNELS.serverWelcome || channel === WS_CHANNELS.serverMaintenanceUpdated;
}

export function shouldKeepServerLifecycleStream(activeChannels: ReadonlySet<string>): boolean {
  return (
    activeChannels.has(WS_CHANNELS.serverWelcome) ||
    activeChannels.has(WS_CHANNELS.serverMaintenanceUpdated)
  );
}
