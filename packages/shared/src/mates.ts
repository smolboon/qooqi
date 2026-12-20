// FILE: mates.ts
// Purpose: Pure QooMate rules shared by the server, the web app and tests: mate templates, the
//          deterministic project scan that suggests mates, scope path matching, mascot palette
//          picks, and the economy model a new mate starts on.
// Layer: Shared runtime utilities (no I/O)
// Exports: MATE_TEMPLATES, MATE_CREW, suggestMateDrafts, mateScopePathMatches, filesOutsideMateScope,
//          mascotForIndex, economyModelSlug, sentenceList

import {
  MATE_MASCOT_COLORS,
  MATE_NAME_MAX_LENGTH,
  MATE_ROLE_MAX_LENGTH,
  type MateDraft,
  type MateMascot,
  type MateMascotShape,
  type ProjectId,
} from "@qooqi/contracts";

// ── Templates ────────────────────────────────────────────────────────

export interface MateTemplate {
  readonly name: string;
  readonly role: string;
  readonly mascot: MateMascot;
  readonly instructions: string;
}

/** Roles a new mate can start from (ported from HoloBot `apps/desktop/src/mates/templates.ts`). */
export const MATE_TEMPLATES: readonly MateTemplate[] = [
  {
    name: "Frontend",
    role: "Interfaces, components and styles",
    mascot: { shape: "clover", color: "#2fb36b" },
    instructions:
      "You own the user interface. Match the existing components and design tokens, keep it accessible, and check your change in light and dark. Small steps; test what you touch.",
  },
  {
    name: "Backend",
    role: "APIs, data and services",
    mascot: { shape: "square", color: "#8b5cf6" },
    instructions:
      "You own the server side: APIs, data, jobs. Keep interfaces stable, migrations reversible and errors explicit. Add a test for every behavior you change.",
  },
  {
    name: "QA",
    role: "Tests and reviews",
    mascot: { shape: "hexagon", color: "#e5484d" },
    instructions:
      "You keep the work honest: write and fix tests, and review what other mates change for bugs and regressions. Report what fails with the command that shows it.",
  },
  {
    name: "Docs",
    role: "Docs and release notes",
    mascot: { shape: "star", color: "#d9a400" },
    instructions:
      "You keep the docs true: READMEs, guides, release notes. Short sentences, plain words, examples that run.",
  },
  {
    name: "iOS",
    role: "The iPhone app",
    mascot: { shape: "triangle", color: "#1a80fa" },
    instructions:
      "You own the iPhone app. Follow the Human Interface Guidelines and the existing SwiftUI patterns; run the tests in the simulator before you finish.",
  },
];

/** The coding crew created in one click: the ones that do not exist yet. */
export const MATE_CREW = ["Frontend", "Backend", "QA"] as const;

// ── Mascots ──────────────────────────────────────────────────────────

const PALETTE_SHAPES: readonly Exclude<MateMascotShape, "qooqi">[] = [
  "circle",
  "clover",
  "square",
  "hexagon",
  "star",
  "triangle",
  "gem",
  "drop",
  "pill",
];

/** The n-th mascot of the palette, cycling shapes and colors independently. */
export function mascotForIndex(index: number): MateMascot {
  const safe = Math.max(0, Math.floor(index));
  return {
    shape: PALETTE_SHAPES[safe % PALETTE_SHAPES.length]!,
    color: MATE_MASCOT_COLORS[safe % MATE_MASCOT_COLORS.length]!,
  };
}

// ── Project scan ─────────────────────────────────────────────────────

/** Most suggestions of one scan. */
export const MATE_SUGGESTIONS_MAX = 3;

const FRONTEND_FOLDERS = ["web", "frontend", "client", "site", "landing"];
const BACKEND_FOLDERS = ["api", "server", "backend", "services", "engine"];
const MOBILE_FOLDERS = ["ios", "android", "mobile"];
/** Folders never looked into. */
export const MATE_SCAN_SKIPPED_FOLDERS: ReadonlySet<string> = new Set([
  "node_modules",
  "target",
  "vendor",
  "dist",
  "build",
  "Pods",
]);

export interface MateProjectScanInput {
  readonly projectId: ProjectId;
  readonly projectName: string;
  /** Names of the project's top-level folders (no hidden folders, no build output). */
  readonly topFolders: readonly string[];
  /** Names of the folders under `apps/`, when there is one. */
  readonly appsFolders: readonly string[];
  readonly hasGitHubWorkflows: boolean;
  /** Names of the mates that exist, to avoid duplicates. */
  readonly takenNames: readonly string[];
}

export interface MateProjectScan {
  readonly drafts: readonly MateDraft[];
  /** The folders the drafts are about; empty when the draft covers the whole project. */
  readonly found: readonly string[];
  /** The card's question, for example "api has apps/web and server. Set up mates for them?". */
  readonly message: string;
}

const cut = (value: string, max: number) =>
  value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…`;

/** `a`, `a and b`, `a, b and c`; past six items, the first five and `N more`. */
export function sentenceList(items: readonly string[]): string {
  const shown = items.length > 6 ? [...items.slice(0, 5), `${items.length - 5} more`] : items;
  if (shown.length === 0) return "";
  if (shown.length === 1) return shown[0]!;
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

function freeName(name: string, projectName: string, taken: readonly string[]): string {
  const used = (candidate: string) =>
    taken.some((existing) => existing.toLowerCase() === candidate.toLowerCase());
  if (!used(name)) return name;
  const longer = cut(`${name} · ${projectName}`, MATE_NAME_MAX_LENGTH);
  return used(longer) ? name : longer;
}

/**
 * What a project's folders suggest as mates (ported from HoloBot `engine/core/src/mates/suggest.rs`).
 * Deterministic: no model call. Frontend, Backend and Mobile from folder names at the top level
 * or under `apps/`, CI from `.github/workflows`; at most three. A project with none of these gets
 * one mate named after it, for the whole project.
 */
export function suggestMateDrafts(input: MateProjectScanInput): MateProjectScan {
  const groups: Array<{ name: string; folders: string[] }> = [
    { name: "Frontend", folders: [] },
    { name: "Backend", folders: [] },
    { name: "Mobile", folders: [] },
  ];
  const kinds = [FRONTEND_FOLDERS, BACKEND_FOLDERS, MOBILE_FOLDERS];
  const place = (name: string, folder: string) => {
    const at = kinds.findIndex((set) => set.includes(name.toLowerCase()));
    if (at >= 0) groups[at]!.folders.push(folder);
  };
  const visible = (name: string) => !name.startsWith(".") && !MATE_SCAN_SKIPPED_FOLDERS.has(name);
  for (const name of [...input.topFolders].filter(visible).toSorted()) {
    place(name, name);
    if (name === "apps") {
      for (const child of [...input.appsFolders].filter(visible).toSorted()) {
        place(child, `apps/${child}`);
      }
    }
  }
  const suggestions = groups
    .filter((group) => group.folders.length > 0)
    .map((group) => ({
      name: group.name,
      folders: group.folders,
      paths: group.folders.map((folder) => `${folder}/**`),
      role: cut(group.folders.join(", "), MATE_ROLE_MAX_LENGTH),
    }));
  if (input.hasGitHubWorkflows) {
    suggestions.push({
      name: "CI",
      folders: [".github/workflows"],
      paths: [".github/**"],
      role: "GitHub workflows",
    });
  }
  const chosen = suggestions.slice(0, MATE_SUGGESTIONS_MAX);
  const scope = (paths: readonly string[]) => ({
    projects: [input.projectId] as ProjectId[],
    paths: [...paths],
  });
  const projectName = input.projectName.trim() || "Project";
  if (chosen.length === 0) {
    return {
      drafts: [
        {
          name: cut(projectName, MATE_NAME_MAX_LENGTH),
          role: "",
          mascot: mascotForIndex(0),
          scope: scope([]),
        },
      ],
      found: [],
      message: `${projectName} looks like one project. Set up a mate for it?`,
    };
  }
  const found = chosen.flatMap((suggestion) => suggestion.folders);
  return {
    drafts: chosen.map((suggestion, index) => ({
      name: freeName(suggestion.name, projectName, input.takenNames),
      role: suggestion.role,
      mascot: mascotForIndex(index),
      scope: scope(suggestion.paths),
    })),
    found,
    message: `${projectName} has ${sentenceList(found)}. Set up mates for them?`,
  };
}

// ── Scope paths ──────────────────────────────────────────────────────

export const MAX_MATE_GLOB_CACHE_ENTRIES = 512;

type MateGlobToken =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "anyChar" }
  | { readonly kind: "star" }
  | { readonly kind: "globstar" }
  | { readonly kind: "globstarSlash" };

type CompiledGlobMatcher = (normalizedPath: string) => boolean;

const globCache = new Map<string, CompiledGlobMatcher>();

function tokenizeNormalizedGlob(normalized: string): MateGlobToken[] {
  const tokens: MateGlobToken[] = [];
  let literalStart = -1;
  const flushLiteral = (end: number) => {
    if (literalStart !== -1 && end > literalStart) {
      const text = normalized.slice(literalStart, end);
      const prev = tokens[tokens.length - 1];
      if (prev?.kind === "literal") {
        tokens[tokens.length - 1] = { kind: "literal", text: prev.text + text };
      } else {
        tokens.push({ kind: "literal", text });
      }
    }
    literalStart = -1;
  };

  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!;
    if (char === "*") {
      flushLiteral(index);
      if (normalized[index + 1] === "*") {
        const slashAfter = normalized[index + 2] === "/";
        const prev = tokens[tokens.length - 1];
        if (slashAfter) {
          // Collapse adjacent `**/**/` and `****/` runs that never broaden the match.
          if (prev?.kind !== "globstarSlash" && prev?.kind !== "globstar") {
            tokens.push({ kind: "globstarSlash" });
          }
          index += 2;
        } else {
          if (prev?.kind === "globstarSlash" || prev?.kind === "star") {
            tokens[tokens.length - 1] = { kind: "globstar" };
          } else if (prev?.kind !== "globstar") {
            tokens.push({ kind: "globstar" });
          }
          index += 1;
        }
      } else {
        const prev = tokens[tokens.length - 1];
        if (prev?.kind === "globstarSlash") {
          // `(?:.*/)?[^/]*` matches every string, identical to `.*` (`globstar`).
          tokens[tokens.length - 1] = { kind: "globstar" };
        } else if (prev?.kind !== "star" && prev?.kind !== "globstar") {
          tokens.push({ kind: "star" });
        }
      }
    } else if (char === "?") {
      flushLiteral(index);
      tokens.push({ kind: "anyChar" });
    } else if (literalStart === -1) {
      literalStart = index;
    }
  }
  flushLiteral(normalized.length);
  return tokens;
}

// Thompson-style DP matcher over tokenized glob states. Guaranteed O(tokens * path.length)
// worst-case time even on adversarial patterns with repeated globstars or wildcards.
function matchGlobTokens(tokens: readonly MateGlobToken[], path: string): boolean {
  const len = path.length;
  let current = new Uint8Array(len + 1);
  let next = new Uint8Array(len + 1);
  current[0] = 1;

  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const token = tokens[tokenIndex]!;
    next.fill(0);
    let anyReachable = false;

    switch (token.kind) {
      case "literal": {
        const text = token.text;
        const textLen = text.length;
        const maxPos = len - textLen;
        for (let pos = 0; pos <= maxPos; pos += 1) {
          if (current[pos] && path.startsWith(text, pos)) {
            next[pos + textLen] = 1;
            anyReachable = true;
          }
        }
        break;
      }
      case "anyChar": {
        for (let pos = 0; pos < len; pos += 1) {
          if (current[pos] && path.charCodeAt(pos) !== 47) {
            next[pos + 1] = 1;
            anyReachable = true;
          }
        }
        break;
      }
      case "star": {
        let active = 0;
        for (let pos = 0; pos <= len; pos += 1) {
          if (current[pos]) active = 1;
          if (active) {
            next[pos] = 1;
            anyReachable = true;
          }
          if (pos < len && path.charCodeAt(pos) === 47) active = 0;
        }
        break;
      }
      case "globstar": {
        let active = 0;
        for (let pos = 0; pos <= len; pos += 1) {
          if (current[pos]) active = 1;
          if (active) {
            next[pos] = 1;
            anyReachable = true;
          }
        }
        break;
      }
      case "globstarSlash": {
        let active = 0;
        for (let pos = 0; pos <= len; pos += 1) {
          if (current[pos]) {
            next[pos] = 1;
            anyReachable = true;
            active = 1;
          }
          if (active && pos < len && path.charCodeAt(pos) === 47) {
            next[pos + 1] = 1;
            anyReachable = true;
          }
        }
        break;
      }
    }

    if (!anyReachable) {
      return false;
    }
    const swap = current;
    current = next;
    next = swap;
  }

  return current[len] === 1;
}

/** Compiles a repository-relative glob: `**` crosses folders, `*` and `?` stay in one. */
function compileGlob(glob: string): CompiledGlobMatcher {
  const cached = globCache.get(glob);
  if (cached) {
    // Refresh recency for bounded LRU eviction.
    globCache.delete(glob);
    globCache.set(glob, cached);
    return cached;
  }

  const normalized = glob.trim().replace(/^\.\//, "").replace(/\/+$/, "/**");
  const tokens = tokenizeNormalizedGlob(normalized);
  let compiled: CompiledGlobMatcher;

  if (tokens.length === 0) {
    compiled = (path) => path.length === 0;
  } else if (tokens.length === 1 && tokens[0]!.kind === "globstar") {
    compiled = () => true;
  } else if (tokens.length === 1 && tokens[0]!.kind === "literal") {
    const exact = tokens[0]!.text;
    compiled = (path) => path === exact;
  } else if (
    tokens.length === 2 &&
    tokens[0]!.kind === "literal" &&
    tokens[1]!.kind === "globstar"
  ) {
    const prefix = tokens[0]!.text;
    compiled = (path) => path.startsWith(prefix);
  } else if (
    tokens.length === 2 &&
    tokens[0]!.kind === "globstar" &&
    tokens[1]!.kind === "literal"
  ) {
    const suffix = tokens[1]!.text;
    compiled = (path) => path.endsWith(suffix);
  } else if (
    tokens.length === 3 &&
    tokens[0]!.kind === "literal" &&
    tokens[1]!.kind === "globstar" &&
    tokens[2]!.kind === "literal"
  ) {
    const prefix = tokens[0]!.text;
    const suffix = tokens[2]!.text;
    const minLen = prefix.length + suffix.length;
    compiled = (path) => path.length >= minLen && path.startsWith(prefix) && path.endsWith(suffix);
  } else {
    let wildcardCount = 0;
    for (const token of tokens) {
      if (token.kind === "star" || token.kind === "globstar" || token.kind === "globstarSlash") {
        wildcardCount += 1;
      }
    }
    if (wildcardCount <= 1) {
      let pattern = "";
      for (const token of tokens) {
        switch (token.kind) {
          case "literal":
            pattern += token.text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
            break;
          case "anyChar":
            pattern += "[^/]";
            break;
          case "star":
            pattern += "[^/]*";
            break;
          case "globstar":
            pattern += ".*";
            break;
          case "globstarSlash":
            pattern += "(?:.*/)?";
            break;
        }
      }
      const regex = new RegExp(`^${pattern}$`);
      compiled = (path) => regex.test(path);
    } else {
      compiled = (path) => matchGlobTokens(tokens, path);
    }
  }

  if (globCache.size >= MAX_MATE_GLOB_CACHE_ENTRIES) {
    const oldestKey = globCache.keys().next().value;
    if (oldestKey !== undefined) {
      globCache.delete(oldestKey);
    }
  }
  globCache.set(glob, compiled);
  return compiled;
}

function compileScopeMatcher(glob: string): CompiledGlobMatcher | null {
  // "./apps/web" names the same folder as "apps/web".
  const trimmed = glob.trim().replace(/^\.\//, "");
  if (!trimmed) return null;
  // A bare folder ("apps/web") covers everything inside it.
  if (!trimmed.includes("*") && !trimmed.includes("?")) {
    const folder = trimmed.replace(/\/+$/, "");
    const folderPrefix = `${folder}/`;
    return (normalized) => normalized === folder || normalized.startsWith(folderPrefix);
  }
  return compileGlob(trimmed);
}

function normalizeScopePath(path: string): string {
  const slashNormalized = path.includes("\\") ? path.replace(/\\/g, "/") : path;
  return slashNormalized.startsWith("./") ? slashNormalized.slice(2) : slashNormalized;
}

/** True when `path` (repository-relative, `/`-separated) is inside any of `globs`. */
export function mateScopePathMatches(path: string, globs: readonly string[]): boolean {
  if (globs.length === 0) return true;
  const normalized = normalizeScopePath(path);
  for (let i = 0; i < globs.length; i += 1) {
    const matcher = compileScopeMatcher(globs[i]!);
    if (matcher && matcher(normalized)) {
      return true;
    }
  }
  return false;
}

/** The changed files a task touched outside its mate's path scope (empty scope: none). */
export function filesOutsideMateScope(
  files: readonly string[],
  globs: readonly string[],
): readonly string[] {
  if (globs.length === 0 || files.length === 0) return [];
  const matchers: CompiledGlobMatcher[] = [];
  for (let i = 0; i < globs.length; i += 1) {
    const matcher = compileScopeMatcher(globs[i]!);
    if (matcher) {
      matchers.push(matcher);
    }
  }
  if (matchers.length === 0) {
    return [...files];
  }
  const outside: string[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    const normalized = normalizeScopePath(file);
    let matched = false;
    for (let j = 0; j < matchers.length; j += 1) {
      if (matchers[j]!(normalized)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      outside.push(file);
    }
  }
  return outside;
}

// ── Engines ──────────────────────────────────────────────────────────

/**
 * The model a new mate starts on: its provider's economy model when the provider has one in
 * `availableSlugs`, else `null` (keep the user's choice). Never upgrades a choice silently.
 */
export function economyModelSlug(
  provider: string,
  availableSlugs: readonly string[],
): string | null {
  const has = (slug: string) => availableSlugs.includes(slug);
  if (provider === "codex") {
    if (has("gpt-6-luna")) return "gpt-6-luna";
    return availableSlugs.find((slug) => slug.endsWith("-mini")) ?? null;
  }
  if (provider === "claudeAgent") {
    return availableSlugs.find((slug) => slug.includes("sonnet")) ?? null;
  }
  return null;
}
