export type AgentGatewayJsonRpcRequestId = string | number | null;

export interface AgentGatewayInFlightRequestRegistration {
  readonly sessionKey: string;
  readonly turnId: string | null;
  readonly requestId: AgentGatewayJsonRpcRequestId;
  readonly cancel: () => Promise<void>;
}

export interface AgentGatewayInFlightRequestSelector {
  readonly sessionKey: string;
  readonly turnId?: string;
  readonly requestId?: AgentGatewayJsonRpcRequestId;
}

export interface AgentGatewayInFlightRequestRegistry {
  readonly register: (registration: AgentGatewayInFlightRequestRegistration) => () => void;
  readonly cancel: (selector: AgentGatewayInFlightRequestSelector) => AgentGatewayCancellation;
  readonly cancelTurn: (sessionKey: string, turnId: string) => AgentGatewayCancellation;
  readonly revokeSession: (sessionKey: string) => AgentGatewayCancellation;
}

export interface AgentGatewayCancellation {
  readonly count: number;
  readonly settled: Promise<void>;
}

interface RegisteredRequest extends AgentGatewayInFlightRequestRegistration {}

const MAX_CANCELLED_TURN_SESSIONS = 1_024;
const MAX_CANCELLED_TURNS_PER_SESSION = 512;

/**
 * Process-local cancellation ownership for MCP calls.
 *
 * MCP clients are allowed to omit `notifications/cancelled` when their parent
 * operation is interrupted. The provider adapter therefore cancels the turn
 * directly through this registry. Interrupted turn ids are retained for the
 * lifetime of the provider session so a request racing with Stop is cancelled
 * at registration instead of escaping the first cancellation sweep.
 */
export function makeAgentGatewayInFlightRequestRegistry(): AgentGatewayInFlightRequestRegistry {
  const requestsBySession = new Map<string, Set<RegisteredRequest>>();
  const cancelledTurns = new Map<string, Set<string>>();

  const removeRequest = (request: RegisteredRequest): void => {
    const sessionRequests = requestsBySession.get(request.sessionKey);
    if (!sessionRequests) return;
    sessionRequests.delete(request);
    if (sessionRequests.size === 0) requestsBySession.delete(request.sessionKey);
  };

  const cancel = (selector: AgentGatewayInFlightRequestSelector): AgentGatewayCancellation => {
    const sessionRequests = requestsBySession.get(selector.sessionKey);
    if (!sessionRequests || sessionRequests.size === 0) {
      return { count: 0, settled: Promise.resolve() };
    }
    const matches: RegisteredRequest[] = [];
    for (const request of sessionRequests) {
      if (
        (selector.turnId === undefined || request.turnId === selector.turnId) &&
        (selector.requestId === undefined || request.requestId === selector.requestId)
      ) {
        matches.push(request);
      }
    }
    if (matches.length === 0) {
      return { count: 0, settled: Promise.resolve() };
    }
    for (const request of matches) {
      sessionRequests.delete(request);
    }
    if (sessionRequests.size === 0) {
      requestsBySession.delete(selector.sessionKey);
    }
    const cancellations = matches.map((request) => {
      try {
        return request.cancel();
      } catch {
        // Cancellation is best-effort at this synchronous boundary. Each
        // request still owns its cleanup/finalizers and the caller must never
        // be prevented from interrupting the provider turn itself.
        return Promise.resolve();
      }
    });
    return {
      count: matches.length,
      settled: Promise.allSettled(cancellations).then(() => undefined),
    };
  };

  return {
    register: (registration) => {
      if (
        registration.turnId !== null &&
        cancelledTurns.get(registration.sessionKey)?.has(registration.turnId)
      ) {
        try {
          void registration.cancel();
        } catch {
          // Best-effort cancellation at registration boundary.
        }
        return () => undefined;
      }
      const entry: RegisteredRequest = { ...registration };
      let sessionRequests = requestsBySession.get(registration.sessionKey);
      if (!sessionRequests) {
        sessionRequests = new Set();
        requestsBySession.set(registration.sessionKey, sessionRequests);
      }
      sessionRequests.add(entry);
      return () => {
        removeRequest(entry);
      };
    },
    cancel,
    cancelTurn: (sessionKey, turnId) => {
      let turns = cancelledTurns.get(sessionKey);
      if (turns) {
        cancelledTurns.delete(sessionKey);
      } else {
        turns = new Set();
      }
      cancelledTurns.set(sessionKey, turns);
      while (cancelledTurns.size > MAX_CANCELLED_TURN_SESSIONS) {
        cancelledTurns.delete(cancelledTurns.keys().next().value!);
      }
      turns.delete(turnId);
      turns.add(turnId);
      while (turns.size > MAX_CANCELLED_TURNS_PER_SESSION) {
        turns.delete(turns.keys().next().value!);
      }
      return cancel({ sessionKey, turnId });
    },
    revokeSession: (sessionKey) => {
      const cancelled = cancel({ sessionKey });
      cancelledTurns.delete(sessionKey);
      return cancelled;
    },
  };
}
