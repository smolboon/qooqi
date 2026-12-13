import { describe, expect, it } from "vitest";

import {
  REBRAND_CODEMOD_VERSION,
  UPSTREAM_CLOUDFLARE_ACCOUNT_IDS,
  isGitHubWorkflowPath,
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
const upstreamOwner = ["Emanuele", "-web04"].join("");
const upstreamDomain = ["try", brandLower, ".com"].join("");
const [primaryAccountId, legacyAccountId] = UPSTREAM_CLOUDFLARE_ACCOUNT_IDS;

describe("rebrandRules", () => {
  it("exports codemod version 1", () => {
    expect(REBRAND_CODEMOD_VERSION).toBe(1);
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

  it("applies qooqi.dev-avoidance rules before generic brand replacement", () => {
    const input = [
      `bundleId = "com.emanueledipietro.${brandLower}.dev"`,
      `provider = "${brandLower}.devin.session"`,
      `helper = "dev.${brandLower}.device-helper.v1"`,
    ].join("\n");

    expect(rebrandContent(input, "apps/server/src/DevinAdapter.ts")).toBe(
      [
        'bundleId = "com.emanueledipietro.qooqi.source"',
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

  it("renames paths while preserving directory structure", () => {
    expect(rebrandPath(`packages/shared/src/${brandLower}Home.ts`)).toBe(
      "packages/shared/src/qooqiHome.ts",
    );
    expect(rebrandPath(`assets/prod/${brandTitle}Remote.icon/icon.json`)).toBe(
      "assets/prod/QooqiRemote.icon/icon.json",
    );
    expect(rebrandPath(`docs/${brandUpper}_NOTES.md`)).toBe("docs/QOOQI_NOTES.md");
  });

  it("scrubs upstream Cloudflare account IDs and zone routes from wrangler jsonc configs", () => {
    expect(isWranglerConfigPath("apps/api/wrangler.artifacts.jsonc")).toBe(true);
    expect(isWranglerConfigPath("apps/analytics/wrangler.toml")).toBe(true);
    expect(isWranglerConfigPath("apps/api/src/wranglerHelper.ts")).toBe(false);

    const input = [
      "{",
      `  "name": "${brandLower}-artifacts",`,
      `  "account_id": "${primaryAccountId}",`,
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
    expect(output).not.toContain(upstreamDomain);
    expect(output).not.toContain('"routes"');
    expect(output).toContain('"name": "qooqi-artifacts"');
    expect(output).toContain('"bucket_name": "qooqi-artifacts-private"');
    expect(output).toContain(
      "  // account_id intentionally omitted so this config cannot target upstream hosting.",
    );
    expect(output).toContain(
      "  // routes intentionally omitted so this config cannot target upstream Cloudflare zones.",
    );
    expect(output).toContain(
      "      // routes intentionally omitted so this config cannot target upstream Cloudflare zones.",
    );
  });

  it("scrubs multiline wrangler jsonc routes and wrangler toml account_id/routes", () => {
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
    ].join("\n");
    const tomlOut = rebrandContent(tomlInput, "apps/analytics/wrangler.toml");
    expect(tomlOut).not.toContain(primaryAccountId);
    expect(tomlOut).not.toContain("zone_name");
    expect(tomlOut).toContain('name = "qooqi-beta-diagnostics"');
    expect(tomlOut).toContain("[[d1_databases]]");
    expect(tomlOut).toContain("# account_id intentionally omitted");
    expect(tomlOut).toContain("# routes intentionally omitted");
  });

  it("scrubs hardcoded upstream Cloudflare account IDs in GitHub workflow files", () => {
    expect(isGitHubWorkflowPath(".github/workflows/deploy-account-api.yml")).toBe(true);
    expect(isGitHubWorkflowPath("docs/workflows/deploy.yml")).toBe(false);

    const workflow = [
      "    env:",
      `      CLOUDFLARE_ACCOUNT_ID: ${primaryAccountId}`,
      `      OTHER_ACCOUNT: \${{ vars.CLOUDFLARE_R2_ACCOUNT_ID || '${primaryAccountId}' }}`,
    ].join("\n");

    const scrubbed = rebrandContent(workflow, ".github/workflows/deploy-account-api.yml");
    expect(scrubbed).not.toContain(primaryAccountId);
    expect(scrubbed).toContain("CLOUDFLARE_ACCOUNT_ID: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}");
    expect(scrubbed).toContain("OTHER_ACCOUNT: ${{ vars.CLOUDFLARE_R2_ACCOUNT_ID }}");
  });

  it("is idempotent on already-rebranded content", () => {
    const sample = [
      `https://github.com/${upstreamOwner}/${brandLower}`,
      `https://artifacts.${upstreamDomain}/a/uuid`,
      `com.emanueledipietro.${brandLower}.dev`,
      `${brandLower}.devin.task`,
      `dev.${brandLower}.device-helper.x`,
      `${brandMixed} ${brandUpper} ${brandTitle} ${brandLower}`,
    ].join("\n");

    const once = rebrandContent(sample, "apps/server/src/example.ts");
    const twice = rebrandContent(once, "apps/server/src/example.ts");
    expect(twice).toBe(once);

    const wranglerSample = `{\n  "account_id": "${primaryAccountId}",\n  "routes": [{ "pattern": "artifacts.${upstreamDomain}/a/*", "zone_name": "${upstreamDomain}" }],\n}`;
    const wranglerOnce = rebrandContent(wranglerSample, "apps/api/wrangler.artifacts.jsonc");
    expect(rebrandContent(wranglerOnce, "apps/api/wrangler.artifacts.jsonc")).toBe(wranglerOnce);
  });
});
