// FILE: providerFailoverCoordinator.ts
// Purpose: Coordinates multi-account pool rotation, ordered backup model failover (up to 8),
//          automatic primary recovery, loop prevention, pre-action-only transient safety,
//          secret-free audit emission, and authoritative Stable beta gating.
// Layer: Server provider failover engine

import {
  DEFAULT_MAX_FAILOVER_ATTEMPTS,
  defaultInstanceIdForDriver,
  MAX_BACKUP_MODEL_SELECTIONS,
  MAX_FAILOVER_REASON_MESSAGE_LENGTH,
  PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY,
  ProviderAccountPoolConfig,
  ProviderAccountQuotaSnapshot,
  type BackupModelSelection,
  type FailoverAuditEvent,
  type FailoverCandidateTarget,
  type FailoverDecision,
  type FailoverTriggerKind,
  type FailoverTurnPhase,
  type ProviderDriverKind,
  type ProviderFailoverPolicy,
  type ProviderInstanceId,
  type ThreadId,
  type TurnId,
} from "@qooqi/contracts";
import {
  desktopFlavorFromBundleId,
  isBetaFeatureEnabled as defaultIsBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";
import { Schema } from "effect";

import {
  codexErrorCode,
  codexErrorHttpStatus,
  isCodexUsageLimitError,
} from "../provider/usageLimit.ts";
import { selectPoolAccount } from "./accountPoolScheduler.ts";

export { PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY };

const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_AUDIT_EVENTS = 500;
const DEFAULT_SCOPE_ID = "__default__";
const MAX_TRACKED_SCOPES = 2_048;
const MAX_TRACKED_TARGET_COOLDOWNS = 2_048;
const MAX_TRACKED_SNAPSHOTS = 4_096;
const MAX_ERROR_CAUSE_DEPTH = 8;

const decodePoolConfig = Schema.decodeUnknownSync(ProviderAccountPoolConfig);
const decodeQuotaSnapshot = Schema.decodeUnknownSync(ProviderAccountQuotaSnapshot);

/**
 * Regex patterns matching common bearer tokens, API keys, webhook secrets, and auth fields
 * so raw error strings can never leak credentials into `FailoverDecision` or `FailoverAuditEvent`.
 */
const AUTH_SCHEME_REDACTION_PATTERN = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}\b/gi;
const JWT_REDACTION_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const OPENAI_ANTHROPIC_KEY_REDACTION_PATTERN =
  /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,})\b/g;
const VENDOR_SECRET_REDACTION_PATTERN =
  /\b(?:whsec_[A-Za-z0-9+/=_-]{8,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{16,})\b/g;
const KEY_VALUE_REDACTION_PATTERN =
  /\b(authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|client[_-]?secret|token|secret|password|cookie)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi;

function stripControlChars(value: string): string {
  let firstControl = -1;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      firstControl = index;
      break;
    }
  }
  if (firstControl === -1) {
    return value;
  }
  let out = value.slice(0, firstControl);
  for (let index = firstControl + 1; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code > 0x1f && code !== 0x7f) {
      out += value[index];
    }
  }
  return out;
}

/**
 * Strip control characters and redact secret-like tokens from any reason string before
 * storing or emitting it in a `FailoverDecision` or `FailoverAuditEvent`.
 */
export function sanitizeFailoverReasonMessage(
  raw: string | undefined,
  fallback = "Provider failover decision recorded.",
): string {
  if (typeof raw !== "string" || raw.length === 0) {
    return fallback;
  }
  let sanitized = stripControlChars(raw.replace(/[\r\n\t]+/g, " "));
  sanitized = sanitized.replace(AUTH_SCHEME_REDACTION_PATTERN, "[REDACTED]");
  if (sanitized.includes("eyJ")) {
    sanitized = sanitized.replace(JWT_REDACTION_PATTERN, "[REDACTED]");
  }
  if (sanitized.includes("sk-")) {
    sanitized = sanitized.replace(OPENAI_ANTHROPIC_KEY_REDACTION_PATTERN, "[REDACTED]");
  }
  sanitized = sanitized.replace(VENDOR_SECRET_REDACTION_PATTERN, "[REDACTED]");
  if (sanitized.includes(":") || sanitized.includes("=")) {
    sanitized = sanitized.replace(KEY_VALUE_REDACTION_PATTERN, (_match, keyName?: string) =>
      typeof keyName === "string" && keyName.length > 0 ? `${keyName}=[REDACTED]` : "[REDACTED]",
    );
  }
  sanitized = sanitized.trim();
  if (sanitized.length === 0) {
    return fallback;
  }
  if (sanitized.length > MAX_FAILOVER_REASON_MESSAGE_LENGTH) {
    return `${sanitized.slice(0, MAX_FAILOVER_REASON_MESSAGE_LENGTH - 3).trimEnd()}...`;
  }
  return sanitized;
}

export interface BetaFeatureGateOptions {
  /** Explicit override; when set, takes precedence over desktop flavor resolution. */
  readonly enabled?: boolean | undefined;
  /** Desktop flavor override; defaults to `desktopFlavorFromBundleId(process.env.QOOQI_DESKTOP_BUNDLE_ID)`. */
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Custom beta feature predicate (defaults to `@qooqi/shared/betaFeatures` `isBetaFeatureEnabled`). */
  readonly isBetaFeatureEnabled?:
    | ((feature: string, flavor: QooqiDesktopFlavor | "unknown") => boolean)
    | undefined;
}

export function resolveFailoverDesktopFlavor(
  override?: QooqiDesktopFlavor | "unknown",
): QooqiDesktopFlavor | "unknown" {
  return override ?? desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
}

/**
 * Authoritative beta gate for `providerAccountPools`.
 *
 * Stable (`"production"`) ALWAYS evaluates to `false` unless explicitly overridden via
 * `options.enabled` or a custom `options.isBetaFeatureEnabled` test double, ensuring
 * multi-account pooling and backup model failover remain inert on Stable builds even
 * before Wave 3 adds `"providerAccountPools"` to `BETA_ONLY_FEATURES`.
 */
export function isProviderAccountPoolsEnabled(options?: BetaFeatureGateOptions): boolean {
  if (options?.enabled !== undefined) {
    return options.enabled;
  }
  const desktopFlavor = resolveFailoverDesktopFlavor(options?.desktopFlavor);
  if (options?.isBetaFeatureEnabled !== undefined) {
    return options.isBetaFeatureEnabled(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY, desktopFlavor);
  }
  return defaultIsBetaFeatureEnabled(PROVIDER_ACCOUNT_POOLS_BETA_FEATURE_KEY, desktopFlavor);
}

/** Canonical deterministic candidate key used for loop prevention. */
export function failoverCandidateKey(target: {
  readonly provider: string;
  readonly model: string;
  readonly instanceId: string;
  readonly accountId?: string | undefined;
  readonly accountPoolId?: string | undefined;
}): string {
  return JSON.stringify([
    target.provider,
    target.model,
    target.instanceId,
    target.accountId ?? null,
    target.accountPoolId ?? null,
  ]);
}

function targetCooldownKey(provider: string, model: string, instanceId: string): string {
  return JSON.stringify([provider, model, instanceId]);
}

function parseIsoTimestampMs(value: string | null | undefined): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function minFutureIso(timestampsMs: readonly number[], nowMs: number): string | null {
  let earliest: number | null = null;
  for (const ms of timestampsMs) {
    if (!Number.isFinite(ms) || ms <= nowMs) {
      continue;
    }
    if (earliest === null || ms < earliest) {
      earliest = ms;
    }
  }
  return earliest !== null ? new Date(earliest).toISOString() : null;
}

function isQuotaTrigger(trigger: FailoverTriggerKind): boolean {
  return trigger === "rate_limited" || trigger === "usage_limit" || trigger === "quota_low";
}

function normalizePolicy(policy?: Partial<ProviderFailoverPolicy>): ProviderFailoverPolicy {
  const backups = (policy?.backupModelSelections ?? []).slice(0, MAX_BACKUP_MODEL_SELECTIONS);
  const rawMaxAttempts = policy?.maxFailoverAttempts ?? DEFAULT_MAX_FAILOVER_ATTEMPTS;
  const maxFailoverAttempts = Math.max(
    1,
    Math.min(
      128,
      Number.isFinite(rawMaxAttempts) ? Math.floor(rawMaxAttempts) : DEFAULT_MAX_FAILOVER_ATTEMPTS,
    ),
  );
  return {
    ...(policy?.primaryAccountPoolId !== undefined
      ? { primaryAccountPoolId: policy.primaryAccountPoolId }
      : {}),
    backupModelSelections: backups,
    maxFailoverAttempts,
    autoReturnToPrimary: policy?.autoReturnToPrimary ?? true,
  };
}

export interface PrimaryTargetSelection {
  readonly provider: ProviderDriverKind;
  readonly model: string;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly accountId?: string | undefined;
}

export interface RecordAccountCooldownInput {
  readonly accountId: string;
  readonly cooldownUntil?: string | null | undefined;
  readonly resetAt?: string | null | undefined;
  readonly health?: ProviderAccountQuotaSnapshot["health"] | undefined;
  readonly nowMs?: number | undefined;
}

export interface RecordTargetCooldownInput {
  readonly provider: ProviderDriverKind;
  readonly model: string;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly cooldownUntil: string;
}

export interface SelectTargetInput {
  readonly scopeId?: string | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly turnId?: TurnId | undefined;
  readonly primary: PrimaryTargetSelection;
  readonly policy?: Partial<ProviderFailoverPolicy> | undefined;
  readonly nowMs?: number | undefined;
  readonly quotaOverrides?:
    | ReadonlyMap<string, ProviderAccountQuotaSnapshot>
    | readonly ProviderAccountQuotaSnapshot[]
    | undefined;
}

export interface PlanFailoverInput {
  readonly scopeId?: string | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly turnId?: TurnId | undefined;
  readonly primary: PrimaryTargetSelection;
  readonly current: FailoverCandidateTarget;
  readonly policy?: Partial<ProviderFailoverPolicy> | undefined;
  readonly turnPhase: FailoverTurnPhase;
  readonly trigger: FailoverTriggerKind;
  /** Provider-reported reset/retry timestamp (ISO-8601), if known. */
  readonly resetAt?: string | null | undefined;
  /** Optional raw failure detail (sanitized before entering decision/audit). */
  readonly errorMessage?: string | undefined;
  /** Canonical keys of candidates already tried in this turn (for loop prevention). */
  readonly visitedCandidateKeys?: ReadonlySet<string> | readonly string[] | undefined;
  /** Number of failover transitions already executed in this turn. */
  readonly attemptCount?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly quotaOverrides?:
    | ReadonlyMap<string, ProviderAccountQuotaSnapshot>
    | readonly ProviderAccountQuotaSnapshot[]
    | undefined;
}

export interface ClassifiedFailoverFailure {
  readonly trigger: FailoverTriggerKind;
  readonly resetAt?: string | null | undefined;
  readonly errorMessage?: string | undefined;
}

export interface FailoverAttemptContext {
  /** 1-based execution attempt number across initial try + failover retries. */
  readonly attemptNumber: number;
  /**
   * Call as soon as any side-effecting tool call or workspace mutation begins.
   * Transitions the active attempt irreversibly from `"pre-action"` to `"post-action"`.
   */
  readonly markPostAction: () => void;
  readonly getTurnPhase: () => FailoverTurnPhase;
}

export interface ExecuteWithFailoverInput<T> {
  readonly scopeId?: string | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly turnId?: TurnId | undefined;
  readonly primary: PrimaryTargetSelection;
  readonly policy?: Partial<ProviderFailoverPolicy> | undefined;
  readonly nowMs?: number | undefined;
  readonly quotaOverrides?:
    | ReadonlyMap<string, ProviderAccountQuotaSnapshot>
    | readonly ProviderAccountQuotaSnapshot[]
    | undefined;
  readonly attempt: (
    target: FailoverCandidateTarget,
    context: FailoverAttemptContext,
  ) => Promise<T>;
  readonly classifyError?: ((error: unknown) => ClassifiedFailoverFailure | null) | undefined;
}

export type ExecuteWithFailoverResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly target: FailoverCandidateTarget;
      readonly attempts: number;
      readonly decisions: readonly FailoverDecision[];
    }
  | {
      readonly ok: false;
      readonly error: unknown;
      readonly lastTarget: FailoverCandidateTarget | null;
      readonly finalDecision: FailoverDecision;
      readonly attempts: number;
      readonly decisions: readonly FailoverDecision[];
    };

export interface ProviderFailoverCoordinatorOptions extends BetaFeatureGateOptions {
  /** Initial pools to register (inert on Stable builds). */
  readonly pools?: readonly ProviderAccountPoolConfig[] | undefined;
  /** Initial live quota snapshots. */
  readonly snapshots?: readonly ProviderAccountQuotaSnapshot[] | undefined;
  /** Deterministic clock injection (defaults to `Date.now`). */
  readonly now?: (() => number) | undefined;
  /** Default cooldown duration (ms) for 429/rate-limit failures lacking an explicit `resetAt`. */
  readonly defaultCooldownMs?: number | undefined;
  /** Maximum in-memory audit events retained in the ring buffer (default 500). */
  readonly maxAuditEvents?: number | undefined;
  /** Optional sink invoked synchronously for every emitted secret-free `FailoverAuditEvent`. */
  readonly auditSink?: ((event: FailoverAuditEvent) => void) | undefined;
}

interface ScopeFailoverState {
  activeTarget: FailoverCandidateTarget | null;
  returnToPrimaryAtMs: number | null;
  readonly activeAccountByPool: Map<string, string>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractHttpStatus(error: unknown, depth = 0, seen?: Set<unknown>): number | undefined {
  if (depth > MAX_ERROR_CAUSE_DEPTH || error == null) {
    return undefined;
  }
  const fromCodex = codexErrorHttpStatus(error);
  if (fromCodex !== undefined) {
    return fromCodex;
  }
  const obj = asRecord(error);
  const direct = obj?.httpStatus ?? obj?.status ?? obj?.statusCode;
  if (typeof direct === "number" && Number.isInteger(direct) && direct >= 100 && direct <= 599) {
    return direct;
  }
  const cause = obj?.cause;
  if (cause !== undefined && cause !== error) {
    const nextSeen = seen ?? new Set<unknown>([error]);
    if (!nextSeen.has(cause)) {
      nextSeen.add(cause);
      return extractHttpStatus(cause, depth + 1, nextSeen);
    }
  }
  return undefined;
}

function extractResetAt(error: unknown, depth = 0, seen?: Set<unknown>): string | null | undefined {
  if (depth > MAX_ERROR_CAUSE_DEPTH || error == null) {
    return undefined;
  }
  const obj = asRecord(error);
  const usageLimit = asRecord(obj?.usageLimit);
  if (typeof usageLimit?.resetAt === "string") {
    return usageLimit.resetAt;
  }
  if (typeof obj?.resetAt === "string") {
    return obj.resetAt;
  }
  const cause = obj?.cause;
  if (cause !== undefined && cause !== error) {
    const nextSeen = seen ?? new Set<unknown>([error]);
    if (!nextSeen.has(cause)) {
      nextSeen.add(cause);
      return extractResetAt(cause, depth + 1, nextSeen);
    }
  }
  return undefined;
}

function extractErrorCode(error: unknown, depth = 0, seen?: Set<unknown>): string | undefined {
  if (depth > MAX_ERROR_CAUSE_DEPTH || error == null) {
    return undefined;
  }
  const fromCodex = codexErrorCode(error);
  if (fromCodex !== undefined) {
    return fromCodex;
  }
  const obj = asRecord(error);
  if (typeof obj?.code === "string" && obj.code.trim().length > 0) {
    return obj.code.trim();
  }
  if (typeof obj?.errorCode === "string" && obj.errorCode.trim().length > 0) {
    return obj.errorCode.trim();
  }
  if (typeof obj?.reason === "string" && obj.reason.trim().length > 0) {
    return obj.reason.trim();
  }
  const cause = obj?.cause;
  if (cause !== undefined && cause !== error) {
    const nextSeen = seen ?? new Set<unknown>([error]);
    if (!nextSeen.has(cause)) {
      nextSeen.add(cause);
      return extractErrorCode(cause, depth + 1, nextSeen);
    }
  }
  return undefined;
}

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/**
 * Default failure classifier aligned with Qooqi's provider errors (`usageLimit.ts` and `provider/Errors.ts`).
 * Returns `null` for non-failoverable errors (such as validation failures or user cancellations).
 */
export function classifyProviderFailoverError(error: unknown): ClassifiedFailoverFailure | null {
  const obj = asRecord(error);
  const tag = typeof obj?._tag === "string" ? obj._tag : undefined;
  const code = extractErrorCode(error);
  const httpStatus = extractHttpStatus(error);
  const resetAt = extractResetAt(error);
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof obj?.message === "string"
        ? obj.message
        : typeof obj?.detail === "string"
          ? obj.detail
          : undefined;

  if (isCodexUsageLimitError(code, error)) {
    return {
      trigger: code === "rateLimitExceeded" ? "rate_limited" : "usage_limit",
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(rawMessage !== undefined ? { errorMessage: rawMessage } : {}),
    };
  }

  if (httpStatus === 429 || code === "rate_limited" || code === "rate_limit_exceeded") {
    return {
      trigger: "rate_limited",
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(rawMessage !== undefined ? { errorMessage: rawMessage } : {}),
    };
  }

  if (code === "usage_limit" || code === "usage_limit_exceeded" || code === "quota_exceeded") {
    return {
      trigger: "usage_limit",
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(rawMessage !== undefined ? { errorMessage: rawMessage } : {}),
    };
  }

  if (
    (httpStatus !== undefined && httpStatus >= 500 && httpStatus <= 599) ||
    code === "server_overloaded" ||
    code === "service_unavailable"
  ) {
    return {
      trigger: "transient_5xx",
      ...(rawMessage !== undefined ? { errorMessage: rawMessage } : {}),
    };
  }

  if (
    (tag === "ProviderAdapterProcessError" && obj?.reason === "startup-failed") ||
    code === "startup-failed" ||
    code === "runtime-unavailable"
  ) {
    return {
      trigger: "transient_startup",
      ...(rawMessage !== undefined ? { errorMessage: rawMessage } : {}),
    };
  }

  if (code !== undefined && TRANSIENT_NETWORK_CODES.has(code.toUpperCase())) {
    return {
      trigger: "transient_network",
      ...(rawMessage !== undefined ? { errorMessage: rawMessage } : {}),
    };
  }

  return null;
}

export class ProviderFailoverCoordinator {
  readonly enabled: boolean;
  readonly desktopFlavor: QooqiDesktopFlavor | "unknown";

  private readonly now: () => number;
  private readonly defaultCooldownMs: number;
  private readonly maxAuditEvents: number;
  private readonly auditSink: ((event: FailoverAuditEvent) => void) | undefined;
  private readonly pools = new Map<string, ProviderAccountPoolConfig>();
  private readonly snapshots = new Map<string, ProviderAccountQuotaSnapshot>();
  private readonly targetCooldowns = new Map<string, number>();
  private readonly scopes = new Map<string, ScopeFailoverState>();
  private readonly auditEvents: Array<FailoverAuditEvent | undefined> = [];
  private auditHead = 0;
  private auditCount = 0;
  private auditSequence = 0;

  constructor(options: ProviderFailoverCoordinatorOptions = {}) {
    this.desktopFlavor = resolveFailoverDesktopFlavor(options.desktopFlavor);
    this.enabled = isProviderAccountPoolsEnabled(options);
    this.now = options.now ?? (() => Date.now());
    this.defaultCooldownMs =
      options.defaultCooldownMs !== undefined &&
      Number.isFinite(options.defaultCooldownMs) &&
      options.defaultCooldownMs > 0
        ? Math.floor(options.defaultCooldownMs)
        : DEFAULT_COOLDOWN_MS;
    this.maxAuditEvents =
      options.maxAuditEvents !== undefined &&
      Number.isFinite(options.maxAuditEvents) &&
      options.maxAuditEvents >= 0
        ? Math.floor(options.maxAuditEvents)
        : DEFAULT_MAX_AUDIT_EVENTS;
    this.auditSink = options.auditSink;

    if (options.pools !== undefined) {
      for (const pool of options.pools) {
        const decoded = decodePoolConfig(pool);
        this.pools.set(decoded.poolId, decoded);
      }
    }

    if (options.snapshots !== undefined) {
      for (const snapshot of options.snapshots) {
        const decoded = decodeQuotaSnapshot(snapshot);
        this.snapshots.set(decoded.accountId, decoded);
      }
    }
  }

  upsertPool(config: ProviderAccountPoolConfig): ProviderAccountPoolConfig {
    const decoded = decodePoolConfig(config);
    this.pools.set(decoded.poolId, decoded);
    return decoded;
  }

  removePool(poolId: string): boolean {
    return this.pools.delete(poolId);
  }

  getPool(poolId: string): ProviderAccountPoolConfig | null {
    return this.pools.get(poolId) ?? null;
  }

  listPools(): readonly ProviderAccountPoolConfig[] {
    return Array.from(this.pools.values()).toSorted((left, right) =>
      left.poolId < right.poolId ? -1 : left.poolId > right.poolId ? 1 : 0,
    );
  }

  updateAccountQuota(snapshot: ProviderAccountQuotaSnapshot): void {
    const decoded = decodeQuotaSnapshot(snapshot);
    this.setAccountSnapshot(decoded.accountId, decoded);
  }

  getAccountQuota(accountId: string): ProviderAccountQuotaSnapshot | null {
    return this.snapshots.get(accountId) ?? null;
  }

  recordAccountCooldown(input: RecordAccountCooldownInput): void {
    const nowMs = input.nowMs ?? this.now();
    const existing = this.snapshots.get(input.accountId);
    const explicitCooldownMs = parseIsoTimestampMs(input.cooldownUntil);
    const explicitResetMs = parseIsoTimestampMs(input.resetAt);

    const resolvedCooldownIso =
      explicitCooldownMs !== null && explicitCooldownMs > nowMs
        ? new Date(explicitCooldownMs).toISOString()
        : explicitResetMs !== null && explicitResetMs > nowMs
          ? new Date(explicitResetMs).toISOString()
          : input.cooldownUntil === null
            ? null
            : (existing?.cooldownUntil ?? null);

    const resolvedResetIso =
      explicitResetMs !== null && explicitResetMs > nowMs
        ? new Date(explicitResetMs).toISOString()
        : input.resetAt !== undefined
          ? input.resetAt
          : (existing?.resetAt ?? null);

    const nextSnapshot: ProviderAccountQuotaSnapshot = {
      ...existing,
      accountId: input.accountId,
      health: input.health ?? "rate_limited",
      cooldownUntil: resolvedCooldownIso,
      resetAt: resolvedResetIso,
      observedAt: new Date(nowMs).toISOString(),
    };
    this.setAccountSnapshot(input.accountId, decodeQuotaSnapshot(nextSnapshot));
  }

  recordTargetCooldown(input: RecordTargetCooldownInput): void {
    const cooldownMs = parseIsoTimestampMs(input.cooldownUntil);
    if (cooldownMs === null) {
      return;
    }
    const instanceId = input.instanceId ?? defaultInstanceIdForDriver(input.provider);
    const key = targetCooldownKey(input.provider, input.model, instanceId);
    this.targetCooldowns.delete(key);
    this.targetCooldowns.set(key, cooldownMs);
    if (this.targetCooldowns.size > MAX_TRACKED_TARGET_COOLDOWNS) {
      const nowMs = this.now();
      for (const [candidateKey, expiresAtMs] of this.targetCooldowns) {
        if (expiresAtMs <= nowMs) {
          this.targetCooldowns.delete(candidateKey);
        }
      }
      while (this.targetCooldowns.size > MAX_TRACKED_TARGET_COOLDOWNS) {
        const oldestKey = this.targetCooldowns.keys().next().value;
        if (oldestKey === undefined) break;
        this.targetCooldowns.delete(oldestKey);
      }
    }
  }

  clearScopeState(scopeId: string): void {
    this.scopes.delete(scopeId);
  }

  getAuditEvents(limit?: number): readonly FailoverAuditEvent[] {
    if (this.auditCount === 0) {
      return [];
    }
    const count =
      limit === undefined
        ? this.auditCount
        : Math.min(this.auditCount, Math.max(0, Math.floor(limit)));
    if (count === 0) {
      return [];
    }
    const startOffset = this.auditCount - count;
    const result: FailoverAuditEvent[] = [];
    const capacity = this.maxAuditEvents;
    for (let index = 0; index < count; index += 1) {
      result.push(this.auditEvents[(this.auditHead + startOffset + index) % capacity]!);
    }
    return result;
  }

  /**
   * Select the initial execution target for a turn.
   *
   * - On Stable (`!this.enabled`), persisted pools/backups are inert and the primary target
   *   is always returned without rotation or backup substitution.
   * - When enabled, applies same-provider pool scheduling (`fill-first` / `spread`), automatic
   *   return to primary once cooldown/quota resets, and ordered backup selection if the primary
   *   target/pool is currently exhausted.
   */
  selectTarget(input: SelectTargetInput): FailoverDecision {
    const nowMs = input.nowMs ?? this.now();
    const policy = normalizePolicy(input.policy);
    const scopeId = input.scopeId ?? input.threadId ?? DEFAULT_SCOPE_ID;
    const primaryTarget = this.buildPrimaryTarget(input.primary);

    if (!this.enabled) {
      const hasFailoverConfig =
        policy.primaryAccountPoolId !== undefined || policy.backupModelSelections.length > 0;
      const decision: FailoverDecision = {
        kind: "stay_primary",
        allowed: true,
        switched: false,
        turnPhase: "pre-action",
        trigger: "initial_selection",
        selected: primaryTarget,
        previous: null,
        earliestResetAt: null,
        returnToPrimaryAt: null,
        attemptCount: 0,
        reasonCode: hasFailoverConfig ? "beta_gate_primary_only" : "primary_selected",
        reasonMessage: hasFailoverConfig
          ? "Provider account pools and backup failover are disabled on Stable; keeping primary selection."
          : "Selected primary provider target.",
      };
      this.emitAuditEvent({
        nowMs,
        decision,
        threadId: input.threadId,
        turnId: input.turnId,
        betaGated: hasFailoverConfig,
      });
      return decision;
    }

    const scope = this.getOrCreateScope(scopeId);
    const previousTarget = scope.activeTarget;
    const snapshots = this.mergeSnapshots(input.quotaOverrides);
    const resetCandidatesMs: number[] = [];

    const primaryPool =
      policy.primaryAccountPoolId !== undefined
        ? (this.pools.get(policy.primaryAccountPoolId) ?? null)
        : null;
    const validPrimaryPool =
      primaryPool !== null && primaryPool.provider === input.primary.provider ? primaryPool : null;

    let primaryResetAtIso: string | null = null;

    if (validPrimaryPool !== null) {
      const poolResult = selectPoolAccount({
        pool: validPrimaryPool,
        snapshots,
        nowMs,
        activeAccountId: scope.activeAccountByPool.get(validPrimaryPool.poolId),
        autoReturnToPrimary: policy.autoReturnToPrimary,
      });
      primaryResetAtIso = poolResult.exhausted
        ? poolResult.earliestResetAt
        : (poolResult.primaryResetAt ?? poolResult.earliestResetAt);

      if (poolResult.selected !== null) {
        const selectedTarget: FailoverCandidateTarget = {
          provider: input.primary.provider,
          model: input.primary.model,
          instanceId: poolResult.selected.member.instanceId,
          accountId: poolResult.selected.member.accountId,
          accountPoolId: validPrimaryPool.poolId,
          isPrimary: true,
          backupIndex: null,
        };

        const wasOnBackup = previousTarget !== null && !previousTarget.isPrimary;
        if (wasOnBackup && !policy.autoReturnToPrimary) {
          const retainedBackup = this.evaluateRetainedBackup(
            previousTarget,
            policy,
            snapshots,
            scope,
            nowMs,
          );
          if (retainedBackup !== null) {
            const decision: FailoverDecision = {
              kind: "stay_current",
              allowed: true,
              switched: false,
              turnPhase: "pre-action",
              trigger: "initial_selection",
              selected: retainedBackup,
              previous: previousTarget,
              earliestResetAt: null,
              returnToPrimaryAt: null,
              attemptCount: 0,
              reasonCode: "auto_return_disabled_stay_backup",
              reasonMessage: `Kept active backup "${retainedBackup.provider}/${retainedBackup.model}" because automatic primary return is disabled.`,
            };
            this.emitAuditEvent({
              nowMs,
              decision,
              threadId: input.threadId,
              turnId: input.turnId,
              poolId: retainedBackup.accountPoolId,
              betaGated: false,
            });
            return decision;
          }
        }

        scope.activeTarget = selectedTarget;
        scope.returnToPrimaryAtMs = parseIsoTimestampMs(poolResult.primaryResetAt);
        scope.activeAccountByPool.set(
          validPrimaryPool.poolId,
          poolResult.selected.member.accountId,
        );

        const kind: FailoverDecision["kind"] = wasOnBackup
          ? "return_to_primary"
          : poolResult.returnedToPrimary
            ? "return_to_primary"
            : poolResult.switched
              ? "rotate_account"
              : "stay_primary";

        const decision: FailoverDecision = {
          kind,
          allowed: true,
          switched: wasOnBackup || poolResult.switched,
          turnPhase: "pre-action",
          trigger: wasOnBackup ? "manual_primary_return" : "initial_selection",
          selected: selectedTarget,
          previous: previousTarget,
          earliestResetAt: poolResult.earliestResetAt,
          returnToPrimaryAt: wasOnBackup ? null : poolResult.primaryResetAt,
          attemptCount: 0,
          reasonCode: wasOnBackup ? "primary_recovered" : poolResult.reasonCode,
          reasonMessage: sanitizeFailoverReasonMessage(
            wasOnBackup
              ? `Primary pool "${validPrimaryPool.poolId}" recovered; returned to primary "${selectedTarget.provider}/${selectedTarget.model}" (${selectedTarget.accountId}).`
              : poolResult.reasonMessage,
          ),
        };
        this.emitAuditEvent({
          nowMs,
          decision,
          threadId: input.threadId,
          turnId: input.turnId,
          poolId: validPrimaryPool.poolId,
          strategy: validPrimaryPool.strategy,
          betaGated: false,
        });
        return decision;
      }

      const poolEarliestMs = parseIsoTimestampMs(poolResult.earliestResetAt);
      if (poolEarliestMs !== null) {
        resetCandidatesMs.push(poolEarliestMs);
      }
    } else {
      const primaryBlockedUntilMs = this.getTargetBlockedUntilMs(primaryTarget, snapshots, nowMs);
      if (primaryBlockedUntilMs === null) {
        const wasOnBackup = previousTarget !== null && !previousTarget.isPrimary;
        if (wasOnBackup && !policy.autoReturnToPrimary) {
          const retainedBackup = this.evaluateRetainedBackup(
            previousTarget,
            policy,
            snapshots,
            scope,
            nowMs,
          );
          if (retainedBackup !== null) {
            const decision: FailoverDecision = {
              kind: "stay_current",
              allowed: true,
              switched: false,
              turnPhase: "pre-action",
              trigger: "initial_selection",
              selected: retainedBackup,
              previous: previousTarget,
              earliestResetAt: null,
              returnToPrimaryAt: null,
              attemptCount: 0,
              reasonCode: "auto_return_disabled_stay_backup",
              reasonMessage: `Kept active backup "${retainedBackup.provider}/${retainedBackup.model}" because automatic primary return is disabled.`,
            };
            this.emitAuditEvent({
              nowMs,
              decision,
              threadId: input.threadId,
              turnId: input.turnId,
              poolId: retainedBackup.accountPoolId,
              betaGated: false,
            });
            return decision;
          }
        }

        scope.activeTarget = primaryTarget;
        scope.returnToPrimaryAtMs = null;

        const decision: FailoverDecision = {
          kind: wasOnBackup ? "return_to_primary" : "stay_primary",
          allowed: true,
          switched: wasOnBackup,
          turnPhase: "pre-action",
          trigger: wasOnBackup ? "manual_primary_return" : "initial_selection",
          selected: primaryTarget,
          previous: previousTarget,
          earliestResetAt: null,
          returnToPrimaryAt: null,
          attemptCount: 0,
          reasonCode: wasOnBackup ? "primary_recovered" : "primary_selected",
          reasonMessage: wasOnBackup
            ? `Primary target "${primaryTarget.provider}/${primaryTarget.model}" recovered; returned to primary.`
            : `Selected primary target "${primaryTarget.provider}/${primaryTarget.model}".`,
        };
        this.emitAuditEvent({
          nowMs,
          decision,
          threadId: input.threadId,
          turnId: input.turnId,
          betaGated: false,
        });
        return decision;
      }

      if (primaryBlockedUntilMs > nowMs) {
        resetCandidatesMs.push(primaryBlockedUntilMs);
        primaryResetAtIso = new Date(primaryBlockedUntilMs).toISOString();
      }
    }

    // Primary is exhausted/in cooldown: retain current healthy backup if configured, or pick first eligible backup.
    const primaryKey = failoverCandidateKey(primaryTarget);
    if (previousTarget !== null && !previousTarget.isPrimary) {
      const retainedBackup = this.evaluateRetainedBackup(
        previousTarget,
        policy,
        snapshots,
        scope,
        nowMs,
      );
      if (retainedBackup !== null) {
        scope.activeTarget = retainedBackup;
        scope.returnToPrimaryAtMs = parseIsoTimestampMs(primaryResetAtIso);
        const decision: FailoverDecision = {
          kind: "stay_current",
          allowed: true,
          switched:
            retainedBackup.accountId !== previousTarget.accountId ||
            retainedBackup.instanceId !== previousTarget.instanceId,
          turnPhase: "pre-action",
          trigger: "initial_selection",
          selected: retainedBackup,
          previous: previousTarget,
          earliestResetAt: primaryResetAtIso,
          returnToPrimaryAt: primaryResetAtIso,
          attemptCount: 0,
          reasonCode: "stay_active_backup_while_primary_cooling_down",
          reasonMessage: `Primary target is unavailable; staying on active backup "${retainedBackup.provider}/${retainedBackup.model}".`,
        };
        this.emitAuditEvent({
          nowMs,
          decision,
          threadId: input.threadId,
          turnId: input.turnId,
          poolId: retainedBackup.accountPoolId,
          betaGated: false,
        });
        return decision;
      }
    }

    const visited = new Set<string>([primaryKey]);
    const visitedPoolIndex = this.buildVisitedPoolAccountIndex(visited);
    const backupSearch = this.findNextEligibleBackup({
      backups: policy.backupModelSelections,
      visited,
      visitedPoolIndex,
      snapshots,
      scope,
      nowMs,
      resetCandidatesMs,
    });

    if (backupSearch !== null) {
      scope.activeTarget = backupSearch.candidate;
      scope.returnToPrimaryAtMs = parseIsoTimestampMs(primaryResetAtIso);
      if (
        backupSearch.candidate.accountPoolId !== undefined &&
        backupSearch.candidate.accountId !== undefined
      ) {
        scope.activeAccountByPool.set(
          backupSearch.candidate.accountPoolId,
          backupSearch.candidate.accountId,
        );
      }
      const decision: FailoverDecision = {
        kind: "failover_backup_model",
        allowed: true,
        switched: true,
        turnPhase: "pre-action",
        trigger: "quota_low",
        selected: backupSearch.candidate,
        previous: previousTarget ?? primaryTarget,
        earliestResetAt: primaryResetAtIso,
        returnToPrimaryAt: primaryResetAtIso,
        attemptCount: 1,
        reasonCode: "backup_model_selected",
        reasonMessage: `Primary target unavailable; routed to ordered backup #${(backupSearch.candidate.backupIndex ?? 0) + 1} (${backupSearch.candidate.provider}/${backupSearch.candidate.model}).`,
      };
      this.emitAuditEvent({
        nowMs,
        decision,
        threadId: input.threadId,
        turnId: input.turnId,
        poolId: backupSearch.candidate.accountPoolId ?? validPrimaryPool?.poolId,
        strategy: backupSearch.strategy ?? validPrimaryPool?.strategy,
        betaGated: false,
      });
      return decision;
    }

    const earliestResetAt = minFutureIso(resetCandidatesMs, nowMs);
    const decision: FailoverDecision = {
      kind: "exhausted",
      allowed: false,
      switched: false,
      turnPhase: "pre-action",
      trigger: "quota_low",
      selected: null,
      previous: previousTarget ?? primaryTarget,
      earliestResetAt,
      returnToPrimaryAt: primaryResetAtIso,
      attemptCount: 0,
      reasonCode: "all_candidates_exhausted",
      reasonMessage:
        earliestResetAt !== null
          ? `Primary and all backup candidates are exhausted until ${earliestResetAt}.`
          : "Primary and all backup candidates are unavailable or exhausted.",
    };
    this.emitAuditEvent({
      nowMs,
      decision,
      threadId: input.threadId,
      turnId: input.turnId,
      poolId: validPrimaryPool?.poolId,
      strategy: validPrimaryPool?.strategy,
      betaGated: false,
    });
    return decision;
  }

  /**
   * Plan the next failover transition after a failure on `input.current`.
   *
   * - Authoritatively refuses failover on Stable (`refuse_beta_disabled`).
   * - Records cooldowns and return-to-primary windows on quota/rate-limit failures.
   * - Enforces the `turnPhase` safety invariant: allows failover strictly during `"pre-action"`
   *   and hard-refuses silent switching once `"post-action"` mutations have begun.
   * - Rotates same-provider pooled accounts first, then traverses ordered `backupModelSelections`
   *   (up to 8) with visited-set loop prevention and bounded `maxFailoverAttempts`.
   */
  planFailover(input: PlanFailoverInput): FailoverDecision {
    const nowMs = input.nowMs ?? this.now();
    const policy = normalizePolicy(input.policy);
    const scopeId = input.scopeId ?? input.threadId ?? DEFAULT_SCOPE_ID;
    const attemptCount = Math.max(0, Math.floor(input.attemptCount ?? 0));
    const failureResetMs = parseIsoTimestampMs(input.resetAt);
    const failureResetIso =
      failureResetMs !== null && failureResetMs > nowMs
        ? new Date(failureResetMs).toISOString()
        : null;

    if (!this.enabled) {
      const decision: FailoverDecision = {
        kind: "refuse_beta_disabled",
        allowed: false,
        switched: false,
        turnPhase: input.turnPhase,
        trigger: input.trigger,
        selected: null,
        previous: input.current,
        earliestResetAt: failureResetIso,
        returnToPrimaryAt: input.current.isPrimary ? failureResetIso : null,
        attemptCount,
        reasonCode: "beta_feature_disabled",
        reasonMessage:
          "Provider account pools and backup model failover are disabled on Stable builds.",
      };
      this.emitAuditEvent({
        nowMs,
        decision,
        threadId: input.threadId,
        turnId: input.turnId,
        poolId: input.current.accountPoolId ?? policy.primaryAccountPoolId,
        betaGated: true,
      });
      return decision;
    }

    const scope = this.getOrCreateScope(scopeId);
    const resetCandidatesMs: number[] = [];
    if (failureResetMs !== null && failureResetMs > nowMs) {
      resetCandidatesMs.push(failureResetMs);
    }

    // Record cooldown / rate-limit state immediately so subsequent turns and primary-recovery
    // scheduling observe the exhaustion even if in-turn switching is refused in `post-action`.
    let recordedCooldownIso: string | null = failureResetIso;
    if (input.trigger === "rate_limited" || input.trigger === "usage_limit") {
      const cooldownUntilMs =
        failureResetMs !== null && failureResetMs > nowMs
          ? failureResetMs
          : input.trigger === "rate_limited"
            ? nowMs + this.defaultCooldownMs
            : null;
      recordedCooldownIso =
        cooldownUntilMs !== null ? new Date(cooldownUntilMs).toISOString() : null;
      if (cooldownUntilMs !== null) {
        resetCandidatesMs.push(cooldownUntilMs);
      }

      if (input.current.accountId !== undefined) {
        this.recordAccountCooldown({
          accountId: input.current.accountId,
          cooldownUntil: recordedCooldownIso,
          resetAt: failureResetIso,
          health: "rate_limited",
          nowMs,
        });
      }
      if (input.current.accountPoolId === undefined && recordedCooldownIso !== null) {
        this.recordTargetCooldown({
          provider: input.current.provider,
          model: input.current.model,
          instanceId: input.current.instanceId,
          cooldownUntil: recordedCooldownIso,
        });
      }
      if (input.current.isPrimary && cooldownUntilMs !== null) {
        scope.returnToPrimaryAtMs = cooldownUntilMs;
      }
    } else if (input.trigger === "account_unhealthy" && input.current.accountId !== undefined) {
      const cooldownUntilMs =
        failureResetMs !== null && failureResetMs > nowMs
          ? failureResetMs
          : nowMs + this.defaultCooldownMs;
      recordedCooldownIso = new Date(cooldownUntilMs).toISOString();
      resetCandidatesMs.push(cooldownUntilMs);
      this.recordAccountCooldown({
        accountId: input.current.accountId,
        cooldownUntil: recordedCooldownIso,
        health: "unhealthy",
        nowMs,
      });
    }

    const snapshots = this.mergeSnapshots(input.quotaOverrides);
    const primaryResetAtIso = this.computePrimaryResetAtIso(
      input.primary,
      policy,
      snapshots,
      scope,
      nowMs,
      input.current.isPrimary ? recordedCooldownIso : null,
    );

    // CRITICAL SAFETY INVARIANT: never silently switch account or model once side-effecting
    // actions (`post-action`) have begun in this turn.
    if (input.turnPhase === "post-action") {
      const quotaFailure = isQuotaTrigger(input.trigger);
      const baseMessage = quotaFailure
        ? `Refused silent post-action failover after ${input.trigger}; recorded cooldown${recordedCooldownIso ? ` until ${recordedCooldownIso}` : ""} for next-turn recovery.`
        : `Refused silent post-action failover on ${input.trigger} because side-effecting actions have already begun.`;
      const detailSuffix =
        input.errorMessage !== undefined
          ? ` Detail: ${sanitizeFailoverReasonMessage(input.errorMessage, "")}`
          : "";
      const decision: FailoverDecision = {
        kind: "refuse_post_action",
        allowed: false,
        switched: false,
        turnPhase: "post-action",
        trigger: input.trigger,
        selected: null,
        previous: input.current,
        earliestResetAt: minFutureIso(resetCandidatesMs, nowMs),
        returnToPrimaryAt: primaryResetAtIso,
        attemptCount,
        reasonCode: quotaFailure
          ? "post_action_quota_cooldown_recorded"
          : "post_action_transient_refused",
        reasonMessage: sanitizeFailoverReasonMessage(`${baseMessage}${detailSuffix}`, baseMessage),
      };
      this.emitAuditEvent({
        nowMs,
        decision,
        threadId: input.threadId,
        turnId: input.turnId,
        poolId: input.current.accountPoolId ?? policy.primaryAccountPoolId,
        betaGated: false,
      });
      return decision;
    }

    // Build loop-prevention visited set (always includes `input.current`).
    const visited = new Set<string>(
      input.visitedCandidateKeys instanceof Set
        ? input.visitedCandidateKeys
        : (input.visitedCandidateKeys ?? []),
    );
    visited.add(failoverCandidateKey(input.current));
    const visitedPoolIndex = this.buildVisitedPoolAccountIndex(visited);

    if (attemptCount >= policy.maxFailoverAttempts) {
      this.collectAllPoolAndTargetResets(
        input.primary,
        policy,
        snapshots,
        nowMs,
        resetCandidatesMs,
      );
      const earliestResetAt = minFutureIso(resetCandidatesMs, nowMs);
      const decision: FailoverDecision = {
        kind: "exhausted",
        allowed: false,
        switched: false,
        turnPhase: "pre-action",
        trigger: input.trigger,
        selected: null,
        previous: input.current,
        earliestResetAt,
        returnToPrimaryAt: primaryResetAtIso,
        attemptCount,
        reasonCode: "attempt_cap_reached",
        reasonMessage: `Failover attempt cap (${policy.maxFailoverAttempts}) reached; refusing further retries.`,
      };
      this.emitAuditEvent({
        nowMs,
        decision,
        threadId: input.threadId,
        turnId: input.turnId,
        poolId: input.current.accountPoolId ?? policy.primaryAccountPoolId,
        betaGated: false,
      });
      return decision;
    }

    // Phase 1: Same-provider account pool rotation for the current model/pool.
    const currentPoolId =
      input.current.accountPoolId ??
      (input.current.isPrimary ? policy.primaryAccountPoolId : undefined);
    if (currentPoolId !== undefined) {
      const currentPool = this.pools.get(currentPoolId);
      if (currentPool !== undefined && currentPool.provider === input.current.provider) {
        const excludedAccountIds = this.collectVisitedAccountIdsForPool(
          visitedPoolIndex,
          input.current.provider,
          input.current.model,
          currentPool.poolId,
          input.current.accountId,
        );
        const poolResult = selectPoolAccount({
          pool: currentPool,
          snapshots,
          nowMs,
          activeAccountId: input.current.accountId,
          excludedAccountIds,
          autoReturnToPrimary: false,
        });
        const poolResetMs = parseIsoTimestampMs(poolResult.earliestResetAt);
        if (poolResetMs !== null) {
          resetCandidatesMs.push(poolResetMs);
        }

        if (poolResult.selected !== null) {
          const rotatedTarget: FailoverCandidateTarget = {
            provider: input.current.provider,
            model: input.current.model,
            instanceId: poolResult.selected.member.instanceId,
            accountId: poolResult.selected.member.accountId,
            accountPoolId: currentPool.poolId,
            isPrimary: input.current.isPrimary,
            backupIndex: input.current.backupIndex,
          };
          const rotatedKey = failoverCandidateKey(rotatedTarget);
          if (!visited.has(rotatedKey)) {
            scope.activeTarget = rotatedTarget;
            scope.activeAccountByPool.set(currentPool.poolId, poolResult.selected.member.accountId);
            const nextReturnToPrimary = input.current.isPrimary
              ? (poolResult.primaryResetAt ?? primaryResetAtIso)
              : primaryResetAtIso;
            const decision: FailoverDecision = {
              kind: "rotate_account",
              allowed: true,
              switched: true,
              turnPhase: "pre-action",
              trigger: input.trigger,
              selected: rotatedTarget,
              previous: input.current,
              earliestResetAt: minFutureIso(resetCandidatesMs, nowMs),
              returnToPrimaryAt: nextReturnToPrimary,
              attemptCount: attemptCount + 1,
              reasonCode: "pool_account_rotated",
              reasonMessage: sanitizeFailoverReasonMessage(
                `Rotated pool "${currentPool.poolId}" from "${input.current.accountId ?? "unknown"}" to "${rotatedTarget.accountId}" after ${input.trigger}.`,
              ),
            };
            this.emitAuditEvent({
              nowMs,
              decision,
              threadId: input.threadId,
              turnId: input.turnId,
              poolId: currentPool.poolId,
              strategy: currentPool.strategy,
              betaGated: false,
            });
            return decision;
          }
        }
      }
    }

    // Phase 2: Ordered backupModelSelections traversal (up to 8 entries) with loop prevention.
    const backupSearch = this.findNextEligibleBackup({
      backups: policy.backupModelSelections,
      visited,
      visitedPoolIndex,
      snapshots,
      scope,
      nowMs,
      resetCandidatesMs,
    });

    if (backupSearch !== null) {
      scope.activeTarget = backupSearch.candidate;
      scope.returnToPrimaryAtMs = parseIsoTimestampMs(primaryResetAtIso);
      if (
        backupSearch.candidate.accountPoolId !== undefined &&
        backupSearch.candidate.accountId !== undefined
      ) {
        scope.activeAccountByPool.set(
          backupSearch.candidate.accountPoolId,
          backupSearch.candidate.accountId,
        );
      }
      const backupPosition = (backupSearch.candidate.backupIndex ?? 0) + 1;
      const decision: FailoverDecision = {
        kind: "failover_backup_model",
        allowed: true,
        switched: true,
        turnPhase: "pre-action",
        trigger: input.trigger,
        selected: backupSearch.candidate,
        previous: input.current,
        earliestResetAt: minFutureIso(resetCandidatesMs, nowMs),
        returnToPrimaryAt: primaryResetAtIso,
        attemptCount: attemptCount + 1,
        reasonCode: "backup_model_selected",
        reasonMessage: sanitizeFailoverReasonMessage(
          `Failed over to ordered backup #${backupPosition} (${backupSearch.candidate.provider}/${backupSearch.candidate.model}) after ${input.trigger}.`,
        ),
      };
      this.emitAuditEvent({
        nowMs,
        decision,
        threadId: input.threadId,
        turnId: input.turnId,
        poolId: backupSearch.candidate.accountPoolId ?? policy.primaryAccountPoolId,
        strategy: backupSearch.strategy,
        betaGated: false,
      });
      return decision;
    }

    // All pool accounts and ordered backups exhausted: compute earliest future reset time.
    this.collectAllPoolAndTargetResets(input.primary, policy, snapshots, nowMs, resetCandidatesMs);
    const earliestResetAt = minFutureIso(resetCandidatesMs, nowMs);
    const detailSuffix =
      input.errorMessage !== undefined
        ? ` Last error: ${sanitizeFailoverReasonMessage(input.errorMessage, "")}`
        : "";
    const fallbackMessage =
      earliestResetAt !== null
        ? `All pool accounts and backup models exhausted; earliest reset at ${earliestResetAt}.`
        : "All pool accounts and backup models exhausted.";

    const decision: FailoverDecision = {
      kind: "exhausted",
      allowed: false,
      switched: false,
      turnPhase: "pre-action",
      trigger: input.trigger,
      selected: null,
      previous: input.current,
      earliestResetAt,
      returnToPrimaryAt: primaryResetAtIso,
      attemptCount,
      reasonCode: "all_candidates_exhausted",
      reasonMessage: sanitizeFailoverReasonMessage(
        `${fallbackMessage}${detailSuffix}`,
        fallbackMessage,
      ),
    };
    this.emitAuditEvent({
      nowMs,
      decision,
      threadId: input.threadId,
      turnId: input.turnId,
      poolId: input.current.accountPoolId ?? policy.primaryAccountPoolId,
      betaGated: false,
    });
    return decision;
  }

  /**
   * Execute an async turn operation with automatic pre-action failover across pooled accounts
   * and ordered backup models, strictly respecting `markPostAction()` and Stable beta gating.
   */
  async executeWithFailover<T>(
    input: ExecuteWithFailoverInput<T>,
  ): Promise<ExecuteWithFailoverResult<T>> {
    const classify = input.classifyError ?? classifyProviderFailoverError;
    const decisions: FailoverDecision[] = [];

    const initialDecision = this.selectTarget({
      scopeId: input.scopeId,
      threadId: input.threadId,
      turnId: input.turnId,
      primary: input.primary,
      policy: input.policy,
      nowMs: input.nowMs,
      quotaOverrides: input.quotaOverrides,
    });
    decisions.push(initialDecision);

    if (!initialDecision.allowed || initialDecision.selected === null) {
      return {
        ok: false,
        error: new Error(initialDecision.reasonMessage),
        lastTarget: null,
        finalDecision: initialDecision,
        attempts: 0,
        decisions,
      };
    }

    let currentTarget = initialDecision.selected;
    const visited = new Set<string>([failoverCandidateKey(currentTarget)]);
    let failoverAttempts = initialDecision.attemptCount;
    let executionAttempts = 0;

    while (true) {
      executionAttempts += 1;
      let turnPhase: FailoverTurnPhase = "pre-action";
      const context: FailoverAttemptContext = {
        attemptNumber: executionAttempts,
        markPostAction: () => {
          turnPhase = "post-action";
        },
        getTurnPhase: () => turnPhase,
      };

      try {
        const value = await input.attempt(currentTarget, context);
        return {
          ok: true,
          value,
          target: currentTarget,
          attempts: executionAttempts,
          decisions,
        };
      } catch (error) {
        const activeTurnPhase = context.getTurnPhase();
        const classified = classify(error);
        if (classified === null) {
          const nonRetryableDecision: FailoverDecision = {
            kind: activeTurnPhase === "post-action" ? "refuse_post_action" : "exhausted",
            allowed: false,
            switched: false,
            turnPhase: activeTurnPhase,
            trigger: "account_unhealthy",
            selected: null,
            previous: currentTarget,
            earliestResetAt: null,
            returnToPrimaryAt: null,
            attemptCount: failoverAttempts,
            reasonCode: "non_failoverable_error",
            reasonMessage: sanitizeFailoverReasonMessage(
              error instanceof Error ? error.message : String(error),
              "Execution failed with a non-failoverable error.",
            ),
          };
          decisions.push(nonRetryableDecision);
          return {
            ok: false,
            error,
            lastTarget: currentTarget,
            finalDecision: nonRetryableDecision,
            attempts: executionAttempts,
            decisions,
          };
        }

        const nextDecision = this.planFailover({
          scopeId: input.scopeId,
          threadId: input.threadId,
          turnId: input.turnId,
          primary: input.primary,
          current: currentTarget,
          policy: input.policy,
          turnPhase: activeTurnPhase,
          trigger: classified.trigger,
          resetAt: classified.resetAt,
          errorMessage: classified.errorMessage,
          visitedCandidateKeys: visited,
          attemptCount: failoverAttempts,
          nowMs: input.nowMs,
          quotaOverrides: input.quotaOverrides,
        });
        decisions.push(nextDecision);

        if (!nextDecision.allowed || nextDecision.selected === null) {
          return {
            ok: false,
            error,
            lastTarget: currentTarget,
            finalDecision: nextDecision,
            attempts: executionAttempts,
            decisions,
          };
        }

        currentTarget = nextDecision.selected;
        visited.add(failoverCandidateKey(currentTarget));
        failoverAttempts = nextDecision.attemptCount;
      }
    }
  }

  private buildPrimaryTarget(primary: PrimaryTargetSelection): FailoverCandidateTarget {
    return {
      provider: primary.provider,
      model: primary.model,
      instanceId: primary.instanceId ?? defaultInstanceIdForDriver(primary.provider),
      ...(primary.accountId !== undefined ? { accountId: primary.accountId } : {}),
      isPrimary: true,
      backupIndex: null,
    };
  }

  private getOrCreateScope(scopeId: string): ScopeFailoverState {
    let scope = this.scopes.get(scopeId);
    if (scope !== undefined) {
      this.scopes.delete(scopeId);
      this.scopes.set(scopeId, scope);
      return scope;
    }
    if (this.scopes.size >= MAX_TRACKED_SCOPES) {
      const oldestScopeId = this.scopes.keys().next().value;
      if (oldestScopeId !== undefined) {
        this.scopes.delete(oldestScopeId);
      }
    }
    scope = {
      activeTarget: null,
      returnToPrimaryAtMs: null,
      activeAccountByPool: new Map<string, string>(),
    };
    this.scopes.set(scopeId, scope);
    return scope;
  }

  private setAccountSnapshot(accountId: string, snapshot: ProviderAccountQuotaSnapshot): void {
    this.snapshots.delete(accountId);
    this.snapshots.set(accountId, snapshot);
    if (this.snapshots.size <= MAX_TRACKED_SNAPSHOTS) {
      return;
    }
    const pooledAccounts = new Set<string>();
    for (const pool of this.pools.values()) {
      for (const member of pool.members) {
        pooledAccounts.add(member.accountId);
      }
    }
    for (const candidateId of this.snapshots.keys()) {
      if (this.snapshots.size <= MAX_TRACKED_SNAPSHOTS) {
        return;
      }
      if (!pooledAccounts.has(candidateId)) {
        this.snapshots.delete(candidateId);
      }
    }
    while (this.snapshots.size > MAX_TRACKED_SNAPSHOTS) {
      const oldestId = this.snapshots.keys().next().value;
      if (oldestId === undefined) break;
      this.snapshots.delete(oldestId);
    }
  }

  private mergeSnapshots(
    overrides?:
      | ReadonlyMap<string, ProviderAccountQuotaSnapshot>
      | readonly ProviderAccountQuotaSnapshot[],
  ): ReadonlyMap<string, ProviderAccountQuotaSnapshot> {
    if (overrides === undefined) {
      return this.snapshots;
    }
    const merged = new Map<string, ProviderAccountQuotaSnapshot>(this.snapshots);
    if (overrides instanceof Map) {
      for (const [accountId, snapshot] of overrides) {
        merged.set(accountId, snapshot);
      }
    } else if (Array.isArray(overrides)) {
      for (const snapshot of overrides) {
        merged.set(snapshot.accountId, snapshot);
      }
    } else {
      for (const [accountId, snapshot] of overrides as ReadonlyMap<
        string,
        ProviderAccountQuotaSnapshot
      >) {
        merged.set(accountId, snapshot);
      }
    }
    return merged;
  }

  private getTargetBlockedUntilMs(
    target: {
      readonly provider: string;
      readonly model: string;
      readonly instanceId: string;
      readonly accountId?: string | undefined;
    },
    snapshots: ReadonlyMap<string, ProviderAccountQuotaSnapshot>,
    nowMs: number,
  ): number | null {
    const key = targetCooldownKey(target.provider, target.model, target.instanceId);
    const cooldownMs = this.targetCooldowns.get(key);
    if (cooldownMs !== undefined && cooldownMs > nowMs) {
      return cooldownMs;
    }
    if (cooldownMs !== undefined && cooldownMs <= nowMs) {
      this.targetCooldowns.delete(key);
    }

    if (target.accountId !== undefined) {
      const snapshot = snapshots.get(target.accountId);
      if (snapshot !== undefined) {
        const snapshotCooldown = parseIsoTimestampMs(snapshot.cooldownUntil);
        if (snapshotCooldown !== null && snapshotCooldown > nowMs) {
          return snapshotCooldown;
        }
        if (snapshot.health === "rate_limited") {
          const resetMs = parseIsoTimestampMs(snapshot.resetAt);
          if (resetMs !== null && resetMs > nowMs) {
            return resetMs;
          }
          if (resetMs === null && (snapshotCooldown === null || snapshotCooldown > nowMs)) {
            return Number.POSITIVE_INFINITY;
          }
        }
        if (snapshot.health === "unhealthy" || snapshot.health === "unauthenticated") {
          return Number.POSITIVE_INFINITY;
        }
      }
    }
    return null;
  }

  private evaluateRetainedBackup(
    previous: FailoverCandidateTarget,
    policy: ProviderFailoverPolicy,
    snapshots: ReadonlyMap<string, ProviderAccountQuotaSnapshot>,
    scope: ScopeFailoverState,
    nowMs: number,
  ): FailoverCandidateTarget | null {
    if (previous.backupIndex === null) {
      return null;
    }
    const configuredBackup = policy.backupModelSelections[previous.backupIndex];
    if (
      configuredBackup === undefined ||
      configuredBackup.provider !== previous.provider ||
      configuredBackup.model !== previous.model
    ) {
      return null;
    }
    if (configuredBackup.accountPoolId !== undefined) {
      const backupPool = this.pools.get(configuredBackup.accountPoolId);
      if (backupPool === undefined || backupPool.provider !== configuredBackup.provider) {
        return null;
      }
      const result = selectPoolAccount({
        pool: backupPool,
        snapshots,
        nowMs,
        activeAccountId: previous.accountId ?? scope.activeAccountByPool.get(backupPool.poolId),
        autoReturnToPrimary: policy.autoReturnToPrimary,
      });
      if (result.selected === null) {
        return null;
      }
      scope.activeAccountByPool.set(backupPool.poolId, result.selected.member.accountId);
      return {
        provider: configuredBackup.provider,
        model: configuredBackup.model,
        instanceId: result.selected.member.instanceId,
        accountId: result.selected.member.accountId,
        accountPoolId: backupPool.poolId,
        isPrimary: false,
        backupIndex: previous.backupIndex,
      };
    }

    const blockedMs = this.getTargetBlockedUntilMs(previous, snapshots, nowMs);
    return blockedMs === null ? previous : null;
  }

  private buildVisitedPoolAccountIndex(
    visited: ReadonlySet<string>,
  ): ReadonlyMap<string, ReadonlySet<string>> {
    const index = new Map<string, Set<string>>();
    for (const rawKey of visited) {
      try {
        const parsed: unknown = JSON.parse(rawKey);
        if (
          Array.isArray(parsed) &&
          parsed.length === 5 &&
          typeof parsed[0] === "string" &&
          typeof parsed[1] === "string" &&
          typeof parsed[3] === "string" &&
          typeof parsed[4] === "string"
        ) {
          const bucketKey = `${parsed[0]}\0${parsed[1]}\0${parsed[4]}`;
          let accounts = index.get(bucketKey);
          if (accounts === undefined) {
            accounts = new Set<string>();
            index.set(bucketKey, accounts);
          }
          accounts.add(parsed[3]);
        }
      } catch {
        // Ignore malformed external keys.
      }
    }
    return index;
  }

  private collectVisitedAccountIdsForPool(
    visitedPoolIndex: ReadonlyMap<string, ReadonlySet<string>>,
    provider: string,
    model: string,
    poolId: string,
    currentAccountId?: string,
  ): ReadonlySet<string> | undefined {
    const indexed = visitedPoolIndex.get(`${provider}\0${model}\0${poolId}`);
    if (currentAccountId === undefined) {
      return indexed;
    }
    if (indexed === undefined) {
      return new Set<string>([currentAccountId]);
    }
    if (indexed.has(currentAccountId)) {
      return indexed;
    }
    const excluded = new Set<string>(indexed);
    excluded.add(currentAccountId);
    return excluded;
  }

  private findNextEligibleBackup(input: {
    readonly backups: readonly BackupModelSelection[];
    readonly visited: ReadonlySet<string>;
    readonly visitedPoolIndex: ReadonlyMap<string, ReadonlySet<string>>;
    readonly snapshots: ReadonlyMap<string, ProviderAccountQuotaSnapshot>;
    readonly scope: ScopeFailoverState;
    readonly nowMs: number;
    readonly resetCandidatesMs: number[];
  }): {
    readonly candidate: FailoverCandidateTarget;
    readonly strategy?: ProviderAccountPoolConfig["strategy"] | undefined;
  } | null {
    const maxCount = Math.min(MAX_BACKUP_MODEL_SELECTIONS, input.backups.length);
    for (let index = 0; index < maxCount; index += 1) {
      const backup = input.backups[index]!;

      if (backup.accountPoolId !== undefined) {
        const backupPool = this.pools.get(backup.accountPoolId);
        if (backupPool === undefined || backupPool.provider !== backup.provider) {
          continue;
        }
        const excludedAccountIds = this.collectVisitedAccountIdsForPool(
          input.visitedPoolIndex,
          backup.provider,
          backup.model,
          backupPool.poolId,
        );
        const poolResult = selectPoolAccount({
          pool: backupPool,
          snapshots: input.snapshots,
          nowMs: input.nowMs,
          activeAccountId: input.scope.activeAccountByPool.get(backupPool.poolId),
          excludedAccountIds,
        });
        const poolResetMs = parseIsoTimestampMs(poolResult.earliestResetAt);
        if (poolResetMs !== null) {
          input.resetCandidatesMs.push(poolResetMs);
        }
        if (poolResult.selected === null) {
          continue;
        }
        const candidate: FailoverCandidateTarget = {
          provider: backup.provider,
          model: backup.model,
          instanceId: poolResult.selected.member.instanceId,
          accountId: poolResult.selected.member.accountId,
          accountPoolId: backupPool.poolId,
          isPrimary: false,
          backupIndex: index,
        };
        if (input.visited.has(failoverCandidateKey(candidate))) {
          continue;
        }
        return { candidate, strategy: backupPool.strategy };
      }

      const instanceId = backup.instanceId ?? defaultInstanceIdForDriver(backup.provider);
      const candidate: FailoverCandidateTarget = {
        provider: backup.provider,
        model: backup.model,
        instanceId,
        isPrimary: false,
        backupIndex: index,
      };
      if (input.visited.has(failoverCandidateKey(candidate))) {
        continue;
      }
      const blockedMs = this.getTargetBlockedUntilMs(candidate, input.snapshots, input.nowMs);
      if (blockedMs !== null) {
        if (Number.isFinite(blockedMs)) {
          input.resetCandidatesMs.push(blockedMs);
        }
        continue;
      }
      return { candidate };
    }
    return null;
  }

  private computePrimaryResetAtIso(
    primary: PrimaryTargetSelection,
    policy: ProviderFailoverPolicy,
    snapshots: ReadonlyMap<string, ProviderAccountQuotaSnapshot>,
    scope: ScopeFailoverState,
    nowMs: number,
    fallbackIso: string | null,
  ): string | null {
    if (policy.primaryAccountPoolId !== undefined) {
      const primaryPool = this.pools.get(policy.primaryAccountPoolId);
      if (primaryPool !== undefined && primaryPool.provider === primary.provider) {
        const poolResult = selectPoolAccount({
          pool: primaryPool,
          snapshots,
          nowMs,
        });
        const candidate = poolResult.exhausted
          ? poolResult.earliestResetAt
          : (poolResult.primaryResetAt ?? poolResult.earliestResetAt);
        if (candidate !== null) {
          return candidate;
        }
      }
    }
    const primaryTarget = this.buildPrimaryTarget(primary);
    const blockedMs = this.getTargetBlockedUntilMs(primaryTarget, snapshots, nowMs);
    if (blockedMs !== null && Number.isFinite(blockedMs) && blockedMs > nowMs) {
      return new Date(blockedMs).toISOString();
    }
    if (scope.returnToPrimaryAtMs !== null && scope.returnToPrimaryAtMs > nowMs) {
      return new Date(scope.returnToPrimaryAtMs).toISOString();
    }
    return fallbackIso;
  }

  private collectAllPoolAndTargetResets(
    primary: PrimaryTargetSelection,
    policy: ProviderFailoverPolicy,
    snapshots: ReadonlyMap<string, ProviderAccountQuotaSnapshot>,
    nowMs: number,
    resetCandidatesMs: number[],
  ): void {
    const primaryTarget = this.buildPrimaryTarget(primary);
    const primaryBlocked = this.getTargetBlockedUntilMs(primaryTarget, snapshots, nowMs);
    if (primaryBlocked !== null && Number.isFinite(primaryBlocked)) {
      resetCandidatesMs.push(primaryBlocked);
    }
    if (policy.primaryAccountPoolId !== undefined) {
      const primaryPool = this.pools.get(policy.primaryAccountPoolId);
      if (primaryPool !== undefined) {
        const result = selectPoolAccount({ pool: primaryPool, snapshots, nowMs });
        const resetMs = parseIsoTimestampMs(result.earliestResetAt);
        if (resetMs !== null) {
          resetCandidatesMs.push(resetMs);
        }
      }
    }
    for (const backup of policy.backupModelSelections) {
      if (backup.accountPoolId !== undefined) {
        const backupPool = this.pools.get(backup.accountPoolId);
        if (backupPool !== undefined) {
          const result = selectPoolAccount({ pool: backupPool, snapshots, nowMs });
          const resetMs = parseIsoTimestampMs(result.earliestResetAt);
          if (resetMs !== null) {
            resetCandidatesMs.push(resetMs);
          }
        }
      } else {
        const instanceId = backup.instanceId ?? defaultInstanceIdForDriver(backup.provider);
        const blocked = this.getTargetBlockedUntilMs(
          { provider: backup.provider, model: backup.model, instanceId },
          snapshots,
          nowMs,
        );
        if (blocked !== null && Number.isFinite(blocked)) {
          resetCandidatesMs.push(blocked);
        }
      }
    }
  }

  private emitAuditEvent(input: {
    readonly nowMs: number;
    readonly decision: FailoverDecision;
    readonly threadId?: ThreadId | undefined;
    readonly turnId?: TurnId | undefined;
    readonly poolId?: string | undefined;
    readonly strategy?: ProviderAccountPoolConfig["strategy"] | undefined;
    readonly betaGated: boolean;
  }): void {
    this.auditSequence += 1;
    const event: FailoverAuditEvent = {
      eventId: `failover-${this.auditSequence}`,
      timestamp: new Date(input.nowMs).toISOString(),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      ...(input.poolId !== undefined ? { poolId: input.poolId } : {}),
      ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
      turnPhase: input.decision.turnPhase,
      trigger: input.decision.trigger,
      decisionKind: input.decision.kind,
      ...(input.decision.previous !== undefined ? { fromTarget: input.decision.previous } : {}),
      toTarget: input.decision.selected,
      earliestResetAt: input.decision.earliestResetAt,
      ...(input.decision.returnToPrimaryAt !== undefined
        ? { returnToPrimaryAt: input.decision.returnToPrimaryAt }
        : {}),
      attemptCount: input.decision.attemptCount,
      betaGated: input.betaGated,
      reasonCode: input.decision.reasonCode,
      reasonMessage: sanitizeFailoverReasonMessage(input.decision.reasonMessage),
    };

    if (this.maxAuditEvents > 0) {
      if (this.auditCount < this.maxAuditEvents) {
        this.auditEvents[(this.auditHead + this.auditCount) % this.maxAuditEvents] = event;
        this.auditCount += 1;
      } else {
        this.auditEvents[this.auditHead] = event;
        this.auditHead = (this.auditHead + 1) % this.maxAuditEvents;
      }
    }

    if (this.auditSink !== undefined) {
      try {
        this.auditSink(event);
      } catch {
        // Audit sink failures must never disrupt provider failover routing.
      }
    }
  }
}
