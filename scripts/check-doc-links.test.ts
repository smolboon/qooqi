import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildBaselineFileFromBrokenLinks,
  extractMarkdownAnchors,
  extractMarkdownLinks,
  githubHeadingSlug,
  verifyDocLinks,
} from "./check-doc-links.ts";

const scriptDir = resolve(fileURLToPath(import.meta.url), "..");
const repoRoot = resolve(scriptDir, "..");
const scriptPath = resolve(scriptDir, "check-doc-links.ts");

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

describe("check-doc-links", () => {
  it("computes GitHub-compatible heading slugs including duplicates and inline formatting", () => {
    expect(githubHeadingSlug("Pre-release features")).toBe("pre-release-features");
    expect(githubHeadingSlug("0) npm OIDC trusted publishing (`@qooqi/cli`)")).toBe(
      "0-npm-oidc-trusted-publishing-qooqicli",
    );
    expect(githubHeadingSlug("A — B & C")).toBe("a--b--c");

    const anchors = extractMarkdownAnchors(`# Title

## Setup
### Setup
\`\`\`md
## Heading Inside Fence Should Be Ignored
\`\`\`
<a name="legacy-anchor"></a>
<div id="Custom-Id"></div>
`);
    expect(anchors.has("title")).toBe(true);
    expect(anchors.has("setup")).toBe(true);
    expect(anchors.has("setup-1")).toBe(true);
    expect(anchors.has("heading-inside-fence-should-be-ignored")).toBe(false);
    expect(anchors.has("legacy-anchor")).toBe(true);
    expect(anchors.has("custom-id")).toBe(true);
  });

  it("extracts relative links while skipping fenced code blocks, inline code, and external URLs", () => {
    const markdown = `# Guide

See [Overview](docs/overview.md#intro) and [External](https://qooqi.si/docs).
Inline code \`[fake](missing.md)\` must be ignored.
Also [Mail](mailto:test@example.invalid) and [Title](docs/a.md "Optional title").

\`\`\`markdown
[fenced](does-not-exist.md#bad)
\`\`\`

~~~md
[tilde-fenced](also-ignored.md)
~~~

[Self](#guide)
`;
    const links = extractMarkdownLinks(markdown);
    expect(links.map((link) => link.rawTarget)).toEqual([
      "docs/overview.md#intro",
      "https://qooqi.si/docs",
      "mailto:test@example.invalid",
      "docs/a.md",
      "#guide",
    ]);
  });

  it("detects missing files, missing anchors, repo escapes, and absolute local paths", () => {
    const dir = createTempDir("qooqi-doc-links-");
    mkdirSync(join(dir, "docs"), { recursive: true });

    writeFileSync(
      join(dir, "README.md"),
      `# Root

- [Valid doc](docs/guide.md#getting-started)
- [Missing file](docs/nope.md)
- [Missing anchor](docs/guide.md#nonexistent-heading)
- [Repo escape](../../outside.md)
- [Absolute local](/Users/alice/dev/secret.md)
- [External](https://qooqi.si)
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "docs/guide.md"),
      `# Guide

## Getting Started

Back to [root](../README.md#root).
`,
      "utf8",
    );

    const raw = verifyDocLinks({ rootDir: dir });
    expect(raw.scannedFiles).toBe(2);
    expect(raw.checkedLinks).toBe(6);
    expect(raw.passed).toBe(false);
    expect(
      raw.newBrokenLinks.map((item) => ({
        source: item.source,
        target: item.target,
        reason: item.reason,
      })),
    ).toEqual([
      { source: "README.md", target: "docs/nope.md", reason: "missing_file" },
      {
        source: "README.md",
        target: "docs/guide.md#nonexistent-heading",
        reason: "missing_anchor",
      },
      { source: "README.md", target: "../../outside.md", reason: "outside_repo" },
      {
        source: "README.md",
        target: "/Users/alice/dev/secret.md",
        reason: "absolute_local_path",
      },
    ]);

    // Building a reviewed baseline hashes absolute local paths instead of storing raw machine usernames.
    const baseline = buildBaselineFileFromBrokenLinks(raw.brokenLinks);
    const localEntry = baseline.reviewedBrokenLinks.find(
      (entry) => entry.reason === "absolute_local_path",
    );
    expect(localEntry?.target).toBeUndefined();
    expect(localEntry?.targetSha256).toMatch(/^[0-9a-f]{64}$/);

    const withBaseline = verifyDocLinks({
      rootDir: dir,
      baselineEntries: baseline.reviewedBrokenLinks,
      failOnStaleBaseline: true,
    });
    expect(withBaseline.passed).toBe(true);
    expect(withBaseline.newBrokenLinks).toHaveLength(0);
    expect(withBaseline.baselinedBrokenLinks).toHaveLength(4);
    expect(withBaseline.staleBaselineEntries).toHaveLength(0);

    // Fixing one broken link surfaces a stale baseline entry.
    writeFileSync(join(dir, "docs/nope.md"), "# Restored\n", "utf8");
    const afterFix = verifyDocLinks({
      rootDir: dir,
      baselineEntries: baseline.reviewedBrokenLinks,
      failOnStaleBaseline: true,
    });
    expect(afterFix.passed).toBe(false);
    expect(afterFix.staleBaselineEntries).toHaveLength(1);
    expect(afterFix.staleBaselineEntries[0]?.target).toBe("docs/nope.md");
  });

  it("exits 0 cleanly on the live repository with the reviewed baseline", () => {
    const run = spawnSync(process.execPath, [scriptPath, "--strict", "--json"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    const result = JSON.parse(run.stdout) as {
      passed: boolean;
      scannedFiles: number;
      checkedLinks: number;
      newBrokenLinks: unknown[];
      staleBaselineEntries: unknown[];
    };
    expect(result.passed).toBe(true);
    expect(result.scannedFiles).toBeGreaterThan(20);
    expect(result.checkedLinks).toBeGreaterThan(50);
    expect(result.newBrokenLinks).toHaveLength(0);
    expect(result.staleBaselineEntries).toHaveLength(0);
  });
});
