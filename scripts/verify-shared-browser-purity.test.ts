import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  analyzeBrowserPuritySource,
  evaluatePureModuleInBrowserVm,
  verifySharedBrowserPurity,
} from "./verify-shared-browser-purity.ts";

const repoRoot = resolve(fileURLToPath(import.meta.url), "../..");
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

describe("verify-shared-browser-purity", () => {
  it("catches unguarded default-param process.env, Buffer usage, and node:* imports", () => {
    const leaky = `
      import * as fs from "node:fs";
      export function readFlag(env = process.env) {
        return Buffer.from(env.FLAG ?? "", "utf8").toString("base64url") + String(Boolean(fs));
      }
    `;
    const result = analyzeBrowserPuritySource(leaky, "leaky.ts");
    expect(result.violations.map((v) => v.kind)).toEqual([
      "node-builtin-import",
      "unguarded-node-global",
      "unguarded-node-global",
    ]);
  });

  it("permits typeof-guarded process checks, shadowed identifiers, property names, and type-only imports", () => {
    const clean = `
      import type { Dirent } from "node:fs";
      type Env = Readonly<Record<string, string | undefined>>;
      export function readEnv(): Env {
        return typeof process !== "undefined" && process.env ? process.env : {};
      }
      export function inspect(obj: { process: string; Buffer: number }, process: string): Dirent | null {
        void obj.process;
        void obj.Buffer;
        void process;
        return null;
      }
    `;
    const result = analyzeBrowserPuritySource(clean, "clean.ts");
    expect(result.violations).toEqual([]);
    expect(evaluatePureModuleInBrowserVm(clean, "clean.ts")).toBeNull();
  });

  it("catches top-level ReferenceError in the isolated browser VM sandbox", () => {
    const topLevelCrash = `export const mode = (globalThis as unknown as { missingFlag: { x: number } }).missingFlag.x;`;
    const vmViolation = evaluatePureModuleInBrowserVm(topLevelCrash, "crash.ts");
    expect(vmViolation?.kind).toBe("vm-eval-error");
  });

  it("follows transitive relative imports from web-imported @qooqi/shared subpaths", () => {
    const root = createTempDir("qooqi-browser-purity-");
    mkdirSync(join(root, "apps/web/src"), { recursive: true });
    mkdirSync(join(root, "packages/shared/src"), { recursive: true });

    writeFileSync(
      join(root, "packages/shared/package.json"),
      JSON.stringify({
        name: "@qooqi/shared",
        exports: {
          "./alpha": { import: "./src/alpha.ts" },
          "./serverOnly": { import: "./src/serverOnly.ts" },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(root, "apps/web/src/App.tsx"),
      `import { run } from "@qooqi/shared/alpha";\nexport const out = run();\n`,
      "utf8",
    );
    writeFileSync(
      join(root, "packages/shared/src/alpha.ts"),
      `import { helper } from "./helper.ts";\nexport const run = () => helper();\n`,
      "utf8",
    );
    writeFileSync(
      join(root, "packages/shared/src/helper.ts"),
      `export const helper = () => process.env.SECRET ?? "";\n`,
      "utf8",
    );
    // Server-only subpath not imported by web must not fail the browser purity check.
    writeFileSync(
      join(root, "packages/shared/src/serverOnly.ts"),
      `import * as os from "node:os";\nexport const h = () => os.homedir();\n`,
      "utf8",
    );

    const report = verifySharedBrowserPurity(root);
    expect(report.ok).toBe(false);
    expect(report.checkedSubpaths).toEqual(["@qooqi/shared/alpha"]);
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]?.file).toBe("packages/shared/src/helper.ts");
    expect(report.violations[0]?.kind).toBe("unguarded-node-global");
  });

  it("passes cleanly on the live repository", () => {
    const report = verifySharedBrowserPurity(repoRoot);
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.checkedSubpaths.length).toBeGreaterThan(50);
  });
});
