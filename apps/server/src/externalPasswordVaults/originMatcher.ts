// FILE: originMatcher.ts
// Purpose: Pure strict URL/origin and registrable-domain matcher with built-in multi-label
//          public-suffix handling, anti-spoofing checks, and zero external dependencies.
// Layer: Server external password vaults security

import { domainToASCII, domainToUnicode } from "node:url";

import type { ExternalVaultOriginMatchMode } from "@qooqi/contracts";

/**
 * Curated multi-label ICANN ccTLD and multi-tenant private hosting public suffixes.
 * Ensures e.g. `acme.co.uk` never matches `evil.co.uk` and `alice.github.io` never matches
 * `bob.github.io` during registrable-domain (eTLD+1) calculation.
 */
const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // United Kingdom
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "me.uk",
  "net.uk",
  "nhs.uk",
  "police.uk",
  "sch.uk",
  "ltd.uk",
  "plc.uk",
  "mod.uk",
  "parliament.uk",
  // Australia
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "asn.au",
  "id.au",
  "csiro.au",
  // Japan
  "co.jp",
  "ne.jp",
  "or.jp",
  "go.jp",
  "ac.jp",
  "ad.jp",
  "ed.jp",
  "gr.jp",
  "lg.jp",
  // New Zealand
  "co.nz",
  "net.nz",
  "org.nz",
  "govt.nz",
  "ac.nz",
  "school.nz",
  "maori.nz",
  "geek.nz",
  "gen.nz",
  "iwi.nz",
  "kiwi.nz",
  "mil.nz",
  "parliament.nz",
  // Brazil
  "com.br",
  "net.br",
  "org.br",
  "gov.br",
  "edu.br",
  "mil.br",
  "art.br",
  "dev.br",
  "app.br",
  "ind.br",
  "inf.br",
  "jus.br",
  "leg.br",
  // India
  "co.in",
  "net.in",
  "org.in",
  "gov.in",
  "ac.in",
  "edu.in",
  "res.in",
  "gen.in",
  "firm.in",
  "ind.in",
  "nic.in",
  "mil.in",
  // Greater China, Singapore, Korea, Southeast Asia
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "ac.cn",
  "mil.cn",
  "com.hk",
  "org.hk",
  "gov.hk",
  "edu.hk",
  "net.hk",
  "idv.hk",
  "com.tw",
  "org.tw",
  "gov.tw",
  "edu.tw",
  "net.tw",
  "idv.tw",
  "club.tw",
  "ebiz.tw",
  "game.tw",
  "com.sg",
  "org.sg",
  "gov.sg",
  "edu.sg",
  "net.sg",
  "per.sg",
  "co.kr",
  "or.kr",
  "go.kr",
  "ac.kr",
  "ne.kr",
  "re.kr",
  "pe.kr",
  "mil.kr",
  "com.my",
  "net.my",
  "org.my",
  "gov.my",
  "edu.my",
  "mil.my",
  "name.my",
  "co.id",
  "or.id",
  "go.id",
  "ac.id",
  "web.id",
  "my.id",
  "biz.id",
  "sch.id",
  "mil.id",
  "net.id",
  "co.th",
  "or.th",
  "go.th",
  "ac.th",
  "in.th",
  "mi.th",
  "net.th",
  "com.vn",
  "net.vn",
  "org.vn",
  "gov.vn",
  "edu.vn",
  "ac.vn",
  "biz.vn",
  "info.vn",
  "name.vn",
  "pro.vn",
  "com.ph",
  "net.ph",
  "org.ph",
  "gov.ph",
  "edu.ph",
  "mil.ph",
  "ngo.ph",
  // Europe, Middle East, Africa, Latin America
  "co.za",
  "org.za",
  "gov.za",
  "ac.za",
  "net.za",
  "web.za",
  "nom.za",
  "edu.za",
  "mil.za",
  "law.za",
  "co.il",
  "org.il",
  "gov.il",
  "ac.il",
  "net.il",
  "muni.il",
  "idf.il",
  "k12.il",
  "com.tr",
  "net.tr",
  "org.tr",
  "gov.tr",
  "edu.tr",
  "bel.tr",
  "gen.tr",
  "biz.tr",
  "info.tr",
  "av.tr",
  "dr.tr",
  "k12.tr",
  "mil.tr",
  "pol.tr",
  "com.mx",
  "org.mx",
  "gob.mx",
  "edu.mx",
  "net.mx",
  "com.ar",
  "org.ar",
  "gob.ar",
  "gov.ar",
  "edu.ar",
  "net.ar",
  "int.ar",
  "mil.ar",
  "tur.ar",
  "com.co",
  "org.co",
  "gov.co",
  "edu.co",
  "net.co",
  "mil.co",
  "nom.co",
  "com.pe",
  "org.pe",
  "gob.pe",
  "edu.pe",
  "net.pe",
  "mil.pe",
  "nom.pe",
  "com.ua",
  "org.ua",
  "gov.ua",
  "edu.ua",
  "net.ua",
  "in.ua",
  "kiev.ua",
  "kyiv.ua",
  "com.pl",
  "net.pl",
  "org.pl",
  "gov.pl",
  "edu.pl",
  "info.pl",
  "biz.pl",
  "waw.pl",
  "com.es",
  "nom.es",
  "org.es",
  "gob.es",
  "edu.es",
  "com.sa",
  "net.sa",
  "org.sa",
  "gov.sa",
  "edu.sa",
  "med.sa",
  "pub.sa",
  "sch.sa",
  "co.ae",
  "net.ae",
  "org.ae",
  "gov.ae",
  "ac.ae",
  "sch.ae",
  "mil.ae",
  "com.ng",
  "org.ng",
  "gov.ng",
  "edu.ng",
  "net.ng",
  "name.ng",
  "sch.ng",
  "co.ke",
  "or.ke",
  "go.ke",
  "ac.ke",
  "ne.ke",
  "me.ke",
  "sc.ke",
  "info.ke",
  "mobi.ke",
  "com.eg",
  "org.eg",
  "gov.eg",
  "edu.eg",
  "net.eg",
  "sci.eg",
  "mil.eg",
  "eun.eg",
  // Multi-tenant private hosting suffixes (PSL private section)
  "github.io",
  "githubusercontent.com",
  "gitlab.io",
  "bitbucket.io",
  "codeberg.page",
  "pages.dev",
  "workers.dev",
  "r2.dev",
  "vercel.app",
  "now.sh",
  "netlify.app",
  "netlify.com",
  "surge.sh",
  "herokuapp.com",
  "herokudns.com",
  "fly.dev",
  "onrender.com",
  "railway.app",
  "up.railway.app",
  "deno.dev",
  "replit.app",
  "repl.co",
  "web.app",
  "firebaseapp.com",
  "appspot.com",
  "run.app",
  "cloudfunctions.net",
  "googleusercontent.com",
  "azurewebsites.net",
  "azurestaticapps.net",
  "blob.core.windows.net",
  "cloudapp.azure.com",
  "amazonaws.com",
  "s3.amazonaws.com",
  "s3-website.amazonaws.com",
  "cloudfront.net",
  "execute-api.amazonaws.com",
  "amplifyapp.com",
  "blogspot.com",
  "wordpress.com",
  "tumblr.com",
  "wixsite.com",
  "webflow.io",
  "squarespace.com",
  "myshopify.com",
  "substack.com",
  "notion.site",
  "ngrok.io",
  "ngrok-free.app",
  "ngrok.app",
  "trycloudflare.com",
  "localtunnel.me",
  "tailscale.net",
  "ts.net",
  "eu.org",
  "uk.com",
  "us.com",
  "de.com",
  "cn.com",
  "jpn.com",
  "co.com",
]);

const MAX_MULTI_LABEL_SUFFIX_PARTS = 4;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CANONICAL_IPV4_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const STRICT_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type OriginRejectReason =
  | "CONTROL_CHAR"
  | "INVALID_URL"
  | "DISALLOWED_SCHEME"
  | "BACKSLASH_IN_AUTHORITY"
  | "USERINFO_NOT_ALLOWED"
  | "INVALID_HOST"
  | "INVALID_PUNYCODE"
  | "OBFUSCATED_IP_LITERAL"
  | "SCHEME_MISMATCH"
  | "PORT_MISMATCH"
  | "IP_DOMAIN_MISMATCH"
  | "PUBLIC_SUFFIX_HOST"
  | "CROSS_DOMAIN_MISMATCH"
  | "EXACT_ORIGIN_REQUIRED"
  | "NO_ITEM_ORIGINS";

export interface OriginParseOptions {
  /** Allow `http://` ONLY for exact loopback hosts (`localhost`, `127.0.0.1`, `[::1]`). Default: `false`. */
  readonly allowLoopbackHttp?: boolean | undefined;
}

export interface OriginMatchOptions extends OriginParseOptions {
  /** Whether to require an exact origin match or permit same-registrable-domain matching. Default: `"same-registrable-domain"`. */
  readonly mode?: ExternalVaultOriginMatchMode | undefined;
}

export interface ParsedStrictOrigin {
  readonly origin: string;
  readonly scheme: "https:" | "http:";
  readonly hostname: string;
  readonly port: number;
  readonly isIpLiteral: boolean;
  readonly isLoopback: boolean;
  readonly publicSuffix: string | null;
  readonly registrableDomain: string | null;
}

export type ParsedOriginResult =
  | { readonly ok: true; readonly origin: ParsedStrictOrigin }
  | { readonly ok: false; readonly reason: OriginRejectReason; readonly message: string };

export type OriginMatchKind = "exact" | "same-registrable-domain";

export type OriginMatchResult =
  | {
      readonly matched: true;
      readonly matchKind: OriginMatchKind;
      readonly normalizedItemOrigin: string;
      readonly normalizedTargetOrigin: string;
      readonly registrableDomain: string | null;
    }
  | {
      readonly matched: false;
      readonly reason: OriginRejectReason;
      readonly message: string;
    };

function containsControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function extractRawAuthority(rawUrl: string): string | null {
  const separatorIndex = rawUrl.indexOf("://");
  if (separatorIndex <= 0) return null;
  const afterScheme = rawUrl.slice(separatorIndex + 3);
  let end = afterScheme.length;
  for (let index = 0; index < afterScheme.length; index += 1) {
    const ch = afterScheme[index];
    if (ch === "/" || ch === "?" || ch === "#") {
      end = index;
      break;
    }
  }
  return afterScheme.slice(0, end);
}

function extractRawHostFromAuthority(authority: string): string {
  if (authority.startsWith("[")) {
    const closingBracket = authority.indexOf("]");
    if (closingBracket === -1) return authority;
    return authority.slice(0, closingBracket + 1);
  }
  const colonIndex = authority.lastIndexOf(":");
  if (colonIndex === -1) return authority;
  return authority.slice(0, colonIndex);
}

function resolvePublicSuffixAndRegistrableDomain(labels: readonly string[]): {
  readonly publicSuffix: string | null;
  readonly registrableDomain: string | null;
} {
  if (labels.length < 2) {
    return { publicSuffix: null, registrableDomain: null };
  }

  const maxCandidate = Math.min(labels.length, MAX_MULTI_LABEL_SUFFIX_PARTS);
  for (let suffixLen = maxCandidate; suffixLen >= 2; suffixLen -= 1) {
    const candidate = labels.slice(labels.length - suffixLen).join(".");
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(candidate)) {
      if (labels.length === suffixLen) {
        // The entire hostname is itself a public suffix (e.g. `co.uk` or `github.io`).
        return { publicSuffix: candidate, registrableDomain: null };
      }
      return {
        publicSuffix: candidate,
        registrableDomain: labels.slice(labels.length - suffixLen - 1).join("."),
      };
    }
  }

  const tld = labels[labels.length - 1] ?? null;
  return {
    publicSuffix: tld,
    registrableDomain: `${labels[labels.length - 2]!}.${tld!}`,
  };
}

/**
 * Computes the registrable domain (eTLD+1) for a normalized domain hostname,
 * returning `null` for IP literals, single-label hosts (`localhost`), malformed hosts,
 * or bare public suffixes (`co.uk`, `github.io`).
 */
export function getRegistrableDomain(hostname: string): string | null {
  const normalized = hostname.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized.startsWith("[") ||
    CANONICAL_IPV4_PATTERN.test(normalized) ||
    normalized.startsWith(".") ||
    normalized.endsWith(".") ||
    normalized.includes("..")
  ) {
    return null;
  }
  const labels = normalized.split(".");
  for (const label of labels) {
    if (!DNS_LABEL_PATTERN.test(label)) {
      return null;
    }
  }
  return resolvePublicSuffixAndRegistrableDomain(labels).registrableDomain;
}

/**
 * Strictly parses and validates an origin or URL for external vault matching.
 * Enforces `https:` (with optional explicit loopback-only `http:` flag) and rejects
 * userinfo (`@`), backslashes in authority, obfuscated IPv4 literals, trailing dots,
 * and malformed punycode labels.
 */
export function parseStrictOrigin(
  rawUrl: string,
  options: OriginParseOptions = {},
): ParsedOriginResult {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return { ok: false, reason: "INVALID_URL", message: "Origin URL must be a non-empty string." };
  }
  if (containsControlChars(rawUrl)) {
    return {
      ok: false,
      reason: "CONTROL_CHAR",
      message: "Origin URL must not contain control characters.",
    };
  }
  if (rawUrl !== rawUrl.trim()) {
    return {
      ok: false,
      reason: "INVALID_URL",
      message: "Origin URL must not have leading or trailing whitespace.",
    };
  }

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rawUrl);
  if (!schemeMatch) {
    return { ok: false, reason: "INVALID_URL", message: "Origin URL is missing a valid scheme." };
  }
  const rawScheme = `${schemeMatch[1]!.toLowerCase()}:`;
  if (rawScheme !== "https:" && rawScheme !== "http:") {
    return {
      ok: false,
      reason: "DISALLOWED_SCHEME",
      message: `Disallowed URL scheme "${rawScheme}"; only https: origins are permitted.`,
    };
  }

  const rawAuthority = extractRawAuthority(rawUrl);
  if (rawAuthority === null || rawAuthority.length === 0) {
    return {
      ok: false,
      reason: "INVALID_URL",
      message: "Origin URL must include an explicit authority.",
    };
  }
  if (rawAuthority.includes("\\")) {
    return {
      ok: false,
      reason: "BACKSLASH_IN_AUTHORITY",
      message: "Origin URL authority must not contain backslashes.",
    };
  }
  if (rawAuthority.includes("@")) {
    return {
      ok: false,
      reason: "USERINFO_NOT_ALLOWED",
      message: "Origin URL must not contain userinfo (@) credentials.",
    };
  }
  if (/\s/.test(rawAuthority)) {
    return {
      ok: false,
      reason: "INVALID_HOST",
      message: "Origin URL authority must not contain whitespace.",
    };
  }

  const rawHost = extractRawHostFromAuthority(rawAuthority);
  if (/[\u3002\uFF0E\uFF61]/.test(rawHost)) {
    return {
      ok: false,
      reason: "INVALID_HOST",
      message: "Origin URL hostname must not use non-ASCII label separators.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "INVALID_URL", message: "Origin URL could not be parsed." };
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      reason: "USERINFO_NOT_ALLOWED",
      message: "Origin URL must not contain userinfo credentials.",
    };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      ok: false,
      reason: "DISALLOWED_SCHEME",
      message: `Disallowed URL scheme "${parsed.protocol}"; only https: origins are permitted.`,
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname.length === 0 ||
    hostname.startsWith(".") ||
    hostname.endsWith(".") ||
    hostname.includes("..")
  ) {
    return {
      ok: false,
      reason: "INVALID_HOST",
      message: "Origin URL has an empty or malformed hostname.",
    };
  }

  const isLoopback = STRICT_LOOPBACK_HOSTS.has(hostname);
  if (parsed.protocol === "http:") {
    if (options.allowLoopbackHttp !== true || !isLoopback) {
      return {
        ok: false,
        reason: "DISALLOWED_SCHEME",
        message: "Plaintext http: origins are rejected unless explicit loopback HTTP is enabled.",
      };
    }
  }

  const port =
    parsed.port === ""
      ? parsed.protocol === "https:"
        ? 443
        : 80
      : Number.parseInt(parsed.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, reason: "INVALID_URL", message: "Origin URL specifies an invalid port." };
  }

  const isIpv6 = hostname.startsWith("[") && hostname.endsWith("]");
  const isIpv4 = !isIpv6 && CANONICAL_IPV4_PATTERN.test(hostname);

  if (isIpv4 && rawHost.toLowerCase() !== hostname) {
    return {
      ok: false,
      reason: "OBFUSCATED_IP_LITERAL",
      message: "Non-canonical or obfuscated IPv4 literals are not permitted.",
    };
  }

  if (isIpv4 || isIpv6) {
    return {
      ok: true,
      origin: {
        origin: parsed.origin,
        scheme: parsed.protocol,
        hostname,
        port,
        isIpLiteral: true,
        isLoopback,
        publicSuffix: null,
        registrableDomain: null,
      },
    };
  }

  const labels = hostname.split(".");
  for (const label of labels) {
    if (!DNS_LABEL_PATTERN.test(label)) {
      return {
        ok: false,
        reason: "INVALID_HOST",
        message: "Origin URL contains an invalid DNS label.",
      };
    }
    if (label.startsWith("xn--")) {
      const unicodeLabel = domainToUnicode(label);
      if (
        unicodeLabel.length === 0 ||
        unicodeLabel === label ||
        domainToASCII(unicodeLabel) !== label
      ) {
        return {
          ok: false,
          reason: "INVALID_PUNYCODE",
          message: "Origin URL contains a malformed punycode label.",
        };
      }
    }
  }

  const { publicSuffix, registrableDomain } = resolvePublicSuffixAndRegistrableDomain(labels);

  return {
    ok: true,
    origin: {
      origin: parsed.origin,
      scheme: parsed.protocol,
      hostname,
      port,
      isIpLiteral: false,
      isLoopback,
      publicSuffix,
      registrableDomain,
    },
  };
}

function matchParsedOrigins(
  item: ParsedStrictOrigin,
  target: ParsedStrictOrigin,
  mode: ExternalVaultOriginMatchMode,
): OriginMatchResult {
  if (item.scheme !== target.scheme) {
    return {
      matched: false,
      reason: "SCHEME_MISMATCH",
      message: "Target origin scheme does not match item origin scheme.",
    };
  }

  if (item.port !== target.port) {
    return {
      matched: false,
      reason: "PORT_MISMATCH",
      message: "Target origin port does not match item origin port.",
    };
  }

  if (item.hostname === target.hostname) {
    return {
      matched: true,
      matchKind: "exact",
      normalizedItemOrigin: item.origin,
      normalizedTargetOrigin: target.origin,
      registrableDomain: target.registrableDomain,
    };
  }

  if (mode === "exact") {
    return {
      matched: false,
      reason: "EXACT_ORIGIN_REQUIRED",
      message: "Exact origin match is required for this credential.",
    };
  }

  if (item.isIpLiteral || target.isIpLiteral) {
    return {
      matched: false,
      reason: "IP_DOMAIN_MISMATCH",
      message: "IP literal origins cannot match domains or different IP addresses.",
    };
  }

  if (item.registrableDomain === null || target.registrableDomain === null) {
    return {
      matched: false,
      reason: "PUBLIC_SUFFIX_HOST",
      message: "Bare public suffixes or single-label hosts cannot match other subdomains.",
    };
  }

  if (item.registrableDomain === target.registrableDomain) {
    return {
      matched: true,
      matchKind: "same-registrable-domain",
      normalizedItemOrigin: item.origin,
      normalizedTargetOrigin: target.origin,
      registrableDomain: target.registrableDomain,
    };
  }

  return {
    matched: false,
    reason: "CROSS_DOMAIN_MISMATCH",
    message: "Target origin registrable domain does not match item origin.",
  };
}

/**
 * Compares a vault item's allowed origin/URL against a target browser page origin/URL.
 * Distinguishes `"exact"` matches from `"same-registrable-domain"` matches and hard-rejects
 * scheme downgrades, cross-port mismatches, IP-vs-domain mismatches, PSL spoofing, userinfo
 * tricks, and cross-domain attacks.
 */
export function matchOrigin(
  itemOriginOrUrl: string,
  targetOriginOrUrl: string,
  options: OriginMatchOptions = {},
): OriginMatchResult {
  const mode = options.mode ?? "same-registrable-domain";
  const parsedItem = parseStrictOrigin(itemOriginOrUrl, options);
  if (!parsedItem.ok) {
    return { matched: false, reason: parsedItem.reason, message: parsedItem.message };
  }
  const parsedTarget = parseStrictOrigin(targetOriginOrUrl, options);
  if (!parsedTarget.ok) {
    return { matched: false, reason: parsedTarget.reason, message: parsedTarget.message };
  }

  return matchParsedOrigins(parsedItem.origin, parsedTarget.origin, mode);
}

/**
 * Matches a pre-parsed target origin against all allowed origins of a vault item.
 * Avoids re-parsing the target URL across every item and origin in a vault scan.
 */
export function matchAnyItemOriginParsed(
  itemOrigins: readonly string[],
  target: ParsedStrictOrigin,
  options: OriginMatchOptions = {},
): OriginMatchResult {
  if (itemOrigins.length === 0) {
    return {
      matched: false,
      reason: "NO_ITEM_ORIGINS",
      message: "Vault item has no valid allowed origins.",
    };
  }

  const mode = options.mode ?? "same-registrable-domain";
  let registrableMatch: Extract<OriginMatchResult, { readonly matched: true }> | null = null;
  let lastFailure: Extract<OriginMatchResult, { readonly matched: false }> | null = null;

  for (const itemOrigin of itemOrigins) {
    const parsedItem = parseStrictOrigin(itemOrigin, options);
    const result: OriginMatchResult = parsedItem.ok
      ? matchParsedOrigins(parsedItem.origin, target, mode)
      : { matched: false, reason: parsedItem.reason, message: parsedItem.message };
    if (result.matched) {
      if (result.matchKind === "exact") {
        return result;
      }
      registrableMatch ??= result;
    } else {
      lastFailure = result;
    }
  }

  if (registrableMatch !== null) {
    return registrableMatch;
  }

  return (
    lastFailure ?? {
      matched: false,
      reason: "CROSS_DOMAIN_MISMATCH",
      message: "Target origin does not match any allowed origin on this vault item.",
    }
  );
}

/**
 * Matches a target origin against all allowed origins of a vault item.
 * Prefers `"exact"` matches over `"same-registrable-domain"` matches and fails closed
 * if the item has no valid allowed origins.
 */
export function matchAnyItemOrigin(
  itemOrigins: readonly string[],
  targetOriginOrUrl: string,
  options: OriginMatchOptions = {},
): OriginMatchResult {
  const parsedTarget = parseStrictOrigin(targetOriginOrUrl, options);
  if (!parsedTarget.ok) {
    return { matched: false, reason: parsedTarget.reason, message: parsedTarget.message };
  }
  return matchAnyItemOriginParsed(itemOrigins, parsedTarget.origin, options);
}

/**
 * Normalizes raw URLs from an external password manager item into deduplicated canonical origins,
 * dropping any insecure, malformed, or spoofed URLs.
 */
export function normalizeItemOrigins(
  rawUrls: readonly string[],
  options: OriginParseOptions = {},
): readonly string[] {
  const unique = new Set<string>();
  for (const rawUrl of rawUrls) {
    const parsed = parseStrictOrigin(rawUrl, options);
    if (parsed.ok) {
      unique.add(parsed.origin.origin);
    }
  }
  return [...unique];
}
