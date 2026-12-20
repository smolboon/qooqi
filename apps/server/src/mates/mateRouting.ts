// FILE: mateRouting.ts
// Purpose: Fixed owner rules for work (HoloBot's bots/route.rs): which mate owns work in a project,
//          optionally naming the files or folders it touches. QooMate's routing, a hand-off without
//          a mateId and the "owns <project>" marks in QooMate's roster all use it, so the same work
//          always goes to the same mate.
// Layer: Pure domain logic (no I/O)
// Exports: resolveMateOwner, mateGlobSpecificity, projectsOwnedBy
//
// A mate fits work in project `projectId` when:
// - the work names paths and one of its globs covers one of them, its scope holding the project
//   ("all" or named);
// - or its scope names the project and it has no globs (the whole repository). A scope of "all"
//   fits everywhere alike, so it owns no project as a whole; a mate that works on some paths only
//   does not own what may be anywhere in the repository.
// The most specific fit wins: a glob that covers a named path (the glob with more literal folders
// first, then a scope that names the project before "all") before the whole repository. Mates
// have no Lead setting, so a scope that names the project is the strongest project-level claim.
// Two fits equally specific, or none: QooMate (it can route the work on), never a guess.

import { mateScopePathMatches } from "@qooqi/shared/mates";

export interface RoutableMate {
  readonly id: string;
  readonly kind: "main" | "mate";
  readonly scope: {
    readonly projects: "all" | readonly string[];
    readonly paths: readonly string[];
  };
}

export interface MateOwner {
  /** The mate that owns the work; null when it is QooMate's (none fits, or several tie). */
  readonly ownerId: string | null;
  /** Why: a covering glob, a scope that names the project, a tie, or no fit. */
  readonly reason: "path" | "project" | "tie" | "none";
  /** The mates that fit equally well on a tie. */
  readonly tied: readonly string[];
}

interface Fit {
  /** 0: the whole repository; 1 + literal folders of the best covering glob otherwise. */
  readonly paths: number;
  /** 2: the scope names the project; 1: "all". */
  readonly projects: number;
}

const compare = (left: Fit, right: Fit) =>
  left.paths !== right.paths ? left.paths - right.paths : left.projects - right.projects;

/**
 * How many folders a glob names before its first wildcard: `apps/web/**` → 2, `apps/web/ui/` → 3,
 * `**\/*.ts` → 0. More literal folders is a narrower, more specific scope.
 */
export function mateGlobSpecificity(glob: string): number {
  const segments = glob.trim().replace(/^\.\//, "").replace(/\/+$/, "").split("/").filter(Boolean);
  let count = 0;
  for (const segment of segments) {
    if (/[*?]/.test(segment)) break;
    count += 1;
  }
  return count;
}

interface NormalizedRoutePath {
  readonly normalized: string;
  readonly childProbe: string;
}

function normalizeRoutePaths(rawPaths: readonly string[] | undefined): NormalizedRoutePath[] {
  if (!rawPaths || rawPaths.length === 0) return [];
  const result: NormalizedRoutePath[] = [];
  for (let i = 0; i < rawPaths.length; i += 1) {
    const normalized = rawPaths[i]!.trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (!normalized) continue;
    result.push({ normalized, childProbe: `${normalized}/_` });
  }
  return result;
}

/** Whether `glob` covers a pre-normalized file or folder path (a folder counts when its contents do). */
function coversNormalized(glob: string, path: NormalizedRoutePath): boolean {
  return (
    mateScopePathMatches(path.normalized, [glob]) || mateScopePathMatches(path.childProbe, [glob])
  );
}

function fit(
  mate: RoutableMate,
  projectId: string,
  paths: readonly NormalizedRoutePath[],
): Fit | null {
  const projects =
    mate.scope.projects === "all" ? 1 : mate.scope.projects.includes(projectId) ? 2 : 0;
  if (projects === 0) return null;
  let hasGlob = false;
  let best = -1;
  for (let i = 0; i < mate.scope.paths.length; i += 1) {
    const glob = mate.scope.paths[i]!;
    if (glob.trim().length === 0) continue;
    hasGlob = true;
    if (paths.length === 0) return null;
    for (let j = 0; j < paths.length; j += 1) {
      if (coversNormalized(glob, paths[j]!)) {
        const specificity = mateGlobSpecificity(glob);
        if (specificity > best) best = specificity;
        break;
      }
    }
  }
  if (!hasGlob) return projects === 2 ? { paths: 0, projects } : null;
  return best < 0 ? null : { paths: 1 + best, projects };
}

/**
 * The mate that owns work in `projectId` touching `paths` (repository-relative; empty when the
 * work names none). QooMate itself is never an owner: no fit or a tie leaves the work to it.
 */
export function resolveMateOwner(input: {
  readonly mates: readonly RoutableMate[];
  readonly projectId: string;
  readonly paths?: readonly string[];
}): MateOwner {
  const paths = normalizeRoutePaths(input.paths);
  let top: Fit | null = null;
  let found: RoutableMate[] = [];
  for (const mate of input.mates) {
    if (mate.kind === "main") continue;
    const candidate = fit(mate, input.projectId, paths);
    if (!candidate) continue;
    const order = top === null ? 1 : compare(candidate, top);
    if (order > 0) {
      top = candidate;
      found = [mate];
    } else if (order === 0) {
      found.push(mate);
    }
  }
  if (found.length === 0 || top === null) return { ownerId: null, reason: "none", tied: [] };
  if (found.length > 1) {
    return { ownerId: null, reason: "tie", tied: found.map((mate) => mate.id) };
  }
  return {
    ownerId: found[0]!.id,
    reason: top.paths > 0 ? "path" : "project",
    tied: [],
  };
}

/**
 * For each mate, the projects of `projectIds` it owns as a whole (work naming no path), in the
 * order given. QooMate's roster marks these as suggestions for delegation.
 */
export function projectsOwnedBy(input: {
  readonly mates: readonly RoutableMate[];
  readonly projectIds: readonly string[];
}): ReadonlyMap<string, readonly string[]> {
  // Single pass over mates to find the unique whole-project owner per projectId (null = tie).
  const ownerByProject = new Map<string, string | null>();
  for (let i = 0; i < input.mates.length; i += 1) {
    const mate = input.mates[i]!;
    if (mate.kind === "main" || mate.scope.projects === "all") continue;
    let hasGlob = false;
    for (let g = 0; g < mate.scope.paths.length; g += 1) {
      if (mate.scope.paths[g]!.trim().length > 0) {
        hasGlob = true;
        break;
      }
    }
    if (hasGlob) continue;
    for (let p = 0; p < mate.scope.projects.length; p += 1) {
      const projectId = mate.scope.projects[p]!;
      const existing = ownerByProject.get(projectId);
      if (existing === undefined) {
        ownerByProject.set(projectId, mate.id);
      } else if (existing !== mate.id) {
        ownerByProject.set(projectId, null);
      }
    }
  }

  const owned = new Map<string, string[]>();
  for (let i = 0; i < input.projectIds.length; i += 1) {
    const projectId = input.projectIds[i]!;
    const ownerId = ownerByProject.get(projectId);
    if (!ownerId) continue;
    let list = owned.get(ownerId);
    if (!list) {
      list = [];
      owned.set(ownerId, list);
    }
    list.push(projectId);
  }
  return owned;
}
