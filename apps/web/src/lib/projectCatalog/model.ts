import type { ProjectAppearance } from "../projectAppearance";

export interface CheckoutRef {
  environmentId: string;
  projectId: string;
}
export interface ThreadRef {
  environmentId: string;
  threadId: string;
}
export interface CatalogCheckout extends CheckoutRef {
  name: string;
  cwd: string;
  hostName: string;
  channel: string;
  hostId?: string;
  observedAt: string;
  repositoryUrls: string[];
  missing?: boolean;
}
export interface LogicalProject {
  id: string;
  name: string;
  appearance: ProjectAppearance | null;
  members: CheckoutRef[];
  preferredCheckout?: CheckoutRef;
}
export interface ProjectCatalog {
  version: 1;
  checkouts: CatalogCheckout[];
  groups: LogicalProject[];
  excludedPairs: string[];
}
export const emptyCatalog = (): ProjectCatalog => ({
  version: 1,
  checkouts: [],
  groups: [],
  excludedPairs: [],
});
export const checkoutKey = (ref: CheckoutRef): string =>
  JSON.stringify([ref.environmentId, ref.projectId]);
const pairKeyFromKeys = (leftKey: string, rightKey: string) =>
  JSON.stringify(leftKey <= rightKey ? [leftKey, rightKey] : [rightKey, leftKey]);
const pairKey = (a: CheckoutRef, b: CheckoutRef) => pairKeyFromKeys(checkoutKey(a), checkoutKey(b));

/** Unknown servers retain scheme, port and path case: uncertainty never creates equivalence. */
export function repositoryIdentity(raw: string): string | null {
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(raw) || raw.includes("%") || raw.includes("\\")) return null;
  const scp = /^([^/@:]+@)?([^/:]+):([^/].*)$/.exec(raw);
  let url: URL;
  try {
    url = new URL(scp && !raw.includes("://") ? `ssh://${scp[1] ?? ""}${scp[2]}/${scp[3]}` : raw);
  } catch {
    return null;
  }
  if (!["ssh:", "https:", "http:", "git:"].includes(url.protocol) || url.search || url.hash)
    return null;
  const known = ["github.com", "gitlab.com", "bitbucket.org"].includes(url.hostname.toLowerCase());
  const path =
    known && !url.port ? url.pathname.replace(/\/+$/, "").replace(/\.git$/, "") : url.pathname;
  if (!path || path === "/" || path.includes("%") || path.includes("/../")) return null;
  if (known && !url.port) {
    const parts = path.slice(1).split("/");
    if (parts.length < 2 || parts.some((part) => !part)) return null;
    return `${url.hostname.toLowerCase()}${url.hostname === "github.com" ? path.toLowerCase() : path}`;
  }
  return `${url.protocol}//${url.host}${path}`;
}

export function observeCheckouts(
  catalog: ProjectCatalog,
  environmentId: string,
  incoming: CatalogCheckout[],
): ProjectCatalog {
  const byKey = new Map(incoming.map((checkout) => [checkoutKey(checkout), checkout]));
  const checkouts = catalog.checkouts.map((previous) => {
    const next = byKey.get(checkoutKey(previous));
    if (next) {
      byKey.delete(checkoutKey(previous));
      return { ...next, repositoryUrls: previous.cwd === next.cwd ? previous.repositoryUrls : [] };
    }
    return previous.environmentId === environmentId ? { ...previous, missing: true } : previous;
  });
  return { ...catalog, checkouts: [...checkouts, ...byKey.values()] };
}

export function catalogSuggestions(catalog: ProjectCatalog): [CatalogCheckout, CatalogCheckout][] {
  const suggestions: [CatalogCheckout, CatalogCheckout][] = [];
  type EligibleCheckout = {
    readonly checkout: CatalogCheckout;
    readonly identity: string;
    readonly key: string;
    readonly bucketIndex: number;
  };
  const byIdentity = new Map<string, EligibleCheckout[]>();
  const eligible: EligibleCheckout[] = [];
  for (let i = 0; i < catalog.checkouts.length; i += 1) {
    const item = catalog.checkouts[i]!;
    if (item.missing || item.repositoryUrls.length !== 1) continue;
    const identity = repositoryIdentity(item.repositoryUrls[0]!);
    if (!identity) continue;
    let bucket = byIdentity.get(identity);
    if (!bucket) {
      bucket = [];
      byIdentity.set(identity, bucket);
    }
    const entry: EligibleCheckout = {
      checkout: item,
      identity,
      key: checkoutKey(item),
      bucketIndex: bucket.length,
    };
    bucket.push(entry);
    eligible.push(entry);
  }
  if (eligible.length < 2) return suggestions;

  const excludedPairs = new Set(catalog.excludedPairs);
  const groupIdsByCheckoutKey = new Map<string, Set<number>>();
  for (let groupIndex = 0; groupIndex < catalog.groups.length; groupIndex += 1) {
    const members = catalog.groups[groupIndex]!.members;
    for (let m = 0; m < members.length; m += 1) {
      const memberKey = checkoutKey(members[m]!);
      let groupIds = groupIdsByCheckoutKey.get(memberKey);
      if (!groupIds) {
        groupIds = new Set<number>();
        groupIdsByCheckoutKey.set(memberKey, groupIds);
      }
      groupIds.add(groupIndex);
    }
  }
  const sharesGroup = (leftKey: string, rightKey: string): boolean => {
    const leftGroups = groupIdsByCheckoutKey.get(leftKey);
    if (!leftGroups) return false;
    const rightGroups = groupIdsByCheckoutKey.get(rightKey);
    if (!rightGroups) return false;
    for (const groupIndex of leftGroups) {
      if (rightGroups.has(groupIndex)) return true;
    }
    return false;
  };

  for (let i = 0; i < eligible.length; i += 1) {
    const a = eligible[i]!;
    const bucket = byIdentity.get(a.identity)!;
    for (let j = a.bucketIndex + 1; j < bucket.length; j += 1) {
      const b = bucket[j]!;
      if (excludedPairs.has(pairKeyFromKeys(a.key, b.key)) || sharesGroup(a.key, b.key)) {
        continue;
      }
      suggestions.push([a.checkout, b.checkout]);
    }
  }
  return suggestions;
}

export function excludeSuggestion(
  catalog: ProjectCatalog,
  a: CheckoutRef,
  b: CheckoutRef,
): ProjectCatalog {
  return { ...catalog, excludedPairs: [...new Set([...catalog.excludedPairs, pairKey(a, b)])] };
}
export function linkCheckouts(
  catalog: ProjectCatalog,
  refs: CheckoutRef[],
  name: string,
  id: string,
): ProjectCatalog {
  const uniqueByKey = new Map<string, CheckoutRef>();
  for (const ref of refs) {
    uniqueByKey.set(checkoutKey(ref), ref);
  }
  const unique = [...uniqueByKey.values()];
  const knownKeys = new Set<string>();
  for (const item of catalog.checkouts) {
    knownKeys.add(checkoutKey(item));
  }
  if (
    unique.length < 2 ||
    !name.trim() ||
    [...uniqueByKey.keys()].some((key) => !knownKeys.has(key))
  )
    throw new Error("Select at least two known checkouts and a group name.");
  // Linking is an explicit reassignment. No checkout acquires another checkout's path or threads.
  const selected = new Set(uniqueByKey.keys());
  const groups = catalog.groups
    .map((group) => {
      const members = group.members.filter((ref) => !selected.has(checkoutKey(ref)));
      const { preferredCheckout, ...rest } = group;
      const preferredKey = preferredCheckout ? checkoutKey(preferredCheckout) : null;
      return {
        ...rest,
        members,
        ...(preferredCheckout &&
        preferredKey !== null &&
        members.some((ref) => checkoutKey(ref) === preferredKey)
          ? { preferredCheckout }
          : {}),
      };
    })
    .filter((group) => group.members.length > 0);
  return {
    ...catalog,
    groups: [
      ...groups,
      {
        id,
        name: name.trim(),
        appearance: null,
        members: unique.map(({ environmentId, projectId }) => ({ environmentId, projectId })),
      },
    ],
  };
}
export function unlinkCheckout(
  catalog: ProjectCatalog,
  groupId: string,
  ref: CheckoutRef,
): ProjectCatalog {
  const group = catalog.groups.find((item) => item.id === groupId);
  const targetKey = checkoutKey(ref);
  let excludedPairs = catalog.excludedPairs;
  if (group && group.members.length > 0) {
    const excludedSet = new Set(catalog.excludedPairs);
    for (const other of group.members) {
      const otherKey = checkoutKey(other);
      if (otherKey !== targetKey) excludedSet.add(pairKeyFromKeys(targetKey, otherKey));
    }
    excludedPairs = [...excludedSet];
  }
  return {
    ...catalog,
    excludedPairs,
    groups: catalog.groups.flatMap((item) => {
      if (item.id !== groupId) return [item];
      const members = item.members.filter((member) => checkoutKey(member) !== targetKey);
      const { preferredCheckout, ...rest } = item;
      return members.length
        ? [
            {
              ...rest,
              members,
              ...(preferredCheckout && checkoutKey(preferredCheckout) !== targetKey
                ? { preferredCheckout }
                : {}),
            },
          ]
        : [];
    }),
  };
}
export function splitGroup(catalog: ProjectCatalog, groupId: string): ProjectCatalog {
  const group = catalog.groups.find((item) => item.id === groupId);
  if (!group) return catalog;
  const excludedSet = new Set(catalog.excludedPairs);
  const memberKeys = group.members.map(checkoutKey);
  for (let i = 0; i < memberKeys.length; i += 1) {
    for (let j = i + 1; j < memberKeys.length; j += 1) {
      if (memberKeys[i] !== memberKeys[j]) {
        excludedSet.add(pairKeyFromKeys(memberKeys[i]!, memberKeys[j]!));
      }
    }
  }
  return {
    ...catalog,
    excludedPairs: [...excludedSet],
    groups: catalog.groups.filter((item) => item.id !== groupId),
  };
}
