import { describe, expect, it } from "vitest";

import {
  getRegistrableDomain,
  matchAnyItemOrigin,
  matchOrigin,
  normalizeItemOrigins,
  parseStrictOrigin,
} from "./originMatcher.ts";

describe("externalPasswordVaults originMatcher", () => {
  it("distinguishes exact origin matches from same-registrable-domain matches", () => {
    const exact = matchOrigin("https://github.com/login", "https://github.com/settings");
    expect(exact).toEqual({
      matched: true,
      matchKind: "exact",
      normalizedItemOrigin: "https://github.com",
      normalizedTargetOrigin: "https://github.com",
      registrableDomain: "github.com",
    });

    const defaultPort = matchOrigin("https://github.com:443", "https://github.com");
    expect(defaultPort.matched).toBe(true);
    if (defaultPort.matched) {
      expect(defaultPort.matchKind).toBe("exact");
    }

    const subdomain = matchOrigin("https://github.com", "https://gist.github.com/new");
    expect(subdomain).toEqual({
      matched: true,
      matchKind: "same-registrable-domain",
      normalizedItemOrigin: "https://github.com",
      normalizedTargetOrigin: "https://gist.github.com",
      registrableDomain: "github.com",
    });

    const exactOnly = matchOrigin("https://github.com", "https://gist.github.com", {
      mode: "exact",
    });
    expect(exactOnly.matched).toBe(false);
    if (!exactOnly.matched) {
      expect(exactOnly.reason).toBe("EXACT_ORIGIN_REQUIRED");
    }
  });

  it("rejects non-https schemes unless explicit loopback HTTP is enabled", () => {
    for (const unsafeUrl of [
      "http://github.com",
      "http://127.0.0.1:3000",
      "http://localhost:8080",
      "http://[::1]:5173",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<h1>phish</h1>",
      "ftp://github.com",
      "ws://localhost:3000",
    ]) {
      const result = matchOrigin("https://github.com", unsafeUrl);
      expect(result.matched, `Expected ${unsafeUrl} to be rejected`).toBe(false);
      if (!result.matched) {
        expect(result.reason).toBe("DISALLOWED_SCHEME");
      }
    }

    // Explicit loopback HTTP enables strictly loopback hosts only.
    const loopbackIp = matchOrigin("http://127.0.0.1:3000/login", "http://127.0.0.1:3000/app", {
      allowLoopbackHttp: true,
    });
    expect(loopbackIp.matched).toBe(true);
    if (loopbackIp.matched) {
      expect(loopbackIp.matchKind).toBe("exact");
    }

    const loopbackHost = matchOrigin("http://localhost:8080", "http://localhost:8080/auth", {
      allowLoopbackHttp: true,
    });
    expect(loopbackHost.matched).toBe(true);

    const loopbackIpv6 = matchOrigin("http://[::1]:5173", "http://[::1]:5173/login", {
      allowLoopbackHttp: true,
    });
    expect(loopbackIpv6.matched).toBe(true);

    // Non-loopback HTTP remains rejected even when allowLoopbackHttp is true.
    for (const nonLoopback of [
      "http://github.com",
      "http://localhost.evil.com:3000",
      "http://sub.localhost:3000",
      "http://127.0.0.2:3000",
      "http://[::ffff:127.0.0.1]:3000",
    ]) {
      const parsed = parseStrictOrigin(nonLoopback, { allowLoopbackHttp: true });
      expect(parsed.ok, `Expected ${nonLoopback} to fail`).toBe(false);
    }

    // Loopback localhost and 127.0.0.1 never cross-match; ports and schemes must match.
    expect(
      matchOrigin("http://localhost:3000", "http://127.0.0.1:3000", { allowLoopbackHttp: true })
        .matched,
    ).toBe(false);
    expect(
      matchOrigin("http://127.0.0.1:3000", "http://127.0.0.1:4000", { allowLoopbackHttp: true })
        .matched,
    ).toBe(false);
    expect(
      matchOrigin("https://localhost:3000", "http://localhost:3000", { allowLoopbackHttp: true })
        .matched,
    ).toBe(false);
  });

  it("hard-rejects cross-domain spoofing, userinfo @ tricks, backslashes, ports, IP literals, and punycode mismatches", () => {
    const spoofPairs: ReadonlyArray<readonly [string, string, string]> = [
      ["https://github.com", "https://evil-github.com", "CROSS_DOMAIN_MISMATCH"],
      ["https://github.com", "https://github.com.evil.com", "CROSS_DOMAIN_MISMATCH"],
      ["https://example.com", "https://evil-example.com", "CROSS_DOMAIN_MISMATCH"],
      ["https://example.com", "https://example.com.evil.org", "CROSS_DOMAIN_MISMATCH"],
      ["https://github.com", "https://github.com@evil.com", "USERINFO_NOT_ALLOWED"],
      ["https://github.com", "https://user:pass@github.com", "USERINFO_NOT_ALLOWED"],
      ["https://github.com", "https://@evil.com", "USERINFO_NOT_ALLOWED"],
      ["https://github.com", "https://github.com\\@evil.com", "BACKSLASH_IN_AUTHORITY"],
      ["https://github.com", "https://140.82.121.4", "IP_DOMAIN_MISMATCH"],
      ["https://127.0.0.1", "https://127.0.0.1.evil.com", "IP_DOMAIN_MISMATCH"],
      ["https://127.0.0.1", "https://127.0.0.2", "IP_DOMAIN_MISMATCH"],
      ["https://example.com", "https://example.com:8443", "PORT_MISMATCH"],
      ["https://example.com", "https://xn--xample-2of.com", "CROSS_DOMAIN_MISMATCH"],
      ["https://example.com", "https://еxample.com", "CROSS_DOMAIN_MISMATCH"],
      ["https://xn--bcher-kva.example", "https://bucher.example", "CROSS_DOMAIN_MISMATCH"],
      ["https://example.com", "https://xn--invalid---999.com", "INVALID_PUNYCODE"],
      ["https://example.com", "https://example.com.", "INVALID_HOST"],
      ["https://github.com", "https://github.com\u3002evil.com", "INVALID_HOST"],
      ["https://127.0.0.1", "https://2130706433", "OBFUSCATED_IP_LITERAL"],
      ["https://127.0.0.1", "https://0x7f000001", "OBFUSCATED_IP_LITERAL"],
      ["https://example.com", "https://example.com\n", "CONTROL_CHAR"],
    ];

    for (const [itemUrl, targetUrl, expectedReason] of spoofPairs) {
      const result = matchOrigin(itemUrl, targetUrl);
      expect(result.matched, `Expected ${itemUrl} vs ${targetUrl} to fail`).toBe(false);
      if (!result.matched) {
        expect(result.reason).toBe(expectedReason);
      }
    }

    // Valid matching IDN (Unicode vs canonical ASCII punycode for identical label) matches cleanly.
    const validIdn = matchOrigin("https://bücher.example", "https://xn--bcher-kva.example");
    expect(validIdn.matched).toBe(true);
    if (validIdn.matched) {
      expect(validIdn.matchKind).toBe("exact");
    }
  });

  it("enforces multi-label Public Suffix List isolation (.co.uk, .com.au, .org.uk, .co.jp, .gov.uk, .github.io)", () => {
    expect(getRegistrableDomain("app.acme.co.uk")).toBe("acme.co.uk");
    expect(getRegistrableDomain("co.uk")).toBeNull();
    expect(getRegistrableDomain("alice.github.io")).toBe("alice.github.io");
    expect(getRegistrableDomain("github.io")).toBeNull();
    expect(getRegistrableDomain("127.0.0.1")).toBeNull();
    expect(getRegistrableDomain("localhost")).toBeNull();

    const isolatedPairs: ReadonlyArray<readonly [string, string]> = [
      ["https://acme.co.uk", "https://evil.co.uk"],
      ["https://corp.com.au", "https://phish.com.au"],
      ["https://charity.org.uk", "https://spoof.org.uk"],
      ["https://bank.co.jp", "https://other.co.jp"],
      ["https://service.gov.uk", "https://other.gov.uk"],
      ["https://alice.github.io", "https://bob.github.io"],
      ["https://app-a.vercel.app", "https://app-b.vercel.app"],
      ["https://co.uk", "https://evil.co.uk"],
      ["https://github.io", "https://alice.github.io"],
    ];

    for (const [left, right] of isolatedPairs) {
      const result = matchOrigin(left, right);
      expect(result.matched, `Expected PSL isolation for ${left} vs ${right}`).toBe(false);
    }

    // Subdomains under the SAME registrable domain under multi-label PSL match as same-registrable-domain.
    const sameTenantUk = matchOrigin("https://app.acme.co.uk", "https://login.acme.co.uk");
    expect(sameTenantUk.matched).toBe(true);
    if (sameTenantUk.matched) {
      expect(sameTenantUk.matchKind).toBe("same-registrable-domain");
      expect(sameTenantUk.registrableDomain).toBe("acme.co.uk");
    }

    const sameTenantGh = matchOrigin("https://alice.github.io", "https://docs.alice.github.io");
    expect(sameTenantGh.matched).toBe(true);
    if (sameTenantGh.matched) {
      expect(sameTenantGh.matchKind).toBe("same-registrable-domain");
      expect(sameTenantGh.registrableDomain).toBe("alice.github.io");
    }
  });

  it("prefers exact matches in matchAnyItemOrigin, fails closed on empty origins, and filters unsafe origins", () => {
    const matched = matchAnyItemOrigin(
      ["https://github.com", "https://gist.github.com"],
      "https://gist.github.com/alice",
    );
    expect(matched.matched).toBe(true);
    if (matched.matched) {
      expect(matched.matchKind).toBe("exact");
    }

    const empty = matchAnyItemOrigin([], "https://github.com");
    expect(empty.matched).toBe(false);
    if (!empty.matched) {
      expect(empty.reason).toBe("NO_ITEM_ORIGINS");
    }

    const normalized = normalizeItemOrigins([
      "https://github.com/login",
      "https://github.com/settings",
      "http://github.com/insecure",
      "javascript:alert(1)",
      "https://github.com@evil.com",
      "https://app.acme.co.uk:443/home",
    ]);
    expect(normalized).toEqual(["https://github.com", "https://app.acme.co.uk"]);
  });
});
