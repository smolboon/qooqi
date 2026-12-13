// FILE: check-release-health.ts
// Purpose: Remote-only 72h post-release diagnostics health gate returning a
//          deterministic promote / hold / rollback verdict and JSON summary.
//          Hard-rejects Stable ("production"/"stable") and retired Beta inputs
//          to uphold AGENTS.md's Remote-only release diagnostics invariant.
// Layer: Release operations CLI & library (zero runtime dependencies).
// Usage: node scripts/check-release-health.ts --input <snapshot.json|-> [--json] [--output <path>]

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { RETIRED_BETA_RELEASE_ERROR } from "./lib/release-update-policy.ts";

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export type ReleaseHealthVerdict = "promote" | "hold" | "rollback";

export type ReleaseHealthReasonCode =
  | "soak_incomplete"
  | "insufficient_session_samples"
  | "insufficient_updater_samples"
  | "crash_free_rate_below_promote_threshold"
  | "updater_failure_rate_above_promote_threshold"
  | "crash_free_rate_below_rollback_threshold"
  | "updater_failure_rate_above_rollback_threshold";

export interface ReleaseHealthReason {
  readonly severity: "hold" | "rollback";
  readonly code: ReleaseHealthReasonCode;
  readonly message: string;
}

export interface RemoteReleaseHealthSnapshot {
  readonly flavor: string;
  readonly version: string;
  readonly releasedAt?: string;
  readonly evaluatedAt?: string;
  readonly soakHours?: number;
  readonly sessions: {
    readonly total: number;
    readonly crashed: number;
  };
  readonly updater: {
    readonly attempts: number;
    readonly failures: number;
  };
  readonly distinctInstallations?: number;
}

export interface ReleaseHealthThresholds {
  readonly minSoakHours: number;
  readonly minSessions: number;
  readonly minUpdaterAttempts: number;
  readonly minCrashFreeSessionRate: number;
  readonly rollbackCrashFreeSessionRate: number;
  readonly maxUpdaterFailureRate: number;
  readonly rollbackUpdaterFailureRate: number;
  readonly minRollbackSessions: number;
  readonly minRollbackUpdaterAttempts: number;
}

export const DEFAULT_RELEASE_HEALTH_THRESHOLDS: ReleaseHealthThresholds = {
  minSoakHours: 72,
  minSessions: 200,
  minUpdaterAttempts: 25,
  minCrashFreeSessionRate: 0.995,
  rollbackCrashFreeSessionRate: 0.98,
  maxUpdaterFailureRate: 0.02,
  rollbackUpdaterFailureRate: 0.05,
  minRollbackSessions: 20,
  minRollbackUpdaterAttempts: 10,
};

export interface ReleaseHealthEvaluation {
  readonly schemaVersion: 1;
  readonly verdict: ReleaseHealthVerdict;
  readonly flavor: "remote";
  readonly version: string;
  readonly tag: string;
  readonly soakHours: number;
  readonly metrics: {
    readonly totalSessions: number;
    readonly crashedSessions: number;
    readonly crashFreeSessionRate: number | null;
    readonly updaterAttempts: number;
    readonly updaterFailures: number;
    readonly updaterFailureRate: number | null;
    readonly distinctInstallations: number | null;
  };
  readonly thresholds: ReleaseHealthThresholds;
  readonly reasons: readonly ReleaseHealthReason[];
  readonly recommendedStagingAction: "advance_rollout" | "keep_current_stage" | "halt_to_zero";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonNegativeInteger(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${fieldName}: expected a non-negative integer.`);
  }
  return value;
}

function assertFiniteRate(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Invalid ${fieldName}: expected a finite number between 0 and 1.`);
  }
  return value;
}

function assertPositiveFiniteNumber(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${fieldName}: expected a positive finite number.`);
  }
  return value;
}

/**
 * Enforces the AGENTS.md release diagnostics boundary:
 * - Only Qooqi Remote (`flavor === "remote"` and `-remote.` prerelease tag) may
 *   be evaluated via release diagnostics.
 * - Stable (`"production"` / `"stable"`, or bare `vX.Y.Z` versions) is hard-rejected.
 * - Retired Beta (`"beta"` flavor or `vX.Y.Z-beta.N` tags) is hard-rejected.
 */
export function assertRemoteDiagnosticsTarget(
  rawFlavor: unknown,
  rawVersion: unknown,
): { readonly flavor: "remote"; readonly version: string; readonly tag: string } {
  if (typeof rawFlavor !== "string" || rawFlavor.trim().length === 0) {
    throw new Error("Release health snapshot is missing a non-empty 'flavor' field.");
  }
  const normalizedFlavor = rawFlavor.trim().toLowerCase();

  if (normalizedFlavor === "production" || normalizedFlavor === "stable") {
    throw new Error(
      `Release diagnostics health gate rejected flavor '${rawFlavor}': Qooqi Stable ("production") never sends release diagnostics; only Qooqi Remote ("remote") is eligible.`,
    );
  }
  if (normalizedFlavor === "beta") {
    throw new Error(RETIRED_BETA_RELEASE_ERROR);
  }
  if (normalizedFlavor !== "remote") {
    throw new Error(
      `Release diagnostics health gate rejected unsupported flavor '${rawFlavor}': only Qooqi Remote ("remote") sends release diagnostics.`,
    );
  }

  if (typeof rawVersion !== "string" || rawVersion.trim().length === 0) {
    throw new Error("Release health snapshot is missing a non-empty 'version' field.");
  }
  const trimmedVersion = rawVersion.trim();
  const normalizedVersion = trimmedVersion.startsWith("v")
    ? trimmedVersion.slice(1)
    : trimmedVersion;
  const match = SEMVER_PATTERN.exec(normalizedVersion);
  if (!match) {
    throw new Error(`Invalid release version '${rawVersion}': expected semver (vX.Y.Z-remote.N).`);
  }

  const prerelease = match[4];
  const prereleaseId = prerelease?.split(".")[0]?.toLowerCase() ?? null;
  if (prereleaseId === "beta") {
    throw new Error(RETIRED_BETA_RELEASE_ERROR);
  }
  if (prereleaseId === null) {
    throw new Error(
      `Release diagnostics health gate rejected Stable version '${rawVersion}': Stable releases never send release diagnostics; expected a Qooqi Remote version (vX.Y.Z-remote.N).`,
    );
  }
  if (prereleaseId !== "remote") {
    throw new Error(
      `Release diagnostics health gate rejected non-Remote version '${rawVersion}': expected a Qooqi Remote prerelease identifier (-remote.N).`,
    );
  }

  return {
    flavor: "remote",
    version: normalizedVersion,
    tag: `v${normalizedVersion}`,
  };
}

export function validateReleaseHealthThresholds(
  overrides?: Partial<ReleaseHealthThresholds>,
): ReleaseHealthThresholds {
  const merged: ReleaseHealthThresholds = {
    ...DEFAULT_RELEASE_HEALTH_THRESHOLDS,
    ...overrides,
  };

  assertPositiveFiniteNumber(merged.minSoakHours, "minSoakHours");
  assertNonNegativeInteger(merged.minSessions, "minSessions");
  assertNonNegativeInteger(merged.minUpdaterAttempts, "minUpdaterAttempts");
  assertNonNegativeInteger(merged.minRollbackSessions, "minRollbackSessions");
  assertNonNegativeInteger(merged.minRollbackUpdaterAttempts, "minRollbackUpdaterAttempts");

  if (merged.minSessions < 1) {
    throw new Error("Invalid minSessions: must be at least 1.");
  }
  if (merged.minRollbackSessions < 1) {
    throw new Error("Invalid minRollbackSessions: must be at least 1.");
  }
  if (merged.minRollbackUpdaterAttempts < 1) {
    throw new Error("Invalid minRollbackUpdaterAttempts: must be at least 1.");
  }

  assertFiniteRate(merged.minCrashFreeSessionRate, "minCrashFreeSessionRate");
  assertFiniteRate(merged.rollbackCrashFreeSessionRate, "rollbackCrashFreeSessionRate");
  assertFiniteRate(merged.maxUpdaterFailureRate, "maxUpdaterFailureRate");
  assertFiniteRate(merged.rollbackUpdaterFailureRate, "rollbackUpdaterFailureRate");

  if (merged.rollbackCrashFreeSessionRate > merged.minCrashFreeSessionRate) {
    throw new Error(
      "Invalid thresholds: rollbackCrashFreeSessionRate must be <= minCrashFreeSessionRate.",
    );
  }
  if (merged.maxUpdaterFailureRate > merged.rollbackUpdaterFailureRate) {
    throw new Error(
      "Invalid thresholds: maxUpdaterFailureRate must be <= rollbackUpdaterFailureRate.",
    );
  }

  return merged;
}

function resolveSoakHours(snapshot: Record<string, unknown>, nowMs: number): number {
  if (snapshot.soakHours !== undefined) {
    if (
      typeof snapshot.soakHours !== "number" ||
      !Number.isFinite(snapshot.soakHours) ||
      snapshot.soakHours < 0
    ) {
      throw new Error("Invalid soakHours: expected a finite non-negative number.");
    }
    return snapshot.soakHours;
  }

  if (typeof snapshot.releasedAt !== "string" || snapshot.releasedAt.trim().length === 0) {
    throw new Error("Release health snapshot must specify either 'soakHours' or 'releasedAt'.");
  }
  const releasedMs = Date.parse(snapshot.releasedAt);
  if (!Number.isFinite(releasedMs)) {
    throw new Error(`Invalid releasedAt timestamp: '${snapshot.releasedAt}'.`);
  }

  let evaluatedMs = nowMs;
  if (snapshot.evaluatedAt !== undefined) {
    if (typeof snapshot.evaluatedAt !== "string" || snapshot.evaluatedAt.trim().length === 0) {
      throw new Error("Invalid evaluatedAt timestamp: expected a non-empty ISO-8601 string.");
    }
    evaluatedMs = Date.parse(snapshot.evaluatedAt);
    if (!Number.isFinite(evaluatedMs)) {
      throw new Error(`Invalid evaluatedAt timestamp: '${snapshot.evaluatedAt}'.`);
    }
  }

  if (evaluatedMs < releasedMs) {
    throw new Error("Invalid soak window: evaluatedAt must not precede releasedAt.");
  }

  return (evaluatedMs - releasedMs) / 3_600_000;
}

function roundRate(rate: number): number {
  return Math.round(rate * 1_000_000) / 1_000_000;
}

function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}

export interface EvaluateReleaseHealthOptions {
  readonly thresholds?: Partial<ReleaseHealthThresholds>;
  readonly nowMs?: number;
}

/**
 * Evaluates a structured Qooqi Remote diagnostics snapshot and returns a
 * deterministic verdict (`promote` | `hold` | `rollback`) with structured reasons.
 */
export function evaluateReleaseHealth(
  rawSnapshot: unknown,
  options?: EvaluateReleaseHealthOptions,
): ReleaseHealthEvaluation {
  if (!isPlainRecord(rawSnapshot)) {
    throw new Error("Release health snapshot must be a JSON object.");
  }

  const target = assertRemoteDiagnosticsTarget(rawSnapshot.flavor, rawSnapshot.version);
  const thresholds = validateReleaseHealthThresholds(options?.thresholds);
  const nowMs = options?.nowMs ?? Date.now();
  const soakHours = Math.round(resolveSoakHours(rawSnapshot, nowMs) * 1000) / 1000;

  if (!isPlainRecord(rawSnapshot.sessions)) {
    throw new Error("Release health snapshot is missing required 'sessions' object.");
  }
  const totalSessions = assertNonNegativeInteger(rawSnapshot.sessions.total, "sessions.total");
  const crashedSessions = assertNonNegativeInteger(
    rawSnapshot.sessions.crashed,
    "sessions.crashed",
  );
  if (crashedSessions > totalSessions) {
    throw new Error("Invalid sessions metrics: sessions.crashed cannot exceed sessions.total.");
  }

  if (!isPlainRecord(rawSnapshot.updater)) {
    throw new Error("Release health snapshot is missing required 'updater' object.");
  }
  const updaterAttempts = assertNonNegativeInteger(
    rawSnapshot.updater.attempts,
    "updater.attempts",
  );
  const updaterFailures = assertNonNegativeInteger(
    rawSnapshot.updater.failures,
    "updater.failures",
  );
  if (updaterFailures > updaterAttempts) {
    throw new Error("Invalid updater metrics: updater.failures cannot exceed updater.attempts.");
  }

  let distinctInstallations: number | null = null;
  if (rawSnapshot.distinctInstallations !== undefined) {
    distinctInstallations = assertNonNegativeInteger(
      rawSnapshot.distinctInstallations,
      "distinctInstallations",
    );
  }

  const crashFreeSessionRate =
    totalSessions > 0 ? roundRate((totalSessions - crashedSessions) / totalSessions) : null;
  const updaterFailureRate =
    updaterAttempts > 0 ? roundRate(updaterFailures / updaterAttempts) : null;

  const reasons: ReleaseHealthReason[] = [];

  // 1. Severe regression checks (rollback takes priority even before 72h soak finishes).
  if (
    totalSessions >= thresholds.minRollbackSessions &&
    crashFreeSessionRate !== null &&
    crashFreeSessionRate < thresholds.rollbackCrashFreeSessionRate
  ) {
    reasons.push({
      severity: "rollback",
      code: "crash_free_rate_below_rollback_threshold",
      message: `Crash-free session rate ${formatPercent(crashFreeSessionRate)} (${totalSessions - crashedSessions}/${totalSessions}) is below rollback threshold ${formatPercent(thresholds.rollbackCrashFreeSessionRate)}.`,
    });
  }

  if (
    updaterAttempts >= thresholds.minRollbackUpdaterAttempts &&
    updaterFailureRate !== null &&
    updaterFailureRate > thresholds.rollbackUpdaterFailureRate
  ) {
    reasons.push({
      severity: "rollback",
      code: "updater_failure_rate_above_rollback_threshold",
      message: `Updater failure rate ${formatPercent(updaterFailureRate)} (${updaterFailures}/${updaterAttempts}) exceeds rollback threshold ${formatPercent(thresholds.rollbackUpdaterFailureRate)}.`,
    });
  }

  // 2. Soak duration, sample floor, and promotion threshold checks.
  if (soakHours < thresholds.minSoakHours) {
    reasons.push({
      severity: "hold",
      code: "soak_incomplete",
      message: `Soak duration ${soakHours.toFixed(2)}h is below required ${thresholds.minSoakHours}h minimum.`,
    });
  }

  if (totalSessions < thresholds.minSessions) {
    reasons.push({
      severity: "hold",
      code: "insufficient_session_samples",
      message: `Observed sessions (${totalSessions}) is below minimum sample floor (${thresholds.minSessions}).`,
    });
  }

  if (updaterAttempts < thresholds.minUpdaterAttempts) {
    reasons.push({
      severity: "hold",
      code: "insufficient_updater_samples",
      message: `Observed updater attempts (${updaterAttempts}) is below minimum sample floor (${thresholds.minUpdaterAttempts}).`,
    });
  }

  const hasCrashRollback = reasons.some(
    (reason) => reason.code === "crash_free_rate_below_rollback_threshold",
  );
  if (
    !hasCrashRollback &&
    crashFreeSessionRate !== null &&
    crashFreeSessionRate < thresholds.minCrashFreeSessionRate
  ) {
    reasons.push({
      severity: "hold",
      code: "crash_free_rate_below_promote_threshold",
      message: `Crash-free session rate ${formatPercent(crashFreeSessionRate)} is below promotion threshold ${formatPercent(thresholds.minCrashFreeSessionRate)}.`,
    });
  }

  const hasUpdaterRollback = reasons.some(
    (reason) => reason.code === "updater_failure_rate_above_rollback_threshold",
  );
  if (
    !hasUpdaterRollback &&
    updaterFailureRate !== null &&
    updaterFailureRate > thresholds.maxUpdaterFailureRate
  ) {
    reasons.push({
      severity: "hold",
      code: "updater_failure_rate_above_promote_threshold",
      message: `Updater failure rate ${formatPercent(updaterFailureRate)} exceeds promotion threshold ${formatPercent(thresholds.maxUpdaterFailureRate)}.`,
    });
  }

  const hasRollback = reasons.some((reason) => reason.severity === "rollback");
  const verdict: ReleaseHealthVerdict = hasRollback
    ? "rollback"
    : reasons.length > 0
      ? "hold"
      : "promote";

  const recommendedStagingAction =
    verdict === "rollback"
      ? "halt_to_zero"
      : verdict === "hold"
        ? "keep_current_stage"
        : "advance_rollout";

  return {
    schemaVersion: 1,
    verdict,
    flavor: target.flavor,
    version: target.version,
    tag: target.tag,
    soakHours,
    metrics: {
      totalSessions,
      crashedSessions,
      crashFreeSessionRate,
      updaterAttempts,
      updaterFailures,
      updaterFailureRate,
      distinctInstallations,
    },
    thresholds,
    reasons,
    recommendedStagingAction,
  };
}

export function exitCodeForVerdict(verdict: ReleaseHealthVerdict): number {
  switch (verdict) {
    case "promote":
      return 0;
    case "hold":
      return 2;
    case "rollback":
      return 3;
  }
}

interface ParsedCliArgs {
  readonly inputPath?: string;
  readonly outputPath?: string;
  readonly json: boolean;
  readonly help: boolean;
  readonly thresholdOverrides: Partial<ReleaseHealthThresholds>;
}

function parseNumericFlag(flag: string, value: string | undefined): number {
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`Missing value for ${flag}.`);
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid numeric value for ${flag}: '${value}'.`);
  }
  return parsed;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let inputPath: string | undefined;
  let outputPath: string | undefined;
  let json = false;
  let help = false;
  const thresholdOverrides: Record<string, number> = {};

  const numericFlagMap: Readonly<Record<string, keyof ReleaseHealthThresholds>> = {
    "--min-soak-hours": "minSoakHours",
    "--min-sessions": "minSessions",
    "--min-updater-attempts": "minUpdaterAttempts",
    "--min-crash-free": "minCrashFreeSessionRate",
    "--rollback-crash-free": "rollbackCrashFreeSessionRate",
    "--max-updater-failure": "maxUpdaterFailureRate",
    "--rollback-updater-failure": "rollbackUpdaterFailureRate",
    "--min-rollback-sessions": "minRollbackSessions",
    "--min-rollback-updater-attempts": "minRollbackUpdaterAttempts",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--input" || arg === "--snapshot") {
      const value = argv[index + 1];
      if (!value || (value.startsWith("--") && value !== "-")) {
        throw new Error(`Missing value for ${arg}.`);
      }
      inputPath = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--input=") || arg.startsWith("--snapshot=")) {
      inputPath = arg.slice(arg.indexOf("=") + 1);
      continue;
    }
    if (arg === "--output") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("Missing value for --output.");
      }
      outputPath = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--output=")) {
      outputPath = arg.slice("--output=".length);
      continue;
    }

    const eqIndex = arg.indexOf("=");
    const flagName = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    const thresholdKey = numericFlagMap[flagName];
    if (thresholdKey) {
      const rawValue = eqIndex === -1 ? argv[index + 1] : arg.slice(eqIndex + 1);
      if (eqIndex === -1) index += 1;
      thresholdOverrides[thresholdKey] = parseNumericFlag(flagName, rawValue);
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return {
    ...(inputPath !== undefined ? { inputPath } : {}),
    ...(outputPath !== undefined ? { outputPath } : {}),
    json,
    help,
    thresholdOverrides: thresholdOverrides as Partial<ReleaseHealthThresholds>,
  };
}

function printUsage(): void {
  console.log(
    [
      "Usage: node scripts/check-release-health.ts --input <snapshot.json|-> [options]",
      "",
      "Evaluates a Qooqi Remote diagnostics health snapshot (rejects Stable and retired Beta).",
      "Exit codes: 0 = promote, 2 = hold, 3 = rollback, 1 = policy/input error.",
      "",
      "Options:",
      "  --input, --snapshot <path|->      Health snapshot JSON path (or '-' for stdin)",
      "  --output <path>                   Write JSON evaluation summary to path",
      "  --json                            Emit machine-readable JSON only to stdout",
      "  --min-soak-hours <n>              Minimum soak hours (default: 72)",
      "  --min-sessions <n>                Minimum session sample floor (default: 200)",
      "  --min-updater-attempts <n>        Minimum updater attempt floor (default: 25)",
      "  --min-crash-free <0..1>           Min crash-free rate to promote (default: 0.995)",
      "  --rollback-crash-free <0..1>      Crash-free rate below which to rollback (default: 0.98)",
      "  --max-updater-failure <0..1>      Max updater failure rate to promote (default: 0.02)",
      "  --rollback-updater-failure <0..1> Updater failure rate above which to rollback (default: 0.05)",
    ].join("\n"),
  );
}

function main(argv: readonly string[]): void {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    printUsage();
    return;
  }
  if (!parsed.inputPath) {
    throw new Error("Missing required --input <snapshot.json|-> argument.");
  }

  const rawText =
    parsed.inputPath === "-"
      ? readFileSync(0, "utf8")
      : readFileSync(resolve(parsed.inputPath), "utf8");
  const snapshot = JSON.parse(rawText) as unknown;
  const evaluation = evaluateReleaseHealth(snapshot, {
    thresholds: parsed.thresholdOverrides,
  });

  const serialized = `${JSON.stringify(evaluation, null, 2)}\n`;
  if (parsed.outputPath) {
    writeFileSync(resolve(parsed.outputPath), serialized, "utf8");
  }

  if (parsed.json) {
    process.stdout.write(serialized);
  } else {
    const crashFree =
      evaluation.metrics.crashFreeSessionRate === null
        ? "n/a"
        : formatPercent(evaluation.metrics.crashFreeSessionRate);
    const updaterFail =
      evaluation.metrics.updaterFailureRate === null
        ? "n/a"
        : formatPercent(evaluation.metrics.updaterFailureRate);
    console.log(
      `Release Health Gate [${evaluation.tag} | flavor=${evaluation.flavor}]: ${evaluation.verdict.toUpperCase()} (action=${evaluation.recommendedStagingAction})`,
    );
    console.log(
      `  soak=${evaluation.soakHours}h sessions=${evaluation.metrics.totalSessions} crashFree=${crashFree} updaterAttempts=${evaluation.metrics.updaterAttempts} updaterFailure=${updaterFail}`,
    );
    for (const reason of evaluation.reasons) {
      console.log(`  - [${reason.severity}] ${reason.code}: ${reason.message}`);
    }
  }

  process.exitCode = exitCodeForVerdict(evaluation.verdict);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
