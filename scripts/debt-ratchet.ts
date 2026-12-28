// FILE: debt-ratchet.ts
// Purpose: Generalized two-sided repository debt ratchet. Fails when any
//          tracked debt metric exceeds its baseline ceiling, and warns (with
//          `--update` tightening) when a metric improves beyond its slack margin.
// Layer: Quality / reliability governance CLI & library.
// Usage: node scripts/debt-ratchet.ts [--check] [--update] [--strict] [--json] [--baseline <path>]

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type ts from "typescript";

type TypeScriptModule = typeof ts;
let cachedTypeScript: TypeScriptModule | undefined;

function loadTypeScript(): TypeScriptModule {
  cachedTypeScript ??= createRequire(import.meta.url)("typescript") as TypeScriptModule;
  return cachedTypeScript;
}

export type DebtMetricKey =
  | "agentsMdBytes"
  | "tsSuppressions"
  | "anyUsages"
  | "todoFixmeComments"
  | "serverSyncFsBudgetEntries"
  | "lockfileDuplicateHeavyPackages"
  | "oversizedSourceFiles";

export interface DebtMetricBaseline {
  readonly description: string;
  readonly unit: string;
  readonly baseline: number;
  readonly slack: number;
}

export interface DebtRatchetBaselineFile {
  readonly schemaVersion: 1;
  readonly metrics: Readonly<Record<DebtMetricKey, DebtMetricBaseline>>;
}

export type DebtMetricStatus = "ok" | "ratchet_down" | "regressed";

export interface DebtMetricResult {
  readonly key: DebtMetricKey;
  readonly description: string;
  readonly unit: string;
  readonly actual: number;
  readonly baseline: number;
  readonly slack: number;
  readonly delta: number;
  readonly status: DebtMetricStatus;
  readonly message: string;
}

export interface DebtRatchetEvaluation {
  readonly schemaVersion: 1;
  readonly passed: boolean;
  readonly hasRegressions: boolean;
  readonly hasRatchetDownOpportunities: boolean;
  readonly results: readonly DebtMetricResult[];
}

export interface SourceDebtCounts {
  readonly tsSuppressions: number;
  readonly anyUsages: number;
  readonly todoFixmeComments: number;
}

const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "dist-electron",
  ".turbo",
  "coverage",
  "build",
  ".next",
  ".astro",
  ".output",
  ".git",
  ".wrangler",
  "out",
  "playwright-report",
  "test-results",
  "tmp",
]);

const TS_SUPPRESSION_PATTERN = /(?:^|[^\w-])@ts-(?:ignore|expect-error|nocheck)\b/g;
const TODO_FIXME_PATTERN = /\b(?:TODO|FIXME)\b/g;
// Sound superset prefilters matching the exact case-sensitive comment tokens and
// syntactic `any` positions (`as any`, `: any`, `=> any`, `is any`, with optional
// intervening whitespace/comments) counted by `analyzeTypeScriptSource`. Files
// with no candidate tokens bypass `ts.createSourceFile` with identical counts.
const CANDIDATE_COMMENT_DEBT_PATTERN =
  /(?:^|[^\w-])@ts-(?:ignore|expect-error|nocheck)\b|\b(?:TODO|FIXME)\b/;
const CANDIDATE_ANY_PATTERN =
  /(?::|=>|\b(?:as|is)\b)(?:\s*(?:\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/|\/\/[^\r\n]*[\r\n]))*\s*any\b/;
const CANDIDATE_TS_SUPPRESSION_BYTES = Buffer.from("@ts-", "ascii");
const CANDIDATE_TODO_BYTES = Buffer.from("TODO", "ascii");
const CANDIDATE_FIXME_BYTES = Buffer.from("FIXME", "ascii");
const CANDIDATE_ANY_BYTES = Buffer.from("any", "ascii");

export const HEAVY_LOCKFILE_PACKAGES: readonly string[] = [
  "@opennextjs/cloudflare",
  "electron",
  "mermaid",
  "monaco-editor",
  "next",
  "react",
  "react-dom",
  "react-icons",
  "tailwindcss",
  "workerd",
  "wrangler",
];

export const OVERSIZED_SOURCE_FILE_LINE_THRESHOLD = 3_000;

export const DEFAULT_METRIC_ORDER: readonly DebtMetricKey[] = [
  "agentsMdBytes",
  "tsSuppressions",
  "anyUsages",
  "todoFixmeComments",
  "serverSyncFsBudgetEntries",
  "lockfileDuplicateHeavyPackages",
  "oversizedSourceFiles",
];

export function isTestSourceFile(fileName: string): boolean {
  return /\.(?:test|spec|browser)(?:-d)?\.(?:ts|tsx|mts|cts)$/i.test(fileName);
}

export function countSourceFileLines(sourceBytes: Buffer): number {
  if (sourceBytes.length === 0) return 0;
  let lines = 0;
  for (let index = 0; index < sourceBytes.length; index += 1) {
    if (sourceBytes[index] === 0x0a) lines += 1;
  }
  if (sourceBytes[sourceBytes.length - 1] !== 0x0a) lines += 1;
  return lines;
}

export function countDuplicateHeavyLockfilePackages(
  lockfileContents: string,
  watchedPackages: readonly string[] = HEAVY_LOCKFILE_PACKAGES,
): number {
  const sanitized = lockfileContents.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (token) =>
    token === "," ? "" : token,
  );
  const parsed = JSON.parse(sanitized) as { readonly packages?: Record<string, unknown> };
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !parsed.packages ||
    typeof parsed.packages !== "object"
  ) {
    throw new Error("Invalid bun.lock format: missing 'packages' map.");
  }
  const watched = new Set(watchedPackages);
  const versionsByPackage = new Map<string, Set<string>>();
  for (const entry of Object.values(parsed.packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const resolutionId = entry[0];
    const versionSplit = resolutionId.lastIndexOf("@");
    if (versionSplit <= 0) continue;
    const packageName = resolutionId.slice(0, versionSplit);
    if (!watched.has(packageName)) continue;
    let versions = versionsByPackage.get(packageName);
    if (!versions) {
      versions = new Set<string>();
      versionsByPackage.set(packageName, versions);
    }
    versions.add(resolutionId);
  }
  let duplicates = 0;
  for (const versions of versionsByPackage.values()) {
    if (versions.size > 1) duplicates += versions.size - 1;
  }
  return duplicates;
}

function isIgnoredTypeScriptFile(fileName: string): boolean {
  if (!/\.(?:ts|tsx|mts|cts)$/.test(fileName)) return true;
  if (fileName.endsWith(".d.ts") || fileName.endsWith(".d.mts") || fileName.endsWith(".d.cts")) {
    return true;
  }
  if (fileName === "routeTree.gen.ts" || /\.gen\.tsx?$/.test(fileName)) {
    return true;
  }
  return false;
}

export function collectTypeScriptFiles(
  rootDir: string,
  scanRoots: readonly string[] = ["apps", "packages"],
): string[] {
  const collected: string[] = [];

  const walk = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).toSorted((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || IGNORED_DIRECTORIES.has(entry.name)) continue;
        walk(fullPath);
        continue;
      }
      if (entry.isFile() && !isIgnoredTypeScriptFile(entry.name)) {
        collected.push(fullPath);
      }
    }
  };

  for (const scanRoot of scanRoots) {
    const resolvedRoot = resolve(rootDir, scanRoot);
    if (existsSync(resolvedRoot)) {
      walk(resolvedRoot);
    }
  }
  return collected;
}

function isColonAnyParent(node: ts.Node, tsModule: TypeScriptModule): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (
    tsModule.isParameter(parent) ||
    tsModule.isVariableDeclaration(parent) ||
    tsModule.isPropertyDeclaration(parent) ||
    tsModule.isPropertySignature(parent) ||
    tsModule.isFunctionLike(parent) ||
    tsModule.isMethodSignature(parent) ||
    tsModule.isCallSignatureDeclaration(parent) ||
    tsModule.isConstructSignatureDeclaration(parent) ||
    tsModule.isIndexSignatureDeclaration(parent) ||
    tsModule.isTypePredicateNode(parent)
  ) {
    return parent.type === node;
  }
  return false;
}

function scriptKindForFile(filePath: string, tsModule: TypeScriptModule): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return tsModule.ScriptKind.TSX;
  return tsModule.ScriptKind.TS;
}

/**
 * Sound UTF-8 byte-level superset prefilter. Because ASCII bytes (0x00–0x7F)
 * never appear as continuation bytes in multi-byte UTF-8 sequences, any valid
 * UTF-8 source containing a suppression, TODO/FIXME, or `any` keyword must
 * contain at least one of these ASCII byte needles.
 */
export function hasDebtCandidateBytes(sourceBytes: Buffer): boolean {
  return (
    sourceBytes.includes(CANDIDATE_TS_SUPPRESSION_BYTES) ||
    sourceBytes.includes(CANDIDATE_TODO_BYTES) ||
    sourceBytes.includes(CANDIDATE_FIXME_BYTES) ||
    sourceBytes.includes(CANDIDATE_ANY_BYTES)
  );
}

function hasCandidateCommentTokens(source: string): boolean {
  return (
    (source.includes("@ts-") || source.includes("TODO") || source.includes("FIXME")) &&
    CANDIDATE_COMMENT_DEBT_PATTERN.test(source)
  );
}

export function hasDebtCandidateTokens(source: string): boolean {
  return (
    hasCandidateCommentTokens(source) ||
    (source.includes("any") && CANDIDATE_ANY_PATTERN.test(source))
  );
}

/**
 * Counts TypeScript suppressions, `as any` / `: any` usages, and `TODO`/`FIXME`
 * comment markers in one TS/TSX source string using the TypeScript AST and
 * parser-anchored comment ranges so string literals, templates, regexes, and
 * JSX copy never cause desync or false positives.
 */
export function analyzeTypeScriptSource(
  source: string,
  filePath = "source.ts",
  options?: { readonly onAstParse?: () => void },
): SourceDebtCounts {
  const hasCommentCandidates = hasCandidateCommentTokens(source);
  const hasAnyCandidates = source.includes("any") && CANDIDATE_ANY_PATTERN.test(source);
  if (!hasCommentCandidates && !hasAnyCandidates) {
    return { tsSuppressions: 0, anyUsages: 0, todoFixmeComments: 0 };
  }

  let tsSuppressions = 0;
  let todoFixmeComments = 0;
  let anyUsages = 0;

  options?.onAstParse?.();
  const tsModule = loadTypeScript();
  const sourceFile = tsModule.createSourceFile(
    filePath,
    source,
    tsModule.ScriptTarget.Latest,
    true,
    scriptKindForFile(filePath, tsModule),
  );

  const seenCommentSpans = hasCommentCandidates ? new Set<string>() : null;
  const recordComments = (ranges: readonly ts.CommentRange[] | undefined): void => {
    if (!ranges || !seenCommentSpans) return;
    for (const range of ranges) {
      const spanKey = `${range.pos}:${range.end}`;
      if (seenCommentSpans.has(spanKey)) continue;
      seenCommentSpans.add(spanKey);
      const commentText = source.slice(range.pos, range.end);
      for (const _match of commentText.matchAll(TS_SUPPRESSION_PATTERN)) {
        tsSuppressions += 1;
      }
      for (const _match of commentText.matchAll(TODO_FIXME_PATTERN)) {
        todoFixmeComments += 1;
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (seenCommentSpans) {
      recordComments(tsModule.getLeadingCommentRanges(source, node.pos));
      recordComments(tsModule.getTrailingCommentRanges(source, node.end));
    }

    if (hasAnyCandidates && node.kind === tsModule.SyntaxKind.AnyKeyword) {
      const parent = node.parent;
      if (parent && tsModule.isAsExpression(parent) && parent.type === node) {
        anyUsages += 1;
      } else if (isColonAnyParent(node, tsModule)) {
        anyUsages += 1;
      }
    }
    tsModule.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (seenCommentSpans) {
    recordComments(tsModule.getLeadingCommentRanges(source, sourceFile.endOfFileToken.pos));
  }

  return { tsSuppressions, anyUsages, todoFixmeComments };
}

export function countServerSyncFsBudgetEntries(budgetPath: string): number {
  const parsed = JSON.parse(readFileSync(budgetPath, "utf8")) as Record<
    string,
    { readonly references?: Record<string, number> }
  >;
  let total = 0;
  for (const [fileKey, entry] of Object.entries(parsed)) {
    if (!entry || typeof entry !== "object" || !entry.references) {
      throw new Error(`Invalid server-sync-fs-budget entry for '${fileKey}'.`);
    }
    for (const count of Object.values(entry.references)) {
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
        throw new Error(`Invalid sync-fs count in '${fileKey}'.`);
      }
      total += count;
    }
  }
  return total;
}

export function measureRepositoryDebtMetrics(
  rootDir: string,
  scanRoots: readonly string[] = ["apps", "packages"],
): Readonly<Record<DebtMetricKey, number>> {
  const agentsMdPath = resolve(rootDir, "AGENTS.md");
  if (!existsSync(agentsMdPath)) {
    throw new Error(`Missing AGENTS.md at ${agentsMdPath}.`);
  }
  const agentsMdBytes = statSync(agentsMdPath).size;

  const syncFsBudgetPath = resolve(rootDir, "scripts/server-sync-fs-budget.json");
  const serverSyncFsBudgetEntries = existsSync(syncFsBudgetPath)
    ? countServerSyncFsBudgetEntries(syncFsBudgetPath)
    : 0;

  const lockfilePath = resolve(rootDir, "bun.lock");
  const lockfileDuplicateHeavyPackages = existsSync(lockfilePath)
    ? countDuplicateHeavyLockfilePackages(readFileSync(lockfilePath, "utf8"))
    : 0;

  let tsSuppressions = 0;
  let anyUsages = 0;
  let todoFixmeComments = 0;
  let oversizedSourceFiles = 0;

  for (const filePath of collectTypeScriptFiles(rootDir, scanRoots)) {
    const sourceBytes = readFileSync(filePath);
    if (
      !isTestSourceFile(basename(filePath)) &&
      countSourceFileLines(sourceBytes) > OVERSIZED_SOURCE_FILE_LINE_THRESHOLD
    ) {
      oversizedSourceFiles += 1;
    }
    if (!hasDebtCandidateBytes(sourceBytes)) {
      continue;
    }
    const source = sourceBytes.toString("utf8");
    const counts = analyzeTypeScriptSource(source, relative(rootDir, filePath));
    tsSuppressions += counts.tsSuppressions;
    anyUsages += counts.anyUsages;
    todoFixmeComments += counts.todoFixmeComments;
  }

  return {
    agentsMdBytes,
    tsSuppressions,
    anyUsages,
    todoFixmeComments,
    serverSyncFsBudgetEntries,
    lockfileDuplicateHeavyPackages,
    oversizedSourceFiles,
  };
}

export function validateBaselineFile(raw: unknown): DebtRatchetBaselineFile {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Debt ratchet baseline must be a JSON object.");
  }
  const candidate = raw as Partial<DebtRatchetBaselineFile>;
  if (candidate.schemaVersion !== 1) {
    throw new Error(
      `Unsupported debt ratchet baseline schemaVersion: ${String(candidate.schemaVersion)}.`,
    );
  }
  if (typeof candidate.metrics !== "object" || candidate.metrics === null) {
    throw new Error("Debt ratchet baseline is missing 'metrics'.");
  }
  const metrics = candidate.metrics as Record<string, Partial<DebtMetricBaseline>>;
  for (const key of DEFAULT_METRIC_ORDER) {
    const entry = metrics[key];
    if (!entry || typeof entry !== "object") {
      throw new Error(`Debt ratchet baseline is missing required metric '${key}'.`);
    }
    if (typeof entry.description !== "string" || entry.description.trim().length === 0) {
      throw new Error(`Debt ratchet metric '${key}' is missing a description.`);
    }
    if (typeof entry.unit !== "string" || entry.unit.trim().length === 0) {
      throw new Error(`Debt ratchet metric '${key}' is missing a unit.`);
    }
    if (
      typeof entry.baseline !== "number" ||
      !Number.isInteger(entry.baseline) ||
      entry.baseline < 0
    ) {
      throw new Error(`Debt ratchet metric '${key}' baseline must be a non-negative integer.`);
    }
    if (typeof entry.slack !== "number" || !Number.isInteger(entry.slack) || entry.slack < 0) {
      throw new Error(`Debt ratchet metric '${key}' slack must be a non-negative integer.`);
    }
  }
  return candidate as DebtRatchetBaselineFile;
}

export function evaluateDebtRatchet(
  actualMetrics: Readonly<Record<DebtMetricKey, number>>,
  baselineFile: DebtRatchetBaselineFile,
  options?: { readonly failOnRatchetDown?: boolean },
): DebtRatchetEvaluation {
  const validated = validateBaselineFile(baselineFile);
  const results: DebtMetricResult[] = [];

  for (const key of DEFAULT_METRIC_ORDER) {
    const config = validated.metrics[key];
    const actual = actualMetrics[key];
    const delta = actual - config.baseline;

    let status: DebtMetricStatus = "ok";
    let message: string;
    if (actual > config.baseline) {
      status = "regressed";
      message = `${key}: regressed to ${actual} ${config.unit} (baseline ${config.baseline}, +${delta}). Reduce debt before merging.`;
    } else if (actual < config.baseline - config.slack) {
      status = "ratchet_down";
      const improvedBy = config.baseline - actual;
      message = `${key}: improved to ${actual} ${config.unit} (baseline ${config.baseline}, -${improvedBy}, slack ${config.slack}). Tighten baseline via 'node scripts/debt-ratchet.ts --update'.`;
    } else {
      message = `${key}: ${actual} ${config.unit} (baseline ${config.baseline}, slack ${config.slack}) — ok.`;
    }

    results.push({
      key,
      description: config.description,
      unit: config.unit,
      actual,
      baseline: config.baseline,
      slack: config.slack,
      delta,
      status,
      message,
    });
  }

  const hasRegressions = results.some((item) => item.status === "regressed");
  const hasRatchetDownOpportunities = results.some((item) => item.status === "ratchet_down");
  const passed = !hasRegressions && !(options?.failOnRatchetDown && hasRatchetDownOpportunities);

  return {
    schemaVersion: 1,
    passed,
    hasRegressions,
    hasRatchetDownOpportunities,
    results,
  };
}

export function applyBaselineTightening(
  actualMetrics: Readonly<Record<DebtMetricKey, number>>,
  baselineFile: DebtRatchetBaselineFile,
  options?: { readonly allowIncrease?: boolean },
): {
  readonly nextBaseline: DebtRatchetBaselineFile;
  readonly updatedKeys: readonly DebtMetricKey[];
} {
  const validated = validateBaselineFile(baselineFile);
  const nextMetrics = {} as Record<DebtMetricKey, DebtMetricBaseline>;
  const updatedKeys: DebtMetricKey[] = [];

  for (const key of DEFAULT_METRIC_ORDER) {
    const entry = validated.metrics[key];
    const actual = actualMetrics[key];
    if (actual > entry.baseline && !options?.allowIncrease) {
      throw new Error(
        `Refusing to raise baseline for '${key}' (${entry.baseline} -> ${actual}) during --update. Fix the regression or pass --allow-increase explicitly.`,
      );
    }
    if (actual !== entry.baseline) {
      updatedKeys.push(key);
    }
    nextMetrics[key] = {
      ...entry,
      baseline: actual,
    };
  }

  return {
    nextBaseline: {
      schemaVersion: 1,
      metrics: nextMetrics,
    },
    updatedKeys,
  };
}

interface ParsedCliArgs {
  readonly mode: "check" | "update";
  readonly strict: boolean;
  readonly allowIncrease: boolean;
  readonly json: boolean;
  readonly baselinePath: string;
  readonly rootDir: string;
  readonly help: boolean;
}

function parseCliArgs(argv: readonly string[], defaultRootDir: string): ParsedCliArgs {
  let mode: "check" | "update" = "check";
  let strict = false;
  let allowIncrease = false;
  let json = false;
  let baselinePath = resolve(defaultRootDir, "scripts/debt-ratchet-baseline.json");
  let rootDir = defaultRootDir;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--check") {
      mode = "check";
      continue;
    }
    if (arg === "--update") {
      mode = "update";
      continue;
    }
    if (arg === "--strict" || arg === "--fail-on-ratchet-down") {
      strict = true;
      continue;
    }
    if (arg === "--allow-increase") {
      allowIncrease = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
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
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { mode, strict, allowIncrease, json, baselinePath, rootDir, help };
}

function main(argv: readonly string[]): void {
  const defaultRootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const parsed = parseCliArgs(argv, defaultRootDir);

  if (parsed.help) {
    console.log(
      [
        "Usage: node scripts/debt-ratchet.ts [--check | --update] [options]",
        "",
        "Options:",
        "  --check                 Check current repository metrics against baseline (default)",
        "  --update                Tighten baseline values downward to current metrics",
        "  --allow-increase        Permit --update to raise baselines (requires explicit opt-in)",
        "  --strict                Fail check when ratchet-down opportunities exist",
        "  --baseline <path>       Baseline JSON path (default: scripts/debt-ratchet-baseline.json)",
        "  --root <dir>            Repository root directory",
        "  --json                  Output machine-readable JSON",
      ].join("\n"),
    );
    return;
  }

  const baselineFile = validateBaselineFile(
    JSON.parse(readFileSync(parsed.baselinePath, "utf8")) as unknown,
  );
  const actualMetrics = measureRepositoryDebtMetrics(parsed.rootDir);

  if (parsed.mode === "update") {
    const { nextBaseline, updatedKeys } = applyBaselineTightening(actualMetrics, baselineFile, {
      allowIncrease: parsed.allowIncrease,
    });
    writeFileSync(parsed.baselinePath, `${JSON.stringify(nextBaseline, null, 2)}\n`, "utf8");
    if (parsed.json) {
      console.log(JSON.stringify({ updatedKeys, baseline: nextBaseline }, null, 2));
    } else if (updatedKeys.length === 0) {
      console.log("Debt ratchet baseline is already up to date.");
    } else {
      console.log(`Updated debt ratchet baseline (${updatedKeys.join(", ")}).`);
    }
    return;
  }

  const evaluation = evaluateDebtRatchet(actualMetrics, baselineFile, {
    failOnRatchetDown: parsed.strict,
  });

  if (parsed.json) {
    console.log(JSON.stringify(evaluation, null, 2));
  } else {
    for (const item of evaluation.results) {
      if (item.status === "regressed") {
        console.error(`FAIL  ${item.message}`);
      } else if (item.status === "ratchet_down") {
        console.warn(`WARN  ${item.message}`);
      } else {
        console.log(`OK    ${item.message}`);
      }
    }
  }

  if (!evaluation.passed) {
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
