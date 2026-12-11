// FILE: desktopIdentity.ts
// Purpose: Defines the canonical desktop application identity across packaging and runtime.

export const QOOQI_DESKTOP_SCHEME = "qooqi";
export const QOOQI_DESKTOP_ORIGIN = `${QOOQI_DESKTOP_SCHEME}://app`;
export const QOOQI_DESKTOP_ENTRY_URL = `${QOOQI_DESKTOP_ORIGIN}/index.html`;
export const QOOQI_DESKTOP_UPDATE_CHANNEL = "qooqi";
export const QOOQI_PRODUCTION_BUNDLE_ID = "com.emanueledipietro.qooqi";
export const QOOQI_DEVELOPMENT_BUNDLE_ID = `${QOOQI_PRODUCTION_BUNDLE_ID}.source`;
export const QOOQI_CANARY_BUNDLE_ID = `${QOOQI_PRODUCTION_BUNDLE_ID}.canary`;
/** Display/setup identity of the GUI host; this value does not confer native authority. */
export const QOOQI_DESKTOP_BUNDLE_ID_ENV = "QOOQI_DESKTOP_BUNDLE_ID";
export const QOOQI_CANARY_DESKTOP_SCHEME = "qooqi-canary";
export const QOOQI_CANARY_DESKTOP_ORIGIN = `${QOOQI_CANARY_DESKTOP_SCHEME}://app`;
export const QOOQI_CANARY_DESKTOP_ENTRY_URL = `${QOOQI_CANARY_DESKTOP_ORIGIN}/index.html`;
export const QOOQI_CUA_BUNDLE_ID = `${QOOQI_PRODUCTION_BUNDLE_ID}.cua`;
export const QOOQI_CUA_DESKTOP_SCHEME = "qooqi-cua";
export const QOOQI_CUA_DESKTOP_ORIGIN = `${QOOQI_CUA_DESKTOP_SCHEME}://app`;
export const QOOQI_CUA_DESKTOP_ENTRY_URL = `${QOOQI_CUA_DESKTOP_ORIGIN}/index.html`;
export const QOOQI_REMOTE_BUNDLE_ID = `${QOOQI_PRODUCTION_BUNDLE_ID}.remote`;
export const QOOQI_REMOTE_DESKTOP_SCHEME = "qooqi-remote";
export const QOOQI_REMOTE_DESKTOP_ORIGIN = `${QOOQI_REMOTE_DESKTOP_SCHEME}://app`;
export const QOOQI_REMOTE_DESKTOP_ENTRY_URL = `${QOOQI_REMOTE_DESKTOP_ORIGIN}/index.html`;
export const QOOQI_SOURCE_DESKTOP_BUILD_MARKER = "qooqi-source-desktop-build-v2";
export const QOOQI_DESKTOP_SMOKE_USER_DATA_ENV = "QOOQI_DESKTOP_SMOKE_USER_DATA";

export type QooqiDesktopFlavor = "production" | "development" | "canary" | "cua" | "remote";
export const QOOQI_PACKAGED_DESKTOP_FLAVORS = ["production", "canary", "cua", "remote"] as const;
export type QooqiPackagedDesktopFlavor = (typeof QOOQI_PACKAGED_DESKTOP_FLAVORS)[number];

/**
 * electron-updater matches the update channel against the release tag's
 * prerelease identifier. Remote follows its own lane and may never fall
 * through to the Stable payload.
 *
 * The channel stays architecture-independent: electron-updater derives
 * `<channel>-linux[-arch]` (`qooqi-linux.yml` for x64, `qooqi-linux-arm64.yml`
 * for arm64), and the release pipeline publishes those names beside
 * electron-builder's `latest-linux[-arm64].yml`.
 */
export function desktopUpdateChannel(flavor: QooqiDesktopFlavor): string {
  return flavor === "remote" ? flavor : QOOQI_DESKTOP_UPDATE_CHANNEL;
}

export interface QooqiDesktopIdentity {
  readonly flavor: QooqiDesktopFlavor;
  readonly displayName: string;
  readonly bundleId: string;
  readonly scheme: string;
  readonly origin: string;
  readonly entryUrl: string;
  readonly userDataDirectoryName: string;
  readonly defaultHomeDirectoryName: string;
  /** Hosted account service for this flavor, unless the operator explicitly overrides it. */
  readonly defaultAccountUrl?: string;
  readonly usesScriptedUpdates: boolean;
}

export function resolveQooqiDesktopFlavor(input: {
  readonly isDevelopment: boolean;
  readonly requestedFlavor?: string | undefined;
  readonly allowDevelopmentOverride?: boolean | undefined;
}): QooqiDesktopFlavor {
  const requestedFlavor = input.requestedFlavor?.trim().toLowerCase();
  if (requestedFlavor === "beta") {
    throw new Error("Qooqi Beta has been retired. Choose a supported desktop flavor.");
  }
  if (requestedFlavor === "cua") {
    return "cua";
  }
  if (requestedFlavor === "canary") {
    return "canary";
  }
  if (requestedFlavor === "remote") {
    return requestedFlavor;
  }
  if (
    requestedFlavor === "development" &&
    (input.isDevelopment || input.allowDevelopmentOverride === true)
  ) {
    return "development";
  }
  return input.isDevelopment ? "development" : "production";
}

/** Packaged identity is fixed when the artifact is staged, before it is signed. */
export function resolveQooqiDesktopRuntimeFlavor(input: {
  readonly isPackaged: boolean;
  readonly isDevelopment: boolean;
  readonly packagedFlavor?: unknown;
  readonly requestedFlavor?: string | undefined;
  readonly allowDevelopmentOverride?: boolean | undefined;
}): QooqiDesktopFlavor {
  if (input.isPackaged && input.packagedFlavor !== undefined) {
    const flavor = input.packagedFlavor;
    if (flavor === "production" || flavor === "canary" || flavor === "cua" || flavor === "remote") {
      return flavor;
    }
    throw new Error("The packaged Qooqi desktop flavor is invalid. Rebuild the application.");
  }
  // Source launchers also use an app bundle on macOS. Their build marker keeps
  // the existing environment-based routing, while legacy packaged apps remain
  // Stable even when a developer shell happens to export a different flavor.
  if (input.isPackaged && input.allowDevelopmentOverride !== true) {
    return "production";
  }
  return resolveQooqiDesktopFlavor(input);
}

export function canOverrideDesktopSmokeUserData(input: {
  readonly packagedFlavor?: unknown;
  readonly sourceBuildMarker?: string | undefined;
}): boolean {
  return (
    input.packagedFlavor === "cua" ||
    input.packagedFlavor === "remote" ||
    (input.packagedFlavor === undefined &&
      input.sourceBuildMarker === QOOQI_SOURCE_DESKTOP_BUILD_MARKER)
  );
}

export function qooqiDesktopIdentity(flavor: QooqiDesktopFlavor): QooqiDesktopIdentity {
  if (flavor === "cua") {
    return {
      flavor,
      displayName: "Qooqi Cua",
      bundleId: QOOQI_CUA_BUNDLE_ID,
      scheme: QOOQI_CUA_DESKTOP_SCHEME,
      origin: QOOQI_CUA_DESKTOP_ORIGIN,
      entryUrl: QOOQI_CUA_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "qooqi-cua",
      defaultHomeDirectoryName: ".qooqi-cua",
      usesScriptedUpdates: true,
    };
  }
  if (flavor === "canary") {
    return {
      flavor,
      displayName: "Qooqi Canary",
      bundleId: QOOQI_CANARY_BUNDLE_ID,
      scheme: QOOQI_CANARY_DESKTOP_SCHEME,
      origin: QOOQI_CANARY_DESKTOP_ORIGIN,
      entryUrl: QOOQI_CANARY_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "qooqi-canary",
      defaultHomeDirectoryName: ".qooqi-canary",
      usesScriptedUpdates: true,
    };
  }
  if (flavor === "remote") {
    return {
      flavor,
      displayName: "Qooqi Remote",
      bundleId: QOOQI_REMOTE_BUNDLE_ID,
      scheme: QOOQI_REMOTE_DESKTOP_SCHEME,
      origin: QOOQI_REMOTE_DESKTOP_ORIGIN,
      entryUrl: QOOQI_REMOTE_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "qooqi-remote",
      defaultHomeDirectoryName: ".qooqi-remote",
      defaultAccountUrl: "https://qooqi.si",
      usesScriptedUpdates: false,
    };
  }
  if (flavor === "development") {
    return {
      flavor,
      displayName: "Qooqi (Dev)",
      bundleId: QOOQI_DEVELOPMENT_BUNDLE_ID,
      scheme: QOOQI_DESKTOP_SCHEME,
      origin: QOOQI_DESKTOP_ORIGIN,
      entryUrl: QOOQI_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "qooqi-dev",
      defaultHomeDirectoryName: ".qooqi-dev",
      usesScriptedUpdates: false,
    };
  }
  return {
    flavor,
    displayName: "Qooqi",
    bundleId: QOOQI_PRODUCTION_BUNDLE_ID,
    scheme: QOOQI_DESKTOP_SCHEME,
    origin: QOOQI_DESKTOP_ORIGIN,
    entryUrl: QOOQI_DESKTOP_ENTRY_URL,
    userDataDirectoryName: "qooqi",
    defaultHomeDirectoryName: ".qooqi",
    usesScriptedUpdates: false,
  };
}

/**
 * Source launches run an ad-hoc signed Electron copy. Sharing an installed
 * release's identifier makes macOS check that release's privacy grants against
 * the wrong signature, and the launcher's re-sign reset clears them, so source
 * copies of the separately installed Remote app get their own.
 */
export function qooqiSourceDesktopIdentity(identity: QooqiDesktopIdentity): QooqiDesktopIdentity {
  if (identity.flavor !== "remote") return identity;
  return {
    ...identity,
    displayName: `${identity.displayName} (Source)`,
    bundleId: `${identity.bundleId}.source`,
  };
}
