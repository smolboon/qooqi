// FILE: AutomationWebhookService.ts
// Purpose: Effect ServiceMap tag, request/response types, and tagged error for host-side
//   zero-trust automation webhook ingress and trigger management.
// Layer: Server automation webhooks service contract

import {
  AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY,
  type AutomationId,
  type AutomationWebhookConfig,
  type AutomationWebhookId,
  type ProjectId,
  type RuntimeMode,
  type WebhookDeliveryId,
  type WebhookDeliveryReceipt,
  type WebhookJsonPointerFilter,
  type WebhookReceiptId,
  type WebhookRouteId,
  type WebhookSignatureScheme,
} from "@qooqi/contracts";
import { Data, ServiceMap, type Effect } from "effect";

import type { WebhookFilterEvaluationResult } from "../webhookFilters.ts";
import type { WebhookHeaderBag } from "../webhookSignature.ts";

export { AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY };

export type AutomationWebhookErrorCode =
  | "FEATURE_DISABLED"
  | "WEBHOOK_NOT_FOUND"
  | "WEBHOOK_REVOKED"
  | "WEBHOOK_DISABLED"
  | "PAYLOAD_TOO_LARGE"
  | "MISSING_HEADER"
  | "MALFORMED_HEADER"
  | "TIMESTAMP_OUT_OF_WINDOW"
  | "INVALID_SECRET"
  | "INVALID_SIGNATURE"
  | "INVALID_JSON"
  | "INVALID_FILTER"
  | "INVALID_CONFIG"
  | "STORAGE_ERROR"
  | "DISPATCH_FAILED";

export class AutomationWebhookError extends Data.TaggedError("AutomationWebhookError")<{
  readonly code: AutomationWebhookErrorCode;
  readonly httpStatus: number;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface RegisterAutomationWebhookInput {
  readonly id?: AutomationWebhookId | string | undefined;
  readonly automationId: AutomationId | string;
  readonly projectId: ProjectId | string;
  readonly routeId?: WebhookRouteId | string | undefined;
  readonly name: string;
  readonly enabled?: boolean | undefined;
  readonly signatureScheme?: WebhookSignatureScheme | undefined;
  /** One or more host-side signing secrets (stored only in isolated 0600 secrets.json). */
  readonly secrets: readonly string[];
  readonly filter?: WebhookJsonPointerFilter | undefined;
  /** Defaults to `"approval-required"` when omitted. */
  readonly runtimeMode?: RuntimeMode | undefined;
  /** Defaults to `true` when omitted. */
  readonly useWorktree?: boolean | undefined;
  readonly replayWindowSeconds?: number | undefined;
  readonly maxBodyBytes?: number | undefined;
}

export interface RotateAutomationWebhookSecretsInput {
  readonly webhookId: AutomationWebhookId;
  readonly secrets: readonly string[];
}

export interface WebhookAutomationDispatchInput {
  readonly webhookId: AutomationWebhookId;
  readonly automationId: AutomationId;
  readonly projectId: ProjectId;
  readonly routeId: WebhookRouteId;
  readonly deliveryId: WebhookDeliveryId;
  readonly receiptId: WebhookReceiptId;
  readonly signatureScheme: WebhookSignatureScheme;
  readonly receivedAt: string;
  readonly runtimeMode: RuntimeMode;
  readonly useWorktree: boolean;
  readonly worktreeMode: "worktree" | "local";
  readonly payloadBytes: number;
  readonly spilledOver: boolean;
  readonly spilloverPath: string | null;
  readonly framedPrompt: string;
  readonly boundaryNonce: string;
  readonly redactedPayload: unknown;
}

export type WebhookAutomationDispatchCallback = (
  input: WebhookAutomationDispatchInput,
) => void | Promise<void>;

export interface WebhookIngressRequest {
  readonly webhookId?: AutomationWebhookId | undefined;
  readonly routeId?: WebhookRouteId | undefined;
  /** Exact raw HTTP request body bytes (verified BEFORE JSON.parse). */
  readonly rawBody: Uint8Array;
  readonly headers: WebhookHeaderBag;
  readonly nowMs?: number | undefined;
  /** Optional explicit config+secrets override (skips persisted config lookup). */
  readonly webhookOverride?: {
    readonly config: AutomationWebhookConfig;
    readonly secrets: readonly string[];
  };
}

export type WebhookIngressResult =
  | {
      readonly status: "dispatched";
      readonly httpStatus: 202;
      readonly deliveryId: WebhookDeliveryId;
      readonly receipt: WebhookDeliveryReceipt;
      readonly dispatched: true;
      readonly filterResult: WebhookFilterEvaluationResult;
      readonly dispatch: WebhookAutomationDispatchInput;
    }
  | {
      readonly status: "filtered";
      readonly httpStatus: 202;
      readonly deliveryId: WebhookDeliveryId;
      readonly receipt: WebhookDeliveryReceipt;
      readonly dispatched: false;
      readonly filterResult: WebhookFilterEvaluationResult;
    }
  | {
      readonly status: "duplicate";
      readonly httpStatus: 200;
      readonly deliveryId: WebhookDeliveryId;
      readonly receipt: WebhookDeliveryReceipt;
      readonly dispatched: false;
    };

export interface AutomationWebhookServiceShape {
  readonly enabled: boolean;
  readonly rootDir: string;
  readonly registerWebhook: (
    input: RegisterAutomationWebhookInput,
  ) => Effect.Effect<AutomationWebhookConfig, AutomationWebhookError>;
  readonly rotateWebhookSecrets: (
    input: RotateAutomationWebhookSecretsInput,
  ) => Effect.Effect<void, AutomationWebhookError>;
  readonly revokeWebhook: (
    webhookId: AutomationWebhookId,
  ) => Effect.Effect<AutomationWebhookConfig, AutomationWebhookError>;
  readonly getWebhook: (
    webhookId: AutomationWebhookId,
  ) => Effect.Effect<AutomationWebhookConfig | null, AutomationWebhookError>;
  readonly getWebhookByRouteId: (
    routeId: WebhookRouteId,
  ) => Effect.Effect<AutomationWebhookConfig | null, AutomationWebhookError>;
  readonly listWebhooks: () => Effect.Effect<
    readonly AutomationWebhookConfig[],
    AutomationWebhookError
  >;
  readonly handleIngress: (
    input: WebhookIngressRequest,
  ) => Effect.Effect<WebhookIngressResult, AutomationWebhookError>;
  readonly pruneExpiredReceipts: (nowMs?: number) => Effect.Effect<number, AutomationWebhookError>;
  readonly listReceipts: (
    webhookId?: AutomationWebhookId,
    nowMs?: number,
  ) => Effect.Effect<readonly WebhookDeliveryReceipt[], AutomationWebhookError>;
  /**
   * Optional runtime hook to attach or clear the verified-delivery automation dispatch callback.
   * Refused with `FEATURE_DISABLED` on Stable builds with zero I/O.
   */
  readonly setDispatchCallback?: (
    callback: WebhookAutomationDispatchCallback | undefined,
  ) => Effect.Effect<void, AutomationWebhookError>;
}

export class AutomationWebhookService extends ServiceMap.Service<
  AutomationWebhookService,
  AutomationWebhookServiceShape
>()("qooqi/automationWebhooks/Services/AutomationWebhookService") {}
