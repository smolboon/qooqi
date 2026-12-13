// FILE: rebrandRules.ts
// Purpose: Deterministic one-way rebrand rules transforming upstream Synara files into Qooqi.
// Layer: Sync tooling

export const REBRAND_CODEMOD_VERSION = 2;

export const UPSTREAM_CLOUDFLARE_ACCOUNT_IDS = [
  "56e5b3e566be2fc8ade9b7d0eadf5e35",
  "9f9caeb268766deda99bc580c775d50c",
] as const;

export const UPSTREAM_CLOUDFLARE_D1_DATABASE_IDS = [
  "642c0f74-6a06-4433-ac72-728bd6d0ed39",
] as const;

const UPSTREAM_ACCOUNT_ID_ALT = UPSTREAM_CLOUDFLARE_ACCOUNT_IDS.join("|");
const UPSTREAM_D1_DATABASE_ID_ALT = UPSTREAM_CLOUDFLARE_D1_DATABASE_IDS.join("|");

interface ReplacementRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

/**
 * Ordered mechanical codemod rules reproducing Qooqi's fork identity.
 * Order is load-bearing: repo slugs, domains, bundle IDs, and `.dev`-avoidance
 * rules must run before the general case-preserving brand replacements.
 */
const CONTENT_RULES: readonly ReplacementRule[] = [
  // 1) GitHub repo slugs (most specific first)
  {
    pattern: /Emanuele-web04\/synara-beta-diagnostics/g,
    replacement: "smolboon/qooqi-beta-diagnostics",
  },
  {
    pattern: /Emanuele-web04\/SynaraIOS/g,
    replacement: "smolboon/qooqi-ios",
  },
  {
    pattern: /Emanuele-web04\/[Ss]ynara/g,
    replacement: "smolboon/qooqi",
  },

  // 2) Upstream domains -> apex qooqi.si
  {
    pattern:
      /https?:\/\/(?:www|api|downloads|profiles|analytics|ingest|diagnostics|accounts|artifacts)\.trysynara\.com/g,
    replacement: "https://qooqi.si",
  },
  {
    pattern: /https?:\/\/trysynara\.com/g,
    replacement: "https://qooqi.si",
  },
  {
    pattern:
      /(?:www|api|downloads|profiles|analytics|ingest|diagnostics|accounts|artifacts)\.trysynara\.com/g,
    replacement: "qooqi.si",
  },
  {
    pattern: /trysynara\.com/g,
    replacement: "qooqi.si",
  },
  {
    pattern:
      /https?:\/\/[a-z0-9.-]*synara[a-z0-9.-]*\.(?:workers\.dev|cloudflareaccess\.com|vrbty\.dev)/g,
    replacement: "https://qooqi.si",
  },
  {
    pattern: /[a-z0-9.-]*synara[a-z0-9.-]*\.(?:workers\.dev|cloudflareaccess\.com|vrbty\.dev)/g,
    replacement: "qooqi.si",
  },
  {
    pattern: /relay\.synara\.dev/g,
    replacement: "qooqi.si",
  },

  // 3) Bundle / signing IDs & qooqi.dev-avoidance rules (most specific first)
  {
    pattern: /com\.emanueledipietro\.synara\.dev(?![a-zA-Z0-9_-])/g,
    replacement: "si.qooqi.app.source",
  },
  {
    pattern: /com\.emanueledipietro\.synara/g,
    replacement: "si.qooqi.app",
  },
  {
    pattern: /com\.emanueledipietro\.SynaraIOS/g,
    replacement: "si.qooqi.ios",
  },
  {
    pattern: /synara\.devin\./g,
    replacement: "qooqi-devin.",
  },
  {
    pattern: /dev\.synara\.device-helper\./g,
    replacement: "dev.qooqi.helper.",
  },

  // 4) Mixed-case test literal
  {
    pattern: /sYnArA/g,
    replacement: "qOoQi",
  },

  // 5) Case-preserving brand replacement
  {
    pattern: /SYNARA/g,
    replacement: "QOOQI",
  },
  {
    pattern: /Synara/g,
    replacement: "Qooqi",
  },
  {
    pattern: /synara/g,
    replacement: "qooqi",
  },
];

/**
 * Targeted user-facing subscription tier phrases (`Alto` -> `Qooqi Pro`).
 * Intentionally phrase-scoped so internal identifiers (`startAltoLiveSync`,
 * `ALTO_ACCESS_ERROR_CODES`, `requireAlto`, `MatesAltoGate`,
 * `account_upgradeToAlto`, `isGreaterThanOrEqualTo`) are never altered.
 */
const ALTO_PHRASE_RULES: readonly ReplacementRule[] = [
  {
    pattern: /(?:Synara|Qooqi) Alto \(Pro\)/g,
    replacement: "Qooqi Pro",
  },
  {
    pattern: /(?:Synara|Qooqi) Alto\b/g,
    replacement: "Qooqi Pro",
  },
  {
    pattern: /\b([Uu]pgrade to) Alto \(Pro\)/g,
    replacement: "$1 Qooqi Pro",
  },
  {
    pattern: /\b([Uu]pgrade to) Alto\b/g,
    replacement: "$1 Qooqi Pro",
  },
  {
    pattern: /\bAn Alto(?: \(Pro\))? subscription\b/g,
    replacement: "A Qooqi Pro subscription",
  },
  {
    pattern: /\ban Alto(?: \(Pro\))? subscription\b/g,
    replacement: "a Qooqi Pro subscription",
  },
  {
    pattern: /\b([Aa]n active) Alto(?: \(Pro\))?(?![A-Za-z0-9_])/g,
    replacement: "$1 Qooqi Pro",
  },
  {
    pattern: /\b([Rr]equires?) Alto(?: \(Pro\))?(?![A-Za-z0-9_])/g,
    replacement: "$1 Qooqi Pro",
  },
  {
    pattern: /\b([Ww]ith(?:out)?) Alto(?: \(Pro\))?(?![A-Za-z0-9_])/g,
    replacement: "$1 Qooqi Pro",
  },
  {
    pattern: /\bAlto subscribers\b/g,
    replacement: "Qooqi Pro subscribers",
  },
  {
    pattern: /\bAlto (plans?)\b/g,
    replacement: "Qooqi Pro $1",
  },
  {
    pattern: /\bAlto access\b/g,
    replacement: "Qooqi Pro access",
  },
  {
    pattern: /\bAlto \(Pro\)/g,
    replacement: "Qooqi Pro",
  },
];

const MATE_OR_BOT_REPLACEMENTS: Readonly<Record<string, string>> = {
  SynMate: "QooMate",
  synMate: "qooMate",
  synmate: "qoomate",
  SYNMATE: "QOOMATE",
  SynBot: "QooBot",
  synBot: "qooBot",
  synbot: "qoobot",
  SYNBOT: "QOOBOT",
};

const MATE_OR_BOT_TOKEN_ALT = "SynMate|synMate|synmate|SYNMATE|SynBot|synBot|synbot|SYNBOT";
const GENERAL_MATE_OR_BOT_RE = new RegExp(`(${MATE_OR_BOT_TOKEN_ALT})`, "g");
const MIGRATION_REGISTRY_MATE_OR_BOT_RE = new RegExp(
  `(?:148_SynMate|149_SynMateMessageState|150_SynMateApprovalRules|"(?:SynMate|SynMateMessageState|SynMateApprovalRules)")|(${MATE_OR_BOT_TOKEN_ALT})`,
  "g",
);
const WIRE_MATES_CAPABILITY_RE = new RegExp(`mates\\.synmate|(${MATE_OR_BOT_TOKEN_ALT})`, "g");

const JSON_VALUE_STRING_RE = /(:\s*")((?:\\.|[^"\\])*)(")/g;

const PATH_RULES: readonly ReplacementRule[] = [
  { pattern: /SYNARA/g, replacement: "QOOQI" },
  { pattern: /Synara/g, replacement: "Qooqi" },
  { pattern: /synara/g, replacement: "qooqi" },
];

const WRANGLER_JSONC_ACCOUNT_ID = new RegExp(
  `^([ \\t]*)"account_id"\\s*:\\s*"(?:${UPSTREAM_ACCOUNT_ID_ALT})"\\s*,?[ \\t]*$`,
  "gm",
);
const WRANGLER_JSONC_DATABASE_ID = new RegExp(
  `^([ \\t]*)"database_id"\\s*:\\s*"(?:${UPSTREAM_D1_DATABASE_ID_ALT})"\\s*,?[ \\t]*$`,
  "gm",
);
const WRANGLER_JSONC_ROUTES = /^([ \t]*)"routes"\s*:\s*\[[^\]]*\][ \t]*,?[ \t]*$/gm;

const WRANGLER_TOML_ACCOUNT_ID = new RegExp(
  `^([ \\t]*)account_id\\s*=\\s*"(?:${UPSTREAM_ACCOUNT_ID_ALT})"[ \\t]*$`,
  "gm",
);
const WRANGLER_TOML_DATABASE_ID = new RegExp(
  `^([ \\t]*)database_id\\s*=\\s*"(?:${UPSTREAM_D1_DATABASE_ID_ALT})"[ \\t]*$`,
  "gm",
);
const WRANGLER_TOML_INLINE_ROUTES = /^([ \t]*)routes\s*=\s*\[[^\]]*\][ \t]*$/gm;
const WRANGLER_TOML_TABLE_ROUTES =
  /^([ \t]*)\[\[routes\]\][ \t]*\r?\n(?:(?![ \t]*\[)[^\r\n]*(?:\r?\n|$))*/gm;

const WORKFLOW_LITERAL_ACCOUNT_ID = new RegExp(
  `^([ \\t]*([A-Z0-9_]+)\\s*:\\s*)(?:["']?)(?:${UPSTREAM_ACCOUNT_ID_ALT})(?:["']?)[ \\t]*$`,
  "gm",
);
const WORKFLOW_FALLBACK_ACCOUNT_ID = new RegExp(
  `\\$\\{\\{\\s*(vars\\.[A-Z0-9_]+)\\s*\\|\\|\\s*["'](?:${UPSTREAM_ACCOUNT_ID_ALT})["']\\s*\\}\\}`,
  "g",
);
const WORKFLOW_ANY_UPSTREAM_ACCOUNT_ID = new RegExp(`(?:${UPSTREAM_ACCOUNT_ID_ALT})`, "gi");

const UPSTREAM_ROUTE_TARGET_PATTERN = /(?:trysynara\.com|qooqi\.si|vrbty\.dev)/i;

function normalizePosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

export function isWranglerConfigPath(filePath: string): boolean {
  const normalized = normalizePosixPath(filePath);
  const baseName = normalized.slice(normalized.lastIndexOf("/") + 1);
  return /^wrangler.*\.(?:jsonc|toml)$/i.test(baseName);
}

export function isGitHubWorkflowPath(filePath: string): boolean {
  const normalized = normalizePosixPath(filePath);
  return /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(normalized);
}

export function isFrozenSynMateMigrationPath(filePath: string): boolean {
  const normalized = normalizePosixPath(filePath);
  return /^apps\/server\/src\/persistence\/Migrations\/(?:148_SynMate|149_SynMate|150_SynMate)/.test(
    normalized,
  );
}

export function isMigrationRegistryPath(filePath: string): boolean {
  const normalized = normalizePosixPath(filePath);
  return (
    normalized === "apps/server/src/persistence/Migrations.ts" ||
    normalized === "apps/server/src/persistence/Migrations.test.ts"
  );
}

export function isWireMatesCapabilityPath(filePath: string): boolean {
  const normalized = normalizePosixPath(filePath);
  return (
    normalized === "packages/contracts/src/wsCompatibility.ts" ||
    normalized === "e2e-scenarios/mates/old-host-proxy.ts"
  );
}

export function isLocaleJsonPath(filePath: string): boolean {
  const normalized = normalizePosixPath(filePath);
  return /^packages\/shared\/src\/locales\/.+\.json$/i.test(normalized);
}

export function isPathSensitiveRebrandTarget(filePath: string): boolean {
  return (
    isWranglerConfigPath(filePath) ||
    isGitHubWorkflowPath(filePath) ||
    isFrozenSynMateMigrationPath(filePath) ||
    isMigrationRegistryPath(filePath) ||
    isWireMatesCapabilityPath(filePath) ||
    isLocaleJsonPath(filePath)
  );
}

function replaceMateAndBotTokens(content: string, filePath: string): string {
  if (isFrozenSynMateMigrationPath(filePath)) {
    return content;
  }
  const replacer = (match: string, token: string | undefined): string =>
    token ? (MATE_OR_BOT_REPLACEMENTS[token] ?? match) : match;
  if (isMigrationRegistryPath(filePath)) {
    return content.replace(MIGRATION_REGISTRY_MATE_OR_BOT_RE, replacer);
  }
  if (isWireMatesCapabilityPath(filePath)) {
    return content.replace(WIRE_MATES_CAPABILITY_RE, replacer);
  }
  return content.replace(GENERAL_MATE_OR_BOT_RE, replacer);
}

function rebrandAltoPhrases(content: string, filePath: string): string {
  if (isFrozenSynMateMigrationPath(filePath)) {
    return content;
  }
  let result = content;
  for (const rule of ALTO_PHRASE_RULES) {
    result = result.replace(rule.pattern, rule.replacement);
  }
  if (isLocaleJsonPath(filePath)) {
    result = result.replace(
      JSON_VALUE_STRING_RE,
      (_match, prefix: string, value: string, suffix: string) => {
        const translated = value
          .replace(/\bAn Alto\b/g, "A Qooqi Pro")
          .replace(/\ban Alto\b/g, "a Qooqi Pro")
          .replace(/(?<!\{\{)\bAlto\b(?!\}\})/g, "Qooqi Pro");
        return `${prefix}${translated}${suffix}`;
      },
    );
  }
  return result;
}

function scrubWranglerConfig(content: string, filePath: string): string {
  const normalized = normalizePosixPath(filePath).toLowerCase();
  if (normalized.endsWith(".jsonc")) {
    let scrubbed = content.replace(
      WRANGLER_JSONC_ACCOUNT_ID,
      "$1// account_id intentionally omitted so this config cannot target upstream hosting.",
    );
    scrubbed = scrubbed.replace(
      WRANGLER_JSONC_DATABASE_ID,
      "$1// database_id intentionally omitted so this config cannot target upstream hosting.",
    );
    scrubbed = scrubbed.replace(WRANGLER_JSONC_ROUTES, (match, indent: string) =>
      UPSTREAM_ROUTE_TARGET_PATTERN.test(match)
        ? `${indent}// routes intentionally omitted so this config cannot target upstream Cloudflare zones.`
        : match,
    );
    return scrubbed;
  }

  if (normalized.endsWith(".toml")) {
    let scrubbed = content.replace(
      WRANGLER_TOML_ACCOUNT_ID,
      "$1# account_id intentionally omitted so this config cannot target upstream hosting.",
    );
    scrubbed = scrubbed.replace(
      WRANGLER_TOML_DATABASE_ID,
      "$1# database_id intentionally omitted so this config cannot target upstream hosting.",
    );
    scrubbed = scrubbed.replace(WRANGLER_TOML_INLINE_ROUTES, (match, indent: string) =>
      UPSTREAM_ROUTE_TARGET_PATTERN.test(match)
        ? `${indent}# routes intentionally omitted so this config cannot target upstream Cloudflare zones.`
        : match,
    );
    scrubbed = scrubbed.replace(WRANGLER_TOML_TABLE_ROUTES, (match, indent: string) => {
      if (!UPSTREAM_ROUTE_TARGET_PATTERN.test(match)) return match;
      const trailingNewline = match.endsWith("\n") ? "\n" : "";
      return `${indent}# routes intentionally omitted so this config cannot target upstream Cloudflare zones.${trailingNewline}`;
    });
    return scrubbed;
  }

  return content;
}

function scrubGitHubWorkflow(content: string): string {
  return content
    .replace(WORKFLOW_LITERAL_ACCOUNT_ID, "$1${{ vars.$2 }}")
    .replace(WORKFLOW_FALLBACK_ACCOUNT_ID, "${{ $1 }}")
    .replace(WORKFLOW_ANY_UPSTREAM_ACCOUNT_ID, "${{ vars.CLOUDFLARE_ACCOUNT_ID }}");
}

/**
 * Rebrands a relative repository path from upstream Synara naming to Qooqi.
 */
export function rebrandPath(filePath: string): string {
  let result = filePath;
  for (const rule of PATH_RULES) {
    result = result.replace(rule.pattern, rule.replacement);
  }
  return result;
}

/**
 * Rebrands UTF-8 file contents from upstream Synara naming to Qooqi,
 * including bundle IDs, QooMate/QooBot, user-facing Qooqi Pro copy, and
 * Wrangler/workflow safety scrubbing for upstream hosting identifiers.
 */
export function rebrandContent(content: string, filePath: string): string {
  let result = content;
  for (const rule of CONTENT_RULES) {
    result = result.replace(rule.pattern, rule.replacement);
  }
  result = replaceMateAndBotTokens(result, filePath);
  result = rebrandAltoPhrases(result, filePath);
  if (isWranglerConfigPath(filePath)) {
    result = scrubWranglerConfig(result, filePath);
  } else if (isGitHubWorkflowPath(filePath)) {
    result = scrubGitHubWorkflow(result);
  }
  return result;
}
