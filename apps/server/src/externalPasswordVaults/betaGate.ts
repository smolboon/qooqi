// FILE: betaGate.ts
// Purpose: Authoritative fail-closed Stable beta gate for external password manager vaults.
// Layer: Server external password vaults runtime gate

import { EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY } from "@qooqi/contracts";
import { desktopFlavorFromBundleId, isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";

import { ExternalPasswordVaultError } from "./errors.ts";

export { EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY };

export type ExternalPasswordVaultDesktopFlavor = QooqiDesktopFlavor | "unknown";

export function resolveExternalPasswordVaultDesktopFlavor(): ExternalPasswordVaultDesktopFlavor {
  return desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
}

/**
 * Authoritatively checks whether `externalPasswordVaults` is enabled for the active desktop flavor.
 * Fails closed on Stable (`production`) even prior to shared registry synchronization, while
 * remaining compatible with `isBetaFeatureEnabled("externalPasswordVaults", flavor)`.
 */
export function isExternalPasswordVaultsBetaEnabled(
  flavor: ExternalPasswordVaultDesktopFlavor = resolveExternalPasswordVaultDesktopFlavor(),
): boolean {
  return isBetaFeatureEnabled(EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY, flavor);
}

export function createExternalPasswordVaultsDisabledError(): ExternalPasswordVaultError {
  return new ExternalPasswordVaultError({
    code: "FEATURE_DISABLED",
    message: "External password manager vaults are disabled on Stable builds.",
    details: { feature: EXTERNAL_PASSWORD_VAULTS_BETA_FEATURE_KEY },
  });
}
