// Protects packaged app identity, immutable flavor routing and separate storage contracts.
import { describe, expect, it } from "vitest";

import {
  desktopUpdateChannel,
  resolveQooqiDesktopFlavor,
  resolveQooqiDesktopRuntimeFlavor,
  canOverrideDesktopSmokeUserData,
  QOOQI_SOURCE_DESKTOP_BUILD_MARKER,
  QOOQI_CANARY_BUNDLE_ID,
  QOOQI_CANARY_DESKTOP_ENTRY_URL,
  QOOQI_CANARY_DESKTOP_ORIGIN,
  QOOQI_CUA_BUNDLE_ID,
  QOOQI_CUA_DESKTOP_ENTRY_URL,
  QOOQI_CUA_DESKTOP_ORIGIN,
  QOOQI_DESKTOP_ENTRY_URL,
  QOOQI_DESKTOP_ORIGIN,
  QOOQI_DESKTOP_UPDATE_CHANNEL,
  QOOQI_DEVELOPMENT_BUNDLE_ID,
  QOOQI_PRODUCTION_BUNDLE_ID,
  QOOQI_REMOTE_BUNDLE_ID,
  qooqiDesktopIdentity,
  qooqiSourceDesktopIdentity,
} from "./desktopIdentity";

describe("desktopIdentity", () => {
  it("uses the exact canonical production and development bundle IDs", () => {
    expect(QOOQI_PRODUCTION_BUNDLE_ID).toBe("com.emanueledipietro.qooqi");
    expect(QOOQI_DEVELOPMENT_BUNDLE_ID).toBe("com.emanueledipietro.qooqi.source");
    expect(qooqiDesktopIdentity("production").bundleId).toBe(QOOQI_PRODUCTION_BUNDLE_ID);
    expect(qooqiDesktopIdentity("development").bundleId).toBe(QOOQI_DEVELOPMENT_BUNDLE_ID);
  });

  it("keeps source Remote launches off the installed apps' privacy identity", () => {
    const remote = qooqiSourceDesktopIdentity(qooqiDesktopIdentity("remote"));
    expect(remote).toEqual({
      ...qooqiDesktopIdentity("remote"),
      displayName: "Qooqi Remote (Source)",
      bundleId: `${QOOQI_REMOTE_BUNDLE_ID}.source`,
    });
    for (const flavor of ["development", "canary", "cua"] as const) {
      expect(qooqiSourceDesktopIdentity(qooqiDesktopIdentity(flavor))).toEqual(
        qooqiDesktopIdentity(flavor),
      );
    }
  });

  it("uses the exact packaged renderer origin and entry URL", () => {
    expect(QOOQI_DESKTOP_ORIGIN).toBe("qooqi://app");
    expect(QOOQI_DESKTOP_ENTRY_URL).toBe("qooqi://app/index.html");
  });

  it("matches the Remote update channel to prerelease tags and keeps qooqi otherwise", () => {
    expect(desktopUpdateChannel("remote")).toBe("remote");
    expect(desktopUpdateChannel("production")).toBe(QOOQI_DESKTOP_UPDATE_CHANNEL);
    expect(desktopUpdateChannel("canary")).toBe(QOOQI_DESKTOP_UPDATE_CHANNEL);
    expect(desktopUpdateChannel("development")).toBe(QOOQI_DESKTOP_UPDATE_CHANNEL);
  });

  it("gives Canary a fully separate desktop identity and storage profile", () => {
    expect(QOOQI_CANARY_BUNDLE_ID).toBe("com.emanueledipietro.qooqi.canary");
    expect(QOOQI_CANARY_DESKTOP_ORIGIN).toBe("qooqi-canary://app");
    expect(QOOQI_CANARY_DESKTOP_ENTRY_URL).toBe("qooqi-canary://app/index.html");
    expect(qooqiDesktopIdentity("canary")).toEqual({
      flavor: "canary",
      displayName: "Qooqi Canary",
      bundleId: QOOQI_CANARY_BUNDLE_ID,
      scheme: "qooqi-canary",
      origin: QOOQI_CANARY_DESKTOP_ORIGIN,
      entryUrl: QOOQI_CANARY_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "qooqi-canary",
      defaultHomeDirectoryName: ".qooqi-canary",
      usesScriptedUpdates: true,
    });
  });

  it("gives Cua a fully separate desktop identity and storage profile", () => {
    expect(QOOQI_CUA_BUNDLE_ID).toBe("com.emanueledipietro.qooqi.cua");
    expect(QOOQI_CUA_DESKTOP_ORIGIN).toBe("qooqi-cua://app");
    expect(QOOQI_CUA_DESKTOP_ENTRY_URL).toBe("qooqi-cua://app/index.html");
    expect(qooqiDesktopIdentity("cua")).toEqual({
      flavor: "cua",
      displayName: "Qooqi Cua",
      bundleId: QOOQI_CUA_BUNDLE_ID,
      scheme: "qooqi-cua",
      origin: QOOQI_CUA_DESKTOP_ORIGIN,
      entryUrl: QOOQI_CUA_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "qooqi-cua",
      defaultHomeDirectoryName: ".qooqi-cua",
      usesScriptedUpdates: true,
    });
  });

  it("gives Remote its own app, account service, protocol, storage and updater identity", () => {
    expect(qooqiDesktopIdentity("remote")).toEqual({
      flavor: "remote",
      displayName: "Qooqi Remote",
      bundleId: "com.emanueledipietro.qooqi.remote",
      scheme: "qooqi-remote",
      origin: "qooqi-remote://app",
      entryUrl: "qooqi-remote://app/index.html",
      userDataDirectoryName: "qooqi-remote",
      defaultHomeDirectoryName: ".qooqi-remote",
      defaultAccountUrl: "https://qooqi.si",
      usesScriptedUpdates: false,
    });
    expect(QOOQI_REMOTE_BUNDLE_ID).toBe("com.emanueledipietro.qooqi.remote");
    expect(resolveQooqiDesktopFlavor({ isDevelopment: false, requestedFlavor: "remote" })).toBe(
      "remote",
    );
  });

  it("selects explicit source flavors without changing packaged Stable", () => {
    expect(resolveQooqiDesktopFlavor({ isDevelopment: false })).toBe("production");
    expect(resolveQooqiDesktopFlavor({ isDevelopment: true })).toBe("development");
    expect(
      resolveQooqiDesktopFlavor({ isDevelopment: false, requestedFlavor: "development" }),
    ).toBe("production");
    expect(
      resolveQooqiDesktopFlavor({
        isDevelopment: false,
        requestedFlavor: "development",
        allowDevelopmentOverride: true,
      }),
    ).toBe("development");
    expect(resolveQooqiDesktopFlavor({ isDevelopment: false, requestedFlavor: " canary " })).toBe(
      "canary",
    );
    expect(resolveQooqiDesktopFlavor({ isDevelopment: true, requestedFlavor: "canary" })).toBe(
      "canary",
    );
    expect(resolveQooqiDesktopFlavor({ isDevelopment: false, requestedFlavor: "cua" })).toBe("cua");
    expect(resolveQooqiDesktopFlavor({ isDevelopment: true, requestedFlavor: "CUA" })).toBe("cua");
  });

  it.each([false, true])(
    "rejects a retired Beta source launch (development: %s)",
    (isDevelopment) => {
      expect(() => resolveQooqiDesktopFlavor({ isDevelopment, requestedFlavor: " beta " })).toThrow(
        "Qooqi Beta has been retired",
      );
    },
  );

  it("isolates development and Canary homes from packaged Stable", () => {
    expect(qooqiDesktopIdentity("development").defaultHomeDirectoryName).toBe(".qooqi-dev");
    expect(qooqiDesktopIdentity("canary").defaultHomeDirectoryName).toBe(".qooqi-canary");
    expect(qooqiDesktopIdentity("cua").defaultHomeDirectoryName).toBe(".qooqi-cua");
    expect(qooqiDesktopIdentity("production").defaultHomeDirectoryName).toBe(".qooqi");
  });

  it.each(["production", "canary", "cua", "remote"] as const)(
    "uses the immutable %s package flavor despite inherited source settings",
    (packagedFlavor) => {
      expect(
        resolveQooqiDesktopRuntimeFlavor({
          isPackaged: true,
          isDevelopment: true,
          packagedFlavor,
          requestedFlavor: "development",
          allowDevelopmentOverride: true,
        }),
      ).toBe(packagedFlavor);
    },
  );

  it("keeps legacy packaged Stable independent from a source shell's flavor", () => {
    expect(
      resolveQooqiDesktopRuntimeFlavor({
        isPackaged: true,
        isDevelopment: false,
        requestedFlavor: "cua",
      }),
    ).toBe("production");
  });

  it("preserves source launcher routing, including its bundled macOS bootstrap", () => {
    expect(
      resolveQooqiDesktopRuntimeFlavor({
        isPackaged: true,
        isDevelopment: false,
        requestedFlavor: "development",
        allowDevelopmentOverride: true,
      }),
    ).toBe("development");
    expect(
      resolveQooqiDesktopRuntimeFlavor({
        isPackaged: false,
        isDevelopment: true,
        requestedFlavor: "canary",
      }),
    ).toBe("canary");
  });

  it.each(["development", "CUA", "beta", null])(
    "rejects malformed packaged identity %j before opening any profile",
    (packagedFlavor) => {
      expect(() =>
        resolveQooqiDesktopRuntimeFlavor({
          isPackaged: true,
          isDevelopment: false,
          packagedFlavor,
        }),
      ).toThrow("packaged Qooqi desktop flavor is invalid");
    },
  );

  it("isolates smoke profiles only for source launches or isolated packages", () => {
    expect(canOverrideDesktopSmokeUserData({ packagedFlavor: "cua" })).toBe(true);
    expect(canOverrideDesktopSmokeUserData({ packagedFlavor: "remote" })).toBe(true);
    expect(
      canOverrideDesktopSmokeUserData({
        sourceBuildMarker: QOOQI_SOURCE_DESKTOP_BUILD_MARKER,
      }),
    ).toBe(true);
    for (const packagedFlavor of ["production", "canary", "development", null]) {
      expect(
        canOverrideDesktopSmokeUserData({
          packagedFlavor,
          sourceBuildMarker: QOOQI_SOURCE_DESKTOP_BUILD_MARKER,
        }),
      ).toBe(false);
    }
    expect(canOverrideDesktopSmokeUserData({})).toBe(false);
  });
});
