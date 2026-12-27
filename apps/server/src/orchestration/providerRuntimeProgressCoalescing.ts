import { isToolLifecycleItemType, type ProviderRuntimeEvent } from "@qooqi/contracts";

export const PROVIDER_RUNTIME_PROGRESS_WINDOW_MS = 50;

function progressIdentity(event: ProviderRuntimeEvent): string | undefined {
  switch (event.type) {
    case "turn.diff.updated":
      return event.turnId || undefined;
    case "tool.progress":
      return event.payload.toolUseId || undefined;
    case "item.updated":
      if (
        event.payload.status !== "inProgress" ||
        !isToolLifecycleItemType(event.payload.itemType) ||
        event.payload.itemType === "collab_agent_tool_call"
      ) {
        return undefined;
      }
      return event.itemId || undefined;
    default:
      return undefined;
  }
}

function serializeProgressKey(event: ProviderRuntimeEvent, identity: string): string {
  return JSON.stringify([
    event.provider,
    event.providerInstanceId ?? null,
    event.lifecycleGeneration ?? null,
    event.threadId,
    event.turnId ?? null,
    event.providerRefs?.providerThreadId ?? null,
    event.type,
    identity,
  ]);
}

function sameProgressScope(a: ProviderRuntimeEvent, b: ProviderRuntimeEvent): boolean {
  return (
    a.type === b.type &&
    a.provider === b.provider &&
    (a.turnId ?? null) === (b.turnId ?? null) &&
    (a.providerInstanceId ?? null) === (b.providerInstanceId ?? null) &&
    (a.lifecycleGeneration ?? null) === (b.lifecycleGeneration ?? null) &&
    (a.providerRefs?.providerThreadId ?? null) === (b.providerRefs?.providerThreadId ?? null)
  );
}

/** Only complete snapshots qualify; task.progress can append phases or reasoning sections, so it stays lossless. */
export function providerRuntimeProgressKey(event: ProviderRuntimeEvent): string | undefined {
  const identity = progressIdentity(event);
  return identity === undefined ? undefined : serializeProgressKey(event, identity);
}
export function providerRuntimeCommandProgressKey(event: ProviderRuntimeEvent): string | undefined {
  const isCommand =
    (event.type === "item.updated" && event.payload.itemType === "command_execution") ||
    (event.provider === "claudeAgent" &&
      event.type === "tool.progress" &&
      event.payload.toolName === "Bash");
  return isCommand && event.turnId !== undefined ? providerRuntimeProgressKey(event) : undefined;
}

function closesTurnDiffRun(event: ProviderRuntimeEvent): boolean {
  return (
    event.type === "turn.completed" ||
    event.type === "turn.aborted" ||
    event.type === "session.exited" ||
    event.type === "runtime.error"
  );
}

/** Keep the newest snapshot per identity in each thread's run; survivors keep global order and callers still ACK every raw row. */
export function coalesceProviderRuntimeProgress<A extends { readonly event: ProviderRuntimeEvent }>(
  page: ReadonlyArray<A>,
): ReadonlyArray<A> {
  const length = page.length;
  if (length <= 1) {
    return page;
  }
  const kept = new Uint8Array(length);
  let droppedCount = 0;
  // Key each thread's run directly by the raw `identity` string to avoid
  // per-event `JSON.stringify` allocations; sentinel `-1` promotes an identity
  // that collides across distinct provider/turn/generation scopes into a lazy
  // serialized-key fallback map.
  let latestByThread: Map<string, Map<string, number>> | undefined;
  let fallbackByThread: Map<string, Map<string, number>> | undefined;
  let latestTurnDiffByThread: Map<string, Map<string, number>> | undefined;
  let fallbackTurnDiffByThread: Map<string, Map<string, number>> | undefined;

  const recordInRun = (
    byThread: Map<string, Map<string, number>>,
    getFallbackByThread: () => Map<string, Map<string, number>>,
    threadId: string,
    identity: string,
    event: ProviderRuntimeEvent,
    index: number,
  ): void => {
    let latest = byThread.get(threadId);
    if (latest === undefined) {
      latest = new Map();
      byThread.set(threadId, latest);
      latest.set(identity, index);
      return;
    }
    const previousIndex = latest.get(identity);
    if (previousIndex === undefined) {
      latest.set(identity, index);
      return;
    }
    if (previousIndex >= 0) {
      const previousEvent = page[previousIndex]!.event;
      if (sameProgressScope(previousEvent, event)) {
        kept[previousIndex] = 0;
        droppedCount += 1;
        latest.set(identity, index);
        return;
      }
      // Same identity under a different scope (provider/turn/instance/generation):
      // promote this identity to exact serialized keys for this run.
      const fallbackMapByThread = getFallbackByThread();
      let fallback = fallbackMapByThread.get(threadId);
      if (fallback === undefined) {
        fallback = new Map();
        fallbackMapByThread.set(threadId, fallback);
      }
      fallback.set(serializeProgressKey(previousEvent, identity), previousIndex);
      fallback.set(serializeProgressKey(event, identity), index);
      latest.set(identity, -1);
      return;
    }
    const fallbackMapByThread = getFallbackByThread();
    let fallback = fallbackMapByThread.get(threadId);
    if (fallback === undefined) {
      fallback = new Map();
      fallbackMapByThread.set(threadId, fallback);
    }
    const key = serializeProgressKey(event, identity);
    const fallbackPrevious = fallback.get(key);
    if (fallbackPrevious !== undefined) {
      kept[fallbackPrevious] = 0;
      droppedCount += 1;
    }
    fallback.set(key, index);
  };

  for (let index = 0; index < length; index += 1) {
    const event = page[index]!.event;
    const identity = progressIdentity(event);
    const threadId = event.threadId;

    if (event.type === "turn.diff.updated" && identity !== undefined) {
      latestTurnDiffByThread ??= new Map();
      recordInRun(
        latestTurnDiffByThread,
        () => {
          fallbackTurnDiffByThread ??= new Map();
          return fallbackTurnDiffByThread;
        },
        threadId,
        identity,
        event,
        index,
      );
      kept[index] = 1;
      continue;
    }

    if (latestTurnDiffByThread !== undefined && closesTurnDiffRun(event)) {
      latestTurnDiffByThread.get(threadId)?.clear();
      fallbackTurnDiffByThread?.get(threadId)?.clear();
    }

    if (identity === undefined) {
      if (latestByThread !== undefined) {
        latestByThread.get(threadId)?.clear();
        fallbackByThread?.get(threadId)?.clear();
      }
    } else {
      latestByThread ??= new Map();
      recordInRun(
        latestByThread,
        () => {
          fallbackByThread ??= new Map();
          return fallbackByThread;
        },
        threadId,
        identity,
        event,
        index,
      );
    }
    kept[index] = 1;
  }

  if (droppedCount === 0) {
    return page;
  }
  const survivors: A[] = [];
  for (let index = 0; index < length; index += 1) {
    if (kept[index] === 1) {
      survivors.push(page[index]!);
    }
  }
  return survivors;
}
