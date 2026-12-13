// FILE: update-release-staging.ts
// Purpose: Safely updates ONLY `stagingPercentage` in electron-builder desktop
//          updater YAML manifests while verifying all other fields stay intact
//          and refusing retired Beta versions.
// Layer: Release operations CLI & library (zero runtime dependencies).
// Usage: node scripts/update-release-staging.ts --manifest <path> --percentage <0..100> [--dry-run] [--json]

import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { RETIRED_BETA_RELEASE_ERROR } from "./lib/release-update-policy.ts";

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const PERCENTAGE_STRING_PATTERN = /^(?:100|[1-9]\d|\d)$/;
const TOP_LEVEL_KEY_PATTERN = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/;
const BLOCK_SCALAR_HEADER_PATTERN = /^[|>][+-]?\d*$/;

export interface ParsedManifestFileEntry {
  readonly url: string;
  readonly sha512: string;
  readonly size?: number;
  readonly extras: Readonly<Record<string, string>>;
}

export interface ParsedReleaseManifest {
  readonly version: string;
  readonly files: readonly ParsedManifestFileEntry[];
  readonly path?: string;
  readonly sha512?: string;
  readonly releaseDate?: string;
  readonly stagingPercentage?: number;
  readonly otherFields: Readonly<Record<string, string>>;
}

export interface ManifestStagingUpdateSummary {
  readonly manifestPath: string;
  readonly version: string;
  readonly previousStagingPercentage: number | null;
  readonly nextStagingPercentage: number | null;
  readonly requestedPercentage: number;
  readonly rolloutMode: "paused" | "staged" | "full";
  readonly changed: boolean;
  readonly dryRun: boolean;
}

function unquoteYamlScalar(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll("\\n", "\n")
      .replaceAll("\\\\", "\\");
  }
  return trimmed;
}

function rejectYamlAliasesOrDirectives(line: string, lineNumber: number): void {
  const trimmed = line.trim();
  if (trimmed.startsWith("%")) {
    throw new Error(`Unsupported YAML directive on line ${lineNumber}: '${trimmed}'.`);
  }
  if ((trimmed === "---" || trimmed === "...") && lineNumber > 1) {
    throw new Error(`Multi-document YAML is not permitted (line ${lineNumber}).`);
  }
}

function assertNotRetiredBetaVersion(version: string): void {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) {
    throw new Error(`Invalid release manifest version: '${version}'.`);
  }
  const prerelease = match[4];
  const prereleaseId = prerelease?.split(".")[0];
  if (prereleaseId?.toLowerCase() === "beta") {
    throw new Error(RETIRED_BETA_RELEASE_ERROR);
  }
}

export function assertValidStagingPercentage(stagingPercentage: number): number {
  if (
    typeof stagingPercentage !== "number" ||
    !Number.isInteger(stagingPercentage) ||
    stagingPercentage < 0 ||
    stagingPercentage > 100
  ) {
    throw new Error(
      `Invalid stagingPercentage: expected an integer between 0 and 100, received ${String(stagingPercentage)}.`,
    );
  }
  return stagingPercentage;
}

export function parseStagingPercentage(rawValue: string): number {
  const trimmed = rawValue.trim();
  if (!PERCENTAGE_STRING_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid staging percentage '${rawValue}': expected an integer between 0 and 100.`,
    );
  }
  return assertValidStagingPercentage(Number(trimmed));
}

function classifyRolloutMode(percentage: number): "paused" | "staged" | "full" {
  if (percentage === 0) return "paused";
  if (percentage === 100) return "full";
  return "staged";
}

interface RawSplitLines {
  readonly eol: "\r\n" | "\n";
  readonly hasTrailingNewline: boolean;
  readonly lines: string[];
}

function splitPreservingEol(content: string): RawSplitLines {
  const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNewline = content.endsWith("\n");
  const normalized = content.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (hasTrailingNewline && lines.at(-1) === "") {
    lines.pop();
  }
  return { eol, hasTrailingNewline, lines };
}

function joinPreservingEol(
  lines: readonly string[],
  eol: "\r\n" | "\n",
  hasTrailingNewline: boolean,
): string {
  return lines.join(eol) + (hasTrailingNewline ? eol : "");
}

interface MutableFileEntry {
  url?: string;
  sha512?: string;
  size?: number;
  extras: Record<string, string>;
}

function finalizeFileEntry(
  entry: MutableFileEntry | null,
  lineNumber: number,
): ParsedManifestFileEntry | null {
  if (entry === null) return null;
  if (!entry.url || !entry.sha512) {
    throw new Error(
      `Invalid updater manifest near line ${lineNumber}: each 'files' entry must include url and sha512.`,
    );
  }
  return {
    url: entry.url,
    sha512: entry.sha512,
    ...(entry.size !== undefined ? { size: entry.size } : {}),
    extras: entry.extras,
  };
}

/**
 * Parses and validates an electron-builder updater YAML manifest without
 * third-party dependencies so release rollout tooling can run in bare Node.
 */
export function parseReleaseManifest(yamlContent: string): ParsedReleaseManifest {
  if (typeof yamlContent !== "string" || yamlContent.trim().length === 0) {
    throw new Error("Release manifest content must be a non-empty YAML string.");
  }

  const { lines } = splitPreservingEol(yamlContent);
  const seenTopLevelKeys = new Set<string>();
  const files: ParsedManifestFileEntry[] = [];
  const otherFields: Record<string, string> = {};

  let version: string | undefined;
  let pathValue: string | undefined;
  let sha512Value: string | undefined;
  let releaseDate: string | undefined;
  let stagingPercentage: number | undefined;

  let activeBlockScalarKey: string | null = null;
  let blockScalarLines: string[] = [];
  let inFilesSection = false;
  let currentFile: MutableFileEntry | null = null;

  const flushBlockScalar = () => {
    if (activeBlockScalarKey !== null) {
      otherFields[activeBlockScalarKey] = blockScalarLines.join("\n");
      activeBlockScalarKey = null;
      blockScalarLines = [];
    }
  };

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const rawLine = lines[index] ?? "";
    const trimmedRight = rawLine.trimEnd();

    if (activeBlockScalarKey !== null) {
      if (trimmedRight.length === 0 || /^\s+/.test(rawLine)) {
        blockScalarLines.push(trimmedRight);
        continue;
      }
      flushBlockScalar();
    }

    if (trimmedRight.trim().length === 0 || trimmedRight.trimStart().startsWith("#")) {
      continue;
    }

    rejectYamlAliasesOrDirectives(trimmedRight, lineNumber);

    if (inFilesSection && /^\s+/.test(trimmedRight)) {
      const itemStart = /^\s+-\s+([A-Za-z][A-Za-z0-9_-]*):\s*(.+)$/.exec(trimmedRight);
      if (itemStart?.[1] && itemStart[2] !== undefined) {
        const completed = finalizeFileEntry(currentFile, lineNumber);
        if (completed) files.push(completed);
        currentFile = { extras: {} };
        assignFileField(currentFile, itemStart[1], itemStart[2], lineNumber);
        continue;
      }

      const itemProp = /^\s+([A-Za-z][A-Za-z0-9_-]*):\s*(.+)$/.exec(trimmedRight);
      if (itemProp?.[1] && itemProp[2] !== undefined) {
        if (currentFile === null) {
          throw new Error(
            `Invalid updater manifest at line ${lineNumber}: nested file property without a list item.`,
          );
        }
        assignFileField(currentFile, itemProp[1], itemProp[2], lineNumber);
        continue;
      }

      throw new Error(
        `Invalid updater manifest at line ${lineNumber}: unsupported line inside 'files': '${trimmedRight}'.`,
      );
    }

    if (inFilesSection) {
      const completed = finalizeFileEntry(currentFile, lineNumber);
      if (completed) files.push(completed);
      currentFile = null;
      inFilesSection = false;
    }

    if (/^\s/.test(trimmedRight)) {
      throw new Error(
        `Invalid updater manifest at line ${lineNumber}: unexpected indentation '${trimmedRight}'.`,
      );
    }

    if (trimmedRight === "---" && lineNumber === 1) {
      continue;
    }

    const match = TOP_LEVEL_KEY_PATTERN.exec(trimmedRight);
    if (!match?.[1]) {
      throw new Error(
        `Invalid updater manifest at line ${lineNumber}: unsupported top-level line '${trimmedRight}'.`,
      );
    }

    const key = match[1];
    const rawValue = (match[2] ?? "").trim();

    if (seenTopLevelKeys.has(key)) {
      throw new Error(`Invalid updater manifest at line ${lineNumber}: duplicate key '${key}'.`);
    }
    seenTopLevelKeys.add(key);

    if (rawValue.startsWith("&") || rawValue.startsWith("*")) {
      throw new Error(
        `Invalid updater manifest at line ${lineNumber}: YAML anchors and aliases are not permitted.`,
      );
    }

    if (key === "files") {
      if (rawValue.length > 0) {
        throw new Error(
          `Invalid updater manifest at line ${lineNumber}: 'files' must be a YAML sequence block.`,
        );
      }
      inFilesSection = true;
      continue;
    }

    if (BLOCK_SCALAR_HEADER_PATTERN.test(rawValue)) {
      if (
        key === "version" ||
        key === "path" ||
        key === "sha512" ||
        key === "releaseDate" ||
        key === "stagingPercentage"
      ) {
        throw new Error(
          `Invalid updater manifest at line ${lineNumber}: '${key}' must be an inline scalar.`,
        );
      }
      activeBlockScalarKey = key;
      blockScalarLines = [rawValue];
      continue;
    }

    const value = unquoteYamlScalar(rawValue);
    switch (key) {
      case "version":
        version = value;
        break;
      case "path":
        pathValue = value;
        break;
      case "sha512":
        sha512Value = value;
        break;
      case "releaseDate":
        releaseDate = value;
        break;
      case "stagingPercentage":
        stagingPercentage = parseStagingPercentage(value);
        break;
      default:
        otherFields[key] = rawValue;
        break;
    }
  }

  flushBlockScalar();
  if (inFilesSection) {
    const completed = finalizeFileEntry(currentFile, lines.length);
    if (completed) files.push(completed);
  }

  if (!version) {
    throw new Error("Invalid updater manifest: missing required 'version' field.");
  }
  assertNotRetiredBetaVersion(version);

  if (files.length === 0) {
    throw new Error("Invalid updater manifest: missing required 'files' entries.");
  }

  return {
    version,
    files,
    ...(pathValue !== undefined ? { path: pathValue } : {}),
    ...(sha512Value !== undefined ? { sha512: sha512Value } : {}),
    ...(releaseDate !== undefined ? { releaseDate } : {}),
    ...(stagingPercentage !== undefined ? { stagingPercentage } : {}),
    otherFields,
  };
}

function assignFileField(
  entry: MutableFileEntry,
  key: string,
  rawValue: string,
  lineNumber: number,
): void {
  const trimmed = rawValue.trim();
  if (trimmed.startsWith("&") || trimmed.startsWith("*")) {
    throw new Error(
      `Invalid updater manifest at line ${lineNumber}: YAML anchors and aliases are not permitted.`,
    );
  }
  const value = unquoteYamlScalar(trimmed);
  if (key === "url") {
    entry.url = value;
  } else if (key === "sha512") {
    entry.sha512 = value;
  } else if (key === "size") {
    if (!/^\d+$/.test(value)) {
      throw new Error(
        `Invalid updater manifest at line ${lineNumber}: file size must be a non-negative integer.`,
      );
    }
    entry.size = Number(value);
  } else {
    entry.extras[key] = trimmed;
  }
}

function findTopLevelKeyLineIndices(lines: readonly string[], targetKey: string): number[] {
  const matches: number[] = [];
  let inBlockScalar = false;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const trimmedRight = rawLine.trimEnd();

    if (inBlockScalar) {
      if (trimmedRight.length === 0 || /^\s+/.test(rawLine)) {
        continue;
      }
      inBlockScalar = false;
    }

    if (/^\s/.test(trimmedRight) || trimmedRight.trim().length === 0) {
      continue;
    }
    if (trimmedRight.trimStart().startsWith("#")) {
      continue;
    }

    const keyMatch = TOP_LEVEL_KEY_PATTERN.exec(trimmedRight);
    if (!keyMatch?.[1]) continue;

    const key = keyMatch[1];
    const rawValue = (keyMatch[2] ?? "").trim();
    if (key === targetKey) {
      matches.push(index);
    }
    if (BLOCK_SCALAR_HEADER_PATTERN.test(rawValue)) {
      inBlockScalar = true;
    }
  }

  return matches;
}

function stripStagingFields(manifest: ParsedReleaseManifest) {
  return {
    version: manifest.version,
    files: manifest.files,
    path: manifest.path,
    sha512: manifest.sha512,
    releaseDate: manifest.releaseDate,
    otherFields: manifest.otherFields,
  };
}

function assertSemanticIntegrityExceptStaging(
  before: ParsedReleaseManifest,
  after: ParsedReleaseManifest,
): void {
  if (JSON.stringify(stripStagingFields(before)) !== JSON.stringify(stripStagingFields(after))) {
    throw new Error(
      "Internal integrity check failed: non-staging manifest fields differed after update.",
    );
  }
}

function stripTopLevelStagingLines(lines: readonly string[]): string[] {
  const stagingIndices = new Set(findTopLevelKeyLineIndices(lines, "stagingPercentage"));
  return lines.filter((_, index) => !stagingIndices.has(index));
}

/**
 * Updates ONLY `stagingPercentage` in a release updater YAML manifest.
 * - `0`: pauses/halts rollout (`stagingPercentage: 0`).
 * - `1..99`: stages rollout to N% of installations (`stagingPercentage: N`).
 * - `100`: promotes to 100% full rollout by removing `stagingPercentage`
 *   (in electron-updater, absent `stagingPercentage` matches 100% of users,
 *   avoiding the `0xffffffff / 0xffffffff < 1` boundary miss).
 */
export function updateReleaseManifestStaging(
  yamlContent: string,
  stagingPercentage: number,
): string {
  const validatedPercentage = assertValidStagingPercentage(stagingPercentage);
  const beforeParsed = parseReleaseManifest(yamlContent);

  const { eol, hasTrailingNewline, lines } = splitPreservingEol(yamlContent);
  const existingStagingIndices = findTopLevelKeyLineIndices(lines, "stagingPercentage");
  if (existingStagingIndices.length > 1) {
    throw new Error("Invalid updater manifest: duplicate 'stagingPercentage' entries.");
  }

  const nextLines = [...lines];
  const existingIndex = existingStagingIndices[0];

  if (validatedPercentage === 100) {
    if (existingIndex !== undefined) {
      nextLines.splice(existingIndex, 1);
    }
  } else {
    const renderedLine = `stagingPercentage: ${validatedPercentage}`;
    if (existingIndex !== undefined) {
      nextLines[existingIndex] = renderedLine;
    } else {
      const releaseDateIndices = findTopLevelKeyLineIndices(nextLines, "releaseDate");
      const releaseDateIndex = releaseDateIndices[0];
      if (releaseDateIndex !== undefined) {
        nextLines.splice(releaseDateIndex, 0, renderedLine);
      } else {
        nextLines.push(renderedLine);
      }
    }
  }

  const updatedContent = joinPreservingEol(nextLines, eol, hasTrailingNewline);

  // Defense-in-depth: guarantee byte-for-byte preservation of every non-staging line
  // and full semantic equality of version, files, sha512, path, releaseDate, and extras.
  const beforeNonStaging = stripTopLevelStagingLines(lines);
  const afterSplit = splitPreservingEol(updatedContent);
  const afterNonStaging = stripTopLevelStagingLines(afterSplit.lines);
  if (
    beforeNonStaging.length !== afterNonStaging.length ||
    beforeNonStaging.some((line, index) => line !== afterNonStaging[index])
  ) {
    throw new Error(
      "Internal integrity check failed: non-staging lines changed during stagingPercentage update.",
    );
  }

  const afterParsed = parseReleaseManifest(updatedContent);
  assertSemanticIntegrityExceptStaging(beforeParsed, afterParsed);

  const expectedParsedStaging = validatedPercentage === 100 ? undefined : validatedPercentage;
  if (afterParsed.stagingPercentage !== expectedParsedStaging) {
    throw new Error(
      `Internal integrity check failed: expected stagingPercentage=${String(expectedParsedStaging)}, parsed ${String(afterParsed.stagingPercentage)}.`,
    );
  }

  return updatedContent;
}

function writeFileAtomically(filePath: string, content: string): void {
  const tempPath = join(
    dirname(filePath),
    `.${basename(filePath)}.staging-${process.pid}-${Date.now()}.tmp`,
  );
  writeFileSync(tempPath, content, "utf8");
  try {
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

export interface UpdateManifestFilesOptions {
  readonly manifestPaths: readonly string[];
  readonly stagingPercentage: number;
  readonly dryRun?: boolean;
}

export interface UpdateManifestFilesResult {
  readonly summaries: readonly ManifestStagingUpdateSummary[];
  readonly outputs: ReadonlyMap<string, string>;
}

export function updateReleaseManifestFiles(
  options: UpdateManifestFilesOptions,
): UpdateManifestFilesResult {
  const percentage = assertValidStagingPercentage(options.stagingPercentage);
  if (options.manifestPaths.length === 0) {
    throw new Error("At least one --manifest <path> is required.");
  }

  const planned: Array<{
    readonly resolvedPath: string;
    readonly summary: ManifestStagingUpdateSummary;
    readonly updatedContent: string;
  }> = [];

  for (const rawPath of options.manifestPaths) {
    const resolvedPath = resolve(rawPath);
    const stat = lstatSync(resolvedPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to update non-regular manifest path: ${resolvedPath}`);
    }
    const originalContent = readFileSync(resolvedPath, "utf8");
    const before = parseReleaseManifest(originalContent);
    const updatedContent = updateReleaseManifestStaging(originalContent, percentage);
    const after = parseReleaseManifest(updatedContent);

    planned.push({
      resolvedPath,
      updatedContent,
      summary: {
        manifestPath: resolvedPath,
        version: before.version,
        previousStagingPercentage: before.stagingPercentage ?? null,
        nextStagingPercentage: after.stagingPercentage ?? null,
        requestedPercentage: percentage,
        rolloutMode: classifyRolloutMode(percentage),
        changed: updatedContent !== originalContent,
        dryRun: options.dryRun === true,
      },
    });
  }

  if (!options.dryRun) {
    for (const item of planned) {
      if (item.summary.changed) {
        writeFileAtomically(item.resolvedPath, item.updatedContent);
      }
    }
  }

  const outputs = new Map<string, string>();
  for (const item of planned) {
    outputs.set(item.resolvedPath, item.updatedContent);
  }

  return {
    summaries: planned.map((item) => item.summary),
    outputs,
  };
}

interface ParsedCliArgs {
  readonly manifestPaths: readonly string[];
  readonly percentage: number;
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly help: boolean;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const manifestPaths: string[] = [];
  let rawPercentage: string | undefined;
  let dryRun = false;
  let json = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--manifest") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("Missing value for --manifest.");
      }
      manifestPaths.push(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--manifest=")) {
      const value = arg.slice("--manifest=".length);
      if (!value) throw new Error("Missing value for --manifest.");
      manifestPaths.push(value);
      continue;
    }
    if (arg === "--percentage") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("Missing value for --percentage.");
      }
      rawPercentage = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--percentage=")) {
      rawPercentage = arg.slice("--percentage=".length);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (help) {
    return { manifestPaths, percentage: 100, dryRun, json, help: true };
  }
  if (manifestPaths.length === 0) {
    throw new Error("Missing required --manifest <path> argument.");
  }
  if (rawPercentage === undefined) {
    throw new Error("Missing required --percentage <0..100> argument.");
  }

  return {
    manifestPaths,
    percentage: parseStagingPercentage(rawPercentage),
    dryRun,
    json,
    help: false,
  };
}

function printUsage(): void {
  console.log(
    [
      "Usage: node scripts/update-release-staging.ts --manifest <path> [--manifest <path> ...] --percentage <0..100> [--dry-run] [--json]",
      "",
      "Updates ONLY stagingPercentage in electron-builder updater YAML manifests:",
      "  0      Pause / halt rollout (stagingPercentage: 0)",
      "  1..99  Stage rollout to N% of installations (stagingPercentage: N)",
      "  100    Full rollout (removes stagingPercentage for 100% match)",
    ].join("\n"),
  );
}

function main(argv: readonly string[]): void {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    printUsage();
    return;
  }

  const result = updateReleaseManifestFiles({
    manifestPaths: parsed.manifestPaths,
    stagingPercentage: parsed.percentage,
    dryRun: parsed.dryRun,
  });

  if (parsed.json) {
    console.log(JSON.stringify({ manifests: result.summaries }, null, 2));
    return;
  }

  for (const summary of result.summaries) {
    const modeLabel = summary.dryRun ? "[dry-run] " : "";
    const previous = summary.previousStagingPercentage ?? "full (unset)";
    const next = summary.nextStagingPercentage ?? "full (unset)";
    console.log(
      `${modeLabel}${summary.manifestPath} (v${summary.version}): ${previous} -> ${next} (${summary.rolloutMode}, changed=${String(summary.changed)})`,
    );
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
