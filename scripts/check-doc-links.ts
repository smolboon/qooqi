// FILE: check-doc-links.ts
// Purpose: Verifies relative Markdown links (`[label](path#anchor)`) across root
//          `*.md` and `docs/**/*.md`, skipping fenced code blocks, inline code,
//          and external URLs, checking target file existence and GitHub-style
//          heading anchors. Reports pre-existing broken links transparently via
//          an explicit reviewed baseline file if present.
// Layer: Documentation reliability verification CLI & library (zero runtime dependencies).
// Usage: node scripts/check-doc-links.ts [--root <dir>] [--baseline <path>] [--no-baseline] [--update-baseline] [--strict] [--json]

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const EXTERNAL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const LOCAL_MACHINE_ABSOLUTE_PATH_PATTERN =
  /^\/(?:Users|home|private|tmp|var|opt|etc|Volumes|mnt)\//;
const FENCE_OPEN_PATTERN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_PATTERN = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const SETEXT_UNDERLINE_PATTERN = /^[ ]{0,3}(=+|-+)[ \t]*$/;
const LINE_ANCHOR_PATTERN = /^l\d+(?:-l?\d+)?$/i;
const HTML_ID_PATTERN = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
const HTML_ANCHOR_NAME_PATTERN = /<a\b[^>]*\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;

const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx", ".markdown"]);

export interface ExtractedMarkdownLink {
  readonly line: number;
  readonly label: string;
  readonly rawTarget: string;
}

export type BrokenLinkReason =
  | "missing_file"
  | "missing_anchor"
  | "outside_repo"
  | "absolute_local_path";

export interface BrokenDocLink {
  readonly source: string;
  readonly line: number;
  readonly target: string;
  readonly resolvedPath: string;
  readonly anchor: string | null;
  readonly reason: BrokenLinkReason;
}

export interface ReviewedBrokenLinkEntry {
  readonly source: string;
  readonly target?: string;
  readonly targetSha256?: string;
  readonly reason: BrokenLinkReason;
}

export interface DocLinksBaselineFile {
  readonly schemaVersion: 1;
  readonly note: string;
  readonly reviewedBrokenLinks: readonly ReviewedBrokenLinkEntry[];
}

export interface DocLinksCheckResult {
  readonly schemaVersion: 1;
  readonly scannedFiles: number;
  readonly checkedLinks: number;
  readonly brokenLinks: readonly BrokenDocLink[];
  readonly newBrokenLinks: readonly BrokenDocLink[];
  readonly baselinedBrokenLinks: readonly BrokenDocLink[];
  readonly staleBaselineEntries: readonly ReviewedBrokenLinkEntry[];
  readonly passed: boolean;
}

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join("/");
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function collectMarkdownFiles(rootDir: string): string[] {
  const root = resolve(rootDir);
  const files: string[] = [];

  for (const entry of readdirSync(root, { withFileTypes: true }).toSorted((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  )) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      files.push(join(root, entry.name));
    }
  }

  const docsDir = join(root, "docs");
  if (existsSync(docsDir)) {
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true }).toSorted((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      )) {
        if (entry.isSymbolicLink()) continue;
        const fullPath = join(directory, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
          walk(fullPath);
          continue;
        }
        if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
          files.push(fullPath);
        }
      }
    };
    walk(docsDir);
  }

  return files;
}

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

function matchFenceOpen(line: string): FenceState | null {
  const match = FENCE_OPEN_PATTERN.exec(line);
  if (!match?.[1]) return null;
  const marker = match[1];
  const info = match[2] ?? "";
  const char = marker[0] as "`" | "~";
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const trimmed = line.replace(/^[ ]{0,3}/, "").trimEnd();
  if (trimmed.length < fence.length) return false;
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed[index] !== fence.char) return false;
  }
  return true;
}

function stripInlineMarkdownForSlug(headingText: string): string {
  return headingText
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[\s(])\*([^*]+)\*(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/(^|[\s(])_([^_]+)_(?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1");
}

/**
 * Computes a GitHub-compatible Markdown heading slug.
 */
export function githubHeadingSlug(headingText: string): string {
  const plain = stripInlineMarkdownForSlug(headingText).trim().toLowerCase();
  return plain
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "")
    .trim()
    .replaceAll(" ", "-");
}

/**
 * Extracts all valid GitHub heading slugs and explicit HTML `id` / `<a name>`
 * anchors from a Markdown document, skipping fenced code blocks.
 */
export function extractMarkdownAnchors(markdown: string): ReadonlySet<string> {
  const anchors = new Set<string>();
  const slugCounts = new Map<string, number>();
  const lines = markdown.split(/\r?\n/);

  let fence: FenceState | null = null;
  let previousNonEmptyHeadingCandidate: string | null = null;

  const registerSlug = (rawHeading: string): void => {
    const baseSlug = githubHeadingSlug(rawHeading);
    if (baseSlug.length === 0) return;
    const seenCount = slugCounts.get(baseSlug) ?? 0;
    slugCounts.set(baseSlug, seenCount + 1);
    anchors.add(seenCount === 0 ? baseSlug : `${baseSlug}-${seenCount}`);
  };

  for (const rawLine of lines) {
    if (fence !== null) {
      if (isFenceClose(rawLine, fence)) {
        fence = null;
      }
      previousNonEmptyHeadingCandidate = null;
      continue;
    }

    const opened = matchFenceOpen(rawLine);
    if (opened !== null) {
      fence = opened;
      previousNonEmptyHeadingCandidate = null;
      continue;
    }

    for (const match of rawLine.matchAll(HTML_ID_PATTERN)) {
      const value = (match[1] ?? match[2] ?? "").trim().toLowerCase();
      if (value) anchors.add(value);
    }
    for (const match of rawLine.matchAll(HTML_ANCHOR_NAME_PATTERN)) {
      const value = (match[1] ?? match[2] ?? "").trim().toLowerCase();
      if (value) anchors.add(value);
    }

    const atx = ATX_HEADING_PATTERN.exec(rawLine);
    if (atx?.[2]) {
      registerSlug(atx[2]);
      previousNonEmptyHeadingCandidate = null;
      continue;
    }

    if (previousNonEmptyHeadingCandidate !== null && SETEXT_UNDERLINE_PATTERN.test(rawLine)) {
      registerSlug(previousNonEmptyHeadingCandidate);
      previousNonEmptyHeadingCandidate = null;
      continue;
    }

    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith(">") || /^[-*+]\s/.test(trimmed)) {
      previousNonEmptyHeadingCandidate = null;
    } else {
      previousNonEmptyHeadingCandidate = trimmed;
    }
  }

  return anchors;
}

function parseLinkDestination(
  line: string,
  openParenIndex: number,
): { readonly destination: string; readonly endIndex: number } | null {
  let cursor = openParenIndex + 1;
  while (cursor < line.length && (line[cursor] === " " || line[cursor] === "\t")) {
    cursor += 1;
  }
  if (cursor >= line.length) return null;

  if (line[cursor] === "<") {
    const closeAngle = line.indexOf(">", cursor + 1);
    if (closeAngle === -1) return null;
    const destination = line.slice(cursor + 1, closeAngle).trim();
    let after = closeAngle + 1;
    while (after < line.length && line[after] !== ")") {
      after += 1;
    }
    if (after >= line.length) return null;
    return { destination, endIndex: after };
  }

  let depth = 0;
  const start = cursor;
  let destEnd = -1;
  while (cursor < line.length) {
    const ch = line[cursor];
    if (ch === "\\" && cursor + 1 < line.length) {
      cursor += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth === 0) {
        if (destEnd === -1) destEnd = cursor;
        return { destination: line.slice(start, destEnd).trim(), endIndex: cursor };
      }
      depth -= 1;
    } else if ((ch === " " || ch === "\t") && depth === 0 && destEnd === -1) {
      destEnd = cursor;
    }
    cursor += 1;
  }
  return null;
}

function extractInlineLinksFromLine(line: string, lineNumber: number): ExtractedMarkdownLink[] {
  const results: ExtractedMarkdownLink[] = [];
  let cursor = 0;

  while (cursor < line.length) {
    const ch = line[cursor];

    if (ch === "\\" && cursor + 1 < line.length) {
      cursor += 2;
      continue;
    }

    if (ch === "`") {
      let tickCount = 1;
      while (line[cursor + tickCount] === "`") tickCount += 1;
      const closing = line.indexOf("`".repeat(tickCount), cursor + tickCount);
      if (closing !== -1) {
        cursor = closing + tickCount;
        continue;
      }
      cursor += tickCount;
      continue;
    }

    if (ch === "[") {
      let depth = 1;
      let scan = cursor + 1;
      let matchedClose = -1;
      while (scan < line.length) {
        const inner = line[scan];
        if (inner === "\\" && scan + 1 < line.length) {
          scan += 2;
          continue;
        }
        if (inner === "`") {
          let tickCount = 1;
          while (line[scan + tickCount] === "`") tickCount += 1;
          const closing = line.indexOf("`".repeat(tickCount), scan + tickCount);
          if (closing !== -1) {
            scan = closing + tickCount;
            continue;
          }
          scan += tickCount;
          continue;
        }
        if (inner === "[") {
          depth += 1;
        } else if (inner === "]") {
          depth -= 1;
          if (depth === 0) {
            matchedClose = scan;
            break;
          }
        }
        scan += 1;
      }

      if (matchedClose !== -1 && line[matchedClose + 1] === "(") {
        const label = line.slice(cursor + 1, matchedClose);
        const parsedDest = parseLinkDestination(line, matchedClose + 1);
        if (parsedDest !== null) {
          if (label.includes("](")) {
            results.push(...extractInlineLinksFromLine(label, lineNumber));
          }
          results.push({
            line: lineNumber,
            label,
            rawTarget: parsedDest.destination,
          });
          cursor = parsedDest.endIndex + 1;
          continue;
        }
      }
    }

    cursor += 1;
  }

  return results;
}

/**
 * Extracts all inline Markdown links (`[label](target)` and `![alt](target)`)
 * while skipping fenced code blocks and inline code spans.
 */
export function extractMarkdownLinks(markdown: string): ExtractedMarkdownLink[] {
  const links: ExtractedMarkdownLink[] = [];
  const lines = markdown.split(/\r?\n/);
  let fence: FenceState | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    if (fence !== null) {
      if (isFenceClose(rawLine, fence)) {
        fence = null;
      }
      continue;
    }

    const opened = matchFenceOpen(rawLine);
    if (opened !== null) {
      fence = opened;
      continue;
    }

    links.push(...extractInlineLinksFromLine(rawLine, index + 1));
  }

  return links;
}

export function isExternalOrNonRelativeTarget(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith("//")) return true;
  return EXTERNAL_SCHEME_PATTERN.test(trimmed);
}

function splitTargetAndAnchor(rawTarget: string): {
  readonly pathPart: string;
  readonly anchorPart: string | null;
} {
  const hashIndex = rawTarget.indexOf("#");
  const withoutHash = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex);
  const anchorPart = hashIndex === -1 ? null : rawTarget.slice(hashIndex + 1);
  const queryIndex = withoutHash.indexOf("?");
  const pathPart = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  return { pathPart, anchorPart };
}

function isInsideRepoRoot(candidatePath: string, rootDir: string): boolean {
  const normalizedRoot = resolve(rootDir);
  const normalizedCandidate = resolve(candidatePath);
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${sep}`)
  );
}

function baselineKeyFromEntry(entry: ReviewedBrokenLinkEntry): string {
  const targetDigest = entry.targetSha256 ?? sha256Hex(entry.target ?? "");
  return `${entry.source}\0${targetDigest}\0${entry.reason}`;
}

function baselineKeyFromBroken(broken: BrokenDocLink): string {
  return `${broken.source}\0${sha256Hex(broken.target)}\0${broken.reason}`;
}

const VALID_REASONS = new Set<string>([
  "missing_file",
  "missing_anchor",
  "outside_repo",
  "absolute_local_path",
]);

export function loadDocLinksBaseline(baselinePath: string): readonly ReviewedBrokenLinkEntry[] {
  if (!existsSync(baselinePath)) return [];
  const parsed = JSON.parse(readFileSync(baselinePath, "utf8")) as Partial<DocLinksBaselineFile>;
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.reviewedBrokenLinks)) {
    throw new Error(`Invalid doc-links baseline format at ${baselinePath}.`);
  }
  const entries: ReviewedBrokenLinkEntry[] = [];
  for (const entry of parsed.reviewedBrokenLinks) {
    const hasTarget = typeof entry.target === "string" && entry.target.length > 0;
    const hasHash =
      typeof entry.targetSha256 === "string" && /^[0-9a-f]{64}$/.test(entry.targetSha256);
    if (
      typeof entry.source !== "string" ||
      (!hasTarget && !hasHash) ||
      !VALID_REASONS.has(entry.reason)
    ) {
      throw new Error(`Invalid entry in doc-links baseline at ${baselinePath}.`);
    }
    const normalized: {
      source: string;
      target?: string;
      targetSha256?: string;
      reason: BrokenLinkReason;
    } = {
      source: entry.source,
      reason: entry.reason,
    };
    if (hasTarget && entry.target !== undefined) normalized.target = entry.target;
    if (hasHash && entry.targetSha256 !== undefined) normalized.targetSha256 = entry.targetSha256;
    entries.push(normalized);
  }
  return entries;
}

export interface VerifyDocLinksOptions {
  readonly rootDir: string;
  readonly markdownFiles?: readonly string[];
  readonly baselineEntries?: readonly ReviewedBrokenLinkEntry[];
  readonly failOnStaleBaseline?: boolean;
}

export function verifyDocLinks(options: VerifyDocLinksOptions): DocLinksCheckResult {
  const rootDir = resolve(options.rootDir);
  const markdownFiles = options.markdownFiles
    ? options.markdownFiles.map((file) => resolve(rootDir, file))
    : collectMarkdownFiles(rootDir);

  const anchorCache = new Map<string, ReadonlySet<string>>();
  const getAnchors = (filePath: string): ReadonlySet<string> => {
    const cached = anchorCache.get(filePath);
    if (cached) return cached;
    const computed = extractMarkdownAnchors(readFileSync(filePath, "utf8"));
    anchorCache.set(filePath, computed);
    return computed;
  };

  let checkedLinks = 0;
  const brokenLinks: BrokenDocLink[] = [];

  for (const sourceFile of markdownFiles) {
    const sourceRel = toPosixPath(relative(rootDir, sourceFile));
    const content = readFileSync(sourceFile, "utf8");
    const links = extractMarkdownLinks(content);

    for (const link of links) {
      if (isExternalOrNonRelativeTarget(link.rawTarget)) {
        continue;
      }

      checkedLinks += 1;
      const trimmedTarget = link.rawTarget.trim();
      const { pathPart, anchorPart } = splitTargetAndAnchor(trimmedTarget);
      const decodedPath = safeDecodeURIComponent(pathPart);

      if (LOCAL_MACHINE_ABSOLUTE_PATH_PATTERN.test(decodedPath)) {
        brokenLinks.push({
          source: sourceRel,
          line: link.line,
          target: trimmedTarget,
          resolvedPath: decodedPath,
          anchor: anchorPart,
          reason: "absolute_local_path",
        });
        continue;
      }

      const resolvedTarget =
        decodedPath === ""
          ? sourceFile
          : decodedPath.startsWith("/")
            ? resolve(rootDir, decodedPath.slice(1))
            : resolve(dirname(sourceFile), decodedPath);

      const resolvedRel = toPosixPath(relative(rootDir, resolvedTarget));

      if (!isInsideRepoRoot(resolvedTarget, rootDir)) {
        brokenLinks.push({
          source: sourceRel,
          line: link.line,
          target: trimmedTarget,
          resolvedPath: resolvedRel,
          anchor: anchorPart,
          reason: "outside_repo",
        });
        continue;
      }

      if (!existsSync(resolvedTarget)) {
        brokenLinks.push({
          source: sourceRel,
          line: link.line,
          target: trimmedTarget,
          resolvedPath: resolvedRel,
          anchor: anchorPart,
          reason: "missing_file",
        });
        continue;
      }

      if (anchorPart !== null && anchorPart.length > 0) {
        const normalizedAnchor = safeDecodeURIComponent(anchorPart).trim().toLowerCase();
        const targetStat = statSync(resolvedTarget);
        const isMarkdownTarget =
          targetStat.isFile() && MARKDOWN_EXTENSIONS.has(extname(resolvedTarget).toLowerCase());
        if (isMarkdownTarget && !LINE_ANCHOR_PATTERN.test(normalizedAnchor)) {
          const anchors = getAnchors(resolvedTarget);
          if (!anchors.has(normalizedAnchor)) {
            brokenLinks.push({
              source: sourceRel,
              line: link.line,
              target: trimmedTarget,
              resolvedPath: resolvedRel,
              anchor: normalizedAnchor,
              reason: "missing_anchor",
            });
          }
        }
      }
    }
  }

  const baselineEntries = options.baselineEntries ?? [];
  const baselineKeys = new Set(baselineEntries.map(baselineKeyFromEntry));
  const seenBaselineKeys = new Set<string>();

  const newBrokenLinks: BrokenDocLink[] = [];
  const baselinedBrokenLinks: BrokenDocLink[] = [];

  for (const broken of brokenLinks) {
    const key = baselineKeyFromBroken(broken);
    if (baselineKeys.has(key)) {
      seenBaselineKeys.add(key);
      baselinedBrokenLinks.push(broken);
    } else {
      newBrokenLinks.push(broken);
    }
  }

  const staleBaselineEntries = baselineEntries.filter(
    (entry) => !seenBaselineKeys.has(baselineKeyFromEntry(entry)),
  );

  const passed =
    newBrokenLinks.length === 0 &&
    !(options.failOnStaleBaseline && staleBaselineEntries.length > 0);

  return {
    schemaVersion: 1,
    scannedFiles: markdownFiles.length,
    checkedLinks,
    brokenLinks,
    newBrokenLinks,
    baselinedBrokenLinks,
    staleBaselineEntries,
    passed,
  };
}

export function buildBaselineFileFromBrokenLinks(
  brokenLinks: readonly BrokenDocLink[],
  note = "Explicitly reviewed pre-existing broken links in historical docs/changelogs. Absolute local-machine paths in immutable archives are hashed by SHA-256 to avoid copying machine usernames into tracked config. Fix links and prune via `node scripts/check-doc-links.ts --update-baseline`.",
): DocLinksBaselineFile {
  const unique = new Map<string, ReviewedBrokenLinkEntry>();
  for (const broken of brokenLinks) {
    const entry: ReviewedBrokenLinkEntry =
      broken.reason === "absolute_local_path"
        ? {
            source: broken.source,
            targetSha256: sha256Hex(broken.target),
            reason: broken.reason,
          }
        : {
            source: broken.source,
            target: broken.target,
            reason: broken.reason,
          };
    unique.set(baselineKeyFromEntry(entry), entry);
  }
  const sorted = [...unique.values()].toSorted((left, right) => {
    if (left.source !== right.source) return left.source < right.source ? -1 : 1;
    const leftId = left.target ?? left.targetSha256 ?? "";
    const rightId = right.target ?? right.targetSha256 ?? "";
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
    return left.reason < right.reason ? -1 : left.reason > right.reason ? 1 : 0;
  });
  return {
    schemaVersion: 1,
    note,
    reviewedBrokenLinks: sorted,
  };
}

interface ParsedCliArgs {
  readonly rootDir: string;
  readonly baselinePath: string;
  readonly useBaseline: boolean;
  readonly updateBaseline: boolean;
  readonly strict: boolean;
  readonly json: boolean;
  readonly help: boolean;
}

function parseCliArgs(argv: readonly string[], defaultRootDir: string): ParsedCliArgs {
  let rootDir = defaultRootDir;
  let baselinePath = resolve(defaultRootDir, "scripts/check-doc-links-baseline.json");
  let useBaseline = true;
  let updateBaseline = false;
  let strict = false;
  let json = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--no-baseline") {
      useBaseline = false;
      continue;
    }
    if (arg === "--update-baseline") {
      updateBaseline = true;
      continue;
    }
    if (arg === "--strict") {
      strict = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--root") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --root.");
      rootDir = resolve(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--root=")) {
      rootDir = resolve(arg.slice("--root=".length));
      continue;
    }
    if (arg === "--baseline") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --baseline.");
      baselinePath = resolve(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--baseline=")) {
      baselinePath = resolve(arg.slice("--baseline=".length));
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { rootDir, baselinePath, useBaseline, updateBaseline, strict, json, help };
}

function main(argv: readonly string[]): void {
  const defaultRootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const parsed = parseCliArgs(argv, defaultRootDir);

  if (parsed.help) {
    console.log(
      [
        "Usage: node scripts/check-doc-links.ts [options]",
        "",
        "Scans root *.md and docs/**/*.md for broken relative Markdown links and anchors.",
        "",
        "Options:",
        "  --root <dir>        Repository root directory",
        "  --baseline <path>   Reviewed pre-existing broken links baseline JSON path",
        "  --no-baseline       Ignore any baseline and report every broken link as a failure",
        "  --update-baseline   Write current broken links to the baseline file",
        "  --strict            Fail if any baseline entry is stale (already fixed)",
        "  --json              Emit machine-readable JSON output",
      ].join("\n"),
    );
    return;
  }

  if (parsed.updateBaseline) {
    const rawResult = verifyDocLinks({ rootDir: parsed.rootDir });
    const nextBaseline = buildBaselineFileFromBrokenLinks(rawResult.brokenLinks);
    writeFileSync(parsed.baselinePath, `${JSON.stringify(nextBaseline, null, 2)}\n`, "utf8");
    console.log(
      `Wrote ${nextBaseline.reviewedBrokenLinks.length} reviewed broken link(s) to ${parsed.baselinePath}.`,
    );
    return;
  }

  const baselineEntries = parsed.useBaseline ? loadDocLinksBaseline(parsed.baselinePath) : [];
  const result = verifyDocLinks({
    rootDir: parsed.rootDir,
    baselineEntries,
    failOnStaleBaseline: parsed.strict,
  });

  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Doc link check: scanned ${result.scannedFiles} Markdown files, checked ${result.checkedLinks} relative links (${result.newBrokenLinks.length} new broken, ${result.baselinedBrokenLinks.length} reviewed pre-existing).`,
    );
    for (const broken of result.newBrokenLinks) {
      console.error(`FAIL  ${broken.source}:${broken.line} -> ${broken.target} (${broken.reason})`);
    }
    if (result.baselinedBrokenLinks.length > 0) {
      console.warn(
        `NOTE  ${result.baselinedBrokenLinks.length} reviewed pre-existing broken link(s) tracked in ${toPosixPath(relative(parsed.rootDir, parsed.baselinePath))}.`,
      );
    }
    for (const stale of result.staleBaselineEntries) {
      const label = stale.target ?? `sha256:${(stale.targetSha256 ?? "").slice(0, 12)}`;
      console.warn(
        `WARN  Stale baseline entry (fixed): ${stale.source} -> ${label} (${stale.reason}). Run --update-baseline to tighten.`,
      );
    }
  }

  if (!result.passed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
