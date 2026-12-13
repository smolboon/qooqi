// FILE: betaGate.ts
// Purpose: Authoritative server-side Stable beta gate for the automation DAG & durable waits feature.
// Layer: Server automation DAG runtime gate

import { AUTOMATION_DAG_BETA_FEATURE_KEY } from "@qooqi/contracts";
import { desktopFlavorFromBundleId, isBetaFeatureEnabled } from "@qooqi/shared/betaFeatures";
import {
  QOOQI_DESKTOP_BUNDLE_ID_ENV,
  type QooqiDesktopFlavor,
} from "@qooqi/shared/desktopIdentity";

import { AutomationDagError } from "./errors.ts";

export { AUTOMATION_DAG_BETA_FEATURE_KEY };

export type AutomationDagDesktopFlavor = QooqiDesktopFlavor | "unknown";

export function resolveAutomationDagDesktopFlavor(): AutomationDagDesktopFlavor {
  return desktopFlavorFromBundleId(process.env[QOOQI_DESKTOP_BUNDLE_ID_ENV]);
}

/**
 * Authoritatively checks whether `automationDag` is enabled for the active desktop flavor.
 * Stable (`production`) refuses DAG links, typed output rules, and durable waits even if
 * persisted files exist on disk, keeping pre-release state completely inert on Stable.
 */
export function isAutomationDagBetaEnabled(
  flavor: AutomationDagDesktopFlavor = resolveAutomationDagDesktopFlavor(),
): boolean {
  if (flavor === "production") {
    return false;
  }
  return isBetaFeatureEnabled(AUTOMATION_DAG_BETA_FEATURE_KEY, flavor);
}

export function createAutomationDagDisabledError(): AutomationDagError {
  return new AutomationDagError({
    code: "FEATURE_DISABLED",
    message:
      "Automation DAG chaining, typed outputs, and durable agent waits are disabled on Stable builds.",
    details: { feature: AUTOMATION_DAG_BETA_FEATURE_KEY },
  });
}
