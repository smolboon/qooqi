import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  hostedFetchBlocked,
  hostedServicesEnabled,
  QOOQI_ENABLE_HOSTED_SERVICES_ENV,
  QOOQI_PLACEHOLDER_ORIGIN,
} from "@qooqi/shared/hostedServices";
import {
  decodeProjectAgentListCursor,
  encodeProjectAgentListCursor,
} from "@qooqi/shared/projectAgent";

const repoRoot = resolve(fileURLToPath(import.meta.url), "../..");

function collectNonTestSourceFiles(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === "node_modules" ||
          entry.name === "dist" ||
          entry.name === "dist-electron"
        ) {
          continue;
        }
        walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !/\.(?:ts|tsx)$/.test(entry.name)) continue;
      if (/\.(?:test|spec|browser)\.(?:ts|tsx)$/.test(entry.name)) continue;
      results.push(fullPath);
    }
  };
  walk(rootDir);
  return results;
}

describe("Qooqi intentional invariants", () => {
  it("keeps rail ContentCard floating rounded-left corners aligned between index.css and ContentCard.browser.tsx", () => {
    const css = readFileSync(resolve(repoRoot, "apps/web/src/index.css"), "utf8");
    const browserTest = readFileSync(
      resolve(repoRoot, "apps/web/src/components/ContentCard.browser.tsx"),
      "utf8",
    );

    expect(css).toMatch(
      /\[data-sidebar-layout="rail"\]\s*\{[^}]*--app-rail-card-left-corner:\s*1;/s,
    );
    expect(browserTest).toContain("keeps rounded left corners when the panel is %s");
    expect(browserTest).not.toContain('expect(corners(clip)[0]).toBe("0px")');
  });

  it("keeps hostedServices offline by default for qooqi.si and safe when process is undefined", () => {
    expect(hostedServicesEnabled({})).toBe(false);
    expect(hostedFetchBlocked(`${QOOQI_PLACEHOLDER_ORIGIN}/api/feedback`, {})).toBe(true);
    expect(
      hostedFetchBlocked(`${QOOQI_PLACEHOLDER_ORIGIN}/api/feedback`, {
        [QOOQI_ENABLE_HOSTED_SERVICES_ENV]: "1",
      }),
    ).toBe(false);

    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
    try {
      Object.defineProperty(globalThis, "process", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      expect(hostedServicesEnabled()).toBe(false);
      expect(hostedFetchBlocked(`${QOOQI_PLACEHOLDER_ORIGIN}/health`)).toBe(true);
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, "process", descriptor);
      }
    }
  });

  it("round-trips projectAgent list cursors without Node Buffer global", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Buffer");
    try {
      Object.defineProperty(globalThis, "Buffer", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const encoded = encodeProjectAgentListCursor({
        createdAt: "2026-12-28T10:00:00.000Z",
        id: "item-café-42",
        sequence: 7,
      });
      expect(decodeProjectAgentListCursor(encoded)).toEqual({
        createdAt: "2026-12-28T10:00:00.000Z",
        id: "item-café-42",
        sequence: 7,
      });
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, "Buffer", descriptor);
      }
    }
  });

  it("covers all wire-encoded and cache-mutating desktop preload methods in verify-desktop-preload-ipc.ts", () => {
    const verifierSource = readFileSync(
      resolve(repoRoot, "scripts/verify-desktop-preload-ipc.ts"),
      "utf8",
    );
    for (const methodName of [
      "showContextMenu",
      "clipboard.writeImagePngDataUrl",
      "notifications.show",
      "server.transcribeVoice",
      "browser.capturePreview",
      "browser.close",
      "browser.closeTab",
      "browser.forgetThread",
      "browser.hide",
      "beginQuitConfirmation",
      "replyQuitConfirmation",
    ]) {
      expect(verifierSource).toContain(`"${methodName}"`);
    }
  });

  it("preserves frozen SQLite migration floor (>= 159) and forbids reading retired ~/.qooqi-beta in runtime code", () => {
    const manifest = JSON.parse(
      readFileSync(resolve(repoRoot, "scripts/migration-freeze-manifest.json"), "utf8"),
    ) as { readonly highestFrozenId: number };
    expect(manifest.highestFrozenId).toBeGreaterThanOrEqual(159);

    const runtimeFiles = [
      ...collectNonTestSourceFiles(resolve(repoRoot, "apps/server/src")),
      ...collectNonTestSourceFiles(resolve(repoRoot, "apps/desktop/src")),
    ];
    const betaDataHomeRefs = runtimeFiles.filter((filePath) => {
      const content = readFileSync(filePath, "utf8");
      return /\.qooqi-beta\b/.test(content);
    });
    expect(betaDataHomeRefs).toEqual([]);
  });
});
