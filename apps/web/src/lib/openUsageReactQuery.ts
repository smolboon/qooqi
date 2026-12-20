import { readExecutionContext } from "./hosts/executionContext";
import type { ProviderKind } from "@qooqi/contracts";
import { queryOptions } from "@tanstack/react-query";

import { openUsageProviderIdForProvider } from "./openUsageRateLimits";

const OPEN_USAGE_BASE_URL = "http://127.0.0.1:6736";
const OPEN_USAGE_ENABLED_STORAGE_KEY = "qooqi.openUsage.enabled";
const OPEN_USAGE_FETCH_TIMEOUT_MS = 5_000;

function isOpenUsagePollingEnabled(): boolean {
  if (typeof window === "undefined" || readExecutionContext()?.remote) {
    return false;
  }
  return window.localStorage.getItem(OPEN_USAGE_ENABLED_STORAGE_KEY) === "true";
}

export const openUsageQueryKeys = {
  all: ["openUsage"] as const,
  provider: (provider: ProviderKind | null | undefined) =>
    ["openUsage", "provider", provider ?? null] as const,
};

export function openUsageProviderSnapshotQueryOptions(
  provider: ProviderKind | null | undefined,
  input: { enabled?: boolean } = {},
) {
  const providerId = openUsageProviderIdForProvider(provider);
  const openUsageEnabled = isOpenUsagePollingEnabled();

  return queryOptions({
    queryKey: openUsageQueryKeys.provider(provider),
    enabled: (input.enabled ?? true) && openUsageEnabled && providerId !== null,
    staleTime: 15_000,
    refetchInterval: 15_000,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: async ({ signal }): Promise<unknown | null> => {
      if (!providerId || readExecutionContext()?.remote) return null;

      try {
        const timeoutSignal =
          typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(OPEN_USAGE_FETCH_TIMEOUT_MS)
            : undefined;
        const requestSignal =
          signal && timeoutSignal && typeof AbortSignal.any === "function"
            ? AbortSignal.any([signal, timeoutSignal])
            : (signal ?? timeoutSignal);
        const response = await fetch(
          `${OPEN_USAGE_BASE_URL}/v1/usage/${providerId}`,
          requestSignal ? { signal: requestSignal } : undefined,
        );
        if (response.status === 204 || response.status === 404 || !response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        return await response.json();
      } catch {
        return null;
      }
    },
  });
}
