import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";

export type ClientIpSource = {
  forwardedFor: string | undefined;
  remoteAddress: () => string | undefined;
};

/** Default 0: a nonzero default lets callers mint rate-limit buckets by forging x-forwarded-for; proxies opt in. */
export const DEFAULT_TRUSTED_PROXY_HOPS = 0;

const FORWARDABLE_IP_RE = /^[0-9A-Fa-f:.]+$/;

/**
 * Scans `x-forwarded-for` right-to-left to return the N-th non-empty trimmed
 * entry without splitting the entire header into intermediate arrays.
 */
function nthForwardedEntryFromRight(header: string, hops: number): string | undefined {
  let seen = 0;
  let end = header.length;
  while (end > 0) {
    const comma = header.lastIndexOf(",", end - 1);
    let segStart = comma + 1;
    let segEnd = end;
    while (
      segStart < segEnd &&
      (header.charCodeAt(segStart) === 32 || header.charCodeAt(segStart) === 9)
    ) {
      segStart += 1;
    }
    while (
      segEnd > segStart &&
      (header.charCodeAt(segEnd - 1) === 32 || header.charCodeAt(segEnd - 1) === 9)
    ) {
      segEnd -= 1;
    }
    if (segEnd > segStart) {
      const candidate =
        segStart === 0 && segEnd === header.length
          ? header.trim()
          : header.slice(segStart, segEnd).trim();
      if (candidate.length > 0) {
        seen += 1;
        if (seen === hops) return candidate;
      }
    }
    if (comma === -1) break;
    end = comma;
  }
  return undefined;
}

/** Only the rightmost trusted-hop entries were written by trusted proxies; the leftmost is client-chosen and would give a bucket per request. */
export function resolveClientIp(source: ClientIpSource, trustedProxyHops: number): string {
  const hops = Number.isInteger(trustedProxyHops) && trustedProxyHops > 0 ? trustedProxyHops : 0;

  if (hops > 0 && source.forwardedFor !== undefined) {
    const candidate = nthForwardedEntryFromRight(source.forwardedFor, hops);
    if (candidate) return candidate;
  }

  const remote = source.remoteAddress()?.trim();
  if (remote) return remote;

  return "unknown";
}

export function clientIp(c: Context, trustedProxyHops: number): string {
  return resolveClientIp(
    {
      forwardedFor: c.req.header("x-forwarded-for"),
      // Reaches into the Node socket, which a synthetic app.request() context lacks; a missing address must degrade, not throw.
      remoteAddress: () => {
        try {
          return getConnInfo(c).remote.address;
        } catch {
          return undefined;
        }
      },
    },
    trustedProxyHops,
  );
}

export function resolveTrustedProxyHops(value: string | undefined): number {
  if (value === undefined) return DEFAULT_TRUSTED_PROXY_HOPS;
  const trimmed = value.trim();
  if (trimmed.length === 0) return DEFAULT_TRUSTED_PROXY_HOPS;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== trimmed) {
    return DEFAULT_TRUSTED_PROXY_HOPS;
  }
  return parsed;
}

/** Allowlist of IP-literal characters: the value comes from a client-controllable header, so non-address text is dropped. */
export function sanitizeForwardableIp(ip: string): string | undefined {
  if (ip === "unknown") return undefined;
  if (ip.length > 45) return undefined;
  return FORWARDABLE_IP_RE.test(ip) ? ip : undefined;
}

const MAX_FORWARDED_USER_AGENT_LENGTH = 256;

export function sanitizeForwardableUserAgent(userAgent: string | undefined): string | undefined {
  const trimmed = userAgent?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_FORWARDED_USER_AGENT_LENGTH);
}
