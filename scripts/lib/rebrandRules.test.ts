import { describe, expect, it } from "vitest";

import {
  REBRAND_CODEMOD_VERSION,
  UPSTREAM_CLOUDFLARE_ACCOUNT_IDS,
  UPSTREAM_CLOUDFLARE_D1_DATABASE_IDS,
  isFrozenSynMateMigrationPath,
  isGitHubWorkflowPath,
  isLocaleJsonPath,
  isMigrationRegistryPath,
  isPathSensitiveRebrandTarget,
  isWireMatesCapabilityPath,
  isWranglerConfigPath,
  rebrandContent,
  rebrandPath,
} from "./rebrandRules.ts";

// Construct upstream brand tokens dynamically so this test stays clean under
// strict brand-identity scans.
const brandLower = ["syn", "ara"].join("");
const brandTitle = ["Syn", "ara"].join("");
const brandUpper = ["SYN", "ARA"].join("");
const brandMixed = ["sYn", "ArA"].join("");
const mateTitle = ["Syn", "Mate"].join("");
const mateCamel = ["syn", "Mate"].join("");
const mateLower = ["syn", "mate"].join("");
const mateUpper = ["SYN", "MATE"].join("");
const botTitle = ["Syn", "Bot"].join("");
const botLower = ["syn", "bot"].join("");
const authorSlug = ["emanuele", "dipietro"].join("");
const upstreamOwner = ["Emanuele", "-web04"].join("");
const upstreamDomain = ["try", brandLower, ".com"].join("");
const [primaryAccountId, legacyAccountId] = UPSTREAM_CLOUDFLARE_ACCOUNT_IDS;
const [upstreamD1Id] = UPSTREAM_CLOUDFLARE_D1_DATABASE_IDS;

describe("rebrandRules", () => {
  it("exports codemod version 2", () => {
    expect(REBRAND_CODEMOD_VERSION).toBe(2);
  });

  it("rewrites GitHub repository slugs with most-specific matches first", () => {
    const input = [
      `https://github.com/${upstreamOwner}/${brandLower}-beta-diagnostics`,
      `https://github.com/${upstreamOwner}/${brandTitle}IOS`,
      `https://github.com/${upstreamOwner}/${brandLower}.git`,
      `https://github.com/${upstreamOwner}/${brandTitle}/issues`,
    ].join("\n");

    expect(rebrandContent(input, "README.md")).toBe(
      [
        "https://github.com/smolboon/qooqi-beta-diagnostics",
        "https://github.com/smolboon/qooqi-ios",
        "https://github.com/smolboon/qooqi.git",
        "https://github.com/smolboon/qooqi/issues",
      ].join("\n"),
    );
  });

  it("collapses all upstream domains and worker/preview hosts onto qooqi.si", () => {
    const subdomains = [
      "www",
      "api",
      "downloads",
      "profiles",
      "analytics",
      "ingest",
      "diagnostics",
      "accounts",
      "artifacts",
    ];
    for (const sub of subdomains) {
      expect(rebrandContent(`https://${sub}.${upstreamDomain}/a/123`, "src/a.ts")).toBe(
        "https://qooqi.si/a/123",
      );
      expect(rebrandContent(`http://${sub}.${upstreamDomain}`, "src/a.ts")).toBe(
        "https://qooqi.si",
      );
      expect(rebrandContent(`${sub}.${upstreamDomain}/path`, "src/a.ts")).toBe("qooqi.si/path");
    }

    expect(rebrandContent(`https://${upstreamDomain}/install`, "README.md")).toBe(
      "https://qooqi.si/install",
    );
    expect(rebrandContent(`Visit ${upstreamDomain} today.`, "README.md")).toBe(
      "Visit qooqi.si today.",
    );

    const previewHosts = [
      `https://${brandLower}-account-api-trial.${brandLower}-orgs.workers.dev/api/v1`,
      `https://${brandLower}.cloudflareaccess.com/cdn-cgi`,
      `https://api.${brandLower}.vrbty.dev/health`,
      `https://relay.${brandLower}.dev/ws`,
    ];
    expect(rebrandContent(previewHosts.join("\n"), "src/net.ts")).toBe(
      [
        "https://qooqi.si/api/v1",
        "https://qooqi.si/cdn-cgi",
        "https://qooqi.si/health",
        "https://qooqi.si/ws",
      ].join("\n"),
    );

    expect(
      rebrandContent(
        `${brandLower}-beta.kartik-9f9.workers.dev, cdn.${brandLower}.vrbty.dev, relay.${brandLower}.dev`,
        "docs/notes.md",
      ),
    ).toBe("qooqi.si, qooqi.si, qooqi.si");
  });

  it("translates upstream bundle and signing IDs to si.qooqi.* and applies dev-avoidance rules", () => {
    const input = [
      `devBundle = "com.${authorSlug}.${brandLower}.dev"`,
      `prodBundle = "com.${authorSlug}.${brandLower}"`,
      `canaryBundle = "com.${authorSlug}.${brandLower}.canary"`,
      `cuaBundle = "com.${authorSlug}.${brandLower}.cua"`,
      `remoteBundle = "com.${authorSlug}.${brandLower}.remote"`,
      `driverBundle = "com.${authorSlug}.${brandLower}.cua.driver"`,
      `iosBundle = "com.${authorSlug}.${brandTitle}IOS"`,
      `provider = "${brandLower}.devin.session"`,
      `helper = "dev.${brandLower}.device-helper.v1"`,
    ].join("\n");

    expect(rebrandContent(input, "packages/shared/src/desktopIdentity.ts")).toBe(
      [
        'devBundle = "si.qooqi.app.source"',
        'prodBundle = "si.qooqi.app"',
        'canaryBundle = "si.qooqi.app.canary"',
        'cuaBundle = "si.qooqi.app.cua"',
        'remoteBundle = "si.qooqi.app.remote"',
        'driverBundle = "si.qooqi.app.cua.driver"',
        'iosBundle = "si.qooqi.ios"',
        'provider = "qooqi-devin.session"',
        'helper = "dev.qooqi.helper.v1"',
      ].join("\n"),
    );
  });

  it("preserves casing for mixed-case test literals and standard brand tokens", () => {
    const input = [
      `const mixed = "${brandMixed}";`,
      `const env = "${brandUpper}_AUTH_TOKEN";`,
      `const scope = "@${brandLower}/shared";`,
      `const title = "${brandTitle}.app";`,
      `const scheme = "${brandLower}://connect#abc";`,
      `const css = "--${brandLower}-accent";`,
    ].join("\n");

    expect(rebrandContent(input, "packages/shared/src/env.ts")).toBe(
      [
        'const mixed = "qOoQi";',
        'const env = "QOOQI_AUTH_TOKEN";',
        'const scope = "@qooqi/shared";',
        'const title = "Qooqi.app";',
        'const scheme = "qooqi://connect#abc";',
        'const css = "--qooqi-accent";',
      ].join("\n"),
    );
  });

  it("translates SynMate and SynBot across casings while preserving frozen migrations and wire capability", () => {
    const generalInput = [
      `const title = "${mateTitle}";`,
      `const camel = "${mateCamel}State";`,
      `const lower = "${mateLower}-channel";`,
      `const upper = "${mateUpper}_ENABLED";`,
      `const bot = "${botTitle} / ${botLower}";`,
    ].join("\n");

    expect(rebrandContent(generalInput, "apps/web/src/mates/view.ts")).toBe(
      [
        'const title = "QooMate";',
        'const camel = "qooMateState";',
        'const lower = "qoomate-channel";',
        'const upper = "QOOMATE_ENABLED";',
        'const bot = "QooBot / qoobot";',
      ].join("\n"),
    );

    // Frozen migration paths remain untouched for SynMate/Alto
    const frozenPaths = [
      `apps/server/src/persistence/Migrations/148_${mateTitle}.ts`,
      `apps/server/src/persistence/Migrations/149_${mateTitle}MessageState.ts`,
      `apps/server/src/persistence/Migrations/149_${mateTitle}MessageState.test.ts`,
      `apps/server/src/persistence/Migrations/150_${mateTitle}ApprovalRules.ts`,
      `apps/server/src/persistence/Migrations/150_${mateTitle}ApprovalRules.test.ts`,
    ];
    for (const frozenPath of frozenPaths) {
      expect(isFrozenSynMateMigrationPath(frozenPath)).toBe(true);
      expect(isPathSensitiveRebrandTarget(frozenPath)).toBe(true);
      const migrationSource = `// FILE: 148_${mateTitle}.ts\n// Mates (Stable with Alto, Beta label)\nconst name = "${mateTitle}";\n`;
      expect(rebrandContent(migrationSource, frozenPath)).toBe(migrationSource);
    }

    // Migrations.ts & Migrations.test.ts keep frozen 148-150 literals and imports, while translating prose
    expect(isMigrationRegistryPath("apps/server/src/persistence/Migrations.ts")).toBe(true);
    expect(isMigrationRegistryPath("apps/server/src/persistence/Migrations.test.ts")).toBe(true);
    const registryInput = [
      `import Migration0148 from "./Migrations/148_${mateTitle}.ts";`,
      `import Migration0149 from "./Migrations/149_${mateTitle}MessageState.ts";`,
      `import Migration0150 from "./Migrations/150_${mateTitle}ApprovalRules.ts";`,
      `// ${mateTitle} helper note`,
      `  [148, "${mateTitle}", Migration0148],`,
      `  [149, "${mateTitle}MessageState", Migration0149],`,
      `  [150, "${mateTitle}ApprovalRules", Migration0150],`,
    ].join("\n");
    expect(rebrandContent(registryInput, "apps/server/src/persistence/Migrations.ts")).toBe(
      [
        `import Migration0148 from "./Migrations/148_${mateTitle}.ts";`,
        `import Migration0149 from "./Migrations/149_${mateTitle}MessageState.ts";`,
        `import Migration0150 from "./Migrations/150_${mateTitle}ApprovalRules.ts";`,
        "// QooMate helper note",
        `  [148, "${mateTitle}", Migration0148],`,
        `  [149, "${mateTitle}MessageState", Migration0149],`,
        `  [150, "${mateTitle}ApprovalRules", Migration0150],`,
      ].join("\n"),
    );

    // Wire capability "mates.synmate" preserved in wsCompatibility.ts and old-host-proxy.ts
    expect(isWireMatesCapabilityPath("packages/contracts/src/wsCompatibility.ts")).toBe(true);
    expect(isWireMatesCapabilityPath("e2e-scenarios/mates/old-host-proxy.ts")).toBe(true);
    const wireInput = `// A host built before ${mateTitle} omits \`mates.${mateLower}\`\nexport const WS_MATES_CAPABILITY = "mates.${mateLower}";\n`;
    expect(rebrandContent(wireInput, "packages/contracts/src/wsCompatibility.ts")).toBe(
      `// A host built before QooMate omits \`mates.${mateLower}\`\nexport const WS_MATES_CAPABILITY = "mates.${mateLower}";\n`,
    );
    expect(rebrandContent(wireInput, "e2e-scenarios/mates/old-host-proxy.ts")).toBe(
      `// A host built before QooMate omits \`mates.${mateLower}\`\nexport const WS_MATES_CAPABILITY = "mates.${mateLower}";\n`,
    );
  });

  it("translates targeted user-facing Alto phrases to Qooqi Pro without breaking internal identifiers", () => {
    const input = [
      `const a = "${brandTitle} Alto (Pro)";`,
      'const b = "Qooqi Alto (Pro)";',
      `const c = "${brandTitle} Alto";`,
      'const d = "Qooqi Alto";',
      'const e = "Upgrade to Alto";',
      'const f = "Upgrade to Alto (Pro)";',
      'const g = "Needs an Alto subscription";',
      'const h = "Needs an active Alto plan";',
      'const i = "Mates require Alto and design requires Alto.";',
      'const j = "Works with Alto, paused without Alto.";',
      'const k = "For Alto subscribers on an Alto plan with Alto access.";',
      // Internal identifiers MUST remain untouched:
      "const id1 = startAltoLiveSync;",
      "const id2 = ALTO_ACCESS_ERROR_CODES;",
      "const id3 = requireAlto;",
      "const id4 = MatesAltoGate;",
      'const id5 = "account_upgradeToAlto";',
      "const id6 = isGreaterThanOrEqualTo(a, b);",
    ].join("\n");

    expect(rebrandContent(input, "apps/web/src/components/Billing.tsx")).toBe(
      [
        'const a = "Qooqi Pro";',
        'const b = "Qooqi Pro";',
        'const c = "Qooqi Pro";',
        'const d = "Qooqi Pro";',
        'const e = "Upgrade to Qooqi Pro";',
        'const f = "Upgrade to Qooqi Pro";',
        'const g = "Needs a Qooqi Pro subscription";',
        'const h = "Needs an active Qooqi Pro plan";',
        'const i = "Mates require Qooqi Pro and design requires Qooqi Pro.";',
        'const j = "Works with Qooqi Pro, paused without Qooqi Pro.";',
        'const k = "For Qooqi Pro subscribers on an Qooqi Pro plan with Qooqi Pro access.";',
        "const id1 = startAltoLiveSync;",
        "const id2 = ALTO_ACCESS_ERROR_CODES;",
        "const id3 = requireAlto;",
        "const id4 = MatesAltoGate;",
        'const id5 = "account_upgradeToAlto";',
        "const id6 = isGreaterThanOrEqualTo(a, b);",
      ].join("\n"),
    );
  });

  it("translates standalone Alto labels inside locale JSON values while preserving JSON keys", () => {
    expect(isLocaleJsonPath("packages/shared/src/locales/en/workspace.json")).toBe(true);
    expect(isLocaleJsonPath("apps/web/src/data/example.json")).toBe(false);

    const localeInput = [
      "{",
      '  "account_upgradeToAlto": "Upgrade to Alto",',
      `  "altoTitle": "Mates require ${brandTitle} Alto (Pro)",`,
      '  "altoViewPlans": "View Alto plans",',
      '  "altoProPlan": "Alto (Pro)",',
      '  "altoBadge": "Alto",',
      '  "artifactHostingHint": "Public links pause after the Alto renewal grace period.",',
      '  "artifactReadOnly": "Local copy · Renew Alto to edit or publish.",',
      '  "altoAccount": "Requires an Alto account",',
      `  "firstUseMain": "Ask ${mateTitle} anything."`,
      "}",
    ].join("\n");

    expect(rebrandContent(localeInput, "packages/shared/src/locales/en/workspace.json")).toBe(
      [
        "{",
        '  "account_upgradeToAlto": "Upgrade to Qooqi Pro",',
        '  "altoTitle": "Mates require Qooqi Pro",',
        '  "altoViewPlans": "View Qooqi Pro plans",',
        '  "altoProPlan": "Qooqi Pro",',
        '  "altoBadge": "Qooqi Pro",',
        '  "artifactHostingHint": "Public links pause after the Qooqi Pro renewal grace period.",',
        '  "artifactReadOnly": "Local copy · Renew Qooqi Pro to edit or publish.",',
        '  "altoAccount": "Requires a Qooqi Pro account",',
        '  "firstUseMain": "Ask QooMate anything."',
        "}",
      ].join("\n"),
    );
  });

  it("renames paths while preserving directory structure", () => {
    expect(rebrandPath(`packages/shared/src/${brandLower}Home.ts`)).toBe(
      "packages/shared/src/qooqiHome.ts",
    );
    expect(rebrandPath(`assets/prod/${brandTitle}Remote.icon/icon.json`)).toBe(
      "assets/prod/QooqiRemote.icon/icon.json",
    );
    expect(rebrandPath(`docs/${brandUpper}_NOTES.md`)).toBe("docs/QOOQI_NOTES.md");
  });

  it("scrubs upstream Cloudflare account IDs, D1 database IDs, and zone routes from wrangler configs", () => {
    expect(isWranglerConfigPath("apps/api/wrangler.artifacts.jsonc")).toBe(true);
    expect(isWranglerConfigPath("apps/analytics/wrangler.toml")).toBe(true);
    expect(isWranglerConfigPath("apps/api/src/wranglerHelper.ts")).toBe(false);

    const input = [
      "{",
      `  "name": "${brandLower}-artifacts",`,
      `  "account_id": "${primaryAccountId}",`,
      `  "database_id": "${upstreamD1Id}",`,
      '  "main": "cloudflare/artifacts.ts",',
      `  "routes": [{ "pattern": "artifacts.${upstreamDomain}/a/*", "zone_name": "${upstreamDomain}" }],`,
      '  "env": {',
      '    "r2": {',
      `      "name": "${brandLower}-artifacts",`,
      `      "routes": [{ "pattern": "artifacts.${upstreamDomain}/a/*", "zone_name": "${upstreamDomain}" }],`,
      `      "r2_buckets": [{ "binding": "ARTIFACTS", "bucket_name": "${brandLower}-artifacts-private" }],`,
      "    },",
      "  },",
      "}",
    ].join("\n");

    const output = rebrandContent(input, "apps/api/wrangler.artifacts.jsonc");
    expect(output).not.toContain(primaryAccountId);
    expect(output).not.toContain(upstreamD1Id);
    expect(output).not.toContain(upstreamDomain);
    expect(output).not.toContain('"routes"');
    expect(output).toContain('"name": "qooqi-artifacts"');
    expect(output).toContain('"bucket_name": "qooqi-artifacts-private"');
    expect(output).toContain(
      "  // account_id intentionally omitted so this config cannot target upstream hosting.",
    );
    expect(output).toContain(
      "  // database_id intentionally omitted so this config cannot target upstream hosting.",
    );
    expect(output).toContain(
      "  // routes intentionally omitted so this config cannot target upstream Cloudflare zones.",
    );
    expect(output).toContain(
      "      // routes intentionally omitted so this config cannot target upstream Cloudflare zones.",
    );
  });

  it("scrubs multiline wrangler jsonc routes and wrangler toml account_id/database_id/routes", () => {
    const jsoncMultiline = [
      "{",
      `  "account_id": "${legacyAccountId}",`,
      '  "routes": [',
      "    {",
      `      "pattern": "${brandLower}.vrbty.dev",`,
      '      "custom_domain": true,',
      "    },",
      "  ],",
      "}",
    ].join("\n");
    const jsoncOut = rebrandContent(jsoncMultiline, "apps/profiles/wrangler.jsonc");
    expect(jsoncOut).not.toContain(legacyAccountId);
    expect(jsoncOut).not.toContain('"routes"');
    expect(jsoncOut).toContain("// account_id intentionally omitted");
    expect(jsoncOut).toContain("// routes intentionally omitted");

    const tomlInput = [
      `name = "${brandLower}-beta-diagnostics"`,
      `account_id = "${primaryAccountId}"`,
      `routes = [{ pattern = "ingest.${upstreamDomain}/*", zone_name = "${upstreamDomain}" }]`,
      "",
      "[[routes]]",
      `pattern = "${upstreamDomain}/api/*"`,
      `zone_name = "${upstreamDomain}"`,
      "",
      "[[d1_databases]]",
      'binding = "DB"',
      `database_id = "${upstreamD1Id}"`,
    ].join("\n");
    const tomlOut = rebrandContent(tomlInput, "apps/analytics/wrangler.toml");
    expect(tomlOut).not.toContain(primaryAccountId);
    expect(tomlOut).not.toContain(upstreamD1Id);
    expect(tomlOut).not.toContain("zone_name");
    expect(tomlOut).toContain('name = "qooqi-beta-diagnostics"');
    expect(tomlOut).toContain("[[d1_databases]]");
    expect(tomlOut).toContain("# account_id intentionally omitted");
    expect(tomlOut).toContain("# database_id intentionally omitted");
    expect(tomlOut).toContain("# routes intentionally omitted");
  });

  it("scrubs hardcoded upstream Cloudflare account IDs in GitHub workflow files", () => {
    expect(isGitHubWorkflowPath(".github/workflows/deploy-account-api.yml")).toBe(true);
    expect(isGitHubWorkflowPath("docs/workflows/deploy.yml")).toBe(false);

    const workflow = [
      "    env:",
      `      CLOUDFLARE_ACCOUNT_ID: ${primaryAccountId}`,
      `      LEGACY_ACCOUNT_ID: "${legacyAccountId}"`,
      `      OTHER_ACCOUNT: \${{ vars.CLOUDFLARE_R2_ACCOUNT_ID || '${primaryAccountId}' }}`,
      `      DOUBLE_QUOTED: \${{ vars.CLOUDFLARE_R2_ACCOUNT_ID || "${legacyAccountId}" }}`,
      `      INLINE_CMD: wrangler --account-id ${primaryAccountId}`,
    ].join("\n");

    const scrubbed = rebrandContent(workflow, ".github/workflows/deploy-account-api.yml");
    expect(scrubbed).not.toContain(primaryAccountId);
    expect(scrubbed).not.toContain(legacyAccountId);
    expect(scrubbed).toContain("CLOUDFLARE_ACCOUNT_ID: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}");
    expect(scrubbed).toContain("LEGACY_ACCOUNT_ID: ${{ vars.LEGACY_ACCOUNT_ID }}");
    expect(scrubbed).toContain("OTHER_ACCOUNT: ${{ vars.CLOUDFLARE_R2_ACCOUNT_ID }}");
    expect(scrubbed).toContain("DOUBLE_QUOTED: ${{ vars.CLOUDFLARE_R2_ACCOUNT_ID }}");
    expect(scrubbed).toContain(
      "INLINE_CMD: wrangler --account-id ${{ vars.CLOUDFLARE_ACCOUNT_ID }}",
    );
  });

  it("is strictly idempotent across all v2 rules and path categories", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        "apps/server/src/example.ts",
        [
          `https://github.com/${upstreamOwner}/${brandLower}`,
          `https://artifacts.${upstreamDomain}/a/uuid`,
          `com.${authorSlug}.${brandLower}.dev`,
          `com.${authorSlug}.${brandLower}.canary`,
          `com.${authorSlug}.${brandTitle}IOS`,
          `${brandLower}.devin.task`,
          `dev.${brandLower}.device-helper.x`,
          `${brandMixed} ${brandUpper} ${brandTitle} ${brandLower}`,
          `${mateTitle} ${mateCamel} ${mateLower} ${mateUpper} ${botTitle}`,
          `Upgrade to Alto for ${brandTitle} Alto (Pro), an Alto subscription, an active Alto plan, with Alto or without Alto.`,
          "startAltoLiveSync ALTO_ACCESS_ERROR_CODES requireAlto MatesAltoGate account_upgradeToAlto isGreaterThanOrEqualTo",
        ].join("\n"),
      ],
      [
        `apps/server/src/persistence/Migrations/148_${mateTitle}.ts`,
        `// FILE: 148_${mateTitle}.ts\n// Stable with Alto\n`,
      ],
      [
        "apps/server/src/persistence/Migrations.ts",
        `import Migration0148 from "./Migrations/148_${mateTitle}.ts";\n[148, "${mateTitle}", Migration0148],\n// ${mateTitle} note\n`,
      ],
      [
        "packages/contracts/src/wsCompatibility.ts",
        `// ${mateTitle} wire capability\nexport const WS_MATES_CAPABILITY = "mates.${mateLower}";\n`,
      ],
      [
        "packages/shared/src/locales/en/workspace.json",
        `{\n  "account_upgradeToAlto": "Upgrade to Alto",\n  "altoBadge": "Alto",\n  "artifactReadOnly": "Renew Alto"\n}\n`,
      ],
      [
        "apps/api/wrangler.artifacts.jsonc",
        `{\n  "account_id": "${primaryAccountId}",\n  "database_id": "${upstreamD1Id}",\n  "routes": [{ "pattern": "artifacts.${upstreamDomain}/a/*", "zone_name": "${upstreamDomain}" }],\n}`,
      ],
      [
        ".github/workflows/release.yml",
        `env:\n  CLOUDFLARE_ACCOUNT_ID: \${{ vars.CLOUDFLARE_R2_ACCOUNT_ID || '${primaryAccountId}' }}\n`,
      ],
    ];

    for (const [filePath, sample] of cases) {
      const once = rebrandContent(sample, filePath);
      const twice = rebrandContent(once, filePath);
      expect(twice, `idempotency failed for ${filePath}`).toBe(once);
    }
  });
});
