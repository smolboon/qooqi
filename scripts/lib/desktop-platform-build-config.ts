import { fileURLToPath } from "node:url";

import { UI_LOCALES } from "@qooqi/contracts/uiLocale";
import {
  qooqiDesktopIdentity,
  type QooqiPackagedDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";

import {
  createDesktopBundleFilePatterns,
  preserveDependencyDiagnostics,
} from "./desktop-bundle-files.ts";
import { MAC_ICON_ASSET_NAME, MAC_ICON_COMPOSER_DEPLOYMENT_TARGET } from "./mac-icon-catalog.ts";

export const MICROPHONE_USAGE_DESCRIPTION =
  "Qooqi needs microphone access so you can record voice notes and transcribe them into the chat composer, and, if you turn it on, to move the chat message trail with your voice.";
export const AUDIO_CAPTURE_USAGE_DESCRIPTION =
  "Qooqi reads how loud your Mac's audio is to animate the chat message trail. The audio itself is never recorded.";
export const MAC_MINIMUM_SYSTEM_VERSION = "13.0";
export const MAC_MINIMUM_DARWIN_VERSION = "22.0.0";
export const MAC_ENTITLEMENTS_PATH = "apps/desktop/resources/entitlements.mac.plist";
export const MAC_INHERITED_ENTITLEMENTS_PATH =
  "apps/desktop/resources/entitlements.mac.inherit.plist";
export const MAC_APPSNAP_HELPER_STAGE_PATH =
  "apps/desktop/native/appsnap/build/qooqi-appsnap-helper";
export const MAC_APPSNAP_HELPER_ASAR_EXCLUSION = "!apps/desktop/native/appsnap/build/**";
export const MAC_APPSNAP_HELPER_BUNDLE_PATH = "Contents/Helpers/qooqi-appsnap-helper";
export const MAC_WINDOW_MATERIAL_ADDON_STAGE_PATH =
  "apps/desktop/native/window-material/build/qooqi-window-material.node";
export const MAC_WINDOW_MATERIAL_ADDON_ASAR_EXCLUSION = "!apps/desktop/native/window-material/**";
export const MAC_WINDOW_MATERIAL_ADDON_BUNDLE_PATH =
  "Contents/Frameworks/qooqi-window-material.node";
export const MAC_DEVICE_HELPER_STAGE_PATH = "apps/server/dist/device-helper";
export const MAC_DEVICE_HELPER_RESOURCE_PATH = "Resources/device-helper";
// electron-builder NSIS `guid` for Stable; the uninstall registry key is the raw GUID without braces.
export const WINDOWS_INSTALLER_GUID = "368107a8-afe6-5db5-ab3b-d4f331684868";
// Remote must install alongside Stable; the retired Beta's GUID a8e63b48-d4f3-4db5-9e12-368107afe65d stays reserved.
const REMOTE_WINDOWS_INSTALLER_GUID = "7639a24e-c753-4f4c-b4e3-37b259bdc793";
export { MAC_ICON_ASSET_NAME, MAC_ICON_COMPOSER_DEPLOYMENT_TARGET };
export const MAC_ICON_ASSETS_CAR_STAGE_PATH = "apps/desktop/resources/Assets.car";
export const MAC_ICON_ASSETS_CAR_BUNDLE_PATH = "Resources/Assets.car";
const MAC_DMG_ICON_PATH = "icon.icns";
// Signing the 223 Chromium .pak files took 669 of ~724 codesign calls; the framework signature already seals their hash.
export const MAC_SIGN_IGNORE_PATTERNS = ["\\.pak$"] as const;
const NODE_PTY_ASAR_UNPACK_GLOBS = ["node_modules/node-pty/**"] as const;

export interface DesktopElectronFusesConfig {
  readonly runAsNode: boolean;
  readonly enableCookieEncryption: boolean;
  readonly enableNodeOptionsEnvironmentVariable: boolean;
  readonly enableNodeCliInspectArguments: boolean;
  readonly enableEmbeddedAsarIntegrityValidation: boolean;
  readonly onlyLoadAppFromAsar: boolean;
  readonly grantFileProtocolExtraPrivileges: boolean;
  readonly resetAdHocDarwinSignature?: boolean;
}

/**
 * Hardened Electron Fuses applied natively by electron-builder 26.x (`@electron/fuses`)
 * right before signing on macOS, Windows, and Linux across every packaged flavor.
 *
 * Audit of `runAsNode`:
 * `runAsNode` MUST remain `true` for packaged Qooqi builds because:
 * - `apps/desktop/src/main.ts` (`startBackend`) spawns the packaged backend server via
 *   `process.execPath` with `ELECTRON_RUN_AS_NODE=1` (plus capability fd 3 and Node IPC fd 4).
 * - `apps/desktop/src/desktopMigrationRecovery.ts` (`restoreDesktopMigrationBackup`) spawns
 *   the server-owned database backup restore command via `process.execPath` with
 *   `ELECTRON_RUN_AS_NODE=1`.
 * Migrating both child processes off `ELECTRON_RUN_AS_NODE` (for example to Electron
 * `utilityProcess` or a dedicated Node runtime) is a prerequisite before flipping
 * `runAsNode` to `false`. Keeping `enableNodeOptionsEnvironmentVariable: false` and
 * `enableNodeCliInspectArguments: false` still blocks `NODE_OPTIONS`/`NODE_EXTRA_CA_CERTS`
 * and `--inspect`/`SIGUSR1` injection in both main and `ELECTRON_RUN_AS_NODE` children.
 */
export const DESKTOP_ELECTRON_FUSES = {
  runAsNode: true,
  enableCookieEncryption: true,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
  grantFileProtocolExtraPrivileges: false,
} as const satisfies DesktopElectronFusesConfig;

export function createDesktopElectronFusesConfig(input: {
  readonly platform: "linux" | "mac" | "win";
  readonly signed?: boolean;
  readonly adHocSign?: boolean;
}): DesktopElectronFusesConfig {
  // Flipping fuses mutates Electron Framework's Mach-O binary. Signed and adHocSign
  // macOS builds immediately re-sign via electron-builder; unsigned build-only macOS
  // artifacts need `@electron/fuses` to reset the ad-hoc Darwin signature so Apple
  // Silicon does not SIGKILL the modified binary at launch.
  if (input.platform === "mac" && input.signed !== true && input.adHocSign !== true) {
    return {
      ...DESKTOP_ELECTRON_FUSES,
      resetAdHocDarwinSignature: true,
    };
  }
  return { ...DESKTOP_ELECTRON_FUSES };
}

export interface DesktopPlatformBuildConfig {
  readonly afterSign?: string;
  readonly afterPack?: string;
  readonly onNodeModuleFile?: string;
  readonly appImage?: Record<string, unknown>;
  readonly asarUnpack?: ReadonlyArray<string>;
  readonly dmg?: Record<string, unknown>;
  readonly electronFuses?: DesktopElectronFusesConfig;
  readonly electronLanguages?: ReadonlyArray<string>;
  readonly extraFiles?: ReadonlyArray<Record<string, string>>;
  readonly extraResources?: ReadonlyArray<Record<string, string>>;
  readonly files?: ReadonlyArray<string>;
  readonly linux?: Record<string, unknown>;
  readonly mac?: Record<string, unknown>;
  readonly nsis?: Record<string, unknown>;
  readonly win?: Record<string, unknown>;
}

const ELECTRON_LOCALE_CODES: Readonly<Record<string, ReadonlyArray<string>>> = {
  en: ["en-US", "en-GB", "en_GB"],
};

export function electronLanguagesForFlavor(): string[] {
  return UI_LOCALES.flatMap((locale) => ELECTRON_LOCALE_CODES[locale] ?? [locale]);
}

export interface CreateDesktopPlatformBuildConfigInput {
  readonly platform: "linux" | "mac" | "win";
  readonly target: string;
  readonly signed?: boolean;
  readonly adHocSign?: boolean;
  readonly windowsAzureSignOptions?: Record<string, string>;
  readonly flavor?: QooqiPackagedDesktopFlavor | undefined;
}

export interface DesktopNativeBuildHostInput {
  readonly arch: "arm64" | "x64" | "universal";
  readonly hostArch: string;
  readonly hostPlatform: NodeJS.Platform;
  readonly platform: "linux" | "mac" | "win";
}

export function validateDesktopNativeBuildHost(input: DesktopNativeBuildHostInput): string | null {
  if (input.platform === "mac" && input.hostPlatform !== "darwin") {
    return [
      "macOS desktop artifacts include the native Swift AppSnap helper.",
      `Build mac/${input.arch} on macOS so the helper can be compiled and signed.`,
      `Current host is ${input.hostPlatform}/${input.hostArch}.`,
    ].join(" ");
  }
  if (input.platform !== "linux") return null;
  if (input.arch === "universal") {
    return "Linux desktop artifacts support x64 or arm64 builds, not universal builds.";
  }
  if (input.hostPlatform === "linux" && input.hostArch === input.arch) return null;

  return [
    "Linux desktop artifacts include the native node-pty terminal dependency.",
    `Build linux/${input.arch} on a matching Linux host so pty.node and spawn-helper are compiled for Linux.`,
    `Current host is ${input.hostPlatform}/${input.hostArch}.`,
  ].join(" ");
}

export function createDesktopPlatformBuildConfig(
  input: CreateDesktopPlatformBuildConfigInput,
): DesktopPlatformBuildConfig {
  const files = createDesktopBundleFilePatterns(input.platform, {
    diagnostics: preserveDependencyDiagnostics(process.env),
  });
  const connectorResources = { from: "apps/desktop/resources/cloudflared", to: "cloudflared" };
  const nativePackaging = {
    asarUnpack: [...NODE_PTY_ASAR_UNPACK_GLOBS],
    electronFuses: createDesktopElectronFusesConfig(input),
    electronLanguages: electronLanguagesForFlavor(),
    files,
    extraResources: [connectorResources],
    // TypeScript reads these declarations at runtime in the intelligence worker, but electron-builder removes dependency .d.ts files.
    onNodeModuleFile: fileURLToPath(new URL("./desktop-runtime-files.cjs", import.meta.url)),
  };

  if (input.platform === "mac") {
    const mac = {
      // The finalizer creates the updater ZIP with ditto after notarization; a builder ZIP would compress twice and yield a discarded blockmap.
      target: [input.target],
      icon: MAC_DMG_ICON_PATH,
      category: "public.app-category.developer-tools",
      // The bundled Claude and Cua native executables require macOS 13, so launch metadata must match.
      minimumSystemVersion: MAC_MINIMUM_SYSTEM_VERSION,
      hardenedRuntime: input.signed === true,
      notarize: false,
      // Use electron-builder's per-file signing with entitlements; the linker signature alone does not seal Info.plist or resources.
      ...(input.adHocSign === true && input.signed !== true
        ? { identity: "-", timestamp: "none" }
        : {}),
      entitlements: MAC_ENTITLEMENTS_PATH,
      entitlementsInherit: MAC_INHERITED_ENTITLEMENTS_PATH,
      signIgnore: [...MAC_SIGN_IGNORE_PATTERNS],
      binaries: [
        MAC_APPSNAP_HELPER_BUNDLE_PATH,
        MAC_WINDOW_MATERIAL_ADDON_BUNDLE_PATH,
        "Contents/Resources/cua-driver/cua-driver",
        "Contents/Resources/cloudflared/cloudflared",
      ],
      // The universal build stages the same pre-lipo'd helper and addon in both trees; @electron/universal needs this pattern to keep them.
      x64ArchFiles:
        "Contents/{Helpers/qooqi-appsnap-helper,Frameworks/qooqi-window-material.node,Resources/cua-driver/cua-driver,Resources/cloudflared/cloudflared}",
      extendInfo: {
        NSMicrophoneUsageDescription: MICROPHONE_USAGE_DESCRIPTION,
        NSAudioCaptureUsageDescription: AUDIO_CAPTURE_USAGE_DESCRIPTION,
        NSScreenCaptureUsageDescription:
          "Qooqi captures the windows you authorize for Computer use.",
        NSAccessibilityUsageDescription:
          "Qooqi controls the windows you authorize for Computer use.",
        NSLocalNetworkUsageDescription:
          "Qooqi connects to the browsers it drives on this Mac so agents can browse in the background.",
        CFBundleIconName: MAC_ICON_ASSET_NAME,
      },
    } satisfies Record<string, unknown>;

    return {
      ...nativePackaging,
      ...(input.signed === true
        ? {
            afterPack: fileURLToPath(new URL("./mac-after-pack.cjs", import.meta.url)),
            afterSign: fileURLToPath(new URL("./mac-after-sign.cjs", import.meta.url)),
          }
        : {}),
      dmg: {
        background: "apps/desktop/resources/dmgly/assets/dmg-background.png",
        window: { width: 642, height: 406 },
        iconSize: 128,
        contents: [
          { x: 172, y: 135, type: "file" },
          { x: 514, y: 241, type: "link", path: "/Applications" },
        ],
        sign: input.signed === true,
        // The DMG is notarized and stapled after electron-builder exits, so a blockmap now would hash the pre-stapled image.
        writeUpdateInfo: false,
      },
      files: [
        ...files,
        MAC_APPSNAP_HELPER_ASAR_EXCLUSION,
        MAC_WINDOW_MATERIAL_ADDON_ASAR_EXCLUSION,
        "!apps/desktop/resources/cua-driver/**",
        "!apps/desktop/prod-resources/cua-driver/**",
      ],
      extraFiles: [
        { from: "apps/desktop/resources/cua-driver", to: "Resources/cua-driver" },
        {
          from: MAC_APPSNAP_HELPER_STAGE_PATH,
          to: "Helpers/qooqi-appsnap-helper",
        },
        {
          from: MAC_WINDOW_MATERIAL_ADDON_STAGE_PATH,
          to: "Frameworks/qooqi-window-material.node",
        },
        {
          from: MAC_DEVICE_HELPER_STAGE_PATH,
          to: MAC_DEVICE_HELPER_RESOURCE_PATH,
        },
        // electron-builder only places an ICNS, so the compiled asset catalog is copied into Contents/Resources by hand.
        {
          from: MAC_ICON_ASSETS_CAR_STAGE_PATH,
          to: MAC_ICON_ASSETS_CAR_BUNDLE_PATH,
        },
      ],
      mac,
    };
  }

  if (input.platform === "linux") {
    const linuxIdentity = qooqiDesktopIdentity(input.flavor ?? "production");
    const linuxName = linuxIdentity.userDataDirectoryName;
    return {
      ...nativePackaging,
      // `executableArgs: []` drops electron-builder's legacy FUSE2 `--no-sandbox` default; AppRun still falls back when user namespaces are unavailable.
      appImage: {
        executableArgs: [],
        mimeTypes: [`x-scheme-handler/${linuxIdentity.scheme}`],
      },
      // The driver is spawned by path and cannot run from inside app.asar, so keep the staged copy outside the archive.
      files: [
        ...files,
        "!apps/desktop/resources/cua-driver/**",
        "!apps/desktop/prod-resources/cua-driver/**",
      ],
      extraResources: [
        connectorResources,
        { from: "apps/desktop/resources/cua-driver", to: "cua-driver" },
      ],
      linux: {
        target: [input.target],
        executableName: linuxName,
        icon: "icon.png",
        category: "Development",
        desktop: {
          entry: {
            StartupWMClass: linuxName,
          },
        },
      },
    };
  }

  return {
    ...nativePackaging,
    nsis: {
      guid: input.flavor === "remote" ? REMOTE_WINDOWS_INSTALLER_GUID : WINDOWS_INSTALLER_GUID,
    },
    win: {
      target: [input.target],
      icon: "icon.ico",
      ...(input.windowsAzureSignOptions
        ? {
            publisherName: input.windowsAzureSignOptions.publisherName,
            azureSignOptions: input.windowsAzureSignOptions,
          }
        : {}),
    },
  };
}
