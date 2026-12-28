import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  analyzeTypeScriptSource,
  applyBaselineTightening,
  countDuplicateHeavyLockfilePackages,
  countSourceFileLines,
  evaluateDebtRatchet,
  hasDebtCandidateBytes,
  hasDebtCandidateTokens,
  isTestSourceFile,
  measureRepositoryDebtMetrics,
  OVERSIZED_SOURCE_FILE_LINE_THRESHOLD,
  validateBaselineFile,
  type DebtRatchetBaselineFile,
} from "./debt-ratchet.ts";

const scriptDir = resolve(fileURLToPath(import.meta.url), "..");
const repoRoot = resolve(scriptDir, "..");
const scriptPath = resolve(scriptDir, "debt-ratchet.ts");

const SAMPLE_BASELINE: DebtRatchetBaselineFile = {
  schemaVersion: 1,
  metrics: {
    agentsMdBytes: { description: "AGENTS.md bytes", unit: "bytes", baseline: 1000, slack: 100 },
    tsSuppressions: { description: "TS suppressions", unit: "directives", baseline: 10, slack: 2 },
    anyUsages: { description: "Any usages", unit: "usages", baseline: 20, slack: 4 },
    todoFixmeComments: { description: "TODO/FIXME", unit: "comments", baseline: 8, slack: 2 },
    serverSyncFsBudgetEntries: {
      description: "Sync FS budget",
      unit: "references",
      baseline: 50,
      slack: 5,
    },
    lockfileDuplicateHeavyPackages: {
      description: "Duplicate heavy lockfile packages",
      unit: "duplicates",
      baseline: 0,
      slack: 0,
    },
    oversizedSourceFiles: {
      description: "Oversized source files",
      unit: "files",
      baseline: 40,
      slack: 2,
    },
  },
};

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("debt-ratchet", () => {
  it("counts TS suppressions, as any / : any, and TODO/FIXME accurately without string or JSX false positives", () => {
    const tsxFixture = `
// @ts-ignore legacy shim
/* @ts-expect-error test override */
// @ts-nocheck
// TODO: remove after migration
/* FIXME: tighten types */
export function demo(input: any, safe: string): any {
  const text = "// @ts-ignore TODO: FIXME as any : any";
  const templ = \`not a suppression @ts-expect-error \${input as any}\`;
  const note = "Persistent TODOs stay untouched";
  return <div>Note: any user can see TODO and @ts-ignore text {text} {templ} {note}</div>;
}
`;
    const counts = analyzeTypeScriptSource(tsxFixture, "demo.tsx");
    expect(counts).toEqual({
      tsSuppressions: 3,
      anyUsages: 3,
      todoFixmeComments: 2,
    });
  });

  it("bypasses ts.createSourceFile on clean files while maintaining exact parity on comment/newline/predicate any syntax", () => {
    let parseCalls = 0;
    const onAstParse = () => {
      parseCalls += 1;
    };

    // Files with prose "any", lowercase "todo"/"fixme", or identifiers containing "any"
    // must hit the fast-path without invoking the TypeScript parser.
    const cleanSource = `
// Check if any company item has lowercase todo or fixme notes.
export function greet(anything: string): string {
  return "Do not throw on any error";
}
`;
    expect(hasDebtCandidateTokens(cleanSource)).toBe(false);
    expect(analyzeTypeScriptSource(cleanSource, "clean.ts", { onAstParse })).toEqual({
      tsSuppressions: 0,
      anyUsages: 0,
      todoFixmeComments: 0,
    });
    expect(parseCalls).toBe(0);

    // Tricky syntactic positions with intervening comments/newlines and type predicates
    // must pass the prefilter and match exact AST counts.
    const trickySource = `
export function isMatch(value: unknown): value is any {
  const casted = value as/*inline*/any;
  const multi:
    // comment between colon and type
    any = casted;
  return Boolean(multi);
}
export interface Shape {
  [key: string]: any;
  opt?: any;
  call(): any;
}
export class Holder {
  field!: /* block */ any;
}
// Note: any comment with colon-any falls through to AST and counts as 0.
const prose = "x: any";
`;
    expect(hasDebtCandidateTokens(trickySource)).toBe(true);
    expect(analyzeTypeScriptSource(trickySource, "tricky.ts", { onAstParse })).toEqual({
      tsSuppressions: 0,
      anyUsages: 7,
      todoFixmeComments: 0,
    });
    expect(parseCalls).toBe(1);

    // Standalone FunctionType (`() => any`) and ConstructorType (`new () => any`)
    // have no `:`, `as`, or `is` tokens and must still pass the prefilter.
    for (const arrowTypeSource of [
      "export type F = () => any;",
      "export type C = new () => any;",
      "export type FnWithComment = () => /* return */ any;",
    ]) {
      expect(hasDebtCandidateTokens(arrowTypeSource)).toBe(true);
      expect(analyzeTypeScriptSource(arrowTypeSource, "fn-type.ts", { onAstParse })).toEqual({
        tsSuppressions: 0,
        anyUsages: 1,
        todoFixmeComments: 0,
      });
    }
    expect(parseCalls).toBe(4);
  });

  it("byte-level prefilter skips clean UTF-8 buffers without false negatives near multi-byte characters", () => {
    expect(
      hasDebtCandidateBytes(
        Buffer.from('export const msg = "café — 日本語 🚀 without debt tokens";\n', "utf8"),
      ),
    ).toBe(false);

    for (const sample of [
      "// 日本語 @ts-expect-error keep\nexport const a = 1;\n",
      "// café @ts-ignore keep\nexport const b = 1;\n",
      "// 🚀 @ts-nocheck\nexport const c = 1;\n",
      "// 日本語 TODO: tighten\nexport const d = 1;\n",
      "// café FIXME: clean up\nexport const e = 1;\n",
      'export const x: /* 日本語 */ any = "🚀";\n',
      "export type Fn = () => any;\n",
    ]) {
      expect(hasDebtCandidateBytes(Buffer.from(sample, "utf8"))).toBe(true);
      expect(hasDebtCandidateTokens(sample)).toBe(true);
    }
  });

  it("enforces two-sided ratchet: fails on regressions and warns on ratchet-down opportunities", () => {
    const clean = evaluateDebtRatchet(
      {
        agentsMdBytes: 950,
        tsSuppressions: 9,
        anyUsages: 18,
        todoFixmeComments: 7,
        serverSyncFsBudgetEntries: 48,
        lockfileDuplicateHeavyPackages: 0,
        oversizedSourceFiles: 39,
      },
      SAMPLE_BASELINE,
    );
    expect(clean.passed).toBe(true);
    expect(clean.hasRegressions).toBe(false);
    expect(clean.hasRatchetDownOpportunities).toBe(false);

    const regressed = evaluateDebtRatchet(
      {
        agentsMdBytes: 1000,
        tsSuppressions: 11, // +1 over baseline
        anyUsages: 20,
        todoFixmeComments: 8,
        serverSyncFsBudgetEntries: 50,
        lockfileDuplicateHeavyPackages: 0,
        oversizedSourceFiles: 40,
      },
      SAMPLE_BASELINE,
    );
    expect(regressed.passed).toBe(false);
    expect(regressed.hasRegressions).toBe(true);
    expect(regressed.results.find((r) => r.key === "tsSuppressions")?.status).toBe("regressed");

    const improved = evaluateDebtRatchet(
      {
        agentsMdBytes: 1000,
        tsSuppressions: 6, // 4 below baseline (> slack of 2)
        anyUsages: 20,
        todoFixmeComments: 8,
        serverSyncFsBudgetEntries: 50,
        lockfileDuplicateHeavyPackages: 0,
        oversizedSourceFiles: 40,
      },
      SAMPLE_BASELINE,
    );
    expect(improved.passed).toBe(true);
    expect(improved.hasRatchetDownOpportunities).toBe(true);
    expect(improved.results.find((r) => r.key === "tsSuppressions")?.status).toBe("ratchet_down");

    const strictImproved = evaluateDebtRatchet(
      {
        agentsMdBytes: 1000,
        tsSuppressions: 6,
        anyUsages: 20,
        todoFixmeComments: 8,
        serverSyncFsBudgetEntries: 50,
        lockfileDuplicateHeavyPackages: 0,
        oversizedSourceFiles: 40,
      },
      SAMPLE_BASELINE,
      { failOnRatchetDown: true },
    );
    expect(strictImproved.passed).toBe(false);
  });

  it("tightens improved baselines with --update and refuses to raise baselines without --allow-increase", () => {
    const tightened = applyBaselineTightening(
      {
        agentsMdBytes: 800,
        tsSuppressions: 5,
        anyUsages: 20,
        todoFixmeComments: 8,
        serverSyncFsBudgetEntries: 40,
        lockfileDuplicateHeavyPackages: 0,
        oversizedSourceFiles: 40,
      },
      SAMPLE_BASELINE,
    );
    expect(tightened.updatedKeys).toEqual([
      "agentsMdBytes",
      "tsSuppressions",
      "serverSyncFsBudgetEntries",
    ]);
    expect(tightened.nextBaseline.metrics.agentsMdBytes.baseline).toBe(800);
    expect(tightened.nextBaseline.metrics.tsSuppressions.baseline).toBe(5);
    expect(tightened.nextBaseline.metrics.serverSyncFsBudgetEntries.baseline).toBe(40);

    expect(() =>
      applyBaselineTightening(
        {
          agentsMdBytes: 1000,
          tsSuppressions: 12,
          anyUsages: 20,
          todoFixmeComments: 8,
          serverSyncFsBudgetEntries: 50,
          lockfileDuplicateHeavyPackages: 0,
          oversizedSourceFiles: 40,
        },
        SAMPLE_BASELINE,
      ),
    ).toThrow(/Refusing to raise baseline for 'tsSuppressions'/);
  });

  it("detects duplicate heavy resolutions in bun.lock and oversized non-test source files", () => {
    const cleanLock = `{
      "lockfileVersion": 1,
      "packages": {
        "wrangler": ["wrangler@4.159.0", "", {}, "sha512-a",],
        "@qooqi/api/wrangler": ["wrangler@4.159.0", "", {}, "sha512-a",],
        "workerd": ["workerd@1.20261109.1", "", {}, "sha512-b",],
      },
    }`;
    expect(countDuplicateHeavyLockfilePackages(cleanLock)).toBe(0);

    const duplicatedLock = `{
      "lockfileVersion": 1,
      "packages": {
        "wrangler": ["wrangler@4.135.0", "", {}, "sha512-old",],
        "@qooqi/api/wrangler": ["wrangler@4.159.0", "", {}, "sha512-new",],
        "workerd": ["workerd@1.20260918.1", "", {}, "sha512-w1",],
        "@qooqi/api/workerd": ["workerd@1.20261109.1", "", {}, "sha512-w2",],
        "react": ["react@19.2.4", "", {}, "sha512-r",],
      },
    }`;
    expect(countDuplicateHeavyLockfilePackages(duplicatedLock)).toBe(2);

    expect(countSourceFileLines(Buffer.from("", "utf8"))).toBe(0);
    expect(countSourceFileLines(Buffer.from("a\nb\n", "utf8"))).toBe(2);
    expect(countSourceFileLines(Buffer.from("a\nb", "utf8"))).toBe(2);
    expect(isTestSourceFile("Foo.test.ts")).toBe(true);
    expect(isTestSourceFile("Foo.browser.tsx")).toBe(true);
    expect(isTestSourceFile("Foo.ts")).toBe(false);
  });

  it("ignores hidden generated directories and supports CLI --check and --update on an isolated fixture repo", () => {
    const dir = createTempDir("qooqi-debt-ratchet-");
    mkdirSync(join(dir, "apps/web/src"), { recursive: true });
    mkdirSync(join(dir, "apps/marketing/.source"), { recursive: true });
    mkdirSync(join(dir, "packages/shared/src"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });

    writeFileSync(join(dir, "AGENTS.md"), "Agent instructions\n", "utf8");
    writeFileSync(
      join(dir, "apps/web/src/app.ts"),
      "// @ts-expect-error test\nexport const x: any = 1;\n",
      "utf8",
    );
    // Generated dot-directory file must be ignored.
    writeFileSync(
      join(dir, "apps/marketing/.source/generated.ts"),
      "// @ts-nocheck\nexport const y: any = 2;\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "scripts/server-sync-fs-budget.json"),
      JSON.stringify({ "apps/server/src/a.ts": { reason: "r", references: { statSync: 2 } } }),
      "utf8",
    );

    writeFileSync(
      join(dir, "apps/web/src/monolith.ts"),
      "export const line = 1;\n".repeat(OVERSIZED_SOURCE_FILE_LINE_THRESHOLD + 1),
      "utf8",
    );
    writeFileSync(
      join(dir, "apps/web/src/monolith.test.ts"),
      "export const testLine = 1;\n".repeat(OVERSIZED_SOURCE_FILE_LINE_THRESHOLD + 10),
      "utf8",
    );
    writeFileSync(
      join(dir, "bun.lock"),
      JSON.stringify({
        lockfileVersion: 1,
        packages: {
          wrangler: ["wrangler@4.135.0", "", {}, "sha512-old"],
          "other/wrangler": ["wrangler@4.159.0", "", {}, "sha512-new"],
        },
      }),
      "utf8",
    );

    const measured = measureRepositoryDebtMetrics(dir);
    expect(measured).toEqual({
      agentsMdBytes: Buffer.byteLength("Agent instructions\n", "utf8"),
      tsSuppressions: 1,
      anyUsages: 1,
      todoFixmeComments: 0,
      serverSyncFsBudgetEntries: 2,
      lockfileDuplicateHeavyPackages: 1,
      oversizedSourceFiles: 1,
    });

    const baselinePath = join(dir, "scripts/debt-ratchet-baseline.json");
    writeFileSync(
      baselinePath,
      JSON.stringify({
        schemaVersion: 1,
        metrics: {
          agentsMdBytes: { description: "AGENTS.md", unit: "bytes", baseline: 500, slack: 10 },
          tsSuppressions: { description: "TS", unit: "directives", baseline: 5, slack: 1 },
          anyUsages: { description: "any", unit: "usages", baseline: 1, slack: 0 },
          todoFixmeComments: { description: "todo", unit: "comments", baseline: 0, slack: 0 },
          serverSyncFsBudgetEntries: {
            description: "syncfs",
            unit: "references",
            baseline: 2,
            slack: 0,
          },
          lockfileDuplicateHeavyPackages: {
            description: "dups",
            unit: "duplicates",
            baseline: 1,
            slack: 0,
          },
          oversizedSourceFiles: {
            description: "oversized",
            unit: "files",
            baseline: 1,
            slack: 0,
          },
        },
      }),
      "utf8",
    );

    const checkRun = spawnSync(
      process.execPath,
      [scriptPath, "--check", "--root", dir, "--baseline", baselinePath, "--json"],
      { encoding: "utf8" },
    );
    expect(checkRun.status).toBe(0);
    const checkJson = JSON.parse(checkRun.stdout) as {
      passed: boolean;
      hasRatchetDownOpportunities: boolean;
    };
    expect(checkJson.passed).toBe(true);
    expect(checkJson.hasRatchetDownOpportunities).toBe(true);

    const updateRun = spawnSync(
      process.execPath,
      [scriptPath, "--update", "--root", dir, "--baseline", baselinePath, "--json"],
      { encoding: "utf8" },
    );
    expect(updateRun.status).toBe(0);
    const updatedBaseline = JSON.parse(
      readFileSync(baselinePath, "utf8"),
    ) as DebtRatchetBaselineFile;
    expect(updatedBaseline.metrics.tsSuppressions.baseline).toBe(1);
    expect(updatedBaseline.metrics.agentsMdBytes.baseline).toBe(measured.agentsMdBytes);
  });

  it("passes cleanly against the live repository baseline", () => {
    const baselinePath = resolve(repoRoot, "scripts/debt-ratchet-baseline.json");
    const baselineFile = validateBaselineFile(
      JSON.parse(readFileSync(baselinePath, "utf8")) as unknown,
    );
    const actualMetrics = measureRepositoryDebtMetrics(repoRoot);
    const result = evaluateDebtRatchet(actualMetrics, baselineFile);
    expect(result.passed).toBe(true);
    expect(result.hasRegressions).toBe(false);
  });
});
