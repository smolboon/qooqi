import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_RELEASE_HEALTH_THRESHOLDS,
  evaluateReleaseHealth,
  exitCodeForVerdict,
  type RemoteReleaseHealthSnapshot,
} from "./check-release-health.ts";
import { RETIRED_BETA_RELEASE_ERROR } from "./lib/release-update-policy.ts";

const scriptDir = resolve(fileURLToPath(import.meta.url), "..");
const scriptPath = resolve(scriptDir, "check-release-health.ts");

const HEALTHY_REMOTE_SNAPSHOT: RemoteReleaseHealthSnapshot = {
  flavor: "remote",
  version: "v1.5.2-remote.12",
  releasedAt: "2026-12-01T00:00:00.000Z",
  evaluatedAt: "2026-12-04T06:00:00.000Z", // 78h soak
  sessions: {
    total: 500,
    crashed: 1, // 99.8% crash-free
  },
  updater: {
    attempts: 100,
    failures: 1, // 1.0% failure
  },
  distinctInstallations: 120,
};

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

describe("check-release-health", () => {
  it("hard-rejects Stable ('production' / 'stable') and bare Stable versions", () => {
    for (const flavor of ["production", "PRODUCTION", "stable", "Stable"]) {
      expect(() =>
        evaluateReleaseHealth({
          ...HEALTHY_REMOTE_SNAPSHOT,
          flavor,
        }),
      ).toThrow(/Qooqi Stable.*never sends release diagnostics/);
    }

    expect(() =>
      evaluateReleaseHealth({
        ...HEALTHY_REMOTE_SNAPSHOT,
        flavor: "remote",
        version: "v1.5.2",
      }),
    ).toThrow(/rejected Stable version/);

    expect(() =>
      evaluateReleaseHealth({
        ...HEALTHY_REMOTE_SNAPSHOT,
        flavor: "canary",
      }),
    ).toThrow(/rejected unsupported flavor/);
  });

  it("hard-rejects retired Beta flavor and -beta.N tags", () => {
    expect(() =>
      evaluateReleaseHealth({
        ...HEALTHY_REMOTE_SNAPSHOT,
        flavor: "beta",
      }),
    ).toThrow(RETIRED_BETA_RELEASE_ERROR);

    for (const betaVersion of ["v1.5.2-beta.1", "1.5.2-BETA.3", "v0.6.0-beta"]) {
      expect(() =>
        evaluateReleaseHealth({
          ...HEALTHY_REMOTE_SNAPSHOT,
          flavor: "remote",
          version: betaVersion,
        }),
      ).toThrow(RETIRED_BETA_RELEASE_ERROR);
    }
  });

  it("promotes a healthy Qooqi Remote release after >= 72h soak with sufficient samples", () => {
    const result = evaluateReleaseHealth(HEALTHY_REMOTE_SNAPSHOT);
    expect(result).toMatchObject({
      schemaVersion: 1,
      verdict: "promote",
      flavor: "remote",
      version: "1.5.2-remote.12",
      tag: "v1.5.2-remote.12",
      soakHours: 78,
      recommendedStagingAction: "advance_rollout",
      reasons: [],
    });
    expect(result.metrics.crashFreeSessionRate).toBe(0.998);
    expect(result.metrics.updaterFailureRate).toBe(0.01);
    expect(result.thresholds).toEqual(DEFAULT_RELEASE_HEALTH_THRESHOLDS);
    expect(exitCodeForVerdict(result.verdict)).toBe(0);
  });

  it("holds when soak duration is under 72h or sample floor is not met", () => {
    const earlySoak = evaluateReleaseHealth({
      ...HEALTHY_REMOTE_SNAPSHOT,
      evaluatedAt: "2026-12-03T12:00:00.000Z", // 60h
    });
    expect(earlySoak.verdict).toBe("hold");
    expect(earlySoak.recommendedStagingAction).toBe("keep_current_stage");
    expect(earlySoak.reasons.map((r) => r.code)).toEqual(["soak_incomplete"]);

    const lowSamples = evaluateReleaseHealth({
      ...HEALTHY_REMOTE_SNAPSHOT,
      sessions: { total: 50, crashed: 0 },
      updater: { attempts: 10, failures: 0 },
    });
    expect(lowSamples.verdict).toBe("hold");
    expect(lowSamples.reasons.map((r) => r.code)).toEqual([
      "insufficient_session_samples",
      "insufficient_updater_samples",
    ]);

    const borderlineRates = evaluateReleaseHealth({
      ...HEALTHY_REMOTE_SNAPSHOT,
      sessions: { total: 500, crashed: 5 }, // 99.0% (< 99.5%, >= 98.0%)
      updater: { attempts: 100, failures: 3 }, // 3.0% (> 2.0%, <= 5.0%)
    });
    expect(borderlineRates.verdict).toBe("hold");
    expect(borderlineRates.reasons.map((r) => r.code)).toEqual([
      "crash_free_rate_below_promote_threshold",
      "updater_failure_rate_above_promote_threshold",
    ]);
  });

  it("rolls back immediately during soak on severe crash or updater failure spikes", () => {
    const crashSpike = evaluateReleaseHealth({
      ...HEALTHY_REMOTE_SNAPSHOT,
      soakHours: 6, // even early in soak!
      sessions: { total: 100, crashed: 5 }, // 95% crash-free (< 98%)
      updater: { attempts: 30, failures: 0 },
    });
    expect(crashSpike.verdict).toBe("rollback");
    expect(crashSpike.recommendedStagingAction).toBe("halt_to_zero");
    expect(
      crashSpike.reasons.some((r) => r.code === "crash_free_rate_below_rollback_threshold"),
    ).toBe(true);

    const updaterSpike = evaluateReleaseHealth({
      ...HEALTHY_REMOTE_SNAPSHOT,
      soakHours: 12,
      sessions: { total: 250, crashed: 0 },
      updater: { attempts: 20, failures: 2 }, // 10% failure (> 5%)
    });
    expect(updaterSpike.verdict).toBe("rollback");
    expect(
      updaterSpike.reasons.some((r) => r.code === "updater_failure_rate_above_rollback_threshold"),
    ).toBe(true);
    expect(exitCodeForVerdict("rollback")).toBe(3);
  });

  it("rejects inconsistent counts and malformed timestamps", () => {
    expect(() =>
      evaluateReleaseHealth({
        ...HEALTHY_REMOTE_SNAPSHOT,
        sessions: { total: 10, crashed: 11 },
      }),
    ).toThrow(/crashed cannot exceed/);

    expect(() =>
      evaluateReleaseHealth({
        ...HEALTHY_REMOTE_SNAPSHOT,
        updater: { attempts: 5, failures: 6 },
      }),
    ).toThrow(/failures cannot exceed/);

    expect(() =>
      evaluateReleaseHealth({
        ...HEALTHY_REMOTE_SNAPSHOT,
        releasedAt: "2026-12-05T00:00:00.000Z",
        evaluatedAt: "2026-12-04T00:00:00.000Z",
      }),
    ).toThrow(/must not precede/);
  });

  it("supports CLI --input, --json, --output and deterministic exit codes", () => {
    const dir = createTempDir("qooqi-health-gate-cli-");
    const promotePath = join(dir, "promote.json");
    const rollbackPath = join(dir, "rollback.json");
    const stablePath = join(dir, "stable.json");
    const outPath = join(dir, "summary.json");

    writeFileSync(promotePath, JSON.stringify(HEALTHY_REMOTE_SNAPSHOT), "utf8");
    writeFileSync(
      rollbackPath,
      JSON.stringify({
        ...HEALTHY_REMOTE_SNAPSHOT,
        sessions: { total: 100, crashed: 10 },
      }),
      "utf8",
    );
    writeFileSync(
      stablePath,
      JSON.stringify({ ...HEALTHY_REMOTE_SNAPSHOT, flavor: "production", version: "1.5.2" }),
      "utf8",
    );

    const promoteRun = spawnSync(
      process.execPath,
      [scriptPath, "--input", promotePath, "--json", "--output", outPath],
      { encoding: "utf8" },
    );
    expect(promoteRun.status).toBe(0);
    expect(JSON.parse(promoteRun.stdout).verdict).toBe("promote");
    expect(JSON.parse(readFileSync(outPath, "utf8")).verdict).toBe("promote");

    const rollbackRun = spawnSync(
      process.execPath,
      [scriptPath, "--input", rollbackPath, "--json"],
      { encoding: "utf8" },
    );
    expect(rollbackRun.status).toBe(3);
    expect(JSON.parse(rollbackRun.stdout).verdict).toBe("rollback");

    const stableRun = spawnSync(process.execPath, [scriptPath, "--input", stablePath, "--json"], {
      encoding: "utf8",
    });
    expect(stableRun.status).toBe(1);
    expect(stableRun.stderr).toContain("Qooqi Stable");
  });
});
