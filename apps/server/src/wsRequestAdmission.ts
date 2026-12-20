import * as Crypto from "node:crypto";

import { WsRpcError } from "@qooqi/contracts";
import {
  classifyWsRequest,
  makeWsRequestCapacityError,
  WS_REQUEST_CLASS_LIMITS,
  type WsRequestClass,
} from "@qooqi/shared/wsRequestClass";
import { Clock, Effect, Layer, Ref } from "effect";
import { Headers } from "effect/unstable/http";
import { RpcMiddleware, RpcSchema } from "effect/unstable/rpc";
import {
  remoteHostMethodUnavailable,
  REMOTE_NATIVE_UNAVAILABLE,
} from "@qooqi/shared/remoteCapabilities";
import {
  provideWsConnectionSession,
  WS_CONNECTION_SESSION_HEADER,
  WsConnectionSessions,
} from "./wsConnectionSessions";

export interface WsRequestLease {
  readonly clientId: number;
  readonly leaseId: string;
  readonly method: string;
  readonly requestClass: WsRequestClass;
  readonly acquiredAtMs: number;
}

/**
 * Capacity rejections are logged at most once per client and class in this
 * interval, so a saturated lane names what holds it without flooding the log.
 */
export const WS_REQUEST_REJECTION_LOG_INTERVAL_MS = 10_000;

interface RejectionLogState {
  readonly loggedAtMs: number;
  readonly suppressed: number;
}

interface AdmissionLedger {
  readonly clients: ReadonlyMap<number, ReadonlyMap<string, WsRequestLease>>;
  /** Keyed by `${clientId}:${requestClass}`; dropped when the client drains. */
  readonly rejectionLogs: ReadonlyMap<string, RejectionLogState>;
  readonly admittedTotal: number;
  readonly releasedTotal: number;
  readonly rejectedTotal: number;
}

export interface WsRequestAdmissionSnapshot {
  readonly clients: number;
  readonly active: number;
  readonly admittedTotal: number;
  readonly releasedTotal: number;
  readonly rejectedTotal: number;
}

const initialLedger = (): AdmissionLedger => ({
  clients: new Map(),
  rejectionLogs: new Map(),
  admittedTotal: 0,
  releasedTotal: 0,
  rejectedTotal: 0,
});

export const makeWsRequestAdmission = Effect.gen(function* () {
  const ledgerRef = yield* Ref.make<AdmissionLedger>(initialLedger());

  const acquire = (clientId: number, method: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
      Ref.modify(
        ledgerRef,
        (ledger): readonly [Effect.Effect<WsRequestLease, WsRpcError>, AdmissionLedger] => {
          const requestClass = classifyWsRequest(method);
          const clientLeases = ledger.clients.get(clientId);
          const limit = WS_REQUEST_CLASS_LIMITS[requestClass];
          let heldCount = 0;
          if (clientLeases !== undefined) {
            for (const lease of clientLeases.values()) {
              if (lease.requestClass === requestClass) {
                heldCount += 1;
              }
            }
          }
          if (heldCount >= limit) {
            const rejected = Effect.fail(makeWsRequestCapacityError(requestClass));
            const logKey = `${clientId}:${requestClass}`;
            const previous = ledger.rejectionLogs.get(logKey);
            const rejectionLogs = new Map(ledger.rejectionLogs);
            if (
              previous !== undefined &&
              nowMs - previous.loggedAtMs < WS_REQUEST_REJECTION_LOG_INTERVAL_MS
            ) {
              rejectionLogs.set(logKey, { ...previous, suppressed: previous.suppressed + 1 });
              return [
                rejected,
                { ...ledger, rejectionLogs, rejectedTotal: ledger.rejectedTotal + 1 },
              ] as const;
            }
            rejectionLogs.set(logKey, { loggedAtMs: nowMs, suppressed: 0 });
            const heldBy: Array<{ readonly method: string; readonly heldForMs: number }> = [];
            if (clientLeases !== undefined) {
              for (const lease of clientLeases.values()) {
                if (lease.requestClass === requestClass) {
                  heldBy.push({
                    method: lease.method,
                    heldForMs: Math.max(0, nowMs - lease.acquiredAtMs),
                  });
                }
              }
            }
            // Method names and hold times only; request payloads never reach the log.
            const logged = Effect.logWarning("WebSocket request rejected: class capacity in use", {
              clientId,
              method,
              requestClass,
              limit,
              heldBy,
              suppressedSinceLastLog: previous?.suppressed ?? 0,
            });
            return [
              logged.pipe(Effect.andThen(rejected)),
              { ...ledger, rejectionLogs, rejectedTotal: ledger.rejectedTotal + 1 },
            ] as const;
          }

          const lease: WsRequestLease = {
            clientId,
            leaseId: Crypto.randomUUID(),
            method,
            requestClass,
            acquiredAtMs: nowMs,
          };
          const nextClientLeases =
            clientLeases === undefined ? new Map<string, WsRequestLease>() : new Map(clientLeases);
          nextClientLeases.set(lease.leaseId, lease);
          const nextClients = new Map(ledger.clients);
          nextClients.set(clientId, nextClientLeases);
          return [
            Effect.succeed(lease),
            { ...ledger, clients: nextClients, admittedTotal: ledger.admittedTotal + 1 },
          ] as const;
        },
      ).pipe(Effect.flatten),
    );

  const release = (lease: WsRequestLease) =>
    Ref.update(ledgerRef, (ledger) => {
      const clientLeases = ledger.clients.get(lease.clientId);
      if (!clientLeases?.has(lease.leaseId)) return ledger;
      const nextClientLeases = new Map(clientLeases);
      nextClientLeases.delete(lease.leaseId);
      const nextClients = new Map(ledger.clients);
      let rejectionLogs = ledger.rejectionLogs;
      if (nextClientLeases.size === 0) {
        nextClients.delete(lease.clientId);
        // A drained client starts its next saturation with a fresh log line.
        if (rejectionLogs.size > 0) {
          const prefix = `${lease.clientId}:`;
          let hasClientLog = false;
          for (const key of rejectionLogs.keys()) {
            if (key.startsWith(prefix)) {
              hasClientLog = true;
              break;
            }
          }
          if (hasClientLog) {
            const nextRejectionLogs = new Map<string, RejectionLogState>();
            for (const [key, value] of rejectionLogs) {
              if (!key.startsWith(prefix)) {
                nextRejectionLogs.set(key, value);
              }
            }
            rejectionLogs = nextRejectionLogs;
          }
        }
      } else nextClients.set(lease.clientId, nextClientLeases);
      return {
        ...ledger,
        clients: nextClients,
        rejectionLogs,
        releasedTotal: ledger.releasedTotal + 1,
      };
    });

  const guard = <A, E, R>(clientId: number, method: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(acquire(clientId, method), () => effect, release);

  const snapshot = Ref.get(ledgerRef).pipe(
    Effect.map((ledger): WsRequestAdmissionSnapshot => {
      let active = 0;
      for (const leases of ledger.clients.values()) {
        active += leases.size;
      }
      return {
        clients: ledger.clients.size,
        active,
        admittedTotal: ledger.admittedTotal,
        releasedTotal: ledger.releasedTotal,
        rejectedTotal: ledger.rejectedTotal,
      };
    }),
  );

  return { acquire, release, guard, snapshot } as const;
});

export class WsRequestAdmissionMiddleware extends RpcMiddleware.Service<WsRequestAdmissionMiddleware>()(
  "qooqi/WsRequestAdmissionMiddleware",
  { error: WsRpcError, requiredForClient: false },
) {}

export const wsRequestAdmissionMiddlewareLayer = Layer.effect(
  WsRequestAdmissionMiddleware,
  Effect.gen(function* () {
    const admission = yield* makeWsRequestAdmission;
    const connectionSessions = yield* WsConnectionSessions;
    return ((effect, options) => {
      // Handler fibers descend from the RPC server fiber (forked at layer build),
      // not from the connection's HTTP upgrade fiber, so connection-scoped
      // services must be re-provided here from the connection-session registry.
      const session = connectionSessions.lookup(
        Headers.get(options.headers, WS_CONNECTION_SESSION_HEADER),
      );
      // Unknown transport context must never inherit local-loopback identity.
      if (!session) {
        return Effect.fail(new WsRpcError({ message: "Unauthorized request." }));
      }
      if (
        session.attachmentPrincipal.ownerId.startsWith("remote-device:") &&
        remoteHostMethodUnavailable(options.rpc._tag)
      ) {
        return Effect.fail(new WsRpcError({ message: REMOTE_NATIVE_UNAVAILABLE }));
      }
      const scoped = provideWsConnectionSession(effect, session);
      return RpcSchema.isStreamSchema(options.rpc.successSchema)
        ? scoped
        : admission.guard(options.clientId, options.rpc._tag, scoped);
    }) satisfies RpcMiddleware.RpcMiddleware<never, WsRpcError, never>;
  }),
);
