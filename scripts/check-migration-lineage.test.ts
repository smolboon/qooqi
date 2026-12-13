import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  buildUpdatedFreezeManifest,
  collectMigrationFiles,
  computeNormalizedMigrationSha256,
  findFrozenMigrationViolations,
  findLineageStructureViolations,
  findMigrationBindingViolations,
  findMigrationImportViolations,
  findReleasedLineageViolations,
  groupViolationsByPair,
  parseMigrationFreezeManifest,
  parseMigrationLineage,
  parseMigrationLineageAllowances,
  resolveMigrationLineageFamily,
  resolveReleaseTags,
  validateMigrationImportSpecifier,
  type DiskMigrationFile,
  type DiskMigrationHelperFile,
  type MigrationFreezeManifest,
} from "./check-migration-lineage";

const migrationsSource = () =>
  readFileSync(
    fileURLToPath(new URL("../apps/server/src/persistence/Migrations.ts", import.meta.url)),
    "utf8",
  );

const sourceFor = (entries: readonly (readonly [number, string])[]) =>
  `export const migrationEntries = [\n${entries
    .map(([id, name]) => `  [${id}, "${name}", Migration],`)
    .join("\n")}\n] as const;\n`;

const released = [
  [1, "OrchestrationEvents"],
  [53, "BackfillThreadActivitySequence"],
  [54, "ProjectPullRequestPins"],
] as const;

describe("migration lineage guard", () => {
  it("parses ids and names, ignoring comments around the entries", () => {
    const source = `
      // [99, "NotAnEntry"] in a comment above the array
      export const migrationEntries = [
        [1, "OrchestrationEvents", Migration0001],
        // A note about the next slot.
        [2, "OrchestrationCommandReceipts", Migration0002],
      ] as const;
    `;
    expect(parseMigrationLineage(source)).toEqual([
      { id: 1, name: "OrchestrationEvents" },
      { id: 2, name: "OrchestrationCommandReceipts" },
    ]);
  });

  it("throws when the entries array is missing or empty", () => {
    expect(() => parseMigrationLineage("export const other = [];")).toThrow(/migrationEntries/u);
    expect(() => parseMigrationLineage("export const migrationEntries = [] as const;")).toThrow(
      /zero migrations/u,
    );
  });

  it("passes when new migrations are appended", () => {
    const current = parseMigrationLineage(
      sourceFor([...released, [55, "ManagedAttachments"], [56, "CommandReceiptFingerprints"]]),
    );
    expect(
      findReleasedLineageViolations(parseMigrationLineage(sourceFor(released)), current),
    ).toEqual([]);
  });

  it("fails and names the pair when a shipped migration is renumbered", () => {
    // The v0.6.0 regression: 54 became a different migration and the pins
    // migration moved to 69.
    const current = parseMigrationLineage(
      sourceFor([
        [1, "OrchestrationEvents"],
        [53, "BackfillThreadActivitySequence"],
        [54, "DurableProviderCommandDelivery"],
        [69, "ProjectPullRequestPins"],
      ]),
    );
    expect(
      findReleasedLineageViolations(parseMigrationLineage(sourceFor(released)), current),
    ).toEqual([
      {
        id: 54,
        releasedName: "ProjectPullRequestPins",
        currentName: "DurableProviderCommandDelivery",
      },
    ]);
  });

  it("fails when a shipped migration is renamed in place or dropped", () => {
    const renamed = parseMigrationLineage(
      sourceFor([
        [1, "OrchestrationEvents"],
        [53, "BackfillThreadActivitySequence"],
        [54, "ProjectPullRequestPinsV2"],
      ]),
    );
    expect(
      findReleasedLineageViolations(parseMigrationLineage(sourceFor(released)), renamed),
    ).toEqual([
      { id: 54, releasedName: "ProjectPullRequestPins", currentName: "ProjectPullRequestPinsV2" },
    ]);

    const dropped = parseMigrationLineage(
      sourceFor([
        [1, "OrchestrationEvents"],
        [53, "BackfillThreadActivitySequence"],
      ]),
    );
    expect(
      findReleasedLineageViolations(parseMigrationLineage(sourceFor(released)), dropped),
    ).toEqual([{ id: 54, releasedName: "ProjectPullRequestPins", currentName: null }]);
  });

  it("rejects duplicate and out-of-order ids", () => {
    expect(
      findLineageStructureViolations(
        parseMigrationLineage(
          sourceFor([
            [1, "A"],
            [2, "B"],
          ]),
        ),
      ),
    ).toEqual([]);
    expect(
      findLineageStructureViolations(
        parseMigrationLineage(
          sourceFor([
            [1, "A"],
            [1, "B"],
          ]),
        ),
      ),
    ).toHaveLength(2);
    expect(
      findLineageStructureViolations(
        parseMigrationLineage(
          sourceFor([
            [2, "A"],
            [1, "B"],
          ]),
        ),
      ),
    ).toHaveLength(1);
  });

  it("checks every release tag, newest first, and degrades to an empty list", () => {
    // Users skip versions: a database is wedged by the release it was created
    // under, not by the newest one.
    expect(resolveReleaseTags(() => ["v0.6.0", "v0.5.5", "v0.5.4"], "shared")).toEqual([
      "v0.6.0",
      "v0.5.5",
      "v0.5.4",
    ]);
    expect(resolveReleaseTags(() => [])).toEqual([]);
  });

  it.each([
    ["1.0.5", "shared"],
    ["1.0.6-beta.1", "shared"],
    ["1.0.6-remote.14", "remote"],
  ] as const)("derives %s history from matching package metadata", (version, family) => {
    expect(resolveMigrationLineageFamily(version, version)).toBe(family);
  });

  it.each([
    [undefined, undefined],
    ["", ""],
    ["1.0.5", "1.0.6"],
    ["1.0.6-beta.1", "1.0.6-remote.1"],
    ["1.0.6-other.1", "1.0.6-other.1"],
    ["1.0.6-remote", "1.0.6-remote"],
  ])("refuses ambiguous package metadata %s / %s", (serverVersion, desktopVersion) => {
    expect(() => resolveMigrationLineageFamily(serverVersion, desktopVersion)).toThrow();
  });

  it.each([
    ["shared", ["v1.0.6-beta.1", "v1.0.5", "v0.0.18.1"]],
    ["remote", ["v1.0.6-remote.14", "v1.0.6-remote.8"]],
  ] as const)(
    "checks every tag in the %s database family without dropping legacy history",
    (family, expected) => {
      expect(
        resolveReleaseTags(
          () => ["v1.0.6-remote.14", "v1.0.6-remote.8", "v1.0.6-beta.1", "v1.0.5", "v0.0.18.1"],
          family,
        ),
      ).toEqual(expected);
    },
  );

  it("exempts a divergence the runtime declares it can repair", () => {
    const current = parseMigrationLineage(
      sourceFor([
        [1, "OrchestrationEvents"],
        [54, "DurableProviderCommandDelivery"],
        [69, "ProjectPullRequestPins"],
      ]),
    );
    const shipped = parseMigrationLineage(sourceFor(released));

    expect(findReleasedLineageViolations(shipped, current)).toHaveLength(2);
    expect(
      findReleasedLineageViolations(shipped, current, [
        { id: 53, name: "BackfillThreadActivitySequence" },
        { id: 54, name: "ProjectPullRequestPins" },
      ]),
    ).toEqual([]);
  });

  it("reads the alias allowances this repository actually declares", () => {
    // The v0.6.0 renumber is repaired at runtime, so the guard must not keep
    // failing on it forever.
    expect(parseMigrationLineageAllowances(migrationsSource())).toContainEqual({
      id: 54,
      name: "ProjectPullRequestPins",
    });
    expect(parseMigrationLineageAllowances("export const other = [];")).toEqual([]);
  });

  it("reports one line per broken pair, listing every tag that shipped it", () => {
    const violation = { id: 54, releasedName: "ProjectPullRequestPins", currentName: null };
    expect(
      groupViolationsByPair([
        { tag: "v0.5.5", violations: [violation] },
        { tag: "v0.5.4", violations: [violation] },
      ]),
    ).toEqual([{ violation, tags: ["v0.5.5", "v0.5.4"] }]);
  });

  it("holds for this repository's own lineage", () => {
    const entries = parseMigrationLineage(migrationsSource());
    expect(findLineageStructureViolations(entries)).toEqual([]);
    expect(entries.length).toBeGreaterThan(50);
  });
});

const toDiskMap = (entries: readonly DiskMigrationFile[]) =>
  new Map(entries.map((entry) => [entry.file, entry] as const));

const toHelperMap = (entries: readonly DiskMigrationHelperFile[]) =>
  new Map(entries.map((entry) => [entry.file, entry] as const));

describe("migration content freeze guard", () => {
  const hashA = computeNormalizedMigrationSha256("export default Effect.void;\n");
  const hashB = computeNormalizedMigrationSha256("export default Effect.void; // v2\n");
  const manifest: MigrationFreezeManifest = {
    version: 1,
    highestFrozenId: 2,
    migrations: {
      "001_First.ts": { id: 1, sha256: hashA },
      "002_Second.ts": { id: 2, sha256: hashA },
    },
    helpers: {
      "schemaHelpers.ts": { sha256: hashA },
    },
  };

  it("normalizes CRLF and LF to the exact same SHA-256 digest", () => {
    expect(computeNormalizedMigrationSha256("line1\r\nline2\r\n")).toBe(
      computeNormalizedMigrationSha256("line1\nline2\n"),
    );
  });

  it("passes when frozen migrations and helpers match and allows newly appended migrations above highestFrozenId", () => {
    const disk = toDiskMap([
      { file: "001_First.ts", id: 1, sha256: hashA },
      { file: "002_Second.ts", id: 2, sha256: hashA },
      { file: "003_Third.ts", id: 3, sha256: hashB },
    ]);
    const helpers = toHelperMap([{ file: "schemaHelpers.ts", sha256: hashA }]);
    const result = findFrozenMigrationViolations(manifest, disk, helpers);
    expect(result.violations).toEqual([]);
    expect(result.unfrozenNewMigrations).toEqual([{ file: "003_Third.ts", id: 3, sha256: hashB }]);
  });

  it("fails on modified, missing, or backfilled frozen migrations and modified/unfrozen helpers", () => {
    const disk = toDiskMap([
      { file: "001_First.ts", id: 1, sha256: hashB },
      // 002_Second.ts missing; 002_Sneaky.ts added at id <= highestFrozenId
      { file: "002_Sneaky.ts", id: 2, sha256: hashA },
    ]);
    const helpers = toHelperMap([
      { file: "schemaHelpers.ts", sha256: hashB },
      { file: "newHelper.ts", sha256: hashA },
    ]);
    const result = findFrozenMigrationViolations(manifest, disk, helpers);
    expect(result.violations.map((v) => `${v.file}:${v.kind}`)).toEqual([
      "newHelper.ts:helper-unfrozen",
      "schemaHelpers.ts:helper-modified",
      "001_First.ts:modified",
      "002_Second.ts:missing",
      "002_Sneaky.ts:unfrozen-at-or-below-high-water",
    ]);
  });

  it("updates the freeze manifest only by appending new migrations/helpers and refuses to overwrite modified ones", () => {
    const updated = buildUpdatedFreezeManifest(
      manifest,
      toDiskMap([
        { file: "001_First.ts", id: 1, sha256: hashA },
        { file: "002_Second.ts", id: 2, sha256: hashA },
        { file: "003_Third.ts", id: 3, sha256: hashB },
      ]),
      toHelperMap([
        { file: "schemaHelpers.ts", sha256: hashA },
        { file: "extraHelper.ts", sha256: hashB },
      ]),
    );
    expect(updated.addedCount).toBe(2);
    expect(updated.manifest.highestFrozenId).toBe(3);
    expect(updated.manifest.migrations["003_Third.ts"]).toEqual({ id: 3, sha256: hashB });
    expect(updated.manifest.helpers["extraHelper.ts"]).toEqual({ sha256: hashB });

    expect(() =>
      buildUpdatedFreezeManifest(
        manifest,
        toDiskMap([
          { file: "001_First.ts", id: 1, sha256: hashB },
          { file: "002_Second.ts", id: 2, sha256: hashA },
        ]),
        toHelperMap([{ file: "schemaHelpers.ts", sha256: hashA }]),
      ),
    ).toThrow(/already-frozen migrations changed/u);

    expect(() =>
      buildUpdatedFreezeManifest(
        manifest,
        toDiskMap([
          { file: "001_First.ts", id: 1, sha256: hashA },
          { file: "002_Second.ts", id: 2, sha256: hashA },
        ]),
        toHelperMap([{ file: "schemaHelpers.ts", sha256: hashB }]),
      ),
    ).toThrow(/already-frozen migrations changed/u);
  });

  it("rejects malformed freeze manifests", () => {
    expect(() => parseMigrationFreezeManifest("{}")).toThrow(/Invalid migration freeze manifest/u);
    expect(() =>
      parseMigrationFreezeManifest(
        JSON.stringify({
          version: 1,
          highestFrozenId: 1,
          migrations: { "001_Bad.ts": { id: 1, sha256: "not-a-sha" } },
          helpers: {},
        }),
      ),
    ).toThrow(/Invalid migration freeze entry/u);
  });

  it("matches every current migration and helper in scripts/migration-freeze-manifest.json", () => {
    const manifestSource = readFileSync(
      fileURLToPath(new URL("./migration-freeze-manifest.json", import.meta.url)),
      "utf8",
    );
    const repoManifest = parseMigrationFreezeManifest(manifestSource);
    const { numbered, helpers } = collectMigrationFiles();
    const { violations, unfrozenNewMigrations } = findFrozenMigrationViolations(
      repoManifest,
      numbered,
      helpers,
    );
    expect(violations).toEqual([]);
    expect(unfrozenNewMigrations).toEqual([]);
    expect(Object.keys(repoManifest.migrations).length).toBe(numbered.size);
    expect(Object.keys(repoManifest.helpers).length).toBe(helpers.size);
  });

  it("verifies Migrations.ts binds every entry directly to its numbered migration file", () => {
    const { numbered } = collectMigrationFiles();
    expect(findMigrationBindingViolations(migrationsSource(), numbered)).toEqual([]);

    const tampered = `
      import M1 from "./Migrations/001_First.ts";
      import Helper from "./Migrations/schemaHelpers.ts";
      export const migrationEntries = [
        [1, "First", M1],
        [2, "BypassHelper", Helper],
        [3, "InlineBypass", Effect.void],
      ] as const;
    `;
    const violations = findMigrationBindingViolations(
      tampered,
      toDiskMap([
        { file: "001_First.ts", id: 1, sha256: hashA },
        { file: "004_Unregistered.ts", id: 4, sha256: hashA },
      ]),
    );
    expect(violations.map((v) => v.detail)).toEqual([
      expect.stringMatching(/schemaHelpers\.ts.*not a numbered migration file/u),
      expect.stringMatching(/Migration 3.*not an inline expression/u),
      expect.stringMatching(/004_Unregistered\.ts.*not registered/u),
    ]);
  });
});

describe("migration restricted-import guard", () => {
  it.each([
    "effect",
    "effect/Effect",
    "effect/Clock",
    "effect/Schema",
    "effect/unstable/sql/SqlClient",
    "@qooqi/contracts",
    "@qooqi/shared/providerInstances",
    "./schemaHelpers.ts",
    "./034_AuthAccessManagement.ts",
    "../modelSelectionCompatibility.ts",
    "../Services/OrchestrationEventDeliveries.ts",
  ])("allows approved migration import %s", (specifier) => {
    expect(validateMigrationImportSpecifier(specifier)).toEqual({ allowed: true });
  });

  it.each([
    "../../orchestration/Layers/OrchestrationEngine.ts",
    "../../provider/Layers/CodexAdapter.ts",
    "../../agentGateway/AgentGateway.ts",
    "../Layers",
    "../Layers/OrchestrationEventStore.ts",
    "../MigrationBackup.ts",
    "../NodeSqliteClient.ts",
    "../SqliteCompaction.ts",
    "../DatabaseLifecycleLock.ts",
    "../../../desktop/src/main.ts",
    "../../../web/src/App.tsx",
    "@qooqi/desktop",
    "@qooqi/web",
    "@qooqi/shared",
    "node:fs",
    "node:child_process",
    "./157_MateParallelTasks.test.ts",
    "<dynamic import>",
    "<dynamic require>",
  ])("rejects disallowed migration import %s", (specifier) => {
    expect(validateMigrationImportSpecifier(specifier).allowed).toBe(false);
  });

  it("detects static, re-export, dynamic import, and require violations while ignoring comments", () => {
    const violations = findMigrationImportViolations([
      {
        file: "999_BadMigration.ts",
        content: `
          // import { ignored } from "../../provider/ignored.ts";
          import * as Effect from "effect/Effect";
          import * as SqlClient from "effect/unstable/sql/SqlClient";
          import { engine } from "../../orchestration/Layers/OrchestrationEngine.ts";
          export { helper } from "../../agentGateway/helper.ts";
          const fsMod = require("node:fs");
          const dyn = (p: string) => import(p);
          export default Effect.void;
        `,
      },
    ]);
    expect(violations.map((v) => v.specifier)).toEqual([
      "../../orchestration/Layers/OrchestrationEngine.ts",
      "../../agentGateway/helper.ts",
      "node:fs",
      "<dynamic import>",
    ]);
  });

  it("passes for all current files in apps/server/src/persistence/Migrations/", () => {
    const { allSourceFiles } = collectMigrationFiles();
    expect(allSourceFiles.length).toBeGreaterThan(150);
    expect(findMigrationImportViolations(allSourceFiles)).toEqual([]);
  });
});
