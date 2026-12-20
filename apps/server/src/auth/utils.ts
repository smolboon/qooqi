import type { AuthClientMetadata, AuthClientMetadataDeviceType } from "@qooqi/contracts";
import * as Crypto from "node:crypto";

const SESSION_COOKIE_NAME = "qooqi_session";

export function resolveSessionCookieName(input: {
  readonly mode: "web" | "desktop";
  readonly port: number;
}): string {
  return input.mode === "desktop" ? `${SESSION_COOKIE_NAME}_${input.port}` : SESSION_COOKIE_NAME;
}

export function base64UrlEncode(input: string | Uint8Array): string {
  const buffer =
    typeof input === "string"
      ? Buffer.from(input, "utf8")
      : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return buffer.toString("base64url");
}

export function base64UrlDecodeUtf8(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

export function signPayload(payload: string, secret: Uint8Array): string {
  return Crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

export function timingSafeEqualBase64Url(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  return (
    leftBuffer.length === rightBuffer.length && Crypto.timingSafeEqual(leftBuffer, rightBuffer)
  );
}

/** Constant-time UTF-8 string comparison that also hides token length differences. */
export function timingSafeEqualUtf8(left: string, right: string): boolean {
  const leftDigest = Crypto.createHash("sha256").update(left, "utf8").digest();
  const rightDigest = Crypto.createHash("sha256").update(right, "utf8").digest();
  return Crypto.timingSafeEqual(leftDigest, rightDigest) && left.length === right.length;
}

function normalizeNonEmptyString(value: string | null | undefined): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeIpAddress(value: string | null | undefined): string | undefined {
  const normalized = normalizeNonEmptyString(value);
  return normalized?.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
}

function inferDeviceType(lowerUserAgent: string): AuthClientMetadataDeviceType {
  if (!lowerUserAgent) return "unknown";
  if (/bot|crawler|spider|slurp|curl|wget/.test(lowerUserAgent)) return "bot";
  if (/ipad|tablet/.test(lowerUserAgent)) return "tablet";
  if (/iphone|android.+mobile|mobile/.test(lowerUserAgent)) return "mobile";
  return "desktop";
}

function inferBrowser(lowerUserAgent: string): string | undefined {
  if (!lowerUserAgent) return undefined;
  if (/edg\//.test(lowerUserAgent)) return "Edge";
  if (/opr\//.test(lowerUserAgent)) return "Opera";
  if (/firefox\//.test(lowerUserAgent)) return "Firefox";
  if (/electron\//.test(lowerUserAgent)) return "Electron";
  if (/chrome\//.test(lowerUserAgent) || /crios\//.test(lowerUserAgent)) return "Chrome";
  if (/safari\//.test(lowerUserAgent) && !/chrome\//.test(lowerUserAgent)) return "Safari";
  return undefined;
}

function inferOs(lowerUserAgent: string): string | undefined {
  if (!lowerUserAgent) return undefined;
  if (/iphone|ipad|ipod/.test(lowerUserAgent)) return "iOS";
  if (/android/.test(lowerUserAgent)) return "Android";
  if (/mac os x|macintosh/.test(lowerUserAgent)) return "macOS";
  if (/windows nt/.test(lowerUserAgent)) return "Windows";
  if (/linux/.test(lowerUserAgent)) return "Linux";
  return undefined;
}

export function deriveAuthClientMetadata(input: {
  readonly headers: Record<string, string | undefined>;
  readonly remoteAddress?: string | null;
  readonly label?: string;
}): AuthClientMetadata {
  const userAgent = normalizeNonEmptyString(input.headers["user-agent"]);
  const lowerUserAgent = userAgent?.toLowerCase() ?? "";
  const ipAddress = normalizeIpAddress(input.remoteAddress);
  const os = inferOs(lowerUserAgent);
  const browser = inferBrowser(lowerUserAgent);

  return {
    ...(input.label ? { label: input.label } : {}),
    ...(ipAddress ? { ipAddress } : {}),
    ...(userAgent ? { userAgent } : {}),
    deviceType: inferDeviceType(lowerUserAgent),
    ...(os ? { os } : {}),
    ...(browser ? { browser } : {}),
  };
}
