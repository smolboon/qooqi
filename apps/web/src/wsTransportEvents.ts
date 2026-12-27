import type { ThreadId, WsCompatibilityError } from "@qooqi/contracts";

export type WsTransportState = "connecting" | "open" | "closed" | "incompatible" | "disposed";

export const QOOQI_WS_TRANSPORT_STATE_EVENT = "qooqi:ws-transport-state";
export const QOOQI_WS_COMPATIBILITY_ISSUE_EVENT = "qooqi:ws-compatibility-issue";

let latestCompatibilityIssue: WsCompatibilityError | null = null;
let latestTransportState: WsTransportState | null = null;

export function readLatestWsTransportState(): WsTransportState | null {
  return latestTransportState;
}

const turnSettlements = new Map<symbol, ThreadId>();
const settlementListeners = new Set<() => void>();
let settlingThreadIds: ReadonlySet<ThreadId> = new Set();

export function getWsSettlingThreadIds(): ReadonlySet<ThreadId> {
  return settlingThreadIds;
}

export function subscribeWsTurnSettlements(listener: () => void): () => void {
  settlementListeners.add(listener);
  return () => {
    settlementListeners.delete(listener);
  };
}

export function trackWsTurnSettlement(threadId: ThreadId): () => void {
  const token = Symbol();
  const notify = () => {
    settlingThreadIds = new Set(turnSettlements.values());
    for (const listener of settlementListeners) {
      try {
        listener();
      } catch {}
    }
  };
  turnSettlements.set(token, threadId);
  notify();
  return () => {
    if (turnSettlements.delete(token)) notify();
  };
}

export interface WsTransportStateEventDetail {
  state: WsTransportState;
}

export interface WsCompatibilityIssueEventDetail {
  issue: WsCompatibilityError | null;
}

export function emitWsTransportState(state: WsTransportState): void {
  latestTransportState = state;
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function" ||
    typeof CustomEvent === "undefined"
  ) {
    return;
  }

  window.dispatchEvent(
    new CustomEvent<WsTransportStateEventDetail>(QOOQI_WS_TRANSPORT_STATE_EVENT, {
      detail: { state },
    }),
  );
}

export function addWsTransportStateListener(
  listener: (state: WsTransportState) => void,
  options?: { readonly replayCurrent?: boolean },
): () => void {
  if (options?.replayCurrent && latestTransportState) {
    listener(latestTransportState);
  }
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }

  const handleStateChange = (event: Event) => {
    const detail = (event as CustomEvent<WsTransportStateEventDetail>).detail;
    if (!detail) return;
    listener(detail.state);
  };

  window.addEventListener(QOOQI_WS_TRANSPORT_STATE_EVENT, handleStateChange);
  return () => {
    window.removeEventListener(QOOQI_WS_TRANSPORT_STATE_EVENT, handleStateChange);
  };
}

export function readLatestWsCompatibilityIssue(): WsCompatibilityError | null {
  return latestCompatibilityIssue;
}

export function emitWsCompatibilityIssue(issue: WsCompatibilityError | null): void {
  latestCompatibilityIssue = issue;
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function" ||
    typeof CustomEvent === "undefined"
  ) {
    return;
  }
  window.dispatchEvent(
    new CustomEvent<WsCompatibilityIssueEventDetail>(QOOQI_WS_COMPATIBILITY_ISSUE_EVENT, {
      detail: { issue },
    }),
  );
}

export function addWsCompatibilityIssueListener(
  listener: (issue: WsCompatibilityError | null) => void,
  options?: { readonly replayCurrent?: boolean },
): () => void {
  if (options?.replayCurrent) listener(latestCompatibilityIssue);
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  const handleIssue = (event: Event) => {
    const detail = (event as CustomEvent<WsCompatibilityIssueEventDetail>).detail;
    if (!detail) return;
    listener(detail.issue);
  };
  window.addEventListener(QOOQI_WS_COMPATIBILITY_ISSUE_EVENT, handleIssue);
  return () => {
    window.removeEventListener(QOOQI_WS_COMPATIBILITY_ISSUE_EVENT, handleIssue);
  };
}
