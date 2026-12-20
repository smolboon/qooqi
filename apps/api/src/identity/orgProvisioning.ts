// FILE: identity/orgProvisioning.ts
// Purpose: Resolve the organizations a user belongs to, provisioning a
// personal one the first time they sign in. Organizations are the unit of host
// ownership, so every authorized request needs this answer and most requests
// need it more than once — hence the short-lived cache. Provider-neutral: the
// provider's calls arrive as injected functions speaking seam types.
// Layer: API identity (implementation support)
// Depends on: interfaces.ts (seam types).

import { IdentityProviderError, type OrganizationRef } from "./interfaces";

/**
 * How long a membership list is reused before the provider is asked again. Long
 * enough that a burst of requests costs one round trip, short enough that
 * being added to or removed from an organization takes effect on its own
 * without anyone restarting the process.
 */
const CACHE_TTL_MS = 60_000;

/**
 * The provider surface this module needs, as functions rather than the whole
 * client: it makes the three calls it depends on obvious, and lets tests stage
 * a race without standing up HTTP.
 */
/**
 * Hard upper bound on cached membership lists so a high-cardinality burst
 * inside the TTL window cannot grow process memory without limit.
 */
export const ORG_CACHE_MAX_ENTRIES = 10_000;

export type OrgProvisioningDeps = {
  listUserOrganizationMemberships(userId: string): Promise<OrganizationRef[]>;
  createOrganization(name: string): Promise<OrganizationRef>;
  createOrganizationMembership(orgId: string, userId: string): Promise<void>;
  /** Injectable clock, so the TTL can be tested without waiting a minute. */
  now?: () => number;
  /** Optional override for maximum cached users (defaults to {@link ORG_CACHE_MAX_ENTRIES}). */
  maxEntries?: number;
};

type CacheEntry = {
  memberships: OrganizationRef[];
  fetchedAt: number;
};

/**
 * Per process, not per request: the point is to survive across the several
 * requests a single CLI command makes. A restart or a deploy simply refills
 * it, and nothing here is authoritative — the identity provider is.
 */
const cache = new Map<string, CacheEntry>();

/**
 * How many stored entries each lookup may examine for expiry, as in
 * userCache.ts: an expired list is never served again, so without this every
 * user seen since the process started would keep an entry forever. No lookup
 * pays for more than this many, and no timer keeps the process alive.
 */
const PRUNE_BATCH = 8;

/** Insertion-order cursor for incremental pruning; undefined between passes. */
let pruneCursor: Iterator<[string, CacheEntry]> | undefined;
/**
 * Lower bound on `entry.fetchedAt` across cached membership lists, letting
 * saturated inserts skip O(maxEntries) full scans while every entry is live.
 */
let minFetchedAt = Number.POSITIVE_INFINITY;

/**
 * Deletes up to {@link PRUNE_BATCH} visited entries that no read can use any
 * more (at or past the TTL). Exactly the entries the TTL check below refuses,
 * so pruning never changes an answer. Deletion during Map iteration is safe.
 */
function pruneSome(now: number): void {
  pruneCursor ??= cache.entries();
  for (let step = 0; step < PRUNE_BATCH; step += 1) {
    const next = pruneCursor.next();
    if (next.done) {
      pruneCursor = undefined;
      return;
    }
    const [userId, entry] = next.value;
    if (!(now - entry.fetchedAt < CACHE_TTL_MS)) cache.delete(userId);
  }
}

/** How many membership lists are cached right now. Exported for tests. */
export function orgCacheSize(): number {
  return cache.size;
}

/**
 * Provisioning runs in flight per user, so concurrent org-less requests from
 * one user share a single attempt rather than each creating an organization.
 * The provider only refuses a duplicate *membership*, never a duplicate
 * organization, so without this the loser of the race leaves a stray empty
 * workspace behind and the user sees two.
 *
 * Known accepted limitation, alongside the cache being per process: this
 * closes the window within one instance only. Two instances can still both
 * create, and the conflict recovery below is what keeps that merely untidy
 * rather than broken. V1 runs single-instance; a durable claim (a unique row
 * keyed by user id) is what a multi-instance deployment would need.
 */
type ProvisioningFlight = { promise: Promise<OrganizationRef[]>; fresh: boolean };
const provisioningInFlight = new Map<string, ProvisioningFlight>();

/** Drops every cached membership list. Exported for tests. */
export function clearOrgCache(): void {
  cache.clear();
  provisioningInFlight.clear();
  pruneCursor = undefined;
  minFetchedAt = Number.POSITIVE_INFINITY;
}

/**
 * Drops every cached membership list that mentions `orgId`.
 *
 * Memberships carry the organization *name*, so this cache is also a name
 * cache — and a rename that did not evict it would keep serving the old
 * workspace name to every member for the rest of the TTL, including to the
 * user who just performed the rename and is watching for it to take effect.
 *
 * Every member is evicted, not just the caller: the rename is visible to all
 * of them, and scanning a per-process map of at most a few thousand entries is
 * cheaper than the confusion of a workspace that is renamed for one person.
 */
export function invalidateOrgCacheForOrganization(orgId: string): void {
  for (const [userId, entry] of cache) {
    if (entry.memberships.some((membership) => membership.orgId === orgId)) {
      cache.delete(userId);
    }
  }
}

/** What a user's own workspace is called when this service creates it. */
export function personalOrgName(email: string): string {
  return `Personal — ${email}`;
}

function isConflict(error: unknown): boolean {
  // 409 is the documented duplicate; 422 covers the provider answering an
  // already-satisfied membership as unprocessable rather than conflicting.
  return error instanceof IdentityProviderError && (error.status === 409 || error.status === 422);
}

function setCachedMemberships(
  userId: string,
  memberships: OrganizationRef[],
  now: number,
  maxEntries: number,
): void {
  if (maxEntries <= 0) return;
  if (!cache.has(userId) && cache.size >= maxEntries) {
    // Only scan for expired entries when at least one entry can be at or past TTL.
    if (!(now - minFetchedAt < CACHE_TTL_MS)) {
      let nextMin = Number.POSITIVE_INFINITY;
      for (const [existingId, existing] of cache) {
        if (!(now - existing.fetchedAt < CACHE_TTL_MS)) {
          cache.delete(existingId);
        } else if (existing.fetchedAt < nextMin) {
          nextMin = existing.fetchedAt;
        }
      }
      minFetchedAt = nextMin;
    }
    if (cache.size >= maxEntries) {
      for (const oldestId of cache.keys()) {
        cache.delete(oldestId);
        if (cache.size < maxEntries) break;
      }
    }
    pruneCursor = undefined;
  }
  cache.set(userId, { memberships, fetchedAt: now });
  if (now < minFetchedAt) minFetchedAt = now;
}

async function readMemberships(
  deps: OrgProvisioningDeps,
  userId: string,
  clock: () => number,
): Promise<OrganizationRef[]> {
  const memberships = await deps.listUserOrganizationMemberships(userId);
  const now = clock();
  setCachedMemberships(userId, memberships, now, deps.maxEntries ?? ORG_CACHE_MAX_ENTRIES);
  return memberships;
}

/** Cached membership read without personal-workspace provisioning side effects. */
export async function listUserOrganizations(
  deps: OrgProvisioningDeps,
  userId: string,
  options?: { fresh?: boolean },
): Promise<OrganizationRef[]> {
  const clock = deps.now ?? Date.now;
  pruneSome(clock());
  const cached = options?.fresh ? undefined : cache.get(userId);
  if (cached && clock() - cached.fetchedAt < CACHE_TTL_MS) return cached.memberships;
  return readMemberships(deps, userId, clock);
}

/**
 * Creates the personal organization and joins the user to it. Only ever called
 * through the single-flight below, which is what makes the re-read at the top
 * meaningful: by the time a queued caller runs, the winner has already
 * provisioned, and this returns that result instead of creating a second one.
 */
async function provisionPersonalOrg(
  deps: OrgProvisioningDeps,
  userId: string,
  email: string | (() => Promise<string>),
  clock: () => number,
): Promise<OrganizationRef[]> {
  // Read again on the way in, not just before entering the single-flight: it
  // costs one request and it shrinks the cross-process window to the gap
  // between this read and the create.
  const existing = await readMemberships(deps, userId, clock);
  if (existing.length > 0) return existing;

  const currentEmail = typeof email === "string" ? email : await email();
  const organization = await deps.createOrganization(personalOrgName(currentEmail));
  try {
    await deps.createOrganizationMembership(organization.orgId, userId);
  } catch (error) {
    if (!isConflict(error)) throw error;
    // Another instance got there first — believe the list, not this error.
    const afterRace = await readMemberships(deps, userId, clock);
    if (afterRace.length === 0) throw error;
    return afterRace;
  }

  // Re-read rather than returning the organization just created: the provider is the
  // authority on membership, and a create that somehow did not take must not
  // be reported as one that did.
  return readMemberships(deps, userId, clock);
}

/**
 * The organizations `userId` belongs to, creating a personal one if they
 * belong to none. Every user therefore has a workspace from their first
 * sign-in, and a team later is the same organization with more members — no
 * migration, and no separate "personal account" concept to unpick.
 *
 * Concurrent org-less requests from one user share a single provisioning
 * attempt, so they cannot each create an organization. Across instances the
 * race is still possible; the provider refuses the loser's membership with a
 * conflict, which is treated as success-by-someone-else — the list is re-read
 * and whatever is actually there is returned. The cost of that race is a stray
 * empty organization, not a failed request.
 */
export async function ensurePersonalOrg(
  deps: OrgProvisioningDeps,
  userId: string,
  email: string | (() => Promise<string>),
  options?: {
    /**
     * Skip the cached membership list and ask the provider now. For
     * privileged/mutating callers, where a revoked membership must stop
     * granting access immediately rather than after the TTL; the fresh
     * answer still refills the cache for subsequent reads.
     */
    fresh?: boolean;
  },
): Promise<OrganizationRef[]> {
  const clock = deps.now ?? Date.now;
  pruneSome(clock());

  const cached = options?.fresh ? undefined : cache.get(userId);
  if (cached && clock() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.memberships;
  }

  while (true) {
    const inFlight = provisioningInFlight.get(userId);
    if (!inFlight) break;
    if (!options?.fresh || inFlight.fresh) return inFlight.promise;
    // A privileged caller may not inherit the membership snapshot of an
    // ordinary read that began before revocation. Let that flight settle and
    // retry the map: exactly one fresh waiter will claim the next flight; the
    // rest share it, preserving the single-flight provisioning guarantee.
    await inFlight.promise.catch(() => undefined);
  }

  const pending = provisionPersonalOrg(deps, userId, email, clock);
  provisioningInFlight.set(userId, { promise: pending, fresh: options?.fresh === true });
  try {
    return await pending;
  } catch (error) {
    // The read that preceded the failure cached "no organizations". Keeping it
    // would serve that answer for the rest of the TTL and suppress the retry
    // that would have provisioned properly.
    cache.delete(userId);
    throw error;
  } finally {
    // Evicted on failure as well as success: a single failed attempt must not
    // become the permanent answer for this user.
    if (provisioningInFlight.get(userId)?.promise === pending) {
      provisioningInFlight.delete(userId);
    }
  }
}
