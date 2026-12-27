// FILE: hostedServices.ts
// Purpose: Keeps the qooqi.si origin offline until an operator opts in. Nothing is deployed there yet.
// Layer: Shared runtime policy. No Effect dependency, so edge apps can import it directly.

/** Owned origin (qooqi.si). Nothing is deployed yet, so clients must not fetch it by default. */
export const QOOQI_PLACEHOLDER_ORIGIN = "https://qooqi.si";

/** Set to `1`, `true`, or `yes` to allow requests to qooqi.si. Default off. */
export const QOOQI_ENABLE_HOSTED_SERVICES_ENV = "QOOQI_ENABLE_HOSTED_SERVICES";

type EnvMap = Readonly<Record<string, string | undefined>>;

const EMPTY_ENV: EnvMap = {};

function readDefaultEnv(): EnvMap {
  return typeof process !== "undefined" && process.env ? process.env : EMPTY_ENV;
}

export function hostedServicesEnabled(env: EnvMap = readDefaultEnv()): boolean {
  const value = env[QOOQI_ENABLE_HOSTED_SERVICES_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

/** True for `qooqi.si` and any subdomain. Other hosts, including operator URLs, are unaffected. */
export function isPlaceholderHostedUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "qooqi.si" || host.endsWith(".qooqi.si");
}

/**
 * qooqi.si stays offline unless {@link QOOQI_ENABLE_HOSTED_SERVICES_ENV} is set
 * on `env` or, when `env` is a narrower snapshot, on `process.env`.
 */
export function hostedFetchBlocked(value: string, env: EnvMap = readDefaultEnv()): boolean {
  if (!isPlaceholderHostedUrl(value)) return false;
  if (hostedServicesEnabled(env)) return false;
  const processEnv = readDefaultEnv();
  if (env !== processEnv && hostedServicesEnabled(processEnv)) return false;
  return true;
}
