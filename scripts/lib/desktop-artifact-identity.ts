// FILE: desktop-artifact-identity.ts
// Purpose: Keeps packaged metadata, native identity and artifact names aligned.
import {
  qooqiDesktopIdentity,
  type QooqiPackagedDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";

export function createDesktopArtifactIdentity(input: {
  readonly platform: "mac" | "linux" | "win";
  readonly flavor: QooqiPackagedDesktopFlavor;
}) {
  // Stable's NSIS GUID deliberately survives public bundle ID changes. An
  // experimental installer must not register itself as that same product;
  // Remote has its own installer GUID.
  if (input.platform === "win" && !["production", "remote"].includes(input.flavor)) {
    throw new Error("Isolated desktop flavors are currently supported on macOS and Linux only.");
  }
  const identity = qooqiDesktopIdentity(input.flavor);
  const suffix = input.flavor === "production" ? "" : `-${input.flavor}`;
  return {
    identity,
    packageMetadata: {
      name: `qooqi-desktop${suffix}`,
      productName: identity.displayName,
      qooqiDesktopFlavor: input.flavor,
      // Electron takes the Wayland app_id and X11 WM_CLASS from desktopName. Pin it to the
      // Linux executable/desktop-entry/StartupWMClass name instead of the slug Electron
      // derives from productName, so GNOME can match the window to this flavor's entry.
      ...(input.platform === "linux"
        ? { desktopName: `${identity.userDataDirectoryName}.desktop` }
        : {}),
    },
    buildConfig: {
      appId: identity.bundleId,
      productName: identity.displayName,
      artifactName: `${identity.displayName.replaceAll(" ", "-")}-\${version}-\${arch}.\${ext}`,
      ...(input.flavor !== "production"
        ? { protocols: [{ name: identity.displayName, schemes: [identity.scheme] }] }
        : {}),
    },
    releaseDirectoryName: `release${suffix}`,
  };
}
