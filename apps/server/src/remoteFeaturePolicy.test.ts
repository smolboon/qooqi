import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  QOOQI_CANARY_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
} from "@qooqi/shared/desktopIdentity";
import {
  accountLiveActivityEnabled,
  accountProfileSyncUnavailableReason,
  remoteConnectionsUnavailableReason,
  requireAccountProfileSync,
  REMOTE_IMPORT_SUSPENSION_FILE,
} from "./remoteFeaturePolicy";

// Same predicate as remoteConnectionsUnavailableReason: Bun and any Node major
// other than 24 are refused before the qualified-runtime checks.
const supportedRuntime =
  !process.versions.bun && Number(process.versions.node.split(".")[0]) === 24;

if (process.env.QOOQI_REMOTE_POLICY_RUNTIME === "node24" && !supportedRuntime) {
  throw new Error(
    `Remote policy tests must run on Node 24, got node ${process.versions.node}` +
      (process.versions.bun ? ` bun ${process.versions.bun}` : "") +
      ".",
  );
}

afterEach(() => vi.unstubAllEnvs());

describe("Stable remote activation", () => {
  it("requires an explicit opt-in even with a configured account origin", () => {
    vi.stubEnv("QOOQI_DESKTOP_BUNDLE_ID", QOOQI_PRODUCTION_BUNDLE_ID);
    vi.stubEnv("QOOQI_REMOTE_CONNECTIONS", undefined);
    vi.stubEnv("QOOQI_ACCOUNT_URL", "https://account.example.test");
    expect(remoteConnectionsUnavailableReason()).toBe(
      "Remote connections are unavailable in Stable.",
    );
    expect(accountLiveActivityEnabled()).toBe(false);
  });

  it.each([
    undefined,
    "not-a-url",
    "http://account.example.test",
    "https://user:pass@account.example.test",
    "https://account.example.test/api/v1",
    "https://account.example.test/?org=one",
    "https://account.example.test/#account",
    "https://account.example.test?",
    "https://account.example.test#",
  ])("rejects a missing or invalid account origin: %s", (accountUrl) => {
    vi.stubEnv("QOOQI_DESKTOP_BUNDLE_ID", QOOQI_PRODUCTION_BUNDLE_ID);
    vi.stubEnv("QOOQI_REMOTE_CONNECTIONS", "1");
    vi.stubEnv("QOOQI_ACCOUNT_URL", accountUrl);
    expect(remoteConnectionsUnavailableReason()).toBe(
      "Remote connections are unavailable in Stable.",
    );
    expect(accountLiveActivityEnabled()).toBe(false);
  });

  it("keeps Remote suspended when a retired data import left a reconnect marker", () => {
    vi.stubEnv("QOOQI_DESKTOP_BUNDLE_ID", QOOQI_PRODUCTION_BUNDLE_ID);
    vi.stubEnv("QOOQI_REMOTE_CONNECTIONS", "1");
    vi.stubEnv("QOOQI_ACCOUNT_URL", "https://account.example.test");
    const stateDir = mkdtempSync(join(tmpdir(), "qooqi-import-suspension-"));
    try {
      writeFileSync(join(stateDir, REMOTE_IMPORT_SUSPENSION_FILE), "{}");
      expect(remoteConnectionsUnavailableReason(stateDir)).toBe(
        supportedRuntime
          ? "Reconnect this installation after the data import."
          : "Remote connections require the Node 24 server runtime.",
      );
      expect(accountLiveActivityEnabled(stateDir)).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("allows the configured Stable host only on the supported runtime", () => {
    vi.stubEnv("QOOQI_DESKTOP_BUNDLE_ID", QOOQI_PRODUCTION_BUNDLE_ID);
    vi.stubEnv("QOOQI_REMOTE_CONNECTIONS", "1");
    vi.stubEnv("QOOQI_ACCOUNT_URL", "https://account.example.test");
    expect(remoteConnectionsUnavailableReason()).toBe(
      supportedRuntime ? undefined : "Remote connections require the Node 24 server runtime.",
    );
    expect(accountLiveActivityEnabled()).toBe(supportedRuntime);
  });
});

describe("account profile activation", () => {
  it.each([QOOQI_PRODUCTION_BUNDLE_ID, QOOQI_REMOTE_BUNDLE_ID])(
    "enables account profiles without operator setup in %s but honors an explicit opt-out",
    (bundleId) => {
      vi.stubEnv("QOOQI_DESKTOP_BUNDLE_ID", bundleId);
      vi.stubEnv("QOOQI_ACCOUNT_PROFILE_SYNC", undefined);
      expect(requireAccountProfileSync).not.toThrow();
      vi.stubEnv("QOOQI_ACCOUNT_PROFILE_SYNC", "0");
      expect(requireAccountProfileSync).toThrow("profile sync is unavailable");
    },
  );
  it("requires an explicit opt-in on other desktop builds", () => {
    vi.stubEnv("QOOQI_DESKTOP_BUNDLE_ID", QOOQI_CANARY_BUNDLE_ID);
    vi.stubEnv("QOOQI_ACCOUNT_PROFILE_SYNC", undefined);
    expect(accountProfileSyncUnavailableReason()).toContain("QOOQI_ACCOUNT_PROFILE_SYNC=1");
    expect(requireAccountProfileSync).toThrow("profile sync is unavailable");
    vi.stubEnv("QOOQI_ACCOUNT_PROFILE_SYNC", "1");
    expect(accountProfileSyncUnavailableReason()).toBeUndefined();
    expect(requireAccountProfileSync).not.toThrow();
  });
});
