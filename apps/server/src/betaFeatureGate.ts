import { desktopFlavorFromBundleId, isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import { QOOQI_DESKTOP_BUNDLE_ID_ENV } from "@qooqi/shared/desktopIdentity";

export const SERVER_DESKTOP_FLAVOR = desktopFlavorFromBundleId(
  process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV],
);

export const isServerBetaFeatureEnabled = (feature: string): boolean =>
  isBetaFeatureEnabled(feature, SERVER_DESKTOP_FLAVOR);
