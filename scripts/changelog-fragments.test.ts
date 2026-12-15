import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import {
  assembleChangelogFragments,
  checkChangelogFragments,
  parseFragmentContent,
} from "./changelog-fragments";

function withTempDir(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qooqi-changelog-"));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("changelog fragments tooling", () => {
  it("validates an empty changelog.d directory containing only README.md", () => {
    withTempDir((dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# README\n", "utf8");
      const result = checkChangelogFragments(dir);
      expect(result.ok).toBe(true);
      expect(result.filesChecked).toEqual([]);
      expect(result.entries).toEqual([]);
      expect(result.errors).toEqual([]);
    });
  });

  it("parses frontmatter and multi-section fragments and assembles deterministically", () => {
    withTempDir((dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# Ignored\n", "utf8");
      fs.writeFileSync(
        path.join(dir, "b-security.md"),
        [
          "---",
          "category: Security",
          "pr: 42",
          "area: ci",
          "---",
          "",
          "- Enforce 3-day minimum release age in `bunfig.toml`.",
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "a-multi.md"),
        [
          "## Fixed",
          "",
          "- Fix reconnect backoff jitter.",
          "",
          "## Added",
          "",
          "- Add zeta command.",
          "- Add alpha command",
          "  with continuation text.",
          "",
        ].join("\n"),
        "utf8",
      );

      const checked = checkChangelogFragments(dir);
      expect(checked.ok).toBe(true);
      expect(checked.filesChecked).toEqual(["a-multi.md", "b-security.md"]);
      expect(checked.entries).toHaveLength(4);

      const assembled = assembleChangelogFragments(dir, {
        version: "v2.2.0",
        date: "2026-12-15",
      });
      expect(assembled.ok).toBe(true);
      expect(assembled.markdown).toBe(
        [
          "## v2.2.0 (2026-12-15)",
          "",
          "### Added",
          "",
          "- Add alpha command with continuation text.",
          "- Add zeta command.",
          "",
          "### Fixed",
          "",
          "- Fix reconnect backoff jitter.",
          "",
          "### Security",
          "",
          "- Enforce 3-day minimum release age in `bunfig.toml`. (#42)",
          "",
        ].join("\n"),
      );

      // Assembly is non-mutating: fragment files remain intact on disk.
      expect(fs.existsSync(path.join(dir, "a-multi.md"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "b-security.md"))).toBe(true);
    });
  });

  it("rejects invalid categories, unknown frontmatter keys, non-bullet prose, and bad filenames", () => {
    const badCategory = parseFragmentContent(
      "bad-cat.md",
      "---\ncategory: Misc\n---\n\n- Something.\n",
    );
    expect(badCategory.errors[0]?.message).toContain("must be one of");

    const unknownKey = parseFragmentContent(
      "unknown-key.md",
      "---\ncategory: Added\nauthor: alice\n---\n\n- Something.\n",
    );
    expect(unknownKey.errors[0]?.message).toContain('Unknown frontmatter key "author"');

    const badProse = parseFragmentContent(
      "bad-prose.md",
      "---\ncategory: Fixed\n---\n\nPlain paragraph without bullet.\n",
    );
    expect(badProse.errors[0]?.message).toContain("Expected a Markdown bullet item");

    const badSection = parseFragmentContent("bad-section.md", "## Unknown\n\n- Something.\n");
    expect(badSection.errors[0]?.message).toContain('Unknown section heading "## Unknown"');

    withTempDir((dir) => {
      fs.writeFileSync(path.join(dir, "UPPERCASE.md"), "## Added\n\n- Item.\n", "utf8");
      const checked = checkChangelogFragments(dir);
      expect(checked.ok).toBe(false);
      expect(checked.errors[0]?.message).toContain("Invalid fragment filename");
    });
  });

  it("renders a clean placeholder when assembling an empty directory", () => {
    withTempDir((dir) => {
      const assembled = assembleChangelogFragments(dir, {
        version: "v2.2.0",
        date: "2026-12-15",
      });
      expect(assembled.ok).toBe(true);
      expect(assembled.markdown).toBe(
        "## v2.2.0 (2026-12-15)\n\n_No changelog fragments for this release._\n",
      );
    });
  });
});
