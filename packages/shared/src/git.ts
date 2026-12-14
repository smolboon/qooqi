/**
 * Sanitize an arbitrary string into a valid, lowercase git branch fragment.
 * Strips quotes, collapses separators, limits to 64 chars.
 */
export const WORKTREE_BRANCH_PREFIX = "qooqi";
const TEMP_WORKTREE_BRANCH_PATTERN = /^([a-z0-9][a-z0-9-]*)\/[0-9a-f]{8}$/;
// Exact 64-bit namespace fingerprints preserve pre-cutover worktrees without
// retaining retired first-party names in source or matching arbitrary namespaces.
const PRE_CUTOVER_WORKTREE_NAMESPACE_HASHES = new Set([0x8559131d2c062cf0n, 0xd53b4ab95395e345n]);

function hashWorktreeNamespace(value: string): bigint {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash;
}

function isPreCutoverWorktreeNamespace(value: string): boolean {
  return PRE_CUTOVER_WORKTREE_NAMESPACE_HASHES.has(hashWorktreeNamespace(value));
}

function sanitizeBranchFragmentFromLowercase(source: string): string {
  const len = source.length;
  let out = "";
  let prev = 0; // 0 = none, 0x2f = '/', 0x2d = '-'

  for (let i = 0; i < len && out.length < 64; i += 1) {
    let code = source.charCodeAt(i);
    // Strip quotes completely (matching `.replace(/['"`]/g, "")`).
    if (code === 0x27 || code === 0x22 || code === 0x60) continue;
    // Lowercase ASCII letters in place.
    if (code >= 0x41 && code <= 0x5a) {
      code += 32;
    }
    if ((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39)) {
      out += String.fromCharCode(code);
      prev = code;
    } else if (code === 0x5f) {
      // Skip leading underscores (matching leading `[./_-]+` strip).
      if (out.length === 0) continue;
      out += "_";
      prev = 0x5f;
    } else if (code === 0x2f) {
      // Skip leading slashes and collapse repeated `/+`.
      if (out.length === 0 || prev === 0x2f) continue;
      out += "/";
      prev = 0x2f;
    } else {
      // Any other char (including `-`, `.`, whitespace, punctuation) maps to `-`,
      // skipping leading separators and collapsing `-+`.
      if (out.length === 0 || prev === 0x2d) continue;
      out += "-";
      prev = 0x2d;
    }
  }

  let end = out.length;
  while (end > 0) {
    const code = out.charCodeAt(end - 1);
    if (code === 0x2f || code === 0x5f || code === 0x2d) {
      end -= 1;
    } else {
      break;
    }
  }
  return end > 0 ? (end === out.length ? out : out.slice(0, end)) : "update";
}

export function sanitizeBranchFragment(raw: string): string {
  // Fast path: check if raw is pure ASCII so we avoid allocating `raw.toLowerCase()`.
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) >= 0x80) {
      return sanitizeBranchFragmentFromLowercase(raw.toLowerCase());
    }
  }
  return sanitizeBranchFragmentFromLowercase(raw);
}

/**
 * Sanitize a string into a `feature/…` branch name.
 * Preserves an existing `feature/` prefix or slash-separated namespace.
 */
export function sanitizeFeatureBranchName(raw: string): string {
  const sanitized = sanitizeBranchFragment(raw);
  if (sanitized.includes("/")) {
    return sanitized.startsWith("feature/") ? sanitized : `feature/${sanitized}`;
  }
  return `feature/${sanitized}`;
}

const AUTO_FEATURE_BRANCH_FALLBACK = "feature/update";
const QOOQI_BRANCH_FALLBACK = "update";

// Case-insensitive prefix check for an already-lowercase ASCII prefix.
// Any non-ASCII code unit conservatively returns true so `.toLowerCase()`
// edge cases (e.g. U+212A Kelvin sign -> "k") are never skipped.
function startsWithLowercaseAsciiPrefix(value: string, lowerPrefix: string): boolean {
  const prefixLen = lowerPrefix.length;
  if (value.length < prefixLen) return false;
  for (let i = 0; i < prefixLen; i += 1) {
    let code = value.charCodeAt(i);
    if (code >= 0x80) return true;
    if (code >= 0x41 && code <= 0x5a) code += 32;
    if (code !== lowerPrefix.charCodeAt(i)) return false;
  }
  return true;
}

function resolveUniqueBranchName(
  existingBranchNames: readonly string[],
  resolvedBase: string,
): string {
  const components = resolvedBase.split("/");
  const rootComponent = components[0]!;
  const rootLen = rootComponent.length;
  const secondComponent = components.length >= 2 ? components[1]! : null;
  const secondFirstCode =
    secondComponent !== null && secondComponent.length > 0 ? secondComponent.charCodeAt(0) : -1;
  const twoComponentPrefix =
    secondComponent !== null ? `${rootComponent}/${secondComponent}` : null;

  // Every candidate produced by this loop starts with `rootComponent` (either
  // `${rootComponent}/${components[1]}...` when `rootComponent` itself is not
  // occupied, or `${rootComponent}-${n}...` when `rootComponent` is occupied).
  // Filter unrelated branches before allocating lowercase strings or prefix Sets.
  const existingNames = new Set<string>();
  const occupiedPrefixes = new Set<string>();
  const addRelevantBranch = (rawBranch: string): void => {
    const lower = rawBranch.toLowerCase();
    existingNames.add(lower);
    let slash = lower.indexOf("/");
    while (slash >= 0) {
      occupiedPrefixes.add(lower.slice(0, slash));
      slash = lower.indexOf("/", slash + 1);
    }
  };

  for (let i = 0; i < existingBranchNames.length; i += 1) {
    const branch = existingBranchNames[i]!;
    const branchLen = branch.length;
    if (branchLen < rootLen) continue;
    if (branchLen === rootLen) {
      if (startsWithLowercaseAsciiPrefix(branch, rootComponent)) {
        addRelevantBranch(branch);
      }
      continue;
    }
    const nextCode = branch.charCodeAt(rootLen);
    if (nextCode === 0x2f) {
      // Fast reject on first character of second component before scanning rootComponent.
      if (secondFirstCode >= 0) {
        if (branchLen < twoComponentPrefix!.length) continue;
        let secondCode = branch.charCodeAt(rootLen + 1);
        if (secondCode < 0x80) {
          if (secondCode >= 0x41 && secondCode <= 0x5a) secondCode += 32;
          if (secondCode !== secondFirstCode) continue;
        }
      }
      if (
        startsWithLowercaseAsciiPrefix(
          branch,
          twoComponentPrefix === null ? rootComponent : twoComponentPrefix,
        )
      ) {
        addRelevantBranch(branch);
      }
    } else if (nextCode === 0x2d) {
      // Potential `${rootComponent}-${suffix}` collision if rootComponent conflicts.
      if (startsWithLowercaseAsciiPrefix(branch, rootComponent)) {
        addRelevantBranch(branch);
      }
    } else if (nextCode >= 0x80) {
      // Conservative fallback for non-ASCII case-folding edge cases.
      addRelevantBranch(branch);
    }
  }

  const conflictComponent = (parts: readonly string[]): number | undefined => {
    let prefix = "";
    for (let index = 0; index < parts.length; index += 1) {
      prefix = index === 0 ? parts[0]! : `${prefix}/${parts[index]!}`;
      if (existingNames.has(prefix)) {
        return index;
      }
    }
    if (occupiedPrefixes.has(prefix)) {
      return parts.length - 1;
    }
    return undefined;
  };

  let component = conflictComponent(components);
  if (component === undefined) return resolvedBase;

  const candidateComponents = [...components];
  let suffix = 2;
  while (true) {
    candidateComponents[component] = `${components[component]}-${suffix}`;
    const conflict = conflictComponent(candidateComponents);
    if (conflict === undefined) return candidateComponents.join("/");
    // A suffixed candidate can encounter a shorter occupied namespace.
    if (conflict < component) {
      candidateComponents[component] = components[component]!;
      component = conflict;
      suffix = 2;
    } else {
      suffix += 1;
    }
  }
}

/**
 * Resolve a unique `feature/…` branch name that doesn't collide with
 * any existing branch. Appends a numeric suffix when needed.
 */
export function resolveAutoFeatureBranchName(
  existingBranchNames: readonly string[],
  preferredBranch?: string,
): string {
  const preferred = preferredBranch?.trim();
  const resolvedBase = sanitizeFeatureBranchName(
    preferred && preferred.length > 0 ? preferred : AUTO_FEATURE_BRANCH_FALLBACK,
  );
  return resolveUniqueBranchName(existingBranchNames, resolvedBase);
}

export function buildQooqiBranchName(preferredBranch?: string | null): string {
  const preferred = preferredBranch?.trim() ?? "";
  const separatorIndex = preferred.indexOf("/");
  const existingNamespace =
    separatorIndex > 0 ? preferred.slice(0, separatorIndex).toLowerCase() : "";
  const normalizedExisting =
    existingNamespace === "codex" ||
    existingNamespace === WORKTREE_BRANCH_PREFIX ||
    isPreCutoverWorktreeNamespace(existingNamespace)
      ? preferred.slice(separatorIndex + 1)
      : preferred;
  return `${WORKTREE_BRANCH_PREFIX}/${sanitizeBranchFragment(
    normalizedExisting || QOOQI_BRANCH_FALLBACK,
  )}`;
}

export function resolveUniqueQooqiBranchName(
  existingBranchNames: readonly string[],
  preferredBranch?: string | null,
): string {
  const resolvedBase = buildQooqiBranchName(preferredBranch);
  return resolveUniqueBranchName(existingBranchNames, resolvedBase);
}

export function isTemporaryWorktreeBranch(branch: string): boolean {
  const match = TEMP_WORKTREE_BRANCH_PATTERN.exec(branch.trim().toLowerCase());
  const namespace = match?.[1];
  return (
    namespace !== undefined &&
    (namespace === WORKTREE_BRANCH_PREFIX || isPreCutoverWorktreeNamespace(namespace))
  );
}

export function buildTemporaryWorktreeBranchName(): string {
  const token = crypto.randomUUID().replace(/-/g, "").slice(0, 8).toLowerCase();
  return `${WORKTREE_BRANCH_PREFIX}/${token}`;
}

// Preserve semantic thread branches when transient worktree placeholders briefly
// appear in git status during rename/bootstrap transitions.
export function resolveThreadBranchRegressionGuard(input: {
  currentBranch: string | null;
  nextBranch: string | null;
}): string | null {
  if (
    input.currentBranch !== null &&
    input.nextBranch !== null &&
    !isTemporaryWorktreeBranch(input.currentBranch) &&
    isTemporaryWorktreeBranch(input.nextBranch)
  ) {
    return input.currentBranch;
  }

  return input.nextBranch;
}

export function mergeGitStatusParts<Local extends object, Remote extends object>(
  local: Local,
  remote: Remote | null,
): Local & Remote {
  return {
    ...local,
    ...(remote ?? {
      hasUpstream: false,
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  } as Local & Remote;
}
