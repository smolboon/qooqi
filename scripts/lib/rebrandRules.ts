// FILE: rebrandRules.ts
// Purpose: Deterministic one-way rebrand rules transforming upstream Synara files into Qooqi.
// Layer: Sync tooling

export const REBRAND_CODEMOD_VERSION = 1;

export const UPSTREAM_CLOUDFLARE_ACCOUNT_IDS = [
  "56e5b3e566be2fc8ade9b7d0eadf5e35",
  "9f9caeb268766deda99bc580c775d50c",
] as const;

const UPSTREAM_ACCOUNT_ID_ALT = UPSTREAM_CLOUDFLARE_ACCOUNT_IDS.join("|");

interface ReplacementRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

/**
 * Ordered mechanical codemod rules reproducing Qooqi's fork identity.
 * Order is load-bearing: repo slugs, domains, and `.dev`-avoidance rules must
 * run before the general case-preserving brand replacements.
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

  // 3) qooqi.dev-avoidance rules
  {
    pattern: /com\.emanueledipietro\.synara\.dev/g,
    replacement: "com.emanueledipietro.qooqi.source",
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

const PATH_RULES: readonly ReplacementRule[] = [
  { pattern: /SYNARA/g, replacement: "QOOQI" },
  { pattern: /Synara/g, replacement: "Qooqi" },
  { pattern: /synara/g, replacement: "qooqi" },
];

const WRANGLER_JSONC_ACCOUNT_ID = new RegExp(
  `^([ \\t]*)"account_id"\\s*:\\s*"(?:${UPSTREAM_ACCOUNT_ID_ALT})"\\s*,?[ \\t]*$`,
  "gm",
);
const WRANGLER_JSONC_ROUTES = /^([ \t]*)"routes"\s*:\s*\[[^\]]*\][ \t]*,?[ \t]*$/gm;

const WRANGLER_TOML_ACCOUNT_ID = new RegExp(
  `^([ \\t]*)account_id\\s*=\\s*"(?:${UPSTREAM_ACCOUNT_ID_ALT})"[ \\t]*$`,
  "gm",
);
const WRANGLER_TOML_INLINE_ROUTES = /^([ \t]*)routes\s*=\s*\[[^\]]*\][ \t]*$/gm;
const WRANGLER_TOML_TABLE_ROUTES =
  /^([ \t]*)\[\[routes\]\][ \t]*\r?\n(?:(?![ \t]*\[)[^\r\n]*(?:\r?\n|$))*/gm;

const WORKFLOW_LITERAL_ACCOUNT_ID = new RegExp(
  `^([ \\t]*CLOUDFLARE_ACCOUNT_ID\\s*:\\s*)(?:["']?)(?:${UPSTREAM_ACCOUNT_ID_ALT})(?:["']?)[ \\t]*$`,
  "gm",
);
const WORKFLOW_FALLBACK_ACCOUNT_ID = new RegExp(
  `\\$\\{\\{\\s*(vars\\.[A-Z0-9_]+)\\s*\\|\\|\\s*'(?:${UPSTREAM_ACCOUNT_ID_ALT})'\\s*\\}\\}`,
  "g",
);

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

function scrubWranglerConfig(content: string, filePath: string): string {
  const normalized = normalizePosixPath(filePath).toLowerCase();
  if (normalized.endsWith(".jsonc")) {
    let scrubbed = content.replace(
      WRANGLER_JSONC_ACCOUNT_ID,
      "$1// account_id intentionally omitted so this config cannot target upstream hosting.",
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
    .replace(WORKFLOW_LITERAL_ACCOUNT_ID, "$1${{ vars.CLOUDFLARE_ACCOUNT_ID }}")
    .replace(WORKFLOW_FALLBACK_ACCOUNT_ID, "${{ $1 }}");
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
 * including Wrangler/workflow safety scrubbing for upstream hosting identifiers.
 */
export function rebrandContent(content: string, filePath: string): string {
  let result = content;
  for (const rule of CONTENT_RULES) {
    result = result.replace(rule.pattern, rule.replacement);
  }
  if (isWranglerConfigPath(filePath)) {
    result = scrubWranglerConfig(result, filePath);
  } else if (isGitHubWorkflowPath(filePath)) {
    result = scrubGitHubWorkflow(result);
  }
  return result;
}
