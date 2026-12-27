import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  REBRAND_CODEMOD_VERSION,
  UPSTREAM_CLOUDFLARE_ACCOUNT_IDS,
  rebrandContent,
  rebrandPath,
} from "./lib/rebrandRules.ts";
import {
  SYNC_MANIFEST_FILE,
  type UpstreamSyncManifest,
  batchReadBlobs,
  computeDriftReport,
  extractAddedDomains,
  fetchUpstreamReadOnly,
  formatDriftReport,
  matchesExcludePath,
  readSyncManifest,
  runUpstreamSync,
  writeSyncManifest,
} from "./sync-upstream.ts";

// Dynamically constructed upstream brand strings so tests stay clean under brand checks.
const brandLower = ["syn", "ara"].join("");
const brandTitle = ["Syn", "ara"].join("");
const brandUpper = ["SYN", "ARA"].join("");
const mateTitle = ["Syn", "Mate"].join("");
const mateLower = ["syn", "mate"].join("");
const authorSlug = ["emanuele", "dipietro"].join("");
const upstreamDomain = ["try", brandLower, ".com"].join("");
const [primaryAccountId, legacyAccountId] = UPSTREAM_CLOUDFLARE_ACCOUNT_IDS;

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Committer",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function writeRepoFile(
  root: string,
  relPath: string,
  contents: string | Buffer,
  mode?: number,
): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, contents);
  if (mode !== undefined) {
    chmodSync(fullPath, mode);
  }
}

function initGitRepo(dir: string): void {
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "user.name", "Test Author");
  git(dir, "config", "user.email", "test@example.com");
}

function setupUpstreamAndForkFixture(): {
  readonly upstreamDir: string;
  readonly forkDir: string;
  readonly baseSha: string;
} {
  const upstreamDir = createTempDir("qooqi-sync-upstream-");
  const forkDir = createTempDir("qooqi-sync-fork-");

  initGitRepo(upstreamDir);
  const homeFile = `packages/shared/src/${brandLower}Home.ts`;
  writeRepoFile(
    upstreamDir,
    homeFile,
    `export const ENV = "${brandUpper}_HOME";\nexport const ORIGIN = "https://api.${upstreamDomain}";\n`,
  );
  writeRepoFile(upstreamDir, "apps/web/src/App.tsx", `export const appName = "${brandTitle}";\n`);
  writeRepoFile(upstreamDir, "bun.lock", `{"name":"@${brandLower}/monorepo","v":1}\n`);
  writeRepoFile(upstreamDir, "obsolete.txt", "remove me later\n");
  writeRepoFile(upstreamDir, "shared-lines.txt", "line1\nline2\nline3\nline4\nline5\n");
  git(upstreamDir, "add", ".");
  git(upstreamDir, "commit", "--quiet", "-m", "upstream base");
  const baseSha = git(upstreamDir, "rev-parse", "HEAD");

  // Fork starts as rebranded copy of upstream base + local Qooqi additions.
  initGitRepo(forkDir);
  for (const relPath of [
    homeFile,
    "apps/web/src/App.tsx",
    "bun.lock",
    "obsolete.txt",
    "shared-lines.txt",
  ]) {
    const raw = readFileSync(join(upstreamDir, relPath), "utf8");
    const mapped = rebrandPath(relPath);
    writeRepoFile(forkDir, mapped, rebrandContent(raw, mapped));
  }
  writeRepoFile(forkDir, "packages/shared/src/hostedServices.ts", "export const OFFLINE = true;\n");
  // Local bespoke edit at top of shared-lines.txt; upstream will edit the bottom.
  writeRepoFile(forkDir, "shared-lines.txt", "LOCAL_LINE1\nline2\nline3\nline4\nline5\n");
  const manifest: UpstreamSyncManifest = {
    upstreamRepo: upstreamDir,
    upstreamBranch: "main",
    direction: "one-way-pull-only",
    lastSyncedSha: baseSha,
    codemodVersion: REBRAND_CODEMOD_VERSION,
    excludePaths: [".github/pr-assets/**", "bun.lock"],
    lastSyncedAt: "2026-12-13T00:00:00.000Z",
  };
  writeSyncManifest(forkDir, manifest);
  git(forkDir, "add", ".");
  git(forkDir, "commit", "--quiet", "-m", "qooqi fork initial");

  return { upstreamDir, forkDir, baseSha };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("sync-upstream helpers", () => {
  it("matches exclude globs accurately", () => {
    expect(matchesExcludePath("bun.lock", [".github/pr-assets/**", "bun.lock"])).toBe(true);
    expect(
      matchesExcludePath(".github/pr-assets/demo/video.mp4", [".github/pr-assets/**", "bun.lock"]),
    ).toBe(true);
    expect(
      matchesExcludePath(".github/workflows/ci.yml", [".github/pr-assets/**", "bun.lock"]),
    ).toBe(false);
    expect(matchesExcludePath("apps/web/bun.lock", ["bun.lock"])).toBe(false);
  });

  it("validates manifest direction strictly as one-way-pull-only", () => {
    const dir = createTempDir("qooqi-sync-manifest-");
    writeFileSync(
      join(dir, SYNC_MANIFEST_FILE),
      JSON.stringify({
        upstreamRepo: "https://example.invalid/repo.git",
        upstreamBranch: "main",
        direction: "bidirectional",
        lastSyncedSha: "a".repeat(40),
        codemodVersion: 1,
        excludePaths: [],
        lastSyncedAt: "",
      }),
    );
    expect(() => readSyncManifest(dir)).toThrow(/one-way-pull-only/);
  });
});

describe("sync-upstream end-to-end", () => {
  it("fetches read-only without configuring any upstream remote or push URL", () => {
    const { upstreamDir, forkDir } = setupUpstreamAndForkFixture();
    const manifest = readSyncManifest(forkDir);
    const fetchedSha = fetchUpstreamReadOnly(forkDir, manifest);

    expect(fetchedSha).toBe(git(upstreamDir, "rev-parse", "HEAD"));
    expect(git(forkDir, "remote")).toBe("");
    expect(git(forkDir, "rev-parse", "refs/remotes/upstream/main")).toBe(fetchedSha);
  });

  it("computes structured drift report and executes clean 3-way synthetic merge across sequential syncs", () => {
    const { upstreamDir, forkDir, baseSha } = setupUpstreamAndForkFixture();
    const homeFile = `packages/shared/src/${brandLower}Home.ts`;

    // Advance upstream with edits, additions, deletions, binary files, wrangler config,
    // migrations, executable script, and excluded files.
    writeRepoFile(
      upstreamDir,
      homeFile,
      `export const ENV = "${brandUpper}_HOME";\nexport const ORIGIN = "https://artifacts.${upstreamDomain}/a";\nexport const ADDED = true;\n`,
    );
    writeRepoFile(upstreamDir, "shared-lines.txt", "line1\nline2\nline3\nline4\nUPSTREAM_LINE5\n");
    rmSync(join(upstreamDir, "obsolete.txt"));
    writeRepoFile(
      upstreamDir,
      "apps/server/src/persistence/Migrations/153_NewMigration.ts",
      `// ${brandTitle} migration\nexport const id = 153;\n`,
    );
    writeRepoFile(
      upstreamDir,
      "apps/api/drizzle/0028_artifacts.sql",
      "CREATE TABLE artifact_publications (id text primary key);\n",
    );
    writeRepoFile(
      upstreamDir,
      "apps/server/package.json",
      JSON.stringify({ name: `@${brandLower}/cli`, version: "2.1.0" }, null, 2),
    );
    writeRepoFile(
      upstreamDir,
      "apps/api/wrangler.artifacts.jsonc",
      [
        "{",
        `  "name": "${brandLower}-artifacts",`,
        `  "account_id": "${primaryAccountId}",`,
        `  "routes": [{ "pattern": "artifacts.${upstreamDomain}/a/*", "zone_name": "${upstreamDomain}" }],`,
        "}",
      ].join("\n"),
    );
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02,
    ]);
    writeRepoFile(upstreamDir, `docs/${brandLower}-preview.png`, pngBytes);
    writeRepoFile(upstreamDir, "scripts/helper.sh", `#!/bin/sh\necho "${brandTitle}"\n`, 0o755);
    writeRepoFile(upstreamDir, ".github/pr-assets/demo.png", Buffer.from([0x00, 0x01, 0x02]));
    writeRepoFile(upstreamDir, "bun.lock", `{"name":"@${brandLower}/monorepo","v":2}\n`);
    writeRepoFile(
      upstreamDir,
      "apps/web/src/NewPanel.tsx",
      `export const Panel = () => "${brandTitle}";\n`,
    );
    git(upstreamDir, "add", "-A");
    git(upstreamDir, "commit", "--quiet", "-m", "upstream feature batch 1");
    const targetSha1 = git(upstreamDir, "rev-parse", "HEAD");

    // 1) Read-only drift report
    const manifest = readSyncManifest(forkDir);
    const fetchedSha = fetchUpstreamReadOnly(forkDir, manifest);
    expect(fetchedSha).toBe(targetSha1);

    const report = computeDriftReport(forkDir, manifest, targetSha1);
    expect(report.commitsAhead).toBe(1);
    expect(report.excludedFileCount).toBe(2);
    expect(report.newSqliteMigrations).toEqual([
      "apps/server/src/persistence/Migrations/153_NewMigration.ts",
    ]);
    expect(report.newDrizzleMigrations).toEqual(["apps/api/drizzle/0028_artifacts.sql"]);
    expect(report.packageJsonChanges).toEqual(["apps/server/package.json"]);
    expect(report.newExternalDomains).toContain(`artifacts.${upstreamDomain}`);
    expect(report.newWranglerAccountIds).toEqual([
      { path: "apps/api/wrangler.artifacts.jsonc", accountId: primaryAccountId },
    ]);
    // Only shared-lines.txt genuinely diverges locally (qooqiHome.ts matches mechanical rebrand!).
    expect(report.overlappingLocalFiles).toEqual(["shared-lines.txt"]);
    expect(report.uiTouchingPaths).toEqual(["apps/web/src/NewPanel.tsx"]);
    expect(formatDriftReport(report)).toContain("Upstream parity drift report (one-way-pull-only)");

    // 2) Dry-run leaves working tree and manifest completely untouched
    const dryRun = runUpstreamSync(forkDir, { dryRun: true, noFetch: true });
    expect(dryRun.status).toBe("dry-run-clean");
    expect(git(forkDir, "status", "--porcelain")).toBe("");
    expect(readSyncManifest(forkDir).lastSyncedSha).toBe(baseSha);

    // 3) Real sync #1
    const sync1 = runUpstreamSync(forkDir, {
      noFetch: true,
      now: () => "2026-12-13T12:00:00.000Z",
    });
    expect(sync1.status).toBe("synced");
    expect(sync1.conflictedFiles).toEqual([]);

    // Verify rebranded modifications, additions, deletions, binary integrity, exec bit, wrangler scrub, exclusions.
    expect(readFileSync(join(forkDir, "packages/shared/src/qooqiHome.ts"), "utf8")).toBe(
      'export const ENV = "QOOQI_HOME";\nexport const ORIGIN = "https://qooqi.si/a";\nexport const ADDED = true;\n',
    );
    expect(readFileSync(join(forkDir, "shared-lines.txt"), "utf8")).toBe(
      "LOCAL_LINE1\nline2\nline3\nline4\nUPSTREAM_LINE5\n",
    );
    expect(existsSync(join(forkDir, "obsolete.txt"))).toBe(false);
    expect(readFileSync(join(forkDir, "packages/shared/src/hostedServices.ts"), "utf8")).toBe(
      "export const OFFLINE = true;\n",
    );
    expect(existsSync(join(forkDir, ".github/pr-assets/demo.png"))).toBe(false);
    expect(readFileSync(join(forkDir, "bun.lock"), "utf8")).toBe(
      '{"name":"@qooqi/monorepo","v":1}\n',
    );
    const wranglerOut = readFileSync(join(forkDir, "apps/api/wrangler.artifacts.jsonc"), "utf8");
    expect(wranglerOut).not.toContain(primaryAccountId);
    expect(wranglerOut).not.toContain('"routes"');
    expect(wranglerOut).toContain('"name": "qooqi-artifacts"');
    expect(readFileSync(join(forkDir, "docs/qooqi-preview.png"))).toEqual(pngBytes);
    expect(statSync(join(forkDir, "scripts/helper.sh")).mode & 0o111).toBeGreaterThan(0);
    expect(readFileSync(join(forkDir, "scripts/helper.sh"), "utf8")).toContain('echo "Qooqi"');
    expect(readSyncManifest(forkDir)).toMatchObject({
      lastSyncedSha: targetSha1,
      lastSyncedAt: "2026-12-13T12:00:00.000Z",
      codemodVersion: REBRAND_CODEMOD_VERSION,
    });

    git(forkDir, "add", "-A");
    git(forkDir, "commit", "--quiet", "-m", "sync batch 1");

    // 4) Re-running immediately is up-to-date
    expect(runUpstreamSync(forkDir, { noFetch: true }).status).toBe("up-to-date");

    // 5) Sync #2 where lastSyncedSha (targetSha1) is NOT a git ancestor of fork HEAD!
    writeRepoFile(
      upstreamDir,
      homeFile,
      `export const ENV = "${brandUpper}_HOME";\nexport const ORIGIN = "https://artifacts.${upstreamDomain}/a";\nexport const ADDED = true;\nexport const BATCH = 2;\n`,
    );
    git(upstreamDir, "add", ".");
    git(upstreamDir, "commit", "--quiet", "-m", "upstream feature batch 2");
    const targetSha2 = git(upstreamDir, "rev-parse", "HEAD");

    const sync2 = runUpstreamSync(forkDir);
    expect(sync2.status).toBe("synced");
    expect(sync2.targetSha).toBe(targetSha2);
    expect(readFileSync(join(forkDir, "packages/shared/src/qooqiHome.ts"), "utf8")).toContain(
      "export const BATCH = 2;",
    );
  });

  it("refuses dirty working tree by default and preserves conflict markers + unmerged index stages on conflict", () => {
    const { upstreamDir, forkDir, baseSha } = setupUpstreamAndForkFixture();

    // Upstream edits line 1 of shared-lines.txt (which fork already edited to LOCAL_LINE1).
    writeRepoFile(upstreamDir, "shared-lines.txt", "UPSTREAM_LINE1\nline2\nline3\nline4\nline5\n");
    git(upstreamDir, "add", ".");
    git(upstreamDir, "commit", "--quiet", "-m", "upstream conflicting edit");
    const conflictSha = git(upstreamDir, "rev-parse", "HEAD");

    // Dirty tree check
    writeRepoFile(forkDir, "dirty.txt", "uncommitted\n");
    expect(() => runUpstreamSync(forkDir)).toThrow(/Working tree is dirty/);
    rmSync(join(forkDir, "dirty.txt"));

    const result = runUpstreamSync(forkDir);
    expect(result.status).toBe("conflicts");
    expect(result.targetSha).toBe(conflictSha);
    expect(result.conflictedFiles).toEqual(["shared-lines.txt"]);
    // Manifest must NOT advance while conflicts remain unresolved.
    expect(readSyncManifest(forkDir).lastSyncedSha).toBe(baseSha);

    const onDisk = readFileSync(join(forkDir, "shared-lines.txt"), "utf8");
    expect(onDisk).toContain("<<<<<<< HEAD");
    expect(onDisk).toContain("LOCAL_LINE1");
    expect(onDisk).toContain("UPSTREAM_LINE1");
    expect(git(forkDir, "status", "--porcelain")).toContain("UU shared-lines.txt");
  });

  it("applies codemod v2 rules end-to-end across bundle IDs, QooMate, frozen migrations, locales, and workflows", () => {
    const { upstreamDir, forkDir } = setupUpstreamAndForkFixture();

    writeRepoFile(
      upstreamDir,
      "packages/shared/src/desktopIdentity.ts",
      [
        `export const PROD = "com.${authorSlug}.${brandLower}";`,
        `export const DEV = "com.${authorSlug}.${brandLower}.dev";`,
        `export const IOS = "com.${authorSlug}.${brandTitle}IOS";`,
      ].join("\n") + "\n",
    );
    writeRepoFile(
      upstreamDir,
      "apps/server/src/persistence/Migrations.ts",
      `import M148 from "./Migrations/148_${mateTitle}.ts";\n// ${mateTitle} comment\nexport const entries = [[148, "${mateTitle}", M148]] as const;\n`,
    );
    writeRepoFile(
      upstreamDir,
      `apps/server/src/persistence/Migrations/148_${mateTitle}.ts`,
      `// FILE: 148_${mateTitle}.ts\nexport const table = "mate_profiles";\n`,
    );
    writeRepoFile(
      upstreamDir,
      "packages/contracts/src/wsCompatibility.ts",
      `// ${mateTitle} capability\nexport const WS_MATES_CAPABILITY = "mates.${mateLower}";\n`,
    );
    writeRepoFile(
      upstreamDir,
      "packages/shared/src/locales/en/workspace.json",
      `{\n  "account_upgradeToAlto": "Upgrade to Alto",\n  "altoBadge": "Alto",\n  "welcome": "Talk to ${mateTitle}"\n}\n`,
    );
    writeRepoFile(
      upstreamDir,
      ".github/workflows/deploy.yml",
      `env:\n  CLOUDFLARE_ACCOUNT_ID: ${primaryAccountId}\n  LEGACY_ID: \${{ vars.CF_ACCOUNT_ID || '${legacyAccountId}' }}\n`,
    );
    git(upstreamDir, "add", "-A");
    git(upstreamDir, "commit", "--quiet", "-m", "upstream v2 rules test");

    const sync = runUpstreamSync(forkDir, {
      now: () => "2026-12-13T18:00:00.000Z",
    });
    expect(sync.status).toBe("synced");
    expect(readSyncManifest(forkDir).codemodVersion).toBe(2);

    expect(readFileSync(join(forkDir, "packages/shared/src/desktopIdentity.ts"), "utf8")).toBe(
      'export const PROD = "si.qooqi.app";\nexport const DEV = "si.qooqi.app.source";\nexport const IOS = "si.qooqi.ios";\n',
    );
    expect(readFileSync(join(forkDir, "apps/server/src/persistence/Migrations.ts"), "utf8")).toBe(
      `import M148 from "./Migrations/148_${mateTitle}.ts";\n// QooMate comment\nexport const entries = [[148, "${mateTitle}", M148]] as const;\n`,
    );
    expect(
      readFileSync(
        join(forkDir, `apps/server/src/persistence/Migrations/148_${mateTitle}.ts`),
        "utf8",
      ),
    ).toBe(`// FILE: 148_${mateTitle}.ts\nexport const table = "mate_profiles";\n`);
    expect(readFileSync(join(forkDir, "packages/contracts/src/wsCompatibility.ts"), "utf8")).toBe(
      `// QooMate capability\nexport const WS_MATES_CAPABILITY = "mates.${mateLower}";\n`,
    );
    expect(
      readFileSync(join(forkDir, "packages/shared/src/locales/en/workspace.json"), "utf8"),
    ).toBe(
      '{\n  "account_upgradeToAlto": "Upgrade to Qooqi Pro",\n  "altoBadge": "Qooqi Pro",\n  "welcome": "Talk to QooMate"\n}\n',
    );
    const workflowOut = readFileSync(join(forkDir, ".github/workflows/deploy.yml"), "utf8");
    expect(workflowOut).not.toContain(primaryAccountId);
    expect(workflowOut).not.toContain(legacyAccountId);
    expect(workflowOut).toContain("CLOUDFLARE_ACCOUNT_ID: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}");
    expect(workflowOut).toContain("LEGACY_ID: ${{ vars.CF_ACCOUNT_ID }}");
  });

  it("chunks batchReadBlobs and bisects extractAddedDomains on ENOBUFS without losing data", () => {
    const { upstreamDir } = setupUpstreamAndForkFixture();
    const fromSha = git(upstreamDir, "rev-parse", "HEAD");

    const fileEntries: Array<{
      readonly path: string;
      readonly content: string;
      readonly domain: string;
    }> = [
      {
        path: "docs/chunk-a.md",
        content: `${"alpha ".repeat(400)}\nhttps://alpha-wave13.qooqi.si/docs\n`,
        domain: "alpha-wave13.qooqi.si",
      },
      {
        path: "docs/chunk-b.md",
        content: `${"beta ".repeat(400)}\nhttps://beta-wave13.qooqi.si/api\n`,
        domain: "beta-wave13.qooqi.si",
      },
      {
        path: "docs/chunk-c.md",
        content: `${"gamma ".repeat(400)}\nhttps://gamma-wave13.qooqi.si/status\n`,
        domain: "gamma-wave13.qooqi.si",
      },
      {
        path: "docs/chunk-d.md",
        content: `${"delta ".repeat(400)}\nhttps://delta-wave13.qooqi.si/changelog\n`,
        domain: "delta-wave13.qooqi.si",
      },
    ];
    for (const file of fileEntries) {
      writeRepoFile(upstreamDir, file.path, file.content);
    }
    writeRepoFile(upstreamDir, "bun.lock", "https://excluded-lock.qooqi.si/pkg\n");
    git(upstreamDir, "add", "-A");
    git(upstreamDir, "commit", "--quiet", "-m", "large multi-file chunk batch");
    const toSha = git(upstreamDir, "rev-parse", "HEAD");

    const oids = new Set<string>();
    const expectedByOid = new Map<string, Buffer>();
    for (const file of fileEntries) {
      const oid = git(upstreamDir, "rev-parse", `${toSha}:${file.path}`);
      oids.add(oid);
      expectedByOid.set(oid, Buffer.from(file.content, "utf8"));
    }
    // Include a non-existent OID to prove missing objects are skipped cleanly.
    oids.add("f".repeat(40));

    // Tiny batch thresholds force multiple `cat-file --batch` spawns and single-blob overflow batches.
    const readMap = batchReadBlobs(upstreamDir, oids, {
      maxBatchBytes: 512,
      maxBatchOids: 2,
    });
    expect(readMap.size).toBe(fileEntries.length);
    for (const [oid, expected] of expectedByOid) {
      expect(readMap.get(oid)).toEqual(expected);
    }

    const includedEntries = fileEntries.map((file) => ({
      srcMode: "000000",
      dstMode: "100644",
      srcOid: "0".repeat(40),
      dstOid: git(upstreamDir, "rev-parse", `${toSha}:${file.path}`),
      status: "A",
      origPath: file.path,
      mappedPath: rebrandPath(file.path),
    }));

    // Force ENOBUFS on multi-file chunk with maxBuffer=1024 to prove bisection + buffer escalation.
    const domains = extractAddedDomains(
      upstreamDir,
      fromSha,
      toSha,
      ["bun.lock"],
      includedEntries,
      { maxPathsPerBatch: 4, maxBuffer: 1024 },
    );
    expect(domains).toEqual(fileEntries.map((file) => file.domain).toSorted());
  });
});
