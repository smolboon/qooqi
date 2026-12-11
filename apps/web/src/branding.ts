// Renderer branding follows the packaged protocol defined by desktopIdentity.
import { QOOQI_REMOTE_DESKTOP_SCHEME } from "@qooqi/shared/desktopIdentity";

export const APP_BASE_NAME = "Qooqi";
const isCanaryDesktop =
  typeof window !== "undefined" && window.location?.protocol === "qooqi-canary:";
const isRemoteDesktop =
  typeof window !== "undefined" && window.location?.protocol === `${QOOQI_REMOTE_DESKTOP_SCHEME}:`;
/** Qooqi Remote shares usage and diagnostics by default. */
export const IS_REMOTE_DESKTOP = isRemoteDesktop;
export const APP_DISPLAY_NAME = isRemoteDesktop
  ? "Qooqi Remote"
  : isCanaryDesktop
    ? "Qooqi Canary"
    : import.meta.env.DEV
      ? `${APP_BASE_NAME} (Dev)`
      : APP_BASE_NAME;
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
