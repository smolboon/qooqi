import {
  RemoteConnectionUnavailable,
  WS_CLIENT_REQUIRED_CAPABILITIES,
  WS_COMPATIBILITY_QUERY,
  WS_FEATURE_PATH,
  WS_FEATURE_UNCOMPRESSED_QUERY,
  WS_NEGOTIATE_HTTP_PATH,
  WS_NEGOTIATE_QUERY,
  WS_PROTOCOL_EPOCH,
  WS_PROTOCOL_MAX_REVISION,
  WS_PROTOCOL_MIN_REVISION,
  WsBootstrapNegotiateResult,
  WsCompatibilityError,
} from "@qooqi/contracts";
import { Option, Schema } from "effect";

import { APP_VERSION } from "./branding";
import { readWorkspaceFrame } from "./lib/hosts/workspaceFrame";

export const MAX_REMOTE_RECONNECT_RETRY_MS = 60_000;

function resolveRpcUrl(rawUrl: string, path: string): string {
  const url = new URL(rawUrl);
  // The endpoint is captured at construction so controller requests never inherit a remote prefix.
  const prefix = url.pathname.endsWith(WS_FEATURE_PATH)
    ? url.pathname.slice(0, -WS_FEATURE_PATH.length)
    : url.pathname.replace(/\/$/, "");
  url.pathname = `${prefix}${path}`;
  return url.toString();
}

export function rawSocketUrl(explicitUrl: string | null): string {
  if (explicitUrl) return explicitUrl;
  const bridgeUrl = readWorkspaceFrame()?.controllerWsUrl ?? window.desktopBridge?.getWsUrl();
  const envUrl = import.meta.env.VITE_WS_URL as string | undefined;
  return bridgeUrl && bridgeUrl.length > 0
    ? bridgeUrl
    : envUrl && envUrl.length > 0
      ? envUrl
      : `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.hostname}:${window.location.port}`;
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const LOCAL_BACKEND_UNCOMPRESSED_STORAGE_KEY = "qooqi:local-backend-uncompressed";

export function readLocalBackendUncompressedOverride(): boolean {
  try {
    return window.localStorage?.getItem(LOCAL_BACKEND_UNCOMPRESSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/** Loopback alone is not enough: an SSH tunnel or local proxy also looks like 127.0.0.1, so browsers need the declared override. */
export function shouldDeclineCompressionForLocalBackend(input: {
  readonly constructedWithUrl: boolean;
  readonly socketUrl: string;
  readonly inWorkspaceFrame: boolean;
  readonly desktopWsUrl: string | null | undefined;
  readonly browserOverride: boolean;
}): boolean {
  if (input.constructedWithUrl || input.inWorkspaceFrame) return false;
  let url: URL;
  try {
    url = new URL(input.socketUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "ws:" || !LOOPBACK_HOSTNAMES.has(url.hostname)) return false;
  if (url.pathname.startsWith("/ws/remote/")) return false;
  if (input.desktopWsUrl) return input.desktopWsUrl === input.socketUrl;
  return input.browserOverride;
}

export function makeSocketUrl(explicitUrl: string | null, path: string): string {
  return resolveRpcUrl(rawSocketUrl(explicitUrl), path);
}

export function makeFeatureSocketUrl(
  explicitUrl: string | null,
  compatibility: WsBootstrapNegotiateResult,
  options: { readonly declineCompression?: boolean } = {},
): string {
  const url = new URL(makeSocketUrl(explicitUrl, WS_FEATURE_PATH));
  url.searchParams.set(WS_COMPATIBILITY_QUERY.clientBuild, APP_VERSION);
  url.searchParams.set(WS_COMPATIBILITY_QUERY.protocolEpoch, String(compatibility.protocolEpoch));
  url.searchParams.set(
    WS_COMPATIBILITY_QUERY.protocolRevision,
    String(compatibility.negotiatedRevision),
  );
  url.searchParams.set(WS_COMPATIBILITY_QUERY.serverInstanceId, compatibility.serverInstanceId);
  if (compatibility.remoteAttachmentId)
    url.searchParams.set("remoteAttachment", compatibility.remoteAttachmentId);
  else if (options.declineCompression)
    url.searchParams.set(WS_FEATURE_UNCOMPRESSED_QUERY.name, WS_FEATURE_UNCOMPRESSED_QUERY.value);
  return url.toString();
}

export function makeNegotiateHttpUrl(explicitUrl: string | null): string {
  const url = new URL(makeSocketUrl(explicitUrl, WS_NEGOTIATE_HTTP_PATH));
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.searchParams.set(WS_NEGOTIATE_QUERY.clientBuild, APP_VERSION);
  url.searchParams.set(WS_NEGOTIATE_QUERY.protocolEpoch, String(WS_PROTOCOL_EPOCH));
  url.searchParams.set(WS_NEGOTIATE_QUERY.minRevision, String(WS_PROTOCOL_MIN_REVISION));
  url.searchParams.set(WS_NEGOTIATE_QUERY.maxRevision, String(WS_PROTOCOL_MAX_REVISION));
  for (const capability of WS_CLIENT_REQUIRED_CAPABILITIES) {
    url.searchParams.append(WS_NEGOTIATE_QUERY.requiredCapability, capability);
  }
  return url.toString();
}

export class RemoteConnectionUnavailableError extends Error {
  constructor(readonly state: typeof RemoteConnectionUnavailable.Type.state) {
    super("Remote host negotiation unavailable");
    this.name = "RemoteConnectionUnavailableError";
  }
}

export class RemoteNegotiationCooldownError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("Remote host is waiting for its retry deadline");
  }
}

const NEGOTIATE_HTTP_TIMEOUT_MS = 5_000;

export async function negotiateOverHttp(
  explicitUrl: string | null,
  lifetimeSignal?: AbortSignal,
): Promise<WsBootstrapNegotiateResult | null> {
  // Browsers apply no default fetch timeout; a stalled connection would wedge the transport and skip the bootstrap fallback.
  const remote = new URL(rawSocketUrl(explicitUrl)).pathname.startsWith("/ws/remote/");
  const deadline = AbortSignal.timeout(remote ? 60_000 : NEGOTIATE_HTTP_TIMEOUT_MS);
  const signal = lifetimeSignal ? AbortSignal.any([lifetimeSignal, deadline]) : deadline;
  let response: Response;
  try {
    response = await fetch(makeNegotiateHttpUrl(explicitUrl), { cache: "no-store", signal });
  } catch {
    return null;
  }
  if (response.status === 426) {
    const body: unknown = await response.json().catch(() => null);
    const issue = Schema.decodeUnknownOption(WsCompatibilityError)(body);
    if (Option.isSome(issue)) throw issue.value;
    throw new Error("WebSocket negotiation was refused with an unreadable 426 response.");
  }
  if (remote && response.status === 409) {
    const body: unknown = await response.json().catch(() => null);
    const unavailable = Schema.decodeUnknownOption(RemoteConnectionUnavailable)(body);
    if (Option.isSome(unavailable)) {
      throw new RemoteConnectionUnavailableError(unavailable.value.state);
    }
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.ok) {
    // Release the error body immediately so the legacy bootstrap is not held by a possibly stalled body.
    void response.body?.cancel().catch(() => undefined);
    if (remote && response.status === 503) {
      const retryAfter = response.headers.get("Retry-After");
      if (retryAfter && /^\d+$/.test(retryAfter)) {
        const retryAfterMs = Number(retryAfter) * 1_000;
        if (Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0) {
          throw new RemoteNegotiationCooldownError(
            Math.min(retryAfterMs, MAX_REMOTE_RECONNECT_RETRY_MS),
          );
        }
      }
    }
    return null;
  }
  const body: unknown = await response.json().catch(() => null);
  const result = Schema.decodeUnknownOption(WsBootstrapNegotiateResult)(body);
  return Option.isSome(result) ? result.value : null;
}

const TERMINAL_COMPATIBILITY_ERROR_CODES = new Set([
  "WS_NEGOTIATION_REQUIRED",
  "WS_PROTOCOL_INCOMPATIBLE",
  "WS_CAPABILITIES_INCOMPATIBLE",
]);

export function isTerminalCompatibilityFailure(error: unknown): boolean {
  return (
    (Schema.is(WsCompatibilityError)(error) && error.retryable === false) ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string" &&
      TERMINAL_COMPATIBILITY_ERROR_CODES.has(error.code))
  );
}

export function isTerminalConnectionFailure(error: unknown): boolean {
  return error instanceof RemoteConnectionUnavailableError || isTerminalCompatibilityFailure(error);
}

/** Compare against the last successful identity: a failed reconnect clears the negotiation and would hide a server restore. */
export function serverIdentityChanged(
  lastKnownServerInstanceId: string | null,
  negotiatedServerInstanceId: string,
): boolean {
  return (
    lastKnownServerInstanceId !== null && lastKnownServerInstanceId !== negotiatedServerInstanceId
  );
}

export function getTerminalCompatibilityError(error: unknown): WsCompatibilityError | null {
  return Schema.is(WsCompatibilityError)(error) && error.retryable === false ? error : null;
}
