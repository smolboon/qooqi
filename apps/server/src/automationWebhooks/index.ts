// FILE: index.ts
// Purpose: Public entrypoint for Qooqi's host-side zero-trust automation webhooks engine.
// Layer: Server automation webhooks

export { AUTOMATION_WEBHOOKS_BETA_FEATURE_KEY } from "@qooqi/contracts";

export {
  QOOQI_WEBHOOK_DELIVERY_ID_HEADER,
  QOOQI_WEBHOOK_SIGNATURE_HEADER,
  QOOQI_WEBHOOK_TIMESTAMP_HEADER,
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_SECRET_PREFIX,
  STANDARD_WEBHOOK_SIGNATURE_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
  decodeStandardWebhookSecret,
  signQooqiWebhook,
  signStandardWebhook,
  verifyWebhookSignature,
  type WebhookHeaderBag,
  type WebhookSignatureErrorCode,
  type WebhookSignatureVerificationInput,
  type WebhookSignatureVerificationResult,
} from "./webhookSignature.ts";

export {
  WebhookFilterError,
  evaluateWebhookFilterRule,
  evaluateWebhookFilters,
  parseJsonPointer,
  resolveJsonPointer,
  type JsonPointerResolution,
  type WebhookFilterErrorCode,
  type WebhookFilterEvaluationResult,
} from "./webhookFilters.ts";

export {
  buildUntrustedWebhookPromptFrame,
  redactWebhookJsonValue,
  redactWebhookText,
  truncateUtf8Safely,
  type UntrustedWebhookFrameInput,
  type UntrustedWebhookFrameResult,
} from "./webhookSanitization.ts";

export {
  AUTOMATION_WEBHOOKS_DIR_NAME,
  AUTOMATION_WEBHOOKS_PAYLOADS_DIR_NAME,
  AUTOMATION_WEBHOOKS_RECEIPTS_FILE,
  WebhookReceiptStore,
  WebhookStorageError,
  ensurePrivateWebhookDirectory,
  prepareWebhookPayloadForPrompt,
  readPrivateWebhookFileUtf8,
  removeContainedSpilloverFile,
  resolveAutomationWebhooksRootDir,
  spillWebhookPayloadToDisk,
  writePrivateWebhookFileAtomically,
  type PrepareWebhookPayloadInput,
  type PreparedWebhookPayload,
  type SpillWebhookPayloadInput,
  type WebhookStorageErrorCode,
} from "./webhookSpilloverAndReceipts.ts";

export {
  AutomationWebhookError,
  AutomationWebhookService,
  type AutomationWebhookErrorCode,
  type AutomationWebhookServiceShape,
  type RegisterAutomationWebhookInput,
  type RotateAutomationWebhookSecretsInput,
  type WebhookAutomationDispatchCallback,
  type WebhookAutomationDispatchInput,
  type WebhookIngressRequest,
  type WebhookIngressResult,
} from "./Services/AutomationWebhookService.ts";

export {
  AutomationWebhookServiceLive,
  isAutomationWebhooksFeatureEnabled,
  makeAutomationWebhookService,
  makeAutomationWebhookServiceLayer,
  type AutomationWebhookBetaGateOptions,
  type MakeAutomationWebhookServiceOptions,
} from "./Layers/AutomationWebhookService.ts";
export {
  AutomationWebhookLiveDispatchBridge,
  AutomationWebhookLiveDispatchBridgeLive,
  hasValidUntrustedWebhookFrame,
  makeAutomationWebhookLiveDispatchBridge,
  makeAutomationWebhookLiveDispatchBridgeLayer,
  makeWiredAutomationWebhookServiceLayer,
  resolveSafeWebhookExecutionPolicy,
  type AutomationWebhookLiveDispatchBridgeShape,
  type DispatchDeliveryOptions,
  type MakeAutomationWebhookLiveDispatchBridgeOptions,
  type WebhookLiveDispatchOutcome,
  type WebhookLiveExecutionRequest,
} from "./liveDispatchBridge.ts";
