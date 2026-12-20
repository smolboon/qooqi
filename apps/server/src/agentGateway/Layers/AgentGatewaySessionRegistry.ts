import { randomUUID } from "node:crypto";

import { Layer } from "effect";

import {
  AgentGatewaySessionRegistry,
  type AgentGatewayCapability,
  type AgentGatewaySessionIdentity,
  type AgentGatewaySessionRegistryShape,
  type AgentGatewayWriteAuthority,
} from "../Services/AgentGatewaySessionRegistry.ts";

const PROVIDER_SESSION_CAPABILITIES = [
  "thread:read",
  "thread:write",
  "automation:write",
  "diagnostics:read",
  "browser:control",
  "device:control",
] as const;

function stripComputerControl(identity: AgentGatewaySessionIdentity): AgentGatewaySessionIdentity {
  if (!identity.capabilities.has("computer:control")) return identity;
  const capabilities = new Set(identity.capabilities);
  capabilities.delete("computer:control");
  return { ...identity, capabilities };
}

export function makeAgentGatewaySessionRegistry(options?: {
  readonly now?: () => number;
  readonly randomId?: () => string;
}): AgentGatewaySessionRegistryShape {
  const now = options?.now ?? Date.now;
  const randomId = options?.randomId ?? randomUUID;
  interface RegisteredSession {
    identity: AgentGatewaySessionIdentity;
    retiredWriteTurnId: string | undefined;
  }
  const sessions = new Map<string, RegisteredSession>();
  const sessionsByKey = new Map<string, RegisteredSession>();
  const sessionsByThread = new Map<string, Set<RegisteredSession>>();

  const disabledComputerThreads = new Set<string>();
  const visibleIdentity = (identity: AgentGatewaySessionIdentity): AgentGatewaySessionIdentity =>
    disabledComputerThreads.has(identity.threadId) ? stripComputerControl(identity) : identity;
  return {
    setComputerControlEnabled: (threadId, enabled) => {
      if (enabled) disabledComputerThreads.delete(threadId);
      else {
        disabledComputerThreads.add(threadId);
        const threadSessions = sessionsByThread.get(threadId);
        if (!threadSessions) return;
        for (const row of threadSessions) {
          row.identity = stripComputerControl(row.identity);
        }
      }
    },
    computerControlProvisioned: (threadId, provider) => {
      const threadSessions = sessionsByThread.get(threadId);
      if (!threadSessions) return false;
      let latest: RegisteredSession | undefined;
      for (const row of threadSessions) {
        if (row.identity.provider === provider) latest = row;
      }
      return latest?.identity.capabilities.has("computer:control") ?? false;
    },
    issue: (threadId, provider, issueOptions) => {
      // Every provider runtime owns an independent credential. Replacement
      // runtimes overlap their predecessor during startup, and the outgoing
      // runtime revokes its own token during teardown. Reusing a token here
      // would therefore let old-session cleanup invalidate the replacement.
      const issuedAt = now();
      const sessionKey = `gateway-session:${randomId()}`;
      const token = `sagw_session_${randomId()}`;
      const identity: AgentGatewaySessionIdentity = {
        sessionKey,
        threadId,
        provider,
        issuedAt,
        capabilities: new Set<AgentGatewayCapability>([
          ...PROVIDER_SESSION_CAPABILITIES,
          ...(issueOptions?.additionalCapabilities ?? []).filter(
            (capability) =>
              capability !== "computer:control" || !disabledComputerThreads.has(threadId),
          ),
        ]),
      };
      const registered: RegisteredSession = {
        identity,
        retiredWriteTurnId: undefined,
      };
      sessions.set(token, registered);
      sessionsByKey.set(sessionKey, registered);
      let threadSessions = sessionsByThread.get(threadId);
      if (!threadSessions) {
        threadSessions = new Set();
        sessionsByThread.set(threadId, threadSessions);
      }
      threadSessions.add(registered);
      return { token, ...identity };
    },
    verify: (token) => {
      const identity = sessions.get(token)?.identity;
      return identity ? visibleIdentity(identity) : null;
    },
    bindWriteAuthority: (token, turnId) => {
      const registered = sessions.get(token);
      if (!registered || registered.retiredWriteTurnId !== undefined) return null;
      const { identity } = registered;
      return {
        sessionKey: identity.sessionKey,
        threadId: identity.threadId,
        provider: identity.provider,
        turnId,
      } satisfies AgentGatewayWriteAuthority;
    },
    verifyWriteAuthority: (authority) => {
      const registered = sessionsByKey.get(authority.sessionKey);
      const identity = registered?.identity;
      return (
        identity !== undefined &&
        registered?.retiredWriteTurnId === undefined &&
        identity.threadId === authority.threadId &&
        identity.provider === authority.provider
      );
    },
    retireWriteAuthority: (token, turnId) => {
      const registered = sessions.get(token);
      if (!registered) return false;
      if (registered.retiredWriteTurnId !== undefined) {
        return registered.retiredWriteTurnId === turnId;
      }
      // Record A even when it never called a gateway tool. This is the
      // critical case: a detached request from A must not arrive during B and
      // become the first request to bind this credential.
      registered.retiredWriteTurnId = turnId;
      return true;
    },
    revoke: (token) => {
      const registered = sessions.get(token);
      if (!registered) return;
      sessions.delete(token);
      sessionsByKey.delete(registered.identity.sessionKey);
      const threadSessions = sessionsByThread.get(registered.identity.threadId);
      if (threadSessions) {
        threadSessions.delete(registered);
        if (threadSessions.size === 0) sessionsByThread.delete(registered.identity.threadId);
      }
    },
    listRetiredWriteAuthorities: (threadId) => {
      const threadSessions = sessionsByThread.get(threadId);
      if (!threadSessions) return [];
      const retired = [];
      for (const registered of threadSessions) {
        if (registered.retiredWriteTurnId === undefined) continue;
        retired.push({
          sessionKey: registered.identity.sessionKey,
          provider: registered.identity.provider,
          retiredTurnId: registered.retiredWriteTurnId,
          issuedAt: registered.identity.issuedAt,
        });
      }
      return retired;
    },
  };
}

export const AgentGatewaySessionRegistryLive = Layer.sync(
  AgentGatewaySessionRegistry,
  makeAgentGatewaySessionRegistry,
);
