// FILE: AcpRegistryClient.ts
// Purpose: Hardened Effect Schema-validated client for loading sanitized ACP Registry JSON catalogs.
// Layer: Provider ACP flavor engine
// Exports: AcpFlavorCandidate, AcpRegistryClient, createAcpRegistryClient, validateAcpRegistryUrl,
//          toAcpFlavorDefinition, AcpRegistryUrlError.

import * as Net from "node:net";

import {
  CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { outboundHttp } from "@qooqi/shared/outboundHttp";
import { assertJsonWithinLimits, isPublicIpAddress } from "@qooqi/shared/outboundHttpPolicy";
import { Effect, Option, Schema } from "effect";

import { SERVER_DESKTOP_FLAVOR } from "../../betaFeatureGate.ts";
import {
  AcpAuthStrategy,
  AcpFlavorArgs,
  AcpFlavorCapabilities,
  AcpFlavorCommand,
  AcpFlavorDefinition,
  AcpFlavorDisplayName,
  AcpFlavorId,
  DEFAULT_ACP_FLAVOR_CAPABILITIES,
  decodeAcpFlavorDefinitionSync,
  hasNoControlChars,
} from "./AcpFlavor.ts";

/** Default 6-hour TTL for cached ACP Registry catalog responses. */
export const DEFAULT_ACP_REGISTRY_CACHE_TTL_MS = 6 * 60 * 60 * 1_000;
/** Hard 1 MiB cap on ACP Registry JSON catalog responses. */
export const ACP_REGISTRY_MAX_RESPONSE_BYTES = 1024 * 1024;
/** Short default request timeout so registry discovery never stalls startup. */
export const DEFAULT_ACP_REGISTRY_TIMEOUT_MS = 10_000;
const MAX_ACP_REGISTRY_TIMEOUT_MS = 30_000;
const MIN_ACP_REGISTRY_TIMEOUT_MS = 50;
const ACP_REGISTRY_MAX_ENTRIES = 256;
const ACP_REGISTRY_MAX_CACHE_ENTRIES = 16;
const ACP_REGISTRY_MAX_JSON_DEPTH = 16;
const ACP_REGISTRY_MAX_JSON_NODES = 10_000;

const BLOCKED_LOCAL_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "instance-data",
  "host.docker.internal",
  "gateway.docker.internal",
]);

const BLOCKED_LOCAL_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
] as const;

export class AcpRegistryUrlError extends Schema.TaggedErrorClass<AcpRegistryUrlError>()(
  "AcpRegistryUrlError",
  {
    url: Schema.String,
    reason: Schema.Literals([
      "invalid-url",
      "insecure-scheme",
      "embedded-credentials",
      "private-host",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Rejected ACP Registry URL '${this.url}' (${this.reason}): ${this.detail}`;
  }
}

export interface ValidateAcpRegistryUrlOptions {
  /**
   * Test-only override allowing private/loopback hosts and loopback HTTP.
   * Never enable in production callers.
   */
  readonly allowPrivateHostsForTests?: boolean | undefined;
}

function unwrapIpv6Literal(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isBlockedPrivateOrLocalHostname(hostname: string): boolean {
  const unwrapped = unwrapIpv6Literal(hostname).toLowerCase().replace(/\.+$/u, "");
  if (!unwrapped) return true;

  const ipFamily = Net.isIP(unwrapped);
  if (ipFamily === 4 || ipFamily === 6) {
    return !isPublicIpAddress(unwrapped);
  }

  if (BLOCKED_LOCAL_HOSTNAMES.has(unwrapped)) return true;
  if (BLOCKED_LOCAL_HOSTNAME_SUFFIXES.some((suffix) => unwrapped.endsWith(suffix))) {
    return true;
  }
  // Single-label hostnames (no dot) target local search domains or cloud metadata aliases.
  if (!unwrapped.includes(".")) return true;
  return false;
}

function isExactLoopbackHost(hostname: string): boolean {
  const unwrapped = unwrapIpv6Literal(hostname).toLowerCase().replace(/\.+$/u, "");
  return unwrapped === "localhost" || unwrapped === "127.0.0.1" || unwrapped === "::1";
}

/**
 * Validates an ACP Registry URL against HTTPS-only and SSRF rules before any network I/O.
 * Fails closed with `AcpRegistryUrlError` on non-HTTPS URLs, embedded credentials, or
 * private/loopback/link-local/internal hosts unless `allowPrivateHostsForTests` is set.
 */
export function validateAcpRegistryUrl(
  rawUrl: string,
  options: ValidateAcpRegistryUrlOptions = {},
): Effect.Effect<URL, AcpRegistryUrlError> {
  return Effect.suspend(() => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return Effect.fail(
        new AcpRegistryUrlError({
          url: rawUrl,
          reason: "invalid-url",
          detail: "URL could not be parsed.",
        }),
      );
    }

    if (parsed.username !== "" || parsed.password !== "") {
      return Effect.fail(
        new AcpRegistryUrlError({
          url: rawUrl,
          reason: "embedded-credentials",
          detail: "ACP Registry URLs must not contain embedded username or password credentials.",
        }),
      );
    }

    const allowPrivate = options.allowPrivateHostsForTests === true;
    const isHttps = parsed.protocol === "https:";
    const isAllowedTestLoopbackHttp =
      allowPrivate && parsed.protocol === "http:" && isExactLoopbackHost(parsed.hostname);

    if (!isHttps && !isAllowedTestLoopbackHttp) {
      return Effect.fail(
        new AcpRegistryUrlError({
          url: rawUrl,
          reason: "insecure-scheme",
          detail: `ACP Registry URL must use https: (received '${parsed.protocol}').`,
        }),
      );
    }

    if (!allowPrivate && isBlockedPrivateOrLocalHostname(parsed.hostname)) {
      return Effect.fail(
        new AcpRegistryUrlError({
          url: rawUrl,
          reason: "private-host",
          detail: `Host '${parsed.hostname}' is a private, loopback, link-local, or internal address.`,
        }),
      );
    }

    return Effect.succeed(parsed);
  });
}

function isSafeHttpsHomepageUrl(value: string): boolean {
  if (!hasNoControlChars(value) || value.length > 512) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    return !isBlockedPrivateOrLocalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

const SafeHttpsUrl = Schema.Trim.check(
  Schema.makeFilter(isSafeHttpsHomepageUrl, {
    title: "SafeHttpsUrl",
    description: "Public HTTPS URL without credentials or control characters.",
  }),
);

const SafeShortText = (maxLength: number) =>
  Schema.Trim.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(maxLength),
    Schema.makeFilter(hasNoControlChars),
  );

const optionalDefault = <S extends Schema.Top>(schema: S, value: () => S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefault(value));

/** Sanitized, non-executing candidate record derived from an ACP Registry catalog entry. */
export const AcpFlavorCandidate = Schema.Struct({
  id: AcpFlavorId,
  displayName: AcpFlavorDisplayName,
  description: Schema.optionalKey(SafeShortText(500)),
  version: Schema.optionalKey(SafeShortText(64)),
  homepage: Schema.optionalKey(SafeHttpsUrl),
  command: AcpFlavorCommand,
  args: optionalDefault(AcpFlavorArgs, () => [] as readonly string[]),
  authStrategy: optionalDefault(AcpAuthStrategy, () => "on-demand" as const),
  /** Registry candidates are always workspace-confined by default. */
  workspaceConfined: Schema.Literal(true),
  capabilities: optionalDefault(AcpFlavorCapabilities, () => ({
    ...DEFAULT_ACP_FLAVOR_CAPABILITIES,
  })),
  versionProbeArgs: optionalDefault(AcpFlavorArgs, () => ["--version"] as readonly string[]),
  installHint: Schema.optionalKey(SafeShortText(500)),
  betaFeatureKey: Schema.Literal(CUSTOM_ACP_PROVIDERS_BETA_FEATURE),
  sourceUrl: SafeShortText(1_024),
});
export type AcpFlavorCandidate = typeof AcpFlavorCandidate.Type;

const AcpRegistryCatalogRoot = Schema.Struct({
  schemaVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  updatedAt: Schema.optionalKey(SafeShortText(128)),
  agents: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(ACP_REGISTRY_MAX_ENTRIES)),
});

const decodeCatalogRootSync = Schema.decodeUnknownSync(AcpRegistryCatalogRoot);
const decodeCandidateSync = Schema.decodeUnknownSync(AcpFlavorCandidate);

export interface AcpRegistryRejectedEntry {
  readonly index: number;
  readonly id?: string;
  readonly reason: string;
}

export interface AcpRegistryFetchResult {
  readonly status: number;
  readonly body: Uint8Array;
  readonly contentType?: string | undefined;
}

export type AcpRegistryFetcher = (
  url: URL,
  options: {
    readonly timeoutMs: number;
    readonly maxResponseBytes: number;
    readonly signal: AbortSignal;
  },
) => Promise<AcpRegistryFetchResult>;

export interface AcpRegistryLoadResult {
  readonly status: "fresh" | "cache-hit" | "stale-cache" | "offline" | "disabled";
  readonly fromCache: boolean;
  readonly candidates: ReadonlyArray<AcpFlavorCandidate>;
  readonly rejectedEntries: ReadonlyArray<AcpRegistryRejectedEntry>;
  readonly fetchedAt?: number;
  readonly error?: string;
}

export interface AcpRegistryClientOptions {
  /** Cache TTL in milliseconds (defaults to 6 hours). */
  readonly cacheTtlMs?: number | undefined;
  /** Maximum response payload in bytes (defaults to and capped at 1 MiB). */
  readonly maxResponseBytes?: number | undefined;
  /** Request timeout in milliseconds (defaults to 10s, capped at 30s). */
  readonly timeoutMs?: number | undefined;
  /** Injectable clock for deterministic TTL tests. */
  readonly now?: (() => number) | undefined;
  /** Injectable HTTP fetcher for deterministic tests. */
  readonly fetcher?: AcpRegistryFetcher | undefined;
  /** Active desktop flavor for authoritative Stable beta gating. */
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  /** Test-only override allowing private/loopback hosts. Never use in production. */
  readonly allowPrivateHostsForTests?: boolean | undefined;
}

export interface AcpRegistryClient {
  readonly loadCatalog: (
    catalogUrl: string,
    options?: { readonly forceRefresh?: boolean | undefined },
  ) => Effect.Effect<AcpRegistryLoadResult, AcpRegistryUrlError>;
  readonly clearCache: () => void;
}

interface CacheEntry {
  readonly candidates: ReadonlyArray<AcpFlavorCandidate>;
  readonly rejectedEntries: ReadonlyArray<AcpRegistryRejectedEntry>;
  readonly fetchedAt: number;
  readonly expiresAt: number;
}

/** Converts a sanitized registry candidate into a workspace-confined, beta-gated AcpFlavorDefinition. */
export function toAcpFlavorDefinition(candidate: AcpFlavorCandidate): AcpFlavorDefinition {
  return decodeAcpFlavorDefinitionSync({
    id: candidate.id,
    displayName: candidate.displayName,
    command: candidate.command,
    args: [...candidate.args],
    authStrategy: candidate.authStrategy,
    workspaceConfined: true,
    capabilities: { ...candidate.capabilities },
    versionProbeArgs: [...candidate.versionProbeArgs],
    ...(candidate.installHint !== undefined ? { installHint: candidate.installHint } : {}),
    betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
  });
}

export function isAcpRegistryEnabledForDesktopFlavor(
  desktopFlavor: QooqiDesktopFlavor | "unknown" = SERVER_DESKTOP_FLAVOR,
): boolean {
  return isBetaFeatureEnabled(CUSTOM_ACP_PROVIDERS_BETA_FEATURE, desktopFlavor);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeCatalogEntries(
  rawEntries: ReadonlyArray<unknown>,
  sourceUrl: string,
): {
  readonly candidates: ReadonlyArray<AcpFlavorCandidate>;
  readonly rejectedEntries: ReadonlyArray<AcpRegistryRejectedEntry>;
} {
  const candidates: AcpFlavorCandidate[] = [];
  const rejectedEntries: AcpRegistryRejectedEntry[] = [];
  const seenLowerIds = new Set<string>();

  rawEntries.forEach((raw, index) => {
    if (!isRecord(raw)) {
      rejectedEntries.push({ index, reason: "Catalog entry must be a JSON object." });
      return;
    }

    const rawId = typeof raw.id === "string" ? raw.id : undefined;
    const rawDisplayName =
      typeof raw.displayName === "string"
        ? raw.displayName
        : typeof raw.name === "string"
          ? raw.name
          : undefined;

    // Never read or auto-execute installer/script fields; project only vetted declarative metadata.
    const candidateInput: Record<string, unknown> = {
      id: raw.id,
      displayName: rawDisplayName,
      command: raw.command,
      workspaceConfined: true,
      betaFeatureKey: CUSTOM_ACP_PROVIDERS_BETA_FEATURE,
      sourceUrl,
    };
    if (raw.args !== undefined) candidateInput.args = raw.args;
    if (raw.description !== undefined) candidateInput.description = raw.description;
    if (raw.version !== undefined) candidateInput.version = raw.version;
    if (raw.homepage !== undefined) candidateInput.homepage = raw.homepage;
    if (raw.authStrategy !== undefined) candidateInput.authStrategy = raw.authStrategy;
    if (raw.capabilities !== undefined) candidateInput.capabilities = raw.capabilities;
    if (raw.versionProbeArgs !== undefined) candidateInput.versionProbeArgs = raw.versionProbeArgs;
    if (raw.installHint !== undefined) candidateInput.installHint = raw.installHint;

    let decoded: AcpFlavorCandidate;
    try {
      decoded = decodeCandidateSync(candidateInput);
    } catch (cause) {
      rejectedEntries.push({
        index,
        ...(rawId !== undefined ? { id: rawId } : {}),
        reason: cause instanceof Error ? cause.message : String(cause),
      });
      return;
    }

    const normalizedId = decoded.id.toLowerCase();
    if (seenLowerIds.has(normalizedId)) {
      rejectedEntries.push({
        index,
        id: decoded.id,
        reason: `Duplicate ACP registry candidate id '${decoded.id}'.`,
      });
      return;
    }

    seenLowerIds.add(normalizedId);
    candidates.push(decoded);
  });

  return { candidates, rejectedEntries };
}

function makeDefaultFetcher(allowPrivateHostsForTests: boolean): AcpRegistryFetcher {
  return async (url, { timeoutMs, maxResponseBytes, signal }) => {
    const response = await outboundHttp.request({
      policy: {
        service: "acp-registry-client",
        allowedOrigins: [url.origin],
        timeoutMs,
        maxRequestBytes: 0,
        maxResponseBytes,
        maxRedirects: 2,
        maxConcurrent: 2,
        maxQueued: 8,
        requirePublicAddress: !allowPrivateHostsForTests,
        ...(allowPrivateHostsForTests ? { allowLoopbackHttp: true } : {}),
      },
      url,
      method: "GET",
      headers: {
        accept: "application/json",
      },
      signal,
    });
    return {
      status: response.status,
      body: response.body,
      contentType: response.headers.get("content-type") ?? undefined,
    };
  };
}

function setBoundedCacheEntry(
  cache: Map<string, CacheEntry>,
  key: string,
  value: CacheEntry,
): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > ACP_REGISTRY_MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

function failOpenResult(cached: CacheEntry | undefined, error: string): AcpRegistryLoadResult {
  return cached
    ? {
        status: "stale-cache",
        fromCache: true,
        candidates: cached.candidates,
        rejectedEntries: cached.rejectedEntries,
        fetchedAt: cached.fetchedAt,
        error,
      }
    : {
        status: "offline",
        fromCache: false,
        candidates: [],
        rejectedEntries: [],
        error,
      };
}

export function createAcpRegistryClient(options: AcpRegistryClientOptions = {}): AcpRegistryClient {
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_ACP_REGISTRY_CACHE_TTL_MS);
  const maxResponseBytes = Math.min(
    ACP_REGISTRY_MAX_RESPONSE_BYTES,
    Math.max(1_024, options.maxResponseBytes ?? ACP_REGISTRY_MAX_RESPONSE_BYTES),
  );
  const timeoutMs = Math.min(
    MAX_ACP_REGISTRY_TIMEOUT_MS,
    Math.max(MIN_ACP_REGISTRY_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_ACP_REGISTRY_TIMEOUT_MS),
  );
  const now = options.now ?? Date.now;
  const desktopFlavor = options.desktopFlavor ?? SERVER_DESKTOP_FLAVOR;
  const allowPrivateHostsForTests = options.allowPrivateHostsForTests === true;
  const fetcher = options.fetcher ?? makeDefaultFetcher(allowPrivateHostsForTests);
  const cache = new Map<string, CacheEntry>();

  const loadCatalog: AcpRegistryClient["loadCatalog"] = (catalogUrl, loadOptions) =>
    Effect.gen(function* () {
      if (!isAcpRegistryEnabledForDesktopFlavor(desktopFlavor)) {
        return {
          status: "disabled",
          fromCache: false,
          candidates: [],
          rejectedEntries: [],
          error: `ACP Registry is disabled on Stable builds (gated by '${CUSTOM_ACP_PROVIDERS_BETA_FEATURE}').`,
        } satisfies AcpRegistryLoadResult;
      }

      const validatedUrl = yield* validateAcpRegistryUrl(catalogUrl, {
        allowPrivateHostsForTests,
      });
      const cacheKey = validatedUrl.href;
      const timestamp = now();
      const cached = cache.get(cacheKey);

      if (loadOptions?.forceRefresh !== true && cached && timestamp < cached.expiresAt) {
        return {
          status: "cache-hit",
          fromCache: true,
          candidates: cached.candidates,
          rejectedEntries: cached.rejectedEntries,
          fetchedAt: cached.fetchedAt,
        } satisfies AcpRegistryLoadResult;
      }

      const controller = new AbortController();
      const fetchEffect = Effect.tryPromise({
        try: () =>
          fetcher(validatedUrl, {
            timeoutMs,
            maxResponseBytes,
            signal: controller.signal,
          }),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            controller.abort(new Error("ACP Registry request interrupted."));
          }),
        ),
        Effect.timeoutOption(timeoutMs),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.sync(() => {
                controller.abort(new Error(`ACP Registry request timed out after ${timeoutMs}ms.`));
              }).pipe(
                Effect.andThen(Effect.fail(`ACP Registry request timed out after ${timeoutMs}ms.`)),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );

      const fetchedEither = yield* fetchEffect.pipe(Effect.result);
      if (fetchedEither._tag === "Failure") {
        return failOpenResult(cached, fetchedEither.failure);
      }

      const response = fetchedEither.success;
      if (response.status < 200 || response.status >= 300) {
        return failOpenResult(
          cached,
          `ACP Registry returned HTTP status ${String(response.status)}.`,
        );
      }
      if (response.body.byteLength > maxResponseBytes) {
        return failOpenResult(
          cached,
          `ACP Registry response exceeded the ${String(maxResponseBytes)}-byte limit.`,
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(new TextDecoder().decode(response.body)) as unknown;
        assertJsonWithinLimits(parsedJson, {
          maxDepth: ACP_REGISTRY_MAX_JSON_DEPTH,
          maxNodes: ACP_REGISTRY_MAX_JSON_NODES,
        });
      } catch (cause) {
        return failOpenResult(
          cached,
          cause instanceof Error ? cause.message : "ACP Registry returned invalid JSON.",
        );
      }

      let root: typeof AcpRegistryCatalogRoot.Type;
      try {
        root = decodeCatalogRootSync(parsedJson);
      } catch (cause) {
        return failOpenResult(
          cached,
          cause instanceof Error
            ? `Invalid ACP Registry catalog schema: ${cause.message}`
            : "Invalid ACP Registry catalog schema.",
        );
      }

      const { candidates, rejectedEntries } = sanitizeCatalogEntries(
        root.agents,
        validatedUrl.href,
      );
      const fetchedAt = now();
      setBoundedCacheEntry(cache, cacheKey, {
        candidates,
        rejectedEntries,
        fetchedAt,
        expiresAt: fetchedAt + cacheTtlMs,
      });

      return {
        status: "fresh",
        fromCache: false,
        candidates,
        rejectedEntries,
        fetchedAt,
      } satisfies AcpRegistryLoadResult;
    });

  return {
    loadCatalog,
    clearCache: () => {
      cache.clear();
    },
  };
}
