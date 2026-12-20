// The public-profile read, kept dependency-free: this app deploys to Cloudflare Workers
// through OpenNext and deliberately does not import the Effect-based contracts
// packages — the response shape below mirrors `PublicProfile` in
// packages/contracts/src/accountUsage.ts, which is the canonical definition.

import { headers } from "next/headers";
import { hostedFetchBlocked } from "@qooqi/shared/hostedServices";
import { discardResponseBody, readBoundedJson } from "./httpResponseBounds";

const PUBLIC_PROFILE_TIMEOUT_MS = 10_000;
const MAX_PUBLIC_PROFILE_BYTES = 2 * 1024 * 1024;

/** Placeholder until an operator sets ACCOUNT_API_URL. Fetches to it are off by default. */
export const ACCOUNT_API_URL = process.env.ACCOUNT_API_URL ?? "https://qooqi.si";

/**
 * Shared secret proving to the account API that a request came from this SSR
 * deployment — the same value as the API's PROFILE_PROXY_SECRET. Sent as
 * `x-qooqi-proxy-secret` so the API can trust the forwarded viewer IP for
 * rate-limit keying (per-visitor budgets instead of one shared bucket for
 * this deployment's egress IP). Optional: without it the API keys on the
 * egress IP, exactly as before.
 */
const PROFILE_PROXY_SECRET = process.env.PROFILE_PROXY_SECRET;

export type PublicProfileModelUsage = {
  provider: string;
  model: string;
  reasoning: string | null;
  tokens: number;
  turns: number;
  prompts: number;
};

export type PublicProfileHeatmapDay = {
  day: string;
  tokens: number;
  prompts: number;
};

export type PublicProfile = {
  handle: string;
  displayName: string;
  avatarColor: string;
  /**
   * The owner's light/dark theme accents, or null when not published.
   * Optional so the page keeps rendering against a pre-accent API.
   */
  themeAccent?: { light: string; dark: string } | null;
  accentColor?: string | null;
  /**
   * Published social usernames by platform (never URLs), or null when none.
   * Optional so the page keeps rendering against a pre-links API; the page
   * re-validates each with @qooqi/shared/socialLinks before linking it.
   */
  socialLinks?: Partial<Record<"x" | "linkedin" | "github" | "threads" | "youtube", string>> | null;
  /**
   * The resolved avatar image URL (uploaded object or cached sso picture),
   * or null when the owner chose the initials placeholder. Optional so the
   * page keeps rendering against a pre-avatar API.
   */
  avatarUrl?: string | null;
  createdAt: string;
  lifetimeTokens: number;
  lifetimePrompts: number;
  lifetimeTurns: number;
  models: PublicProfileModelUsage[];
  heatmap: PublicProfileHeatmapDay[];
  /**
   * Today in the owner's stored UTC offset, YYYY-MM-DD — the heatmap window's
   * anchor. Optional so the page keeps rendering against a pre-localToday
   * API; absent, the grid falls back to the server's UTC today.
   */
  localToday?: string;
  peakDay: { day: string; tokens: number } | null;
  hours: { hour: number; prompts: number }[];
  currentStreakDays: number;
  longestStreakDays: number;
};

/** An IPv4/IPv6-shaped string, bounded — the value came off a request header. */
function looksLikeIp(value: string): boolean {
  return value.length <= 45 && /^[0-9A-Fa-f:.]+$/.test(value);
}

/**
 * The visiting browser's IP, read off the incoming request. Every profile
 * fetch runs server-side, so without this the account API would see one
 * caller — this app's egress IP — and its per-IP public-profile budget would
 * throttle all visitors collectively. Forwarded as `x-qooqi-viewer-ip` so
 * the API can key its rate limit on the actual viewer; rate-limit keying
 * only, never authentication.
 */
async function viewerIp(): Promise<string | null> {
  let incoming: Awaited<ReturnType<typeof headers>>;
  try {
    // Throws outside a request scope (e.g. build-time prerender): no viewer.
    incoming = await headers();
  } catch {
    return null;
  }
  // Cloudflare overwrites this at ingress. Never sign a caller-supplied
  // x-forwarded-for/x-real-ip value with our trusted proxy secret.
  const candidate = incoming.get("cf-connecting-ip")?.trim();
  return candidate && looksLikeIp(candidate) ? candidate : null;
}

/**
 * The profile behind a handle, or null for "not published" — a 404 covers
 * both an unknown handle and a private profile, indistinguishable by design.
 * Any other failure throws, so an API outage renders as an error page rather
 * than a convincing-looking "no such profile".
 */
export async function fetchPublicProfile(handle: string): Promise<PublicProfile | null> {
  const ip = await viewerIp();
  const headers = {
    ...(ip ? { "x-qooqi-viewer-ip": ip } : {}),
    ...(PROFILE_PROXY_SECRET ? { "x-qooqi-proxy-secret": PROFILE_PROXY_SECRET } : {}),
  };
  const profileUrl = `${ACCOUNT_API_URL}/api/v1/profiles/${encodeURIComponent(handle)}`;
  if (hostedFetchBlocked(profileUrl)) {
    throw new Error("Hosted profile service is disabled (QOOQI_ENABLE_HOSTED_SERVICES is unset).");
  }
  const response = await fetch(profileUrl, {
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    // Publication can be revoked at any time. A stale cache entry must not
    // keep exposing a profile after the account API makes it private.
    cache: "no-store",
    signal: AbortSignal.timeout(PUBLIC_PROFILE_TIMEOUT_MS),
  });
  if (response.status === 404) {
    await discardResponseBody(response);
    return null;
  }
  if (!response.ok) {
    await discardResponseBody(response);
    throw new Error(`Profile request failed with ${response.status}`);
  }
  return (await readBoundedJson(response, MAX_PUBLIC_PROFILE_BYTES)) as PublicProfile;
}
