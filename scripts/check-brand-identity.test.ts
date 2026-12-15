import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  findBrandIdentityViolations,
  findVisualBrandAssetViolations,
  readTrackedFiles,
  reconstructSvgTextRows,
} from "./check-brand-identity";

const characters = (...codes: number[]): string => String.fromCharCode(...codes);
const shortName = characters(116, 51);
const firstName = `${shortName}${characters(99, 111, 100, 101)}`;
const firstDisplayName = characters(84, 51, 67, 111, 100, 101);
const firstSpacedDisplayName = `${characters(84, 51)} Code`;
const secondName = characters(100, 112, 99, 111, 100, 101);
const companyDisplayName = `${characters(84, 51)} ${characters(84, 111, 111, 108, 115)}`;
const upstreamProduct = characters(115, 121, 110, 97, 114, 97);
const upstreamProductTitle = characters(83, 121, 110, 97, 114, 97);
const upstreamMate = characters(115, 121, 110, 109, 97, 116, 101);
const upstreamMateTitle = characters(83, 121, 110, 77, 97, 116, 101);
const upstreamBot = characters(115, 121, 110, 98, 111, 116);
const upstreamAuthor = characters(
  101,
  109,
  97,
  110,
  117,
  101,
  108,
  101,
  100,
  105,
  112,
  105,
  101,
  116,
  114,
  111,
);
const upstreamBundleDomain = `com.${upstreamAuthor}`;
const upstreamGitHubOwner = characters(
  69,
  109,
  97,
  110,
  117,
  101,
  108,
  101,
  45,
  119,
  101,
  98,
  48,
  52,
);
const upstreamShortHandle = characters(101, 109, 97, 110, 117, 101, 108, 101, 100, 112, 116);
const upstreamAltHandle = characters(101, 109, 97, 110, 100, 105, 112, 105, 101, 116, 114, 111);
const upstreamDevDomain = characters(
  109,
  97,
  110,
  117,
  46,
  100,
  101,
  118,
  101,
  108,
  111,
  112,
  109,
  101,
  110,
  116,
  46,
  97,
  112,
  112,
);
const cfAccountPrimary = characters(
  53,
  54,
  101,
  53,
  98,
  51,
  101,
  53,
  54,
  54,
  98,
  101,
  50,
  102,
  99,
  56,
  97,
  100,
  101,
  57,
  98,
  55,
  100,
  48,
  101,
  97,
  100,
  102,
  53,
  101,
  51,
  53,
);
const cfAccountLegacy = characters(
  57,
  102,
  57,
  99,
  97,
  101,
  98,
  50,
  54,
  56,
  55,
  54,
  54,
  100,
  101,
  100,
  97,
  57,
  57,
  98,
  99,
  53,
  56,
  48,
  99,
  55,
  55,
  53,
  100,
  53,
  48,
  99,
);
const cfD1DatabaseId = characters(
  54,
  52,
  50,
  99,
  48,
  102,
  55,
  52,
  45,
  54,
  97,
  48,
  54,
  45,
  52,
  52,
  51,
  51,
  45,
  97,
  99,
  55,
  50,
  45,
  55,
  50,
  56,
  98,
  100,
  54,
  100,
  48,
  101,
  100,
  51,
  57,
);
const forbiddenSuffixStem = characters(45, 115, 121, 110);
const fixtureBundleDomain = `com.${upstreamProduct}`;
const legalNotice = `Copyright (c) 2026 ${companyDisplayName} Inc.`;
const originsAttribution = `Qooqi began as a clone of [${firstDisplayName}](https://github.com/pingdotgg/${firstName}), but it has since become a substantially different product with its own branding, packaging, release system, provider orchestration, desktop app behavior, and product direction.`;
const releaseAttribution = `**A review of the Qooqi codebase found an analytics configuration that came from the original ${firstSpacedDisplayName} codebase when Qooqi was created as a clone in March. We did not add it, and we have no access to the PostHog project receiving the events.**`;
const inAppReleaseAttribution = `"A review of the Qooqi codebase found an analytics configuration that came from the original ${firstSpacedDisplayName} codebase when Qooqi was created as a clone in March.",`;

describe("brand identity guard", () => {
  it("keeps check-brand-identity.ts itself completely free of raw forbidden tokens", () => {
    const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "check-brand-identity.ts");
    const contents = readFileSync(scriptPath, "utf8");
    expect(
      findBrandIdentityViolations([{ path: "scripts/check-brand-identity.ts", contents }]),
    ).toEqual([]);
  });

  it("keeps upstream remote provenance scoped to one exact attribution", () => {
    const path = "docs/implementation/cloudflare-remote/UPSTREAM-COMPATIBILITY.md";
    const section = "# Upstream managed-connection compatibility";
    const attribution = `Read-only upstream: [upstream repository](https://github.com/pingdotgg/${firstName}/tree/d15210cd3da79f9a1a495a6309d912d76362a046), commit \`d15210cd3da79f9a1a495a6309d912d76362a046\`, 2026-09-28. Required references read: \`docs/internals/${shortName}-connect.md\`, \`docs/operations/connect-setup.md\`, \`docs/user/remote-access.md\`, \`infra/relay/README.md\`. Followed \`ManagedEndpointProvider.ts\`, \`ManagedEndpointRuntime.ts\`, and shared \`relayClient.ts\`. MIT, Copyright 2026 ${companyDisplayName} Inc. Patterns adapted; no source copied at this checkpoint.`;
    expect(findBrandIdentityViolations([{ path, contents: `${section}\n${attribution}` }])).toEqual(
      [],
    );
    expect(
      findBrandIdentityViolations([
        { path, contents: `${section}\n${attribution}\n${attribution}` },
      ]),
    ).toHaveLength(1);
    expect(
      findBrandIdentityViolations([
        { path: "docs/product.md", contents: `${section}\n${attribution}` },
      ]),
    ).toHaveLength(1);
    expect(
      findBrandIdentityViolations([
        { path, contents: `${section}\n${attribution}\nWelcome to ${firstDisplayName}` },
      ]),
    ).toHaveLength(1);
  });

  it("scans owned files while ignoring initialized and absent gitlinks", () => {
    const cwd = mkdtempSync(join(tmpdir(), "qooqi-brand-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      git("init", "--quiet");
      const path = "source with spaces.ts";
      writeFileSync(join(cwd, path), `const value = "${secondName}:state";`);
      git("add", "--", path);
      const oid = git("hash-object", "-w", path);
      git("update-index", "--add", "--cacheinfo", `160000,${oid},nested`);
      git("update-index", "--add", "--cacheinfo", `160000,${oid},absent`);
      mkdirSync(join(cwd, "nested"));
      writeFileSync(join(cwd, "nested", "outside.ts"), firstName);

      const files = readTrackedFiles(cwd);
      expect(files.map((file) => file.path)).toEqual([path]);
      expect(
        findBrandIdentityViolations(
          files.map((file) =>
            Object.assign({}, file, { contents: Buffer.from(file.contents).toString("utf8") }),
          ),
        ),
      ).toHaveLength(1);

      // Missing owned files must still fail rather than silently weakening the guard.
      rmSync(join(cwd, path));
      expect(() => readTrackedFiles(cwd)).toThrow();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("detects retired names in paths and text", () => {
    const violations = findBrandIdentityViolations([
      { path: `docs/${firstName}.md`, contents: "Qooqi" },
      { path: "source.ts", contents: `const value = "${secondName}:state";` },
    ]);
    expect(violations).toHaveLength(2);
  });

  it("detects all upstream product, mate/bot, author, bundle, and Cloudflare ID leaks", () => {
    const forbiddenSamples = [
      `https://try${upstreamProduct}.com`,
      `@${upstreamProduct}/shared`,
      `${upstreamProduct.toUpperCase()}_AUTH_TOKEN`,
      `${fixtureBundleDomain}.cua-fixture`,
      `.${upstreamProduct}`,
      `${upstreamProduct}.ai`,
      `@try${upstreamProductTitle}`,
      upstreamMateTitle,
      upstreamMate.toUpperCase(),
      `Meet ${upstreamBot}`,
      `${upstreamBundleDomain}.qooqi`,
      `https://github.com/${upstreamGitHubOwner}/repo`,
      `/Users/${upstreamAuthor}/dev/qooqi`,
      `https://x.com/${upstreamShortHandle}`,
      `@${upstreamAltHandle}`,
      `https://${upstreamDevDomain}`,
      `CLOUDFLARE_ACCOUNT_ID: ${cfAccountPrimary}`,
      `account_id = "${cfAccountLegacy}"`,
      `database_id = "${cfD1DatabaseId}"`,
    ];

    for (const sample of forbiddenSamples) {
      expect(
        findBrandIdentityViolations([{ path: "apps/web/src/check.ts", contents: sample }]),
        `expected violation for ${sample}`,
      ).toHaveLength(1);
    }

    // Paths containing upstream tokens or retired `-syn.<ext>` image suffixes also fail.
    const forbiddenPaths = [
      `apps/web/src/${upstreamProduct}Home.ts`,
      `apps/web/src/${upstreamMateTitle}.tsx`,
      `apps/web/src/${upstreamBot}.ts`,
      `apps/marketing/public/browser${forbiddenSuffixStem}.png`,
      `apps/marketing/public/hero${forbiddenSuffixStem}.jpg`,
      `apps/marketing/public/hero${forbiddenSuffixStem}.jpeg`,
      `apps/marketing/public/hero${forbiddenSuffixStem}.webp`,
      `assets/prod/icon${forbiddenSuffixStem}.svg`,
      `assets/prod/ICON${forbiddenSuffixStem.toUpperCase()}.PNG`,
    ];
    for (const path of forbiddenPaths) {
      expect(
        findBrandIdentityViolations([{ path, contents: "clean" }]),
        `expected path violation for ${path}`,
      ).toHaveLength(1);
    }

    expect(
      findBrandIdentityViolations([
        { path: "apps/marketing/public/browser-qooqi.png", contents: "" },
        { path: "apps/web/src/async.svg", contents: "<svg />" },
      ]),
    ).toEqual([]);
  });

  it("reconstructs SVG <text> rows across split spans, per-character x lists, and <tspan> elements", () => {
    const splitSpansSvg =
      `<svg xmlns="http://www.w3.org/2000/svg">` +
      `<text x="30" y="10">${upstreamProduct.slice(3)}</text>` +
      `<text x="0" y="10">${upstreamProductTitle.slice(0, 3)}</text>` +
      `</svg>`;
    expect(reconstructSvgTextRows(splitSpansSvg)).toEqual([
      { y: "10", text: `${upstreamProductTitle.slice(0, 3)}${upstreamProduct.slice(3)}` },
    ]);
    expect(
      findBrandIdentityViolations([
        { path: "apps/web/public/onboarding/test-split.svg", contents: splitSpansSvg },
      ]),
    ).toHaveLength(1);

    // Interleaved per-character x-coordinate lists with XML entities (hero-ascii-*.svg layout)
    const chars = Array.from(upstreamProduct);
    const interleavedAsciiSvg =
      `<svg xmlns="http://www.w3.org/2000/svg">` +
      `<text x="0 5 10 20 25 35" y="3.5" class="c01">&lt;${chars[0]}${chars[1]}${chars[3]}${chars[4]}&gt;</text>` +
      `<text x="15 30" y="3.5" class="c3b">${chars[2]}${chars[5]}</text>` +
      `</svg>`;
    expect(reconstructSvgTextRows(interleavedAsciiSvg)).toEqual([
      { y: "3.5", text: `<${upstreamProduct}>` },
    ]);
    expect(
      findBrandIdentityViolations([
        { path: "apps/web/public/onboarding/hero-ascii-test.svg", contents: interleavedAsciiSvg },
      ]),
    ).toHaveLength(1);

    // Nested positioned <tspan> elements inside <text>
    const tspanSvg =
      `<svg><text y="24">` +
      `<tspan x="10">${upstreamMateTitle.slice(0, 3)}</tspan>` +
      `<tspan x="40">${upstreamMateTitle.slice(3)}</tspan>` +
      `</text></svg>`;
    expect(
      findBrandIdentityViolations([{ path: "assets/badge.svg", contents: tspanSvg }]),
    ).toHaveLength(1);

    // Separate rows with different y coordinates must not be merged together
    const separateRowsSvg =
      `<svg>` +
      `<text x="0" y="10">${upstreamProductTitle.slice(0, 3)}</text>` +
      `<text x="0" y="25">${upstreamProduct.slice(3)}</text>` +
      `</svg>`;
    expect(
      findBrandIdentityViolations([{ path: "assets/clean.svg", contents: separateRowsSvg }]),
    ).toEqual([]);
  });

  it("does not match ordinary numeric type names or canonical Qooqi text", () => {
    expect(
      findBrandIdentityViolations([
        { path: "source.ts", contents: "const value = new Uint32Array(); // Qooqi" },
      ]),
    ).toEqual([]);
  });

  it("allows the exact legal attribution once in LICENSE and exact retired account notices in THIRD_PARTY_NOTICES", () => {
    expect(findBrandIdentityViolations([{ path: "LICENSE", contents: legalNotice }])).toEqual([]);
    expect(
      findBrandIdentityViolations([{ path: "docs/license-copy.md", contents: legalNotice }]),
    ).toHaveLength(1);
    expect(
      findBrandIdentityViolations([
        { path: "LICENSE", contents: `${legalNotice}\n${legalNotice}` },
      ]),
    ).toHaveLength(1);

    expect(
      findBrandIdentityViolations([
        { path: "THIRD_PARTY_NOTICES", contents: `- ${cfAccountPrimary}\n- ${cfAccountLegacy}` },
      ]),
    ).toEqual([]);
    expect(
      findBrandIdentityViolations([
        {
          path: "THIRD_PARTY_NOTICES",
          contents: `- ${cfAccountPrimary}\n${upstreamProduct} leak`,
        },
      ]),
    ).toHaveLength(1);
  });

  it("rejects removed README Origins attribution and retired com.synara fixture identities", () => {
    expect(
      findBrandIdentityViolations([
        { path: "README.md", contents: `## Origins\n\n${originsAttribution}` },
      ]),
    ).toHaveLength(1);

    expect(
      findBrandIdentityViolations([
        {
          path: "apps/desktop/src/cuaFixtures/electron.ts",
          contents: `bundleId: "${fixtureBundleDomain}.cua-fixture"`,
        },
        {
          path: "apps/server/src/computer/computerSignatureChange.test.ts",
          contents: `bundleId: "${fixtureBundleDomain}.test"`,
        },
      ]),
    ).toHaveLength(2);
  });

  it("allows the exact 0.7.0 release attribution only in its approved locations", () => {
    expect(
      findBrandIdentityViolations([
        { path: "CHANGELOG.md", contents: `## 0.7.0 - 2026-08-05\n\n${releaseAttribution}` },
        {
          path: "apps/web/src/whatsNew/entries.ts",
          contents: inAppReleaseAttribution,
        },
      ]),
    ).toEqual([]);
    expect(
      findBrandIdentityViolations([
        { path: "CHANGELOG.md", contents: `## 0.6.7 - 2026-08-05\n\n${releaseAttribution}` },
        { path: "apps/web/src/other.ts", contents: inAppReleaseAttribution },
      ]),
    ).toHaveLength(2);
  });

  it("preserves exact Computer license attribution without exempting surrounding prose", () => {
    const path = "docs/computer-use-cua/extraction-plan.md";
    const section = "## Upstream license and PR-back feasibility";
    const attribution = `also MIT (LICENSE, ${companyDisplayName} Inc and Emanuele Di Pietro). There is no license`;
    expect(findBrandIdentityViolations([{ path, contents: `${section}\n${attribution}` }])).toEqual(
      [],
    );
    for (const contents of [
      `## Other\n${attribution}`,
      `${section}\n${attribution}\n${attribution}`,
      `${section}\n${attribution} ${firstName}`,
      `${section}\n${attribution}\n${secondName}`,
    ]) {
      expect(findBrandIdentityViolations([{ path, contents }])).toHaveLength(1);
    }
    expect(
      findBrandIdentityViolations([
        { path: "docs/computer-use-cua/other.md", contents: `${section}\n${attribution}` },
      ]),
    ).toHaveLength(1);
  });

  it("allows only the two reviewed cubic expressions in the native patch", () => {
    const path = "apps/desktop/patches/cua-driver/0001-qooqi-native.patch";
    const firstExpression = `+                            + ${shortName} * self.to.0`;
    const expressions = [firstExpression, firstExpression.replace("self.to.0", "self.to.1")];
    expect(findBrandIdentityViolations([{ path, contents: expressions.join("\n") }])).toEqual([]);
    for (const contents of [
      `${firstExpression}\n${firstExpression}`,
      firstExpression.replace("self.to.0", "self.from.0"),
      `${firstExpression} // ${firstName}`,
      `${expressions.join("\n")}\n+ ${secondName}`,
    ]) {
      expect(findBrandIdentityViolations([{ path, contents }])).toHaveLength(1);
    }
    expect(
      findBrandIdentityViolations([
        { path: "apps/desktop/patches/cua-driver/other.patch", contents: expressions.join("\n") },
      ]),
    ).toHaveLength(2);
  });

  it("scopes frozen migration, wire capability, backfill, sync tooling, and archive allowlists tightly", () => {
    // One-way sync tooling allows upstream repo/rules, never predecessor names or sibling scripts
    expect(
      findBrandIdentityViolations([
        {
          path: ".upstream-sync.json",
          contents: `{"upstreamRepo":"https://github.com/${upstreamGitHubOwner}/${upstreamProduct}.git"}`,
        },
        {
          path: "docs/upstream-sync.md",
          contents: `Pull from ${upstreamGitHubOwner}/${upstreamProduct}`,
        },
      ]),
    ).toEqual([]);
    expect(
      findBrandIdentityViolations([
        { path: "scripts/other-tool.ts", contents: upstreamProduct },
        { path: "docs/upstream-sync.md", contents: firstName },
      ]),
    ).toHaveLength(2);

    // Frozen migrations 148-150 allow exact SynMate lineage only
    expect(
      findBrandIdentityViolations([
        {
          path: `apps/server/src/persistence/Migrations/148_${upstreamMateTitle}.ts`,
          contents: `// FILE: 148_${upstreamMateTitle}.ts`,
        },
        {
          path: "apps/server/src/persistence/Migrations.ts",
          contents: `import Migration0148 from "./Migrations/148_${upstreamMateTitle}.ts";\n[148, "${upstreamMateTitle}", Migration0148],`,
        },
        {
          path: "apps/server/src/persistence/Migrations.test.ts",
          contents: `[148, "${upstreamMateTitle}"],\n{ migration_id: 149, name: "${upstreamMateTitle}MessageState" },`,
        },
      ]),
    ).toEqual([]);
    expect(
      findBrandIdentityViolations([
        {
          path: `apps/server/src/persistence/Migrations/151_${upstreamMateTitle}New.ts`,
          contents: "clean",
        },
        {
          path: `apps/server/src/persistence/Migrations/148_${upstreamMateTitle}.ts`,
          contents: upstreamProduct,
        },
        {
          path: "apps/server/src/persistence/Migrations.ts",
          contents: `[151, "${upstreamMateTitle}New", Migration0151],`,
        },
      ]),
    ).toHaveLength(3);

    // Frozen wire capability and backward-compat backfill
    expect(
      findBrandIdentityViolations([
        {
          path: "packages/contracts/src/wsCompatibility.ts",
          contents: `export const WS_MATES_CAPABILITY = "mates.${upstreamMate}";`,
        },
        {
          path: "e2e-scenarios/mates/old-host-proxy.ts",
          contents: `const MATES_CAPABILITY = "mates.${upstreamMate}";`,
        },
        {
          path: "apps/server/src/mates/Layers/MateService.ts",
          contents: `const LEGACY_MAIN_MATE_NAME = "${upstreamMateTitle}";`,
        },
        {
          path: "apps/web/src/mates/matesStore.ts",
          contents: `/FEATURE_UNAVAILABLE|METHOD_NOT_FOUND|(?:QooMate|${upstreamMateTitle}) is available in|(?:QooMate|${upstreamMateTitle}) is not available/i;`,
        },
      ]),
    ).toEqual([]);
    expect(
      findBrandIdentityViolations([
        { path: "packages/contracts/src/wsCompatibility.ts", contents: `// ${upstreamMateTitle}` },
        {
          path: "apps/web/src/mates/matesStore.ts",
          contents: `const label = "${upstreamMateTitle}";`,
        },
        { path: "apps/web/src/other.ts", contents: `"mates.${upstreamMate}"` },
      ]),
    ).toHaveLength(3);

    // Immutable historical archives permit recorded author/hosting IDs, but still reject upstream product brand
    expect(
      findBrandIdentityViolations([
        {
          path: "docs/releases/1.0.9-source-audit.md",
          contents: `PR from ${upstreamGitHubOwner}/fix`,
        },
        {
          path: "docs/implementation/cloudflare-profiles/ACCOUNT-MIGRATION.md",
          contents: `${cfAccountPrimary} ${cfAccountLegacy} ${cfD1DatabaseId}`,
        },
      ]),
    ).toEqual([]);
    expect(
      findBrandIdentityViolations([
        { path: "CHANGELOG.md", contents: `leaked ${upstreamProduct} reference` },
        {
          path: "docs/implementation/cloudflare-remote/PLAN.md",
          contents: `leaked ${upstreamProduct} reference`,
        },
      ]),
    ).toHaveLength(2);
  });

  it("requires user-facing raster assets to match a visually approved digest", () => {
    const approvedContents = new TextEncoder().encode("approved Qooqi screenshot");
    const approvedDigest = "a272c360bbcba3188c762a2f8a9d93a2f2d1477f95b995f429bf9bac7d51be39";
    const approvedDigests = new Map([["screenshot.jpeg", approvedDigest]]);

    expect(
      findVisualBrandAssetViolations(
        [{ path: "screenshot.jpeg", contents: approvedContents }],
        approvedDigests,
      ),
    ).toEqual([]);
    expect(
      findVisualBrandAssetViolations(
        [{ path: "screenshot.jpeg", contents: new TextEncoder().encode("changed") }],
        approvedDigests,
      ),
    ).toHaveLength(1);
    expect(findVisualBrandAssetViolations([], approvedDigests)).toHaveLength(1);
  });
});
