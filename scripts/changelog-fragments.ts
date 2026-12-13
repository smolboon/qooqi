// FILE: changelog-fragments.ts
// Purpose: Validates changelog.d/*.md fragments and deterministically assembles release notes.
// Layer: Release and PR changelog tooling

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

export const CHANGELOG_CATEGORIES = ["Added", "Changed", "Fixed", "Security", "Removed"] as const;

export type ChangelogCategory = (typeof CHANGELOG_CATEGORIES)[number];

const CATEGORY_SET = new Set<string>(CHANGELOG_CATEGORIES);
const ALLOWED_FRONTMATTER_KEYS = new Set(["category", "pr", "area"]);
const VALID_FILENAME_PATTERN = /^[a-z0-9][a-z0-9._-]*\.md$/;
const IGNORED_FILES = new Set(["README.md", ".gitkeep"]);

export interface ChangelogEntry {
  readonly category: ChangelogCategory;
  readonly text: string;
  readonly sourceFile: string;
  readonly pr?: number;
}

export interface FragmentValidationError {
  readonly file: string;
  readonly message: string;
}

export interface FragmentCheckResult {
  readonly ok: boolean;
  readonly filesChecked: readonly string[];
  readonly entries: readonly ChangelogEntry[];
  readonly errors: readonly FragmentValidationError[];
}

export interface AssembleOptions {
  readonly version: string;
  readonly date?: string;
}

function compareDeterministic(a: string, b: string): number {
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();
  if (lowerA < lowerB) return -1;
  if (lowerA > lowerB) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function parseBulletItems(lines: readonly string[]): {
  readonly bullets: readonly string[];
  readonly error?: string;
} {
  const bullets: string[] = [];
  let current: string[] | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      if (current) {
        bullets.push(current.join(" ").trim());
        current = null;
      }
      continue;
    }

    const bulletMatch = /^[-*]\s+(.+)$/.exec(rawLine);
    if (bulletMatch?.[1]) {
      if (current) {
        bullets.push(current.join(" ").trim());
      }
      current = [bulletMatch[1].trim()];
      continue;
    }

    if (current && /^\s{2,}\S/.test(rawLine)) {
      current.push(trimmed);
      continue;
    }

    return {
      bullets: [],
      error: `Expected a Markdown bullet item ("- ..."), found: ${JSON.stringify(trimmed)}`,
    };
  }

  if (current) {
    bullets.push(current.join(" ").trim());
  }

  return { bullets: bullets.filter((item) => item.length > 0) };
}

function parseFrontmatterFragment(
  file: string,
  normalized: string,
): {
  readonly entries: readonly ChangelogEntry[];
  readonly errors: readonly FragmentValidationError[];
} {
  const errors: FragmentValidationError[] = [];
  const lines = normalized.split("\n");
  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      closingIndex = i;
      break;
    }
  }
  if (closingIndex === -1) {
    return {
      entries: [],
      errors: [{ file, message: "Unclosed YAML frontmatter block (missing closing '---')." }],
    };
  }

  const frontmatter = new Map<string, string>();
  for (const rawLine of lines.slice(1, closingIndex)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const colonIndex = trimmed.indexOf(":");
    if (colonIndex <= 0) {
      errors.push({ file, message: `Invalid frontmatter line: ${JSON.stringify(trimmed)}` });
      continue;
    }
    const key = trimmed.slice(0, colonIndex).trim();
    let value = trimmed.slice(colonIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    }
    if (!ALLOWED_FRONTMATTER_KEYS.has(key)) {
      errors.push({
        file,
        message: `Unknown frontmatter key "${key}" (allowed: ${[...ALLOWED_FRONTMATTER_KEYS].join(", ")}).`,
      });
      continue;
    }
    if (frontmatter.has(key)) {
      errors.push({ file, message: `Duplicate frontmatter key "${key}".` });
      continue;
    }
    frontmatter.set(key, value);
  }

  const rawCategory = frontmatter.get("category");
  if (!rawCategory || !CATEGORY_SET.has(rawCategory)) {
    errors.push({
      file,
      message: `Frontmatter "category" must be one of: ${CHANGELOG_CATEGORIES.join(", ")} (got ${JSON.stringify(rawCategory ?? "")}).`,
    });
  }

  let prNumber: number | undefined;
  const rawPr = frontmatter.get("pr");
  if (rawPr !== undefined) {
    if (!/^[1-9]\d*$/.test(rawPr)) {
      errors.push({
        file,
        message: `Frontmatter "pr" must be a positive integer (got ${JSON.stringify(rawPr)}).`,
      });
    } else {
      prNumber = Number(rawPr);
    }
  }

  const bodyLines = lines.slice(closingIndex + 1);
  const parsedBullets = parseBulletItems(bodyLines);
  if (parsedBullets.error) {
    errors.push({ file, message: parsedBullets.error });
  } else if (parsedBullets.bullets.length === 0) {
    errors.push({ file, message: "Fragment body must contain at least one bullet entry." });
  }

  if (errors.length > 0 || !rawCategory || !CATEGORY_SET.has(rawCategory)) {
    return { entries: [], errors };
  }

  const category = rawCategory as ChangelogCategory;
  const entries: ChangelogEntry[] = parsedBullets.bullets.map((text) =>
    prNumber !== undefined
      ? { category, text, sourceFile: file, pr: prNumber }
      : { category, text, sourceFile: file },
  );

  return { entries, errors: [] };
}

function parseSectionedFragment(
  file: string,
  normalized: string,
): {
  readonly entries: readonly ChangelogEntry[];
  readonly errors: readonly FragmentValidationError[];
} {
  const errors: FragmentValidationError[] = [];
  const entries: ChangelogEntry[] = [];
  const lines = normalized.split("\n");

  let activeCategory: ChangelogCategory | null = null;
  let sectionLines: string[] = [];
  const seenCategories = new Set<ChangelogCategory>();

  const flushSection = (): void => {
    if (!activeCategory) return;
    const parsed = parseBulletItems(sectionLines);
    if (parsed.error) {
      errors.push({ file, message: `[${activeCategory}] ${parsed.error}` });
    } else if (parsed.bullets.length === 0) {
      errors.push({
        file,
        message: `Section "## ${activeCategory}" must contain at least one bullet entry.`,
      });
    } else {
      for (const text of parsed.bullets) {
        entries.push({ category: activeCategory, text, sourceFile: file });
      }
    }
    sectionLines = [];
  };

  for (const rawLine of lines) {
    const headingMatch = /^##\s+(.+?)\s*$/.exec(rawLine);
    if (headingMatch?.[1]) {
      flushSection();
      const heading = headingMatch[1];
      if (!CATEGORY_SET.has(heading)) {
        errors.push({
          file,
          message: `Unknown section heading "## ${heading}" (allowed: ${CHANGELOG_CATEGORIES.join(", ")}).`,
        });
        activeCategory = null;
      } else {
        const category = heading as ChangelogCategory;
        if (seenCategories.has(category)) {
          errors.push({ file, message: `Duplicate section heading "## ${category}".` });
        }
        seenCategories.add(category);
        activeCategory = category;
      }
      continue;
    }

    if (activeCategory === null) {
      if (rawLine.trim().length > 0) {
        errors.push({
          file,
          message:
            'Fragment must start with YAML frontmatter ("---") or a category heading ("## Added", "## Changed", "## Fixed", "## Security", "## Removed").',
        });
        return { entries: [], errors };
      }
      continue;
    }

    sectionLines.push(rawLine);
  }

  flushSection();

  if (entries.length === 0 && errors.length === 0) {
    errors.push({ file, message: "Fragment contains no changelog entries." });
  }

  return { entries: errors.length === 0 ? entries : [], errors };
}

export function parseFragmentContent(
  file: string,
  content: string,
): {
  readonly entries: readonly ChangelogEntry[];
  readonly errors: readonly FragmentValidationError[];
} {
  const normalized = content.replaceAll("\r\n", "\n").trim();
  if (normalized.length === 0) {
    return {
      entries: [],
      errors: [{ file, message: "Fragment file is empty." }],
    };
  }
  if (normalized.startsWith("---\n") || normalized === "---") {
    return parseFrontmatterFragment(file, normalized);
  }
  return parseSectionedFragment(file, normalized);
}

export function checkChangelogFragments(dir: string): FragmentCheckResult {
  const resolvedDir = path.resolve(dir);
  if (!fs.existsSync(resolvedDir)) {
    return {
      ok: false,
      filesChecked: [],
      entries: [],
      errors: [
        {
          file: resolvedDir,
          message: `Changelog fragments directory does not exist: ${resolvedDir}`,
        },
      ],
    };
  }

  const rawEntries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const filesChecked: string[] = [];
  const entries: ChangelogEntry[] = [];
  const errors: FragmentValidationError[] = [];

  for (const dirent of rawEntries.toSorted((a, b) => compareDeterministic(a.name, b.name))) {
    if (IGNORED_FILES.has(dirent.name)) continue;

    if (!dirent.isFile()) {
      errors.push({
        file: dirent.name,
        message: `Unexpected non-file entry "${dirent.name}" in changelog.d/.`,
      });
      continue;
    }

    if (!VALID_FILENAME_PATTERN.test(dirent.name)) {
      errors.push({
        file: dirent.name,
        message: `Invalid fragment filename "${dirent.name}" (expected lowercase [a-z0-9._-]+.md).`,
      });
      continue;
    }

    filesChecked.push(dirent.name);
    const content = fs.readFileSync(path.join(resolvedDir, dirent.name), "utf8");
    const parsed = parseFragmentContent(dirent.name, content);
    errors.push(...parsed.errors);
    entries.push(...parsed.entries);
  }

  return {
    ok: errors.length === 0,
    filesChecked,
    entries,
    errors,
  };
}

function formatEntryBullet(entry: ChangelogEntry): string {
  if (entry.pr !== undefined && !entry.text.includes(`#${entry.pr}`)) {
    return `- ${entry.text} (#${entry.pr})`;
  }
  return `- ${entry.text}`;
}

export function renderReleaseNotes(
  entries: readonly ChangelogEntry[],
  options: AssembleOptions,
): string {
  const version = options.version.trim();
  if (version.length === 0 || /[\r\n]/.test(version)) {
    throw new Error(`Invalid release version: ${JSON.stringify(options.version)}`);
  }

  const date = options.date?.trim() || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid release date "${date}" (expected YYYY-MM-DD).`);
  }

  const byCategory = new Map<ChangelogCategory, ChangelogEntry[]>();
  for (const category of CHANGELOG_CATEGORIES) {
    byCategory.set(category, []);
  }
  for (const entry of entries) {
    byCategory.get(entry.category)?.push(entry);
  }

  const lines: string[] = [`## ${version} (${date})`];
  let hasEntries = false;

  for (const category of CHANGELOG_CATEGORIES) {
    const categoryEntries = byCategory.get(category) ?? [];
    if (categoryEntries.length === 0) continue;
    hasEntries = true;
    lines.push("", `### ${category}`, "");
    const sorted = categoryEntries.toSorted(
      (a, b) =>
        compareDeterministic(a.text, b.text) || compareDeterministic(a.sourceFile, b.sourceFile),
    );
    for (const entry of sorted) {
      lines.push(formatEntryBullet(entry));
    }
  }

  if (!hasEntries) {
    lines.push("", "_No changelog fragments for this release._");
  }

  return `${lines.join("\n")}\n`;
}

export function assembleChangelogFragments(
  dir: string,
  options: AssembleOptions,
): {
  readonly ok: boolean;
  readonly markdown: string;
  readonly filesConsumed: readonly string[];
  readonly errors: readonly FragmentValidationError[];
} {
  const checked = checkChangelogFragments(dir);
  if (!checked.ok) {
    return {
      ok: false,
      markdown: "",
      filesConsumed: [],
      errors: checked.errors,
    };
  }
  const markdown = renderReleaseNotes(checked.entries, options);
  return {
    ok: true,
    markdown,
    filesConsumed: checked.filesChecked,
    errors: [],
  };
}

interface ParsedCliArgs {
  readonly mode: "check" | "assemble";
  readonly dir: string;
  readonly version?: string;
  readonly date?: string;
  readonly writePath?: string;
  readonly clean: boolean;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let mode: "check" | "assemble" | null = null;
  let dir = path.resolve(import.meta.dirname, "../changelog.d");
  let version: string | undefined;
  let date: string | undefined;
  let writePath: string | undefined;
  let clean = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--check") {
      mode = "check";
    } else if (arg === "--assemble") {
      mode = "assemble";
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--assemble requires a <version> argument.");
      }
      version = next;
      i += 1;
    } else if (arg === "--dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--dir requires a <path> argument.");
      }
      dir = path.resolve(next);
      i += 1;
    } else if (arg === "--date") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--date requires a YYYY-MM-DD argument.");
      }
      date = next;
      i += 1;
    } else if (arg === "--write") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--write requires an output file path.");
      }
      writePath = path.resolve(next);
      i += 1;
    } else if (arg === "--clean") {
      clean = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!mode) {
    throw new Error(
      "Usage: node scripts/changelog-fragments.ts [--check | --assemble <version>] [--dir <path>] [--date YYYY-MM-DD] [--write <file> [--clean]]",
    );
  }
  if (clean && (!writePath || mode !== "assemble")) {
    throw new Error("--clean can only be used together with --assemble <version> --write <file>.");
  }

  return {
    mode,
    dir,
    ...(version !== undefined ? { version } : {}),
    ...(date !== undefined ? { date } : {}),
    ...(writePath !== undefined ? { writePath } : {}),
    clean,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.mode === "check") {
      const result = checkChangelogFragments(parsed.dir);
      if (!result.ok) {
        console.error("Changelog fragment validation failed:");
        for (const err of result.errors) {
          console.error(`  - ${err.file}: ${err.message}`);
        }
        process.exit(1);
      }
      console.log(
        `Changelog fragments valid (${result.filesChecked.length} files, ${result.entries.length} entries).`,
      );
    } else {
      const assembled = assembleChangelogFragments(parsed.dir, {
        version: parsed.version!,
        ...(parsed.date !== undefined ? { date: parsed.date } : {}),
      });
      if (!assembled.ok) {
        console.error("Cannot assemble release notes due to invalid fragments:");
        for (const err of assembled.errors) {
          console.error(`  - ${err.file}: ${err.message}`);
        }
        process.exit(1);
      }
      if (parsed.writePath) {
        fs.writeFileSync(parsed.writePath, assembled.markdown, "utf8");
        if (parsed.clean) {
          for (const filename of assembled.filesConsumed) {
            fs.rmSync(path.join(parsed.dir, filename));
          }
        }
        console.log(
          `Wrote release notes to ${parsed.writePath} (${assembled.filesConsumed.length} fragments${parsed.clean ? ", cleaned" : ""}).`,
        );
      } else {
        process.stdout.write(assembled.markdown);
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
