import { Effect } from "effect";
import { WsRpcError } from "@qooqi/contracts";
import { isBetaFeatureEnabled, NATIVE_EDITOR_BETA_FEATURE } from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";

import { SERVER_DESKTOP_FLAVOR } from "../betaFeatureGate";

export const NATIVE_EDITOR_UNAVAILABLE_CODE = "NATIVE_EDITOR_UNAVAILABLE";

export function nativeEditorUnavailableError(
  flavor: QooqiDesktopFlavor | "unknown",
): WsRpcError | null {
  if (isBetaFeatureEnabled(NATIVE_EDITOR_BETA_FEATURE, flavor)) return null;
  return new WsRpcError({
    message: "The native editor is unavailable in this build of Qooqi.",
    code: NATIVE_EDITOR_UNAVAILABLE_CODE,
    retryable: false,
  });
}

const refusal = nativeEditorUnavailableError(SERVER_DESKTOP_FLAVOR);
export const requireNativeEditor: Effect.Effect<void, WsRpcError> = refusal
  ? Effect.fail(refusal)
  : Effect.void;
