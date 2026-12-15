// FILE: customThemesLoader.test.ts
// Purpose: Unit, BOM, prototype-pollution, CSS-injection, symlink, size/count limit,
//          error-isolation, and debounced hot-reload watcher tests for customThemesLoader.ts.

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  isAllowedThemeTokenKey,
  isSafeThemeTokenValue,
  loadCustomThemesDir,
  MAX_CUSTOM_THEME_FILE_BYTES,
  MAX_CUSTOM_THEMES,
  parseCustomThemeJson,
  resolveCustomThemesDir,
  watchCustomThemesDir,
  type CustomThemesLoadResult,
  type CustomThemesWatcherHandle,
} from "./customThemesLoader";

const tempDirs: string[] = [];
const activeWatchers: CustomThemesWatcherHandle[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeValidThemeJson(
  overrides?: Partial<{
    readonly id: string;
    readonly name: string;
    readonly mode: "light" | "dark";
    readonly tokens: Record<string, string>;
  }>,
): string {
  return JSON.stringify({
    id: overrides?.id ?? "midnight-blue",
    name: overrides?.name ?? "Midnight Blue",
    mode: overrides?.mode ?? "dark",
    tokens: overrides?.tokens ?? {
      "--background": "#0f172a",
      "--foreground": "#f8fafc",
      "--accent": "oklch(0.65 0.18 250 / 90%)",
      "--border": "color-mix(in srgb, rgba(148, 163, 184, 0.5) 60%, transparent)",
      "--radius": "0.5rem",
      "--font-sans": '"Inter", -apple-system, BlinkMacSystemFont, sans-serif',
      "--color-background-surface": "var(--background)",
    },
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

afterEach(async () => {
  while (activeWatchers.length > 0) {
    activeWatchers.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("parseCustomThemeJson security and schema validation", () => {
  it("strips UTF-8 BOM and parses valid light and dark theme tokens", () => {
    const rawWithBom = `\uFEFF${makeValidThemeJson({ id: "paper-light", name: "Paper Light", mode: "light" })}`;
    const parsed = parseCustomThemeJson(rawWithBom, "paper.json");

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.theme.id).toBe("paper-light");
    expect(parsed.theme.name).toBe("Paper Light");
    expect(parsed.theme.mode).toBe("light");
    expect(parsed.theme.fileName).toBe("paper.json");
    expect(parsed.theme.tokens["--background"]).toBe("#0f172a");
    expect(parsed.theme.tokens["--font-sans"]).toBe(
      '"Inter", -apple-system, BlinkMacSystemFont, sans-serif',
    );
    expect(Object.getPrototypeOf(parsed.theme.tokens)).toBeNull();
  });

  it("hard-rejects prototype-pollution keys (__proto__, unicode-escaped __proto__, constructor, prototype)", () => {
    const payloads = [
      '{"id":"p1","name":"P1","mode":"dark","__proto__":{"polluted":true},"tokens":{"--background":"#000"}}',
      '{"id":"p2","name":"P2","mode":"dark","\\u005f\\u005fproto\\u005f\\u005f":{"polluted":true},"tokens":{"--background":"#000"}}',
      '{"id":"p3","name":"P3","mode":"dark","tokens":{"--background":"#000","constructor":"#fff"}}',
      '{"id":"p4","name":"P4","mode":"dark","tokens":{"--background":"#000","prototype":"#fff"}}',
    ];

    for (const payload of payloads) {
      const res = parseCustomThemeJson(payload, "evil.json");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("PROTOTYPE_POLLUTION_KEY");
      }
    }

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("enforces strict theme metadata validation (id, name, mode)", () => {
    const invalidCases = [
      JSON.stringify({
        id: "../escape",
        name: "Bad",
        mode: "dark",
        tokens: { "--background": "#000" },
      }),
      JSON.stringify({
        id: "bad",
        name: "<script>x</script>",
        mode: "dark",
        tokens: { "--background": "#000" },
      }),
      JSON.stringify({
        id: "bad",
        name: "Bad",
        mode: "system",
        tokens: { "--background": "#000" },
      }),
      JSON.stringify({ id: "bad", name: "Bad", mode: "dark", tokens: {} }),
      JSON.stringify({
        id: "bad",
        name: "Bad",
        mode: "dark",
        extraField: 1,
        tokens: { "--background": "#000" },
      }),
    ];

    for (const raw of invalidCases) {
      const res = parseCustomThemeJson(raw, "bad.json");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_SCHEMA");
      }
    }
  });

  it("allows only allowlisted --* CSS variable keys and rejects non-custom or arbitrary keys", () => {
    expect(isAllowedThemeTokenKey("--background")).toBe(true);
    expect(isAllowedThemeTokenKey("--color-background-surface")).toBe(true);
    expect(isAllowedThemeTokenKey("--app-shell-background")).toBe(true);
    expect(isAllowedThemeTokenKey("--sidebar-border")).toBe(true);
    expect(isAllowedThemeTokenKey("--font-mono")).toBe(true);

    const rejectedKeys = [
      "background",
      "background-image",
      "behavior",
      "-moz-binding",
      "@import",
      "--evil-payload",
      "--UPPERCASE",
      "--",
      "--a;color:red",
    ];
    for (const key of rejectedKeys) {
      expect(isAllowedThemeTokenKey(key), `expected rejected key: ${key}`).toBe(false);
    }

    const parsed = parseCustomThemeJson(
      makeValidThemeJson({ tokens: { "background-image": "#000" } }),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe("INVALID_TOKEN_KEY");
    }
  });

  it("hard-rejects CSS injection vectors while allowing safe colors, lengths, var(), and font stacks", () => {
    const safePairs: ReadonlyArray<readonly [string, string]> = [
      ["--background", "#fff"],
      ["--background", "#0f172acc"],
      ["--foreground", "rgb(15 23 42 / 90%)"],
      ["--foreground", "rgba(15, 23, 42, 0.85)"],
      ["--accent", "hsl(220 90% 56%)"],
      ["--accent", "oklch(0.65 0.18 250 / 80%)"],
      ["--border", "color-mix(in srgb, var(--foreground) 18%, transparent)"],
      ["--border", "color-mix(in oklch shorter hue, #112233 50%, #abcdef 50%)"],
      ["--radius", "0.75rem"],
      ["--radius-md", "8px"],
      ["--font-sans", '"JetBrains Mono", "Inter", system-ui, sans-serif'],
    ];

    for (const [key, value] of safePairs) {
      expect(isSafeThemeTokenValue(key, value), `expected safe: ${key}=${value}`).toBe(true);
    }

    const injectionVectors = [
      "url(https://evil.example/exfil.png)",
      "URL('data:image/svg+xml,<svg/>')",
      "expression(alert(1))",
      '@import "https://evil.example/steal.css"',
      "javascript:alert(1)",
      "#fff; background: red",
      "#fff } body { display: none",
      "</style><script>alert(1)</script>",
      "\\75rl(https://evil.example/escape.png)",
      "#fff /* css comment */",
      "#fff !important",
      "var(--evil-unlisted)",
      "image-set(url(x.png) 1x)",
      "attr(data-secret)",
    ];

    for (const vector of injectionVectors) {
      expect(isSafeThemeTokenValue("--background", vector), `expected blocked: ${vector}`).toBe(
        false,
      );
      expect(isSafeThemeTokenValue("--font-sans", vector), `expected blocked font: ${vector}`).toBe(
        false,
      );

      const res = parseCustomThemeJson(makeValidThemeJson({ tokens: { "--background": vector } }));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("UNSAFE_TOKEN_VALUE");
      }
    }
  });
});

describe("loadCustomThemesDir", () => {
  it("loads BOM-prefixed valid themes, isolates malformed/injected/symlink/oversized files, and ignores non-.json files", async () => {
    const qooqiHome = await makeTempDir("qooqi-themes-home-");
    const outsideDir = await makeTempDir("qooqi-themes-outside-");
    const themesDir = resolveCustomThemesDir(qooqiHome);
    await fs.mkdir(themesDir, { recursive: true });

    // Valid theme 1 with raw UTF-8 BOM bytes (0xEF 0xBB 0xBF).
    await fs.writeFile(
      path.join(themesDir, "01-ocean.json"),
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(makeValidThemeJson({ id: "ocean", name: "Ocean", mode: "dark" }), "utf8"),
      ]),
    );

    // Valid theme 2.
    await fs.writeFile(
      path.join(themesDir, "02-paper.json"),
      makeValidThemeJson({ id: "paper", name: "Paper", mode: "light" }),
      "utf8",
    );

    // Malformed JSON (must be isolated).
    await fs.writeFile(path.join(themesDir, "03-broken.json"), "{ invalid json", "utf8");

    // CSS injection theme (must be isolated).
    await fs.writeFile(
      path.join(themesDir, "04-css-injection.json"),
      makeValidThemeJson({
        id: "injected",
        tokens: { "--background": "url(https://attacker.example/track)" },
      }),
      "utf8",
    );

    // Duplicate ID (must be isolated; 01-ocean.json stays intact).
    await fs.writeFile(
      path.join(themesDir, "05-duplicate.json"),
      makeValidThemeJson({ id: "ocean", name: "Ocean Dup", mode: "dark" }),
      "utf8",
    );

    // Oversized file > 256 KiB (must be isolated).
    await fs.writeFile(
      path.join(themesDir, "06-huge.json"),
      " ".repeat(MAX_CUSTOM_THEME_FILE_BYTES + 16),
      "utf8",
    );

    // Symlinked .json file pointing outside themesDir (must be rejected).
    const outsideTheme = path.join(outsideDir, "outside.json");
    await fs.writeFile(
      outsideTheme,
      makeValidThemeJson({ id: "outside", name: "Outside", mode: "dark" }),
      "utf8",
    );
    await fs.symlink(outsideTheme, path.join(themesDir, "07-symlink.json"));

    // Non-.json and dotfiles (must be skipped silently).
    await fs.writeFile(path.join(themesDir, "README.md"), "# themes\n", "utf8");
    await fs.writeFile(path.join(themesDir, ".DS_Store"), "junk", "utf8");
    await fs.mkdir(path.join(themesDir, "nested-dir"));

    const result = await loadCustomThemesDir(themesDir);

    expect(result.themes.map((t) => t.id)).toEqual(["ocean", "paper"]);
    expect(result.skippedFiles).toEqual([".DS_Store", "README.md", "nested-dir"]);

    const errorByFile = new Map(result.errors.map((err) => [err.fileName, err.code]));
    expect(errorByFile.get("03-broken.json")).toBe("INVALID_JSON");
    expect(errorByFile.get("04-css-injection.json")).toBe("UNSAFE_TOKEN_VALUE");
    expect(errorByFile.get("05-duplicate.json")).toBe("DUPLICATE_THEME_ID");
    expect(errorByFile.get("06-huge.json")).toBe("FILE_TOO_LARGE");
    expect(errorByFile.get("07-symlink.json")).toBe("SYMLINK_REJECTED");
  });

  it("enforces max 64 custom themes cap and isolates excess files", async () => {
    const themesDir = await makeTempDir("qooqi-themes-cap-");
    for (let i = 0; i < MAX_CUSTOM_THEMES + 3; i += 1) {
      const padded = String(i).padStart(3, "0");
      await fs.writeFile(
        path.join(themesDir, `theme-${padded}.json`),
        makeValidThemeJson({ id: `theme-${padded}`, name: `Theme ${padded}`, mode: "dark" }),
        "utf8",
      );
    }

    const result = await loadCustomThemesDir(themesDir);
    expect(result.themes).toHaveLength(MAX_CUSTOM_THEMES);
    expect(result.errors.filter((e) => e.code === "MAX_THEMES_EXCEEDED")).toHaveLength(3);
  });

  it("returns empty snapshot for missing directory and rejects symlinked themes directory", async () => {
    const base = await makeTempDir("qooqi-themes-missing-");
    const missing = await loadCustomThemesDir(path.join(base, "does-not-exist"));
    expect(missing).toEqual({ themes: [], errors: [], skippedFiles: [] });

    const targetDir = await makeTempDir("qooqi-themes-real-");
    const symlinkDir = path.join(base, "themes-link");
    await fs.symlink(targetDir, symlinkDir);
    const linked = await loadCustomThemesDir(symlinkDir);
    expect(linked.themes).toEqual([]);
    expect(linked.errors[0]?.code).toBe("SYMLINK_REJECTED");
  });
});

describe("watchCustomThemesDir", () => {
  it("hot-reloads added/modified themes with debouncing, isolates broken edits, and stops cleanly on dispose()", async () => {
    const themesDir = await makeTempDir("qooqi-themes-watch-");
    await fs.writeFile(
      path.join(themesDir, "alpha.json"),
      makeValidThemeJson({ id: "alpha", name: "Alpha", mode: "dark" }),
      "utf8",
    );

    const updates: CustomThemesLoadResult[] = [];
    const handle = watchCustomThemesDir(themesDir, {
      debounceMs: 40,
      onUpdate: (snapshot) => {
        updates.push(snapshot);
      },
    });
    activeWatchers.push(handle);

    const initial = await handle.ready;
    expect(initial.themes.map((t) => t.id)).toEqual(["alpha"]);
    expect(updates.length).toBeGreaterThanOrEqual(1);

    // Add a second valid theme + a malformed theme in a rapid burst.
    await fs.writeFile(
      path.join(themesDir, "beta.json"),
      makeValidThemeJson({ id: "beta", name: "Beta", mode: "light" }),
      "utf8",
    );
    await fs.writeFile(path.join(themesDir, "broken.json"), "{ not-valid-json", "utf8");

    await waitForCondition(() => {
      const latest = updates.at(-1);
      return (
        latest !== undefined &&
        latest.themes.map((t) => t.id).join(",") === "alpha,beta" &&
        latest.errors.some((e) => e.fileName === "broken.json")
      );
    });

    // Dispose watcher and confirm subsequent file changes never invoke onUpdate.
    handle.dispose();
    const countAfterDispose = updates.length;
    await fs.writeFile(
      path.join(themesDir, "gamma.json"),
      makeValidThemeJson({ id: "gamma", name: "Gamma", mode: "dark" }),
      "utf8",
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(updates.length).toBe(countAfterDispose);
  });
});
