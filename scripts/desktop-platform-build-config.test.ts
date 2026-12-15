// FILE: desktop-platform-build-config.test.ts
// Purpose: Guards Electron Fuses hardening invariants, electron-builder schema compatibility,
//          and Linux AppImage packaging policy across all packaged desktop flavors.

import * as FS from "node:fs";
import { createRequire } from "node:module";
import * as Path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import {
  QOOQI_PACKAGED_DESKTOP_FLAVORS,
  qooqiDesktopIdentity,
} from "@qooqi/shared/desktopIdentity";

import {
  DESKTOP_ELECTRON_FUSES,
  createDesktopElectronFusesConfig,
  createDesktopPlatformBuildConfig,
} from "./lib/desktop-platform-build-config.ts";

const REPO_ROOT = Path.resolve(Path.dirname(fileURLToPath(import.meta.url)), "..");

interface ElectronBuilderSchema {
  readonly definitions: {
    readonly FuseOptionsV1: { readonly properties: Record<string, unknown> };
    readonly AppImageOptions: { readonly properties: Record<string, unknown> };
  };
}

function loadAppBuilderSchema(): ElectronBuilderSchema {
  const requireFromScripts = createRequire(Path.join(REPO_ROOT, "scripts", "package.json"));
  const electronBuilderPkgPath = requireFromScripts.resolve("electron-builder/package.json");
  const requireFromElectronBuilder = createRequire(electronBuilderPkgPath);
  const appBuilderLibPkgPath = requireFromElectronBuilder.resolve("app-builder-lib/package.json");
  const schemaPath = Path.join(Path.dirname(appBuilderLibPkgPath), "scheme.json");
  return JSON.parse(FS.readFileSync(schemaPath, "utf8")) as ElectronBuilderSchema;
}

describe("desktop Electron Fuses policy", () => {
  it("enforces hardened fuse invariants across all packaged flavors and platforms", () => {
    const platforms = [
      { platform: "mac", target: "dmg" },
      { platform: "linux", target: "AppImage" },
      { platform: "win", target: "nsis" },
    ] as const;

    expect(QOOQI_PACKAGED_DESKTOP_FLAVORS).toEqual(["production", "canary", "cua", "remote"]);

    for (const flavor of QOOQI_PACKAGED_DESKTOP_FLAVORS) {
      for (const { platform, target } of platforms) {
        const config = createDesktopPlatformBuildConfig({
          platform,
          target,
          flavor,
          signed: true,
        });
        expect(config.electronFuses, `${flavor}/${platform}`).toEqual({
          runAsNode: true,
          enableCookieEncryption: true,
          enableNodeOptionsEnvironmentVariable: false,
          enableNodeCliInspectArguments: false,
          enableEmbeddedAsarIntegrityValidation: true,
          onlyLoadAppFromAsar: true,
          grantFileProtocolExtraPrivileges: false,
        });
      }
    }
  });

  it("keeps RunAsNode aligned with packaged ELECTRON_RUN_AS_NODE callers", () => {
    const mainSource = FS.readFileSync(Path.join(REPO_ROOT, "apps/desktop/src/main.ts"), "utf8");
    const recoverySource = FS.readFileSync(
      Path.join(REPO_ROOT, "apps/desktop/src/desktopMigrationRecovery.ts"),
      "utf8",
    );
    // Packaged Qooqi spawns its backend server and migration backup restore command via
    // process.execPath with ELECTRON_RUN_AS_NODE=1; runAsNode must remain true until those
    // call sites migrate off ELECTRON_RUN_AS_NODE.
    expect(mainSource).toContain('ELECTRON_RUN_AS_NODE: "1"');
    expect(recoverySource).toContain('ELECTRON_RUN_AS_NODE: "1"');
    expect(DESKTOP_ELECTRON_FUSES.runAsNode).toBe(true);
  });

  it("resets the Darwin ad-hoc signature only for unsigned non-adHoc macOS builds", () => {
    expect(
      createDesktopElectronFusesConfig({ platform: "mac", signed: false, adHocSign: false }),
    ).toEqual({
      ...DESKTOP_ELECTRON_FUSES,
      resetAdHocDarwinSignature: true,
    });
    expect(createDesktopElectronFusesConfig({ platform: "mac" })).toEqual({
      ...DESKTOP_ELECTRON_FUSES,
      resetAdHocDarwinSignature: true,
    });
    expect(
      createDesktopElectronFusesConfig({ platform: "mac", signed: true, adHocSign: false }),
    ).toEqual(DESKTOP_ELECTRON_FUSES);
    expect(
      createDesktopElectronFusesConfig({ platform: "mac", signed: false, adHocSign: true }),
    ).toEqual(DESKTOP_ELECTRON_FUSES);
    expect(createDesktopElectronFusesConfig({ platform: "linux", signed: false })).toEqual(
      DESKTOP_ELECTRON_FUSES,
    );
    expect(createDesktopElectronFusesConfig({ platform: "win", signed: false })).toEqual(
      DESKTOP_ELECTRON_FUSES,
    );
  });

  it("emits only keys accepted by installed electron-builder FuseOptionsV1 and AppImageOptions schemas", () => {
    const schema = loadAppBuilderSchema();
    const allowedFuseKeys = new Set(Object.keys(schema.definitions.FuseOptionsV1.properties));
    const allowedAppImageKeys = new Set(Object.keys(schema.definitions.AppImageOptions.properties));

    for (const config of [
      createDesktopPlatformBuildConfig({ platform: "mac", target: "dmg", signed: false }),
      createDesktopPlatformBuildConfig({ platform: "mac", target: "dmg", signed: true }),
      createDesktopPlatformBuildConfig({ platform: "linux", target: "AppImage", flavor: "remote" }),
      createDesktopPlatformBuildConfig({ platform: "win", target: "nsis", flavor: "production" }),
    ]) {
      expect(config.electronFuses).toBeDefined();
      for (const key of Object.keys(config.electronFuses!)) {
        expect(allowedFuseKeys.has(key), `unexpected electronFuses key: ${key}`).toBe(true);
      }
      if (config.appImage) {
        for (const key of Object.keys(config.appImage)) {
          expect(allowedAppImageKeys.has(key), `unexpected appImage key: ${key}`).toBe(true);
        }
      }
    }
  });
});

describe("Linux AppImage build configuration", () => {
  it("registers each flavor's URL scheme handler and avoids hardcoding --no-sandbox", () => {
    for (const flavor of QOOQI_PACKAGED_DESKTOP_FLAVORS) {
      const identity = qooqiDesktopIdentity(flavor);
      const config = createDesktopPlatformBuildConfig({
        platform: "linux",
        target: "AppImage",
        flavor,
      });
      expect(config.appImage).toEqual({
        executableArgs: [],
        mimeTypes: [`x-scheme-handler/${identity.scheme}`],
      });
    }

    expect(
      createDesktopPlatformBuildConfig({ platform: "mac", target: "dmg" }).appImage,
    ).toBeUndefined();
    expect(
      createDesktopPlatformBuildConfig({ platform: "win", target: "nsis" }).appImage,
    ).toBeUndefined();
  });

  it("ships a valid Ubuntu 24.04+/26.04+ AppArmor userns profile covering every packaged flavor", () => {
    const profilePath = Path.join(REPO_ROOT, "apps/desktop/resources/linux/qooqi.apparmor");
    const contents = FS.readFileSync(profilePath, "utf8");

    expect(contents).toContain("abi <abi/4.0>,");
    expect(contents).toContain("include <tunables/global>");
    expect(contents).toMatch(/^profile qooqi \/[^\n]+ flags=\(unconfined\) \{$/m);
    expect(contents).toMatch(/^\s+userns,$/m);
    expect(contents).toContain("include if exists <local/qooqi>");

    for (const flavor of QOOQI_PACKAGED_DESKTOP_FLAVORS) {
      const executableName = qooqiDesktopIdentity(flavor).userDataDirectoryName;
      expect(contents, flavor).toContain(executableName);
    }

    const openBraces = (contents.match(/\{/g) ?? []).length;
    const closeBraces = (contents.match(/\}/g) ?? []).length;
    expect(openBraces).toBe(closeBraces);
    expect(openBraces).toBeGreaterThanOrEqual(2);
  });
});
