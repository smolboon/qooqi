import { ACCOUNT_MIGRATION_LINEAGES } from "../apps/server/src/persistence/AccountMigrationLineage.ts";
// FILE: check-migration-lineage.ts
// Purpose: Fail closed when a released migration's (id, name) tracker identity changes,
//          when a frozen migration file's content is modified, or when a migration imports
//          disallowed runtime/provider/orchestration/desktop/web modules.
// Layer: CI preflight

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsFile = "apps/server/src/persistence/Migrations.ts";
const migrationsDirectory = "apps/server/src/persistence/Migrations";
const freezeManifestRelativePath = "scripts/migration-freeze-manifest.json";

/**
 * Every shipped Qooqi database records its applied migrations as (id, name)
 * rows in `effect_sql_migrations`, and the runtime reconciler in
 * `Migrations.ts` treats a name that does not match the ID as a foreign
 * lineage: it truncates the tracker and replays the schema. Renumbering or
 * renaming a migration that a release already wrote therefore corrupts every
 * database from that release. v0.6.0 moved `ProjectPullRequestPins` from 54 to
 * 69 and did exactly that.
 *
 * Appending new migrations is always safe. This guard rejects changes to pairs
 * any release tag in this database family already shipped — not just the newest one, because
 * a database is wedged by the release *it* was created under, and users skip
 * versions. A pair that today's `MIGRATION_LINEAGE_ALIASES` knows how to repair
 * is exempt: that divergence is handled rather than merely present.
 */

export interface MigrationLineageEntry {
  readonly id: number;
  readonly name: string;
}

export interface MigrationLineageViolation {
  readonly id: number;
  readonly releasedName: string;
  readonly currentName: string | null;
}

/** A released (id, name) pair whose divergence from today's lineage is handled. */
export interface MigrationLineageAllowance {
  readonly id: number;
  readonly name: string;
}

/**
 * Divergences that already shipped and that the runtime handles by a mechanism
 * other than `MIGRATION_LINEAGE_ALIASES`. Each entry is a reviewed claim that
 * upgrading such a database is safe today; nothing may be added here without
 * naming the mechanism that makes it so.
 *
 * These exist because the guard was written after the fact. New divergences are
 * not supposed to reach this list — append a migration instead.
 */
const HANDLED_RELEASED_DIVERGENCES: readonly MigrationLineageAllowance[] = [
  ...ACCOUNT_MIGRATION_LINEAGES.flatMap(({ prefix, tail }) =>
    tail.map((name, index) => ({ id: prefix + index + 1, name })),
  ),
  // v0.0.15 and older recorded these two at 17/18 before the slots were reused.
  // `LAST_SHARED_LINEAGE_MIGRATION_ID` sits at 16 precisely because of them: a
  // divergence above that boundary takes the replay path, and every migration
  // past 16 is idempotent, so replaying 17.. over such a database is safe.
  { id: 17, name: "ProjectionThreadsArchivedAt" },
  { id: 18, name: "ProjectionThreadsArchivedAtIndex" },
  // Renamed in place (not renumbered) during the Qooqi identity cutover, so
  // migration 32 is the same migration under a new name. `reconcileMigrationLineage`
  // renames the tracker row back to the canonical name whenever the rows below
  // it are canonical, which is the only way this pair can occur.
  { id: 32, name: "ReconcileLegacyT3SchemaImport" },
];

const entriesBlockPattern = /export const migrationEntries\s*=\s*\[([\s\S]*?)\]\s*as const;/u;
const entryPattern = /\[\s*(\d+)\s*,\s*"([^"]+)"/gu;
const aliasesBlockPattern = /export const MIGRATION_LINEAGE_ALIASES[^=]*=\s*\[([\s\S]*?)\n\];/u;
const aliasPattern = /historicalId:\s*(\d+),\s*(?:\/\/[^\n]*\n\s*)*historicalName:\s*"([^"]+)"/gu;

export function parseMigrationLineage(source: string): MigrationLineageEntry[] {
  const block = entriesBlockPattern.exec(source);
  if (block === null || block[1] === undefined) {
    throw new Error(`Could not locate the migrationEntries array in ${migrationsFile}.`);
  }
  const entries: MigrationLineageEntry[] = [];
  for (const match of block[1].matchAll(entryPattern)) {
    entries.push({ id: Number(match[1]), name: match[2]! });
  }
  if (entries.length === 0) {
    throw new Error(`Parsed zero migrations from ${migrationsFile}; the guard cannot verify it.`);
  }
  return entries;
}

/**
 * The (id, name) pairs the runtime reconciler can repair without replaying a
 * schema. Absent block means no aliases are declared, which is the normal state
 * — only a parsed-but-empty block would be suspicious, and that reads the same.
 */
export function parseMigrationLineageAllowances(source: string): MigrationLineageAllowance[] {
  const block = aliasesBlockPattern.exec(source);
  if (block === null || block[1] === undefined) {
    return [];
  }
  return [...block[1].matchAll(aliasPattern)].map((match) => ({
    id: Number(match[1]),
    name: match[2]!,
  }));
}

/**
 * Structural problems that make the lineage unusable regardless of history:
 * the Effect migrator rejects duplicate IDs outright, and out-of-order entries
 * mean the file no longer reads as an append-only log.
 */
export function findLineageStructureViolations(
  entries: readonly MigrationLineageEntry[],
): string[] {
  const problems: string[] = [];
  const seen = new Map<number, string>();
  let previousId = 0;
  for (const entry of entries) {
    const duplicate = seen.get(entry.id);
    if (duplicate !== undefined) {
      problems.push(
        `Migration ${entry.id} is declared twice ("${duplicate}" and "${entry.name}").`,
      );
    }
    seen.set(entry.id, entry.name);
    if (entry.id <= previousId) {
      problems.push(`Migration ${entry.id} ("${entry.name}") is out of ascending order.`);
    }
    previousId = entry.id;
  }
  return problems;
}

export function findReleasedLineageViolations(
  released: readonly MigrationLineageEntry[],
  current: readonly MigrationLineageEntry[],
  allowances: readonly MigrationLineageAllowance[] = [],
): MigrationLineageViolation[] {
  const currentNamesById = new Map(current.map((entry) => [entry.id, entry.name]));
  const allowed = new Set(allowances.map((allowance) => `${allowance.id}:${allowance.name}`));
  const violations: MigrationLineageViolation[] = [];
  for (const entry of released) {
    const currentName = currentNamesById.get(entry.id);
    if (currentName === entry.name) continue;
    if (allowed.has(`${entry.id}:${entry.name}`)) continue;
    violations.push({
      id: entry.id,
      releasedName: entry.name,
      currentName: currentName ?? null,
    });
  }
  return violations;
}

function git(args: readonly string[]): { readonly status: number; readonly stdout: string } {
  const result = spawnSync("git", [...args], { cwd: repoRoot, encoding: "utf8" });
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

const defaultListTags = (pattern: string): readonly string[] => {
  const result = git(["tag", "--list", pattern, "--sort=-v:refname"]);
  return result.status === 0
    ? result.stdout
        .split("\n")
        .map((tag) => tag.trim())
        .filter(Boolean)
    : [];
};

type MigrationLineageFamily = "shared" | "remote";
const releaseVersionPattern = /^\d+\.\d+\.\d+(?:-(beta|remote)\.\d+)?$/u;
const remoteReleaseTagPattern = /^v\d+\.\d+\.\d+-remote\.\d+$/u;

/** Package metadata selects the database family; environment overrides cannot weaken the guard. */
export function resolveMigrationLineageFamily(
  serverVersion: unknown,
  desktopVersion: unknown,
): MigrationLineageFamily {
  if (typeof serverVersion !== "string" || serverVersion !== desktopVersion) {
    throw new Error("Migration lineage requires matching server and desktop package versions.");
  }
  const version = releaseVersionPattern.exec(serverVersion);
  if (version === null) {
    throw new Error(
      `Cannot determine the migration lineage family for version "${serverVersion}".`,
    );
  }
  return version[1] === "remote" ? "remote" : "shared";
}

function currentMigrationLineageFamily(): MigrationLineageFamily {
  const versionAt = (path: string): unknown =>
    (JSON.parse(readFileSync(resolve(repoRoot, path), "utf8")) as { version?: unknown }).version;
  return resolveMigrationLineageFamily(
    versionAt("apps/server/package.json"),
    versionAt("apps/desktop/package.json"),
  );
}

/**
 * Every release in this database family, newest first. Stable history includes
 * the retired Qooqi Beta tags; Remote has its own isolated home and updater.
 * Keep legacy non-Remote tag shapes (including v0.0.18.1) in shared history.
 */
export function resolveReleaseTags(
  listTags: (pattern: string) => readonly string[] = defaultListTags,
  family: MigrationLineageFamily = currentMigrationLineageFamily(),
): string[] {
  return listTags("v[0-9]*").filter(
    (tag) => remoteReleaseTagPattern.test(tag) === (family === "remote"),
  );
}

interface TaggedViolation {
  readonly violation: MigrationLineageViolation;
  readonly tags: string[];
}

/**
 * Collapses per-tag violations to one line per broken pair. Every v0.5.x tag
 * shipping the same migration 54 is one mistake, not five.
 */
export function groupViolationsByPair(
  perTag: ReadonlyArray<{
    readonly tag: string;
    readonly violations: readonly MigrationLineageViolation[];
  }>,
): TaggedViolation[] {
  const grouped = new Map<string, TaggedViolation>();
  for (const { tag, violations } of perTag) {
    for (const violation of violations) {
      const key = `${violation.id}:${violation.releasedName}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.tags.push(tag);
        continue;
      }
      grouped.set(key, { violation, tags: [tag] });
    }
  }
  return [...grouped.values()].toSorted((left, right) => left.violation.id - right.violation.id);
}

export interface MigrationFreezeEntry {
  readonly id: number;
  readonly sha256: string;
}

export interface MigrationHelperFreezeEntry {
  readonly sha256: string;
}

export interface MigrationFreezeManifest {
  readonly version: 1;
  readonly highestFrozenId: number;
  readonly migrations: Readonly<Record<string, MigrationFreezeEntry>>;
  readonly helpers: Readonly<Record<string, MigrationHelperFreezeEntry>>;
}

export interface DiskMigrationFile {
  readonly file: string;
  readonly id: number;
  readonly sha256: string;
}

export interface DiskMigrationHelperFile {
  readonly file: string;
  readonly sha256: string;
}

export interface MigrationFreezeViolation {
  readonly file: string;
  readonly id: number;
  readonly kind:
    | "missing"
    | "modified"
    | "unfrozen-at-or-below-high-water"
    | "id-mismatch"
    | "helper-missing"
    | "helper-modified"
    | "helper-unfrozen";
  readonly expectedSha256?: string;
  readonly actualSha256?: string;
  readonly detail: string;
}

export interface MigrationBindingViolation {
  readonly id: number | null;
  readonly name: string | null;
  readonly detail: string;
}

export interface MigrationImportViolation {
  readonly file: string;
  readonly specifier: string;
  readonly reason: string;
}

const numberedMigrationFilePattern = /^(\d+)_.+\.ts$/u;
const testFilePattern = /\.(?:test|spec)(?:-d)?\.tsx?$/u;

/** Normalizes CRLF to LF before hashing so Windows and Unix checkouts match. */
export function computeNormalizedMigrationSha256(content: string): string {
  const normalized = content.replaceAll("\r\n", "\n");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function parseMigrationFileId(fileName: string): number | null {
  if (testFilePattern.test(fileName)) return null;
  const match = numberedMigrationFilePattern.exec(fileName);
  if (!match || match[1] === undefined) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function collectMigrationFiles(
  directoryPath: string = resolve(repoRoot, migrationsDirectory),
): {
  readonly numbered: Map<string, DiskMigrationFile>;
  readonly helpers: Map<string, DiskMigrationHelperFile>;
  readonly allSourceFiles: Array<{ readonly file: string; readonly content: string }>;
} {
  const entries = readdirSync(directoryPath, { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && entry.name.endsWith(".ts") && !testFilePattern.test(entry.name),
    )
    .toSorted((left, right) => left.name.localeCompare(right.name));

  const numbered = new Map<string, DiskMigrationFile>();
  const helpers = new Map<string, DiskMigrationHelperFile>();
  const allSourceFiles: Array<{ readonly file: string; readonly content: string }> = [];

  for (const entry of entries) {
    const content = readFileSync(resolve(directoryPath, entry.name), "utf8");
    const sha256 = computeNormalizedMigrationSha256(content);
    allSourceFiles.push({ file: entry.name, content });
    const id = parseMigrationFileId(entry.name);
    if (id !== null) {
      numbered.set(entry.name, {
        file: entry.name,
        id,
        sha256,
      });
    } else {
      helpers.set(entry.name, {
        file: entry.name,
        sha256,
      });
    }
  }

  return { numbered, helpers, allSourceFiles };
}

export function parseMigrationFreezeManifest(raw: string): MigrationFreezeManifest {
  const parsed = JSON.parse(raw) as Partial<MigrationFreezeManifest> | null;
  if (
    !parsed ||
    parsed.version !== 1 ||
    typeof parsed.highestFrozenId !== "number" ||
    !Number.isSafeInteger(parsed.highestFrozenId) ||
    parsed.highestFrozenId < 0 ||
    !parsed.migrations ||
    typeof parsed.migrations !== "object" ||
    Array.isArray(parsed.migrations) ||
    !parsed.helpers ||
    typeof parsed.helpers !== "object" ||
    Array.isArray(parsed.helpers)
  ) {
    throw new Error(`Invalid migration freeze manifest format in ${freezeManifestRelativePath}.`);
  }
  const migrations: Record<string, MigrationFreezeEntry> = {};
  for (const [file, entry] of Object.entries(parsed.migrations)) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.id !== "number" ||
      !Number.isSafeInteger(entry.id) ||
      entry.id <= 0 ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(entry.sha256)
    ) {
      throw new Error(`Invalid migration freeze entry for "${file}".`);
    }
    migrations[file] = { id: entry.id, sha256: entry.sha256 };
  }
  const helpers: Record<string, MigrationHelperFreezeEntry> = {};
  for (const [file, entry] of Object.entries(parsed.helpers)) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(entry.sha256)
    ) {
      throw new Error(`Invalid migration helper freeze entry for "${file}".`);
    }
    helpers[file] = { sha256: entry.sha256 };
  }
  return {
    version: 1,
    highestFrozenId: parsed.highestFrozenId,
    migrations,
    helpers,
  };
}

/**
 * Verifies that every frozen migration file and every non-numbered helper file
 * under `Migrations/` still exists with its exact SHA-256 digest, and that no
 * unfrozen migration was inserted at or below `highestFrozenId`. Newly appended
 * migrations strictly above `highestFrozenId` are reported separately so they
 * can be frozen via `--update-freeze-manifest`.
 */
export function findFrozenMigrationViolations(
  manifest: MigrationFreezeManifest,
  diskFiles: ReadonlyMap<string, DiskMigrationFile>,
  diskHelpers: ReadonlyMap<string, DiskMigrationHelperFile> = new Map(),
): {
  readonly violations: MigrationFreezeViolation[];
  readonly unfrozenNewMigrations: DiskMigrationFile[];
} {
  const violations: MigrationFreezeViolation[] = [];
  const unfrozenNewMigrations: DiskMigrationFile[] = [];

  for (const [file, frozen] of Object.entries(manifest.migrations)) {
    const current = diskFiles.get(file);
    if (!current) {
      violations.push({
        file,
        id: frozen.id,
        kind: "missing",
        expectedSha256: frozen.sha256,
        detail: `Frozen migration ${file} (id ${frozen.id}) is missing from ${migrationsDirectory}.`,
      });
      continue;
    }
    if (current.id !== frozen.id) {
      violations.push({
        file,
        id: frozen.id,
        kind: "id-mismatch",
        expectedSha256: frozen.sha256,
        actualSha256: current.sha256,
        detail: `Frozen migration ${file} expected id ${frozen.id} but parsed id ${current.id}.`,
      });
      continue;
    }
    if (current.sha256 !== frozen.sha256) {
      violations.push({
        file,
        id: frozen.id,
        kind: "modified",
        expectedSha256: frozen.sha256,
        actualSha256: current.sha256,
        detail:
          `Frozen migration ${file} (id ${frozen.id}) content was modified ` +
          `(expected sha256 ${frozen.sha256.slice(0, 12)}..., got ${current.sha256.slice(0, 12)}...). ` +
          "Never edit already-shipped migrations; append a new migration instead.",
      });
    }
  }

  for (const [file, current] of diskFiles) {
    if (Object.hasOwn(manifest.migrations, file)) continue;
    if (current.id <= manifest.highestFrozenId) {
      violations.push({
        file,
        id: current.id,
        kind: "unfrozen-at-or-below-high-water",
        actualSha256: current.sha256,
        detail:
          `Unfrozen migration ${file} (id ${current.id}) is at or below highestFrozenId ` +
          `(${manifest.highestFrozenId}). Append new migrations strictly above ${manifest.highestFrozenId}.`,
      });
      continue;
    }
    unfrozenNewMigrations.push(current);
  }

  for (const [file, frozen] of Object.entries(manifest.helpers)) {
    const current = diskHelpers.get(file);
    if (!current) {
      violations.push({
        file,
        id: 0,
        kind: "helper-missing",
        expectedSha256: frozen.sha256,
        detail: `Frozen migration helper ${file} is missing from ${migrationsDirectory}.`,
      });
      continue;
    }
    if (current.sha256 !== frozen.sha256) {
      violations.push({
        file,
        id: 0,
        kind: "helper-modified",
        expectedSha256: frozen.sha256,
        actualSha256: current.sha256,
        detail:
          `Frozen migration helper ${file} content was modified ` +
          `(expected sha256 ${frozen.sha256.slice(0, 12)}..., got ${current.sha256.slice(0, 12)}...). ` +
          "Changing shared migration helpers can alter historical migrations; add a new helper module instead.",
      });
    }
  }

  for (const [file, current] of diskHelpers) {
    if (Object.hasOwn(manifest.helpers, file)) continue;
    violations.push({
      file,
      id: 0,
      kind: "helper-unfrozen",
      actualSha256: current.sha256,
      detail:
        `Unfrozen migration helper ${file} in ${migrationsDirectory}. ` +
        "Run `node scripts/check-migration-lineage.ts --update-freeze-manifest` to freeze new helper modules.",
    });
  }

  violations.sort((left, right) => left.id - right.id || left.file.localeCompare(right.file));
  unfrozenNewMigrations.sort(
    (left, right) => left.id - right.id || left.file.localeCompare(right.file),
  );
  return { violations, unfrozenNewMigrations };
}

/**
 * Produces an updated freeze manifest by appending only migrations strictly above
 * the existing `highestFrozenId` and newly added helper modules. Refuses to overwrite
 * modified or deleted frozen migrations or helpers so `--update-freeze-manifest`
 * cannot mask an accidental edit to shipped migration code.
 */
export function buildUpdatedFreezeManifest(
  existing: MigrationFreezeManifest | null,
  diskFiles: ReadonlyMap<string, DiskMigrationFile>,
  diskHelpers: ReadonlyMap<string, DiskMigrationHelperFile> = new Map(),
): {
  readonly manifest: MigrationFreezeManifest;
  readonly addedCount: number;
} {
  if (existing !== null) {
    const { violations } = findFrozenMigrationViolations(existing, diskFiles, diskHelpers);
    const blockingViolations = violations.filter((v) => v.kind !== "helper-unfrozen");
    if (blockingViolations.length > 0) {
      throw new Error(
        "Refusing to update freeze manifest because already-frozen migrations changed:\n" +
          blockingViolations.map((v) => `- ${v.detail}`).join("\n"),
      );
    }
  }

  const ordered = [...diskFiles.values()].toSorted(
    (left, right) => left.id - right.id || left.file.localeCompare(right.file),
  );
  const migrations: Record<string, MigrationFreezeEntry> = {};
  let highestFrozenId = existing?.highestFrozenId ?? 0;
  let addedCount = 0;

  for (const entry of ordered) {
    const wasFrozen = existing !== null && Object.hasOwn(existing.migrations, entry.file);
    migrations[entry.file] = { id: entry.id, sha256: entry.sha256 };
    if (!wasFrozen) {
      addedCount += 1;
    }
    if (entry.id > highestFrozenId) {
      highestFrozenId = entry.id;
    }
  }

  const orderedHelpers = [...diskHelpers.values()].toSorted((left, right) =>
    left.file.localeCompare(right.file),
  );
  const helpers: Record<string, MigrationHelperFreezeEntry> = {};
  for (const helper of orderedHelpers) {
    const wasFrozen = existing !== null && Object.hasOwn(existing.helpers, helper.file);
    helpers[helper.file] = { sha256: helper.sha256 };
    if (!wasFrozen) {
      addedCount += 1;
    }
  }

  return {
    manifest: {
      version: 1,
      highestFrozenId,
      migrations,
      helpers,
    },
    addedCount,
  };
}

/**
 * Verifies via TypeScript AST that every entry in `Migrations.ts`'s
 * `migrationEntries` tuple binds directly to a static default import of its
 * corresponding numbered file under `./Migrations/<id>_*.ts`, and that no
 * numbered migration file on disk is left unregistered.
 *
 * Prevents bypassing the content freeze by re-pointing `Migrations.ts` to an
 * inline expression, a non-numbered helper, or a file outside `./Migrations/`.
 */
export function findMigrationBindingViolations(
  migrationsTsSource: string,
  diskFiles: ReadonlyMap<string, DiskMigrationFile>,
): MigrationBindingViolation[] {
  const ast = ts.createSourceFile(migrationsFile, migrationsTsSource, ts.ScriptTarget.Latest, true);
  const defaultImportsByIdent = new Map<string, string>();
  const violations: MigrationBindingViolation[] = [];

  for (const stmt of ast.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.importClause?.name
    ) {
      defaultImportsByIdent.set(stmt.importClause.name.text, stmt.moduleSpecifier.text);
    }
  }

  let entriesArray: ts.ArrayLiteralExpression | null = null;
  for (const stmt of ast.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === "migrationEntries" && decl.initializer) {
        let expr: ts.Expression = decl.initializer;
        while (
          ts.isAsExpression(expr) ||
          ts.isSatisfiesExpression(expr) ||
          ts.isParenthesizedExpression(expr)
        ) {
          expr = expr.expression;
        }
        if (ts.isArrayLiteralExpression(expr)) {
          entriesArray = expr;
        }
      }
    }
  }

  if (!entriesArray) {
    violations.push({
      id: null,
      name: null,
      detail: `Could not locate AST array literal for migrationEntries in ${migrationsFile}.`,
    });
    return violations;
  }

  const boundDiskFiles = new Set<string>();
  for (const element of entriesArray.elements) {
    if (!ts.isArrayLiteralExpression(element) || element.elements.length !== 3) {
      violations.push({
        id: null,
        name: null,
        detail: `Each migrationEntries item in ${migrationsFile} must be a 3-tuple [id, name, migrationImport].`,
      });
      continue;
    }
    const [idNode, nameNode, migrationNode] = element.elements;
    const id = idNode && ts.isNumericLiteral(idNode) ? Number(idNode.text) : null;
    const name = nameNode && ts.isStringLiteral(nameNode) ? nameNode.text : null;

    if (id === null || name === null) {
      violations.push({
        id,
        name,
        detail: `migrationEntries tuple must use numeric ID literal and string name literal.`,
      });
      continue;
    }

    if (!migrationNode || !ts.isIdentifier(migrationNode)) {
      violations.push({
        id,
        name,
        detail: `Migration ${id} ("${name}") must reference a static default import from ./Migrations/, not an inline expression.`,
      });
      continue;
    }

    const specifier = defaultImportsByIdent.get(migrationNode.text);
    if (!specifier || !specifier.startsWith("./Migrations/")) {
      violations.push({
        id,
        name,
        detail: `Migration ${id} ("${name}") binding "${migrationNode.text}" must be a static default import from "./Migrations/<file>.ts" (got ${specifier ?? "non-import"}).`,
      });
      continue;
    }

    const fileName = specifier.slice("./Migrations/".length);
    if (fileName.includes("/") || !fileName.endsWith(".ts")) {
      violations.push({
        id,
        name,
        detail: `Migration ${id} ("${name}") imports "${specifier}" which is not a direct .ts file inside ./Migrations/.`,
      });
      continue;
    }

    const diskEntry = diskFiles.get(fileName);
    if (!diskEntry) {
      violations.push({
        id,
        name,
        detail: `Migration ${id} ("${name}") imports "${fileName}", which is not a numbered migration file on disk.`,
      });
      continue;
    }
    if (diskEntry.id !== id) {
      violations.push({
        id,
        name,
        detail: `Migration ${id} ("${name}") imports "${fileName}" whose filename prefix is ${diskEntry.id}.`,
      });
      continue;
    }
    boundDiskFiles.add(fileName);
  }

  for (const [file, entry] of diskFiles) {
    if (!boundDiskFiles.has(file)) {
      violations.push({
        id: entry.id,
        name: null,
        detail: `Numbered migration file ${file} (id ${entry.id}) on disk is not registered in ${migrationsFile}.`,
      });
    }
  }

  return violations;
}

/**
 * Extracts all static import, re-export, dynamic `import()`, and `require()`
 * specifiers from a TypeScript migration file using the TypeScript AST.
 */
export function extractMigrationImportSpecifiers(fileName: string, source: string): string[] {
  const ast = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
      return;
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression;
      specifiers.push(ts.isStringLiteral(expr) ? expr.text : "<dynamic require>");
      return;
    }
    if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isDynamicImport || isRequireCall) {
        const firstArg = node.arguments[0];
        specifiers.push(
          firstArg && ts.isStringLiteralLike(firstArg)
            ? firstArg.text
            : isDynamicImport
              ? "<dynamic import>"
              : "<dynamic require>",
        );
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(ast);
  return specifiers;
}

const ALLOWED_PARENT_PERSISTENCE_MODULES: ReadonlySet<string> = new Set([
  "/persistence/modelSelectionCompatibility.ts",
  "/persistence/modelSelectionCompatibility",
]);

/**
 * Approves only self-contained persistence, Effect, SQL, contract, and pure shared
 * subpath imports inside `apps/server/src/persistence/Migrations/`.
 *
 * Rejects accidental coupling to runtime orchestration, providers, agentGateway,
 * live persistence layers (`../Layers*`), runtime persistence I/O modules
 * (`../MigrationBackup*`, `../NodeSqliteClient*`, `../SqliteCompaction*`,
 * `../DatabaseLifecycleLock*`), Node I/O builtins, desktop, or web.
 */
export function validateMigrationImportSpecifier(
  specifier: string,
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  if (specifier === "<dynamic import>" || specifier === "<dynamic require>") {
    return {
      allowed: false,
      reason: "Dynamic non-literal imports/requires are disallowed in migrations.",
    };
  }
  if (specifier === "effect" || specifier.startsWith("effect/")) {
    return { allowed: true };
  }
  if (specifier === "@qooqi/contracts" || specifier.startsWith("@qooqi/contracts/")) {
    return { allowed: true };
  }
  if (specifier.startsWith("@qooqi/shared/")) {
    return { allowed: true };
  }
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const virtualBase = "/persistence/Migrations";
    const resolved = posix.normalize(posix.join(virtualBase, specifier));
    if (testFilePattern.test(resolved)) {
      return {
        allowed: false,
        reason: "Migrations must not import test files.",
      };
    }
    if (resolved.startsWith("/persistence/Migrations/")) {
      return { allowed: true };
    }
    if (resolved === "/persistence/Layers" || resolved.startsWith("/persistence/Layers/")) {
      return {
        allowed: false,
        reason:
          "Migrations must not import live persistence Layers (which pull in runtime services/orchestration).",
      };
    }
    if (
      resolved.startsWith("/persistence/Services/") ||
      ALLOWED_PARENT_PERSISTENCE_MODULES.has(resolved)
    ) {
      return { allowed: true };
    }
    if (resolved.startsWith("/persistence/")) {
      return {
        allowed: false,
        reason:
          `Parent persistence module "${specifier}" is not in the migration allowlist ` +
          "(allowed parent persistence imports: ../Services/* and ../modelSelectionCompatibility.ts).",
      };
    }
    return {
      allowed: false,
      reason:
        "Relative import escapes apps/server/src/persistence/ (disallowed coupling to orchestration/provider/agentGateway/desktop/web).",
    };
  }
  return {
    allowed: false,
    reason:
      `External or cross-surface module "${specifier}" is not in the migration allowlist ` +
      "(allowed: effect/*, @qooqi/contracts, @qooqi/shared/*, and local persistence helpers).",
  };
}

export function findMigrationImportViolations(
  files: ReadonlyArray<{ readonly file: string; readonly content: string }>,
): MigrationImportViolation[] {
  const violations: MigrationImportViolation[] = [];
  for (const { file, content } of files) {
    for (const specifier of extractMigrationImportSpecifiers(file, content)) {
      const check = validateMigrationImportSpecifier(specifier);
      if (!check.allowed) {
        violations.push({ file, specifier, reason: check.reason });
      }
    }
  }
  return violations;
}

function main(argv: readonly string[] = process.argv.slice(2)): void {
  const updateFreezeManifest = argv.includes("--update-freeze-manifest");
  const currentSource = readFileSync(resolve(repoRoot, migrationsFile), "utf8");
  const currentEntries = parseMigrationLineage(currentSource);
  const allowances = [
    ...parseMigrationLineageAllowances(currentSource),
    ...HANDLED_RELEASED_DIVERGENCES,
  ];

  const structureProblems = findLineageStructureViolations(currentEntries);
  if (structureProblems.length > 0) {
    console.error("Migration lineage is malformed:");
    for (const problem of structureProblems) console.error(`- ${problem}`);
    process.exitCode = 1;
    return;
  }

  const {
    numbered: diskMigrations,
    helpers: diskHelpers,
    allSourceFiles,
  } = collectMigrationFiles();

  // Gate 0: Verify Migrations.ts binds every migration entry directly to its numbered file
  const bindingViolations = findMigrationBindingViolations(currentSource, diskMigrations);
  if (bindingViolations.length > 0) {
    console.error("Migration registration binding check failed:");
    for (const violation of bindingViolations) {
      console.error(`- ${violation.detail}`);
    }
    process.exitCode = 1;
    return;
  }

  // Gate 1: Restricted imports across all non-test files under Migrations/
  const importViolations = findMigrationImportViolations(allSourceFiles);
  if (importViolations.length > 0) {
    console.error(
      "Migration restricted-import check failed. Migrations may only import approved " +
        "Effect/SQL, @qooqi/contracts, @qooqi/shared/*, and local persistence modules:",
    );
    for (const violation of importViolations) {
      console.error(`- ${violation.file}: "${violation.specifier}" — ${violation.reason}`);
    }
    process.exitCode = 1;
    return;
  }

  // Gate 2: Frozen migration & helper content hashes
  const manifestPath = resolve(repoRoot, freezeManifestRelativePath);
  if (updateFreezeManifest) {
    let existingManifest: MigrationFreezeManifest | null = null;
    if (existsSync(manifestPath)) {
      const rawExisting = readFileSync(manifestPath, "utf8");
      const parsedRaw = JSON.parse(rawExisting) as Partial<MigrationFreezeManifest> | null;
      if (parsedRaw && parsedRaw.helpers === undefined) {
        existingManifest = parseMigrationFreezeManifest(
          JSON.stringify({ ...parsedRaw, helpers: {} }),
        );
      } else {
        existingManifest = parseMigrationFreezeManifest(rawExisting);
      }
    }
    const { manifest, addedCount } = buildUpdatedFreezeManifest(
      existingManifest,
      diskMigrations,
      diskHelpers,
    );
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    console.log(
      `Updated ${freezeManifestRelativePath}: ${Object.keys(manifest.migrations).length} frozen ` +
        `migrations and ${Object.keys(manifest.helpers).length} frozen helpers ` +
        `(highestFrozenId=${manifest.highestFrozenId}, added=${addedCount}).`,
    );
    return;
  }

  if (!existsSync(manifestPath)) {
    console.error(
      `Migration freeze manifest is missing at ${freezeManifestRelativePath}. ` +
        "Run `node scripts/check-migration-lineage.ts --update-freeze-manifest` to generate it.",
    );
    process.exitCode = 1;
    return;
  }
  const freezeManifest = parseMigrationFreezeManifest(readFileSync(manifestPath, "utf8"));
  const { violations: freezeViolations, unfrozenNewMigrations } = findFrozenMigrationViolations(
    freezeManifest,
    diskMigrations,
    diskHelpers,
  );
  if (freezeViolations.length > 0) {
    console.error("Migration content freeze check failed:");
    for (const violation of freezeViolations) {
      console.error(`- ${violation.detail}`);
    }
    process.exitCode = 1;
    return;
  }

  const family = currentMigrationLineageFamily();
  const tags = resolveReleaseTags(defaultListTags, family);
  const frozenCount = Object.keys(freezeManifest.migrations).length;
  const unfrozenNote =
    unfrozenNewMigrations.length === 0
      ? ""
      : ` (${unfrozenNewMigrations.length} new migration(s) > ${freezeManifest.highestFrozenId} not yet frozen)`;

  if (tags.length === 0) {
    console.warn(
      `Migration freeze (${frozenCount} files) and import (${allSourceFiles.length} files) checks passed${unfrozenNote}; ` +
        `release-tag lineage check skipped because no ${family} release tags are available in this checkout. ` +
        "Fetch tags (actions/checkout with fetch-depth: 0) to enable it.",
    );
    return;
  }

  const checked: string[] = [];
  const skipped: string[] = [];
  const perTag: Array<{ tag: string; violations: readonly MigrationLineageViolation[] }> = [];
  for (const tag of tags) {
    const released = git(["show", `${tag}:${migrationsFile}`]);
    if (released.status !== 0) {
      // Predates the file, or history is too shallow to read it. Either way this
      // tag carries no lineage claim we can verify.
      skipped.push(tag);
      continue;
    }
    let releasedEntries: MigrationLineageEntry[];
    try {
      releasedEntries = parseMigrationLineage(released.stdout);
    } catch {
      // A release whose entries array we cannot parse predates the shape this
      // guard understands; failing on it would block every future change.
      skipped.push(tag);
      continue;
    }
    checked.push(tag);
    const violations = findReleasedLineageViolations(releasedEntries, currentEntries, allowances);
    if (violations.length > 0) perTag.push({ tag, violations });
  }

  if (checked.length === 0) {
    console.warn(
      `Migration freeze (${frozenCount} files) and import (${allSourceFiles.length} files) checks passed${unfrozenNote}; ` +
        `release-tag lineage check skipped because ${migrationsFile} is not readable at any of the ` +
        `${tags.length} release tags. Fetch full history to enable it.`,
    );
    return;
  }

  const skippedNote = skipped.length === 0 ? "" : ` (${skipped.length} unreadable tags skipped)`;
  if (perTag.length === 0) {
    console.log(
      `Migration lineage check passed: all migrations shipped across ${checked.length} ${family} release ` +
        `tags (${checked[checked.length - 1]}..${checked[0]}) keep their released (id, name), ` +
        `${frozenCount} frozen migration hashes verified${unfrozenNote}, and ` +
        `${allSourceFiles.length} migration files passed restricted-import checks${skippedNote}.`,
    );
    return;
  }

  console.error(
    "Migration lineage changed for migrations that were already shipped. " +
      "Released (id, name) pairs are recorded in every user's effect_sql_migrations table; " +
      "changing one makes the reconciler treat those databases as a foreign lineage and replay " +
      "their schema. Append a new migration instead of renumbering or renaming a shipped one, " +
      "or declare a reviewed MIGRATION_LINEAGE_ALIASES entry if the change already shipped.",
  );
  for (const { violation, tags: shippedIn } of groupViolationsByPair(perTag)) {
    console.error(
      `- migration ${violation.id}: ${shippedIn.join(", ")} shipped ` +
        `"${violation.releasedName}", ${migrationsFile} now has ${
          violation.currentName === null ? "no entry" : `"${violation.currentName}"`
        }.`,
    );
  }
  process.exitCode = 1;
}

if (import.meta.main) main();
