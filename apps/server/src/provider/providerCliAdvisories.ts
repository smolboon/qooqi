/**
 * providerCliAdvisories - Remote advisory/blocklist feed for provider CLI versions.
 *
 * Fetches a schema-validated JSON feed of known-bad provider CLI releases so
 * maintenance checks and upgrades can skip or warn on affected versions while
 * failing open whenever offline or unreachable.
 *
 * @module providerCliAdvisories
 */
import { IsoDateTime, ProviderKind, TrimmedNonEmptyString } from "@qooqi/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  discardResponseBody,
  readResponseJsonWithinLimit,
  withRequestDeadline,
} from "../httpResponseBounds.ts";
import { compareParsedCliVersions, splitPrerelease, type ParsedCliVersion } from "./cliVersion.ts";

export const DEFAULT_PROVIDER_CLI_ADVISORIES_URL =
  "https://raw.githubusercontent.com/smolboon/qooqi/main/config/provider-cli-advisories.json";

export const PROVIDER_CLI_ADVISORIES_CACHE_TTL_MS = 6 * 60 * 60 * 1_000;
export const PROVIDER_CLI_ADVISORIES_FAILURE_CACHE_TTL_MS = 5 * 60 * 1_000;
export const PROVIDER_CLI_ADVISORIES_TIMEOUT_MS = 3_000;
export const PROVIDER_CLI_ADVISORIES_MAX_RESPONSE_BYTES = 1024 * 1024;
export const PROVIDER_CLI_ADVISORIES_CACHE_MAX_ENTRIES = 64;

export const ProviderCliAdvisoryPlatform = Schema.Literals(["darwin", "linux", "win32", "*"]);
export type ProviderCliAdvisoryPlatform = typeof ProviderCliAdvisoryPlatform.Type;

export const ProviderCliAdvisorySeverity = Schema.Literals(["warn", "block"]);
export type ProviderCliAdvisorySeverity = typeof ProviderCliAdvisorySeverity.Type;

export const ProviderCliAdvisoryEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  provider: ProviderKind,
  platforms: Schema.Array(ProviderCliAdvisoryPlatform),
  affectedRange: TrimmedNonEmptyString,
  severity: ProviderCliAdvisorySeverity,
  reason: TrimmedNonEmptyString,
  minSafeVersion: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderCliAdvisoryEntry = typeof ProviderCliAdvisoryEntry.Type;

export const ProviderCliAdvisoryFeed = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  updatedAt: IsoDateTime,
  advisories: Schema.Array(ProviderCliAdvisoryEntry),
});
export type ProviderCliAdvisoryFeed = typeof ProviderCliAdvisoryFeed.Type;

const decodeProviderCliAdvisoryFeedOption = Schema.decodeUnknownOption(ProviderCliAdvisoryFeed);

const NUMERIC_SEGMENT = /^\d+$/;
const COMPARATOR_TOKEN = /^(<=|>=|<|>|=|\^|~)?v?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)$/;

interface ParsedPartialVersion {
  readonly major: number;
  readonly minor: number | undefined;
  readonly patch: number | undefined;
  readonly prerelease: ReadonlyArray<string>;
}

interface SemverComparator {
  readonly operator: "<" | "<=" | ">" | ">=" | "=";
  readonly target: ParsedCliVersion;
}

function parseStrictSemver(raw: string): ParsedCliVersion | null {
  const trimmed = raw.trim().replace(/^v/i, "");
  if (trimmed.length === 0) return null;
  const withoutBuild = trimmed.split("+")[0] ?? "";
  const { main, prerelease } = splitPrerelease(withoutBuild);
  const parts = main.split(".");
  if (parts.length !== 2 && parts.length !== 3) return null;
  const [majorStr, minorStr, patchStr = "0"] = parts;
  if (
    majorStr === undefined ||
    minorStr === undefined ||
    !NUMERIC_SEGMENT.test(majorStr) ||
    !NUMERIC_SEGMENT.test(minorStr) ||
    !NUMERIC_SEGMENT.test(patchStr)
  ) {
    return null;
  }
  const prereleaseParts =
    prerelease !== undefined
      ? prerelease
          .split(".")
          .map((segment) => segment.trim())
          .filter((segment) => segment.length > 0)
      : [];
  if (prerelease !== undefined && prereleaseParts.length === 0) {
    return null;
  }
  return {
    major: Number.parseInt(majorStr, 10),
    minor: Number.parseInt(minorStr, 10),
    patch: Number.parseInt(patchStr, 10),
    prerelease: prereleaseParts,
  };
}

function parsePartialVersion(raw: string): ParsedPartialVersion | null {
  const { main, prerelease } = splitPrerelease(raw);
  const parts = main.split(".");
  if (parts.length < 1 || parts.length > 3) return null;
  for (const part of parts) {
    if (!NUMERIC_SEGMENT.test(part)) return null;
  }
  const prereleaseParts =
    prerelease !== undefined
      ? prerelease
          .split(".")
          .map((segment) => segment.trim())
          .filter((segment) => segment.length > 0)
      : [];
  if (prerelease !== undefined && prereleaseParts.length === 0) return null;
  return {
    major: Number.parseInt(parts[0]!, 10),
    minor: parts[1] !== undefined ? Number.parseInt(parts[1], 10) : undefined,
    patch: parts[2] !== undefined ? Number.parseInt(parts[2], 10) : undefined,
    prerelease: prereleaseParts,
  };
}

function expandTokenToComparators(
  token: string,
): ReadonlyArray<SemverComparator> | "wildcard" | null {
  if (token === "*") {
    return "wildcard";
  }
  const match = COMPARATOR_TOKEN.exec(token);
  if (!match) {
    return null;
  }
  const operator = match[1] ?? "=";
  const rawVersion = match[2];
  if (!rawVersion) {
    return null;
  }
  const partial = parsePartialVersion(rawVersion);
  if (!partial) {
    return null;
  }

  const lower: ParsedCliVersion = {
    major: partial.major,
    minor: partial.minor ?? 0,
    patch: partial.patch ?? 0,
    prerelease: partial.prerelease,
  };

  if (operator === "^") {
    let upper: ParsedCliVersion;
    if (partial.major > 0) {
      upper = { major: partial.major + 1, minor: 0, patch: 0, prerelease: ["0"] };
    } else if (partial.minor === undefined) {
      upper = { major: 1, minor: 0, patch: 0, prerelease: ["0"] };
    } else if (partial.minor > 0) {
      upper = { major: 0, minor: partial.minor + 1, patch: 0, prerelease: ["0"] };
    } else if (partial.patch === undefined) {
      upper = { major: 0, minor: 1, patch: 0, prerelease: ["0"] };
    } else {
      upper = { major: 0, minor: 0, patch: partial.patch + 1, prerelease: ["0"] };
    }
    return [
      { operator: ">=", target: lower },
      { operator: "<", target: upper },
    ];
  }

  if (operator === "~") {
    const upper: ParsedCliVersion =
      partial.minor === undefined
        ? { major: partial.major + 1, minor: 0, patch: 0, prerelease: ["0"] }
        : { major: partial.major, minor: partial.minor + 1, patch: 0, prerelease: ["0"] };
    return [
      { operator: ">=", target: lower },
      { operator: "<", target: upper },
    ];
  }

  if (
    operator === "<" ||
    operator === "<=" ||
    operator === ">" ||
    operator === ">=" ||
    operator === "="
  ) {
    return [{ operator, target: lower }];
  }

  return null;
}

function satisfiesComparator(version: ParsedCliVersion, comparator: SemverComparator): boolean {
  const cmp = compareParsedCliVersions(version, comparator.target);
  switch (comparator.operator) {
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case ">=":
      return cmp >= 0;
    case "=":
      return cmp === 0;
  }
}

function sameReleaseTuple(left: ParsedCliVersion, right: ParsedCliVersion): boolean {
  return left.major === right.major && left.minor === right.minor && left.patch === right.patch;
}

function matchesParsedSemverRange(parsedVersion: ParsedCliVersion, range: string): boolean {
  const trimmedRange = range.trim();
  if (trimmedRange.length === 0) {
    return false;
  }

  const orClauses = trimmedRange.split("||");
  for (const rawClause of orClauses) {
    const tokens = rawClause
      .trim()
      .split(/\s+/)
      .filter((token) => token.length > 0);
    if (tokens.length === 0) {
      continue;
    }

    const comparators: Array<SemverComparator> = [];
    let hasWildcard = false;
    let invalidClause = false;

    for (const token of tokens) {
      const expanded = expandTokenToComparators(token);
      if (expanded === null) {
        invalidClause = true;
        break;
      }
      if (expanded === "wildcard") {
        hasWildcard = true;
      } else {
        comparators.push(...expanded);
      }
    }

    if (invalidClause) {
      continue;
    }

    if (comparators.length === 0 && hasWildcard) {
      return true;
    }

    if (!comparators.every((comparator) => satisfiesComparator(parsedVersion, comparator))) {
      continue;
    }

    // Standard semver prerelease gating: a prerelease version only satisfies a
    // comparator clause if at least one comparator in that clause names a
    // prerelease on the same [major, minor, patch] tuple (excluding synthetic
    // upper-bound guards like `<2.0.0-0`).
    if (parsedVersion.prerelease.length > 0 && !hasWildcard) {
      const hasMatchingPrereleaseTuple = comparators.some(
        (comparator) =>
          comparator.target.prerelease.length > 0 &&
          !(
            comparator.operator === "<" &&
            comparator.target.prerelease.length === 1 &&
            comparator.target.prerelease[0] === "0"
          ) &&
          sameReleaseTuple(parsedVersion, comparator.target),
      );
      if (!hasMatchingPrereleaseTuple) {
        continue;
      }
    }

    return true;
  }

  return false;
}

/**
 * Pure semver range evaluator supporting exact (`1.2.3`, `=1.2.3`, `v1.2.3`),
 * comparators (`<`, `<=`, `>`, `>=`), caret (`^`), tilde (`~`), wildcard (`*`),
 * compound AND ranges (`>=1.2.0 <1.2.5`), and OR clauses (`||`).
 *
 * Invalid versions or invalid ranges fail open by returning `false`.
 */
export function matchesSemverRange(version: string, range: string): boolean {
  const parsedVersion = parseStrictSemver(version);
  if (!parsedVersion) {
    return false;
  }
  return matchesParsedSemverRange(parsedVersion, range);
}

export interface ProviderCliAdvisoryEvaluation {
  readonly matched: ReadonlyArray<ProviderCliAdvisoryEntry>;
  readonly blocked: boolean;
  readonly highestSeverity: ProviderCliAdvisorySeverity | null;
  readonly primaryAdvisory: ProviderCliAdvisoryEntry | null;
}

export function evaluateProviderCliAdvisories(input: {
  readonly feed: ProviderCliAdvisoryFeed | null | undefined;
  readonly provider: ProviderKind;
  readonly version: string | null | undefined;
  readonly platform?: NodeJS.Platform;
}): ProviderCliAdvisoryEvaluation {
  const version = input.version?.trim();
  if (!input.feed || !version) {
    return {
      matched: [],
      blocked: false,
      highestSeverity: null,
      primaryAdvisory: null,
    };
  }

  const parsedVersion = parseStrictSemver(version);
  if (!parsedVersion) {
    return {
      matched: [],
      blocked: false,
      highestSeverity: null,
      primaryAdvisory: null,
    };
  }

  const platform = input.platform ?? process.platform;
  const matched = input.feed.advisories.filter(
    (advisory) =>
      advisory.provider === input.provider &&
      (advisory.platforms.includes("*") ||
        advisory.platforms.some((candidate) => candidate === platform)) &&
      matchesParsedSemverRange(parsedVersion, advisory.affectedRange),
  );

  const primaryBlock = matched.find((advisory) => advisory.severity === "block") ?? null;
  const primaryAdvisory = primaryBlock ?? matched[0] ?? null;

  return {
    matched,
    blocked: primaryBlock !== null,
    highestSeverity: primaryAdvisory?.severity ?? null,
    primaryAdvisory,
  };
}

const DISABLED_URL_VALUES = new Set(["off", "false", "0", "disabled", "none"]);

/**
 * Resolves the remote advisory feed URL from environment configuration.
 *
 * Disabled cleanly (`null`) in offline or test environments unless explicitly
 * configured via `QOOQI_PROVIDER_ADVISORIES_URL`. Rejects non-HTTP(S) schemes.
 */
export function resolveProviderCliAdvisoriesUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const configured = env.QOOQI_PROVIDER_ADVISORIES_URL?.trim();
  if (configured !== undefined && configured.length > 0) {
    if (DISABLED_URL_VALUES.has(configured.toLowerCase())) {
      return null;
    }
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.toString();
      }
      return null;
    } catch {
      return null;
    }
  }

  const offline = env.QOOQI_OFFLINE?.trim().toLowerCase();
  if (offline === "1" || offline === "true") {
    return null;
  }
  if (env.VITEST === "true" || env.NODE_ENV === "test") {
    return null;
  }

  return DEFAULT_PROVIDER_CLI_ADVISORIES_URL;
}

export function decodeProviderCliAdvisoryFeed(raw: unknown): ProviderCliAdvisoryFeed | null {
  return Option.getOrNull(decodeProviderCliAdvisoryFeedOption(raw));
}

interface AdvisoryCacheEntry {
  readonly expiresAt: number;
  readonly feed: ProviderCliAdvisoryFeed | null;
}

const advisoryFeedCache = new Map<string, AdvisoryCacheEntry>();

function setBoundedAdvisoryCacheEntry(url: string, entry: AdvisoryCacheEntry, now: number): void {
  advisoryFeedCache.delete(url);
  if (advisoryFeedCache.size >= PROVIDER_CLI_ADVISORIES_CACHE_MAX_ENTRIES) {
    for (const [key, existing] of advisoryFeedCache) {
      if (existing.expiresAt <= now) {
        advisoryFeedCache.delete(key);
      }
    }
  }
  while (advisoryFeedCache.size >= PROVIDER_CLI_ADVISORIES_CACHE_MAX_ENTRIES) {
    const oldestKey = advisoryFeedCache.keys().next().value;
    if (oldestKey === undefined) break;
    advisoryFeedCache.delete(oldestKey);
  }
  advisoryFeedCache.set(url, entry);
}

export function clearProviderCliAdvisoriesCache(): void {
  advisoryFeedCache.clear();
}

export function getProviderCliAdvisoriesCacheSizeForTests(): number {
  return advisoryFeedCache.size;
}

export interface FetchProviderCliAdvisoriesOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly url?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly failureCacheTtlMs?: number;
  readonly bypassCache?: boolean;
}

/**
 * Fetches and schema-validates the remote provider CLI advisory feed with an
 * in-memory 6-hour TTL cache and strict short timeout.
 *
 * Always fails open (`null`) when disabled, offline, timed out, unreachable,
 * or malformed so startup and upgrades are never blocked by network state.
 */
export const fetchProviderCliAdvisories = (
  options: FetchProviderCliAdvisoriesOptions = {},
): Effect.Effect<ProviderCliAdvisoryFeed | null> =>
  Effect.gen(function* () {
    const url =
      options.url !== undefined ? options.url : resolveProviderCliAdvisoriesUrl(options.env);
    if (!url) {
      return null;
    }

    const nowMs = options.nowMs ?? Date.now;
    const now = nowMs();
    if (!options.bypassCache) {
      const cached = advisoryFeedCache.get(url);
      if (cached && cached.expiresAt > now) {
        return cached.feed;
      }
    }

    const fetchImpl = options.fetchImpl ?? fetch;
    const timeoutMs = Math.max(1, options.timeoutMs ?? PROVIDER_CLI_ADVISORIES_TIMEOUT_MS);
    const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? PROVIDER_CLI_ADVISORIES_CACHE_TTL_MS);
    const failureCacheTtlMs = Math.max(
      0,
      options.failureCacheTtlMs ?? PROVIDER_CLI_ADVISORIES_FAILURE_CACHE_TTL_MS,
    );

    const feed = yield* Effect.tryPromise(async (signal) => {
      const response = await fetchImpl(url, {
        headers: { accept: "application/json" },
        signal: withRequestDeadline(signal, timeoutMs),
      });
      if (!response.ok) {
        await discardResponseBody(response);
        return null;
      }
      const json = await readResponseJsonWithinLimit(
        response,
        PROVIDER_CLI_ADVISORIES_MAX_RESPONSE_BYTES,
      );
      return decodeProviderCliAdvisoryFeed(json);
    }).pipe(Effect.catch(() => Effect.succeed(null)));

    setBoundedAdvisoryCacheEntry(
      url,
      {
        expiresAt: now + (feed !== null ? cacheTtlMs : failureCacheTtlMs),
        feed,
      },
      now,
    );
    return feed;
  });
