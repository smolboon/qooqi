import { describe, expect, it } from "vitest";

import {
  resolveQooqiDesktopRuntimeFlavor,
  QOOQI_PACKAGED_DESKTOP_FLAVORS,
  qooqiDesktopIdentity,
} from "@qooqi/shared/desktopIdentity";
import { createDesktopArtifactIdentity } from "./lib/desktop-artifact-identity.ts";

describe("desktop artifact identity", () => {
  it.each(["mac", "win"] as const)(
    "preserves the production %s package and artifact names",
    (platform) => {
      const result = createDesktopArtifactIdentity({ platform, flavor: "production" });
      expect(result.packageMetadata).toEqual({
        name: "qooqi-desktop",
        productName: "Qooqi",
        qooqiDesktopFlavor: "production",
      });
      expect(result.buildConfig).toEqual({
        appId: "com.emanueledipietro.qooqi",
        productName: "Qooqi",
        artifactName: "Qooqi-${version}-${arch}.${ext}",
      });
      expect(result.releaseDirectoryName).toBe("release");
      expect(result.identity.usesScriptedUpdates).toBe(false);
    },
  );

  it.each(["canary", "cua"] as const)(
    "keeps packaged %s metadata, native identity, origin, storage and updater policy aligned",
    (flavor) => {
      const result = createDesktopArtifactIdentity({ platform: "mac", flavor });
      const packagedJson = JSON.parse(JSON.stringify(result.packageMetadata));
      const runtimeFlavor = resolveQooqiDesktopRuntimeFlavor({
        isPackaged: true,
        isDevelopment: false,
        packagedFlavor: packagedJson.qooqiDesktopFlavor,
        requestedFlavor: "production",
      });
      const runtimeIdentity = qooqiDesktopIdentity(runtimeFlavor);
      expect(runtimeIdentity).toEqual(result.identity);
      expect(result.buildConfig.appId).toBe(runtimeIdentity.bundleId);
      expect(result.packageMetadata.productName).toBe(result.buildConfig.productName);
      expect(result.packageMetadata.name).toBe(`qooqi-desktop-${flavor}`);
      expect(result.buildConfig.protocols).toEqual([
        { name: runtimeIdentity.displayName, schemes: [runtimeIdentity.scheme] },
      ]);
      expect(runtimeIdentity.userDataDirectoryName).toBe(`qooqi-${flavor}`);
      expect(runtimeIdentity.defaultHomeDirectoryName).toBe(`.qooqi-${flavor}`);
      expect(runtimeIdentity.usesScriptedUpdates).toBe(true);
      expect(result.releaseDirectoryName).toBe(`release-${flavor}`);
      expect(result.buildConfig.artifactName).not.toBe("Qooqi-${version}-${arch}.${ext}");
    },
  );

  it.each(["mac", "win", "linux"] as const)(
    "carries Remote identity from the %s package into runtime",
    (platform) => {
      const result = createDesktopArtifactIdentity({ platform, flavor: "remote" });
      const runtimeFlavor = resolveQooqiDesktopRuntimeFlavor({
        isPackaged: true,
        isDevelopment: false,
        packagedFlavor: result.packageMetadata.qooqiDesktopFlavor,
        requestedFlavor: "production",
      });
      expect(qooqiDesktopIdentity(runtimeFlavor)).toEqual(result.identity);
      expect(result.buildConfig).toMatchObject({
        appId: "com.emanueledipietro.qooqi.remote",
        productName: "Qooqi Remote",
        artifactName: "Qooqi-Remote-${version}-${arch}.${ext}",
        protocols: [{ name: "Qooqi Remote", schemes: ["qooqi-remote"] }],
      });
      expect(result.releaseDirectoryName).toBe("release-remote");
      expect(result.identity.usesScriptedUpdates).toBe(false);
    },
  );

  it.each(QOOQI_PACKAGED_DESKTOP_FLAVORS)(
    "pins the %s Linux desktopName to its own desktop entry and leaves macOS and Windows alone",
    (flavor) => {
      const linux = createDesktopArtifactIdentity({ platform: "linux", flavor });
      expect(linux.packageMetadata.desktopName).toBe(
        `${linux.identity.userDataDirectoryName}.desktop`,
      );
      expect(
        createDesktopArtifactIdentity({ platform: "mac", flavor }).packageMetadata,
      ).not.toHaveProperty("desktopName");
    },
  );

  it.each(["canary", "cua"] as const)(
    "refuses %s on Windows until it has an isolated installer registration",
    (flavor) => {
      expect(() => createDesktopArtifactIdentity({ platform: "win", flavor })).toThrow(
        "macOS and Linux only",
      );
    },
  );
});
