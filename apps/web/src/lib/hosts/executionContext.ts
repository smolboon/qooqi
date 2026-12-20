import type { ExecutionEnvironmentDescriptor, RemoteExecutionScope } from "@qooqi/contracts";

export interface WindowExecutionContext {
  readonly controller: ExecutionEnvironmentDescriptor;
  readonly execution: ExecutionEnvironmentDescriptor;
  readonly remoteHostId?: string;
  readonly remote: RemoteExecutionScope | null;
}
let context: WindowExecutionContext | undefined;
let cachedNamespace: string | undefined;
let cachedKeyPrefix: string | undefined;

export function initializeExecutionContext(value: WindowExecutionContext): void {
  if (context) throw new Error("Execution context cannot change without reloading the window");
  context = Object.freeze(value);
  const remote = context.remote;
  cachedNamespace = JSON.stringify(
    remote
      ? [
          "remote",
          remote.accountAuthority,
          remote.userId,
          remote.organizationId,
          context.execution.environmentId,
        ]
      : ["local", context.execution.environmentId],
  );
  cachedKeyPrefix = `qooqi:execution:${encodeURIComponent(cachedNamespace)}:`;
}
export function readExecutionContext(): WindowExecutionContext | undefined {
  return context;
}
export function executionNamespace(): string | undefined {
  return cachedNamespace;
}
export function executionKey(key: string): string {
  return cachedKeyPrefix ? `${cachedKeyPrefix}${key}` : key;
}
export function sameRemoteExecutionScope(
  left: RemoteExecutionScope | null | undefined,
  right: RemoteExecutionScope | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.environmentId === right.environmentId &&
    left.accountAuthority === right.accountAuthority &&
    left.userId === right.userId &&
    left.organizationId === right.organizationId &&
    left.channel === right.channel
  );
}
