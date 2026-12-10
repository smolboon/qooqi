// FILE: hostedServices.ts
// Purpose: Keeps the placeholder qooqi.dev origin from being contacted unless an operator opts in.
// Layer: Shared runtime policy. No Effect dependency, so edge apps can import it directly.

/** Not a live service. Config may name this origin; clients must not fetch it by default. */
export const QOOQI_PLACEHOLDER_ORIGIN = "https://qooqi.dev";

/** Set to `1`, `true`, or `yes` to allow requests to the placeholder origin. */
export const QOOQI_ENABLE_HOSTED_SERVICES_ENV = "QOOQI_ENABLE_HOSTED_SERVICES";

export function hostedServicesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[QOOQI_ENABLE_HOSTED_SERVICES_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

/** True for `qooqi.dev` and any subdomain. Other hosts, including operator URLs, are unaffected. */
export function isPlaceholderHostedUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "qooqi.dev" || host.endsWith(".qooqi.dev");
}

/**
 * Placeholder origins stay offline unless {@link QOOQI_ENABLE_HOSTED_SERVICES_ENV} is set
 * on `env` or, when `env` is a narrower snapshot, on `process.env`.
 */
export function hostedFetchBlocked(value: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isPlaceholderHostedUrl(value)) return false;
  if (hostedServicesEnabled(env)) return false;
  if (env !== process.env && hostedServicesEnabled()) return false;
  return true;
}
