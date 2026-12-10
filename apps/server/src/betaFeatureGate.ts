// FILE: betaFeatureGate.ts
// Purpose: The server's read of the shared pre-release feature list (historical "Beta" name).
// Layer: Runtime gate (consumed by settings projection and provider messaging)
// Exports: SERVER_DESKTOP_FLAVOR, isServerBetaFeatureEnabled

import { desktopFlavorFromBundleId, isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import { QOOQI_DESKTOP_BUNDLE_ID_ENV } from "@qooqi/shared/desktopIdentity";

/** The hosting desktop's flavor; "unknown" (non-desktop hosts) keeps listed features on. */
export const SERVER_DESKTOP_FLAVOR = desktopFlavorFromBundleId(
  process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV],
);

export const isServerBetaFeatureEnabled = (feature: string): boolean =>
  isBetaFeatureEnabled(feature, SERVER_DESKTOP_FLAVOR);
