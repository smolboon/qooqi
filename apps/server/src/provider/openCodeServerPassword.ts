import type { ProviderInstanceId, ProviderKind } from "@qooqi/contracts";

export function canUseDefaultOpenCodeServerPassword(
  provider: ProviderKind,
  instanceId: ProviderInstanceId | string | undefined,
): boolean {
  return instanceId === undefined || instanceId === provider;
}
