// FILE: check-brand-identity.ts
// Purpose: Prevents retired first-party and upstream identities from returning to tracked files.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const characters = (...codes: number[]): string => String.fromCharCode(...codes);

// Retired first-party predecessor tokens (encoded via char codes so this guard stays clean).
const retiredShortName = characters(116, 51);
const retiredFirstName = `${retiredShortName}${characters(99, 111, 100, 101)}`;
const retiredCompanyName = `${retiredShortName}${characters(116, 111, 111, 108, 115)}`;
const retiredSecondName = characters(100, 112, 99, 111, 100, 101);
const retiredPredecessorName = characters(99, 111, 100, 101, 116, 104, 105, 110, 103);
const retiredFirstDisplayName = characters(84, 51, 67, 111, 100, 101);
const retiredFirstSpacedDisplayName = `${characters(84, 51)} Code`;
const retiredCompanyDisplayName = `${characters(84, 51)} ${characters(84, 111, 111, 108, 115)}`;

// Upstream fork-origin tokens (encoded via char codes so this guard stays clean).
const upstreamProductName = characters(115, 121, 110, 97, 114, 97);
const upstreamMateName = characters(115, 121, 110, 109, 97, 116, 101);
const upstreamMateDisplayName = characters(83, 121, 110, 77, 97, 116, 101);
const upstreamBotName = characters(115, 121, 110, 98, 111, 116);
const upstreamAuthorName = characters(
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
const upstreamBundlePrefix = `com.${upstreamAuthorName}`;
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
const upstreamCfAccountPrimary = characters(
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
const upstreamCfAccountLegacy = characters(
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
const upstreamCfD1DatabaseId = characters(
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
const forbiddenAssetSuffixStem = characters(45, 115, 121, 110);

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const joinedWithOptionalSeparator = (left: string, right: string): string =>
  `${escapeRegExp(left)}[\\s._/@:-]*${escapeRegExp(right)}`;

const predecessorPatterns: readonly RegExp[] = [
  new RegExp(
    joinedWithOptionalSeparator(retiredShortName, retiredFirstName.slice(retiredShortName.length)),
    "i",
  ),
  new RegExp(
    joinedWithOptionalSeparator(
      retiredShortName,
      retiredCompanyName.slice(retiredShortName.length),
    ),
    "i",
  ),
  new RegExp(
    joinedWithOptionalSeparator(retiredSecondName.slice(0, 2), retiredSecondName.slice(2)),
    "i",
  ),
  new RegExp(escapeRegExp(retiredPredecessorName), "i"),
  new RegExp(`@${escapeRegExp(retiredCompanyName)}`, "i"),
  new RegExp(
    `(?:^|[\\s"'\\x60./:@_-])${escapeRegExp(retiredShortName)}(?:$|[\\s"'\\x60./:@_-])`,
    "i",
  ),
];

const upstreamProductPatterns: readonly RegExp[] = [
  new RegExp(escapeRegExp(upstreamProductName), "i"),
  new RegExp(escapeRegExp(upstreamBotName), "i"),
];

const upstreamMatePatterns: readonly RegExp[] = [new RegExp(escapeRegExp(upstreamMateName), "i")];

const upstreamAuthorAndHostingPatterns: readonly RegExp[] = [
  new RegExp(escapeRegExp(upstreamBundlePrefix), "i"),
  new RegExp(escapeRegExp(upstreamGitHubOwner), "i"),
  new RegExp(escapeRegExp(upstreamAuthorName), "i"),
  new RegExp(escapeRegExp(upstreamShortHandle), "i"),
  new RegExp(escapeRegExp(upstreamAltHandle), "i"),
  new RegExp(escapeRegExp(upstreamDevDomain), "i"),
  new RegExp(escapeRegExp(upstreamCfAccountPrimary), "i"),
  new RegExp(escapeRegExp(upstreamCfAccountLegacy), "i"),
  new RegExp(escapeRegExp(upstreamCfD1DatabaseId), "i"),
];

const allContentPatterns: readonly RegExp[] = [
  ...predecessorPatterns,
  ...upstreamProductPatterns,
  ...upstreamMatePatterns,
  ...upstreamAuthorAndHostingPatterns,
];

const forbiddenPathSuffixPattern = new RegExp(
  `${escapeRegExp(forbiddenAssetSuffixStem)}\\.(?:png|jpe?g|webp|svg)$`,
  "i",
);

// One-way upstream sync tooling that legitimately names upstream repo/rules/fixtures.
// Predecessor patterns still apply to these files; this script itself is never exempt.
const approvedUpstreamSyncToolingPaths = new Set<string>([
  "scripts/lib/rebrandRules.ts",
  "scripts/lib/rebrandRules.test.ts",
  "scripts/sync-upstream.ts",
  "scripts/sync-upstream.test.ts",
  ".upstream-sync.json",
  ".github/workflows/upstream-sync-check.yml",
  "docs/upstream-sync.md",
  "scripts/check-brand-identity.test.ts",
]);

// Frozen SQLite migration lineage files (148-150). Their filenames and internal
// migration names are immutable for existing databases; other forbidden tokens
// still fail if introduced into them.
const approvedFrozenMateMigrationPaths = new Set<string>([
  `apps/server/src/persistence/Migrations/148_${upstreamMateDisplayName}.ts`,
  `apps/server/src/persistence/Migrations/149_${upstreamMateDisplayName}MessageState.ts`,
  `apps/server/src/persistence/Migrations/149_${upstreamMateDisplayName}MessageState.test.ts`,
  `apps/server/src/persistence/Migrations/150_${upstreamMateDisplayName}ApprovalRules.ts`,
  `apps/server/src/persistence/Migrations/150_${upstreamMateDisplayName}ApprovalRules.test.ts`,
]);

// Scoped token exemptions for frozen migration registry/lineage assertions,
// frozen wire capability strings, and legacy DB backfill tests. Every other
// token on the same line still undergoes the full brand check.
const approvedPathTokenPatterns = new Map<string, RegExp>([
  [
    "apps/server/src/persistence/Migrations.ts",
    new RegExp(
      [
        `\\./Migrations/148_${escapeRegExp(upstreamMateDisplayName)}\\.ts`,
        `\\./Migrations/149_${escapeRegExp(upstreamMateDisplayName)}MessageState\\.ts`,
        `\\./Migrations/150_${escapeRegExp(upstreamMateDisplayName)}ApprovalRules\\.ts`,
        `\\[\\s*148\\s*,\\s*"${escapeRegExp(upstreamMateDisplayName)}"\\s*,\\s*Migration0148\\s*\\]`,
        `\\[\\s*149\\s*,\\s*"${escapeRegExp(upstreamMateDisplayName)}MessageState"\\s*,\\s*Migration0149\\s*\\]`,
        `\\[\\s*150\\s*,\\s*"${escapeRegExp(upstreamMateDisplayName)}ApprovalRules"\\s*,\\s*Migration0150\\s*\\]`,
      ].join("|"),
      "g",
    ),
  ],
  [
    "apps/server/src/persistence/Migrations.test.ts",
    new RegExp(
      [
        `\\[\\s*148\\s*,\\s*"${escapeRegExp(upstreamMateDisplayName)}"\\s*\\]`,
        `\\[\\s*149\\s*,\\s*"${escapeRegExp(upstreamMateDisplayName)}MessageState"\\s*\\]`,
        `\\[\\s*150\\s*,\\s*"${escapeRegExp(upstreamMateDisplayName)}ApprovalRules"\\s*\\]`,
        `\\{\\s*migration_id:\\s*148\\s*,\\s*name:\\s*"${escapeRegExp(upstreamMateDisplayName)}"\\s*\\}`,
        `\\{\\s*migration_id:\\s*149\\s*,\\s*name:\\s*"${escapeRegExp(upstreamMateDisplayName)}MessageState"\\s*\\}`,
        `\\{\\s*migration_id:\\s*150\\s*,\\s*name:\\s*"${escapeRegExp(upstreamMateDisplayName)}ApprovalRules"\\s*\\}`,
      ].join("|"),
      "g",
    ),
  ],
  [
    "scripts/migration-freeze-manifest.json",
    new RegExp(
      [
        `"148_${escapeRegExp(upstreamMateDisplayName)}\\.ts"`,
        `"149_${escapeRegExp(upstreamMateDisplayName)}MessageState\\.ts"`,
        `"150_${escapeRegExp(upstreamMateDisplayName)}ApprovalRules\\.ts"`,
      ].join("|"),
      "g",
    ),
  ],
  [
    "packages/contracts/src/wsCompatibility.ts",
    new RegExp(
      `(?<![a-zA-Z0-9_.-])mates\\.${escapeRegExp(upstreamMateName)}(?![a-zA-Z0-9_.-])`,
      "g",
    ),
  ],
  [
    "e2e-scenarios/mates/old-host-proxy.ts",
    new RegExp(
      `(?<![a-zA-Z0-9_.-])mates\\.${escapeRegExp(upstreamMateName)}(?![a-zA-Z0-9_.-])`,
      "g",
    ),
  ],
  [
    "apps/server/src/mates/Layers/MateService.test.ts",
    new RegExp(
      `(?<![a-zA-Z0-9_])(?:${escapeRegExp(upstreamMateDisplayName)}|/tmp/mate-${escapeRegExp(upstreamMateName)})(?![a-zA-Z0-9_])`,
      "g",
    ),
  ],
  ...Array.from(
    approvedFrozenMateMigrationPaths,
    (filePath) => [filePath, new RegExp(escapeRegExp(upstreamMateDisplayName), "g")] as const,
  ),
]);

// Immutable historical archives where upstream author/hosting references are
// preserved as recorded history. Predecessor patterns and upstream product
// brand tokens remain enforced everywhere inside these archives.
const immutableHistoricalArchiveMatchers: readonly ((path: string) => boolean)[] = [
  (path) => path === "CHANGELOG.md",
  (path) => path === "apps/marketing/docs/source-evidence.md",
  (path) => /^docs\/releases\/[^/]+-source-audit\.md$/.test(path),
  (path) => path.startsWith("docs/archive/"),
  (path) => path.startsWith("docs/computer-use-cua/evidence/"),
  (path) => path.startsWith("docs/implementation/cloudflare-profiles/"),
  (path) => path.startsWith("docs/implementation/cloudflare-remote/"),
];

function isImmutableHistoricalArchivePath(path: string): boolean {
  return immutableHistoricalArchiveMatchers.some((matcher) => matcher(path));
}

interface ApprovedIdentityLine {
  readonly path: string;
  readonly line: string;
  readonly markdownSection?: string;
}

const approvedIdentityLines: readonly ApprovedIdentityLine[] = [
  // Exact upstream/license provenance only; surrounding product copy still fails.
  {
    path: "docs/implementation/cloudflare-remote/UPSTREAM-COMPATIBILITY.md",
    markdownSection: "# Upstream managed-connection compatibility",
    line: `Read-only upstream: [upstream repository](https://github.com/pingdotgg/${retiredFirstName}/tree/d15210cd3da79f9a1a495a6309d912d76362a046), commit \`d15210cd3da79f9a1a495a6309d912d76362a046\`, 2026-09-28. Required references read: \`docs/internals/${retiredShortName}-connect.md\`, \`docs/operations/connect-setup.md\`, \`docs/user/remote-access.md\`, \`infra/relay/README.md\`. Followed \`ManagedEndpointProvider.ts\`, \`ManagedEndpointRuntime.ts\`, and shared \`relayClient.ts\`. MIT, Copyright 2026 ${retiredCompanyDisplayName} Inc. Patterns adapted; no source copied at this checkpoint.`,
  },
  {
    path: "LICENSE",
    line: `Copyright (c) 2026 ${retiredCompanyDisplayName} Inc.`,
  },
  {
    path: "THIRD_PARTY_NOTICES",
    line: `- ${upstreamCfAccountPrimary}`,
  },
  {
    path: "THIRD_PARTY_NOTICES",
    line: `- ${upstreamCfAccountLegacy}`,
  },
  {
    path: "CHANGELOG.md",
    markdownSection: "## 0.7.0 - 2026-08-05",
    line: `**A review of the Qooqi codebase found an analytics configuration that came from the original ${retiredFirstSpacedDisplayName} codebase when Qooqi was created as a clone in March. We did not add it, and we have no access to the PostHog project receiving the events.**`,
  },
  {
    path: "apps/web/src/whatsNew/entries.ts",
    line: `"A review of the Qooqi codebase found an analytics configuration that came from the original ${retiredFirstSpacedDisplayName} codebase when Qooqi was created as a clone in March.",`,
  },
  {
    // The website's copy of the same published disclosure as CHANGELOG.md.
    path: "apps/marketing/src/data/changelog.ts",
    line: `"A review of the Qooqi codebase found an analytics configuration that came from the original ${retiredFirstDisplayName.slice(0, 2)} Code codebase when Qooqi was created as a clone in March.",`,
  },
  // The Antigravity reader records the source of its undocumented field and model maps.
  ...[
    `// the model ID table and the rate-model rules follow ${retiredFirstName}'s antigravityUsageReader`,
    `// (github.com/pingdotgg/${retiredFirstName}, MIT License, Copyright (c) ${retiredCompanyDisplayName} Inc.), checked against`,
    `// From ${retiredFirstName}, which cross-checked them against ccusage and agent-cost-dashboard.`,
  ].map((line) => ({ path: "apps/server/src/antigravityConversationUsage.ts", line })),
  // Preserve the recorded license provenance; these are exact attribution
  // lines, not permission to reintroduce retired product names in these docs.
  {
    path: "docs/computer-use-cua/extraction-plan.md",
    markdownSection: "## Upstream license and PR-back feasibility",
    line: `also MIT (LICENSE, ${retiredCompanyDisplayName} Inc and Emanuele Di Pietro). There is no license`,
  },
  {
    path: "docs/computer-use-cua/handoffs/qooqi-cu-v2-mega-handoff-2026-09-16.md",
    line: `Packaged artifacts at PR time: \`Qooqi-0.8.4-arm64.dmg\` + \`.zip\` (hashes in the PR comment; bundle \`${upstreamBundlePrefix}.qooqi\`, Cua Driver 0.24.0, upstream revision \`4b3396d9...\`, native revision 14, patch sha \`3375ac1c...\`). Unsigned; not notarized.`,
  },
  {
    path: "docs/computer-use-cua/handoffs/qooqi-cu-v2-mega-handoff-2026-09-16.md",
    line: `- Decide what ships open: likely the driver patch + host protocol + tools + docs (MIT/Apache), either as its own project or upstreamed into trycua/cua; Qooqi product code can stay whatever it is. Keep \`CUA-LICENSE.txt\` attribution; Qooqi repo is MIT (${retiredCompanyDisplayName} Inc + Emanuele Di Pietro).`,
  },
  {
    path: "docs/computer-use-cua/open-decisions-sheet.md",
    markdownSection: "## 3. Which license",
    line: `- Verification: Qooqi repo is MIT, held by ${retiredCompanyDisplayName} Inc and Emanuele Di Pietro`,
  },
  {
    path: "docs/computer-use-cua/workstream-f-opensource-spec.md",
    markdownSection: "## Current state",
    line: `The tree already carries two licenses. The Qooqi repo is MIT, held by ${retiredCompanyDisplayName} Inc and Emanuele Di Pietro (\`LICENSE:1\`, \`LICENSE:3\`). The Cua driver redistribution license is MIT, held by Cua AI Inc (\`docs/computer-use-cua/CUA-LICENSE.txt:1\`, \`docs/computer-use-cua/CUA-LICENSE.txt:3\`). The redistribution license is referenced from the computer use README (\`docs/computer-use-cua/README.md:15\`). A full read of \`package.json:1\` through the end of the file shows no license field, so the root manifest states no license of its own. This is unverified as a problem, but an auditor will flag it.`,
  },
  // Backward-compatible DB backfill & refusal matcher for pre-rebrand main mate name.
  {
    path: "apps/server/src/mates/Layers/MateService.ts",
    line: `const LEGACY_MAIN_MATE_NAME = "${upstreamMateDisplayName}";`,
  },
  {
    path: "apps/web/src/mates/matesStore.ts",
    line: `/FEATURE_UNAVAILABLE|METHOD_NOT_FOUND|(?:QooMate|${upstreamMateDisplayName}) is available in|(?:QooMate|${upstreamMateDisplayName}) is not available/i;`,
  },
  // Immutable historical audit & owner-owned PRD records of the bundle ID decision.
  {
    path: "AUDIT.md",
    line: `| F-4 | P2               | 7      | Production bundle id is still \`${upstreamBundlePrefix}.qooqi\`                       | \`packages/shared/src/desktopIdentity.ts\`                | Owner picks; suggestion \`si.qooqi.app\`                                   | T-002        | queued D-001 |`,
  },
  {
    path: "PRD.md",
    line: `| Q-01 | Production bundle id                              | install, 2026-12-12 | FR-003  | keep \`${upstreamBundlePrefix}.qooqi\` / move to \`si.qooqi.app\` | \`si.qooqi.app\` (suggestion only)     | queued D-001    |`,
  },
  // These two terms are the cubic time coefficient in the reviewed native
  // patch. Keep the patch and its recorded checksum unchanged.
  ...[0, 1].map((axis) => ({
    path: "apps/desktop/patches/cua-driver/0001-qooqi-native.patch",
    line: `+                            + ${retiredShortName} * self.to.${axis}`,
  })),
];

// Raster images cannot be searched for embedded text. Keep the user-facing
// README, hero, marketing, and Open Graph screenshots behind reviewed SHA-256
// digests so changing any of them requires another explicit visual identity
// audit instead of silently bypassing this guard.
const approvedVisualAssetDigests = new Map<string, string>([
  [
    "assets/prod/qooqi-hero.jpeg",
    "fa6b88106b7c89786738e36f588d7151b9bf9af630d75b6ddd0e84d681fc29d2",
  ],
  [
    "assets/prod/readme-workspace-light.png",
    "dd824b656b580ec9c408570565152b85952faf14b5a6a8ec0216cb8672bbd0dc",
  ],
  [
    "assets/prod/readme-split-view-dark.png",
    "6e27a3d0a01a2a6fb9e53d680f8dbb6465eaee7c2a5d6d3550d920b2bb795bd8",
  ],
  [
    "assets/prod/readme-appearance-dark.png",
    "790f135b2eb17567114ec66a82951930a2af448a37f51316361eb0417c08a349",
  ],
  [
    "apps/marketing/public/qooqi-ui-dark.png",
    "0fdc74d22f91c67f678fe01f1db37c8cdcd2ad1d9aa47f55bd1c3efdc182e32d",
  ],
  [
    "apps/marketing/public/qooqi-ui-light.png",
    "1def5f4041b60898904497610b249bb9f017772894e11b24a64b4e4d16399790",
  ],
  [
    "apps/marketing/public/browser-qooqi.png",
    "26d6f432037dc162c659b553d66e00d40b71cd2fda9441847bc55cf2fc7c56a3",
  ],
  [
    "apps/marketing/public/git-qooqi.png",
    "4b647e6a75459d2f4279bc190fac31e73a0a7dc76a1135109238cd3e821f391d",
  ],
  [
    "apps/marketing/public/handoff-qooqi.png",
    "4d08d8529a3cc25aae3929a65948569ee2415822be0f2e188711ee4b50b716e0",
  ],
  [
    "apps/marketing/public/projects-qooqi.png",
    "92529f057c12b59879081bd956efacff52330b29685f365d43ff84e5d648f8b4",
  ],
  [
    "apps/marketing/public/split-qooqi.png",
    "293d6375c488c580cc591b7e758482a7bea8da73379d1eed8e00f727d51fa5ef",
  ],
  [
    "apps/marketing/public/terminals-qooqi.png",
    "16fb12c42e7b231b58c219470fdc30753088131780531b0e0df357437eb29ca7",
  ],
  [
    "apps/marketing/public/worktrees-qooqi.png",
    "056102da1ce5c50e72708654e542a18a2a32c0922af75bf3f19a6ec40d6f6a17",
  ],
  [
    "apps/marketing/public/og.png",
    "0c951824d01fa3b09ed87ea7c4c5cdd83f6d5048380d4f02767098845dc0f935",
  ],
]);

export interface BrandIdentityFile {
  readonly path: string;
  readonly contents: string;
}

export interface BrandIdentityViolation {
  readonly path: string;
  readonly line: number | null;
  readonly text: string;
}

export interface BrandIdentityBinaryFile {
  readonly path: string;
  readonly contents: Uint8Array;
}

export interface SvgTextRow {
  readonly y: string;
  readonly text: string;
}

function matchesAny(value: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

function activePatternsForPath(path: string): readonly RegExp[] {
  if (approvedUpstreamSyncToolingPaths.has(path)) {
    return predecessorPatterns;
  }
  if (path === "CHANGELOG.md") {
    return [...predecessorPatterns, ...upstreamProductPatterns];
  }
  if (isImmutableHistoricalArchivePath(path)) {
    return [...predecessorPatterns, ...upstreamProductPatterns, ...upstreamMatePatterns];
  }
  return allContentPatterns;
}

function containsForbiddenPathIdentity(path: string): boolean {
  if (forbiddenPathSuffixPattern.test(path)) return true;
  if (approvedFrozenMateMigrationPaths.has(path)) {
    return (
      matchesAny(path, predecessorPatterns) ||
      matchesAny(path, upstreamProductPatterns) ||
      matchesAny(path, upstreamAuthorAndHostingPatterns)
    );
  }
  return matchesAny(path, allContentPatterns);
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const codePoint = entity.startsWith("#x")
          ? Number.parseInt(entity.slice(2), 16)
          : entity.startsWith("#")
            ? Number.parseInt(entity.slice(1), 10)
            : Number.NaN;
        if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function readSvgAttr(attrs: string, name: "x" | "y"): string | null {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(attrs);
  if (!match) return null;
  return (match[1] ?? match[2] ?? "").trim();
}

function normalizeSvgYKey(rawY: string | null): string {
  if (!rawY) return "0";
  const firstToken = rawY.split(/[\s,]+/)[0] ?? "";
  const numeric = Number(firstToken);
  return Number.isFinite(numeric) ? String(numeric) : rawY;
}

function parseSvgXCoords(rawX: string | null): number[] {
  if (!rawX) return [];
  return rawX
    .split(/[\s,]+/)
    .map(Number)
    .filter(Number.isFinite);
}

/**
 * Reconstructs visual text rows from SVG `<text>` (and positioned `<tspan>`) elements,
 * grouping glyphs by `y` coordinate and sorting left-to-right by `x` coordinate so
 * brand tokens split across styled spans or per-character `x` lists cannot evade scanning.
 */
export function reconstructSvgTextRows(svgContents: string): SvgTextRow[] {
  const rows = new Map<
    string,
    Array<{ readonly x: number; readonly order: number; readonly text: string }>
  >();
  let order = 0;

  const appendSegment = (yKey: string, xs: readonly number[], rawText: string): void => {
    const plain = decodeXmlEntities(rawText);
    if (plain.length === 0) return;
    let list = rows.get(yKey);
    if (!list) {
      list = [];
      rows.set(yKey, list);
    }
    if (xs.length > 1) {
      const chars = Array.from(plain);
      const lastX = xs[xs.length - 1] ?? 0;
      for (let i = 0; i < chars.length; i += 1) {
        const x = i < xs.length ? xs[i]! : lastX + (i - xs.length + 1) * 0.001;
        list.push({ x, order: order++, text: chars[i]! });
      }
      return;
    }
    list.push({ x: xs[0] ?? 0, order: order++, text: plain });
  };

  const textElementPattern = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  const positionedTspanPattern = /<tspan\b[^>]*\b[xy]\s*=/i;
  const tspanPattern = /<tspan\b([^>]*)>([\s\S]*?)<\/tspan>/gi;

  for (const match of svgContents.matchAll(textElementPattern)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    const parentY = readSvgAttr(attrs, "y");
    const parentX = readSvgAttr(attrs, "x");

    if (positionedTspanPattern.test(body)) {
      let cursor = 0;
      for (const tspan of body.matchAll(tspanPattern)) {
        const start = tspan.index ?? 0;
        if (start > cursor) {
          const between = body.slice(cursor, start).replace(/<[^>]*>/g, "");
          if (between.trim().length > 0) {
            appendSegment(normalizeSvgYKey(parentY), parseSvgXCoords(parentX), between);
          }
        }
        const tspanAttrs = tspan[1] ?? "";
        const tspanBody = (tspan[2] ?? "").replace(/<[^>]*>/g, "");
        const yKey = normalizeSvgYKey(readSvgAttr(tspanAttrs, "y") ?? parentY);
        const xs = parseSvgXCoords(readSvgAttr(tspanAttrs, "x") ?? parentX);
        appendSegment(yKey, xs, tspanBody);
        cursor = start + tspan[0].length;
      }
      if (cursor < body.length) {
        const tail = body.slice(cursor).replace(/<[^>]*>/g, "");
        if (tail.trim().length > 0) {
          appendSegment(normalizeSvgYKey(parentY), parseSvgXCoords(parentX), tail);
        }
      }
    } else {
      appendSegment(
        normalizeSvgYKey(parentY),
        parseSvgXCoords(parentX),
        body.replace(/<[^>]*>/g, ""),
      );
    }
  }

  const result: SvgTextRow[] = [];
  for (const [y, items] of rows) {
    items.sort((left, right) => left.x - right.x || left.order - right.order);
    result.push({ y, text: items.map((item) => item.text).join("") });
  }
  return result;
}

function findApprovedIdentityLine(
  path: string,
  line: string,
  markdownSection: string | null,
  consumedLines: ReadonlySet<number>,
): number | null {
  const index = approvedIdentityLines.findIndex(
    (approved, candidateIndex) =>
      !consumedLines.has(candidateIndex) &&
      approved.path === path &&
      approved.line === line.trim() &&
      (approved.markdownSection === undefined || approved.markdownSection === markdownSection),
  );
  return index === -1 ? null : index;
}

export function findBrandIdentityViolations(
  files: readonly BrandIdentityFile[],
): BrandIdentityViolation[] {
  const violations: BrandIdentityViolation[] = [];
  for (const file of files) {
    if (containsForbiddenPathIdentity(file.path)) {
      violations.push({ path: file.path, line: null, text: file.path });
    }
    const patterns = activePatternsForPath(file.path);
    const consumedLines = new Set<number>();
    const approvedTokens = approvedPathTokenPatterns.get(file.path);
    let markdownSection: string | null = null;
    for (const [index, line] of file.contents.split(/\r?\n/).entries()) {
      if (/^#{1,2}\s+/.test(line)) markdownSection = line.trim();
      const textToCheck = approvedTokens ? line.replace(approvedTokens, "") : line;
      if (!matchesAny(textToCheck, patterns)) continue;
      const approvedLine = findApprovedIdentityLine(
        file.path,
        line,
        markdownSection,
        consumedLines,
      );
      if (approvedLine !== null) {
        consumedLines.add(approvedLine);
        continue;
      }
      violations.push({ path: file.path, line: index + 1, text: line.trim() });
    }

    if (
      file.path.toLowerCase().endsWith(".svg") &&
      /<text\b/i.test(file.contents) &&
      !approvedUpstreamSyncToolingPaths.has(file.path)
    ) {
      for (const row of reconstructSvgTextRows(file.contents)) {
        if (!matchesAny(row.text, patterns)) continue;
        const snippet = row.text.length > 160 ? `${row.text.slice(0, 160)}...` : row.text;
        violations.push({
          path: file.path,
          line: null,
          text: `SVG <text> row y=${row.y}: ${snippet}`,
        });
      }
    }
  }
  return violations;
}

export function findVisualBrandAssetViolations(
  files: readonly BrandIdentityBinaryFile[],
  approvedDigests: ReadonlyMap<string, string> = approvedVisualAssetDigests,
): BrandIdentityViolation[] {
  const filesByPath = new Map(files.map((file) => [file.path, file]));
  const violations: BrandIdentityViolation[] = [];
  for (const [path, approvedDigest] of approvedDigests) {
    const file = filesByPath.get(path);
    if (!file) {
      violations.push({
        path,
        line: null,
        text: "Required visual brand asset is missing.",
      });
      continue;
    }
    const digest = createHash("sha256").update(file.contents).digest("hex");
    if (digest !== approvedDigest) {
      violations.push({
        path,
        line: null,
        text: "Visual brand asset changed; perform a visual identity review before approving it.",
      });
    }
  }
  return violations;
}

export function readTrackedFiles(cwd = process.cwd()): BrandIdentityBinaryFile[] {
  const entries = execFileSync("git", ["ls-files", "--stage", "-z"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  // Gitlinks name another repository, not a file owned by this checkout. They may
  // exist as directories or be absent when submodules have not been initialized.
  const paths = entries
    .filter((entry) => !entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
  return paths.map((path) => ({ path, contents: readFileSync(resolve(cwd, path)) }));
}

function main(): void {
  const trackedFiles = readTrackedFiles();
  const searchableFiles = trackedFiles.map((file) => ({
    path: file.path,
    contents: file.contents.includes(0) ? "" : Buffer.from(file.contents).toString("utf8"),
  }));
  const violations = [
    ...findBrandIdentityViolations(searchableFiles),
    ...findVisualBrandAssetViolations(trackedFiles),
  ];
  if (violations.length === 0) {
    console.log("Qooqi identity check passed.");
    return;
  }

  console.error("Retired or upstream brand identity found:");
  for (const violation of violations) {
    const location =
      violation.line === null ? violation.path : `${violation.path}:${violation.line}`;
    console.error(`- ${location}: ${violation.text}`);
  }
  process.exitCode = 1;
}

if (import.meta.main) main();
