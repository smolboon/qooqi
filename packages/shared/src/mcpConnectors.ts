// FILE: mcpConnectors.ts
// Purpose: The Connectors catalog plus the URL, auth-header, env-var, and server-name rules shared by server and web.
// Layer: Shared runtime utility
// Exports: MCP_CONNECTOR_CATEGORIES, MCP_CONNECTOR_PRESETS, findMcpConnectorPreset,
//   MCP_CONNECTOR_CATALOG, MCP_CONNECTOR_CATALOG_CATEGORIES, findMcpConnectorCatalogEntry,
//   findMcpConnectorCatalogEntryByUrl, validateMcpConnectorHeaderName, validateMcpConnectorHeaderValue,
//   validateMcpConnectorEnvVarName, validateMcpConnectorCatalogDocument,
//   normalizeMcpConnectorUrl, defaultMcpConnectorName, mcpConnectorSlug, mcpConnectorServerName

import type {
  McpConnectorCatalogCategory,
  McpConnectorCatalogDocument,
  McpConnectorCatalogEntry,
} from "@qooqi/contracts";

import bundledCatalogJson from "./mcpConnectors.catalog.json" with { type: "json" };

/** Qooqi-owned gateway identity, shared with provider diagnostics and config builders. */
export const QOOQI_MCP_SERVER_NAME = "qooqi";
/** Legacy hosted 1-click preset shelves, in display order. */
export const MCP_CONNECTOR_CATEGORIES = ["popular", "developer", "productivity"] as const;
export type McpConnectorCategory = (typeof MCP_CONNECTOR_CATEGORIES)[number];

/** Full curated catalog categories, in display order. */
export const MCP_CONNECTOR_CATALOG_CATEGORIES = [
  "popular",
  "developer",
  "productivity",
  "data",
  "communication",
  "design",
  "search",
  "automation",
] as const satisfies readonly McpConnectorCatalogCategory[];

export interface McpConnectorPreset {
  /** Stable catalog key; also the slug of the provider-facing server name. */
  readonly id: string;
  readonly name: string;
  readonly category: McpConnectorCategory;
  readonly description: string;
  /** The vendor's hosted Streamable HTTP endpoint, in normalized form (see below). */
  readonly url: string;
  /** The vendor's own page about this MCP server. */
  readonly docsUrl: string;
  /**
   * The server registers no clients itself, so the user brings their own
   * OAuth app (client ID and secret), created at `appSetupUrl`.
   */
  readonly requiresOwnApp?: boolean;
  readonly appSetupUrl?: string;
}

/**
 * Hosted MCP servers that work with one click: each accepts an anonymous
 * client through OAuth dynamic client registration or needs no sign-in.
 * Vercel documents an allowlist of reviewed clients but admitted Qooqi end to
 * end (2026-10-14); until it reviews Qooqi, its consent page says "An MCP client".
 * Slack registers no clients, so its preset asks for the user's own Slack app.
 * Vendors that refuse registration outright (Figma) or need an app Qooqi has
 * not registered (GitHub, Asana) are absent; a custom URL can still use the
 * user's own app.
 */
export const MCP_CONNECTOR_PRESETS = [
  {
    id: "supabase",
    name: "Supabase",
    category: "popular",
    description: "Query Postgres, manage projects, and deploy Edge Functions.",
    url: "https://mcp.supabase.com/mcp",
    docsUrl: "https://supabase.com/docs/guides/ai-tools/mcp",
  },
  {
    id: "vercel",
    name: "Vercel",
    category: "popular",
    description: "Manage projects and deployments, and read deployment logs.",
    url: "https://mcp.vercel.com/",
    docsUrl: "https://vercel.com/docs/agent-resources/vercel-mcp",
  },
  {
    id: "workos",
    name: "WorkOS",
    category: "developer",
    description: "Manage users, organizations, SSO, and AuthKit in your dashboard.",
    url: "https://mcp.workos.com/mcp",
    docsUrl: "https://workos.com/docs/mcp",
  },
  {
    id: "convex",
    name: "Convex",
    category: "developer",
    // The hosted server only guides setup; deployment tools use a separate local connector.
    description: "Start Convex apps and get setup and scaling guidance.",
    url: "https://mcp.convex.dev/mcp",
    docsUrl: "https://docs.convex.dev/ai/overview",
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    category: "developer",
    description: "Build with Workers, KV, R2, and D1 on your account.",
    url: "https://bindings.mcp.cloudflare.com/mcp",
    docsUrl:
      "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/",
  },
  {
    id: "slack",
    name: "Slack",
    category: "popular",
    description: "Search, read, and post in your workspace. Needs your own Slack app.",
    url: "https://mcp.slack.com/mcp",
    docsUrl: "https://docs.slack.dev/ai/slack-mcp-server/",
    requiresOwnApp: true,
    appSetupUrl: "https://api.slack.com/apps",
  },
  {
    id: "linear",
    name: "Linear",
    category: "popular",
    description: "Find, create, and update issues, projects, and comments.",
    url: "https://mcp.linear.app/mcp",
    docsUrl: "https://linear.app/docs/mcp",
  },
  {
    id: "notion",
    name: "Notion",
    category: "popular",
    description: "Search, read, and edit pages and databases.",
    url: "https://mcp.notion.com/mcp",
    docsUrl: "https://developers.notion.com/guides/mcp/overview",
  },
  {
    id: "sentry",
    name: "Sentry",
    category: "developer",
    description: "Investigate errors, issues, and releases.",
    url: "https://mcp.sentry.dev/mcp",
    docsUrl: "https://mcp.sentry.dev/",
  },
  {
    id: "stripe",
    name: "Stripe",
    category: "popular",
    description: "Work with customers, payments, and Stripe docs.",
    url: "https://mcp.stripe.com/",
    docsUrl: "https://docs.stripe.com/mcp",
  },
  {
    id: "neon",
    name: "Neon",
    category: "developer",
    description: "Manage serverless Postgres projects and branches.",
    url: "https://mcp.neon.tech/mcp",
    docsUrl: "https://neon.com/docs/ai/neon-mcp-server",
  },
  {
    id: "atlassian",
    name: "Atlassian",
    category: "productivity",
    description: "Work with Jira issues and Confluence pages.",
    url: "https://mcp.atlassian.com/v1/mcp",
    docsUrl: "https://www.atlassian.com/platform/rovo-mcp",
  },
  {
    id: "todoist",
    name: "Todoist",
    category: "productivity",
    description: "Find, add, and complete tasks and projects.",
    url: "https://ai.todoist.net/mcp",
    docsUrl: "https://github.com/Doist/todoist-mcp",
  },
  {
    id: "posthog",
    name: "PostHog",
    category: "developer",
    description: "Query product analytics, feature flags, and errors.",
    url: "https://mcp.posthog.com/mcp",
    docsUrl: "https://posthog.com/docs/model-context-protocol",
  },
  {
    id: "netlify",
    name: "Netlify",
    category: "developer",
    description: "Create, deploy, and manage Netlify sites.",
    url: "https://netlify-mcp.netlify.app/mcp",
    docsUrl:
      "https://docs.netlify.com/build/build-with-ai/agent-setup-guides/agent-setup-overview/",
  },
  {
    id: "railway",
    name: "Railway",
    category: "developer",
    description: "Deploy and manage Railway projects and services.",
    url: "https://mcp.railway.com/",
    docsUrl: "https://docs.railway.com/ai/mcp-server",
  },
  {
    id: "prisma",
    name: "Prisma",
    category: "developer",
    description: "Manage Prisma Postgres databases and backups.",
    url: "https://mcp.prisma.io/mcp",
    docsUrl: "https://www.prisma.io/docs/ai/tools/mcp-server",
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    category: "developer",
    description: "Search models, datasets, Spaces, and papers.",
    url: "https://huggingface.co/mcp",
    docsUrl: "https://huggingface.co/docs/hub/agents-mcp",
  },
] as const satisfies readonly McpConnectorPreset[];

export type McpConnectorPresetId = (typeof MCP_CONNECTOR_PRESETS)[number]["id"];

const MCP_CONNECTOR_PRESETS_BY_ID: ReadonlyMap<string, McpConnectorPreset> = new Map(
  MCP_CONNECTOR_PRESETS.map((preset) => [preset.id, preset]),
);

export function findMcpConnectorPreset(id: string): McpConnectorPreset | undefined {
  return MCP_CONNECTOR_PRESETS_BY_ID.get(id);
}

export const MCP_CONNECTOR_MAX_URL_LENGTH = 2048;
export const MCP_CONNECTOR_MAX_NAME_LENGTH = 60;
const MAX_SLUG_LENGTH = 24;

/**
 * Provider-facing server names end with this suffix so a connector never
 * shares a name with a server the user configured in Codex or Claude
 * directly: Codex deep-merges same-named tables into one invalid entry.
 */
export const MCP_CONNECTOR_SERVER_NAME_SUFFIX = "_connector";

export type McpConnectorUrlReasonCode =
  | "required"
  | "too-long"
  | "invalid"
  | "https-required"
  | "credentials"
  | "public-host";

export type McpConnectorUrlResult =
  | { readonly ok: true; readonly url: string }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly reasonCode?: McpConnectorUrlReasonCode;
    };

/** URL.hostname is canonicalized by URL (including IPv4 shorthand and IPv6). */
export function isMcpLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" || hostname === "[::1]" || /^127(?:\.(?:\d{1,3})){3}$/u.test(hostname)
  );
}

/** Public HTTPS or loopback HTTP without credentials; drops any fragment. */
export function normalizeMcpConnectorUrl(raw: string): McpConnectorUrlResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "Enter the server URL.", reasonCode: "required" };
  if (trimmed.length > MCP_CONNECTOR_MAX_URL_LENGTH) {
    return { ok: false, reason: "The URL is too long.", reasonCode: "too-long" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      reason: "Enter a full URL, like https://mcp.example.com/mcp.",
      reasonCode: "invalid",
    };
  }
  const local = parsed.protocol === "http:" && isMcpLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== "https:" && !local) {
    return {
      ok: false,
      reason:
        "Use https:// for public servers. HTTP is allowed only for loopback hosts (localhost, 127.0.0.0/8, or ::1).",
      reasonCode: "https-required",
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "Remove the user name or password from the URL.",
      reasonCode: "credentials",
    };
  }
  if (!local && !parsed.hostname.includes(".")) {
    return { ok: false, reason: "Use the server's public address.", reasonCode: "public-host" };
  }
  parsed.hash = "";
  return { ok: true, url: parsed.href };
}

/** A readable default name for a custom server: its host without `mcp.`/`api.`/`www.`. */
export function defaultMcpConnectorName(url: string): string {
  const host = new URL(url).hostname.replace(/^(?:mcp|api|www)\./u, "");
  return host.slice(0, MCP_CONNECTOR_MAX_NAME_LENGTH);
}

const CANONICAL_SLUG_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/**
 * Lowercase letters, digits, and single underscores, starting with a letter.
 * Names that could pass for Qooqi's own server (`qooqi…`) get a prefix,
 * because tool policy treats `qooqi` tools as trusted.
 */
export function mcpConnectorSlug(name: string): string {
  if (
    name.length > 0 &&
    name.length <= MAX_SLUG_LENGTH &&
    CANONICAL_SLUG_PATTERN.test(name) &&
    !name.startsWith("qooqi")
  ) {
    return name;
  }
  let slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  if (!/^[a-z]/u.test(slug)) slug = `mcp_${slug}`.replace(/_+$/u, "");
  if (slug.startsWith("qooqi")) slug = `custom_${slug}`;
  return slug.slice(0, MAX_SLUG_LENGTH).replace(/_+$/u, "");
}

/** The MCP server name providers see, e.g. `supabase_connector`. */
export function mcpConnectorServerName(slug: string): string {
  return `${slug}${MCP_CONNECTOR_SERVER_NAME_SUFFIX}`;
}

/** `@` mentions of a connector reference `connector://<serverName>`. */
export const MCP_CONNECTOR_MENTION_PATH_PREFIX = "connector://";

export function mcpConnectorMentionPath(serverName: string): string {
  return `${MCP_CONNECTOR_MENTION_PATH_PREFIX}${serverName}`;
}

export function isMcpConnectorMentionPath(path: string): boolean {
  return path.startsWith(MCP_CONNECTOR_MENTION_PATH_PREFIX);
}

/** The provider-facing server name, or null for anything that is not a valid one. */
export function serverNameFromMcpConnectorMentionPath(path: string): string | null {
  if (!isMcpConnectorMentionPath(path)) return null;
  const serverName = path.slice(MCP_CONNECTOR_MENTION_PATH_PREFIX.length);
  return /^[a-z][a-z0-9_]*$/u.test(serverName) ? serverName : null;
}

/**
 * Providers whose sessions receive connector servers. ACP agents (including
 * Antigravity's `agy acp`) negotiate HTTP or use Qooqi's stdio proxy; Pi and
 * Devin receive none.
 */
export const MCP_CONNECTOR_PROVIDER_IDS = [
  "claudeAgent",
  "codex",
  "opencode",
  "cursor",
  "grok",
  "droid",
  "omp",
  "antigravity",
] as const;
const MCP_CONNECTOR_PROVIDERS = new Set<string>(MCP_CONNECTOR_PROVIDER_IDS);

export function providerSupportsMcpConnectors(provider: string): boolean {
  return MCP_CONNECTOR_PROVIDERS.has(provider);
}

// ---------------------------------------------------------------------------
// API-key header, env-var, and catalog validation helpers
// ---------------------------------------------------------------------------

export const MCP_CONNECTOR_MAX_API_KEY_LENGTH = 8192;
export const MCP_CONNECTOR_MAX_HEADER_PREFIX_LENGTH = 64;

/** HTTP headers that API-key injection must never overwrite or spoof. */
export const MCP_CONNECTOR_FORBIDDEN_HEADER_NAMES: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "forwarded",
  "host",
  "keep-alive",
  "mcp-protocol-version",
  "mcp-session-id",
  "origin",
  "proxy-authenticate",
  "proxy-connection",
  "referer",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

/** Process-control environment variables that `api-key-env` injection must never set. */
export const MCP_CONNECTOR_FORBIDDEN_ENV_VAR_NAMES: ReadonlySet<string> = new Set([
  "BASH_ENV",
  "COMSPEC",
  "DYLD_FALLBACK_FRAMEWORK_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "ENV",
  "HOME",
  "IFS",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_EXTRA_CA_CERTS",
  "NODE_OPTIONS",
  "PATH",
  "PATHEXT",
  "PERL5OPT",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "SHELL",
]);

const HEADER_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,63}$/u;
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const ISO_UTC_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;

export function hasMcpControlChars(value: string): boolean {
  return value.includes("\r") || value.includes("\n") || value.includes("\0");
}

export type McpConnectorValidationResult<T extends string = string> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

/** Validates an HTTP auth header name for `api-key-header` injection. */
export function validateMcpConnectorHeaderName(raw: string): McpConnectorValidationResult {
  const name = raw.trim();
  if (!name) return { ok: false, reason: "Header name is required." };
  if (hasMcpControlChars(raw) || !HEADER_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      reason: "Header name must use ASCII letters, digits, and hyphens starting with a letter.",
    };
  }
  const lower = name.toLowerCase();
  if (MCP_CONNECTOR_FORBIDDEN_HEADER_NAMES.has(lower) || lower.startsWith("x-forwarded-")) {
    return {
      ok: false,
      reason: `Header '${name}' is reserved and cannot be used for API-key authentication.`,
    };
  }
  return { ok: true, value: name };
}

/** Validates an API key and optional prefix before constructing an outbound auth header value. */
export function validateMcpConnectorHeaderValue(
  headerPrefix: string,
  apiKey: string,
): McpConnectorValidationResult {
  if (hasMcpControlChars(headerPrefix) || hasMcpControlChars(apiKey)) {
    return {
      ok: false,
      reason: "API-key header values cannot contain newline or NUL characters.",
    };
  }
  if (headerPrefix.length > MCP_CONNECTOR_MAX_HEADER_PREFIX_LENGTH) {
    return {
      ok: false,
      reason: `Header prefix must be at most ${MCP_CONNECTOR_MAX_HEADER_PREFIX_LENGTH} characters.`,
    };
  }
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    return { ok: false, reason: "API key cannot be empty." };
  }
  if (trimmedKey.length > MCP_CONNECTOR_MAX_API_KEY_LENGTH) {
    return {
      ok: false,
      reason: `API key must be at most ${MCP_CONNECTOR_MAX_API_KEY_LENGTH} characters.`,
    };
  }
  return { ok: true, value: `${headerPrefix}${trimmedKey}` };
}

/** Validates an environment variable name for `api-key-env` injection. */
export function validateMcpConnectorEnvVarName(raw: string): McpConnectorValidationResult {
  if (hasMcpControlChars(raw) || !ENV_VAR_NAME_PATTERN.test(raw)) {
    return {
      ok: false,
      reason: "Environment variable names must match ^[A-Za-z_][A-Za-z0-9_]*$.",
    };
  }
  if (MCP_CONNECTOR_FORBIDDEN_ENV_VAR_NAMES.has(raw.toUpperCase())) {
    return {
      ok: false,
      reason: `Environment variable '${raw}' is reserved and cannot be overridden by a connector.`,
    };
  }
  return { ok: true, value: raw };
}

const CATALOG_SECRET_PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> =
  [
    { label: "private-key-pem", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u },
    { label: "github-token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/u },
    { label: "github-fine-grained-pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u },
    { label: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/u },
    { label: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/u },
    { label: "stripe-live-key", pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/u },
    { label: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/u },
    { label: "openai-key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/u },
    { label: "linear-key", pattern: /\blin_api_[A-Za-z0-9]{20,}\b/u },
    { label: "notion-token", pattern: /\b(?:ntn|secret)_[A-Za-z0-9]{20,}\b/u },
    { label: "bearer-token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}\b/u },
  ];

// Shortest match across CATALOG_SECRET_PATTERNS is `xox[baprs]-` (5) + 12 = 17 chars.
const MIN_CATALOG_SECRET_LENGTH = 17;

/** Returns a rule label if `value` matches a high-confidence live secret pattern, else null. */
export function detectPotentialMcpCatalogSecret(value: string): string | null {
  if (value.length < MIN_CATALOG_SECRET_LENGTH) return null;
  for (const rule of CATALOG_SECRET_PATTERNS) {
    if (rule.pattern.test(value)) return rule.label;
  }
  return null;
}

function isPublicHttpsUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    !parsed.username &&
    !parsed.password &&
    parsed.hostname.includes(".") &&
    !isMcpLoopbackHostname(parsed.hostname)
  );
}

function collectCatalogStrings(entry: McpConnectorCatalogEntry): ReadonlyArray<string> {
  const values: string[] = [entry.id, entry.name, entry.description, entry.docsUrl];
  if (entry.tags) values.push(...entry.tags);
  if (entry.transport.kind === "remote-http") {
    values.push(entry.transport.url);
  } else {
    values.push(entry.transport.command, ...entry.transport.args);
  }
  switch (entry.auth.kind) {
    case "oauth":
      if (entry.auth.appSetupUrl) values.push(entry.auth.appSetupUrl);
      break;
    case "api-key-header":
      values.push(entry.auth.headerName);
      if (entry.auth.headerPrefix !== undefined) values.push(entry.auth.headerPrefix);
      if (entry.auth.keyLabel) values.push(entry.auth.keyLabel);
      if (entry.auth.keySetupUrl) values.push(entry.auth.keySetupUrl);
      break;
    case "api-key-env":
      if (entry.auth.keySetupUrl) values.push(entry.auth.keySetupUrl);
      for (const envVar of entry.auth.envVars) {
        values.push(envVar.name, envVar.label);
        if (envVar.description) values.push(envVar.description);
        if (envVar.placeholder) values.push(envVar.placeholder);
      }
      break;
    case "none":
      break;
  }
  return values;
}

/**
 * Validates semantic invariants of an {@link McpConnectorCatalogDocument} beyond structural
 * schema decoding: unique sorted IDs, slug safety, public HTTPS URLs, vetted stdio commands,
 * header/env-var safety, secret-leak checks, and optional preservation of legacy presets.
 */
export function validateMcpConnectorCatalogDocument(
  document: McpConnectorCatalogDocument,
  options: {
    readonly requireLegacyPresets?: boolean;
    readonly minCount?: number;
  } = {},
): ReadonlyArray<string> {
  const errors: string[] = [];
  if (document.schemaVersion !== 1) {
    errors.push(`Unsupported catalog schemaVersion: ${String(document.schemaVersion)}.`);
  }
  if (
    !ISO_UTC_DATE_TIME_PATTERN.test(document.generatedAt) ||
    Number.isNaN(Date.parse(document.generatedAt))
  ) {
    errors.push(`Invalid generatedAt timestamp '${document.generatedAt}'.`);
  }
  const minCount = options.minCount ?? 1;
  if (document.connectors.length < minCount) {
    errors.push(
      `Catalog must contain at least ${minCount} connectors (found ${document.connectors.length}).`,
    );
  }

  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const byId = new Map<string, McpConnectorCatalogEntry>();
  let previousId: string | null = null;

  for (const entry of document.connectors) {
    if (seenIds.has(entry.id)) {
      errors.push(`Duplicate connector id '${entry.id}'.`);
    }
    seenIds.add(entry.id);
    byId.set(entry.id, entry);

    if (previousId !== null && previousId >= entry.id) {
      errors.push(
        `Connectors must be sorted in ascending ASCII id order ('${previousId}' >= '${entry.id}').`,
      );
    }
    previousId = entry.id;

    if (mcpConnectorSlug(entry.id) !== entry.id) {
      errors.push(`Connector id '${entry.id}' is not a valid canonical slug.`);
    }

    if (!isPublicHttpsUrl(entry.docsUrl)) {
      errors.push(`${entry.id}: docsUrl '${entry.docsUrl}' must be a public HTTPS URL.`);
    }

    if (entry.transport.kind === "remote-http") {
      const normalized = normalizeMcpConnectorUrl(entry.transport.url);
      if (
        !normalized.ok ||
        normalized.url !== entry.transport.url ||
        !isPublicHttpsUrl(entry.transport.url)
      ) {
        errors.push(
          `${entry.id}: remote-http url '${entry.transport.url}' must be a normalized public HTTPS URL.`,
        );
      }
      if (seenUrls.has(entry.transport.url)) {
        errors.push(`${entry.id}: duplicate remote-http url '${entry.transport.url}'.`);
      }
      seenUrls.add(entry.transport.url);

      if (entry.auth.kind === "api-key-env") {
        errors.push(`${entry.id}: remote-http connector cannot use 'api-key-env' auth.`);
      }
    } else {
      if (entry.transport.command !== "npx" && entry.transport.command !== "uvx") {
        errors.push(
          `${entry.id}: stdio command '${String(entry.transport.command)}' is not vetted.`,
        );
      }
      if (entry.transport.args.length === 0) {
        errors.push(`${entry.id}: stdio args must not be empty.`);
      }
      for (const arg of entry.transport.args) {
        if (hasMcpControlChars(arg) || /[;&|`$<>]/u.test(arg)) {
          errors.push(
            `${entry.id}: stdio arg '${arg}' contains forbidden control or shell characters.`,
          );
        }
      }
      if (entry.auth.kind === "oauth" || entry.auth.kind === "api-key-header") {
        errors.push(`${entry.id}: stdio connector cannot use '${entry.auth.kind}' auth.`);
      }
    }

    if (entry.auth.kind === "oauth" && entry.auth.appSetupUrl) {
      if (!isPublicHttpsUrl(entry.auth.appSetupUrl)) {
        errors.push(
          `${entry.id}: appSetupUrl '${entry.auth.appSetupUrl}' must be a public HTTPS URL.`,
        );
      }
    }

    if (entry.auth.kind === "api-key-header") {
      const headerCheck = validateMcpConnectorHeaderName(entry.auth.headerName);
      if (!headerCheck.ok) {
        errors.push(`${entry.id}: ${headerCheck.reason}`);
      }
      const prefix = entry.auth.headerPrefix ?? "";
      if (hasMcpControlChars(prefix) || prefix.length > MCP_CONNECTOR_MAX_HEADER_PREFIX_LENGTH) {
        errors.push(`${entry.id}: invalid headerPrefix.`);
      }
      if (entry.auth.keySetupUrl && !isPublicHttpsUrl(entry.auth.keySetupUrl)) {
        errors.push(
          `${entry.id}: keySetupUrl '${entry.auth.keySetupUrl}' must be a public HTTPS URL.`,
        );
      }
    }

    if (entry.auth.kind === "api-key-env") {
      if (entry.auth.keySetupUrl && !isPublicHttpsUrl(entry.auth.keySetupUrl)) {
        errors.push(
          `${entry.id}: keySetupUrl '${entry.auth.keySetupUrl}' must be a public HTTPS URL.`,
        );
      }
      const envNames = new Set<string>();
      for (const envVar of entry.auth.envVars) {
        const nameCheck = validateMcpConnectorEnvVarName(envVar.name);
        if (!nameCheck.ok) {
          errors.push(`${entry.id}: ${nameCheck.reason}`);
        }
        if (envNames.has(envVar.name)) {
          errors.push(`${entry.id}: duplicate env var '${envVar.name}'.`);
        }
        envNames.add(envVar.name);
      }
    }

    for (const text of collectCatalogStrings(entry)) {
      const secretRule = detectPotentialMcpCatalogSecret(text);
      if (secretRule) {
        errors.push(`${entry.id}: field matched potential secret rule '${secretRule}'.`);
      }
    }
  }

  if (options.requireLegacyPresets) {
    for (const preset of MCP_CONNECTOR_PRESETS as readonly McpConnectorPreset[]) {
      const entry = byId.get(preset.id);
      if (!entry) {
        errors.push(`Missing legacy preset '${preset.id}' in catalog.`);
        continue;
      }
      if (entry.name !== preset.name || entry.category !== preset.category) {
        errors.push(`Legacy preset '${preset.id}' drifted in name or category.`);
      }
      if (entry.docsUrl !== preset.docsUrl) {
        errors.push(`Legacy preset '${preset.id}' drifted in docsUrl.`);
      }
      if (entry.transport.kind !== "remote-http" || entry.transport.url !== preset.url) {
        errors.push(`Legacy preset '${preset.id}' drifted in remote-http url.`);
      }
      if (entry.auth.kind !== "oauth") {
        errors.push(`Legacy preset '${preset.id}' must keep oauth auth kind.`);
      } else {
        if ((entry.auth.requiresOwnApp === true) !== (preset.requiresOwnApp === true)) {
          errors.push(`Legacy preset '${preset.id}' drifted in requiresOwnApp.`);
        }
        if ((entry.auth.appSetupUrl ?? undefined) !== (preset.appSetupUrl ?? undefined)) {
          errors.push(`Legacy preset '${preset.id}' drifted in appSetupUrl.`);
        }
      }
    }
  }

  return errors;
}

/** Bundled offline fallback catalog, generated deterministically by `scripts/build-mcp-catalog.ts`. */
export const MCP_CONNECTOR_CATALOG: McpConnectorCatalogDocument =
  bundledCatalogJson as unknown as McpConnectorCatalogDocument;

interface McpConnectorCatalogIndex {
  readonly byId: ReadonlyMap<string, McpConnectorCatalogEntry>;
  readonly byUrl: ReadonlyMap<string, McpConnectorCatalogEntry>;
}

const catalogIndexByConnectors = new WeakMap<
  readonly McpConnectorCatalogEntry[],
  McpConnectorCatalogIndex
>();

function getCatalogIndex(catalog: McpConnectorCatalogDocument): McpConnectorCatalogIndex {
  let index = catalogIndexByConnectors.get(catalog.connectors);
  if (index) return index;
  const byId = new Map<string, McpConnectorCatalogEntry>();
  const byUrl = new Map<string, McpConnectorCatalogEntry>();
  for (const entry of catalog.connectors) {
    if (!byId.has(entry.id)) {
      byId.set(entry.id, entry);
    }
    if (entry.transport.kind === "remote-http" && !byUrl.has(entry.transport.url)) {
      byUrl.set(entry.transport.url, entry);
    }
  }
  index = { byId, byUrl };
  catalogIndexByConnectors.set(catalog.connectors, index);
  return index;
}

export function findMcpConnectorCatalogEntry(
  id: string,
  catalog: McpConnectorCatalogDocument = MCP_CONNECTOR_CATALOG,
): McpConnectorCatalogEntry | undefined {
  return getCatalogIndex(catalog).byId.get(id);
}

export function findMcpConnectorCatalogEntryByUrl(
  url: string,
  catalog: McpConnectorCatalogDocument = MCP_CONNECTOR_CATALOG,
): McpConnectorCatalogEntry | undefined {
  return getCatalogIndex(catalog).byUrl.get(url);
}
