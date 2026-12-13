import { readFileSync } from "node:fs";
import path from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearProviderCliAdvisoriesCache,
  decodeProviderCliAdvisoryFeed,
  DEFAULT_PROVIDER_CLI_ADVISORIES_URL,
  evaluateProviderCliAdvisories,
  fetchProviderCliAdvisories,
  matchesSemverRange,
  PROVIDER_CLI_ADVISORIES_CACHE_TTL_MS,
  resolveProviderCliAdvisoriesUrl,
  type ProviderCliAdvisoryFeed,
} from "./providerCliAdvisories.ts";

const SAMPLE_FEED: ProviderCliAdvisoryFeed = {
  schemaVersion: 1,
  updatedAt: "2026-12-13T00:00:00.000Z",
  advisories: [
    {
      id: "ADV-CODEX-001",
      provider: "codex",
      platforms: ["darwin", "linux"],
      affectedRange: ">=1.2.0 <1.2.5",
      severity: "block",
      reason: "Broken JSON-RPC framing causes hung sessions.",
      minSafeVersion: "1.2.5",
    },
    {
      id: "ADV-CODEX-002",
      provider: "codex",
      platforms: ["*"],
      affectedRange: "~1.2.3",
      severity: "warn",
      reason: "Elevated memory usage on long threads.",
    },
    {
      id: "ADV-CLAUDE-001",
      provider: "claudeAgent",
      platforms: ["win32"],
      affectedRange: "^2.1.0",
      severity: "block",
      reason: "Windows spawn regression.",
      minSafeVersion: "3.0.0",
    },
  ],
};

beforeEach(() => {
  clearProviderCliAdvisoriesCache();
});

afterEach(() => {
  clearProviderCliAdvisoriesCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("providerCliAdvisories", () => {
  it("validates the repo seed config/provider-cli-advisories.json against schema v1", () => {
    const seedPath = path.resolve(
      import.meta.dirname,
      "../../../../config/provider-cli-advisories.json",
    );
    const raw: unknown = JSON.parse(readFileSync(seedPath, "utf8"));
    const decoded = decodeProviderCliAdvisoryFeed(raw);
    expect(decoded).not.toBeNull();
    expect(decoded?.schemaVersion).toBe(1);
    expect(decoded?.advisories).toEqual([]);
  });

  it("rejects malformed feeds or unsupported schema versions", () => {
    expect(decodeProviderCliAdvisoryFeed(null)).toBeNull();
    expect(
      decodeProviderCliAdvisoryFeed({
        schemaVersion: 2,
        updatedAt: "2026-12-13T00:00:00Z",
        advisories: [],
      }),
    ).toBeNull();
    expect(
      decodeProviderCliAdvisoryFeed({
        schemaVersion: 1,
        updatedAt: "2026-12-13T00:00:00Z",
        advisories: [
          {
            id: "BAD-1",
            provider: "unknown-provider",
            platforms: ["*"],
            affectedRange: "1.0.0",
            severity: "block",
            reason: "invalid provider",
          },
        ],
      }),
    ).toBeNull();
  });

  describe("matchesSemverRange", () => {
    it("evaluates exact versions and equality prefixes", () => {
      expect(matchesSemverRange("1.2.3", "1.2.3")).toBe(true);
      expect(matchesSemverRange("v1.2.3", "=1.2.3")).toBe(true);
      expect(matchesSemverRange("1.2.3", "v1.2.3")).toBe(true);
      expect(matchesSemverRange("1.2.4", "1.2.3")).toBe(false);
    });

    it("evaluates <, <=, >, >= comparators", () => {
      expect(matchesSemverRange("1.1.9", "<1.2.0")).toBe(true);
      expect(matchesSemverRange("1.2.0", "<1.2.0")).toBe(false);
      expect(matchesSemverRange("1.2.0", "<=1.2.0")).toBe(true);
      expect(matchesSemverRange("1.2.1", ">1.2.0")).toBe(true);
      expect(matchesSemverRange("1.2.0", ">1.2.0")).toBe(false);
      expect(matchesSemverRange("1.2.0", ">=1.2.0")).toBe(true);
    });

    it("evaluates caret (^) ranges including 0.x and 0.0.x rules", () => {
      expect(matchesSemverRange("1.2.3", "^1.2.3")).toBe(true);
      expect(matchesSemverRange("1.9.9", "^1.2.3")).toBe(true);
      expect(matchesSemverRange("2.0.0", "^1.2.3")).toBe(false);
      expect(matchesSemverRange("2.0.0-alpha.1", "^1.2.3")).toBe(false);
      expect(matchesSemverRange("1.2.2", "^1.2.3")).toBe(false);

      expect(matchesSemverRange("0.2.3", "^0.2.3")).toBe(true);
      expect(matchesSemverRange("0.2.9", "^0.2.3")).toBe(true);
      expect(matchesSemverRange("0.3.0", "^0.2.3")).toBe(false);

      expect(matchesSemverRange("0.0.3", "^0.0.3")).toBe(true);
      expect(matchesSemverRange("0.0.4", "^0.0.3")).toBe(false);
    });

    it("evaluates tilde (~) ranges", () => {
      expect(matchesSemverRange("1.2.3", "~1.2.3")).toBe(true);
      expect(matchesSemverRange("1.2.9", "~1.2.3")).toBe(true);
      expect(matchesSemverRange("1.3.0", "~1.2.3")).toBe(false);
      expect(matchesSemverRange("1.3.0-rc.1", "~1.2.3")).toBe(false);
      expect(matchesSemverRange("1.2.2", "~1.2.3")).toBe(false);
      expect(matchesSemverRange("1.5.0", "~1")).toBe(true);
      expect(matchesSemverRange("2.0.0", "~1")).toBe(false);
    });

    it("evaluates compound AND ranges, OR clauses, wildcards, and prereleases", () => {
      expect(matchesSemverRange("1.2.0", ">=1.2.0 <1.2.5")).toBe(true);
      expect(matchesSemverRange("1.2.4", ">=1.2.0 <1.2.5")).toBe(true);
      expect(matchesSemverRange("1.2.5", ">=1.2.0 <1.2.5")).toBe(false);
      expect(matchesSemverRange("1.1.9", ">=1.2.0 <1.2.5")).toBe(false);

      expect(matchesSemverRange("2.0.1", ">=1.0.0 <1.1.0 || >=2.0.0 <2.0.3")).toBe(true);
      expect(matchesSemverRange("1.5.0", ">=1.0.0 <1.1.0 || >=2.0.0 <2.0.3")).toBe(false);

      expect(matchesSemverRange("9.9.9", "*")).toBe(true);
      expect(matchesSemverRange("1.2.3-beta.2", ">=1.2.3-beta.1 <1.2.4")).toBe(true);
      expect(matchesSemverRange("1.2.3-beta.0", ">=1.2.3-beta.1 <1.2.4")).toBe(false);
      expect(matchesSemverRange("1.2.4-alpha.1", ">=1.2.0 <1.2.5")).toBe(false);
    });

    it("fails open (false) for malformed versions or ranges", () => {
      expect(matchesSemverRange("not-a-version", ">=1.0.0")).toBe(false);
      expect(matchesSemverRange("1.2.3", "")).toBe(false);
      expect(matchesSemverRange("1.2.3", "invalid range")).toBe(false);
      expect(matchesSemverRange("1.2.3", ">>1.0.0")).toBe(false);
    });
  });

  describe("evaluateProviderCliAdvisories", () => {
    it("matches by provider, platform, and range, prioritizing block over warn", () => {
      const evalDarwin = evaluateProviderCliAdvisories({
        feed: SAMPLE_FEED,
        provider: "codex",
        version: "1.2.3",
        platform: "darwin",
      });
      expect(evalDarwin.blocked).toBe(true);
      expect(evalDarwin.highestSeverity).toBe("block");
      expect(evalDarwin.primaryAdvisory?.id).toBe("ADV-CODEX-001");
      expect(evalDarwin.matched.map((item) => item.id)).toEqual(["ADV-CODEX-001", "ADV-CODEX-002"]);

      // On win32, ADV-CODEX-001 does not apply; only the wildcard warn ADV-CODEX-002 matches.
      const evalWin = evaluateProviderCliAdvisories({
        feed: SAMPLE_FEED,
        provider: "codex",
        version: "1.2.3",
        platform: "win32",
      });
      expect(evalWin.blocked).toBe(false);
      expect(evalWin.highestSeverity).toBe("warn");
      expect(evalWin.primaryAdvisory?.id).toBe("ADV-CODEX-002");

      // 1.2.5 clears the block advisory (<1.2.5) while still matching the ~1.2.3 warning.
      const evalUnblocked = evaluateProviderCliAdvisories({
        feed: SAMPLE_FEED,
        provider: "codex",
        version: "1.2.5",
        platform: "darwin",
      });
      expect(evalUnblocked.blocked).toBe(false);
      expect(evalUnblocked.matched.map((item) => item.id)).toEqual(["ADV-CODEX-002"]);

      // 1.3.0 matches nothing.
      const evalSafe = evaluateProviderCliAdvisories({
        feed: SAMPLE_FEED,
        provider: "codex",
        version: "1.3.0",
        platform: "darwin",
      });
      expect(evalSafe.blocked).toBe(false);
      expect(evalSafe.matched).toEqual([]);
    });
  });

  describe("resolveProviderCliAdvisoriesUrl & fetchProviderCliAdvisories", () => {
    it("disables remote fetch cleanly in test/offline env unless explicitly configured", () => {
      expect(resolveProviderCliAdvisoriesUrl({ VITEST: "true" })).toBeNull();
      expect(resolveProviderCliAdvisoriesUrl({ NODE_ENV: "test" })).toBeNull();
      expect(resolveProviderCliAdvisoriesUrl({ QOOQI_OFFLINE: "1" })).toBeNull();
      expect(resolveProviderCliAdvisoriesUrl({ QOOQI_PROVIDER_ADVISORIES_URL: "off" })).toBeNull();
      expect(
        resolveProviderCliAdvisoriesUrl({ QOOQI_PROVIDER_ADVISORIES_URL: "file:///etc/passwd" }),
      ).toBeNull();
      expect(resolveProviderCliAdvisoriesUrl({})).toBe(DEFAULT_PROVIDER_CLI_ADVISORIES_URL);
      expect(
        resolveProviderCliAdvisoriesUrl({
          VITEST: "true",
          QOOQI_PROVIDER_ADVISORIES_URL: "https://example.com/advisories.json",
        }),
      ).toBe("https://example.com/advisories.json");
    });

    it("caches validated feeds for 6 hours and refreshes after TTL expiry", async () => {
      let now = 1_000_000;
      const fetchMock = vi.fn(
        async () => new Response(JSON.stringify(SAMPLE_FEED), { status: 200 }),
      );

      const first = await Effect.runPromise(
        fetchProviderCliAdvisories({
          url: "https://example.com/advisories.json",
          fetchImpl: fetchMock as unknown as typeof fetch,
          nowMs: () => now,
        }),
      );
      expect(first).toEqual(SAMPLE_FEED);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Within 6-hour TTL -> cache hit, no fetch.
      now += PROVIDER_CLI_ADVISORIES_CACHE_TTL_MS - 1;
      const second = await Effect.runPromise(
        fetchProviderCliAdvisories({
          url: "https://example.com/advisories.json",
          fetchImpl: fetchMock as unknown as typeof fetch,
          nowMs: () => now,
        }),
      );
      expect(second).toEqual(SAMPLE_FEED);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Past 6-hour TTL -> refetches.
      now += 2;
      const third = await Effect.runPromise(
        fetchProviderCliAdvisories({
          url: "https://example.com/advisories.json",
          fetchImpl: fetchMock as unknown as typeof fetch,
          nowMs: () => now,
        }),
      );
      expect(third).toEqual(SAMPLE_FEED);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("fails open (returns null) when offline, timed out, HTTP error, or invalid JSON", async () => {
      const unreachable = await Effect.runPromise(
        fetchProviderCliAdvisories({
          url: "https://offline.example.test/advisories.json",
          fetchImpl: (async () => {
            throw new Error("ENOTFOUND");
          }) as unknown as typeof fetch,
        }),
      );
      expect(unreachable).toBeNull();

      const httpError = await Effect.runPromise(
        fetchProviderCliAdvisories({
          url: "https://error.example.test/advisories.json",
          fetchImpl: (async () =>
            new Response("Service Unavailable", { status: 503 })) as unknown as typeof fetch,
        }),
      );
      expect(httpError).toBeNull();

      const badSchema = await Effect.runPromise(
        fetchProviderCliAdvisories({
          url: "https://malformed.example.test/advisories.json",
          fetchImpl: (async () =>
            new Response(JSON.stringify({ schemaVersion: 99, advisories: "nope" }), {
              status: 200,
            })) as unknown as typeof fetch,
        }),
      );
      expect(badSchema).toBeNull();
    });
  });
});
