// FILE: wsAutomationExtensionsRpc.ts
// Purpose: Owner-only, beta-gated WebSocket RPC handlers for automation webhooks
//          (`automationWebhooks`) and automation DAG links & durable waits (`automationDag`).
//          Never serializes raw webhook HMAC secrets.
// Layer: Server RPC handlers

import {
  AutomationExtensionsAddDagLinkInput,
  AutomationExtensionsAddDagLinkResult,
  AutomationExtensionsCancelWaitInput,
  AutomationExtensionsCancelWaitResult,
  AutomationExtensionsListDagLinksInput,
  AutomationExtensionsListDagLinksResult,
  AutomationExtensionsListWaitsInput,
  AutomationExtensionsListWaitsResult,
  AutomationExtensionsListWebhooksInput,
  AutomationExtensionsListWebhooksResult,
  AutomationExtensionsRegisterWebhookInput,
  AutomationExtensionsRegisterWebhookResult,
  AutomationExtensionsRemoveDagLinkInput,
  AutomationExtensionsRemoveDagLinkResult,
  AutomationExtensionsRevokeWebhookInput,
  AutomationExtensionsRevokeWebhookResult,
  WS_METHODS,
  WsRpcError,
  type AgentWaitRecord,
  type AutomationLinkEdge,
  type AutomationWebhookConfig,
} from "@qooqi/contracts";
import {
  AUTOMATION_DAG_BETA_FEATURE,
  AUTOMATION_WEBHOOKS_BETA_FEATURE,
  isBetaFeatureEnabled,
} from "@qooqi/shared/betaFeatures";
import type { QooqiDesktopFlavor } from "@qooqi/shared/desktopIdentity";
import { Effect } from "effect";
import * as Rpc from "effect/unstable/rpc/Rpc";
import * as RpcGroup from "effect/unstable/rpc/RpcGroup";

import { AutomationDagError } from "./automationDag/errors";
import type { AutomationDagServiceShape } from "./automationDag/Services/AutomationDagService";
import {
  AutomationWebhookError,
  type AutomationWebhookServiceShape,
} from "./automationWebhooks/Services/AutomationWebhookService";
import { SERVER_DESKTOP_FLAVOR } from "./betaFeatureGate";
import { redactRegisteredSecrets } from "./secrets/runtimeSecretRedaction";
import { requireWsOwnerSession } from "./wsOwnerAuthorization";

export const WsAutomationExtensionsListWebhooksRpc = Rpc.make(
  WS_METHODS.automationExtensionsListWebhooks,
  {
    payload: AutomationExtensionsListWebhooksInput,
    success: AutomationExtensionsListWebhooksResult,
    error: WsRpcError,
  },
);

export const WsAutomationExtensionsRegisterWebhookRpc = Rpc.make(
  WS_METHODS.automationExtensionsRegisterWebhook,
  {
    payload: AutomationExtensionsRegisterWebhookInput,
    success: AutomationExtensionsRegisterWebhookResult,
    error: WsRpcError,
  },
);

export const WsAutomationExtensionsRevokeWebhookRpc = Rpc.make(
  WS_METHODS.automationExtensionsRevokeWebhook,
  {
    payload: AutomationExtensionsRevokeWebhookInput,
    success: AutomationExtensionsRevokeWebhookResult,
    error: WsRpcError,
  },
);

export const WsAutomationExtensionsListDagLinksRpc = Rpc.make(
  WS_METHODS.automationExtensionsListDagLinks,
  {
    payload: AutomationExtensionsListDagLinksInput,
    success: AutomationExtensionsListDagLinksResult,
    error: WsRpcError,
  },
);

export const WsAutomationExtensionsAddDagLinkRpc = Rpc.make(
  WS_METHODS.automationExtensionsAddDagLink,
  {
    payload: AutomationExtensionsAddDagLinkInput,
    success: AutomationExtensionsAddDagLinkResult,
    error: WsRpcError,
  },
);

export const WsAutomationExtensionsRemoveDagLinkRpc = Rpc.make(
  WS_METHODS.automationExtensionsRemoveDagLink,
  {
    payload: AutomationExtensionsRemoveDagLinkInput,
    success: AutomationExtensionsRemoveDagLinkResult,
    error: WsRpcError,
  },
);

export const WsAutomationExtensionsListWaitsRpc = Rpc.make(
  WS_METHODS.automationExtensionsListWaits,
  {
    payload: AutomationExtensionsListWaitsInput,
    success: AutomationExtensionsListWaitsResult,
    error: WsRpcError,
  },
);

export const WsAutomationExtensionsCancelWaitRpc = Rpc.make(
  WS_METHODS.automationExtensionsCancelWait,
  {
    payload: AutomationExtensionsCancelWaitInput,
    success: AutomationExtensionsCancelWaitResult,
    error: WsRpcError,
  },
);

export const WsAutomationExtensionsRpcGroup = RpcGroup.make(
  WsAutomationExtensionsListWebhooksRpc,
  WsAutomationExtensionsRegisterWebhookRpc,
  WsAutomationExtensionsRevokeWebhookRpc,
  WsAutomationExtensionsListDagLinksRpc,
  WsAutomationExtensionsAddDagLinkRpc,
  WsAutomationExtensionsRemoveDagLinkRpc,
  WsAutomationExtensionsListWaitsRpc,
  WsAutomationExtensionsCancelWaitRpc,
);

export interface AutomationExtensionsRpcHandlerDeps {
  readonly webhooks?: AutomationWebhookServiceShape | undefined;
  readonly dag?: AutomationDagServiceShape | undefined;
  readonly desktopFlavor?: QooqiDesktopFlavor | "unknown" | undefined;
  readonly isFeatureEnabled?: ((feature: string) => boolean) | undefined;
  readonly toRpcError?: ((cause: unknown, fallbackMessage: string) => WsRpcError) | undefined;
}

function featureDisabledError(feature: string): WsRpcError {
  return new WsRpcError({
    message: `Feature "${feature}" is unavailable on this server build.`,
    code: "FEATURE_DISABLED",
    retryable: false,
  });
}

function serviceUnavailableError(label: string): WsRpcError {
  return new WsRpcError({
    message: `${label} service is not available on this server.`,
    code: "SERVICE_UNAVAILABLE",
    retryable: false,
  });
}

function scrubMessage(text: string, transientSecrets?: readonly string[]): string {
  let scrubbed = redactRegisteredSecrets(text, "[redacted]");
  if (transientSecrets) {
    for (const secret of transientSecrets) {
      if (secret.length > 0) {
        scrubbed = scrubbed.replaceAll(secret, "[redacted]");
      }
    }
  }
  return scrubbed;
}

/** Explicit projection guaranteeing raw HMAC signing secrets are never serialized. */
function projectWebhookConfig(config: AutomationWebhookConfig): AutomationWebhookConfig {
  return {
    id: config.id,
    automationId: config.automationId,
    projectId: config.projectId,
    routeId: config.routeId,
    name: config.name,
    enabled: config.enabled,
    signatureScheme: config.signatureScheme,
    signingSecretRef: config.signingSecretRef,
    filter: config.filter,
    runtimeMode: config.runtimeMode,
    useWorktree: config.useWorktree,
    replayWindowSeconds: config.replayWindowSeconds,
    maxBodyBytes: config.maxBodyBytes,
    createdAt: config.createdAt,
    updatedAt: config.updatedAt,
    revokedAt: config.revokedAt,
  };
}

function projectDagLink(edge: AutomationLinkEdge): AutomationLinkEdge {
  return {
    id: edge.id,
    sourceAutomationId: edge.sourceAutomationId,
    targetAutomationId: edge.targetAutomationId,
    triggerOn: edge.triggerOn,
    ...(edge.outputMapping !== undefined ? { outputMapping: edge.outputMapping } : {}),
    enabled: edge.enabled,
    ...(edge.createdAt !== undefined ? { createdAt: edge.createdAt } : {}),
    ...(edge.updatedAt !== undefined ? { updatedAt: edge.updatedAt } : {}),
  };
}

function projectAgentWait(wait: AgentWaitRecord): AgentWaitRecord {
  return {
    id: wait.id,
    ownerThreadId: wait.ownerThreadId,
    ownerAutomationId: wait.ownerAutomationId,
    ownerRunId: wait.ownerRunId,
    label: wait.label,
    reason: wait.reason,
    condition: wait.condition,
    status: wait.status,
    pollIntervalSeconds: wait.pollIntervalSeconds,
    deadlineAt: wait.deadlineAt,
    createdAt: wait.createdAt,
    updatedAt: wait.updatedAt,
    nextPollAt: wait.nextPollAt,
    settledAt: wait.settledAt,
    probeCount: wait.probeCount,
    consecutiveErrors: wait.consecutiveErrors,
    baselineValue: wait.baselineValue,
    lastProbeResult: wait.lastProbeResult,
    wakeupPayload: wait.wakeupPayload,
  };
}

function mapExtensionError(
  cause: unknown,
  fallbackMessage: string,
  toRpcError?: (cause: unknown, fallbackMessage: string) => WsRpcError,
  transientSecrets?: readonly string[],
): WsRpcError {
  if (cause instanceof WsRpcError) {
    return new WsRpcError({
      message: scrubMessage(cause.message, transientSecrets),
      ...(cause.code !== undefined ? { code: cause.code } : {}),
      ...(cause.retryable !== undefined ? { retryable: cause.retryable } : {}),
      ...(cause.retryAfterMs !== undefined ? { retryAfterMs: cause.retryAfterMs } : {}),
    });
  }
  if (cause instanceof AutomationWebhookError || cause instanceof AutomationDagError) {
    return new WsRpcError({
      message: scrubMessage(cause.message, transientSecrets),
      code: cause.code,
      retryable: false,
    });
  }
  if (toRpcError) {
    const mapped = toRpcError(cause, fallbackMessage);
    return new WsRpcError({
      message: scrubMessage(mapped.message, transientSecrets),
      ...(mapped.code !== undefined ? { code: mapped.code } : {}),
      ...(mapped.retryable !== undefined ? { retryable: mapped.retryable } : {}),
    });
  }
  return new WsRpcError({
    message: scrubMessage(
      cause instanceof Error && cause.message.length > 0 ? cause.message : fallbackMessage,
      transientSecrets,
    ),
  });
}

export function makeAutomationExtensionsRpcHandlers({
  webhooks,
  dag,
  desktopFlavor,
  isFeatureEnabled,
  toRpcError,
}: AutomationExtensionsRpcHandlerDeps = {}) {
  const effectiveFlavor = desktopFlavor ?? SERVER_DESKTOP_FLAVOR;

  const isGateEnabled = (feature: string, serviceEnabled: boolean | undefined): boolean => {
    const allowed =
      isFeatureEnabled !== undefined
        ? isFeatureEnabled(feature)
        : isBetaFeatureEnabled(feature, effectiveFlavor);
    if (!allowed) {
      return false;
    }
    if (serviceEnabled === false) {
      return false;
    }
    return true;
  };

  const runWebhookOp = <A>(
    make: (service: AutomationWebhookServiceShape) => Effect.Effect<A, AutomationWebhookError>,
    fallbackMessage: string,
    transientSecrets?: readonly string[],
  ) =>
    requireWsOwnerSession.pipe(
      Effect.andThen(
        Effect.suspend((): Effect.Effect<A, AutomationWebhookError | WsRpcError> => {
          if (!isGateEnabled(AUTOMATION_WEBHOOKS_BETA_FEATURE, webhooks?.enabled)) {
            return Effect.fail(featureDisabledError(AUTOMATION_WEBHOOKS_BETA_FEATURE));
          }
          if (!webhooks) {
            return Effect.fail(serviceUnavailableError("Automation webhooks"));
          }
          return make(webhooks);
        }),
      ),
      Effect.mapError((cause) =>
        mapExtensionError(cause, fallbackMessage, toRpcError, transientSecrets),
      ),
    );

  const runDagOp = <A>(
    make: (service: AutomationDagServiceShape) => Effect.Effect<A, AutomationDagError>,
    fallbackMessage: string,
  ) =>
    requireWsOwnerSession.pipe(
      Effect.andThen(
        Effect.suspend((): Effect.Effect<A, AutomationDagError | WsRpcError> => {
          if (!isGateEnabled(AUTOMATION_DAG_BETA_FEATURE, dag?.enabled)) {
            return Effect.fail(featureDisabledError(AUTOMATION_DAG_BETA_FEATURE));
          }
          if (!dag) {
            return Effect.fail(serviceUnavailableError("Automation DAG"));
          }
          return make(dag);
        }),
      ),
      Effect.mapError((cause) => mapExtensionError(cause, fallbackMessage, toRpcError)),
    );

  return {
    [WS_METHODS.automationExtensionsListWebhooks]: (input: AutomationExtensionsListWebhooksInput) =>
      runWebhookOp(
        (service) =>
          service.listWebhooks().pipe(
            Effect.map((items): AutomationExtensionsListWebhooksResult => {
              const filtered = items.filter((item) => {
                if (input.automationId !== undefined && item.automationId !== input.automationId) {
                  return false;
                }
                if (input.projectId !== undefined && item.projectId !== input.projectId) {
                  return false;
                }
                return true;
              });
              return { webhooks: filtered.map(projectWebhookConfig) };
            }),
          ),
        "Failed to list automation webhooks.",
      ),

    [WS_METHODS.automationExtensionsRegisterWebhook]: (
      input: AutomationExtensionsRegisterWebhookInput,
    ) =>
      runWebhookOp(
        (service) =>
          service
            .registerWebhook({
              ...(input.id !== undefined ? { id: input.id } : {}),
              automationId: input.automationId,
              projectId: input.projectId,
              ...(input.routeId !== undefined ? { routeId: input.routeId } : {}),
              name: input.name,
              ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
              ...(input.signatureScheme !== undefined
                ? { signatureScheme: input.signatureScheme }
                : {}),
              secrets: input.secrets,
              ...(input.filter !== undefined ? { filter: input.filter } : {}),
              ...(input.runtimeMode !== undefined ? { runtimeMode: input.runtimeMode } : {}),
              ...(input.useWorktree !== undefined ? { useWorktree: input.useWorktree } : {}),
              ...(input.replayWindowSeconds !== undefined
                ? { replayWindowSeconds: input.replayWindowSeconds }
                : {}),
              ...(input.maxBodyBytes !== undefined ? { maxBodyBytes: input.maxBodyBytes } : {}),
            })
            .pipe(
              Effect.map(
                (webhook): AutomationExtensionsRegisterWebhookResult => ({
                  webhook: projectWebhookConfig(webhook),
                }),
              ),
            ),
        "Failed to register automation webhook.",
        input.secrets,
      ),

    [WS_METHODS.automationExtensionsRevokeWebhook]: (
      input: AutomationExtensionsRevokeWebhookInput,
    ) =>
      runWebhookOp(
        (service) =>
          service.revokeWebhook(input.webhookId).pipe(
            Effect.map(
              (webhook): AutomationExtensionsRevokeWebhookResult => ({
                webhook: projectWebhookConfig(webhook),
              }),
            ),
          ),
        "Failed to revoke automation webhook.",
      ),

    [WS_METHODS.automationExtensionsListDagLinks]: (input: AutomationExtensionsListDagLinksInput) =>
      runDagOp(
        (service) =>
          service
            .listLinks({
              ...(input.sourceAutomationId !== undefined
                ? { sourceAutomationId: input.sourceAutomationId }
                : {}),
              ...(input.targetAutomationId !== undefined
                ? { targetAutomationId: input.targetAutomationId }
                : {}),
            })
            .pipe(
              Effect.map(
                (links): AutomationExtensionsListDagLinksResult => ({
                  links: links.map(projectDagLink),
                }),
              ),
            ),
        "Failed to list automation DAG links.",
      ),

    [WS_METHODS.automationExtensionsAddDagLink]: (input: AutomationExtensionsAddDagLinkInput) =>
      runDagOp(
        (service) =>
          service
            .addLink({
              ...(input.id !== undefined ? { id: input.id } : {}),
              sourceAutomationId: input.sourceAutomationId,
              targetAutomationId: input.targetAutomationId,
              triggerOn: input.triggerOn,
              ...(input.outputMapping !== undefined ? { outputMapping: input.outputMapping } : {}),
              ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            })
            .pipe(
              Effect.map(
                (link): AutomationExtensionsAddDagLinkResult => ({
                  link: projectDagLink(link),
                }),
              ),
            ),
        "Failed to add automation DAG link.",
      ),

    [WS_METHODS.automationExtensionsRemoveDagLink]: (
      input: AutomationExtensionsRemoveDagLinkInput,
    ) =>
      runDagOp(
        (service) =>
          service.removeLink(input.edgeId).pipe(
            Effect.map(
              (removed): AutomationExtensionsRemoveDagLinkResult => ({
                edgeId: input.edgeId,
                removed,
              }),
            ),
          ),
        "Failed to remove automation DAG link.",
      ),

    [WS_METHODS.automationExtensionsListWaits]: (input: AutomationExtensionsListWaitsInput) =>
      runDagOp(
        (service) =>
          service
            .listWaits({
              ...(input.ownerThreadId !== undefined ? { ownerThreadId: input.ownerThreadId } : {}),
              ...(input.ownerAutomationId !== undefined
                ? { ownerAutomationId: input.ownerAutomationId }
                : {}),
              ...(input.status !== undefined ? { status: input.status } : {}),
            })
            .pipe(
              Effect.map(
                (waits): AutomationExtensionsListWaitsResult => ({
                  waits: waits.map(projectAgentWait),
                }),
              ),
            ),
        "Failed to list durable waits.",
      ),

    [WS_METHODS.automationExtensionsCancelWait]: (input: AutomationExtensionsCancelWaitInput) =>
      runDagOp(
        (service) =>
          service.cancelWait(input.waitId, input.reason).pipe(
            Effect.map(
              (result): AutomationExtensionsCancelWaitResult => ({
                wait: projectAgentWait(result.wait),
                cancelled: result.cancelled,
              }),
            ),
          ),
        "Failed to cancel durable wait.",
      ),
  };
}
