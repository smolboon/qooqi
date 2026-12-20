import { HOST_SESSION_CLOSE_AUTH_FAILED, HOST_SESSION_CLOSE_REVOKED } from "@qooqi/contracts";
import { WsCompatibilityError, type HostConnectionState } from "@qooqi/contracts";
import { AccountApiError } from "@qooqi/shared/account";
import { Schema } from "effect";
import { SessionExpiredError } from "../accountAuth";
import { HostDialError } from "./dialer";

/** A changed or absent durable trust relationship requires an explicit owner action. */
export class RemoteHostTrustError extends Error {}

const TLS_REVOKED_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_SIGNATURE_FAILURE",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);
const isWsCompatibilityError = Schema.is(WsCompatibilityError);

export function classifyConnectionFailure(error: unknown): HostConnectionState {
  for (let value: unknown = error, depth = 0; value && depth < 6; depth++) {
    if (value instanceof RemoteHostTrustError) return "revoked";
    if (value instanceof Error && "code" in value && TLS_REVOKED_CODES.has(String(value.code)))
      return "revoked";
    if (
      value instanceof HostDialError &&
      (value.detail.closeCode === HOST_SESSION_CLOSE_AUTH_FAILED ||
        value.detail.closeCode === HOST_SESSION_CLOSE_REVOKED)
    )
      return "revoked";
    if (isWsCompatibilityError(value)) return "incompatible";
    if (value instanceof SessionExpiredError) return "needs-sign-in";
    if (value instanceof AccountApiError) {
      if (
        value.code === "device_not_registered" ||
        value.code === "device_revoked" ||
        value.code === "not_host_owner"
      )
        return "revoked";
      if (value.status === 401) return "needs-sign-in";
    }
    value = value instanceof Error ? value.cause : undefined;
  }
  // Published routes can disappear temporarily while the host or connector restarts.
  return "reconnecting";
}
